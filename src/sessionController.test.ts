import { expect, it, vi } from 'vitest';
import { ConnectionIntent, replaceSession } from './sessionController';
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
