const secretKey = /(?:password|passwd|token|secret|authorization|credential|private.?key|uuid|subscription.?url|source|content|config|payload)/i;
/** Export only bounded structured evidence. Raw configurations are never included. */
export function redactEvidence(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[depth limit]';
  if (typeof value === 'string') {
    return value.slice(0, 65536)
      .replace(/\b(?:ss|ssr|vmess|vless|trojan|hysteria2?|hy2|tuic|wireguard):\/\/[^\s"<>]+/gi, '[node secret removed]')
      .replace(/https?:\/\/[^\s"<>]+/gi, raw => {
        try { const u = new URL(raw); return `${u.protocol}//${u.host}/[path and credentials removed]`; }
        catch { return '[url removed]'; }
      })
      .replace(/\bBearer\s+[^\s,;"<>]+/gi, 'Bearer [removed]')
      .replace(/((?:password|token|secret|authorization|private.?key|uuid)\s*[:=]\s*)[^\s,;]+/gi, '$1[removed]');
  }
  if (Array.isArray(value)) return value.slice(0, 2000).map(item => redactEvidence(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, secretKey.test(key) ? '[removed]' : redactEvidence(item, depth + 1)]));
  return value;
}
