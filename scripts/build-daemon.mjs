// Builds the engine daemon in release mode and copies it where Tauri expects a sidecar:
//   src-tauri/binaries/llamadesk-daemon-<target-triple>[.exe]
// Used by `npm run build:app` and the release workflow. Pass --target <triple> to cross-compile.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const ti = args.indexOf('--target');
const explicitTarget = ti >= 0 ? args[ti + 1] : process.env.TAURI_ENV_TARGET_TRIPLE || '';

function hostTriple() {
  const r = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  const m = /host:\s*(\S+)/.exec(r.stdout || '');
  if (!m) throw new Error('Could not determine the Rust host triple (is rustc installed?)');
  return m[1];
}

const triple = explicitTarget || hostTriple();
const exe = triple.includes('windows') ? '.exe' : '';
const cargoArgs = ['build', '--release', '--manifest-path', path.join(root, 'daemon', 'Cargo.toml')];
if (explicitTarget) cargoArgs.push('--target', explicitTarget);

console.log(`Building llamadesk-daemon for ${triple}…`);
const build = spawnSync('cargo', cargoArgs, { stdio: 'inherit', shell: process.platform === 'win32' });
if (build.status !== 0) process.exit(build.status || 1);

const outDir = explicitTarget ? path.join(root, 'daemon', 'target', explicitTarget, 'release') : path.join(root, 'daemon', 'target', 'release');
const built = path.join(outDir, `llamadesk-daemon${exe}`);
const destDir = path.join(root, 'src-tauri', 'binaries');
fs.mkdirSync(destDir, { recursive: true });
const dest = path.join(destDir, `llamadesk-daemon-${triple}${exe}`);
fs.copyFileSync(built, dest);
console.log(`Sidecar ready: ${path.relative(root, dest)}`);
