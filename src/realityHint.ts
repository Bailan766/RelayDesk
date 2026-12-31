// Reality 兼容门槛：低于此版本的内核可能无法与新版 Reality 服务端完成校验，
// 日志只会留下原始的 "reality verification failed"，用户无从判断是内核过旧还是节点参数不对。
export type CoreKind = "sing-box" | "mihomo";

export const REALITY_MIN_CORE_VERSION: Record<CoreKind, readonly [number, number, number]> = {
  "sing-box": [1, 14, 5],
  mihomo: [1, 19, 30],
};

// 内置内核版本，与 .github/workflows/windows.yml 下载的版本保持一致；升级内核时三处一起改
// （windows.yml、THIRD_PARTY_NOTICES.md、这里）。
export const BUNDLED_CORE_VERSION: Record<CoreKind, string> = {
  "sing-box": "1.15.0-alpha.14",
  mihomo: "1.19.34",
};

export type RealityHint = {
  level: "old" | "ok";
  core: CoreKind;
  text: string;
};

function parseVersion(version: string): number[] {
  return version
    .trim()
    .replace(/^v/i, "")
    .split("-")[0]
    .split(".")
    .map(part => Number.parseInt(part, 10) || 0);
}

export function isBelowVersion(version: string, min: readonly [number, number, number]): boolean {
  const parts = parseVersion(version);
  for (let i = 0; i < 3; i += 1) {
    const value = parts[i] ?? 0;
    if (value !== min[i]) return value < min[i];
  }
  return false;
}

/**
 * 日志命中 reality verification failed 时给出明确提示：
 * 内核低于兼容门槛 -> 指出内核过旧并给升级引导；达标 -> 提示查节点参数，不误报内核问题。
 * 未命中返回 null，走原有错误处理。
 */
export function realityHint(core: CoreKind, version: string, logLine: string): RealityHint | null {
  if (!/reality verification failed/i.test(logLine)) return null;
  const min = REALITY_MIN_CORE_VERSION[core];
  const minText = min.join(".");
  if (isBelowVersion(version, min)) {
    return {
      level: "old",
      core,
      text: `Reality 校验失败，且当前 ${core} ${version} 低于兼容门槛 ${minText}，大概率是内核过旧。请升级 RelayDesk 到内置 ${core} ≥ ${minText} 的版本后重试；升级前不要反复改节点参数。`,
    };
  }
  return {
    level: "ok",
    core,
    text: `Reality 校验失败，但当前 ${core} ${version} 已达兼容门槛 ${minText}，不是内核过旧。请检查节点 Reality 公钥/shortId/SNI 是否与服务端一致，或服务端是否已更换参数。`,
  };
}

/**
 * 日志行本身不带内核标识时，对两个内置内核各判定一次：
 * 任一低于门槛优先报过旧（带升级引导），否则报达标提示。未命中返回 null。
 */
export function realityHintForLog(
  logLine: string,
  versions: Record<CoreKind, string> = BUNDLED_CORE_VERSION,
): RealityHint | null {
  const hints = (Object.keys(versions) as CoreKind[])
    .map(core => realityHint(core, versions[core], logLine))
    .filter((hint): hint is RealityHint => hint !== null);
  if (!hints.length) return null;
  return hints.find(hint => hint.level === "old") ?? hints[0];
}
