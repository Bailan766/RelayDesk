import { useState } from 'react';
import { createScheme, deleteScheme, renameScheme } from '../schemes';
import type { Workspace } from '../workspace';

export function SchemesPanel({ workspace, disabled, onSave, onSwitch }: {
  workspace: Workspace; disabled: boolean;
  onSave: (edit: (previous: Workspace) => Workspace) => Promise<void>;
  onSwitch: (id: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  async function run(action: () => Promise<void>) {
    setPending(true); setError('');
    try { await action(); setName(''); } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setPending(false); }
  }
  return <section className="panel" aria-label="配置方案">
    <div className="panel-head"><h2>配置方案</h2><span className="muted">连接中切换会验证新连接；失败恢复原方案</span></div>
    <div className="setting-item"><label className="setting-label" htmlFor="active-scheme"><strong>当前方案</strong>
      <small>保存节点、接管、路由、规则、DNS 覆写和选线策略。外观、快捷键和监听端口全局共用。</small></label>
      <select id="active-scheme" value={workspace.activeSchemeId} disabled={disabled || pending}
        onChange={e => void run(() => onSwitch(e.target.value))}>
        {workspace.schemes.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </div>
    <form className="rule-form" onSubmit={e => { e.preventDefault(); void run(() => onSave(s => createScheme(s, name))); }}>
      <input aria-label="方案名称" value={name} maxLength={64} placeholder="输入方案名称" disabled={disabled || pending} onChange={e => setName(e.target.value)} />
      <button className="mini-btn is-primary" disabled={disabled || pending || !name.trim()}>复制当前为新方案</button>
      <button type="button" className="mini-btn" disabled={disabled || pending || !name.trim()}
        onClick={() => void run(() => onSave(s => renameScheme(s, s.activeSchemeId, name)))}>重命名当前方案</button>
    </form>
    {workspace.schemes.filter(s => s.id !== workspace.activeSchemeId).map(s => <div className="setting-item" key={s.id}>
      <span>{s.name}</span><button className="link" disabled={disabled || pending}
        onClick={() => void run(() => onSave(w => deleteScheme(w, s.id)))}>删除此方案</button>
    </div>)}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
