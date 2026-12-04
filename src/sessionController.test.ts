import { expect, it, vi } from 'vitest';
import { ConnectionIntent, replaceSession, snapshotWorkspaceSession } from './sessionController';
import { emptyWorkspace, receiveSubscription, replaceSubscription } from './workspace';
it('retains Mihomo routing mode and its independent failover preference', () => {
  const profile = receiveSubscription('proxies: []\nproxy-groups: [{name: GLOBAL, type: select, proxies: [DIRECT]}]\nrules: [MATCH,DIRECT]', '', null);
  const workspace = { ...replaceSubscription(emptyWorkspace, profile), autoFailover: false, routingMode: 'rule' as const,
    subscriptions: [{ ...profile, mihomoMode: 'direct' as const }], mihomoProfile: profile.id };
  const prepared = snapshotWorkspaceSession(workspace, 17890);
  expect(prepared.arguments).toMatchObject({ routingMode: 'direct', autoFailover: false });
});
it('restores the exact known runtime plan even after the saved node was removed', () => {
  const profile = receiveSubscription('vless://00000000-0000-4000-8000-000000000000@host.test:443?security=tls#old', '', null);
  const workspace = replaceSubscription(emptyWorkspace, profile);
  const original = snapshotWorkspaceSession(workspace, 17890);
  const restored = snapshotWorkspaceSession(emptyWorkspace, 17890, { plan: original.plan, node: original.node });
  expect(restored.arguments.config).toBe(original.arguments.config);
  expect(restored.node).toBe(original.node);
});
it('restores the previous session when connectivity or persistence fails', async () => {
  const start = vi.fn(async (_value: string) => {});
  const commit = vi.fn();
  await expect(replaceSession({ next: 'next', previous: 'old', current: () => true,
    stop: async () => {}, start, verify: async () => { throw Error('offline'); }, commit })).rejects.toThrow('旧连接已恢复');
  expect(start.mock.calls).toEqual([['next'], ['old']]);
  expect(commit).not.toHaveBeenCalled();
});
it('never restarts a session after a manual stop invalidates its token', async () => {
  const intent = new ConnectionIntent();
  const token = intent.begin();
  const start = vi.fn(async (_value: string) => { intent.cancel(); });
  await expect(replaceSession({ next: 'next', previous: 'old', current: () => intent.isCurrent(token),
    stop: async () => {}, start, verify: async () => {}, commit: async () => {} })).rejects.toThrow('取消');
  expect(start.mock.calls).toEqual([['next']]);
});
