// Runs template/scripts/test-ios-store.cjs (StoreKit 2 purchase + restore simulations) the way
// codemagic.yaml does: the plugin's capacitor-plugin.js and store.js are staged as www/src/ios-*.js.
// Needs capacitor-plugin-cdv-purchase@13.20.1 in node_modules or in a data/*/node_modules cache.
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const name = 'capacitor-plugin-cdv-purchase';
const candidates = [join('node_modules', name)];
if (existsSync('data')) for (const d of readdirSync('data')) candidates.push(join('data', d, 'node_modules', name));
const plugin = candidates.find((p) => existsSync(join(p, 'package.json')) && JSON.parse(readFileSync(join(p, 'package.json'), 'utf8')).version === '13.20.1');
if (!plugin) {
  console.log(`iOS store simulations skipped: ${name}@13.20.1 not found (npm install --no-save ${name}@13.20.1 to run them)`);
  process.exit(0);
}
const dir = mkdtempSync(join(tmpdir(), 'ios-store-'));
try {
  mkdirSync(join(dir, 'www'), { recursive: true });
  cpSync('template/www/src', join(dir, 'www/src'), { recursive: true });
  cpSync('template/scripts', join(dir, 'scripts'), { recursive: true });
  for (const f of ['capacitor-plugin.js', 'store.js']) cpSync(join(plugin, 'www', f), join(dir, 'www/src/ios-' + f));
  execFileSync(process.execPath, ['scripts/test-ios-store.cjs'], { cwd: dir, stdio: 'inherit', timeout: 300000 });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
