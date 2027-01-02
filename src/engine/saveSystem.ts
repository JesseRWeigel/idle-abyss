import { GameState } from './types';
import { createInitialState } from './gameEngine';
import { ASSASSINATE_DESCRIPTION, BLOOD_FRENZY_DESCRIPTION, DEATHWISH_DESCRIPTION } from '../data/heroes';
import { createAchievements } from '../data/achievements';

const SAVE_KEY = 'idle_abyss_save';
const SAVE_INTERVAL = 30000; // 30 seconds

function serializeGame(state: GameState): string {
  const now = Date.now();
  const saveData = {
    ...state,
    // Strip non-serializable and transient data
    combatLog: [],
    floatingNumbers: [],
    showOfflineEarnings: false,
    offlineEarnings: null,
    showPrestigeConfirm: false,
    achievements: state.achievements.map(a => ({ id: a.id, unlocked: a.unlocked })),
    lastOnlineTime: now,
    lastSaveTime: now,
  };
  return JSON.stringify(saveData);
}

export function saveGame(state: GameState): boolean {
  try {
    localStorage.setItem(SAVE_KEY, serializeGame(state));
    return true;
  } catch (e) {
    console.warn('Failed to save game:', e);
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

const EQUIP_SLOTS = ['weapon', 'armor', 'accessory'] as const;
const EQUIP_RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary'];

// Items appear in the equipment panel and affect combat arithmetic and resale
// value. Preserve the full save if a present item cannot safely be used.
function validEquipment(item: unknown): boolean {
  return isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string' &&
    typeof item.emoji === 'string' && EQUIP_SLOTS.some(slot => slot === item.slot) &&
    EQUIP_RARITIES.some(rarity => rarity === item.rarity) &&
    isNonnegativeNumber(item.level) && Number.isInteger(item.level) && item.level >= 1 &&
    isRecord(item.stats) && Object.values(item.stats).every(isNonnegativeNumber);
}

// Permanent upgrades influence combat, offline income, and purchases. A
// malformed entry must not silently reset shard spending or poison arithmetic.
function validPrestigeUpgrade(upgrade: unknown): boolean {
  return isRecord(upgrade) && typeof upgrade.id === 'string' && typeof upgrade.name === 'string' &&
    typeof upgrade.description === 'string' && typeof upgrade.emoji === 'string' &&
    typeof upgrade.effect === 'string' && isNonnegativeNumber(upgrade.effectPerLevel) &&
    isNonnegativeNumber(upgrade.cost) && Number.isInteger(upgrade.cost) && upgrade.cost >= 1 &&
    isNonnegativeNumber(upgrade.maxLevel) && Number.isInteger(upgrade.maxLevel) &&
    isNonnegativeNumber(upgrade.currentLevel) && Number.isInteger(upgrade.currentLevel) &&
    upgrade.currentLevel <= upgrade.maxLevel;
}

// The roster is used by both the first render and the combat loop. A null
// or overflowed nested stat is not a fresh hero: keep the original save for
// recovery rather than crashing or letting autosave persist corrupted progress.
function validHeroProgress(hero: unknown): boolean {
  if (!isRecord(hero) || typeof hero.id !== 'string' || typeof hero.unlocked !== 'boolean' ||
      !isNonnegativeNumber(hero.level) || !Number.isInteger(hero.level) || hero.level < 1 ||
      !isNonnegativeNumber(hero.xp) || !isNonnegativeNumber(hero.xpToNext) || hero.xpToNext < 1 ||
      !isRecord(hero.baseStats) || !isRecord(hero.equipment) || !Array.isArray(hero.skills)) return false;
  const stats = hero.baseStats;
  if (!['hp', 'maxHp', 'attack', 'defense', 'speed', 'critChance', 'critDamage'].every(key =>
    isNonnegativeNumber(stats[key]))) return false;
  const equipment = hero.equipment;
  if (!EQUIP_SLOTS.every(slot => {
    const item = equipment[slot];
    return item === undefined || item === null ||
      (isRecord(item) && item.slot === slot && validEquipment(item));
  })) return false;
  return hero.skills.every(skill =>
    isRecord(skill) && typeof skill.id === 'string' &&
    typeof skill.name === 'string' && typeof skill.description === 'string' &&
    isNonnegativeNumber(skill.currentCooldown) &&
    isNonnegativeNumber(skill.cooldown) && skill.cooldown > 0 &&
    isNonnegativeNumber(skill.damage) &&
    isNonnegativeNumber(skill.unlockLevel) && Number.isInteger(skill.unlockLevel) && skill.unlockLevel >= 1 &&
    (skill.effect === undefined || ['heal', 'buff_attack', 'buff_defense', 'aoe', 'stun'].some(effect => effect === skill.effect)) &&
    (skill.effectValue === undefined || isNonnegativeNumber(skill.effectValue)));
}

// Encounter records feed the first render, offline DPS and the next combat
// tick. Health may be negative after a lethal tap but before kill accounting.
function validMonster(monster: unknown): boolean {
  if (!isRecord(monster) || typeof monster.id !== 'string' ||
      typeof monster.name !== 'string' || typeof monster.emoji !== 'string' ||
      typeof monster.isBoss !== 'boolean' ||
      typeof monster.hp !== 'number' || !Number.isFinite(monster.hp) ||
      !isNonnegativeNumber(monster.maxHp) || monster.maxHp <= 0 ||
      !['attack', 'defense', 'speed', 'goldReward', 'xpReward'].every(key =>
        isNonnegativeNumber(monster[key]))) return false;
  if (monster.stunRemaining !== undefined && !isNonnegativeNumber(monster.stunRemaining)) return false;
  const poison = monster.poison;
  return poison === undefined || (isRecord(poison) &&
    isNonnegativeNumber(poison.totalDamage) && isNonnegativeNumber(poison.elapsedMs));
}

function restoreGame(raw: string | null): GameState | null {
  try {
    if (raw === null) return null;

    const data = JSON.parse(raw);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
    // A syntactically valid JSON object can still contain corrupted progress.
    // Reject present invalid values instead of loading them into arithmetic
    // and autosaving the resulting damage. Missing legacy fields still use defaults.
    for (const field of ['gold', 'totalGold', 'abyssShards', 'totalAbyssShards', 'lastOnlineTime', 'lastSaveTime', 'totalPlayTime']) {
      if (Object.hasOwn(data, field) && (!Number.isFinite(data[field]) || data[field] < 0)) return null;
    }
    for (const field of ['currentFloor', 'highestFloor', 'monstersOnFloor', 'monstersRemainingOnFloor', 'monstersKilled', 'bossesKilled', 'bossesKilledAtLastPrestige', 'prestigeCount', 'tapCount']) {
      const minimum = field === 'monstersRemainingOnFloor' ? -1 :
        field === 'currentFloor' || field === 'highestFloor' || field === 'monstersOnFloor' ? 1 : 0;
      if (Object.hasOwn(data, field) && (!Number.isInteger(data[field]) || data[field] < minimum)) return null;
    }
    if (Object.hasOwn(data, 'heroes') && (!Array.isArray(data.heroes) || !data.heroes.every(validHeroProgress))) return null;
    // A present party selection must be a list of hero IDs. Empty selections
    // are intentional, and missing selections in legacy saves use defaults.
    if (Object.hasOwn(data, 'activeHeroIds') && (!Array.isArray(data.activeHeroIds) ||
        !data.activeHeroIds.every((id: unknown) => typeof id === 'string'))) return null;
    if (Object.hasOwn(data, 'inventory') && (!Array.isArray(data.inventory) || !data.inventory.every(validEquipment))) return null;
    if (Object.hasOwn(data, 'prestigeUpgrades') && (!Array.isArray(data.prestigeUpgrades) ||
        !data.prestigeUpgrades.every(validPrestigeUpgrade))) return null;
    // Already rewarded dying encounters are discarded below; an active
    // encounter must be safe to resume, otherwise keep the original bytes.
    if (data.monsterDying !== true && data.currentMonster != null &&
        !validMonster(data.currentMonster)) return null;
    const initial = createInitialState();

    // Restore achievements with their condition functions
    const freshAchievements = createAchievements();
    const savedAchievementState = data.achievements || [];
    const achievements = freshAchievements.map(a => {
      const saved = savedAchievementState.find((sa: { id: string; unlocked: boolean }) => sa.id === a.id);
      return { ...a, unlocked: saved?.unlocked ?? false };
    });

    // A null monster is a valid saved transition between encounters. Let the
    // next engine tick spawn at the saved floor, not createInitialState's floor 1.
    const remaining = data.monstersRemainingOnFloor ?? initial.monstersRemainingOnFloor;
    const savedMonster = data.monsterDying === true ? null : data.currentMonster ?? null;
    // Earlier saves can contain the phantom ordinary monster at the boss
    // boundary instead of an empty transition. It must not earn another reward.
    const currentMonster = remaining <= 0 && savedMonster?.isBoss === false ? null : savedMonster;

    // Prompts belong to the current session, not to saved progress.
    return {
      ...initial,
      ...data,
      achievements,
      heroes: (data.heroes as GameState['heroes'] | undefined ?? initial.heroes).map(hero =>
        hero.id === 'berserker' || hero.id === 'shadow' ? { ...hero, skills: hero.skills.map(skill =>
          hero.id === 'berserker' && skill.id === 'frenzy' ? { ...skill, description: BLOOD_FRENZY_DESCRIPTION } :
            hero.id === 'berserker' && skill.id === 'deathwish' ? { ...skill, description: DEATHWISH_DESCRIPTION } :
            hero.id === 'shadow' && skill.id === 'assassinate' ? { ...skill, description: ASSASSINATE_DESCRIPTION } : skill
        ) } : hero
      ),
      combatLog: [],
      floatingNumbers: [],
      showOfflineEarnings: false,
      offlineEarnings: null,
      showPrestigeConfirm: false,
      notifications: [],
      // A dying monster has already granted its rewards. Resume at the next spawn.
      currentMonster,
      // A boss-active flag without a monster cannot advance. Recover older
      // saves stranded by the previous null-monster fallback at the boundary.
      monstersRemainingOnFloor: currentMonster === null && remaining < 0 ? 0 : remaining,
      monsterDying: false,
      events: [],
    };
  } catch (e) {
    console.warn('Failed to load save:', e);
    return null;
  }
}

export function loadGame(): GameState | null {
  try {
    return restoreGame(localStorage.getItem(SAVE_KEY));
  } catch (e) {
    console.warn('Failed to read save:', e);
    return null;
  }
}

export type SaveResult = 'saved' | 'failed' | 'conflict' | 'unreadable';

// Each mounted game owns the exact bytes it loaded or most recently saved.
// A different tab can advance those bytes. Never let this stale session replace
// them on its next autosave, visibility change or unload.
export function createSaveSession() {
  let expectedRaw: string | null | undefined;
  try {
    expectedRaw = localStorage.getItem(SAVE_KEY);
  } catch (e) {
    console.warn('Failed to read save:', e);
  }
  const loaded = restoreGame(expectedRaw ?? null);
  // Failed restoration is not an empty save slot. Preserve the original bytes
  // for recovery instead of letting a new game overwrite them.
  const unreadable = typeof expectedRaw === 'string' && loaded === null;
  const initialStatus: SaveResult = unreadable ? 'unreadable' : expectedRaw === undefined ? 'failed' : 'saved';
  let conflicted = false;

  const checkRaw = (raw: string | null): boolean => {
    if (expectedRaw === undefined && raw === null) {
      // Storage was unavailable on startup, but is now known to be empty.
      expectedRaw = null;
    }
    if (raw !== expectedRaw) conflicted = true;
    return conflicted;
  };

  return {
    loaded,
    initialStatus,
    hasConflict(): boolean {
      if (conflicted) return true;
      try {
        return checkRaw(localStorage.getItem(SAVE_KEY));
      } catch {
        return false; // A temporary read failure is not proof of a conflict.
      }
    },
    save(state: GameState): SaveResult {
      if (conflicted) return 'conflict';
      try {
        if (checkRaw(localStorage.getItem(SAVE_KEY))) return 'conflict';
        if (unreadable) return 'unreadable';
        const raw = serializeGame(state);
        localStorage.setItem(SAVE_KEY, raw);
        expectedRaw = raw;
        return 'saved';
      } catch (e) {
        console.warn('Failed to save game:', e);
        return unreadable ? 'unreadable' : 'failed';
      }
    },
  };
}

export function deleteSave(): void {
  localStorage.removeItem(SAVE_KEY);
}

export function hasSave(): boolean {
  return localStorage.getItem(SAVE_KEY) !== null;
}

export { SAVE_INTERVAL, SAVE_KEY };
