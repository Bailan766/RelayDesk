import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, basename, dirname } from 'node:path';

// The key is deliberately outside the source tree. Never upload it as an artifact.
const [command, ...args] = process.argv.slice(2);
if (command === 'init') {
  const [privatePath, publicPath] = args.map(path => resolve(path));
  const pair = generateKeyPairSync('ed25519');
  mkdirSync(dirname(privatePath), { recursive: true });
  writeFileSync(privatePath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
  const der = pair.publicKey.export({ type: 'spki', format: 'der' });
  writeFileSync(publicPath, der.subarray(-32).toString('hex') + '\n', { flag: 'wx' });
} else if (command === 'sign') {
  const [version, privatePath, outputPath, installer, portable] = args;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected stable release version');
  const assets = [installer, portable].map((path, index) => {
    const data = readFileSync(path);
    return { kind: index === 0 ? 'installer' : 'portable', name: basename(path), size: data.length,
      sha256: createHash('sha256').update(data).digest('hex') };
  });
  const payload = JSON.stringify({ schemaVersion: 1, version, platform: 'windows-x64', assets });
  const key = createPrivateKey(readFileSync(privatePath));
  const pinnedKey = readFileSync(resolve('src-tauri/update-public-key.hex'), 'utf8').trim();
  const actualKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  if (pinnedKey !== actualKey) throw Error('Signing key does not match the public key compiled into this client');
  const signature = sign(null, Buffer.from(payload), key).toString('hex');
  if (!verify(null, Buffer.from(payload), createPublicKey(key), Buffer.from(signature, 'hex'))) throw Error('Self verification failed');
  writeFileSync(outputPath, JSON.stringify({ payload, signature }, null, 2) + '\n');
  writeFileSync(resolve(dirname(outputPath), 'SHA256SUMS.txt'), assets.map(a => `${a.sha256}  ${a.name}`).join('\n') + '\n');
} else {
  throw Error('Usage: sign-update.mjs init PRIVATE_KEY PUBLIC_HEX | sign VERSION PRIVATE_KEY OUTPUT INSTALLER PORTABLE');
}
