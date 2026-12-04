import { describe, expect, it } from 'vitest';
import { emptyWorkspace, deserializeWorkspace, serializeWorkspace } from './workspace';
import { createScheme, renameScheme, deleteScheme, switchScheme, syncSchemes, commitWorkspaceTransition } from './schemes';
import { rotateCandidates } from './selectionRotation';

describe('named configuration schemes', () => {
  it('preserves concurrent global saves and refuses to overwrite a newer scheme edit', () => {
    const baseline = createScheme(syncSchemes(emptyWorkspace), '第二方案', 'second');
    const target = switchScheme(baseline, 'second');
    const current = { ...baseline, theme: 'dark' as const, probeUrl: 'https://updated.example.test/' };
    const committed = commitWorkspaceTransition(current, baseline, target);
    expect(committed.theme).toBe('dark');
    expect(committed.probeUrl).toBe(current.probeUrl);
    expect(committed.activeSchemeId).toBe('second');
    expect(() => commitWorkspaceTransition({ ...current, routingMode: 'direct' }, baseline, target)).toThrow('配置在切换期间已变化');
  });
  it('migrates v2 data to a default scheme and preserves global values across switches', () => {
    const old = { ...emptyWorkspace, version: 2, theme: 'dark', proxyPort: 19000, entryMode: 'local' };
    const migrated = deserializeWorkspace(JSON.stringify(old));
    expect(migrated.schemes[0].name).toBe('默认方案');
    let state = createScheme(migrated, '办公', 'office');
    state = switchScheme(state, 'office');
    state = syncSchemes({ ...state, entryMode: 'system', routingMode: 'global' });
    const restored = switchScheme(state, migrated.activeSchemeId);
    expect(restored.entryMode).toBe('local');
    expect(restored.theme).toBe('dark');
    expect(restored.proxyPort).toBe(19000);
    expect(switchScheme(restored, 'office').routingMode).toBe('global');
    expect(deserializeWorkspace(serializeWorkspace(state)).activeSchemeId).toBe('office');
  });
  it('enforces scheme identities, name limits and active deletion protection', () => {
    const state = deserializeWorkspace(serializeWorkspace(emptyWorkspace));
    expect(() => deleteScheme(state, state.activeSchemeId)).toThrow();
    expect(() => createScheme(state, '', 'x')).toThrow();
    const next = createScheme(state, '第二方案', 'second');
    expect(renameScheme(next, 'second', '移动').schemes[1].name).toBe('移动');
    expect(deleteScheme(next, 'second').schemes).toHaveLength(1);
  });
});
it('rotates a large subscription without starvation and retains the active candidate', () => {
  const nodes = Array.from({ length: 5000 }, (_, i) => ({ id: String(i) }));
  let cursor = 0;
  const seen = new Set<string>();
  for (let round = 0; round < 455; round++) {
    const batch = rotateCandidates(nodes[0], nodes, cursor);
    cursor = batch.cursor;
    expect(batch.candidates.length).toBeLessThanOrEqual(12);
    expect(batch.candidates[0]).toBe(nodes[0]);
    batch.candidates.forEach(n => seen.add(n.id));
  }
  expect(seen.size).toBe(5000);
});
