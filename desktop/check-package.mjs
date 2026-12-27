import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const platform = process.platform;
const app = 'Codex Fingerprint';
const parent = (await readdir(dist)).find(entry => platform === 'darwin'
  ? entry === (process.arch === 'arm64' ? 'mac-arm64' : 'mac')
  : entry === (platform === 'win32' ? 'win-unpacked' : 'linux-unpacked'));
assert.ok(parent, 'Build the desktop app for the current OS and CPU first');
const executable = process.argv[2] ? path.resolve(process.argv[2]) : path.join(dist, parent,
  platform === 'darwin' ? app + '.app/Contents/MacOS/' + app :
    platform === 'win32' ? app + '.exe' : 'codex-fingerprint');
const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-package-'));
try {
  const marker = path.join(dir, 'result.json');
  const child = spawnSync(executable, ['--smoke-test'], {
    cwd: dir,
    env: { ...process.env, CODEX_FP_SMOKE_RESULT: marker },
    timeout: 90000,
    stdio: 'inherit',
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, 'Packaged app failed its desktop checks');
  const result = JSON.parse(await readFile(marker, 'utf8'));
  assert.equal(result.platform, platform);
  assert.equal(result.arch, process.arch);
  assert.equal(result.bundledNode, true);
  assert.equal(result.protected, true);
  assert.equal(result.offline, 'MATCH');
  assert.equal(result.exported, true);
  console.log('Verified desktop package', result);
} finally {
  await rm(dir, { recursive: true, force: true });
}
