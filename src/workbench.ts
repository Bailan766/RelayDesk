import { evaluateRuleMatch, type RouteRule, type RuleDefaultAction, type RuleSetConfig } from './config';

export type SelectionStrategy = 'manual' | 'latency' | 'fallback';
export const selectionStrategies: { value: SelectionStrategy; label: string; description: string }[] = [
  { value: 'manual', label: '手动选择', description: '保持你选择的节点，失联时显示提醒。' },
  { value: 'latency', label: '延迟择优', description: '每分钟探测同订阅中已加载的节点；明显更快时切换，切换后冷却两分钟。' },
  { value: 'fallback', label: '故障回退', description: '保持当前节点，连续探测失败后由内核切换同订阅备用线路。' },
];

export const SELECTION_COOLDOWN_MS = 120_000;

export function selectionCooldownRemaining(now: number, lastSwitchAt: number): number {
  if (lastSwitchAt <= 0 || now < lastSwitchAt) return 0;
  return Math.max(0, SELECTION_COOLDOWN_MS - (now - lastSwitchAt));
}

export type SelectionSample = { id: string; milliseconds?: number };
export function chooseFasterNode(
  currentId: string, samples: SelectionSample[], now: number, lastSwitchAt: number,
): { id: string; milliseconds: number; improvement: number } | null {
  if (selectionCooldownRemaining(now, lastSwitchAt) > 0) return null;
  const valid = samples.filter((sample): sample is SelectionSample & { milliseconds: number } =>
    Number.isFinite(sample.milliseconds) && sample.milliseconds! >= 0);
  const current = valid.find(sample => sample.id === currentId);
  // An unreachable current node is handled by the backend's confirmed-failure policy.
  if (!current) return null;
  const best = [...valid].sort((a, b) => a.milliseconds - b.milliseconds)[0];
  if (!best || best.id === currentId) return null;
  const improvement = current.milliseconds - best.milliseconds;
  if (improvement < Math.max(50, current.milliseconds * 0.25)) return null;
  return { ...best, improvement };
}

export type RoutingSnapshot = {
  rules: RouteRule[]; ruleDefaultAction: RuleDefaultAction; ruleSets: RuleSetConfig[]; mihomoOverride?: unknown;
};
export function readRoutingSnapshot(key: string): RoutingSnapshot | null {
  try {
    const value = JSON.parse(key) as RoutingSnapshot;
    return Array.isArray(value.rules) && Array.isArray(value.ruleSets)
      && ['direct', 'proxy'].includes(value.ruleDefaultAction) ? value : null;
  } catch { return null; }
}

export function summarizeRoutingChanges(previous: RoutingSnapshot | null, next: RoutingSnapshot) {
  const signature = (rule: RouteRule) => JSON.stringify([rule.type, rule.value, rule.action, rule.target ?? '']);
  const before = new Map<string, number>();
  const after = new Map<string, number>();
  for (const rule of previous?.rules ?? []) before.set(signature(rule), (before.get(signature(rule)) ?? 0) + 1);
  for (const rule of next.rules) after.set(signature(rule), (after.get(signature(rule)) ?? 0) + 1);
  let added = 0; let removed = 0;
  for (const [key, count] of after) added += Math.max(0, count - (before.get(key) ?? 0));
  for (const [key, count] of before) removed += Math.max(0, count - (after.get(key) ?? 0));
  let reordered = false;
  if (previous) {
    const sharedBefore = new Map<string, number>();
    const sharedAfter = new Map<string, number>();
    for (const [key, count] of before) {
      const common = Math.min(count, after.get(key) ?? 0);
      if (common > 0) {
        sharedBefore.set(key, common);
        sharedAfter.set(key, common);
      }
    }
    const seqBefore: string[] = [];
    for (const rule of previous.rules) {
      const key = signature(rule);
      const remaining = sharedBefore.get(key) ?? 0;
      if (remaining > 0) {
        seqBefore.push(key);
        sharedBefore.set(key, remaining - 1);
      }
    }
    const seqAfter: string[] = [];
    for (const rule of next.rules) {
      const key = signature(rule);
      const remaining = sharedAfter.get(key) ?? 0;
      if (remaining > 0) {
        seqAfter.push(key);
        sharedAfter.set(key, remaining - 1);
      }
    }
    reordered = seqBefore.length !== seqAfter.length || seqBefore.some((item, index) => item !== seqAfter[index]);
  }
  return {
    added, removed, reordered,
    defaultChanged: !!previous && previous.ruleDefaultAction !== next.ruleDefaultAction,
    setsChanged: !!previous && JSON.stringify(previous.ruleSets) !== JSON.stringify(next.ruleSets),
    overrideChanged: !!previous && JSON.stringify(previous.mihomoOverride) !== JSON.stringify(next.mihomoOverride),
  };
}

export function previewRuleTarget(input: string, snapshot: RoutingSnapshot) {
  const match = evaluateRuleMatch(input, snapshot.rules, snapshot.ruleDefaultAction);
  return { ...match, route: match.action === 'proxy' ? match.target ?? 'proxy' : match.action };
}
