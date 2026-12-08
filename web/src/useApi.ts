import { useCallback, useEffect, useState } from 'react';
import { api, messageFor } from './api';

// Loads one GET route for a screen (null: nothing to load yet). reload() asks
// again after a change; an answer that arrives after the screen has gone is dropped.
export function useApi<T>(path: string | null): { data: T | null; error: string | null; reload: () => void } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (path === null) return;
    let live = true;
    api<T>('GET', path)
      .then(({ data }) => live && setState({ data, error: null }))
      .catch((err: unknown) => live && setState((s) => ({ data: s.data, error: messageFor(err) })));
    return () => {
      live = false;
    };
  }, [path, round]);

  const reload = useCallback(() => setRound((r) => r + 1), []);
  return { ...state, reload };
}
