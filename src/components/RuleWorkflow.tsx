import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Check, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { previewRuleTarget, readRoutingSnapshot, summarizeRoutingChanges, type RoutingSnapshot } from '../workbench';

export function RuleWorkflow({ appliedKey, next, running, busy, isMihomo, observedTargets, observations = [], targets, onApply, onConnections }: {
  appliedKey: string; next: RoutingSnapshot; running: boolean; busy: boolean; isMihomo: boolean;
  observedTargets: string[]; targets: { id: string; label: string }[];
  observations?: { id: string; target: string; process: string; ip: string; rule: string; chain: string }[];
  onApply: () => Promise<number>; onConnections: () => void;
}) {
  const [input, setInput] = useState('');
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<{ key: string; ok: boolean; message: string }>();
  const [capturedTargets, setCapturedTargets] = useState<string[]>([]);
  const liveTargets = useMemo(
    () => [...new Set(observedTargets.map(item => item.trim()).filter(Boolean))].slice(0, 8),
    [observedTargets],
  );
  useEffect(() => {
    if (!running) {
      setCapturedTargets([]);
      return;
    }
    if (capturedTargets.length === 0 && liveTargets.length > 0) {
      setCapturedTargets(liveTargets);
    }
  }, [capturedTargets.length, liveTargets, running]);
  const baseline = useMemo(() => readRoutingSnapshot(appliedKey), [appliedKey]);
  const key = JSON.stringify(next);
  const dirty = running && appliedKey !== '' && key !== appliedKey;
  const changes = summarizeRoutingChanges(baseline, next);
  const label = (route: string) => route === 'direct' ? '直连' : route === 'reject' ? '拦截'
    : route === 'proxy' ? '当前代理' : targets.find(target => target.id === route)?.label ?? '指定节点不可用';
  const samples = [...new Set([...input.split(/[\n,，]/).map(item => item.trim()).filter(Boolean), ...capturedTargets])].slice(0, 8);
  const preview = samples.map(target => {
    try {
      const after = previewRuleTarget(target, next);
      const before = baseline ? previewRuleTarget(target, baseline) : undefined;
      return { target, before, after, error: '' };
    } catch (error) { return { target, error: error instanceof Error ? error.message : '目标格式无效' }; }
  });

  async function apply() {
    setApplying(true);
    setResult(undefined);
    try {
      const ms = await onApply();
      setResult({ key, ok: true, message: `配置已应用，当前代理连通性验证成功 · ${ms} ms` });
    } catch (error) {
      setResult({ key, ok: false, message: typeof error === 'string' ? error : error instanceof Error ? error.message : '应用或验证失败' });
    } finally { setApplying(false); }
  }

  return <section className="panel rule-workflow" aria-labelledby="routing-workflow-title">
    <div className="panel-head">
      <div><h2 id="routing-workflow-title">规则变更工作台</h2><p className="muted">先比较目标去向，再应用配置并检查连接。</p></div>
      <span className={`tag ${dirty ? 'is-warn' : ''}`}>{dirty ? '有待应用的更改' : running ? '运行配置已同步' : '下次连接时生效'}</span>
    </div>
    <div className="workflow-steps" aria-label="规则应用流程">
      <span><Check size={15} /> 编辑并保存</span><ArrowRight size={14} /><span>预览目标去向</span><ArrowRight size={14} /><span>应用与验证</span>
    </div>
    <div className="change-summary">
      <span>新增 <strong>{changes.added}</strong></span><span>移除 <strong>{changes.removed}</strong></span>
      {changes.reordered && <span>匹配顺序已调整</span>}{changes.defaultChanged && <span>默认动作已调整</span>}
      {changes.setsChanged && <span>远程规则集已调整</span>}{changes.overrideChanged && <span>Mihomo 覆写已调整</span>}
      {!baseline && <span className="muted">尚无可比较的运行配置</span>}
    </div>
    <div className="workflow-targets">
      <div className="workflow-targets-head">
        <label htmlFor="workflow-targets-input">测试目标</label>
        {running && liveTargets.length > 0 && (
          <button
            type="button"
            className="link"
            onClick={() => setCapturedTargets(liveTargets)}
          >
            <RefreshCw size={13} /> 刷新当前连接目标
          </button>
        )}
      </div>
      <textarea id="workflow-targets-input" rows={2} value={input} onChange={event => setInput(event.target.value)} placeholder="输入域名、IP 或进程名，每行一个；连接时会自动抓取一组活跃目标快照，避免实时刷新跳动" />
    </div>
    {!!preview.length && <div className="route-preview-table" role="table" aria-label="自定义规则去向对比">
      <div className="route-preview-row is-heading" role="row"><span role="columnheader">目标</span><span role="columnheader">运行中的规则</span><span role="columnheader">保存后的规则</span></div>
      {preview.map(row => <div className="route-preview-row" role="row" key={row.target}>
        <strong role="cell">{row.target}</strong><span role="cell">{row.before ? label(row.before.route) : '—'}</span>
        <span role="cell" className={row.after && row.before && row.after.route !== row.before.route ? 'route-changed' : ''}>{row.error || (row.after && label(row.after.route))}</span>
      </div>)}
    </div>}
    <p className="rule-hint">预览仅计算本地自定义规则。远程规则集、订阅规则、DNS、路由模式及内核匹配以实际连接为准；已建立的连接可能继续使用原路径。</p>
    <details><summary>保存配置与运行配置</summary><p>保存配置 {next.rules.length} 条自定义规则 · 运行配置 {baseline ? `${baseline.rules.length} 条自定义规则` : '未知'}</p>
      <pre style={{ maxHeight: 240, overflow: 'auto' }}>{JSON.stringify({ saved: next.rules, runtime: baseline?.rules ?? null }, null, 2)}</pre>
    </details>
    <details><summary>实际连接观测 · {observations.length} 条</summary>
      {observations.length ? observations.slice(0,32).map(row => <div className="setting-item" key={row.id}><div className="setting-label">
        <strong>{row.target} · {row.process}</strong><small>IP {row.ip} · 命中规则 {row.rule} · 策略组 / 实际出站 {row.chain}</small></div></div>) : <p className="empty">暂无实际连接证据；请新建目标连接后查看。</p>}
      <p className="rule-hint">仅展示内核上报信息；已有连接不代表新规则的逐目标验证。</p>
    </details>
    <div className="workflow-footer">
      <span className="muted">{isMihomo ? 'Mihomo 热重载配置。' : '节点模式重新连接应用配置，现有连接会中断。'}</span>
      <button type="button" className="mini-btn is-primary" disabled={!running || busy || applying || !dirty} onClick={() => void apply()}>
        {applying ? <Loader2 size={15} className="spin" /> : <ShieldCheck size={15} />}{applying ? '正在应用并验证…' : '应用并验证连接'}
      </button>
      <button type="button" className="mini-btn" onClick={onConnections} disabled={!running}>查看实际连接</button>
    </div>
    {result && result.key === key && <p role={result.ok ? 'status' : 'alert'} className={result.ok ? 'workflow-success' : 'error'}>{result.message}{result.ok && '。此检查验证整体连通性，不代表每条规则均已验证。'}</p>}
  </section>;
}
