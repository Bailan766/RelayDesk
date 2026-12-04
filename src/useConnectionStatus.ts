import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { ProxyStatus } from './utils/nodes';

export const connectionLabels = {
  disconnected: '未连接', starting: '启动中', entry_ready: '入口就绪，等待验证',
  verified: '验证通过', verification_failed: '验证失败', recovering: '恢复中', stopping: '停止中', error: '连接错误',
} as const;
export type AuthoritativeConnection = {
  state: keyof typeof connectionLabels; sessionId: string | null; operationId: number;
  failureStage: string | null; recoverable: boolean; attempts: number; reason: string | null;
};
export function useConnectionStatus() {
  const [status, setStatus] = useState<(ProxyStatus & { observedAt: number }) | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let timer: number;
    async function poll() {
      try {
        const observedAt = Date.now();
        const next = await invoke<ProxyStatus>('proxy_status');
        if (alive && (next.phase !== 'busy' || ['starting','stopping'].includes(next.connection.state))) setStatus({ ...next, observedAt });
      } finally { if (alive) timer = window.setTimeout(() => void poll().catch(() => {}), 500); }
    }
    void poll().catch(() => {});
    return () => { alive = false; window.clearTimeout(timer); };
  }, []);
  return status;
}
