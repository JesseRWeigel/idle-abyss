import { useReducer, useEffect, useLayoutEffect, useRef, useCallback, useState } from 'react';
import { GameAction } from '../engine/types';
import { gameReducer, createInitialState, calculateOfflineEarnings } from '../engine/gameEngine';
import { saveGame, loadGame, SAVE_INTERVAL } from '../engine/saveSystem';

export function useGame() {
  const [state, dispatch] = useReducer(gameReducer, null, () => {
    const saved = loadGame();
    if (saved) {
      // Calculate offline earnings
      const offline = calculateOfflineEarnings(saved);
      if (offline.gold > 0) {
        return {
          ...saved,
          gold: saved.gold + offline.gold,
          totalGold: saved.totalGold + offline.gold,
          showOfflineEarnings: true,
          offlineEarnings: offline,
          lastOnlineTime: Date.now(),
        };
      }
      return { ...saved, lastOnlineTime: Date.now() };
    }
    return createInitialState();
  });

  const [saveFailed, setSaveFailed] = useState(false);
  const stateRef = useRef(state);
  const retrySave = useCallback(() => {
    setSaveFailed(!saveGame(stateRef.current));
  }, []);
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Game loop - 100ms tick
  useEffect(() => {
    const interval = setInterval(() => {
      dispatch({ type: 'TICK', dt: 100 });
    }, 100);
    return () => clearInterval(interval);
  }, []);

  // Finish the transition even while the dungeon tab is unmounted.
  useEffect(() => {
    if (!state.monsterDying) return;
    const timer = setTimeout(() => dispatch({ type: 'MONSTER_DEATH_DONE' }), 400);
    return () => clearTimeout(timer);
  }, [state.monsterDying]);

  // Auto-save
  useEffect(() => {
    const interval = setInterval(retrySave, SAVE_INTERVAL);
    return () => clearInterval(interval);
  }, [retrySave]);

  // Save on page unload
  useEffect(() => {
    const handleUnload = () => saveGame(stateRef.current);
    const handleVisibilityChange = () => {
      if (document.hidden) retrySave();
    };
    window.addEventListener('beforeunload', handleUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [retrySave]);

  const act = useCallback((action: GameAction) => dispatch(action), []);

  return { state, dispatch: act, saveFailed };
}
