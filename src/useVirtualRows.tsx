import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export function virtualRange(count: number, top: number, rowHeight: number, height: number, overscan = 4) {
  const start = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const end = Math.min(count, Math.ceil((top + height) / rowHeight) + overscan);
  return { start: Math.min(start, count), end, before: Math.min(start, count) * rowHeight, after: Math.max(0, count - end) * rowHeight };
}
/** Table rows and node lists share a bounded viewport; keyboard focus remains on mounted rows. */
export function useVirtualRows(count: number, rowHeight: number, resetKey: unknown) {
  const element = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => { element.current = node; setViewport(node); }, []);
  const [position, setPosition] = useState({ top: 0, height: 600 });
  const [heights, setHeights] = useState(new Map<number, number>());
  const measured = useRef(new Map<number, { node: Element; observer: ResizeObserver }>());
  const refs = useRef(new Map<number, (node: Element | null) => void>());
  const measure = useCallback((index: number) => {
    let callback = refs.current.get(index);
    if (!callback) {
      callback = node => {
        measured.current.get(index)?.observer.disconnect(); measured.current.delete(index);
        if (!node) return;
        const observer = new ResizeObserver(() => {
          const height = Math.ceil(node.getBoundingClientRect().height);
          if (height > 0) setHeights(previous => previous.get(index) === height ? previous : new Map(previous).set(index, height));
        });
        observer.observe(node); measured.current.set(index, { node, observer });
      };
      refs.current.set(index, callback);
    }
    return callback;
  }, []);
  useLayoutEffect(() => {
    if (element.current) element.current.scrollTop = 0;
    setPosition(p => ({ ...p, top: 0 }));
    setHeights(new Map());
  }, [resetKey]);
  useEffect(() => {
    const el = viewport;
    if (!el) return;
    const update = () => setPosition({ top: el.scrollTop, height: el.clientHeight });
    const observer = new ResizeObserver(update);
    observer.observe(el); el.addEventListener('scroll', update, { passive: true }); update();
    return () => { observer.disconnect(); el.removeEventListener('scroll', update); };
  }, [viewport]);
  useEffect(() => () => { measured.current.forEach(item => item.observer.disconnect()); measured.current.clear(); refs.current.clear(); }, []);
  const offsets = useMemo(() => {
    const values = [0];
    for (let index = 0; index < count; index++) values.push(values[index] + (heights.get(index) ?? rowHeight));
    return values;
  }, [count, rowHeight, heights]);
  function find(top: number) {
    let low = 0, high = count;
    while (low < high) { const mid = Math.floor((low + high) / 2); if (offsets[mid + 1] <= top) low = mid + 1; else high = mid; }
    return low;
  }
  const start = Math.max(0, find(position.top) - 4);
  const end = Math.min(count, find(position.top + position.height) + 5);
  return { ref, element, measure, start, end, before: offsets[start], after: offsets[count] - offsets[end] };
}
export function VirtualNodes<T extends { id: string }>({ items, render, grid = false }: {
  items: readonly T[]; render: (item: T) => ReactNode; grid?: boolean;
}) {
  const [columns, setColumns] = useState(1);
  const rowHeight = grid ? 180 : 88;
  const rows = Math.ceil(items.length / columns);
  const range = useVirtualRows(rows, rowHeight, `${items[0]?.id}:${items.length}:${grid}`);
  useLayoutEffect(() => {
    const el = range.element.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setColumns(grid ? Math.max(1, Math.floor((el.clientWidth + 10) / 274)) : 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [grid, range.ref]);
  return <div ref={range.ref} tabIndex={0} aria-label="节点滚动列表" className={grid ? 'virtual-nodes' : 'virtual-nodes node-list'} style={{ maxHeight: '65vh', overflow: 'auto' }}>
    <div style={{ height: range.before }} aria-hidden />
    {Array.from({length: range.end - range.start}, (_, offset) => {
      const row = range.start + offset;
      return <div key={items[row * columns]?.id} ref={range.measure(row)} style={{ display: 'grid',
        gridTemplateColumns: `repeat(${columns}, minmax(0,1fr))`, gap: grid ? 10 : 0, paddingBottom: grid ? 10 : 0 }}>
        {items.slice(row * columns, (row + 1) * columns).map((item, index) => <div key={item.id} style={{ minWidth: 0 }}
          aria-posinset={row * columns + index + 1} aria-setsize={items.length}>{render(item)}</div>)}
      </div>;
    })}
    <div style={{ height: range.after }} aria-hidden />
  </div>;
}
