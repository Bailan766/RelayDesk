import type { Workspace } from './workspace';
import { nodeRevision } from './subscription';

export const schemeFields = ['selected', 'mihomoProfile', 'rules', 'ruleSets', 'mihomoOverride', 'entryMode',
  'routingMode', 'autoReconnect', 'autoFailover', 'selectionStrategy', 'tunIpv6', 'tunStack',
  'tunStrictRoute', 'ruleDefaultAction'] as const;
export type SchemeConfiguration = Pick<Workspace, typeof schemeFields[number]> & {
  subscriptionSelections?: Record<string, { selections: Record<string,string>; mode?: Workspace['routingMode'] }>;
};
export type ConfigurationScheme = { id: string; name: string; configuration: SchemeConfiguration };
export function captureScheme(workspace: Workspace): SchemeConfiguration {
  return structuredClone({ ...Object.fromEntries(schemeFields.map(key => [key, workspace[key]])),
    subscriptionSelections: Object.fromEntries(workspace.subscriptions.map(s => [s.id, { selections: s.mihomoSelections, mode: s.mihomoMode }])) }) as SchemeConfiguration;
}
export function syncSchemes(workspace: Workspace): Workspace {
  const activeSchemeId = workspace.activeSchemeId || 'default';
  const schemes = workspace.schemes?.length ? workspace.schemes : [{ id: activeSchemeId, name: '默认方案', configuration: captureScheme(workspace) }];
  return { ...workspace, activeSchemeId, schemes: schemes.map(s => s.id === activeSchemeId ? { ...s, configuration: captureScheme(workspace) } : s) };
}
function validName(name: string) {
  const value = name.trim();
  if (!value || value.length > 64) throw Error('方案名称需要 1 至 64 个字符');
  return value;
}
export function createScheme(workspace: Workspace, name: string, id: string = crypto.randomUUID()): Workspace {
  const next = syncSchemes(workspace);
  if (!id || next.schemes.some(s => s.id === id) || next.schemes.length >= 64) throw Error('方案标识重复或数量已达上限');
  return { ...next, schemes: [...next.schemes, { id, name: validName(name), configuration: captureScheme(next) }] };
}
export function renameScheme(workspace: Workspace, id: string, name: string): Workspace {
  if (!workspace.schemes.some(s => s.id === id)) throw Error('方案不存在');
  return { ...workspace, schemes: workspace.schemes.map(s => s.id === id ? { ...s, name: validName(name) } : s) };
}
export function deleteScheme(workspace: Workspace, id: string): Workspace {
  if (id === workspace.activeSchemeId) throw Error('请先切换到其他方案');
  return { ...workspace, schemes: workspace.schemes.filter(s => s.id !== id) };
}
export function switchScheme(workspace: Workspace, id: string): Workspace {
  const next = syncSchemes(workspace);
  const scheme = next.schemes.find(s => s.id === id);
  if (!scheme) throw Error('方案不存在');
  const config = structuredClone(scheme.configuration);
  if (config.selected && !workspace.subscriptions.some(p => p.parsed.nodes.some(n => n.id === config.selected))) throw Error('方案选择的节点已删除，请先更新方案');
  if (config.mihomoProfile && !workspace.subscriptions.some(p => p.id === config.mihomoProfile && p.parsed.mihomo)) throw Error('方案选择的原配置已删除');
  const { subscriptionSelections, ...fields } = config;
  const subscriptions = next.subscriptions.map(s => subscriptionSelections?.[s.id]
    ? { ...s, mihomoSelections: subscriptionSelections[s.id].selections, mihomoMode: subscriptionSelections[s.id].mode } : s);
  return { ...next, ...fields, subscriptions, activeSchemeId: id };
}

/** Preserve unrelated saves completed while core validation or connection checks were pending. */
export function commitWorkspaceTransition(current: Workspace, baseline: Workspace, target: Workspace): Workspace {
  if (current.activeSchemeId !== baseline.activeSchemeId || schemeFields.some(key => JSON.stringify(current[key]) !== JSON.stringify(baseline[key]))) {
    throw Error('配置在切换期间已变化，请重试；本次连接将恢复');
  }
  const selectedNode = target.subscriptions.flatMap(s => s.parsed.nodes).find(n => n.id === target.selected);
  if (selectedNode) {
    const refreshed = current.subscriptions.flatMap(s => s.parsed.nodes).find(n => n.id === selectedNode.id);
    if (!refreshed || nodeRevision(refreshed) !== nodeRevision(selectedNode)) throw Error('节点在切换期间已刷新，请重试');
  }
  const original = target.subscriptions.find(s => s.id === target.mihomoProfile);
  if (original && current.subscriptions.find(s => s.id === original.id)?.content !== original.content) throw Error('原配置在切换期间已刷新，请重试');
  const base = current.activeSchemeId === target.activeSchemeId ? current : switchScheme(current, target.activeSchemeId);
  const fields = captureScheme(target);
  const { subscriptionSelections: _choices, ...configuration } = fields;
  return { ...base, ...configuration };
}
