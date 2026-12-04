import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
type Observation = { name: string; kind: string; lastSuccess: string | null; state: 'loaded' | 'unknown'; error: string | null };
export function ProviderStatus({ running }: { running: boolean }) {
  const [rows,setRows]=useState<Observation[]>([]);
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!running||!isTauri()){setRows([]);return;}
    let alive=true; let timer:number;
    async function poll(){
      try{if(!document.hidden){const next=await invoke<Observation[]>('provider_observations');if(alive){setRows(next);setError('');}}}
      catch(e){if(alive)setError(String(e));}
      finally{if(alive)timer=window.setTimeout(poll,10000);}
    }
    void poll();return()=>{alive=false;window.clearTimeout(timer);};
  },[running]);
  return <section className="panel"><div className="panel-head"><h2>远程规则集与提供者</h2><span className="muted">实际内核观测</span></div>
    {error&&<p className="error">{error}</p>}
    {rows.map((row,index)=><div className="setting-item" key={`${row.kind}:${row.name}:${index}`}><div className="setting-label">
      <strong>{row.kind==='rules'?'规则集':'代理提供者'} · {row.name} · {row.state==='loaded'?'已加载':'未知'}</strong>
      <small>最近成功：{row.lastSuccess||'未知'} · 失败原因：{row.error||'内核未提供'}</small></div></div>)}
    {!rows.length&&<p className="empty">{running?'内核未报告远程提供者；加载结果以实际内核连接和日志为准。':'连接后读取内核加载状态。'}</p>}
  </section>;
}
