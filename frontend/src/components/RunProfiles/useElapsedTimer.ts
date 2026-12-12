import { useEffect, useState } from 'react';

export const STOP_GRACE_PERIOD_MS = 3000;

/**
 * Compute SIGTERM stop-progress as a clamped 0-100 integer.
 */
export function getStopProgressPercent(
  elapsedSinceStop: number,
  gracePeriod = STOP_GRACE_PERIOD_MS
): number {
  if (gracePeriod <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round((elapsedSinceStop / gracePeriod) * 100)));
}

/**
 * Live elapsed timer returning milliseconds since `startTs` (0 when inactive).
 */
export function useElapsedTimer(startTs: number | undefined, intervalMs = 1000): number {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!startTs) {
      setElapsed(0); // eslint-disable-line react-hooks/set-state-in-effect -- intentional reset when timer stops
      return;
    }
    setElapsed(Date.now() - startTs);
    const id = setInterval(() => {
      setElapsed(Date.now() - startTs);
    }, intervalMs);
    return () => clearInterval(id);
  }, [startTs, intervalMs]);

  return startTs ? elapsed : 0;
}
