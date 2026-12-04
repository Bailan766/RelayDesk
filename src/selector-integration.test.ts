import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, createServer, type Server, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { basename } from 'node:path';
import { buildSessionConfig } from "./config";
import { parseSubscription } from "./subscription";

const core = process.env.SING_BOX;
async function open(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

async function availablePorts(count: number): Promise<number[]> {
  const listeners = Array.from({ length: count }, () => createServer());
  try { return await Promise.all(listeners.map(open)); }
  finally { listeners.forEach(listener => listener.close()); }
}

async function waitForListener(port: number) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const socket = connect(port, "127.0.0.1");
    try {
      await once(socket, "connect");
      return;
    } catch {
      await delay(100);
    } finally {
      socket.destroy();
    }
  }
  throw new Error(`Fixture listener did not start on port ${port}`);
}

function read(socket: Socket, expected: (value: string) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = "";
    const timeout = setTimeout(() => finish(new Error("TCP read timed out")), 2500);
    const onClose = () => finish(new Error("TCP connection closed"));
    const onError = (error: Error) => finish(error);
    const onData = (chunk: Buffer) => {
      value += chunk.toString();
      if (expected(value)) finish();
    };
    function finish(error?: Error) {
      clearTimeout(timeout);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
      if (error) reject(error); else resolve(value);
    }
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.once("error", onError);
  });
}

it.skipIf(!core)("switches loaded nodes and routing modes on live traffic", async () => {
  let closing = false;
  const peerFailures: Error[] = [];
  const peers = new Set<Socket>();
  const server = createServer(socket => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    socket.on("error", error => { if (!closing) peerFailures.push(error); });
    socket.pipe(socket);
  });
  const processServer = createServer(socket => {
    peers.add(socket); socket.once('close', () => peers.delete(socket));
    socket.on('error', () => {}); socket.pipe(socket);
  });
  const sockets: Socket[] = [];
  const children: ChildProcess[] = [];
  const coreErrors: string[] = [];
  const secret = "selector-fixture";
  const user = "00000000-0000-4000-8000-000000000000";
  function start(config: object) {
    const process = spawn(core!, ["run", "-c", "stdin"], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    children.push(process);
    process.stdin.on("error", () => {});
    process.stderr.on("data", output => coreErrors.push(String(output)));
    process.stdin.end(JSON.stringify(config));
  }

  try {
    const target = await open(server);
    const processTarget = await open(processServer);
    const [firstNode, secondNode, vmessPort, trojanPort, shadowsocksPort, mixed, api] = await availablePorts(7);
    start({
      inbounds: [...[firstNode, secondNode].map((port, index) => ({
        type: "vless", tag: `server-${index}`, listen: "127.0.0.1", listen_port: port,
        users: [{ uuid: user }],
      })),
      { type: "vmess", listen: "127.0.0.1", listen_port: vmessPort, users: [{ uuid: user }] },
      { type: "trojan", listen: "127.0.0.1", listen_port: trojanPort, users: [{ password: "fixture-proxy" }] },
      { type: "shadowsocks", listen: "127.0.0.1", listen_port: shadowsocksPort, method: "aes-128-gcm", password: "fixture-proxy" }],
      outbounds: [{ type: "direct", tag: "direct" }],
    });
    await Promise.all([firstNode, secondNode, vmessPort, trojanPort, shadowsocksPort].map(waitForListener));
    const yaml = `proxies:\n- {name: first, type: vless, server: 127.0.0.1, port: ${firstNode}, uuid: ${user}}`;
    const json = JSON.stringify({ outbounds: [{ type: "vless", tag: "second", server: "127.0.0.1", server_port: secondNode, uuid: user }] });
    const vmess = btoa(JSON.stringify({ v: '2', ps: 'vmess', add: '127.0.0.1', port: vmessPort, id: user, aid: 0, net: 'tcp', type: 'none' }));
    const uri = [`vmess://${vmess}`, `trojan://fixture-proxy@127.0.0.1:${trojanPort}?security=none#trojan`,
      `ss://${btoa('aes-128-gcm:fixture-proxy')}@127.0.0.1:${shadowsocksPort}#ss`].join('\n');
    const nodes = [yaml, json, uri].flatMap(source => parseSubscription(source).nodes);
    const { config } = buildSessionConfig(nodes[0], nodes, mixed, [
      { type: "domain", value: "blocked.test", action: "reject" },
      { type: "ip_cidr", value: "127.0.0.1", action: "proxy", target: nodes[1].id },
    ]);
    start({ ...config, route: { ...config.route, rules: [
      { clash_mode: "direct", outbound: "direct" },
      { clash_mode: "global", outbound: "proxy" },
      { process_name: [basename(process.execPath)], port: [processTarget], outbound: 'direct' },
      ...config.route.rules,
      { clash_mode: "rule", outbound: "proxy" },
    ] }, experimental: { clash_api: {
      external_controller: `127.0.0.1:${api}`, secret, default_mode: "global",
    } } });

    const controller = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${api}${path}`, {
      ...init, headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(1500),
    });
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      ready = await controller("/proxies/proxy").then(response => response.ok).catch(() => false);
      if (ready) break;
      await delay(75);
    }
    expect(ready).toBe(true);
    await waitForListener(mixed);

    async function tunnel(host = "127.0.0.1", destinationPort = target): Promise<Socket> {
      const socket = connect(mixed, "127.0.0.1");
      sockets.push(socket);
      await once(socket, "connect");
      socket.on("error", () => {});
      const headers = read(socket, value => value.includes("\r\n\r\n"));
      socket.write(`CONNECT ${host}:${destinationPort} HTTP/1.1\r\nHost: ${host}:${destinationPort}\r\n\r\n`);
      expect(await headers).toMatch(/^HTTP\/1\.1 200/);
      return socket;
    }
    async function echo(socket: Socket, message: string) {
      const response = read(socket, value => value.length >= message.length);
      socket.write(message);
      const received = await response.catch(error => {
        throw new Error(`TCP echo failed during ${message}`, { cause: error });
      });
      expect(received).toBe(message);
    }
    const first = await tunnel();
    await echo(first, "before");
    expect((await controller("/proxies/proxy", { method: "PUT", body: '{"name":"node-1"}' })).status).toBe(204);
    const second = await tunnel();
    await Promise.all([echo(first, "existing"), echo(second, "new")]);
    const response = await controller("/connections");
    const body = await response.json() as { connections: { chains: string[] }[] };
    expect(body.connections.some(connection => connection.chains.includes("node-0"))).toBe(true);
    expect(body.connections.some(connection => connection.chains.includes("node-1"))).toBe(true);
    for (const index of [2, 3, 4]) {
      expect((await controller("/proxies/proxy", { method: "PUT", body: JSON.stringify({ name: `node-${index}` }) })).status).toBe(204);
      await echo(await tunnel(), `protocol-${index}`);
    }

    const setMode = async (mode: string) => {
      expect((await controller("/configs", { method: "PATCH", body: JSON.stringify({ mode }) })).status).toBe(204);
      const payload = await (await controller("/configs")).json() as { mode: string };
      expect(payload.mode).toBe(mode);
    };
    await setMode("direct");
    await echo(await tunnel(), "direct");
    const snapshot = await (await controller("/connections")).json() as { connections: { chains: string[] }[] };
    expect(snapshot.connections.some(connection => connection.chains.includes("direct"))).toBe(true);
    await setMode("rule");
    const pinned = await tunnel();
    await echo(pinned, "pinned");
    const after = await (await controller("/connections")).json() as { connections: {
      metadata: { sourcePort: string }; chains: string[]; rule: string;
    }[] };
    const matching = after.connections.find(connection => connection.metadata.sourcePort === String(pinned.localPort));
    expect(matching).toMatchObject({ chains: ["node-1"], rule: expect.stringContaining("ip_cidr") });
    const processConnection = await tunnel('127.0.0.1', processTarget);
    await echo(processConnection, 'process-rule');
    const processSnapshot = await (await controller('/connections')).json() as { connections: {
      metadata: { sourcePort: string }; chains: string[]; rule: string;
    }[] };
    const processMatch = processSnapshot.connections.find(c => c.metadata.sourcePort === String(processConnection.localPort));
    expect(processMatch).toMatchObject({ chains: ['direct'], rule: expect.stringContaining('process_name') });
    await expect(tunnel("blocked.test").then(socket => echo(socket, "blocked"))).rejects.toThrow();
    expect(peerFailures).toEqual([]);
  } catch (error) {
    throw new Error(coreErrors.join("").slice(-2400), { cause: error });
  } finally {
    closing = true;
    sockets.forEach(socket => socket.destroy());
    peers.forEach(socket => socket.destroy());
    server.close();
    processServer.close();
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
    }
  }
}, 45_000);
