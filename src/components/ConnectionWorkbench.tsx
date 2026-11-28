import { ArrowRight, Clock3 } from 'lucide-react';
import { selectionStrategies, type SelectionStrategy } from '../workbench';
import type { EntryMode, RoutingMode } from '../workspace';
import { entryModes, routingModes } from '../utils/nodes';

export type ConnectionEvent = { id: number; time: number; title: string; detail: string };
export function ConnectionWorkbench({ name, running, recovering, mode, routingMode, strategy, original, busy, selectionMessage, selectionCheckedAt, events, onStrategy, onNodes, onRules }: {
  name?: string; running: boolean; recovering: boolean; mode: EntryMode; routingMode: RoutingMode;
  strategy: SelectionStrategy; original: boolean; busy: boolean; selectionMessage: string; selectionCheckedAt?: number;
  events: ConnectionEvent[]; onStrategy: (value: SelectionStrategy) => void; onNodes: () => void; onRules: () => void;
}) {
  return <section className="panel connection-workbench" aria-labelledby="workbench-title">
    <div className="panel-head"><div><h2 id="workbench-title">连接工作台</h2><p className="muted">线路、接管方式与选择依据，在同一处查看。</p></div><button className="mini-btn" onClick={onRules}>检查分流规则</button></div>
    <div className="connection-path" aria-label="当前连接路径">
      <div><small>应用入口</small><strong>{entryModes.find(item => item.value === mode)?.label}</strong></div><ArrowRight size={18} />
      <div><small>路由策略</small><strong>{routingModes.find(item => item.value === routingMode)?.label}模式</strong></div><ArrowRight size={18} />
      <div className="connection-path-node"><small>{original ? 'Mihomo 原配置' : 'sing-box 节点'}</small><strong title={name}>{name || '尚未选择线路'}</strong></div>
      <button className="mini-btn" onClick={onNodes}>选择线路</button>
    </div>
    <div className="workbench-bottom">
      <div className="selection-control">
        <label htmlFor="selection-strategy">{original ? '原配置选线' : '节点选线策略'}</label>
        {original ? <p>沿用订阅策略组的选择机制，在节点页调整。</p> : <>
          <select id="selection-strategy" value={strategy} onChange={event => onStrategy(event.target.value as SelectionStrategy)} disabled={busy || recovering}>
            {selectionStrategies.map(item => <option value={item.value} key={item.value}>{item.label}</option>)}
          </select>
          <p>{selectionStrategies.find(item => item.value === strategy)?.description}</p>
        </>}
        <small className="selection-evidence" role="status">{recovering ? '内核正在恢复，自动择优暂停。' : selectionMessage || (running ? '当前线路由你选择。' : '连接后开始观测。')}
          {selectionCheckedAt ? ` · ${new Date(selectionCheckedAt).toLocaleTimeString()} 检查` : ''}</small>
      </div>
      <div className="connection-event-list"><h3><Clock3 size={15} /> 本次操作记录</h3>
        {events.length ? <ol>{events.slice(0, 3).map(event => <li key={event.id}><time>{new Date(event.time).toLocaleTimeString()}</time><div><strong>{event.title}</strong><span>{event.detail}</span></div></li>)}</ol>
          : <p className="muted">连接、切换线路和应用规则后，记录将显示在这里。</p>}
      </div>
    </div>
  </section>;
}
