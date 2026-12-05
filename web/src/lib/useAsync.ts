import { useCallback, useEffect, useRef, useState } from "react";

export interface AsyncState<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  /** Fetch again. Keeps showing the current data while it loads. */
  reload: () => Promise<void>;
}

/**
 * Runs `load` when `deps` change. With `pollMs`, repeats quietly while
 * `shouldPoll(data)` is true.
 *
 * `deps` must be plain values (strings, numbers, undefined). `data` is only
 * ever the result for the current deps: the render right after a change
 * already sees `undefined`, never the previous result.
 */
export function useAsync<T>(
  load: () => Promise<T>,
  deps: readonly (string | number | boolean | null | undefined)[],
  options: { pollMs?: number; shouldPoll?: (data: T) => boolean } = {},
): AsyncState<T> {
  const key = JSON.stringify(deps.map((d) => (d === undefined ? null : d)));
  const [result, setResult] = useState<{ key: string; data?: T; error?: Error } | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const keyRef = useRef(key);
  keyRef.current = key;

  const run = useCallback(async () => {
    const mine = ++generation.current;
    const forKey = keyRef.current;
    try {
      const data = await loadRef.current();
      if (mine !== generation.current) return;
      setResult({ key: forKey, data });
    } catch (e) {
      if (mine !== generation.current) return;
      const error = e instanceof Error ? e : new Error(String(e));
      // Keep the data already shown for these deps; a failed refresh should not blank the page.
      setResult((prev) => (prev && prev.key === forKey ? { ...prev, error } : { key: forKey, error }));
    } finally {
      if (mine === generation.current) setTick((t) => t + 1);
    }
  }, []);

  useEffect(() => {
    void run();
    return () => {
      generation.current++;
    };
  }, [key, run]);

  const current = result && result.key === key ? result : undefined;
  const data = current?.data;
  const error = current?.error;

  useEffect(() => {
    const { pollMs, shouldPoll } = optionsRef.current;
    if (!pollMs || data === undefined) return;
    if (shouldPoll && !shouldPoll(data)) return;
    const timer = window.setTimeout(() => void run(), pollMs);
    return () => window.clearTimeout(timer);
  }, [data, tick, run]);

  return { data, error, loading: current === undefined, reload: run };
}
