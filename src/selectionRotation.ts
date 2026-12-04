/** Every round includes the active node and the next eleven distinct candidates. */
export function rotateCandidates<T extends { id: string }>(active: T, pool: readonly T[], cursor: number, limit = 12) {
  const seen = new Set([active.id]);
  const remaining = pool.filter(node => {
    if (seen.has(node.id)) return false;
    seen.add(node.id); return true;
  });
  const count = Math.min(Math.max(0, limit - 1), remaining.length);
  const start = remaining.length ? cursor % remaining.length : 0;
  return { candidates: [active, ...Array.from({ length: count }, (_, i) => remaining[(start + i) % remaining.length])],
    cursor: remaining.length ? (start + count) % remaining.length : 0 };
}
