import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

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
  useLayoutEffect(() => {
    if (element.current) element.current.scrollTop = 0;
    setPosition(p => ({ ...p, top: 0 }));
  }, [resetKey]);
  useEffect(() => {
    const el = viewport;
    if (!el) return;
    const update = () => setPosition({ top: el.scrollTop, height: el.clientHeight });
    const observer = new ResizeObserver(update);
    observer.observe(el); el.addEventListener('scroll', update, { passive: true }); update();
    return () => { observer.disconnect(); el.removeEventListener('scroll', update); };
  }, [viewport]);
  return { ref, element, ...virtualRange(count, position.top, rowHeight, position.height) };
}
export function VirtualNodes<T extends { id: string }>({ items, render, grid = false }: {
  items: readonly T[]; render: (item: T) => ReactNode; grid?: boolean;
}) {
  const [columns, setColumns] = useState(1);
  const [measuredHeight, setMeasuredHeight] = useState(grid ? 160 : 88);
  const rowHeight = measuredHeight + (grid ? 10 : 0);
  const rows = Math.ceil(items.length / columns);
  const range = useVirtualRows(rows, rowHeight, `${items[0]?.id}:${items.length}:${grid}`);
  const sample = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = range.element.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setColumns(grid ? Math.max(1, Math.floor((el.clientWidth + 10) / 274)) : 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [grid, range.ref]);
  useLayoutEffect(() => {
    const el = sample.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      const height = Math.ceil(el.getBoundingClientRect().height);
      if (height > 0) setMeasuredHeight(height);
    });
    observer.observe(el); return () => observer.disconnect();
  }, [items.length, grid]);
  const start = range.start * columns;
  return <div ref={range.ref} className={grid ? 'virtual-nodes' : 'virtual-nodes node-list'} style={{ maxHeight: '65vh', overflow: 'auto' }}>
    <div style={{ height: range.before }} aria-hidden />
    <div style={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0,1fr))`, gap: grid ? 10 : 0 }}>
      {items.slice(start, range.end * columns).map((item, index) => <div key={item.id} ref={index === 0 ? sample : undefined}
        style={{ minHeight: measuredHeight, minWidth: 0 }} aria-posinset={start + index + 1} aria-setsize={items.length}>{render(item)}</div>)}
    </div>
    <div style={{ height: range.after }} aria-hidden />
  </div>;
}
