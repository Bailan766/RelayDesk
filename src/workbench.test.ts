import { describe, expect, it } from 'vitest';
import {
  chooseFasterNode,
  previewRuleTarget,
  readRoutingSnapshot,
  SELECTION_COOLDOWN_MS,
  selectionCooldownRemaining,
  summarizeRoutingChanges,
  type RoutingSnapshot,
} from './workbench';

describe('automatic selection safeguards', () => {
  it('requires a measured improvement and respects manual-switch cooldown', () => {
    const samples = [{ id: 'a', milliseconds: 250 }, { id: 'b', milliseconds: 160 }];
    expect(chooseFasterNode('a', samples, 300_000, 0)?.id).toBe('b');
    expect(chooseFasterNode('a', samples, 300_000, 200_000)).toBeNull();
    expect(chooseFasterNode('a', [{ id: 'a', milliseconds: 120 }, { id: 'b', milliseconds: 85 }], 300_000, 0)).toBeNull();
    expect(chooseFasterNode('a', [{ id: 'a', milliseconds: 800 }, { id: 'b', milliseconds: 650 }], 300_000, 0)).toBeNull();
    expect(chooseFasterNode('a', [{ id: 'a' }, { id: 'b', milliseconds: 10 }], 300_000, 0)).toBeNull();
    expect(chooseFasterNode('a', [{ id: 'a', milliseconds: 200 }, { id: 'b', milliseconds: NaN }], 300_000, 0)).toBeNull();
  });

  it('computes cooldown remaining cleanly across boundaries and clock skew', () => {
    expect(selectionCooldownRemaining(300_000, 0)).toBe(0);
    expect(selectionCooldownRemaining(300_000, 300_000)).toBe(SELECTION_COOLDOWN_MS);
    expect(selectionCooldownRemaining(300_000, 200_000)).toBe(20_000);
    expect(selectionCooldownRemaining(320_000, 200_000)).toBe(0);
    expect(selectionCooldownRemaining(100_000, 200_000)).toBe(0);
  });
});

describe('routing preview', () => {
  const before: RoutingSnapshot = { rules: [{ type: 'domain_suffix', value: 'example.test', action: 'direct' }], ruleDefaultAction: 'proxy', ruleSets: [] };
  it('detects removals, insertions, defaults, rule-sets, overrides and reordering even alongside edits', () => {
    const next: RoutingSnapshot = { ...before, rules: [{ type: 'domain', value: 'api.example.test', action: 'reject' }], ruleDefaultAction: 'direct' };
    expect(summarizeRoutingChanges(before, next)).toMatchObject({ added: 1, removed: 1, reordered: false, defaultChanged: true });
    const two: RoutingSnapshot = { ...before, rules: [...before.rules, ...next.rules] };
    expect(summarizeRoutingChanges(two, { ...two, rules: [...two.rules].reverse() })).toMatchObject({ added: 0, removed: 0, reordered: true });
    const addedAndReordered: RoutingSnapshot = {
      ...two,
      rules: [two.rules[1], { type: 'domain', value: 'extra.example.test', action: 'proxy' }, two.rules[0]],
      ruleSets: [{ tag: 'geoip-cn', label: 'CN', url: 'https://example.test/cn.srs', format: 'binary', action: 'direct', enabled: true }],
      mihomoOverride: { extra: true },
    };
    expect(summarizeRoutingChanges(two, addedAndReordered)).toMatchObject({
      added: 1,
      removed: 0,
      reordered: true,
      setsChanged: true,
      overrideChanged: true,
    });
    const insertedWithoutReorder: RoutingSnapshot = {
      ...two,
      rules: [{ type: 'domain', value: 'extra.example.test', action: 'proxy' }, ...two.rules],
    };
    expect(summarizeRoutingChanges(two, insertedWithoutReorder)).toMatchObject({ added: 1, removed: 0, reordered: false });
  });
  it('rejects malformed or invalid routing snapshots safely', () => {
    expect(readRoutingSnapshot('')).toBeNull();
    expect(readRoutingSnapshot('{bad json')).toBeNull();
    expect(readRoutingSnapshot(JSON.stringify({ rules: 'nope', ruleDefaultAction: 'proxy', ruleSets: [] }))).toBeNull();
    expect(readRoutingSnapshot(JSON.stringify({ rules: [], ruleDefaultAction: 'reject', ruleSets: [] }))).toBeNull();
    expect(readRoutingSnapshot(JSON.stringify(before))).toEqual(before);
  });
  it('previews priority and pinned-target changes without treating suffixes as substring matches', () => {
    const next: RoutingSnapshot = { ...before, rules: [{ type: 'domain', value: 'api.example.test', action: 'proxy', target: 'pinned-node' }, ...before.rules] };
    expect(previewRuleTarget('api.example.test', before).route).toBe('direct');
    expect(previewRuleTarget('api.example.test', next).route).toBe('pinned-node');
    expect(previewRuleTarget('notexample.test', next).route).toBe('proxy');
  });
});
