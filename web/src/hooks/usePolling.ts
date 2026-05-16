/**
 * usePolling — a tiny interval hook. The MVP polls the API for job updates;
 * swap for SSE/websockets later (the JobStatusEvent type in @checkout-qa/shared
 * is already there for that). See docs/ARCHITECTURE.md.
 */
import { useEffect, useRef } from 'react';

export function usePolling(callback: () => void, intervalMs: number, enabled = true): void {
  const savedCallback = useRef(callback);

  useEffect(() => {
    savedCallback.current = callback;
  }, [callback]);

  useEffect(() => {
    if (!enabled) return;
    // Fire immediately, then on each interval.
    savedCallback.current();
    const id = setInterval(() => savedCallback.current(), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, enabled]);
}
