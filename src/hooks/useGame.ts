import { useReducer, useEffect, useLayoutEffect, useRef, useCallback, useState } from 'react';
import { GameAction } from '../engine/types';
import { gameReducer, createInitialState, calculateOfflineEarnings } from '../engine/gameEngine';
import { createSaveSession, SAVE_INTERVAL, SAVE_KEY, type SaveResult } from '../engine/saveSystem';

export function useGame() {
  const [saveSession] = useState(createSaveSession);
  const [state, dispatch] = useReducer(gameReducer, saveSession.loaded, saved => {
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

  const [saveStatus, setSaveStatus] = useState<SaveResult>(saveSession.initialStatus);
  const stateRef = useRef(state);
  const retrySave = useCallback(() => {
    setSaveStatus(saveSession.save(stateRef.current));
  }, [saveSession]);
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
    const handleUnload = () => saveSession.save(stateRef.current);
    const handleVisibilityChange = () => {
      if (document.hidden) retrySave();
    };
    const handleStorage = (event?: StorageEvent) => {
      if (event && event.key !== SAVE_KEY && event.key !== null) return;
      if (saveSession.hasConflict()) setSaveStatus('conflict');
    };
    window.addEventListener('beforeunload', handleUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('storage', handleStorage);
    // Cover a write between opening the save session and installing the listener.
    handleStorage();
    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, [retrySave, saveSession]);

  const act = useCallback((action: GameAction) => dispatch(action), []);

  return { state, dispatch: act, saveStatus };
}
