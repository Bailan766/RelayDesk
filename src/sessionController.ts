import { invoke } from '@tauri-apps/api/core';
import { buildSessionConfig, withMihomoCustomRules, type SessionPlan } from './config';
import { applyMihomoOverride } from './mihomoOverride';
import { fallbackGroups } from './utils/nodes';
import type { Workspace } from './workspace';
import type { NodeProfile } from './subscription';

export type PreparedSession = {
  command: 'start_proxy' | 'start_mihomo';
  arguments: Record<string, unknown>;
  plan?: SessionPlan;
  node?: NodeProfile;
  original?: { id: string; name: string; content: string };
  port: number;
};
export async function prepareWorkspaceSession(workspace: Workspace, port: number): Promise<PreparedSession> {
  const nodes = workspace.subscriptions.flatMap(s => s.parsed.nodes);
  const original = workspace.subscriptions.find(s => s.id === workspace.mihomoProfile);
  const options = { port, mode: workspace.entryMode, routingMode: workspace.routingMode,
    autoReconnect: workspace.autoReconnect, autoFailover: workspace.selectionStrategy !== 'manual',
    allowLan: workspace.allowLan, bypass: workspace.systemProxyBypass, tunIpv6: workspace.tunIpv6,
    tunStack: workspace.tunStack, tunStrictRoute: workspace.tunStrictRoute };
  if (original?.parsed.mihomo) {
    const config = withMihomoCustomRules(applyMihomoOverride(original.parsed.mihomo, workspace.mihomoOverride),
      workspace.rules, new Map(nodes.map(n => [n.id, n.name])));
    if (!await invoke<boolean>('validate_proxy_config', { config, core: 'mihomo', port })) throw Error('方案原配置未通过内核检查');
    return { command: 'start_mihomo', arguments: { ...options, config, selections: original.mihomoSelections },
      original: { id: original.id, name: original.name, content: original.content }, port };
  }
  const node = nodes.find(n => n.id === workspace.selected);
  if (!node) throw Error('方案未选择可用节点或原配置');
  const plan = buildSessionConfig(node, nodes, port, workspace.rules, workspace.ruleDefaultAction, workspace.ruleSets);
  if (!await invoke<boolean>('validate_proxy_config', { config: plan.config })) throw Error('方案未通过内核配置检查');
  return { command: 'start_proxy', arguments: { ...options, config: plan.config,
    fallbackGroups: fallbackGroups(plan, workspace.subscriptions, new Set(workspace.favorites), workspace.nodeLatencies) },
    plan, node, port };
}

/** One operation token covers validation, replacement, verification and persistence. */
export class ConnectionIntent {
  private epoch = 0;
  begin() { return ++this.epoch; }
  cancel() { this.epoch++; }
  isCurrent(epoch: number) { return epoch === this.epoch; }
}
export async function replaceSession<T>(options: {
  next: T; previous: T; current: () => boolean;
  stop: () => Promise<unknown>; start: (value: T) => Promise<unknown>;
  verify: () => Promise<unknown>; commit: () => Promise<unknown>;
}): Promise<void> {
  const ensureCurrent = () => { if (!options.current()) throw Error('操作已取消'); };
  ensureCurrent();
  await options.stop();
  ensureCurrent();
  try {
    await options.start(options.next);
    ensureCurrent();
    await options.verify();
    ensureCurrent();
    await options.commit();
  } catch (failure) {
    if (!options.current()) throw failure;
    try { await options.stop(); await options.start(options.previous); }
    catch (restoreError) { throw Error(`方案切换失败，旧连接恢复失败：${String(restoreError)}`); }
    throw Error(`方案切换失败，旧连接已恢复：${String(failure)}`);
  }
}
