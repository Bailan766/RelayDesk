import React from 'react';
import { createRoot } from 'react-dom/client';
import { ConnectionMonitor } from '../src/telemetry';
import '../src/style.css';
import '../src/dashboard.css';

// Deliberately synthetic. This route is not a production Vite entry point.
const connections = Array.from({length:1000},(_,i)=>({id:`fixture-${i}`,metadata:{host:`fixture-${i}.example.test`,sourceIP:'127.0.0.1',sourcePort:String(20000+i),destinationIP:'192.0.2.1',destinationPort:'443',process:`fixture-${i%100}.exe`,processPath:null,network:'tcp',type:'HTTP'},upload:i,download:1000-i,chains:['direct'],rule:'fixture-direct'}));
createRoot(document.getElementById('root')!).render(<React.StrictMode><main style={{padding:24}}>
  <h1>1,000 条连接数据集</h1><p>界面性能合成数据，不代表真实网络连接验证。</p>
  <ConnectionMonitor telemetry={{snapshot:{sessionId:'synthetic-benchmark',uploadTotal:0,downloadTotal:0,memory:null,connections},history:[],message:''}} running={false}/>
</main></React.StrictMode>);
