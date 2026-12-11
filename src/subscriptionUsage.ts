import type { Usage } from "./workspace";

/**
 * Subscription traffic / expiry presentation logic.
 *
 * The Rust fetch path already parses the `subscription-userinfo` response
 * header and persists it on the subscription (see `subscription_usage` in
 * src-tauri/src/main.rs and `validUsage` in workspace.ts). This module owns
 * the derived state the UI shows: how much traffic is left, how many days
 * remain, and when the card should warn before the user runs out.
 */

export const TRAFFIC_WARNING_PERCENT = 80;
export const TRAFFIC_CRITICAL_PERCENT = 90;
export const EXPIRY_WARNING_DAYS = 7;
export const EXPIRY_CRITICAL_DAYS = 3;

export type UsageState = "ok" | "warning" | "critical" | "expired" | "exhausted";

export interface UsageSummary {
  /** upload + download, when both are known. */
  used: number | null;
  total: number | null;
  /** total - used, clamped at 0, when both are known. */
  remaining: number | null;
  /** 0-100, clamped, when used/total are known and total > 0. */
  percent: number | null;
  expiresAt: Date | null;
  /** Whole days until expiry (ceil); negative once expired. */
  daysLeft: number | null;
  state: UsageState;
  /** Human-readable reasons for a non-ok state, most severe first. */
  warnings: string[];
}

/**
 * Parse a raw `subscription-userinfo` header value. Mirrors the Rust parser
 * so the format is pinned down by tests on both sides; the UI normally
 * receives the already-parsed object from the backend.
 */
export function parseSubscriptionUserinfo(value: string | null | undefined): Usage | null {
  if (!value) return null;
  const usage: Usage = {};
  for (const field of value.split(";")) {
    const eq = field.indexOf("=");
    if (eq < 0) continue;
    const name = field.slice(0, eq).trim().toLowerCase();
    const raw = field.slice(eq + 1).trim();
    if (!/^\d+$/.test(raw)) continue;
    const amount = Number(raw);
    if (!Number.isSafeInteger(amount)) continue;
    if (name === "upload" || name === "download" || name === "total" || name === "expire") {
      usage[name] = amount;
    }
  }
  return Object.keys(usage).length > 0 ? usage : null;
}

export function summarizeUsage(usage: Usage | null | undefined, now: number = Date.now()): UsageSummary {
  const used = usage?.upload != null && usage.download != null ? usage.upload + usage.download : null;
  const total = usage?.total != null && usage.total > 0 ? usage.total : null;
  const remaining = used != null && total != null ? Math.max(0, total - used) : null;
  const percent = used != null && total != null ? Math.min(100, (100 * used) / total) : null;

  let expiresAt: Date | null = null;
  let daysLeft: number | null = null;
  if (usage?.expire) {
    const date = new Date(usage.expire * 1000);
    if (Number.isFinite(date.getTime())) {
      expiresAt = date;
      daysLeft = Math.ceil((date.getTime() - now) / 86_400_000);
    }
  }

  const warnings: string[] = [];
  let state: UsageState = "ok";
  const raise = (next: UsageState) => {
    const rank: Record<UsageState, number> = { ok: 0, warning: 1, critical: 2, exhausted: 3, expired: 3 };
    if (rank[next] > rank[state]) state = next;
  };

  if (expiresAt && daysLeft != null && daysLeft <= 0) {
    raise("expired");
    warnings.push("订阅已过期");
  } else if (daysLeft != null && daysLeft <= EXPIRY_CRITICAL_DAYS) {
    raise("critical");
    warnings.push(`订阅将在 ${daysLeft} 天内到期`);
  } else if (daysLeft != null && daysLeft <= EXPIRY_WARNING_DAYS) {
    raise("warning");
    warnings.push(`订阅将在 ${daysLeft} 天内到期`);
  }

  if (percent != null && remaining === 0) {
    raise("exhausted");
    warnings.push("订阅流量已用完");
  } else if (percent != null && percent >= TRAFFIC_CRITICAL_PERCENT) {
    raise("critical");
    warnings.push(`流量已用 ${percent.toFixed(1)}%，即将用完`);
  } else if (percent != null && percent >= TRAFFIC_WARNING_PERCENT) {
    raise("warning");
    warnings.push(`流量已用 ${percent.toFixed(1)}%`);
  }

  return { used, total, remaining, percent, expiresAt, daysLeft, state, warnings };
}

/** CSS modifier class for a usage state, shared by card and quota bar. */
export function usageStateClass(state: UsageState): string {
  switch (state) {
    case "warning":
      return "is-usage-warning";
    case "critical":
    case "expired":
    case "exhausted":
      return "is-usage-critical";
    default:
      return "";
  }
}
