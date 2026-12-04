import { invoke } from '@tauri-apps/api/core';
import { buildSessionConfig, withMihomoCustomRules, type SessionPlan } from './config';
import { applyMihomoOverride } from './mihomoOverride';
import { fallbackGroups } from './utils/nodes';
import type { Workspace } from './workspace';
import { parseSubscription, type NodeProfile } from './subscription';

export type PreparedSession = {
  command: 'start_proxy' | 'start_mihomo';
  arguments: Record<string, unknown>;
  plan?: SessionPlan;
  node?: NodeProfile;
  original?: { id: string; name: string; content: string };
  port: number;
};
type RuntimeSnapshot = { plan?: SessionPlan; node?: NodeProfile; original?: PreparedSession['original']; routingMode?: Workspace['routingMode'] };
export function snapshotWorkspaceSession(workspace: Workspace, port: number, runtime?: RuntimeSnapshot): PreparedSession {
  const nodes = workspace.subscriptions.flatMap(s => s.parsed.nodes);
  const original = runtime?.original ? (() => {
    const saved = workspace.subscriptions.find(s => s.id === runtime.original!.id);
    return { ...runtime.original, parsed: parseSubscription(runtime.original!.content), mihomoSelections: saved?.mihomoSelections ?? {}, mihomoMode: saved?.mihomoMode };
  })() : workspace.subscriptions.find(s => s.id === workspace.mihomoProfile);
  const options = { port, mode: workspace.entryMode, routingMode: workspace.routingMode,
    autoReconnect: workspace.autoReconnect, autoFailover: workspace.selectionStrategy !== 'manual',
    allowLan: workspace.allowLan, bypass: workspace.systemProxyBypass, tunIpv6: workspace.tunIpv6,
    tunStack: workspace.tunStack, tunStrictRoute: workspace.tunStrictRoute };
  if (original?.parsed.mihomo) {
    const rawMode = original.parsed.mihomo.mode;
    const routingMode = runtime?.routingMode ?? original.mihomoMode ?? (rawMode === 'global' || rawMode === 'direct' ? rawMode : 'rule');
    const config = withMihomoCustomRules(applyMihomoOverride(original.parsed.mihomo, workspace.mihomoOverride),
      workspace.rules, new Map(nodes.map(n => [n.id, n.name])));
    return { command: 'start_mihomo', arguments: { ...options, routingMode, autoFailover: workspace.autoFailover, config, selections: original.mihomoSelections },
      original: { id: original.id!, name: original.name!, content: original.content! }, port };
  }
  const node = runtime?.node ?? nodes.find(n => n.id === workspace.selected);
  if (!node) throw Error('方案未选择可用节点或原配置');
  const plan = runtime?.plan ?? buildSessionConfig(node, nodes, port, workspace.rules, workspace.ruleDefaultAction, workspace.ruleSets);
  return { command: 'start_proxy', arguments: { ...options, routingMode: runtime?.routingMode ?? workspace.routingMode, config: plan.config,
    fallbackGroups: fallbackGroups(plan, workspace.subscriptions, new Set(workspace.favorites), workspace.nodeLatencies) },
    plan, node, port };
}
export async function prepareWorkspaceSession(workspace: Workspace, port: number): Promise<PreparedSession> {
  const prepared = snapshotWorkspaceSession(workspace, port);
  if (!await invoke<boolean>('validate_proxy_config', { config: prepared.arguments.config,
    core: prepared.command === 'start_mihomo' ? 'mihomo' : undefined, port })) throw Error('方案未通过内核配置检查');
  return prepared;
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
