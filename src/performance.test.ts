import { expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { virtualRange } from './useVirtualRows';
it('bounds rendered rows for 5,000 nodes and 1,000 connections including the last row', () => {
  for (const count of [5000, 1000]) {
    const start = virtualRange(count, 0, 88, 600);
    expect(start.end - start.start).toBeLessThan(20);
    const end = virtualRange(count, count * 88 - 600, 88, 600);
    expect(end.end).toBe(count);
    expect(end.after).toBe(0);
  }
});
it('records reference filtering and sorting p95 for 5,000 generated nodes', () => {
  const nodes = Array.from({ length: 5000 }, (_, i) => ({ id: i, name: `地区-${i % 12}-节点-${i}`, latency: i % 300 }));
  const timings: number[] = [];
  for (let i = 0; i < 100; i++) {
    const started = performance.now();
    const matches = nodes.filter(n => n.name.includes(`地区-${i % 12}`)).sort((a, b) => a.latency - b.latency);
    virtualRange(matches.length, 0, 88, 600);
    timings.push(performance.now() - started);
  }
  timings.sort((a, b) => a - b);
  console.info(JSON.stringify({ dataset: 5000, trials: 100, p95Ms: timings[94], platform: process.platform, arch: process.arch }));
  expect(timings[94]).toBeLessThan(150);
});
