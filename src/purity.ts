/**
 * Node purity scoring (#21), ippure/ping0-style indicators computed locally
 * from exit-IP metadata + Google (gstatic) latency. Weights renormalize over
 * the parts that were actually measured; unmeasured parts are reported, not
 * silently scored as zero.
 */
export type IpKind = "residential" | "mobile" | "hosting" | "unknown";

export type PurityInput = {
  ipKind: IpKind;
  /** IP-intel proxy/VPN flag, when known. */
  isProxy?: boolean | null;
  /** Blacklist hits, when a blacklist check ran. */
  blacklistHits?: number | null;
  /** Unlocked / tested service counts, when unlock checks ran. */
  unlock?: { available: number; tested: number } | null;
  dnsLeak?: boolean | null;
  webRtcLeak?: boolean | null;
  /** Google generate_204 latency samples in ms. */
  googleLatencyMs?: number[] | null;
};

export type PurityPart = { key: string; label: string; weight: number; score: number | null };

export type PurityResult = {
  /** 0-100, renormalized over measured parts. */
  score: number;
  grade: "纯净" | "良好" | "谨慎" | "建议淘汰";
  parts: PurityPart[];
  jitterMs: number | null;
  medianGoogleMs: number | null;
};

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function jitter(values: number[]): number | null {
  if (values.length < 2) return null;
  const diffs = values.slice(1).map((value, index) => Math.abs(value - values[index]));
  return diffs.reduce((sum, value) => sum + value, 0) / diffs.length;
}

/** Google latency: <=80ms full marks, >=600ms zero, linear between. */
export function googleLatencyScore(ms: number): number {
  return clamp01((600 - ms) / 520);
}

export function scorePurity(input: PurityInput): PurityResult {
  const kindScore: Record<IpKind, number | null> = {
    residential: 1,
    mobile: 0.9,
    hosting: 0.35,
    unknown: null,
  };
  let ipScore = kindScore[input.ipKind];
  if (ipScore !== null && input.isProxy) ipScore = Math.min(ipScore, 0.3);
  if (ipScore === null && input.isProxy !== null && input.isProxy !== undefined) {
    ipScore = input.isProxy ? 0.3 : 0.7;
  }

  const samples = (input.googleLatencyMs ?? []).filter(ms => Number.isFinite(ms) && ms > 0);
  const medianGoogleMs = median(samples);
  const jitterMs = jitter(samples);
  const networkScore = medianGoogleMs === null
    ? null
    : clamp01(
        googleLatencyScore(medianGoogleMs) * 0.7
        + (jitterMs === null ? 0.3 : clamp01(1 - jitterMs / 120) * 0.3),
      );

  const leakScore = input.dnsLeak == null && input.webRtcLeak == null
    ? null
    : clamp01(1 - (input.dnsLeak ? 0.65 : 0) - (input.webRtcLeak ? 0.35 : 0));

  const parts: PurityPart[] = [
    { key: "ip", label: "IP 类型与风险", weight: 30, score: ipScore },
    {
      key: "blacklist", label: "黑名单", weight: 15,
      score: input.blacklistHits == null ? null : clamp01(1 - input.blacklistHits * 0.34),
    },
    {
      key: "unlock", label: "服务解锁", weight: 20,
      score: input.unlock && input.unlock.tested > 0
        ? clamp01(input.unlock.available / input.unlock.tested)
        : null,
    },
    { key: "leak", label: "DNS/WebRTC 泄漏", weight: 15, score: leakScore },
    { key: "network", label: "谷歌延迟与抖动", weight: 20, score: networkScore },
  ];

  const measured = parts.filter(part => part.score !== null);
  const totalWeight = measured.reduce((sum, part) => sum + part.weight, 0);
  const score = totalWeight
    ? Math.round(measured.reduce((sum, part) => sum + part.weight * (part.score ?? 0), 0) / totalWeight * 100)
    : 0;
  const grade = score >= 85 ? "纯净" : score >= 70 ? "良好" : score >= 50 ? "谨慎" : "建议淘汰";
  return { score, grade, parts, jitterMs, medianGoogleMs };
}

export const ipKindLabels: Record<IpKind, string> = {
  residential: "住宅 IP",
  mobile: "移动 IP",
  hosting: "机房 IP",
  unknown: "类型未知",
};
