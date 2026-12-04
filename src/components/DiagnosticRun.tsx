import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { useConnectionStatus } from '../useConnectionStatus';
import { redactEvidence } from '../redact';
type Report = { taskId: string; sessionId: string; evidence: string; failureStage: string | null;
  layers: { name: string; ok: boolean; milliseconds: number; path: string; detail: string }[] };
const names: Record<string,string> = { listener: '本地监听', dns: 'DNS', proxy_request: '代理请求', target_service: '目标服务', takeover: '系统接管' };
export function DiagnosticRun() {
  const status = useConnectionStatus();
  const [target,setTarget]=useState('https://www.github.com');
  const [report,setReport]=useState<Report>();
  const [error,setError]=useState('');
  const [pending,setPending]=useState(false);
  const task=useRef<string>();
  const sessionId=status?.connection.sessionId;
  const currentSession=useRef(sessionId); currentSession.current=sessionId;
  const mounted=useRef(true);
  useEffect(()=>{ mounted.current=true; return ()=>{mounted.current=false; if(task.current)void invoke('cancel_network_diagnostics',{taskId:task.current});};},[]);
  useEffect(()=>{setReport(undefined);if(task.current)void invoke('cancel_network_diagnostics',{taskId:task.current});},[sessionId]);
  async function start() {
    if(!sessionId || pending)return;
    const taskId=crypto.randomUUID();task.current=taskId;setPending(true);setError('');setReport(undefined);
    try {
      const result=await invoke<Report>('run_network_diagnostics',{taskId,sessionId,target});
      if(mounted.current && currentSession.current===sessionId && task.current===taskId)setReport(result);
    } catch(e){if(mounted.current && currentSession.current===sessionId && task.current===taskId)setError(String(e));}
    finally{if(mounted.current && task.current===taskId)setPending(false);if(task.current===taskId)task.current=undefined;}
  }
  function download() {
    const blob=new Blob([JSON.stringify(redactEvidence(report),null,2)],{type:'application/json'});
    const url=URL.createObjectURL(blob);const anchor=document.createElement('a');anchor.href=url;anchor.download='RelayDesk-diagnostics.json';anchor.click();URL.revokeObjectURL(url);
  }
  return <section className="panel">
    <div className="panel-head"><h2>一键分层诊断</h2><span className="muted">整体连通性检查</span></div>
    <form className="rule-form" onSubmit={e=>{e.preventDefault();void start();}}>
      <input aria-label="诊断目标" type="url" value={target} onChange={e=>setTarget(e.target.value)} disabled={pending}/>
      <button className="mini-btn is-primary" disabled={!isTauri()||!sessionId||pending}>开始诊断</button>
      {pending && <button type="button" className="mini-btn" onClick={()=>void invoke('cancel_network_diagnostics',{taskId:task.current})}>取消诊断</button>}
    </form>
    {error&&<p className="error" role="alert">{error}</p>}
    {report&&<><p role="status">{report.failureStage?`首个失败层级：${names[report.failureStage]}`:'全部层级检查通过'}</p>
      {report.layers.map(layer=><div className="setting-item" key={layer.name}><div className="setting-label"><strong>{names[layer.name]} · {layer.ok?'通过':'失败'} · {layer.milliseconds} ms</strong><small>{layer.path} · {layer.detail}</small></div></div>)}
      <button className="mini-btn" onClick={download}>导出脱敏报告</button></>}
  </section>;
}
