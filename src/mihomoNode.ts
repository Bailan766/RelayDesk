import type { Fields, NodeProfile } from "./subscription";

/**
 * Single-node Mihomo fallback for protocols the bundled sing-box cannot run.
 *
 * The bundled sing-box has no VLESS `encryption` layer
 * (mlkem768x25519plus post-quantum handshake) and no XHTTP transport, so
 * src/outbound.ts rejects those nodes in sing-box node mode. The bundled
 * Mihomo core supports both. This module converts such a node into a
 * minimal Mihomo profile (one proxy + one select group + MATCH rule) that
 * the existing start_mihomo session/TUN machinery can run unchanged.
 *
 * Scope: VLESS nodes from share-link URIs, Clash YAML/JSON definitions and
 * sing-box JSON definitions. Anything this module cannot convert faithfully
 * returns null and the node stays "unsupported" with its original reason.
 */

export const MIHOMO_NODE_GROUP = "PROXY";

const reservedNames = new Set(["DIRECT", "REJECT", "GLOBAL", MIHOMO_NODE_GROUP]);

function cleanName(name: string): string {
  const trimmed = name.trim().slice(0, 80);
  return trimmed && !reservedNames.has(trimmed.toUpperCase()) ? trimmed : "RelayDesk 节点";
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function truthy(value: string | null): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

/**
 * Mihomo implements the Xray VLESS encryption grammar
 * `mlkem768x25519plus.<native|xorpub|random>.<0rtt|1rtt>[.padding].<key>...`.
 * Anything else is not a real encryption value; refusing it here keeps a
 * malformed subscription field from being handed to the core.
 */
export function isSupportedEncryption(value: string | undefined): boolean {
  return !!value && /^mlkem768x25519plus\.(native|xorpub|random)\.(0rtt|1rtt)(\.|$)/.test(value)
    && value.split(".").length >= 4;
}

function encryptionOf(node: NodeProfile): string | undefined {
  if (node.uri) {
    try {
      return new URL(node.uri).searchParams.get("encryption") ?? undefined;
    } catch {
      return undefined;
    }
  }
  const fields = node.definition?.fields;
  return str(fields?.encryption);
}

function transportOf(node: NodeProfile): string {
  if (node.uri) {
    try {
      const params = new URL(node.uri).searchParams;
      return (params.get("type") || params.get("network") || node.transport || "tcp").toLowerCase();
    } catch {
      return node.transport.toLowerCase();
    }
  }
  return node.transport.toLowerCase();
}

/** True when sing-box node mode cannot run this node but Mihomo can. */
export function needsMihomoCore(node: NodeProfile): boolean {
  if (node.protocol !== "vless") return false;
  const encryption = encryptionOf(node);
  if (encryption && encryption !== "none") return true;
  return transportOf(node) === "xhttp";
}

function uriProxy(node: NodeProfile): Fields | null {
  if (!node.uri) return null;
  let url: URL;
  try {
    url = new URL(node.uri);
  } catch {
    return null;
  }
  const q = url.searchParams;
  const uuid = decodeURIComponent(url.username);
  if (!uuid) return null;
  const security = (q.get("security") ?? "none").toLowerCase();
  if (!["none", "tls", "reality"].includes(security)) return null;
  const transport = transportOf(node);
  if (!["tcp", "raw", "ws", "grpc", "xhttp", "httpupgrade", "h2"].includes(transport)) return null;

  const proxy: Fields = {
    name: cleanName(node.name),
    type: "vless",
    server: node.server,
    port: node.port,
    uuid,
    udp: true,
  };
  const flow = q.get("flow");
  if (flow) proxy.flow = flow;
  const encryption = q.get("encryption");
  if (encryption && encryption !== "none") {
    if (!isSupportedEncryption(encryption)) return null;
    proxy.encryption = encryption;
  }
  const packetEncoding = q.get("packetEncoding") ?? q.get("packet-encoding");
  if (packetEncoding) proxy["packet-encoding"] = packetEncoding;

  if (security !== "none") {
    proxy.tls = true;
    const sni = q.get("sni") || q.get("servername") || q.get("peer");
    if (sni) proxy.servername = sni;
    if (truthy(q.get("insecure")) || truthy(q.get("allowInsecure"))) proxy["skip-cert-verify"] = true;
    const fingerprint = q.get("fp");
    if (fingerprint) proxy["client-fingerprint"] = fingerprint;
    const alpn = q.get("alpn");
    if (alpn) proxy.alpn = alpn.split(",").map(item => item.trim()).filter(Boolean);
    if (security === "reality") {
      const publicKey = q.get("pbk");
      if (!publicKey) return null;
      proxy["reality-opts"] = { "public-key": publicKey, "short-id": q.get("sid") ?? "" };
    }
  }

  if (transport !== "tcp" && transport !== "raw") {
    proxy.network = transport;
    const path = q.get("path") || "/";
    const host = q.get("host") || undefined;
    if (transport === "ws") {
      proxy["ws-opts"] = { path, ...(host ? { headers: { Host: host } } : {}) };
    } else if (transport === "grpc") {
      proxy["grpc-opts"] = { "grpc-service-name": q.get("serviceName") ?? "" };
    } else if (transport === "xhttp") {
      const mode = q.get("mode") || undefined;
      if (mode && !["auto", "stream-one", "stream-up", "packet-up"].includes(mode)) return null;
      proxy["xhttp-opts"] = { path, ...(host ? { host } : {}), ...(mode ? { mode } : {}) };
    } else if (transport === "httpupgrade") {
      proxy["http-upgrade-opts"] = { path, ...(host ? { host } : {}) };
    } else if (transport === "h2") {
      proxy["h2-opts"] = { path, ...(host ? { host: [host] } : {}) };
    }
  }
  return proxy;
}

/** Clash definitions already use Mihomo field names; pass through a whitelist. */
function clashProxy(node: NodeProfile): Fields | null {
  const fields = node.definition?.fields;
  if (!fields || !str(fields.uuid)) return null;
  const allowed = [
    "uuid", "flow", "encryption", "packet-encoding", "network", "tls", "servername",
    "skip-cert-verify", "client-fingerprint", "alpn", "reality-opts",
    "ws-opts", "grpc-opts", "xhttp-opts", "http-upgrade-opts", "h2-opts", "udp",
  ];
  const proxy: Fields = { name: cleanName(node.name), type: "vless", server: node.server, port: node.port, udp: true };
  for (const key of allowed) {
    if (fields[key] !== undefined) proxy[key] = fields[key];
  }
  if (proxy.network === "tcp" || proxy.network === "raw") delete proxy.network;
  if (proxy.encryption !== undefined && proxy.encryption !== "none"
    && !isSupportedEncryption(str(proxy.encryption))) return null;
  if (proxy.encryption === "none") delete proxy.encryption;
  return proxy;
}

/** sing-box definitions carry flat encryption + a transport object. */
function singBoxProxy(node: NodeProfile): Fields | null {
  const fields = node.definition?.fields;
  if (!fields || !str(fields.uuid)) return null;
  const proxy: Fields = {
    name: cleanName(node.name), type: "vless", server: node.server, port: node.port,
    uuid: fields.uuid, udp: true,
  };
  if (str(fields.flow)) proxy.flow = fields.flow;
  if (str(fields.encryption) && fields.encryption !== "none") {
    if (!isSupportedEncryption(str(fields.encryption))) return null;
    proxy.encryption = fields.encryption;
  }
  if (str(fields.packet_encoding)) proxy["packet-encoding"] = fields.packet_encoding;

  const tls = fields.tls && typeof fields.tls === "object" ? (fields.tls as Fields) : undefined;
  if (tls?.enabled) {
    proxy.tls = true;
    if (str(tls.server_name)) proxy.servername = tls.server_name;
    if (tls.insecure === true) proxy["skip-cert-verify"] = true;
    if (Array.isArray(tls.alpn)) proxy.alpn = tls.alpn;
    const utls = tls.utls && typeof tls.utls === "object" ? (tls.utls as Fields) : undefined;
    const fingerprint = str(utls?.fingerprint);
    if (fingerprint) proxy["client-fingerprint"] = fingerprint;
    const reality = tls.reality && typeof tls.reality === "object" ? (tls.reality as Fields) : undefined;
    if (reality?.enabled) {
      if (!str(reality.public_key)) return null;
      proxy["reality-opts"] = { "public-key": reality.public_key, "short-id": str(reality.short_id) ?? "" };
    }
  }

  const transport = fields.transport && typeof fields.transport === "object" ? (fields.transport as Fields) : undefined;
  const kind = str(transport?.type)?.toLowerCase();
  if (kind && kind !== "tcp" && kind !== "raw") {
    if (!["ws", "grpc", "xhttp", "httpupgrade", "h2"].includes(kind)) return null;
    proxy.network = kind;
    const path = str(transport?.path) ?? "/";
    const host = str(transport?.host);
    if (kind === "ws") {
      const headers = transport?.headers && typeof transport.headers === "object" ? (transport.headers as Fields) : undefined;
      const wsHost = host ?? str(headers?.Host) ?? str(headers?.host);
      proxy["ws-opts"] = { path, ...(wsHost ? { headers: { Host: wsHost } } : {}) };
    } else if (kind === "grpc") {
      proxy["grpc-opts"] = { "grpc-service-name": str(transport?.service_name) ?? "" };
    } else if (kind === "xhttp") {
      const mode = str(transport?.mode);
      proxy["xhttp-opts"] = { path, ...(host ? { host } : {}), ...(mode ? { mode } : {}) };
    } else if (kind === "httpupgrade") {
      proxy["http-upgrade-opts"] = { path, ...(host ? { host } : {}) };
    } else if (kind === "h2") {
      proxy["h2-opts"] = { path, ...(host ? { host: [host] } : {}) };
    }
  }
  return proxy;
}

export function mihomoProxyFromNode(node: NodeProfile): Fields | null {
  if (node.protocol !== "vless") return null;
  if (node.definition?.format === "clash") return clashProxy(node);
  if (node.definition?.format === "sing-box") return singBoxProxy(node);
  return uriProxy(node);
}

/**
 * Minimal Mihomo profile running exactly this node. Custom split rules are
 * layered on by the caller via withMihomoCustomRules (config.ts), which
 * targets the PROXY group created here.
 */
export function buildSingleNodeMihomoConfig(node: NodeProfile): Fields | null {
  const proxy = mihomoProxyFromNode(node);
  if (!proxy) return null;
  return {
    proxies: [proxy],
    "proxy-groups": [{ name: MIHOMO_NODE_GROUP, type: "select", proxies: [proxy.name] }],
    rules: [`MATCH,${MIHOMO_NODE_GROUP}`],
  };
}

/** Why a node is unavailable, or null when some core can run it. */
export function mihomoNodeSupport(node: NodeProfile): string | null {
  if (!needsMihomoCore(node)) return null;
  return buildSingleNodeMihomoConfig(node)
    ? null
    : "此节点的 encryption/XHTTP 参数无法转换为 Mihomo 配置";
}
