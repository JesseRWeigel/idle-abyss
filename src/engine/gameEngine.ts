import { GameState, GameAction, Hero, Monster, CombatLog } from './types';
import { ASSASSINATE_HP_THRESHOLD, ASSASSINATE_MULTIPLIER, BLOOD_FRENZY_DURATION, createAllHeroes, getHeroUnlockCost } from '../data/heroes';
import { spawnMonster, getMonstersPerFloor } from '../data/monsters';
import { createPrestigeUpgrades, canPrestige, calculatePrestigeShards, getPrestigeUpgradeCost, getPrestigeMultiplier, getPrestigeFlat } from '../data/prestige';
import { createAchievements } from '../data/achievements';
import { generateEquipment, getEquipmentSellValue } from '../data/equipment';

const POISON_DURATION_MS = 5000;

let logId = 0;
function addLog(state: GameState, text: string, type: CombatLog['type']): void {
  state.combatLog.unshift({ id: logId++, text, type, timestamp: Date.now() });
  if (state.combatLog.length > 50) state.combatLog.length = 50;
}

// Award progression milestones in the same transition that earns them,
// so a prestige reset cannot erase an unrecorded hero or roster milestone.
function awardAchievements(s: GameState, matches: (id: string) => boolean = () => true): void {
  for (const achievement of s.achievements) {
    if (matches(achievement.id) && !achievement.unlocked && achievement.condition(s)) {
      achievement.unlocked = true;
      if (achievement.reward.type === 'gold') {
        s.gold += achievement.reward.amount;
        s.totalGold += achievement.reward.amount;
      } else if (achievement.reward.type === 'shards') {
        s.abyssShards += achievement.reward.amount;
        s.totalAbyssShards += achievement.reward.amount;
      }
      s.notifications.push(`🏆 Achievement: ${achievement.name}!`);
      addLog(s, `🏆 Achievement unlocked: ${achievement.name}!`, 'loot');
      s.events.push('achievement');
    }
  }
}

function getHeroEffectiveStats(hero: Hero, prestigeUpgrades: GameState['prestigeUpgrades'], attackMultiplier = 1, defenseMultiplier = 1) {
  const dmgMult = getPrestigeMultiplier(prestigeUpgrades, 'damage');
  const hpMult = getPrestigeMultiplier(prestigeUpgrades, 'hp');
  const critBonus = getPrestigeFlat(prestigeUpgrades, 'crit');

  let attack = hero.baseStats.attack * (1 + (hero.level - 1) * 0.15) * dmgMult;
  let defense = hero.baseStats.defense * (1 + (hero.level - 1) * 0.1);
  let maxHp = hero.baseStats.maxHp * (1 + (hero.level - 1) * 0.12) * hpMult;
  let speed = hero.baseStats.speed;
  let critChance = hero.baseStats.critChance + critBonus;
  let critDamage = hero.baseStats.critDamage;

  // Equipment bonuses
  for (const slot of ['weapon', 'armor', 'accessory'] as const) {
    const eq = hero.equipment[slot];
    if (eq) {
      attack += eq.stats.attack ?? 0;
      defense += eq.stats.defense ?? 0;
      maxHp += eq.stats.hp ?? 0;
      speed += eq.stats.speed ?? 0;
      critChance += eq.stats.critChance ?? 0;
      critDamage += eq.stats.critDamage ?? 0;
    }
  }

  return { attack: Math.floor(attack * attackMultiplier), defense: Math.floor(defense * defenseMultiplier), maxHp: Math.floor(maxHp), hp: Math.floor(maxHp), speed, critChance: Math.min(critChance, 0.95), critDamage };
}

function xpForLevel(level: number): number {
  return Math.floor(100 * Math.pow(1.2, level - 1));
}

function heroUpgradeCost(hero: Hero): number {
  return Math.floor(10 * Math.pow(1.25, hero.level - 1));
}

function getActiveHeroes(state: GameState): Hero[] {
  return state.heroes.filter(h => h.unlocked && state.activeHeroIds.includes(h.id));
}

// War Cry's 15-second cooldown already persists across saves. Its first five
// seconds are the advertised team attack buff; no second timer can drift.
function getTeamAttackMultiplier(state: GameState): number {
  const knight = state.heroes.find(hero => hero.id === 'knight' && hero.unlocked);
  const skill = knight?.skills.find(skill => skill.id === 'war_cry');
  if (!knight || !skill || knight.level < skill.unlockLevel) return 1;
  return skill.currentCooldown > skill.cooldown - 5 + 1e-9 ? 1 + (skill.effectValue ?? 0.5) : 1;
}

// Sacred Barrier likewise grants its team buff for the first five seconds
// of its existing cooldown, including after saving and reloading.
function getTeamDefenseMultiplier(state: GameState): number {
  const cleric = state.heroes.find(hero => hero.id === 'priestess' && hero.unlocked);
  const skill = cleric?.skills.find(skill => skill.id === 'barrier');
  if (!cleric || !skill || cleric.level < skill.unlockLevel) return 1;
  return skill.currentCooldown > skill.cooldown - 5 + 1e-9 ? 1 + (skill.effectValue ?? 0.8) : 1;
}

// Blood Frenzy is personal, and its five-second window is derived from
// the existing cooldown so the buff and defense penalty survive a reload.
function getActiveFrenzy(hero: Hero) {
  const frenzy = hero.id === 'berserker' && hero.skills.find(skill => skill.id === 'frenzy');
  return hero.unlocked && frenzy && hero.level >= frenzy.unlockLevel &&
    frenzy.currentCooldown > frenzy.cooldown - BLOOD_FRENZY_DURATION + 1e-9 ? frenzy : undefined;
}

function getPersonalDefenseMultiplier(hero: Hero): number {
  return getActiveFrenzy(hero) ? 0.5 : 1;
}

function getPersonalAttackMultiplier(hero: Hero): number {
  const frenzy = getActiveFrenzy(hero);
  if (frenzy) return 1 + (frenzy.effectValue ?? 2);
  // Arcane Surge has a three-second personal attack window.
  const surge = hero.skills.find(skill => skill.id === 'arcane_surge');
  return hero.unlocked && surge && hero.level >= surge.unlockLevel &&
    surge.currentCooldown > surge.cooldown - 3 + 1e-9 ? 1 + (surge.effectValue ?? 1) : 1;
}

function calculateDPS(state: GameState, includeTemporaryBuffs = true): number {
  const heroes = getActiveHeroes(state);
  let totalDps = 0;
  for (const hero of heroes) {
    const stats = getHeroStats(hero, state, includeTemporaryBuffs ? getTeamAttackMultiplier(state) : 1, includeTemporaryBuffs ? getPersonalAttackMultiplier(hero) : 1);
    const baseDmg = Math.max(1, stats.attack - (state.currentMonster?.defense ?? 0) * 0.3);
    const avgCrit = 1 + stats.critChance * (stats.critDamage - 1);
    const hitsPerSec = stats.speed / 10;
    totalDps += baseDmg * avgCrit * hitsPerSec;
  }
  return Math.floor(totalDps);
}

function refreshCombatStats(state: GameState): GameState {
  const dps = calculateDPS(state);
  const tapDamage = Math.floor((5 + dps * 0.1) * getPrestigeMultiplier(state.prestigeUpgrades, 'tap'));
  return state.dps === dps && state.tapDamage === tapDamage ? state : { ...state, dps, tapDamage };
}

export function createInitialState(): GameState {
  const heroes = createAllHeroes();
  const state: GameState = {
    gold: 0,
    totalGold: 0,
    abyssShards: 0,
    totalAbyssShards: 0,
    currentFloor: 1,
    highestFloor: 1,
    currentMonster: null,
    monstersKilled: 0,
    bossesKilled: 0,
    bossesKilledAtLastPrestige: 0,
    monstersOnFloor: getMonstersPerFloor(1),
    monstersRemainingOnFloor: getMonstersPerFloor(1),
    heroes,
    activeHeroIds: ['knight'],
    inventory: [],
    prestigeCount: 0,
    prestigeUpgrades: createPrestigeUpgrades(),
    achievements: createAchievements(),
    combatLog: [],
    floatingNumbers: [],
    dps: 0,
    tapDamage: 5,
    tapCount: 0,
    tickSpeed: 100,
    lastSaveTime: Date.now(),
    lastOnlineTime: Date.now(),
    totalPlayTime: 0,
    autoProgressEnabled: true,
    activeTab: 'dungeon',
    showOfflineEarnings: false,
    offlineEarnings: null,
    showPrestigeConfirm: false,
    notifications: [],
    monsterDying: false,
    events: [],
  };
  state.currentMonster = spawnMonster(1, false);
  return refreshCombatStats(state);
}

export function getPoisonRemainingMs(monster: Monster): number {
  const poison = monster.poison;
  if (!poison || !Number.isFinite(poison.totalDamage) || poison.totalDamage <= 0 ||
      !Number.isFinite(poison.elapsedMs) || poison.elapsedMs < 0) return 0;
  return Math.max(0, POISON_DURATION_MS - poison.elapsedMs);
}

export function hasLivingMonster(state: GameState): boolean {
  return !state.monsterDying && state.currentMonster !== null && state.currentMonster.hp > 0;
}

export function gameReducer(state: GameState, action: GameAction): GameState {
  // Party, equipment and skill changes must be reflected before another tap,
  // even if no combat tick has occurred between the actions.
  return refreshCombatStats(reduceGame(state, action));
}

function reduceGame(state: GameState, action: GameAction): GameState {
  // Clone state for immutability
  const s = { ...state };
  s.heroes = state.heroes.map(h => ({ ...h, baseStats: { ...h.baseStats }, equipment: { ...h.equipment }, skills: h.skills.map(sk => ({ ...sk })) }));
  s.combatLog = [...state.combatLog];
  s.floatingNumbers = [...state.floatingNumbers];
  s.inventory = [...state.inventory];
  s.prestigeUpgrades = state.prestigeUpgrades.map(u => ({ ...u }));
  s.achievements = state.achievements.map(a => ({ ...a }));
  s.activeHeroIds = [...state.activeHeroIds];
  s.notifications = [...state.notifications];
  s.events = []; // Clear events each tick — they're consumed by the UI

  switch (action.type) {
    case 'TICK': {
      const dt = action.dt / 1000; // Convert to seconds
      s.totalPlayTime += action.dt;

      // Clean up old floating numbers
      const now = Date.now();
      s.floatingNumbers = s.floatingNumbers.filter(f => now - f.timestamp < 1000);

      // Sample buffs at the start of the combat tick, granting all 50 ticks
      // of five-second War Cry and Sacred Barrier at the game's 100ms rate.
      const attackMultiplier = getTeamAttackMultiplier(s);
      const defenseMultiplier = getTeamDefenseMultiplier(s);
      const personalAttackMultipliers = new Map(s.heroes.map(hero => [hero.id, getPersonalAttackMultiplier(hero)]));
      const personalDefenseMultipliers = new Map(s.heroes.map(hero => [hero.id, getPersonalDefenseMultiplier(hero)]));

      // Cooldowns measure game time, independent of party membership or enemy
      // transitions. The hero panel allows skills for any unlocked hero.
      for (const hero of s.heroes) {
        if (!hero.unlocked) continue;
        for (const skill of hero.skills) {
          if (skill.currentCooldown > 0) {
            skill.currentCooldown = Math.max(0, skill.currentCooldown - dt);
          }
        }
      }

      // If monster is in death animation, skip combat and wait
      if (s.monsterDying) {
        return s;
      }

      // Spawn monster if needed
      if (!s.currentMonster) {
        if (s.monstersRemainingOnFloor <= 0) {
          // Boss fight!
          if (s.monstersRemainingOnFloor === 0) {
            s.currentMonster = spawnMonster(s.currentFloor, true);
            s.monstersRemainingOnFloor = -1; // Flag: boss active
            addLog(s, `⚠️ BOSS: ${s.currentMonster.name} appears!`, 'boss');
            s.events.push('bossAppear');
          }
        } else {
          s.currentMonster = spawnMonster(s.currentFloor, false);
        }
      }

      if (!s.currentMonster) return s;

      // Advance the poison on this encounter before ordinary attacks. The
      // difference of cumulative damage budgets preserves whole damage across
      // small ticks, partial ticks and reloads without leaking into another enemy.
      const poison = s.currentMonster.poison;
      if (poison) {
        const remainingMs = getPoisonRemainingMs(s.currentMonster);
        if (s.currentMonster.hp > 0 && remainingMs > 0) {
          const elapsedMs = Math.min(POISON_DURATION_MS, poison.elapsedMs + Math.max(0, action.dt));
          const damage = Math.floor(poison.totalDamage * elapsedMs / POISON_DURATION_MS) -
            Math.floor(poison.totalDamage * poison.elapsedMs / POISON_DURATION_MS);
          s.currentMonster = {
            ...s.currentMonster,
            hp: s.currentMonster.hp - damage,
            poison: elapsedMs < POISON_DURATION_MS ? { ...poison, elapsedMs } : undefined,
          };
        } else {
          s.currentMonster = { ...s.currentMonster, poison: undefined };
        }
      }

      // Combat tick — each active hero attacks
      const activeHeroes = getActiveHeroes(s);
      for (const hero of activeHeroes) {
        if (!s.currentMonster || s.currentMonster.hp <= 0) break;

        const stats = getHeroStats(hero, s, attackMultiplier, personalAttackMultipliers.get(hero.id));
        // Speed gear can push the expected rate above one attack per tick.
        // Award guaranteed whole attacks plus the same fractional chance used
        // at low speed. Bound the loop for extreme or malformed save values.
        const attacksThisTick = Math.min(1000, stats.speed / 10 * dt);
        const wholeAttacks = Math.floor(attacksThisTick);
        const attacks = wholeAttacks + Number(Math.random() < attacksThisTick - wholeAttacks);
        for (let hit = 0; hit < attacks && s.currentMonster && s.currentMonster.hp > 0; hit++) {
          let damage = Math.max(1, stats.attack - s.currentMonster.defense * 0.3);
          let isCrit = false;

          if (Math.random() < stats.critChance) {
            damage *= stats.critDamage;
            isCrit = true;
          }

          damage = Math.floor(damage);
          s.currentMonster = { ...s.currentMonster, hp: s.currentMonster.hp - damage };

          // Add floating number
          s.floatingNumbers.push({
            id: now + Math.random(),
            value: isCrit ? `${damage}!` : `${damage}`,
            x: 40 + Math.random() * 20,
            y: 30 + Math.random() * 20,
            color: isCrit ? '#fbbf24' : '#e2e8f0',
            timestamp: now,
            type: isCrit ? 'crit' : 'normal',
          });

          if (isCrit) {
            s.events.push('criticalHit');
          }
        }

      }

      // Monster attacks heroes back (damage their HP for healing mechanic)
      if (s.currentMonster && s.currentMonster.hp > 0) {
        // A stun belongs to this enemy, not the hero's cooldown, so it
        // expires with the encounter and survives a save of the same enemy.
        const stunnedFor = Math.min(dt, s.currentMonster.stunRemaining ?? 0);
        const attackTime = dt - stunnedFor;
        if (s.currentMonster.stunRemaining !== undefined) {
          const remaining = s.currentMonster.stunRemaining - dt;
          s.currentMonster = { ...s.currentMonster, stunRemaining: remaining > 1e-9 ? remaining : 0 };
        }
        for (const hero of activeHeroes) {
          const monsterDmg = attackTime > 1e-9
            ? Math.max(1, s.currentMonster.attack * attackTime * 0.5 - getHeroEffectiveStats(hero, s.prestigeUpgrades, 1, defenseMultiplier * (personalDefenseMultipliers.get(hero.id) ?? 1)).defense * 0.2)
            : 0;
          hero.baseStats.hp = Math.max(0, hero.baseStats.hp - monsterDmg);

          // Regeneration uses the same effective max HP shown on the hero card.
          // Current HP is an absolute amount; swapping gear cannot grant free healing.
          const maxHp = getHeroStats(hero, s).maxHp;
          hero.baseStats.hp = Math.min(maxHp, hero.baseStats.hp + maxHp * 0.02 * dt);
        }
      }

      // Check if monster died
      if (s.currentMonster && s.currentMonster.hp <= 0) {
        const monster = s.currentMonster;
        const goldMult = getPrestigeMultiplier(s.prestigeUpgrades, 'gold');
        const xpMult = getPrestigeMultiplier(s.prestigeUpgrades, 'xp');
        const goldEarned = Math.floor(monster.goldReward * goldMult);
        const xpEarned = Math.floor(monster.xpReward * xpMult);

        s.gold += goldEarned;
        s.totalGold += goldEarned;
        s.monstersKilled++;

        // Distribute XP to active heroes
        for (const hero of activeHeroes) {
          hero.xp += Math.floor(xpEarned / activeHeroes.length);
          while (hero.xp >= hero.xpToNext) {
            hero.xp -= hero.xpToNext;
            hero.level++;
            hero.xpToNext = xpForLevel(hero.level);
            hero.baseStats.maxHp = Math.floor(hero.baseStats.maxHp * 1.12);
            hero.baseStats.hp = getHeroStats(hero, s).maxHp;
            addLog(s, `⬆️ ${hero.name} reached level ${hero.level}!`, 'level');
            s.events.push('levelUp');
          }
        }

        // Equipment drop
        const drop = generateEquipment(s.currentFloor);
        if (drop) {
          if (s.inventory.length < 30) {
            s.inventory.push(drop);
            addLog(s, `🎁 Found: ${drop.emoji} ${drop.name} (${drop.rarity})`, 'loot');
          } else {
            // Auto-sell if inventory full
            const sellValue = getEquipmentSellValue(drop);
            s.gold += sellValue;
            s.totalGold += sellValue;
          }
        }

        if (monster.isBoss) {
          s.bossesKilled++;
          addLog(s, `👑 BOSS DEFEATED: ${monster.name}! +${goldEarned}g`, 'kill');

          // Advance only when requested. Farming restarts the full same-floor
          // encounter cycle; the boss reward above is still granted just once.
          if (s.autoProgressEnabled) {
            s.currentFloor++;
            s.highestFloor = Math.max(s.highestFloor, s.currentFloor);
            addLog(s, `📍 Entered Floor ${s.currentFloor}`, 'boss');
          } else {
            addLog(s, `↻ Farming Floor ${s.currentFloor}`, 'boss');
          }
          s.monstersOnFloor = getMonstersPerFloor(s.currentFloor);
          s.monstersRemainingOnFloor = s.monstersOnFloor;
        } else {
          s.monstersRemainingOnFloor--;
        }

        // Enter death animation state — monster stays visible but dying
        s.monsterDying = true;
        s.events.push('monsterDeath');
        s.events.push('goldPickup');

        // Floating gold number
        s.floatingNumbers.push({
          id: now + Math.random() + 0.5,
          value: `+${goldEarned}g`,
          x: 65 + Math.random() * 15,
          y: 55 + Math.random() * 10,
          color: '#fbbf24',
          timestamp: now,
          type: 'gold',
        });
      }

      awardAchievements(s);

      return s;
    }

    case 'TAP_MONSTER': {
      if (!s.currentMonster || s.currentMonster.hp <= 0) return s;
      s.tapCount++;

      const damage = refreshCombatStats(s).tapDamage;
      s.currentMonster = { ...s.currentMonster, hp: s.currentMonster.hp - damage };

      s.floatingNumbers.push({
        id: Date.now() + Math.random(),
        value: `${damage}`,
        x: 30 + Math.random() * 40,
        y: 20 + Math.random() * 30,
        color: '#f59e0b',
        timestamp: Date.now(),
      });

      return s;
    }

    case 'UPGRADE_HERO': {
      const hero = s.heroes.find(h => h.id === action.heroId);
      if (!hero || !hero.unlocked) return s;

      const cost = heroUpgradeCost(hero);
      if (s.gold < cost) return s;

      s.gold -= cost;
      hero.level++;
      hero.xpToNext = xpForLevel(hero.level);
      hero.baseStats.maxHp = Math.floor(hero.baseStats.maxHp * 1.12);
      hero.baseStats.hp = getHeroStats(hero, s).maxHp;
      hero.baseStats.attack = Math.floor(hero.baseStats.attack * 1.08);
      hero.baseStats.defense = Math.floor(hero.baseStats.defense * 1.06);
      awardAchievements(s, id => id.startsWith('hero_lv'));

      return s;
    }

    case 'UNLOCK_HERO': {
      const hero = s.heroes.find(h => h.id === action.heroId);
      if (!hero || hero.unlocked) return s;

      const cost = getHeroUnlockCost(action.heroId);
      if (s.gold < cost) return s;

      s.gold -= cost;
      hero.unlocked = true;
      hero.baseStats.hp = getHeroStats(hero, s).maxHp;
      s.activeHeroIds.push(hero.id);
      addLog(s, `🎉 ${hero.name} has joined your party!`, 'loot');
      s.notifications.push(`🎉 ${hero.name} unlocked!`);
      awardAchievements(s, id => id.startsWith('heroes_'));

      return s;
    }

    case 'SET_ACTIVE_HERO': {
      if (action.active) {
        if (!s.activeHeroIds.includes(action.heroId)) {
          s.activeHeroIds.push(action.heroId);
        }
      } else {
        s.activeHeroIds = s.activeHeroIds.filter(id => id !== action.heroId);
      }
      return s;
    }

    case 'EQUIP_ITEM': {
      const hero = s.heroes.find(h => h.id === action.heroId);
      const item = s.inventory.find(i => i.id === action.itemId);
      if (!hero || !item) return s;

      // Unequip current item in that slot
      const currentEquip = hero.equipment[item.slot];
      if (currentEquip) {
        s.inventory.push(currentEquip);
      }

      hero.equipment[item.slot] = item;
      hero.baseStats.hp = Math.min(hero.baseStats.hp, getHeroStats(hero, s).maxHp);
      s.inventory = s.inventory.filter(i => i.id !== action.itemId);
      return s;
    }

    case 'UNEQUIP_ITEM': {
      const hero = s.heroes.find(h => h.id === action.heroId);
      if (!hero) return s;

      const item = hero.equipment[action.slot];
      if (!item) return s;
      if (s.inventory.length >= 30) return s; // Inventory full

      s.inventory.push(item);
      hero.equipment[action.slot] = null;
      hero.baseStats.hp = Math.min(hero.baseStats.hp, getHeroStats(hero, s).maxHp);
      return s;
    }

    case 'SELL_ITEM': {
      const item = s.inventory.find(i => i.id === action.itemId);
      if (!item) return s;

      const value = getEquipmentSellValue(item);
      s.gold += value;
      s.totalGold += value;
      s.inventory = s.inventory.filter(i => i.id !== action.itemId);
      return s;
    }

    case 'SELL_ALL_ITEMS': {
      if (s.inventory.length === 0) return s;
      let totalValue = 0;
      for (const item of s.inventory) {
        totalValue += getEquipmentSellValue(item);
      }
      s.gold += totalValue;
      s.totalGold += totalValue;
      addLog(s, `💰 Sold ${s.inventory.length} items for ${totalValue}g`, 'loot');
      s.inventory = [];
      return s;
    }

    case 'SELL_ITEMS_BY_RARITY': {
      const toSell = s.inventory.filter(i => i.rarity === action.rarity);
      if (toSell.length === 0) return s;
      let totalValue = 0;
      for (const item of toSell) {
        totalValue += getEquipmentSellValue(item);
      }
      s.gold += totalValue;
      s.totalGold += totalValue;
      addLog(s, `💰 Sold ${toSell.length} ${action.rarity} items for ${totalValue}g`, 'loot');
      s.inventory = s.inventory.filter(i => i.rarity !== action.rarity);
      return s;
    }

    case 'BUY_MAX_HERO_LEVELS': {
      const hero = s.heroes.find(h => h.id === action.heroId);
      if (!hero || !hero.unlocked) return s;

      let bought = 0;
      while (true) {
        const cost = heroUpgradeCost(hero);
        if (s.gold < cost) break;
        s.gold -= cost;
        hero.level++;
        hero.xpToNext = xpForLevel(hero.level);
        hero.baseStats.maxHp = Math.floor(hero.baseStats.maxHp * 1.12);
        hero.baseStats.hp = getHeroStats(hero, s).maxHp;
        hero.baseStats.attack = Math.floor(hero.baseStats.attack * 1.08);
        hero.baseStats.defense = Math.floor(hero.baseStats.defense * 1.06);
        bought++;
        if (bought >= 1000) break; // Safety cap
      }
      if (bought > 0) awardAchievements(s, id => id.startsWith('hero_lv'));
      return s;
    }

    case 'BUY_MAX_PRESTIGE_UPGRADE': {
      const upgrade = s.prestigeUpgrades.find(u => u.id === action.upgradeId);
      if (!upgrade || upgrade.currentLevel >= upgrade.maxLevel) return s;

      let bought = 0;
      while (upgrade.currentLevel < upgrade.maxLevel) {
        const cost = getPrestigeUpgradeCost(upgrade);
        if (s.abyssShards < cost) break;
        s.abyssShards -= cost;
        upgrade.currentLevel++;
        bought++;
      }
      return s;
    }

    case 'USE_SKILL': {
      const hero = s.heroes.find(h => h.id === action.heroId);
      if (!hero || !hero.unlocked || !s.currentMonster || !hasLivingMonster(s)) return s;

      const skill = hero.skills.find(sk => sk.id === action.skillId);
      if (!skill || skill.currentCooldown > 0 || hero.level < skill.unlockLevel) return s;

      skill.currentCooldown = skill.cooldown;

      if (skill.id === 'war_cry') {
        s.dps = calculateDPS(s);
        const tapMult = getPrestigeMultiplier(s.prestigeUpgrades, 'tap');
        s.tapDamage = Math.floor((5 + s.dps * 0.1) * tapMult);
        addLog(s, `✨ ${hero.name} uses ${skill.name}! Team ATK +50% for 5s`, 'skill');
      } else if (skill.id === 'arcane_surge') {
        s.dps = calculateDPS(s);
        const tapMult = getPrestigeMultiplier(s.prestigeUpgrades, 'tap');
        s.tapDamage = Math.floor((5 + s.dps * 0.1) * tapMult);
        addLog(s, `✨ ${hero.name} uses ${skill.name}! ATK +100% for 3s`, 'skill');
      } else if (skill.id === 'frenzy') {
        s.dps = calculateDPS(s);
        const tapMult = getPrestigeMultiplier(s.prestigeUpgrades, 'tap');
        s.tapDamage = Math.floor((5 + s.dps * 0.1) * tapMult);
        addLog(s, `✨ ${hero.name} uses ${skill.name}! ATK +200%, DEF -50% for ${BLOOD_FRENZY_DURATION}s`, 'skill');
      } else if (skill.id === 'barrier') {
        addLog(s, `✨ ${hero.name} uses ${skill.name}! Team DEF +80% for 5s`, 'skill');
      } else if (skill.effect === 'heal') {
        let totalHeal = 0;
        for (const h of getActiveHeroes(s)) {
          const maxHp = getHeroStats(h, s).maxHp;
          const healAmount = Math.floor(maxHp * (skill.effectValue ?? 0.3));
          const previousHp = h.baseStats.hp;
          h.baseStats.hp = Math.min(maxHp, previousHp + healAmount);
          totalHeal += Math.max(0, h.baseStats.hp - previousHp);
        }
        addLog(s, `✨ ${hero.name} uses ${skill.name}! Healed ${Math.round(totalHeal)} total HP`, 'skill');
      } else if (skill.id === 'poison') {
        // Preserve the previous attack-scaled damage budget, but deliver it
        // over the advertised five seconds rather than as an instant strike.
        const stats = getHeroStats(hero, s);
        const totalDamage = Math.floor(skill.damage * (stats.attack / 15));
        s.currentMonster = { ...s.currentMonster, poison: { totalDamage, elapsedMs: 0 } };
        addLog(s, `☠️ ${hero.name} uses ${skill.name}! ${totalDamage} damage over 5s`, 'skill');
      } else if (skill.damage > 0) {
        const stats = getHeroStats(hero, s);
        const isCrit = skill.id === 'backstab' || skill.id === 'snipe';
        const executeMultiplier = skill.id === 'assassinate' &&
          s.currentMonster.hp <= s.currentMonster.maxHp * ASSASSINATE_HP_THRESHOLD ? ASSASSINATE_MULTIPLIER : 1;
        // Deathwish scales with the caster's missing effective HP, not the
        // monster's HP or the unmodified base maximum. The full-health
        // baseline is unchanged, and gear or prestige health counts.
        const deathwishMultiplier = skill.id === 'deathwish' && stats.maxHp > 0
          ? 2 - Math.min(1, Math.max(0, hero.baseStats.hp / stats.maxHp)) : 1;
        const dmg = Math.floor(isCrit
          ? skill.damage * stats.attack * stats.critDamage / 15
          : skill.damage * (stats.attack / 15) * executeMultiplier * deathwishMultiplier);
        if (isCrit) s.events.push('criticalHit');
        s.currentMonster = { ...s.currentMonster, hp: s.currentMonster.hp - dmg };
        if (skill.effect === 'stun' && s.currentMonster.hp > 0) {
          const duration = skill.effectValue ?? 0;
          s.currentMonster.stunRemaining = Math.max(s.currentMonster.stunRemaining ?? 0, duration);
        }
        const stunText = skill.effect === 'stun' && s.currentMonster.hp > 0
          ? ` Stunned for ${(s.currentMonster.stunRemaining ?? 0).toFixed(1)}s.` : '';
        const damageMultiplier = executeMultiplier * deathwishMultiplier;
        const executeText = damageMultiplier > 1 ? ' (' + Number(damageMultiplier.toFixed(2)) + 'x damage)' : '';
        addLog(s, `💥 ${hero.name} uses ${skill.name}! ${dmg} ${isCrit ? 'critical ' : ''}damage!${executeText}${stunText}`, 'skill');

        s.floatingNumbers.push({
          id: Date.now() + Math.random(),
          value: isCrit ? `${dmg}!` : `${dmg}`,
          x: 30 + Math.random() * 40,
          y: 15 + Math.random() * 25,
          color: isCrit ? '#fbbf24' : '#a78bfa',
          timestamp: Date.now(),
          type: isCrit ? 'crit' : 'normal',
        });
      }

      return s;
    }

    case 'SHOW_PRESTIGE_CONFIRM': {
      s.showPrestigeConfirm = canPrestige(s);
      return s;
    }

    case 'DISMISS_PRESTIGE_CONFIRM': {
      s.showPrestigeConfirm = false;
      return s;
    }

    case 'PRESTIGE': {
      if (!canPrestige(s)) return s;

      const shards = calculatePrestigeShards(s);
      s.abyssShards += shards;
      s.totalAbyssShards += shards;
      s.prestigeCount++;

      // Keep prestige upgrades and achievements
      const keepUpgrades = s.prestigeUpgrades;
      const keepAchievements = s.achievements;
      const keepShards = s.abyssShards;
      const keepTotalShards = s.totalAbyssShards;
      const keepPrestigeCount = s.prestigeCount;
      const keepTotalGold = s.totalGold;
      const keepMonstersKilled = s.monstersKilled;
      const keepBossesKilled = s.bossesKilled;
      const keepTapCount = s.tapCount;
      const keepHighestFloor = s.highestFloor;
      const keepTotalPlayTime = s.totalPlayTime;

      // Reset to initial state
      const fresh = createInitialState();
      Object.assign(s, fresh);

      // Restore persistent data
      s.prestigeUpgrades = keepUpgrades;
      for (const hero of s.heroes) hero.baseStats.hp = getHeroStats(hero, s).maxHp;
      s.achievements = keepAchievements;
      s.abyssShards = keepShards;
      s.totalAbyssShards = keepTotalShards;
      s.prestigeCount = keepPrestigeCount;
      s.totalGold = keepTotalGold;
      s.monstersKilled = keepMonstersKilled;
      s.bossesKilled = keepBossesKilled;
      s.bossesKilledAtLastPrestige = keepBossesKilled;
      s.tapCount = keepTapCount;
      s.highestFloor = keepHighestFloor;
      s.totalPlayTime = keepTotalPlayTime;
      s.showPrestigeConfirm = false;

      // Apply start bonuses
      const startGold = getPrestigeFlat(s.prestigeUpgrades, 'startGold');
      // Dimensional Skip adds floors to the ordinary starting floor (1).
      const startFloor = fresh.currentFloor + Math.floor(getPrestigeFlat(s.prestigeUpgrades, 'startFloor'));

      s.gold = startGold;
      if (startFloor > 1) {
        s.currentFloor = startFloor;
        s.highestFloor = Math.max(s.highestFloor, startFloor);
        s.monstersOnFloor = getMonstersPerFloor(startFloor);
        s.monstersRemainingOnFloor = s.monstersOnFloor;
        s.currentMonster = spawnMonster(startFloor, false);
      }

      addLog(s, `🔄 PRESTIGE #${s.prestigeCount}! Earned ${shards} Abyss Shards!`, 'prestige');
      s.notifications.push(`🔄 Prestige complete! +${shards} Abyss Shards`);
      s.events.push('prestige');

      return s;
    }

    case 'MONSTER_DEATH_DONE': {
      if (!state.monsterDying) return state;
      s.monsterDying = false;
      s.currentMonster = null;
      return s;
    }

    case 'BUY_PRESTIGE_UPGRADE': {
      const upgrade = s.prestigeUpgrades.find(u => u.id === action.upgradeId);
      if (!upgrade || upgrade.currentLevel >= upgrade.maxLevel) return s;

      const cost = getPrestigeUpgradeCost(upgrade);
      if (s.abyssShards < cost) return s;

      s.abyssShards -= cost;
      upgrade.currentLevel++;
      return s;
    }

    case 'SET_TAB': {
      s.activeTab = action.tab;
      return s;
    }

    case 'TOGGLE_AUTO_PROGRESS': {
      s.autoProgressEnabled = !s.autoProgressEnabled;
      return s;
    }

    case 'DISMISS_OFFLINE': {
      s.showOfflineEarnings = false;
      s.offlineEarnings = null;
      return s;
    }

    case 'CLEAR_NOTIFICATIONS': {
      s.notifications = [];
      return s;
    }

    case 'LOAD_SAVE': {
      // Merge save data with initial state to handle new fields
      const initial = createInitialState();
      return { ...initial, ...action.state } as GameState;
    }

    default:
      return s;
  }
}

// Calculate offline earnings
export function calculateOfflineEarnings(state: GameState): { gold: number; time: number } {
  const now = Date.now();
  const offlineMs = now - state.lastOnlineTime;
  const maxOfflineMs = 8 * 60 * 60 * 1000; // 8 hours max
  const effectiveMs = Math.min(offlineMs, maxOfflineMs);

  if (effectiveMs < 60000) return { gold: 0, time: 0 }; // Less than 1 minute

  const goldMult = getPrestigeMultiplier(state.prestigeUpgrades, 'gold');
  // Temporary five-second buffs cannot apply throughout eight idle hours.
  const dps = calculateDPS(state, false);
  // Offline earns 50% of DPS rate in gold
  const goldPerSecond = dps * 0.5 * goldMult;
  const totalGold = Math.floor(goldPerSecond * (effectiveMs / 1000));

  return { gold: totalGold, time: effectiveMs };
}

export function getHeroUpgradeCost(hero: Hero): number {
  return heroUpgradeCost(hero);
}

export function getHeroStats(hero: Hero, state: GameState, teamAttackMultiplier = getTeamAttackMultiplier(state), personalAttackMultiplier = getPersonalAttackMultiplier(hero)) {
  const active = state.activeHeroIds.includes(hero.id);
  return getHeroEffectiveStats(hero, state.prestigeUpgrades, (active ? teamAttackMultiplier : 1) * personalAttackMultiplier, (active ? getTeamDefenseMultiplier(state) : 1) * getPersonalDefenseMultiplier(hero));
}
