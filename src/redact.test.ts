import { expect, it } from 'vitest';
import { redactEvidence } from './redact';
it('removes subscription credentials, node links, raw config and controller keys recursively', () => {
  const text = JSON.stringify(redactEvidence({ source: 'https://user:pass@host/sub?token=abcdef',
    rows: [{ message: 'https://host/private-token-123 Bearer abcdef vless://id@host:443', secret: 'controller-secret' }],
    config: { password: 'node-secret' } }));
  for (const value of ['abcdef', 'user:pass', 'private-token-123', 'controller-secret', 'node-secret', 'id@host']) expect(text).not.toContain(value);
  expect(text).toContain('https://host/');
});
