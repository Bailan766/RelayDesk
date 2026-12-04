import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** Measures input-to-React-commit, including the actual filtering and virtual list render. */
export function useMeasuredSearch() {
  const [value, setValue] = useState('');
  const started = useRef<number>();
  const setSearch = useCallback((next: string) => {
    started.current = performance.now(); setValue(next);
  }, []);
  useLayoutEffect(() => {
    if (started.current === undefined) return;
    performance.measure('relaydesk-node-search', { start: started.current, end: performance.now() });
    started.current = undefined;
    if (performance.getEntriesByName('relaydesk-node-search').length > 200) performance.clearMeasures('relaydesk-node-search');
  }, [value]);
  return [value, setSearch] as const;
}
