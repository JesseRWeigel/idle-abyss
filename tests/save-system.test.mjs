import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Load the actual TypeScript engine and save module through Vite, without a browser
// or additional test dependencies. A fresh in-memory save stands in for localStorage.
let PrestigePanel;
let server, createInitialState, gameReducer, getHeroStats, calculateOfflineEarnings, getMonstersPerFloor, spawnMonster, saveGame, loadGame, createSaveSession;
const storage = new Map();
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
before(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, String(value)); },
    },
  });
  server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  ({ PrestigePanel } = await server.ssrLoadModule('/src/components/PrestigePanel.tsx'));
  ({ createInitialState, gameReducer, getHeroStats, calculateOfflineEarnings } = await server.ssrLoadModule('/src/engine/gameEngine.ts'));
  ({ getMonstersPerFloor, spawnMonster } = await server.ssrLoadModule('/src/data/monsters.ts'));
  ({ saveGame, loadGame, createSaveSession } = await server.ssrLoadModule('/src/engine/saveSystem.ts'));
});
after(async () => {
  await server?.close();
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else delete globalThis.localStorage;
});
beforeEach(() => storage.clear());

function deadNormalMonster(floor, remaining) {
  const state = createInitialState();
  state.currentFloor = state.highestFloor = floor;
  state.monstersOnFloor = getMonstersPerFloor(floor);
  state.monstersRemainingOnFloor = remaining;
  state.currentMonster = { ...spawnMonster(floor, false), hp: 0 };
  return state;
}

const tick = state => gameReducer(state, { type: 'TICK', dt: 0 });
const roundTrip = state => {
  assert.equal(saveGame(state), true);
  const restored = loadGame();
  assert.ok(restored);
  return restored;
};

test('reloading between the final ordinary kill and boss spawn does not substitute a floor-one enemy', () => {
  const rewarded = tick(deadNormalMonster(20, 1));
  assert.equal(rewarded.monsterDying, true);
  assert.equal(rewarded.monstersRemainingOnFloor, 0);
  const between = gameReducer(rewarded, { type: 'MONSTER_DEATH_DONE' });
  assert.equal(between.currentMonster, null);
  const restored = roundTrip(between);
  assert.equal(restored.currentMonster, null);
  const boss = tick(restored);
  assert.equal(boss.currentFloor, 20);
  assert.equal(boss.currentMonster?.isBoss, true);
  assert.equal(boss.monstersRemainingOnFloor, -1);
  assert.equal(boss.monstersKilled, rewarded.monstersKilled);
  assert.equal(boss.gold, rewarded.gold);
});

test('an ordinary inter-spawn save resumes on the same higher floor without a phantom kill', () => {
  const rewarded = tick(deadNormalMonster(20, 3));
  const between = gameReducer(rewarded, { type: 'MONSTER_DEATH_DONE' });
  const restored = roundTrip(between);
  assert.equal(restored.currentMonster, null);
  const next = tick(restored);
  assert.equal(next.currentFloor, 20);
  assert.equal(next.currentMonster?.isBoss, false);
  assert.ok(next.currentMonster?.maxHp > 35, 'expected a floor-20 enemy, not a starting enemy');
  assert.equal(next.monstersRemainingOnFloor, 2);
  assert.equal(next.gold, rewarded.gold);
  assert.equal(next.monstersKilled, rewarded.monstersKilled);
});

test('an already rewarded dying monster stays absent after loading', () => {
  const rewarded = tick(deadNormalMonster(3, 1));
  const restored = roundTrip(rewarded);
  assert.equal(restored.currentMonster, null);
  assert.equal(restored.monsterDying, false);
  const next = tick(restored);
  assert.equal(next.currentMonster?.isBoss, true);
  assert.equal(next.monstersKilled, rewarded.monstersKilled);
  assert.equal(next.gold, rewarded.gold);
});

test('active monster and boss phase survive an ordinary save', () => {
  const state = createInitialState();
  state.currentFloor = state.highestFloor = 20;
  state.currentMonster = { ...spawnMonster(20, true), hp: 100 };
  state.monstersRemainingOnFloor = -1;
  const restored = roundTrip(state);
  assert.deepEqual(restored.currentMonster, state.currentMonster);
  assert.equal(restored.monstersRemainingOnFloor, -1);
});

test('a stranded boss-phase save with no monster can recover without changing rewards or floor', () => {
  // Earlier versions could leave this impossible phase after loading a floor-one
  // enemy at the boss boundary and rewarding it as a normal monster.
  const state = createInitialState();
  state.currentFloor = state.highestFloor = 20;
  state.monstersOnFloor = getMonstersPerFloor(20);
  state.monstersRemainingOnFloor = -1;
  state.currentMonster = null;
  state.gold = state.totalGold = 123;
  // These already-earned milestones are not part of the recovery.
  for (const achievement of state.achievements) achievement.unlocked = achievement.condition(state);
  const restored = roundTrip(state);
  assert.equal(restored.currentMonster, null);
  assert.equal(restored.monstersRemainingOnFloor, 0);
  const next = tick(restored);
  assert.equal(next.currentMonster?.isBoss, true);
  assert.equal(next.currentFloor, 20);
  assert.equal(next.monstersKilled, 0);
  assert.equal(next.gold, 123);
});


test('a legacy phantom ordinary monster at the boss boundary is discarded without a reward', () => {
  for (const remaining of [0, -1]) {
    const state = createInitialState();
    state.currentFloor = state.highestFloor = 20;
    state.monstersOnFloor = getMonstersPerFloor(20);
    state.monstersRemainingOnFloor = remaining;
    // The old loader inserted its initial floor-one monster at this boundary.
    state.currentMonster = { ...spawnMonster(1, false), hp: 1 };
    state.gold = state.totalGold = 123;
    for (const achievement of state.achievements) achievement.unlocked = achievement.condition(state);
    const restored = roundTrip(state);
    assert.equal(restored.currentMonster, null);
    assert.equal(restored.monstersRemainingOnFloor, 0);
    const next = tick(restored);
    assert.equal(next.currentMonster?.isBoss, true);
    assert.equal(next.monstersKilled, 0);
    assert.equal(next.gold, 123);
  }
});

test('a legacy save without the monster field spawns at the saved floor', () => {
  const state = createInitialState();
  state.currentFloor = state.highestFloor = 20;
  state.monstersOnFloor = getMonstersPerFloor(20);
  state.monstersRemainingOnFloor = 2;
  assert.equal(saveGame(state), true);
  const data = JSON.parse(storage.get('idle_abyss_save'));
  delete data.currentMonster;
  storage.set('idle_abyss_save', JSON.stringify(data));
  const restored = loadGame();
  assert.equal(restored.currentMonster, null);
  const next = tick(restored);
  assert.equal(next.currentFloor, 20);
  assert.ok(next.currentMonster?.maxHp > 35);
  assert.equal(next.monstersRemainingOnFloor, 2);
});

test('used hero skills recover while the hero is benched and can be used again', () => {
  const state = createInitialState();
  state.currentMonster.hp = 1000;
  state.currentMonster.maxHp = 1000;
  const used = gameReducer(state, { type: 'USE_SKILL', heroId: 'knight', skillId: 'shield_bash' });
  const bench = gameReducer(used, { type: 'SET_ACTIVE_HERO', heroId: 'knight', active: false });
  assert.equal(bench.heroes[0].skills[0].currentCooldown, 8);
  const partiallyReady = gameReducer(bench, { type: 'TICK', dt: 2000 });
  assert.equal(partiallyReady.heroes[0].skills[0].currentCooldown, 6);
  const ready = gameReducer(partiallyReady, { type: 'TICK', dt: 6000 });
  assert.equal(ready.heroes[0].skills[0].currentCooldown, 0);
  assert.equal(ready.currentMonster.hp, used.currentMonster.hp);
  const usedAgain = gameReducer(ready, { type: 'USE_SKILL', heroId: 'knight', skillId: 'shield_bash' });
  assert.ok(usedAgain.currentMonster.hp < ready.currentMonster.hp);
  assert.equal(usedAgain.heroes[0].skills[0].currentCooldown, 8);
});

test('unlocked skill cooldowns continue during the monster death transition', () => {
  const state = createInitialState();
  state.monsterDying = true;
  state.currentMonster.hp = 0;
  state.heroes[0].skills[0].currentCooldown = 2;
  const next = gameReducer(state, { type: 'TICK', dt: 500 });
  assert.equal(next.heroes[0].skills[0].currentCooldown, 1.5);
  assert.equal(next.monstersKilled, state.monstersKilled);
  assert.equal(next.gold, state.gold);
  assert.equal(next.monsterDying, true);
  assert.equal(state.heroes[0].skills[0].currentCooldown, 2);
});

test('skill cooldowns keep ticking once each even if a teammate kills before they attack', () => {
  const state = createInitialState();
  state.heroes[1].unlocked = true;
  state.activeHeroIds.push(state.heroes[1].id);
  state.heroes[0].skills[0].currentCooldown = 1;
  state.heroes[1].skills[0].currentCooldown = 1;
  state.currentMonster.hp = 0;
  const next = gameReducer(state, { type: 'TICK', dt: 500 });
  assert.equal(next.heroes[0].skills[0].currentCooldown, 0.5);
  assert.equal(next.heroes[1].skills[0].currentCooldown, 0.5);
  assert.equal(next.monstersKilled, 1);
});

function bossAtFloor(floor) {
  const state = createInitialState();
  state.currentFloor = state.highestFloor = floor;
  state.monstersOnFloor = getMonstersPerFloor(floor);
  state.monstersRemainingOnFloor = -1;
  state.currentMonster = { ...spawnMonster(floor, true), hp: 0 };
  // Avoid unrelated achievement rewards in the comparison.
  for (const achievement of state.achievements) achievement.unlocked = true;
  return state;
}

test('turning off auto-advance repeats the completed floor and grants its boss reward exactly once', () => {
  const state = bossAtFloor(20);
  const farming = gameReducer(state, { type: 'TOGGLE_AUTO_PROGRESS' });
  assert.equal(farming.autoProgressEnabled, false);

  const rewarded = tick(farming);
  assert.equal(rewarded.currentFloor, 20);
  assert.equal(rewarded.highestFloor, 20);
  assert.equal(rewarded.bossesKilled, 1);
  assert.equal(rewarded.monstersKilled, 1);
  assert.equal(rewarded.monstersRemainingOnFloor, getMonstersPerFloor(20));
  assert.equal(rewarded.gold, state.currentMonster.goldReward);
  const restored = roundTrip(rewarded);
  assert.equal(restored.autoProgressEnabled, false);
  const next = tick(restored);
  assert.equal(next.currentFloor, 20);
  assert.equal(next.currentMonster?.isBoss, false);
  assert.equal(next.bossesKilled, 1);
  assert.equal(next.monstersKilled, 1);
  assert.equal(next.gold, rewarded.gold);
});

test('turning auto-advance back on advances only when the next boss is defeated', () => {
  const state = bossAtFloor(20);
  const farming = gameReducer(state, { type: 'TOGGLE_AUTO_PROGRESS' });
  const repeat = tick(farming);
  assert.equal(repeat.currentFloor, 20);
  const between = gameReducer(repeat, { type: 'MONSTER_DEATH_DONE' });
  const resumed = gameReducer(between, { type: 'TOGGLE_AUTO_PROGRESS' });
  assert.equal(resumed.currentFloor, 20);
  assert.equal(resumed.autoProgressEnabled, true);

  const onNextBoss = { ...resumed, currentMonster: { ...spawnMonster(20, true), hp: 0 }, monstersRemainingOnFloor: -1 };
  const next = tick(onNextBoss);
  assert.equal(next.currentFloor, 21);
  assert.equal(next.highestFloor, 21);
  assert.equal(next.monstersRemainingOnFloor, getMonstersPerFloor(21));
  assert.equal(next.bossesKilled, 2);
});

test('default auto-advance and legacy saves without the preference still advance floors', () => {
  const state = bossAtFloor(20);
  assert.equal(state.autoProgressEnabled, true);
  const next = tick(state);
  assert.equal(next.currentFloor, 21);
  assert.equal(next.highestFloor, 21);

  assert.equal(saveGame(state), true);
  const data = JSON.parse(storage.get('idle_abyss_save'));
  delete data.autoProgressEnabled;
  storage.set('idle_abyss_save', JSON.stringify(data));
  const restored = loadGame();
  assert.equal(restored.autoProgressEnabled, true);
  assert.equal(tick(restored).currentFloor, 21);
});

test('Dimensional Skip starts two floors beyond the normal starting floor per upgrade level', () => {
  for (const level of [0, 1, 3, 10]) {
    const state = bossAtFloor(10);
    state.bossesKilled = 9;
    state.prestigeUpgrades.find(u => u.id === 'start_floor').currentLevel = level;
    const reset = gameReducer(state, { type: 'PRESTIGE' });
    const expected = 1 + 2 * level;
    assert.equal(reset.currentFloor, expected);
    assert.equal(reset.highestFloor, Math.max(10, expected));
    assert.equal(reset.monstersOnFloor, getMonstersPerFloor(expected));
    assert.equal(reset.monstersRemainingOnFloor, getMonstersPerFloor(expected));
    assert.equal(reset.currentMonster.isBoss, false);
    assert.equal(reset.prestigeCount, 1);
    const restored = roundTrip(reset);
    assert.equal(restored.currentFloor, expected);
    assert.equal(restored.highestFloor, reset.highestFloor);
    assert.deepEqual(restored.currentMonster, reset.currentMonster);
  }
});

test('a skill cannot spend its cooldown on a monster that has already been defeated', () => {
  for (const monsterDying of [false, true]) {
    const state = createInitialState();
    state.currentMonster.hp = 0;
    state.monsterDying = monsterDying;
    const attempted = gameReducer(state, { type: 'USE_SKILL', heroId: 'knight', skillId: 'shield_bash' });
    assert.equal(attempted.heroes[0].skills[0].currentCooldown, 0);
    assert.equal(attempted.currentMonster.hp, 0);
    assert.equal(attempted.combatLog.length, state.combatLog.length);
    const next = { ...attempted, monsterDying: false, currentMonster: { ...spawnMonster(1, false), hp: 1000 } };
    const used = gameReducer(next, { type: 'USE_SKILL', heroId: 'knight', skillId: 'shield_bash' });
    assert.equal(used.heroes[0].skills[0].currentCooldown, 8);
    assert.ok(used.currentMonster.hp < next.currentMonster.hp);
  }
});

test('a stale game session cannot overwrite progress saved by another tab', () => {
  const state = createInitialState();
  state.gold = 100;
  assert.equal(saveGame(state), true);
  const first = createSaveSession();
  const second = createSaveSession();

  assert.equal(first.loaded.gold, 100);
  assert.equal(second.loaded.gold, 100);
  const upgraded = gameReducer(gameReducer(first.loaded, { type: 'UPGRADE_HERO', heroId: 'knight' }), { type: 'UPGRADE_HERO', heroId: 'knight' });
  assert.equal(first.save(upgraded), 'saved');
  const newer = storage.get('idle_abyss_save');

  assert.equal(second.hasConflict(), true);
  assert.equal(second.save(second.loaded), 'conflict');
  assert.equal(storage.get('idle_abyss_save'), newer);

  // Reopening starts from the preserved progress, transfers the write token,
  // and lets the player continue normally.
  const reopened = createSaveSession();
  assert.equal(reopened.loaded.gold, 78);
  assert.equal(reopened.loaded.heroes[0].level, 3);
  const next = gameReducer(reopened.loaded, { type: 'UPGRADE_HERO', heroId: 'knight' });
  assert.equal(reopened.save(next), 'saved');
  assert.equal(first.save(upgraded), 'conflict', 'guard even without a storage event');
  assert.equal(loadGame().heroes[0].level, 4);
  assert.equal(loadGame().gold, 63);
});

test('two sessions initially opened without a save cannot overwrite the first save', () => {
  const first = createSaveSession();
  const second = createSaveSession();
  assert.equal(first.loaded, null);
  assert.equal(second.loaded, null);
  const state = createInitialState();
  state.gold = 99;
  assert.equal(first.save(state), 'saved');
  assert.equal(second.save(createInitialState()), 'conflict');
  assert.equal(loadGame().gold, 99);
});

test('storage failures remain retryable, but a recovered read cannot overwrite an existing unknown save', () => {
  const state = createInitialState();
  state.gold = 80;
  assert.equal(saveGame(state), true);
  const session = createSaveSession();
  const setItem = localStorage.setItem;
  try {
    localStorage.setItem = () => { throw new Error('quota'); };
    assert.equal(session.save({ ...state, gold: 70 }), 'failed');
    assert.equal(loadGame().gold, 80);
  } finally {
    localStorage.setItem = setItem;
  }
  assert.equal(session.save({ ...state, gold: 70 }), 'saved');
  assert.equal(session.save({ ...state, gold: 60 }), 'saved');
  const getItem = localStorage.getItem;
  let unknown;
  try {
    localStorage.getItem = () => { throw new Error('unavailable'); };
    unknown = createSaveSession();
    assert.equal(unknown.loaded, null);
    assert.equal(unknown.save(createInitialState()), 'failed');
  } finally {
    localStorage.getItem = getItem;
  }
  assert.equal(unknown.save(createInitialState()), 'conflict');
  assert.equal(loadGame().gold, 60);
});

test('external removal is not undone by a stale session', () => {
  assert.equal(saveGame(createInitialState()), true);
  const session = createSaveSession();
  storage.clear();
  assert.equal(session.save(session.loaded), 'conflict');
  assert.equal(storage.get('idle_abyss_save'), undefined);
});

test('Dimensional Skip cannot grant infinite shards after a reset and reload', () => {
  const state = bossAtFloor(10);
  state.bossesKilled = 9;
  state.prestigeUpgrades.find(u => u.id === 'start_floor').currentLevel = 5;
  const reset = gameReducer(state, { type: 'PRESTIGE' });
  assert.equal(reset.currentFloor, 11);
  const restored = roundTrip(reset);
  const blocked = gameReducer(restored, { type: 'PRESTIGE' });
  assert.equal(blocked.prestigeCount, 1);
  assert.equal(blocked.totalAbyssShards, reset.totalAbyssShards);
  assert.equal(gameReducer(restored, { type: 'SHOW_PRESTIGE_CONFIRM' }).showPrestigeConfirm, false);
  const ordinary = tick({ ...restored, monstersRemainingOnFloor: 2, currentMonster: { ...spawnMonster(11, false), hp: 0 } });
  assert.equal(gameReducer(ordinary, { type: 'PRESTIGE' }).prestigeCount, 1);
  const won = tick({ ...restored, monstersRemainingOnFloor: -1, currentMonster: { ...spawnMonster(11, true), hp: 0 } });
  assert.equal(won.bossesKilled, 10);
  assert.equal(gameReducer(won, { type: 'SHOW_PRESTIGE_CONFIRM' }).showPrestigeConfirm, true);
  const again = gameReducer(won, { type: 'PRESTIGE' });
  assert.equal(again.prestigeCount, 2);
  assert.equal(again.bossesKilled, 10);
});

test('legacy saves preserve eligibility for a previously reached floor', () => {
  const state = bossAtFloor(10);
  state.bossesKilled = 9;
  saveGame(state);
  const raw = JSON.parse(storage.get('idle_abyss_save'));
  delete raw.bossesKilledAtLastPrestige;
  storage.set('idle_abyss_save', JSON.stringify(raw));
  const restored = loadGame();
  assert.equal(gameReducer(restored, { type: 'PRESTIGE' }).prestigeCount, 1);
});

test('prestige panel explains a blocked reset and enables the boss-qualified reset', () => {
  const state = bossAtFloor(10);
  state.bossesKilled = 9;
  state.prestigeUpgrades.find(u => u.id === 'start_floor').currentLevel = 5;
  const render = state => renderToStaticMarkup(createElement(PrestigePanel, { state, dispatch() {} }));
  assert.match(render(state), /Prestige for .* Shards/);
  const reset = gameReducer(state, { type: 'PRESTIGE' });
  assert.match(render(reset), /disabled=""[^>]*>🔒 Defeat a Boss/);
});

test('speed gear grants multiple attacks per tick instead of inflating only displayed DPS', () => {
  const state = createInitialState();
  const hero = state.heroes[0];
  hero.equipment.accessory = {id:'fast-cape',name:'Abyssal Cape',slot:'accessory',rarity:'legendary',level:25,emoji:'🧣',stats:{speed:242}};
  hero.baseStats.critChance = 0;
  state.currentMonster = {...state.currentMonster, hp: 1000, maxHp: 1000, defense: 0};
  const random = Math.random;
  try {
    // 250 speed / 10 * 0.1 seconds = 2.5 expected attacks.
    Math.random = () => 0.25;
    const three = gameReducer(state, {type:'TICK',dt:100});
    assert.equal(three.currentMonster.hp, 955);
    assert.equal(three.floatingNumbers.length, 3);
    Math.random = () => 0.75;
    const two = gameReducer(state, {type:'TICK',dt:100});
    assert.equal(two.currentMonster.hp, 970);
    assert.equal(two.floatingNumbers.length, 2);
    // Multiple attacks stop when the enemy dies and reward only one kill.
    const dying = gameReducer({...state,currentMonster:{...state.currentMonster,hp:20}}, {type:'TICK',dt:100});
    assert.equal(dying.monstersKilled, 1);
    assert.equal(dying.monsterDying, true);
    assert.equal(dying.floatingNumbers.filter(n => n.type === 'normal').length, 2);
    // Base speed still uses the original fractional chance.
    const ordinary = createInitialState();
    ordinary.heroes[0].baseStats.critChance = 0;
    ordinary.currentMonster = {...state.currentMonster};
    Math.random = () => 0.01;
    assert.equal(gameReducer(ordinary, {type:'TICK',dt:100}).currentMonster.hp, 985);
    Math.random = () => 0.2;
    assert.equal(gameReducer(ordinary, {type:'TICK',dt:100}).currentMonster.hp, 1000);
  } finally {
    Math.random = random;
  }
});

test('an unreadable stored save is preserved instead of replaced by new-game progress', () => {
  for (const raw of ['{"gold":99,', 'null', '{"achievements":{}}', '', '[]', '42', '"not a save"']) {
    storage.set('idle_abyss_save', raw);
    const session = createSaveSession();
    assert.equal(session.loaded, null);
    const result = session.save(createInitialState());
    assert.equal(storage.get('idle_abyss_save'), raw);
    assert.equal(result, 'unreadable');
    assert.equal(session.initialStatus, 'unreadable');
    assert.equal(session.save(createInitialState()), 'unreadable');
    assert.equal(storage.get('idle_abyss_save'), raw);
  }
});

test('a valid replacement in another tab requires reloading rather than overwriting it', () => {
  storage.set('idle_abyss_save', '{broken');
  const session = createSaveSession();
  const recovered = createInitialState();
  recovered.gold = 200;
  assert.equal(saveGame(recovered), true);
  const raw = storage.get('idle_abyss_save');
  assert.equal(session.hasConflict(), true);
  assert.equal(session.save(createInitialState()), 'conflict');
  assert.equal(storage.get('idle_abyss_save'), raw);
  const reopened = createSaveSession();
  assert.equal(reopened.initialStatus, 'saved');
  assert.equal(reopened.loaded.gold, 200);
});

test('the app warns immediately when an unreadable save is preserved', async () => {
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');
  storage.set('idle_abyss_save', '{broken');
  const markup = renderToStaticMarkup(createElement(App));
  assert.match(markup, /stored game couldn’t be loaded/);
  assert.match(markup, /Progress in this session won’t be saved/);
  assert.equal(storage.get('idle_abyss_save'), '{broken');

  storage.clear();
  const newGame = renderToStaticMarkup(createElement(App));
  assert.doesNotMatch(newGame, /stored game couldn’t be loaded/);
  assert.equal(createSaveSession().save(createInitialState()), 'saved');
});

test('War Cry boosts both active heroes for the advertised five seconds, including after a save', () => {
  let state = createInitialState();
  state.gold = 10000;
  for (let i = 0; i < 4; i++) state = gameReducer(state, { type: 'UPGRADE_HERO', heroId: 'knight' });
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'sorceress' });
  state.currentMonster = { ...state.currentMonster, hp: 100000, maxHp: 100000, defense: 0 };
  for (const hero of state.heroes.slice(0, 2)) {
    hero.baseStats.speed = 100;
    hero.baseStats.critChance = 0;
  }
  const random = Math.random;
  Math.random = () => 0.99;
  try {
    const unbuffed = gameReducer(state, { type: 'TICK', dt: 100 });
    const normalDamage = state.currentMonster.hp - unbuffed.currentMonster.hp;
    const actualAttacks = state.heroes.slice(0, 2).map(hero => getHeroStats(hero, state).attack);
    assert.equal(normalDamage, actualAttacks[0] + actualAttacks[1]);
    const cast = gameReducer(state, { type: 'USE_SKILL', heroId: 'knight', skillId: 'war_cry' });
    assert.equal(cast.heroes[0].skills[1].currentCooldown, 15);
    assert.equal(cast.currentMonster.hp, state.currentMonster.hp);
    const boostedAttacks = cast.heroes.slice(0, 2).map(hero => getHeroStats(hero, cast).attack);
    for (let i = 0; i < 2; i++) assert.equal(boostedAttacks[i], Math.floor(actualAttacks[i] * 1.5));
    const now = Date.now;
    Date.now = () => 3600000;
    try {
      assert.equal(
        calculateOfflineEarnings({ ...cast, lastOnlineTime: 0 }).gold,
        calculateOfflineEarnings({ ...state, lastOnlineTime: 0 }).gold,
        'a short combat buff must not inflate hours of offline gold',
      );
    } finally {
      Date.now = now;
    }
    let boosted = roundTrip(cast);
    const startHp = boosted.currentMonster.hp;
    boosted = gameReducer(boosted, { type: 'TICK', dt: 100 });
    const boostedDamage = startHp - boosted.currentMonster.hp;
    assert.equal(boostedDamage, boostedAttacks[0] + boostedAttacks[1], 'War Cry increases actual damage from both heroes');
    for (let i = 1; i < 50; i++) {
      if (i === 20) boosted = roundTrip(boosted);
      const previousHp = boosted.currentMonster.hp;
      boosted = gameReducer(boosted, { type: 'TICK', dt: 100 });
      assert.equal(previousHp - boosted.currentMonster.hp, boostedDamage, 'buff lasts a full five seconds');
    }
    const expired = gameReducer(boosted, { type: 'TICK', dt: 100 });
    assert.equal(boosted.currentMonster.hp - expired.currentMonster.hp, normalDamage, 'damage returns to baseline');
    assert.equal(expired.dps, unbuffed.dps);
    assert.ok(expired.heroes[0].skills[1].currentCooldown > 0, 'cooldown remains after buff expiration');
  } finally {
    Math.random = random;
  }
});

test('Sacred Barrier strengthens the active party and reduces incoming damage for five seconds', async () => {
  let state = createInitialState();
  state.gold = 100000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'priestess' });
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'sorceress' });
  state = gameReducer(state, { type: 'SET_ACTIVE_HERO', heroId: 'sorceress', active: false });
  const castSkill = s => gameReducer(s, { type: 'USE_SKILL', heroId: 'priestess', skillId: 'barrier' });
  const skillOf = s => s.heroes.find(h => h.id === 'priestess').skills.find(sk => sk.id === 'barrier');
  assert.equal(skillOf(castSkill(state)).currentCooldown, 0, 'skill must still be locked at level one');
  for (let i = 0; i < 9; i++) state = gameReducer(state, { type: 'UPGRADE_HERO', heroId: 'priestess' });

  const active = state.heroes.filter(hero => state.activeHeroIds.includes(hero.id));
  active[0].equipment.armor = {
    id: 'mail', name: 'Mail', slot: 'armor', rarity: 'common', level: 1, emoji: '🛡️', stats: { defense: 8 },
  };
  for (const hero of active) hero.baseStats.hp = hero.baseStats.maxHp = 1000;
  state.currentMonster = { ...state.currentMonster, attack: 400, hp: 100000, maxHp: 100000, defense: 0 };
  const baselineDefense = active.map(hero => getHeroStats(hero, state).defense);
  const baselineDps = tick(state).dps;
  const standby = state.heroes.find(hero => hero.id === 'sorceress');

  const random = Math.random;
  Math.random = () => 0.99;
  try {
    let protectedState = castSkill(state);
    assert.equal(skillOf(protectedState).currentCooldown, 15);
    assert.equal(getHeroStats(standby, protectedState).defense, getHeroStats(standby, state).defense);
    const boostedDefense = active.map(hero => getHeroStats(hero, protectedState).defense);
    assert.deepEqual(boostedDefense, baselineDefense.map(value => Math.floor(value * 1.8)));
    assert.match(protectedState.combatLog[0]?.text ?? '', /Team DEF \+80% for 5s/);
    assert.deepEqual(baselineDefense, [20, 19], 'includes equipped armor before the buff');
    const { HeroPanel } = await server.ssrLoadModule('/src/components/HeroPanel.tsx');
    const markup = renderToStaticMarkup(createElement(HeroPanel, { state: protectedState, dispatch() {} }));
    for (const defense of boostedDefense) {
      assert.ok(markup.includes(`<span class="text-soul-400">${defense}</span>`), 'hero panel shows boosted DEF');
    }
    const unprotected = gameReducer(state, { type: 'TICK', dt: 100 });

    protectedState = roundTrip(protectedState);
    const lossAtTick = protectedState => active.map((hero, i) => {
      const current = protectedState.heroes.find(h => h.id === hero.id);
      return Math.max(1, protectedState.currentMonster.attack * 0.1 * 0.5 - boostedDefense[i] * 0.2) -
        getHeroStats(current, protectedState).maxHp * 0.02 * 0.1;
    });
    for (let i = 0; i < 50; i++) {
      if (i === 20) {
        protectedState = roundTrip(protectedState);
        assert.equal(skillOf(castSkill(protectedState)).currentCooldown, skillOf(protectedState).currentCooldown, 'cannot refresh on cooldown');
      }
      const priorHp = active.map(hero => protectedState.heroes.find(h => h.id === hero.id).baseStats.hp);
      const expected = lossAtTick(protectedState);
      protectedState = gameReducer(protectedState, { type: 'TICK', dt: 100 });
      assert.equal(protectedState.dps, baselineDps, 'a defense buff must not raise DPS');
      for (let j = 0; j < active.length; j++) {
        const hp = protectedState.heroes.find(h => h.id === active[j].id).baseStats.hp;
        assert.ok(Math.abs(priorHp[j] - hp - expected[j]) < 1e-8, 'barrier protects on all 50 ticks');
        if (i === 0) assert.ok(hp > unprotected.heroes.find(h => h.id === active[j].id).baseStats.hp);
      }
    }
    const expired = gameReducer(protectedState, { type: 'TICK', dt: 100 });
    for (let i = 0; i < active.length; i++) {
      const before = protectedState.heroes.find(h => h.id === active[i].id);
      const after = expired.heroes.find(h => h.id === active[i].id);
      const loss = Math.max(1, 20 - baselineDefense[i] * 0.2) - getHeroStats(before, protectedState).maxHp * 0.002;
      assert.ok(Math.abs(before.baseStats.hp - after.baseStats.hp - loss) < 1e-8, 'ordinary damage resumes after five seconds');
      assert.equal(getHeroStats(after, expired).defense, baselineDefense[i]);
    }
    assert.ok(skillOf(expired).currentCooldown > 0);
  } finally {
    Math.random = random;
  }
});

test('Arcane Surge doubles the mage attack for three seconds without buffing allies or offline gold', () => {
  let state = createInitialState();
  state.gold = 100000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'sorceress' });
  const surge = s => gameReducer(s, { type: 'USE_SKILL', heroId: 'sorceress', skillId: 'arcane_surge' });
  assert.equal(surge(state).heroes[1].skills[2].currentCooldown, 0);
  for (let i = 0; i < 11; i++) state = gameReducer(state, { type: 'UPGRADE_HERO', heroId: 'sorceress' });
  state.currentMonster = { ...state.currentMonster, hp: 100000, maxHp: 100000, defense: 0 };
  for (const hero of state.heroes.slice(0, 2)) {
    hero.baseStats.speed = 100;
    hero.baseStats.critChance = 0;
  }
  const [knight, mage] = state.heroes.slice(0, 2);
  mage.baseStats.attack = 20; // exactly 53 ATK at level 12
  const base = [knight, mage].map(hero => getHeroStats(hero, state).attack);
  const random = Math.random;
  const now = Date.now;
  Math.random = () => 0.99;
  Date.now = () => 3600000;
  try {
    let boosted = surge(state);
    assert.equal(boosted.heroes[1].skills[2].currentCooldown, 20);
    assert.equal(getHeroStats(boosted.heroes[0], boosted).attack, base[0]);
    assert.equal(getHeroStats(boosted.heroes[1], boosted).attack, base[1] * 2);
    assert.match(boosted.combatLog[0].text, /ATK \+100% for 3s/);
    assert.equal(calculateOfflineEarnings({ ...boosted, lastOnlineTime: 0 }).gold,
      calculateOfflineEarnings({ ...state, lastOnlineTime: 0 }).gold);
    for (let i = 0; i < 30; i++) {
      if (i === 15) boosted = roundTrip(boosted);
      const priorHp = boosted.currentMonster.hp;
      boosted = gameReducer(boosted, { type: 'TICK', dt: 100 });
      assert.equal(priorHp - boosted.currentMonster.hp, base[0] + base[1] * 2);
    }
    const expired = gameReducer(boosted, { type: 'TICK', dt: 100 });
    assert.equal(boosted.currentMonster.hp - expired.currentMonster.hp, base[0] + base[1]);
    assert.equal(expired.dps, gameReducer(state, { type: 'TICK', dt: 100 }).dps);
    assert.ok(expired.heroes[1].skills[2].currentCooldown > 0);
  } finally {
    Math.random = random;
    Date.now = now;
  }
});

test('Backstab is a guaranteed critical strike using the rogue’s equipped critical damage', () => {
  let state = createInitialState();
  state.gold = 5000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'shadow' });
  const rogue = state.heroes.find(hero => hero.id === 'shadow');
  rogue.baseStats.critChance = 0; // critical strike does not depend on the random roll
  rogue.equipment.accessory = { id: 'fixture', name: 'Test Charm', slot: 'accessory', rarity: 'common', stats: { critDamage: 0.5 } };
  state.currentMonster = { ...state.currentMonster, hp: 10000, maxHp: 10000, defense: 0 };
  const stats = getHeroStats(rogue, state);
  const expected = Math.floor(rogue.skills[0].damage * stats.attack * stats.critDamage / 15);
  const backstab = s => gameReducer(s, { type: 'USE_SKILL', heroId: 'shadow', skillId: 'backstab' });
  const cast = backstab(state);
  assert.equal(state.currentMonster.hp - cast.currentMonster.hp, expected);
  assert.ok(cast.events.includes('criticalHit'));
  assert.match(cast.combatLog[0].text, /242 critical damage!/);
  assert.equal(cast.floatingNumbers.at(-1).type, 'crit');
  assert.equal(cast.floatingNumbers.at(-1).value, `${expected}!`);
  assert.equal(cast.heroes.find(hero => hero.id === 'shadow').skills[0].currentCooldown, 7);
  assert.equal(backstab(cast).currentMonster.hp, cast.currentMonster.hp);
});

test('stun skills prevent retaliation for the advertised duration and preserve hero attacks across a save', async () => {
  const random = Math.random;
  Math.random = () => 0.99;
  try {
    for (const [heroId, skillId, duration] of [
      ['knight', 'shield_bash', 2],
      ['sorceress', 'ice_lance', 1.5],
      ['priestess', 'smite', 1],
    ]) {
      const state = createInitialState();
      const caster = state.heroes.find(hero => hero.id === heroId);
      caster.unlocked = true;
      caster.level = 5;
      state.activeHeroIds = [heroId];
      caster.baseStats.maxHp = 1000;
      const fullHp = getHeroStats(caster, state).maxHp;
      caster.baseStats.hp = fullHp;
      caster.baseStats.speed = 100;
      caster.baseStats.critChance = 0;
      state.currentMonster = { ...state.currentMonster, hp: 100000, maxHp: 100000, attack: 400, defense: 0 };
      let stunned = gameReducer(state, { type: 'USE_SKILL', heroId, skillId });
      assert.equal(stunned.currentMonster.stunRemaining, duration, skillId);
      assert.ok(stunned.currentMonster.hp < state.currentMonster.hp, 'strike deals immediate damage');
      assert.equal(state.currentMonster.stunRemaining, undefined, 'original state is unchanged');
      const { DungeonView } = await server.ssrLoadModule('/src/components/DungeonView.tsx');
      assert.match(renderToStaticMarkup(createElement(DungeonView, { state: stunned, dispatch() {} })), /Stunned/);
      for (let i = 0; i < duration * 10; i++) {
        if (i === 5) stunned = roundTrip(stunned);
        const previousMonsterHp = stunned.currentMonster.hp;
        stunned = gameReducer(stunned, { type: 'TICK', dt: 100 });
        assert.equal(stunned.heroes.find(hero => hero.id === heroId).baseStats.hp, fullHp, 'no enemy attacks during stun');
        assert.ok(stunned.currentMonster.hp < previousMonsterHp, 'hero attacks continue');
      }
      assert.equal(stunned.currentMonster.stunRemaining, 0);
      assert.doesNotMatch(renderToStaticMarkup(createElement(DungeonView, { state: stunned, dispatch() {} })), /Stunned/);
      const expired = gameReducer(stunned, { type: 'TICK', dt: 100 });
      assert.ok(expired.heroes.find(hero => hero.id === heroId).baseStats.hp < fullHp, 'retaliation resumes on expiry');
    }
  } finally {
    Math.random = random;
  }
});

test('stun neither stacks durations nor carries to a new enemy', () => {
  const state = createInitialState();
  const cleric = state.heroes.find(hero => hero.id === 'priestess');
  cleric.level = 5;
  cleric.unlocked = true;
  state.currentMonster = { ...state.currentMonster, hp: 1000, maxHp: 1000 };
  const first = gameReducer(state, { type: 'USE_SKILL', heroId: 'knight', skillId: 'shield_bash' });
  const second = gameReducer(first, { type: 'USE_SKILL', heroId: 'priestess', skillId: 'smite' });
  assert.equal(second.currentMonster.stunRemaining, 2);
  const killed = tick({ ...second, currentMonster: { ...second.currentMonster, hp: 0 } });
  const next = tick(gameReducer(killed, { type: 'MONSTER_DEATH_DONE' }));
  assert.equal(next.currentMonster.stunRemaining ?? 0, 0);
});

test('a tick straddling stun expiry only exposes the hero for the unstunned part', () => {
  const state = createInitialState();
  const hero = state.heroes[0];
  hero.baseStats.hp = hero.baseStats.maxHp = 1000;
  hero.baseStats.speed = 0;
  state.currentMonster = { ...state.currentMonster, hp: 1000, maxHp: 1000, attack: 400, stunRemaining: 0.05 };
  const next = gameReducer(state, { type: 'TICK', dt: 100 });
  const expectedHp = 1000 - (400 * 0.05 * 0.5 - getHeroStats(hero, state).defense * 0.2) + 2;
  assert.ok(Math.abs(next.heroes[0].baseStats.hp - expectedHp) < 1e-8);
  assert.equal(next.currentMonster.stunRemaining, 0);
});

function poisonFixture() {
  const state = createInitialState();
  const rogue = state.heroes.find(hero => hero.id === 'shadow');
  rogue.unlocked = true;
  rogue.level = 5;
  // Suppress regular attacks to measure the damage-over-time skill alone.
  state.activeHeroIds = [];
  state.currentMonster = { ...state.currentMonster, hp: 100000, maxHp: 100000, defense: 0 };
  return state;
}
const castPoison = state => gameReducer(state, { type: 'USE_SKILL', heroId: 'shadow', skillId: 'poison' });

test('Venomous Blade spreads its attack-scaled damage across five seconds, including a save and reload', async () => {
  const state = poisonFixture();
  const rogue = state.heroes.find(hero => hero.id === 'shadow');
  const skill = rogue.skills.find(skill => skill.id === 'poison');
  const totalDamage = Math.floor(skill.damage * (getHeroStats(rogue, state).attack / 15));
  const startingHp = state.currentMonster.hp;
  let poisoned = castPoison(state);
  assert.equal(poisoned.currentMonster.hp, startingHp, 'poison is not an instant strike');
  assert.equal(poisoned.heroes.find(h => h.id === 'shadow').skills.find(s => s.id === 'poison').currentCooldown, skill.cooldown);
  assert.equal(state.currentMonster.poison, undefined);
  assert.match(poisoned.combatLog[0].text, /over 5s/);
  const { DungeonView } = await server.ssrLoadModule('/src/components/DungeonView.tsx');
  assert.match(renderToStaticMarkup(createElement(DungeonView, { state: poisoned, dispatch() {} })), /Poisoned/);
  for (let i = 1; i <= 50; i++) {
    if (i === 26) poisoned = roundTrip(poisoned);
    poisoned = gameReducer(poisoned, { type: 'TICK', dt: 100 });
    assert.equal(startingHp - poisoned.currentMonster.hp, Math.floor(totalDamage * i / 50));
  }
  assert.equal(poisoned.currentMonster.poison, undefined);
  assert.doesNotMatch(renderToStaticMarkup(createElement(DungeonView, { state: poisoned, dispatch() {} })), /Poisoned/);
  assert.equal(gameReducer(poisoned, { type: 'TICK', dt: 100 }).currentMonster.hp, poisoned.currentMonster.hp);
});

test('poison expires at the enemy boundary, grants one kill, and does not repeat after reload', () => {
  const state = poisonFixture();
  state.currentMonster.hp = 1;
  const poisoned = castPoison(state);
  assert.equal(poisoned.currentMonster.hp, 1, 'the cast itself does not kill');
  const killed = gameReducer(poisoned, { type: 'TICK', dt: 5000 });
  assert.equal(killed.monsterDying, true);
  assert.equal(killed.monstersKilled, 1);
  const next = tick(roundTrip(killed));
  assert.ok(next.currentMonster.hp > 0);
  assert.equal(next.currentMonster.poison, undefined);
  assert.equal(next.monstersKilled, 1);
  assert.equal(next.gold, killed.gold);
});

test('poison damage honors partial final ticks and never applies to a legacy save lacking a poison status', () => {
  const state = poisonFixture();
  const rogue = state.heroes.find(h => h.id === 'shadow');
  const skill = rogue.skills.find(s => s.id === 'poison');
  const damage = Math.floor(skill.damage * (getHeroStats(rogue, state).attack / 15));
  const cast = castPoison(state);
  const almost = gameReducer(cast, { type: 'TICK', dt: 4950 });
  assert.equal(almost.currentMonster.hp, state.currentMonster.hp - Math.floor(damage * 4950 / 5000));
  const expired = gameReducer(almost, { type: 'TICK', dt: 200 });
  assert.equal(expired.currentMonster.hp, state.currentMonster.hp - damage);
  assert.equal(expired.currentMonster.poison, undefined);
  // Older versions put the skill on cooldown after dealing instant damage.
  const legacyState = poisonFixture();
  legacyState.currentMonster.hp -= damage;
  legacyState.heroes.find(h => h.id === 'shadow').skills.find(s => s.id === 'poison').currentCooldown = 10;
  const legacy = roundTrip(legacyState);
  assert.equal(gameReducer(legacy, { type: 'TICK', dt: 5000 }).currentMonster.hp, legacy.currentMonster.hp);
});

test('poison does not suppress normal attacks, inflate offline earnings, or carry over when another hit kills the enemy', () => {
  const state = poisonFixture();
  const hero = state.heroes[0];
  state.activeHeroIds = [hero.id];
  hero.baseStats.speed = 100; // exactly one normal attack per 100 ms.
  hero.baseStats.critChance = 0;
  const damage = getHeroStats(hero, state).attack;
  const rogue = state.heroes.find(h => h.id === 'shadow');
  const total = Math.floor(rogue.skills.find(s => s.id === 'poison').damage * (getHeroStats(rogue, state).attack / 15));
  const cast = castPoison(state);
  assert.deepEqual(castPoison(cast).currentMonster.poison, cast.currentMonster.poison, 'cooldown prevents a second cast');
  const random = Math.random;
  const now = Date.now;
  Math.random = () => 0.99;
  Date.now = () => 120000;
  try {
    assert.equal(calculateOfflineEarnings({ ...cast, lastOnlineTime: 0 }).gold,
      calculateOfflineEarnings({ ...state, lastOnlineTime: 0 }).gold);
    const ticked = gameReducer(cast, { type: 'TICK', dt: 100 });
    assert.equal(cast.currentMonster.hp - ticked.currentMonster.hp, damage + Math.floor(total / 50));
    const vulnerable = { ...ticked, currentMonster: { ...ticked.currentMonster, hp: 5 } };
    const dead = gameReducer(vulnerable, { type: 'TICK', dt: 100 });
    assert.equal(dead.monstersKilled, 1);
    const next = tick(gameReducer(dead, { type: 'MONSTER_DEATH_DONE' }));
    assert.equal(next.currentMonster.poison, undefined);
    assert.equal(next.monstersKilled, 1);
  } finally {
    Math.random = random;
    Date.now = now;
  }
});

test('Snipe delivers its advertised critical strike with equipped critical damage even at zero crit chance', () => {
  let state = createInitialState();
  state.gold = 15000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'archer' });
  const archer = state.heroes.find(hero => hero.id === 'archer');
  archer.baseStats.critChance = 0;
  archer.equipment.accessory = { id: 'fixture', name: 'Test Charm', slot: 'accessory', rarity: 'common', stats: { critDamage: 0.5 } };
  state.currentMonster = { ...state.currentMonster, hp: 10000, maxHp: 10000, defense: 0 };
  const snipe = s => gameReducer(s, { type: 'USE_SKILL', heroId: 'archer', skillId: 'snipe' });
  assert.equal(snipe(state).currentMonster.hp, 10000, 'skill is still locked');
  archer.level = 8;
  const stats = getHeroStats(archer, state);
  const expected = Math.floor(archer.skills[1].damage * stats.attack * stats.critDamage / 15);
  const cast = snipe(state);
  assert.equal(state.currentMonster.hp - cast.currentMonster.hp, expected);
  assert.ok(cast.events.includes('criticalHit'));
  assert.match(cast.combatLog[0].text, new RegExp(expected + ' critical damage!'));
  assert.equal(cast.floatingNumbers.at(-1).type, 'crit');
  assert.equal(cast.floatingNumbers.at(-1).value, expected + '!');
  assert.equal(cast.heroes.find(hero => hero.id === 'archer').skills[1].currentCooldown, 12);
  assert.equal(snipe(cast).currentMonster.hp, cast.currentMonster.hp, 'cooldown prevents repeated strikes');
});

test('Divine Light restores 30% of each active hero’s own health and reports actual healing', () => {
  const state = createInitialState();
  const knight = state.heroes.find(h => h.id === 'knight');
  const cleric = state.heroes.find(h => h.id === 'priestess');
  const berserker = state.heroes.find(h => h.id === 'berserker');
  const standby = state.heroes.find(h => h.id === 'archer');
  for (const h of [cleric, berserker, standby]) h.unlocked = true;
  state.activeHeroIds = [knight.id, cleric.id, berserker.id];
  knight.baseStats.maxHp = 200;
  knight.baseStats.hp = 50;
  cleric.baseStats.maxHp = 100;
  cleric.baseStats.hp = 90;
  berserker.baseStats.maxHp = 400;
  berserker.baseStats.hp = 100;
  standby.baseStats.hp = 5;
  const use = s => gameReducer(s, { type: 'USE_SKILL', heroId: 'priestess', skillId: 'heal' });
  const healed = use(state);
  const hp = id => healed.heroes.find(h => h.id === id).baseStats.hp;
  assert.equal(hp(knight.id), 110);
  assert.equal(hp(cleric.id), 100);
  assert.equal(hp(berserker.id), 220);
  assert.equal(hp(standby.id), 5);
  assert.match(healed.combatLog[0].text, /190 total HP/);
  assert.equal(knight.baseStats.hp, 50);
  assert.deepEqual(use(healed).heroes, healed.heroes, 'cooldown prevents repeated healing');
});

test('Blood Frenzy triples personal attack and halves defense for five seconds, including after a save', async () => {
  let state = createInitialState();
  state.gold = 100000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'berserker' });
  const frenzy = s => gameReducer(s, { type: 'USE_SKILL', heroId: 'berserker', skillId: 'frenzy' });
  const warrior = s => s.heroes.find(hero => hero.id === 'berserker');
  const skill = s => warrior(s).skills.find(sk => sk.id === 'frenzy');
  state.currentMonster = { ...state.currentMonster, hp: 100000, maxHp: 100000, attack: 400, defense: 0 };
  warrior(state).equipment.armor = { id: 'armor', name: 'Armor', slot: 'armor', rarity: 'common', level: 1, emoji: '🛡️', stats: { defense: 17 } };
  for (const hero of [state.heroes[0], warrior(state)]) {
    hero.baseStats.speed = 100;
    hero.baseStats.critChance = 0;
    hero.baseStats.hp = hero.baseStats.maxHp = 1000;
  }
  const knightATK = getHeroStats(state.heroes[0], state).attack;
  const base = getHeroStats(warrior(state), state);
  assert.equal(base.defense, 20);
  const random = Math.random;
  const now = Date.now;
  Math.random = () => 0.99;
  Date.now = () => 3600000;
  try {
    let boosted = frenzy(state);
    assert.equal(skill(boosted).currentCooldown, 10);
    assert.equal(getHeroStats(warrior(boosted), boosted).attack, base.attack * 3);
    assert.equal(getHeroStats(warrior(boosted), boosted).defense, base.defense / 2);
    assert.equal(getHeroStats(boosted.heroes[0], boosted).attack, knightATK);
    assert.equal(getHeroStats(boosted.heroes[0], boosted).defense, getHeroStats(state.heroes[0], state).defense);
    assert.match(boosted.combatLog[0].text, /ATK \+200%, DEF -50% for 5s/);
    // Existing saves retain skill descriptions; refresh the old tooltip without
    // changing the saved cooldown or unrelated hero progress.
    skill(boosted).description = '+200% ATK, -50% DEF';
    boosted = roundTrip(boosted);
    assert.equal(skill(boosted).currentCooldown, 10);
    const { HeroPanel } = await server.ssrLoadModule('/src/components/HeroPanel.tsx');
    const markup = renderToStaticMarkup(createElement(HeroPanel, { state: boosted, dispatch() {} }));
    assert.match(markup, /Blood Frenzy: \+200% ATK, -50% DEF for 5s/);
    assert.match(markup, /class="text-ruby-400">90<\/span>/);
    assert.match(markup, /class="text-soul-400">10<\/span>/);
    assert.equal(calculateOfflineEarnings({ ...boosted, lastOnlineTime: 0 }).gold,
      calculateOfflineEarnings({ ...state, lastOnlineTime: 0 }).gold);
    // Compare to the unbuffed next tick: less defense means 2 more damage.
    const ordinary = gameReducer(state, { type: 'TICK', dt: 100 });
    for (let i = 0; i < 50; i++) {
      if (i === 25) boosted = roundTrip(boosted);
      const prior = boosted;
      boosted = gameReducer(boosted, { type: 'TICK', dt: 100 });
      assert.equal(prior.currentMonster.hp - boosted.currentMonster.hp, knightATK + base.attack * 3);
      assert.ok(Math.abs(warrior(prior).baseStats.hp - warrior(boosted).baseStats.hp - 16) < 1e-8);
      if (i === 0) assert.equal(warrior(ordinary).baseStats.hp - warrior(boosted).baseStats.hp, 2);
    }
    const expired = gameReducer(boosted, { type: 'TICK', dt: 100 });
    assert.equal(boosted.currentMonster.hp - expired.currentMonster.hp, knightATK + base.attack);
    assert.ok(Math.abs(warrior(boosted).baseStats.hp - warrior(expired).baseStats.hp - 14) < 1e-8);
    assert.ok(skill(expired).currentCooldown > 0);
    assert.equal(skill(frenzy(expired)).currentCooldown, skill(expired).currentCooldown);
    assert.equal(getHeroStats(warrior(expired), expired).defense, base.defense);
  } finally {
    Math.random = random;
    Date.now = now;
  }
});

test('max health from equipment and Undying Will is usable in combat, not just on the hero card', async () => {
  let state = createInitialState();
  const hero = s => s.heroes.find(h => h.id === 'knight');
  const armor = { id: 'hp-armor', name: 'Life Armor', emoji: '🛡️', slot: 'armor', rarity: 'common', level: 1, stats: { hp: 80 } };
  state.inventory = [armor];
  state.currentMonster = { ...state.currentMonster, attack: 0, stunRemaining: 100, hp: 100000, maxHp: 100000 };
  hero(state).baseStats.speed = 0;
  state.abyssShards = 2;
  state = gameReducer(state, { type: 'BUY_PRESTIGE_UPGRADE', upgradeId: 'hp_mult' });
  state = gameReducer(state, { type: 'EQUIP_ITEM', heroId: 'knight', itemId: armor.id });
  assert.equal(getHeroStats(hero(state), state).maxHp, 224);
  state = gameReducer(state, { type: 'TICK', dt: 1000 });
  assert.ok(hero(state).baseStats.hp > 120, 'health regeneration must use the advertised equipment and prestige cap');
  for (let i = 0; i < 60; i++) state = gameReducer(state, { type: 'TICK', dt: 1000 });
  assert.equal(hero(state).baseStats.hp, 224, 'can reach displayed max HP');
  state = roundTrip(state);
  assert.equal(hero(state).baseStats.hp, 224, 'saved current HP retains gear health');
  const { DungeonView } = await server.ssrLoadModule('/src/components/DungeonView.tsx');
  const view = renderToStaticMarkup(createElement(DungeonView, { state, dispatch() {} }));
  assert.match(view, /width:100%;background:#22c55e/);
  state = gameReducer(state, { type: 'UNEQUIP_ITEM', heroId: 'knight', slot: 'armor' });
  assert.equal(hero(state).baseStats.hp, 144, 'removing health gear clamps current health immediately');
  state = gameReducer(state, { type: 'EQUIP_ITEM', heroId: 'knight', itemId: armor.id });
  assert.equal(hero(state).baseStats.hp, 144, 'reequipping health gear is not a free heal');
  const cleric = state.heroes.find(h => h.id === 'priestess');
  cleric.unlocked = true;
  state.activeHeroIds.push(cleric.id);
  hero(state).baseStats.hp = 100;
  state = gameReducer(state, { type: 'USE_SKILL', heroId: 'priestess', skillId: 'heal' });
  assert.equal(hero(state).baseStats.hp, 167, 'Divine Light uses 30% of equipped and prestige max HP');
  state.gold = 100;
  state = gameReducer(state, { type: 'UPGRADE_HERO', heroId: 'knight' });
  assert.equal(hero(state).baseStats.hp, getHeroStats(hero(state), state).maxHp, 'level upgrade restores effective health');
  state = gameReducer(state, { type: 'BUY_MAX_HERO_LEVELS', heroId: 'knight' });
  assert.equal(hero(state).baseStats.hp, getHeroStats(hero(state), state).maxHp, 'Buy Max restores effective health');
  hero(state).xp = hero(state).xpToNext - 1;
  hero(state).baseStats.hp = 10;
  state.currentMonster = { ...state.currentMonster, hp: 0, xpReward: 100 };
  state = tick(state);
  assert.equal(hero(state).baseStats.hp, getHeroStats(hero(state), state).maxHp, 'experience level-up restores effective health');
});

test('Assassinate delivers fivefold damage to enemies at or below 25% HP, with a clear saved tooltip', () => {
  let state = createInitialState();
  state.gold = 2000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'shadow' });
  const rogue = state.heroes.find(h => h.id === 'shadow');
  rogue.level = 15;
  rogue.equipment.weapon = { id: 'fixture', name: 'Test Sword', slot: 'weapon', rarity: 'common', level: 1, emoji: '⚔️', stats: { attack: 15 } };
  const skill = rogue.skills.find(sk => sk.id === 'assassinate');
  const attack = getHeroStats(rogue, state).attack;
  const expected = Math.floor(skill.damage * attack / 15);
  const castAt = hp => gameReducer({ ...state, currentMonster: { ...state.currentMonster, hp, maxHp: 40000 } },
    { type: 'USE_SKILL', heroId: rogue.id, skillId: skill.id });
  assert.equal(10001 - castAt(10001).currentMonster.hp, expected);
  const execute = castAt(10000);
  const amplified = Math.floor(skill.damage * attack * 5 / 15);
  assert.equal(10000 - execute.currentMonster.hp, amplified);
  assert.equal(execute.floatingNumbers.at(-1).value, String(amplified));
  assert.match(execute.combatLog[0].text, /5x damage/);
  assert.equal(execute.heroes.find(h => h.id === rogue.id).skills.find(sk => sk.id === skill.id).currentCooldown, 18);
  assert.equal(gameReducer(execute, { type: 'USE_SKILL', heroId: rogue.id, skillId: skill.id }).currentMonster.hp, execute.currentMonster.hp);
  skill.description = '5x damage to low HP'; // Legacy save
  const restored = roundTrip(state);
  assert.match(restored.heroes.find(h => h.id === rogue.id).skills.find(sk => sk.id === skill.id).description, /25%/);
});

test('tap damage and displayed DPS reflect party and equipment actions before the next combat tick', () => {
  let state = createInitialState();
  state.heroes[0].baseStats.attack = 1000;
  state.currentMonster = { ...state.currentMonster, hp: 100000, maxHp: 100000, defense: 0 };
  state = tick(state);
  assert.ok(state.tapDamage > 5);
  const disabled = gameReducer(state, { type: 'SET_ACTIVE_HERO', heroId: 'knight', active: false });
  const tapped = gameReducer(disabled, { type: 'TAP_MONSTER' });
  assert.equal(disabled.currentMonster.hp - tapped.currentMonster.hp, 5);
  assert.equal(disabled.dps, 0);
  assert.equal(disabled.tapDamage, 5);
  const enabled = gameReducer(disabled, { type: 'SET_ACTIVE_HERO', heroId: 'knight', active: true });
  assert.equal(enabled.tapDamage, state.tapDamage);
  enabled.inventory = [{ id: 'damage-fixture', name: 'Test Sword', rarity: 'common', slot: 'weapon', stats: { attack: 1000 } }];
  const equipped = gameReducer(enabled, { type: 'EQUIP_ITEM', heroId: 'knight', itemId: 'damage-fixture' });
  assert.ok(equipped.tapDamage > enabled.tapDamage);
  assert.equal(equipped.currentMonster.hp - gameReducer(equipped, { type: 'TAP_MONSTER' }).currentMonster.hp, equipped.tapDamage);
  const unequipped = gameReducer(equipped, { type: 'UNEQUIP_ITEM', heroId: 'knight', slot: 'weapon' });
  assert.equal(unequipped.tapDamage, enabled.tapDamage);
  // Older or stale cached DPS must not determine a tap after restoring a save.
  const restored = roundTrip({ ...disabled, dps: 99999, tapDamage: 99999 });
  assert.equal(restored.currentMonster.hp - gameReducer(restored, { type: 'TAP_MONSTER' }).currentMonster.hp, 5);
});

test('valid JSON with damaged economy or progress numbers is preserved as unreadable', () => {
  for (const [field, value] of [
    ['gold', '100'], ['totalGold', null], ['abyssShards', -5],
    ['currentFloor', 1.5], ['monstersRemainingOnFloor', -2],
    ['lastOnlineTime', 'yesterday'], ['monstersKilled', {}],
  ]) {
    const raw = JSON.stringify({ ...createInitialState(), [field]: value });
    storage.set('idle_abyss_save', raw);
    const session = createSaveSession();
    assert.equal(session.loaded, null, field);
    assert.equal(session.initialStatus, 'unreadable', field);
    assert.equal(session.save(createInitialState()), 'unreadable', field);
    assert.equal(storage.get('idle_abyss_save'), raw, field);
  }
  // An overflowed JSON number parses as Infinity, not a syntax error.
  const raw = '{"gold":1e400}';
  storage.set('idle_abyss_save', raw);
  assert.equal(createSaveSession().initialStatus, 'unreadable');
  assert.equal(storage.get('idle_abyss_save'), raw);
});

test('valid legacy saves with absent counters and the active boss sentinel still load', () => {
  const state = bossAtFloor(10);
  state.gold = 1e25;
  state.monstersRemainingOnFloor = -1;
  const raw = JSON.parse(JSON.stringify(state));
  delete raw.bossesKilledAtLastPrestige;
  storage.set('idle_abyss_save', JSON.stringify(raw));
  const session = createSaveSession();
  assert.equal(session.initialStatus, 'saved');
  assert.equal(session.loaded.gold, 1e25);
  assert.equal(session.loaded.monstersRemainingOnFloor, -1);
  assert.equal(session.loaded.bossesKilledAtLastPrestige, 0);
});

test('a damaged saved hero roster cannot crash combat or overwrite the recoverable save', () => {
  const corruptions = [
    ['missing stats', hero => { hero.baseStats = null; }],
    ['overflowed attack', hero => { hero.baseStats.attack = Infinity; }],
    ['invalid level', hero => { hero.level = null; }],
    ['broken experience threshold', hero => { hero.xpToNext = 0; }],
    ['lost equipment slots', hero => { hero.equipment = null; }],
    ['missing skill list', hero => { hero.skills = null; }],
    ['invalid cooldown', hero => { hero.skills[0].currentCooldown = null; }],
  ];
  for (const [label, corrupt] of corruptions) {
    const state = createInitialState();
    state.gold = 123;
    corrupt(state.heroes[0]);
    const raw = JSON.stringify(state);
    storage.set('idle_abyss_save', raw);
    const session = createSaveSession();
    assert.equal(session.loaded, null, label);
    assert.equal(session.initialStatus, 'unreadable', label);
    const activeGame = gameReducer(createInitialState(), { type: 'TICK', dt: 100 });
    assert.equal(session.save(activeGame), 'unreadable', label);
    assert.equal(storage.get('idle_abyss_save'), raw, label);
  }
});

test('damaged stored gear is preserved and shows the recovery warning instead of crashing the app', async () => {
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');
  const item = { id: 'fixture-gear', name: 'Iron Blade', emoji: '⚔️', slot: 'weapon', rarity: 'common', level: 1, stats: { attack: 15 } };
  const damaged = [
    ['inventory not a list', s => { s.inventory = null; }],
    ['null inventory entry', s => { s.inventory = [null]; }],
    ['missing inventory stats', s => { s.inventory = [{ ...item, stats: null }]; }],
    ['invalid equipped stats', s => { s.heroes[0].equipment.weapon = { ...item, stats: null }; }],
    ['string stat', s => { s.heroes[0].equipment.weapon = { ...item, stats: { attack: '15' } }; }],
    ['invalid rarity', s => { s.inventory = [{ ...item, rarity: 'unknown' }]; }],
    ['wrong equipped slot', s => { s.heroes[0].equipment.armor = item; }],
  ];
  for (const [label, corrupt] of damaged) {
    const state = createInitialState();
    state.gold = 123;
    state.activeTab = 'upgrades';
    state.lastOnlineTime = Date.now() - 120000;
    corrupt(state);
    const raw = JSON.stringify(state);
    storage.set('idle_abyss_save', raw);
    const markup = renderToStaticMarkup(createElement(App));
    assert.match(markup, /stored game couldn’t be loaded/, label);
    const session = createSaveSession();
    assert.equal(session.loaded, null, label);
    assert.equal(session.save(gameReducer(createInitialState(), { type: 'TICK', dt: 100 })), 'unreadable', label);
    assert.equal(storage.get('idle_abyss_save'), raw, label);
  }
});

test('valid inventory and equipped gear survive a full save and load, including sparse stat bags', () => {
  const state = createInitialState();
  const item = { id: 'fixture-gear', name: 'Iron Blade', emoji: '⚔️', slot: 'weapon', rarity: 'common', level: 1, stats: { attack: 15 } };
  state.inventory = [item];
  state.heroes[0].equipment.accessory = { ...item, id: 'fixture-charm', slot: 'accessory', rarity: 'rare', stats: { critChance: 0.05 } };
  const restored = roundTrip(state);
  assert.deepEqual(restored.inventory, state.inventory);
  assert.deepEqual(restored.heroes[0].equipment, state.heroes[0].equipment);
  const equipped = gameReducer(restored, { type: 'EQUIP_ITEM', heroId: 'knight', itemId: item.id });
  assert.equal(equipped.inventory.length, 0);
  assert.equal(getHeroStats(equipped.heroes[0], equipped).attack, getHeroStats(restored.heroes[0], restored).attack + 15);
  // Old saves which have no inventory field at all retain their default empty inventory.
  const legacy = JSON.parse(JSON.stringify(state));
  delete legacy.inventory;
  storage.set('idle_abyss_save', JSON.stringify(legacy));
  assert.deepEqual(createSaveSession().loaded.inventory, []);
});

test('damaged prestige upgrade records preserve save and display recovery instead of breaking gameplay', async () => {
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');
  const damaged = [
    ['missing array', s => { s.prestigeUpgrades = null; }],
    ['null entry', s => { s.prestigeUpgrades[0] = null; }],
    ['overflow level', s => { s.prestigeUpgrades[0].currentLevel = Infinity; }],
    ['level above cap', s => { s.prestigeUpgrades[0].currentLevel = 51; }],
    ['invalid multiplier', s => { s.prestigeUpgrades[0].effectPerLevel = '0.25'; }],
    ['negative cost', s => { s.prestigeUpgrades[0].cost = -1; }],
  ];
  for (const [label, corrupt] of damaged) {
    const state = createInitialState();
    state.activeTab = 'prestige';
    state.abyssShards = 25;
    state.lastOnlineTime = Date.now() - 120000;
    corrupt(state);
    const raw = JSON.stringify(state);
    storage.set('idle_abyss_save', raw);
    const markup = renderToStaticMarkup(createElement(App));
    assert.match(markup, /stored game couldn’t be loaded/, label);
    const session = createSaveSession();
    assert.equal(session.loaded, null, label);
    assert.equal(session.save(tick(createInitialState())), 'unreadable', label);
    assert.equal(storage.get('idle_abyss_save'), raw, label);
  }
});

test('valid prestige purchases including capped upgrades and absent legacy fields reload', () => {
  const state = createInitialState();
  state.abyssShards = 25;
  state.prestigeUpgrades[1].currentLevel = state.prestigeUpgrades[1].maxLevel;
  const purchased = gameReducer(state, { type: 'BUY_PRESTIGE_UPGRADE', upgradeId: 'damage_mult' });
  const restored = roundTrip(purchased);
  assert.deepEqual(restored.prestigeUpgrades, purchased.prestigeUpgrades);
  assert.equal(restored.abyssShards, 24);
  const legacy = JSON.parse(JSON.stringify(state));
  delete legacy.prestigeUpgrades;
  storage.set('idle_abyss_save', JSON.stringify(legacy));
  assert.ok(createSaveSession().loaded.prestigeUpgrades.every(upgrade => upgrade.currentLevel === 0));
});

test('damaged active party selections preserve the save and display recovery instead of crashing startup', async () => {
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');
  for (const selection of [null, 'knight', { knight: true }, [null], ['knight', 42]]) {
    const state = createInitialState();
    state.gold = 123;
    state.lastOnlineTime = Date.now() - 120000;
    state.activeHeroIds = selection;
    const raw = JSON.stringify(state);
    storage.set('idle_abyss_save', raw);
    const markup = renderToStaticMarkup(createElement(App));
    assert.match(markup, /stored game couldn’t be loaded/, JSON.stringify(selection));
    const session = createSaveSession();
    assert.equal(session.loaded, null);
    assert.equal(session.save(tick(createInitialState())), 'unreadable');
    assert.equal(storage.get('idle_abyss_save'), raw);
  }
});

test('intentional empty party selections and legacy absent selections still load', () => {
  const state = createInitialState();
  state.activeHeroIds = [];
  assert.deepEqual(roundTrip(state).activeHeroIds, []);
  const legacy = JSON.parse(JSON.stringify(state));
  delete legacy.activeHeroIds;
  storage.set('idle_abyss_save', JSON.stringify(legacy));
  assert.deepEqual(createSaveSession().loaded.activeHeroIds, ['knight']);
});

test('damaged live monster data preserves the save rather than crashing or corrupting combat progress', async () => {
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');
  const damaged = [
    ['invalid monster', s => { s.currentMonster = 'monster'; }],
    ['invalid visible name', s => { s.currentMonster.name = {}; }],
    ['missing health', s => { delete s.currentMonster.hp; }],
    ['invalid maximum health', s => { s.currentMonster.maxHp = 0; }],
    ['invalid attack', s => { s.currentMonster.attack = 'invalid'; }],
    ['invalid reward', s => { s.currentMonster.goldReward = null; }],
    ['invalid boss flag', s => { s.currentMonster.isBoss = 'false'; }],
    ['invalid stun', s => { s.currentMonster.stunRemaining = 'invalid'; }],
    ['invalid poison', s => { s.currentMonster.poison = { totalDamage: 100, elapsedMs: -1 }; }],
  ];
  for (const [label, corrupt] of damaged) {
    const state = createInitialState();
    state.gold = 123;
    state.lastOnlineTime = Date.now() - 120000;
    corrupt(state);
    const raw = JSON.stringify(state);
    storage.set('idle_abyss_save', raw);
    const session = createSaveSession();
    assert.equal(session.loaded, null, label);
    assert.match(renderToStaticMarkup(createElement(App)), /stored game couldn’t be loaded/, label);
    assert.equal(session.save(tick(createInitialState())), 'unreadable', label);
    assert.equal(storage.get('idle_abyss_save'), raw, label);
  }
});

test('negative health before kill accounting and legacy missing monster still recover correctly', () => {
  const state = createInitialState();
  state.currentMonster.hp = -5;
  const pending = roundTrip(state);
  assert.equal(pending.currentMonster.hp, -5);
  assert.equal(tick(pending).monstersKilled, state.monstersKilled + 1);
  const legacy = JSON.parse(JSON.stringify(state));
  delete legacy.currentMonster;
  storage.set('idle_abyss_save', JSON.stringify(legacy));
  assert.equal(createSaveSession().loaded.currentMonster, null);
});

test('Deathwish gains damage as the berserker loses effective HP, including equipment and saved progress', () => {
  let state = createInitialState();
  state.gold = 50000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'berserker' });
  const warrior = state.heroes.find(h => h.id === 'berserker');
  warrior.level = 20;
  warrior.equipment.armor = { id: 'deathwish-fixture', name: 'Test Armor', rarity: 'common', slot: 'armor', level: 1, emoji: '🛡️', stats: { hp: 350 } };
  const stats = getHeroStats(warrior, state);
  const skill = warrior.skills.find(sk => sk.id === 'deathwish');
  state.currentMonster = { ...state.currentMonster, hp: 100000, maxHp: 100000 };
  const castAt = (hp, restore = false) => {
    warrior.baseStats.hp = hp;
    const ready = restore ? roundTrip(state) : state;
    return gameReducer(ready, { type: 'USE_SKILL', heroId: warrior.id, skillId: skill.id });
  };
  const damage = result => 100000 - result.currentMonster.hp;
  const base = skill.damage * stats.attack / 15;
  assert.equal(damage(castAt(stats.maxHp)), Math.floor(base));
  assert.equal(damage(castAt(stats.maxHp / 2)), Math.floor(base * 1.5));
  const low = castAt(0);
  assert.equal(damage(low), Math.floor(base * 2));
  assert.match(low.combatLog[0].text, /2x damage/);
  assert.equal(low.heroes.find(h => h.id === warrior.id).skills.find(sk => sk.id === skill.id).currentCooldown, 15);
  assert.equal(gameReducer(low, { type: 'USE_SKILL', heroId: warrior.id, skillId: skill.id }).currentMonster.hp, low.currentMonster.hp);
  skill.description = 'More damage at low HP';
  assert.equal(damage(castAt(stats.maxHp / 2, true)), Math.floor(base * 1.5));
  assert.match(roundTrip(state).heroes.find(h => h.id === warrior.id).skills.find(sk => sk.id === skill.id).description, /2x/);
});

test('hero cards report current and maximum effective HP, including when a wounded berserker is on standby', async () => {
  let state = createInitialState();
  state.gold = 100000;
  state = gameReducer(state, { type: 'UNLOCK_HERO', heroId: 'berserker' });
  const warrior = state.heroes.find(hero => hero.id === 'berserker');
  warrior.equipment.armor = { id: 'health-fixture', name: 'Test Armor', slot: 'armor', rarity: 'common', level: 1, emoji: '🛡️', stats: { hp: 100 } };
  const max = getHeroStats(warrior, state).maxHp;
  warrior.baseStats.hp = max / 2;
  state = gameReducer(state, { type: 'SET_ACTIVE_HERO', heroId: 'berserker', active: false });
  const { HeroPanel } = await server.ssrLoadModule('/src/components/HeroPanel.tsx');
  const markup = renderToStaticMarkup(createElement(HeroPanel, { state, dispatch() {} }));
  assert.match(markup, new RegExp('aria-label="' + warrior.name + ' health"'));
  assert.match(markup, new RegExp('aria-valuemax="' + max + '"'));
  assert.match(markup, new RegExp('aria-valuenow="' + max / 2 + '"'));
  assert.match(markup, new RegExp('>' + max / 2 + ' / ' + max + '<'));
  assert.equal(state.heroes.find(h => h.id === 'berserker').baseStats.hp, max / 2);
});

test('hero skill cards identify locked, cooling down and waiting skills without a hover tooltip', async () => {
  const { HeroPanel } = await server.ssrLoadModule('/src/components/HeroPanel.tsx');
  const state = createInitialState();
  const knight = state.heroes[0];
  knight.level = 5;
  knight.skills.find(skill => skill.id === 'shield_bash').currentCooldown = 3.7;
  state.currentMonster = null;
  const markup = renderToStaticMarkup(createElement(HeroPanel, { state, dispatch() {} }));
  assert.match(markup, /aria-label="Shield Bash: 4s cooldown"/);
  assert.match(markup, /aria-label="War Cry: waiting for enemy"/);
  assert.match(markup, /aria-label="Cleave: unlock at level 10"/);
  assert.match(markup, /<span[^>]*>Shield Bash<\/span>.*?<span[^>]*>4s<\/span>/);
  assert.match(markup, /<span[^>]*>Cleave<\/span>.*?<span[^>]*>🔒 Lv10<\/span>/);
  assert.match(markup, /aria-pressed="true" aria-label="Sir Aldric active in party"/);
});

test('a roster achievement is earned when the last hero unlocks, even during a death animation before prestige', () => {
  const state = bossAtFloor(10);
  state.monsterDying = true;
  state.bossesKilled = 9;
  state.gold = 50000;
  const last = state.heroes.at(-1);
  for (const hero of state.heroes.slice(0, -1)) hero.unlocked = true;
  state.achievements.find(a => a.id === 'heroes_all').unlocked = false;
  const unlocked = gameReducer(state, { type: 'UNLOCK_HERO', heroId: last.id });
  assert.equal(unlocked.achievements.find(a => a.id === 'heroes_all').unlocked, true);
  assert.equal(unlocked.abyssShards, 15);
  const reset = gameReducer(unlocked, { type: 'PRESTIGE' });
  assert.equal(reset.abyssShards, 16);
  assert.equal(reset.achievements.find(a => a.id === 'heroes_all').unlocked, true);
  assert.equal(tick(roundTrip(reset)).abyssShards, 16);
});

test('both single and bulk hero upgrades award an achieved level milestone before the next tick', () => {
  for (const type of ['UPGRADE_HERO', 'BUY_MAX_HERO_LEVELS']) {
    const state = createInitialState();
    const hero = state.heroes[0];
    hero.level = 9;
    state.gold = 100;
    const upgraded = gameReducer(state, { type, heroId: hero.id });
    assert.ok(upgraded.heroes[0].level >= 10);
    assert.equal(upgraded.achievements.find(a => a.id === 'hero_lv10').unlocked, true);
    assert.equal(upgraded.totalGold, 500);
    assert.equal(tick(roundTrip(upgraded)).totalGold, 500);
  }
});

test('malformed saved skill mechanics cannot poison combat arithmetic or overwrite recoverable progress', () => {
  const corruptions = [
    ['non-numeric damage', skill => { skill.damage = 'bad damage'; }],
    ['negative cooldown', skill => { skill.cooldown = -5; }],
    ['invalid unlock level', skill => { skill.unlockLevel = null; }],
    ['non-numeric effect', skill => { skill.effectValue = 'not a multiplier'; }],
    ['unrecognized effect', skill => { skill.effect = 'unknown'; }],
  ];
  for (const [label, corrupt] of corruptions) {
    const state = createInitialState();
    state.gold = 456;
    state.heroes[0].level = 5;
    corrupt(state.heroes[0].skills[1]);
    const raw = JSON.stringify(state);
    storage.set('idle_abyss_save', raw);
    const session = createSaveSession();
    assert.equal(session.initialStatus, 'unreadable', label);
    assert.equal(session.loaded, null, label);
    assert.equal(session.save(createInitialState()), 'unreadable', label);
    assert.equal(storage.get('idle_abyss_save'), raw, label);
  }
});

test('valid saved skills retain live cooldown and optional effects', () => {
  const state = createInitialState();
  const knight = state.heroes[0];
  knight.level = 10;
  knight.skills[1].currentCooldown = 13;
  const restored = roundTrip(state);
  assert.deepEqual(restored.heroes[0].skills, knight.skills);
  assert.ok(Number.isFinite(gameReducer(restored, { type: 'TICK', dt: 100 }).dps));
});

test('experience levels and paid levels grant identical permanent stats', () => {
  const starting = createInitialState();
  starting.heroes[0].baseStats.defense = 40; // Make percentage growth visible after flooring.
  starting.gold = 1000;
  const earned = tick({
    ...starting,
    currentMonster: { ...starting.currentMonster, hp: 0, xpReward: 220 },
  });
  let purchased = starting;
  for (let i = 0; i < 2; i++) {
    purchased = gameReducer(purchased, { type: 'UPGRADE_HERO', heroId: 'knight' });
  }
  assert.equal(earned.heroes[0].level, 3);
  assert.equal(purchased.heroes[0].level, 3);
  assert.equal(earned.heroes[0].xp, 0);
  assert.equal(earned.heroes[0].xpToNext, purchased.heroes[0].xpToNext);
  assert.deepEqual(earned.heroes[0].baseStats, purchased.heroes[0].baseStats);
  assert.deepEqual(getHeroStats(earned.heroes[0], earned), getHeroStats(purchased.heroes[0], purchased));
  assert.deepEqual(roundTrip(earned).heroes[0].baseStats, purchased.heroes[0].baseStats);
});

test('Buy Max reinvests earned hero milestone gold just like repeated single level purchases', () => {
  for (const startLevel of [9, 24]) {
    for (const alreadyUnlocked of [false, true]) {
      const start = createInitialState();
      const hero = start.heroes[0];
      const milestone = 'hero_lv' + (startLevel + 1);
      hero.level = startLevel;
      start.gold = Math.floor(10 * Math.pow(1.25, startLevel - 1));
      for (const achievement of start.achievements) {
        achievement.unlocked = achievement.condition(start);
        if (achievement.id === milestone) achievement.unlocked = alreadyUnlocked;
      }

      let sequential = start;
      let purchases = 0;
      while (true) {
        const upgraded = gameReducer(sequential, { type: 'UPGRADE_HERO', heroId: hero.id });
        if (upgraded.heroes[0].level === sequential.heroes[0].level) break;
        sequential = upgraded;
        assert.ok(++purchases < 1000);
      }

      const bulk = gameReducer(start, { type: 'BUY_MAX_HERO_LEVELS', heroId: hero.id });
      assert.equal(bulk.heroes[0].level, sequential.heroes[0].level, milestone);
      assert.deepEqual(bulk.heroes[0], sequential.heroes[0]);
      assert.equal(bulk.gold, sequential.gold);
      assert.equal(bulk.totalGold, sequential.totalGold);
      assert.equal(bulk.achievements.find(a => a.id === milestone).unlocked, true);
      assert.ok(bulk.gold < Math.floor(10 * Math.pow(1.25, bulk.heroes[0].level - 1)));
      assert.equal(roundTrip(bulk).gold, bulk.gold);
    }
  }
});
