import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
const required = ['frontend', 'rust', 'productionBuild', 'installer', 'portableUpgrade', 'installerUpgrade',
  'updateResponses', 'invalidSignature', 'damagedPackage', 'cancelResume', 'lockedFile', 'copyFailure',
  'coreAndTakeoverMatrix', 'switchAndRecoveryStop', 'networkAndResume', 'actualRoutingMatrix',
  'workspaceMigration', 'schemeRollback', 'subscriptionRetention', 'backupRoundtrip', 'wrongPassword', 'uiAndDpi'];
const version = JSON.parse(readFileSync('package.json','utf8')).version;
const path = process.argv[2] || `release-evidence/v${version}.json`;
let evidence;
try { evidence = JSON.parse(readFileSync(path,'utf8')); } catch { throw Error(`Release blocked: missing acceptance evidence ${path}`); }
const hash = createHash('sha256');
function walk(root) {
  for (const entry of readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
    if (['target','node_modules','dist'].includes(entry.name)) continue;
    const path = join(root,entry.name);
    if (entry.isDirectory()) walk(path); else { hash.update(relative('.',path).replaceAll('\\','/')); hash.update(readFileSync(path)); }
  }
}
for (const path of ['src','src-tauri/src','scripts']) walk(path);
const sourceDigest = hash.digest('hex');
if (evidence.version !== version || evidence.sourceDigest !== sourceDigest) throw Error('Release blocked: evidence belongs to different sources');
for (const name of required) if (evidence.checks?.[name]?.status !== 'passed' || !evidence.checks[name].report) throw Error(`Release blocked: ${name} is not verified`);
const performance = evidence.performance;
if (!performance?.referenceMachine || performance.nodes !== 5000 || performance.connections !== 1000 || !(performance.searchP95Ms <= 150)) throw Error('Release blocked: reference performance acceptance missing');
const soak = evidence.soak;
if (!soak || soak.elapsedSeconds < 86400 || soak.processRestarts !== 0 || soak.unboundedMemoryGrowth !== false
  || soak.taskBacklog !== false || soak.logOverflow !== false || !soak.report) throw Error('Release blocked: continuous 24 hour soak has not passed');
console.log(JSON.stringify({version,sourceDigest,status:'accepted'}));
