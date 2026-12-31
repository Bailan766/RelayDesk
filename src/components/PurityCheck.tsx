import { invoke, isTauri } from "@tauri-apps/api/core";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { ipKindLabels, scorePurity, type PurityResult } from "../purity";
import type { ExitIpDetail } from "../utils/nodes";

const GOOGLE_PROBE_URL = "https://www.gstatic.com/generate_204";

/**
 * Node purity check (#21): exit-IP kind/risk + Google latency/jitter,
 * combined into a 0-100 score. Unlock and leak parts are measured in their
 * own panels; unmeasured parts renormalize instead of scoring zero.
 */
export function PurityCheck({ port, disabled }: { port?: number; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<ExitIpDetail>();
  const [result, setResult] = useState<PurityResult>();
  const [error, setError] = useState("");

  async function run() {
    if (!port || disabled || busy || !isTauri()) return;
    setBusy(true);
    setError("");
    try {
      const exit = await invoke<ExitIpDetail>("check_exit_ip_detail", { port });
      const samples: number[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          samples.push(await invoke<number>("check_connection", {
            port,
            probeUrl: GOOGLE_PROBE_URL,
          }));
        } catch {
          // A failed sample is dropped; jitter needs at least two.
        }
      }
      setDetail(exit);
      setResult(scorePurity({
        ipKind: exit.ip_kind ?? "unknown",
        isProxy: exit.is_proxy ?? null,
        googleLatencyMs: samples,
      }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "纯净度检测失败");
    } finally {
      setBusy(false);
    }
  }

  const gradeClass = result
    ? result.score >= 85 ? "is-good" : result.score >= 50 ? "is-warn" : "is-bad"
    : "";

  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-head">
        <h2>节点纯净度评分</h2>
        <button
          type="button"
          className="mini-btn is-primary"
          disabled={!port || disabled || busy}
          onClick={() => void run()}
        >
          {busy && <Loader2 size={13} className="spin" />}
          {busy ? "检测中" : "检测纯净度"}
        </button>
      </div>
      <p className="rule-hint" style={{ marginBottom: 14 }}>
        {port
          ? "按出口 IP 类型/代理标记与谷歌延迟抖动评分（满分 100）；解锁与泄漏在对应面板单独检测，未测项不计零分。"
          : "连接代理后可检测当前节点纯净度。"}
      </p>
      {error && <p className="notice is-error" role="alert">{error}</p>}
      {result && detail && (
        <div style={{ display: "grid", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 28, lineHeight: 1 }}>{result.score}</strong>
            <span className={`tag ${gradeClass}`}>{result.grade}</span>
            <span className="tag">{ipKindLabels[detail.ip_kind ?? "unknown"]}</span>
            {detail.is_proxy && <span className="tag is-bad">代理/VPN 标记</span>}
            <span className="tag">{detail.ip}</span>
            {[detail.country, detail.city, detail.isp].filter(Boolean).length > 0 && (
              <span className="tag">
                {[detail.country, detail.city, detail.isp].filter(Boolean).join(" · ")}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {result.parts.map(part => (
              <span className="tag" key={part.key} title={`权重 ${part.weight}`}>
                {part.label}：{part.score === null ? "未测" : Math.round(part.score * 100)}
              </span>
            ))}
            {result.medianGoogleMs !== null && (
              <span className="tag">
                谷歌 {Math.round(result.medianGoogleMs)} ms
                {result.jitterMs !== null ? ` · 抖动 ${Math.round(result.jitterMs)} ms` : ""}
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
