import { decodeSubscriptionText, parseSubscription } from "./subscription";

export type MigrationSource =
  | "clash-family"
  | "v2rayn-links"
  | "v2rayn-subscription"
  | "sing-box"
  | "subscription-url"
  | "unknown";

export type MigrationPreview = {
  source: MigrationSource;
  /** Human label of the detected origin, e.g. Clash Verge Rev / Mihomo Party. */
  sourceLabel: string;
  format: string;
  nodeCount: number;
  /** protocol -> count, sorted by count desc. */
  protocols: [string, number][];
  warnings: string[];
  /** Config sections that only apply in Mihomo original-profile mode. */
  policySections: string[];
  hasMihomoProfile: boolean;
  /** Set when the content cannot be imported at all. */
  error?: string;
};

const shareLinkPattern = /^(vless|vmess|trojan|ss|shadowsocks|hysteria2|hy2|tuic|wireguard|socks|socks5|http|https):\/\//im;
const clashMarkers = /^[ \t]*(proxies|proxy-groups|proxy-providers|rule-providers|mixed-port|external-controller|tun)[ \t]*:/m;

function protocolCounts(nodes: { protocol: string }[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const node of nodes) counts.set(node.protocol, (counts.get(node.protocol) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Inspect pasted/file content before importing so the user sees where it came
 * from, how many nodes it carries, and what will not carry over. Pure and
 * side-effect free; the actual import still goes through parseSubscription.
 */
export function analyzeMigration(raw: string): MigrationPreview {
  const text = raw.trim();
  const base: MigrationPreview = {
    source: "unknown",
    sourceLabel: "未识别来源",
    format: "",
    nodeCount: 0,
    protocols: [],
    warnings: [],
    policySections: [],
    hasMihomoProfile: false,
  };
  if (!text) return { ...base, error: "内容为空" };
  if (/^https?:\/\/\S+$/i.test(text)) {
    return {
      ...base,
      source: "subscription-url",
      sourceLabel: "订阅链接",
      format: "URL",
      warnings: ["导入时会先下载订阅内容再解析节点"],
    };
  }

  let source: MigrationSource = "unknown";
  let sourceLabel = "未识别来源";
  if (clashMarkers.test(text) || /"proxies"\s*:/.test(text)) {
    // Clash Verge Rev and Mihomo Party both export standard Mihomo YAML;
    // the files are indistinguishable, and both import the same way.
    source = "clash-family";
    sourceLabel = "Clash Verge Rev / Mihomo Party 配置";
  } else if (shareLinkPattern.test(text)) {
    source = "v2rayn-links";
    sourceLabel = "v2rayN 分享链接";
  } else if (/"outbounds"\s*:|"endpoints"\s*:/.test(text)) {
    source = "sing-box";
    sourceLabel = "sing-box 配置";
  } else {
    try {
      const decoded = decodeSubscriptionText(text);
      if (shareLinkPattern.test(decoded)) {
        source = "v2rayn-subscription";
        sourceLabel = "v2rayN Base64 订阅";
      }
    } catch { /* not base64; parseSubscription below reports the error */ }
  }

  try {
    const parsed = parseSubscription(text);
    return {
      source,
      sourceLabel,
      format: parsed.format,
      nodeCount: parsed.nodes.length,
      protocols: protocolCounts(parsed.nodes),
      warnings: parsed.warnings,
      policySections: parsed.policySections ?? [],
      hasMihomoProfile: Boolean(parsed.mihomo),
    };
  } catch (failure) {
    return {
      ...base,
      source,
      sourceLabel,
      error: failure instanceof Error ? failure.message : "无法解析该内容",
    };
  }
}
