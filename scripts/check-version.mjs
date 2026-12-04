import { readFileSync } from 'node:fs';
const version=JSON.parse(readFileSync('package.json','utf8')).version;
const tauri=JSON.parse(readFileSync('src-tauri/tauri.conf.json','utf8')).version;
const cargo=readFileSync('src-tauri/Cargo.toml','utf8').match(/\[package\][\s\S]*?\nversion\s*=\s*"([^"]+)"/)?.[1];
const locked=readFileSync('src-tauri/Cargo.lock','utf8').match(/name = "relaydesk"\r?\nversion = "([^"]+)"/)?.[1];
if (![tauri,cargo,locked].every(value=>value===version)) throw Error(`Version mismatch: package=${version}, tauri=${tauri}, cargo=${cargo}, lock=${locked}`);
console.log(`RelayDesk ${version}: package version source and native metadata agree`);
