import { nodeRevision } from './subscription';
import type { Subscription } from './workspace';
export type SubscriptionChanges = { added: number; removed: number; changed: number; selected: 'unchanged' | 'pending_apply' | 'removed'; timestamp: number };
export function subscriptionChanges(before: Subscription, after: Subscription, selected?: string): SubscriptionChanges {
  const previous = new Map(before.parsed.nodes.map(n => [n.id, nodeRevision(n)]));
  const next = new Map(after.parsed.nodes.map(n => [n.id, nodeRevision(n)]));
  return {
    added: [...next.keys()].filter(id => !previous.has(id)).length,
    removed: [...previous.keys()].filter(id => !next.has(id)).length,
    changed: [...next].filter(([id, rev]) => previous.has(id) && previous.get(id) !== rev).length,
    selected: !selected || !previous.has(selected) ? 'unchanged' : !next.has(selected) ? 'removed'
      : previous.get(selected) !== next.get(selected) ? 'pending_apply' : 'unchanged',
    timestamp: Date.now(),
  };
}
