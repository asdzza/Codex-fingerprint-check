import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, startClientApp } from '../src/launcher.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executeFile = promisify(execFile);

test('app always binds IPv4 loopback and retries an occupied port using port zero', async () => {
  const calls = [];
  const server = { url: 'http://127.0.0.1:12345' };
  const result = await startClientApp({
    config: { dashboardHost: '0.0.0.0', dashboardPort: 4789 },
    startServerImpl: async options => {
      calls.push(options);
      if (calls.length === 1) throw Object.assign(new Error('occupied'), { code: 'EADDRINUSE' });
      return server;
    },
  });
  assert.equal(result, server);
  assert.deepEqual(calls.map(({ host, port }) => ({ host, port })), [
    { host: '127.0.0.1', port: 4789 }, { host: '127.0.0.1', port: 0 },
  ]);
});

test('app accepts ephemeral ports, rejects invalid ports and preserves other startup errors', async () => {
  let called = 0;
  const startServerImpl = async ({ port }) => { called++; assert.equal(port, 0); return 'server'; };
  assert.equal(await startClientApp({ config: {}, port: 0, startServerImpl }), 'server');
  for (const port of [-1, 65536, NaN, 1.5, '4789', true]) {
    await assert.rejects(startClientApp({ config: {}, port, startServerImpl }));
  }
  assert.equal(called, 1);
  const failure = Object.assign(new Error('denied'), { code: 'EACCES' });
  await assert.rejects(startClientApp({ config: {}, startServerImpl: async () => { throw failure; } }), err => err === failure);
});

test('browser launch uses argument arrays without a shell on each supported platform', async () => {
  for (const [platform, command, args] of [
    ['darwin', 'open', ['http://127.0.0.1:4789/']],
    ['win32', 'rundll32.exe', ['url.dll,FileProtocolHandler', 'http://127.0.0.1:4789/']],
    ['linux', 'xdg-open', ['http://127.0.0.1:4789/']],
  ]) {
    const env = { DISPLAY: ':0' };
    const result = await openBrowser('http://127.0.0.1:4789', {
      platform, env,
      spawnImpl: (actualCommand, actualArgs, options) => {
        assert.equal(actualCommand, command);
        assert.deepEqual(actualArgs, args);
        assert.equal(options.shell, false);
        assert.equal(options.env, env);
        const child = new EventEmitter();
        child.unref = () => {};
        queueMicrotask(() => child.emit('exit', 0));
        return child;
      },
    });
    assert.equal(result.opened, true);
  }
});

test('headless and failed browser launch keep the manual URL available', async () => {
  const headless = await openBrowser('http://127.0.0.1:4789', { platform: 'linux', env: {}, spawnImpl: () => assert.fail('must not launch a GUI') });
  assert.equal(headless.opened, false);
  assert.ok(headless.reason);
  const failure = await openBrowser('http://127.0.0.1:4789', {
    platform: 'darwin', spawnImpl: () => {
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit('error', new Error('missing')));
      return child;
    },
  });
  assert.equal(failure.opened, false);
  for (const url of ['https://example.com', 'file:///tmp/example', 'http://127.0.0.1.evil.test', 'http://user:pass@127.0.0.1']) {
    await assert.rejects(openBrowser(url));
  }
});

test('CLI preserves spaced Codex paths and resolves home from flag, environment and config', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-cli 中文 '));
  try {
    const mock = path.join(dir, 'mock codex.mjs');
    await writeFile(mock, `import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
lines.on('line', text => {
  const message = JSON.parse(text);
  if (message.id === undefined) return;
  const result = message.method === 'initialize' ? { codexHome: process.env.CODEX_HOME }
    : message.method === 'thread/list' ? { data: [] } : { config: {} };
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
});
`);
    const configHome = path.join(dir, '配置 home');
    const envHome = path.join(dir, '环境 home');
    const flagHome = path.join(dir, '选项 home');
    await writeFile(path.join(dir, 'config.json'), JSON.stringify({ codexPath: mock, codexHome: configHome }));
    const cli = path.join(root, 'bin', 'codex-fp.mjs');
    const args = [cli, 'sessions', '--json', '--data-dir', dir];
    const env = { ...process.env };
    delete env.CODEX_HOME;
    for (const [extra, extraEnv, expected] of [
      [[], {}, configHome],
      [[], { CODEX_HOME: envHome }, envHome],
      [['--codex-home', flagHome, '--codex-path', mock], { CODEX_HOME: envHome }, flagHome],
    ]) {
      const { stdout } = await executeFile(process.execPath, [...args, ...extra], { env: { ...env, ...extraEnv } });
      assert.equal(JSON.parse(stdout).codexHome, expected);
    }
    await assert.rejects(executeFile(process.execPath, [...args, '--codex-home', 'relative-home']), err => /absolute|绝对/.test(err.stderr));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the native launcher finds Node and forwards arguments to the CLI', async () => {
  const windows = process.platform === 'win32';
  const script = process.platform === 'darwin' ? 'start-macos.command' : 'start-linux.sh';
  const { stdout } = await executeFile(
    windows ? 'cmd.exe' : 'sh',
    windows ? ['/d', '/c', 'start-windows.cmd', '--help'] : [script, '--help'],
    { cwd: root, timeout: 10000, windowsHide: true },
  );
  assert.match(stdout, /codex-fp app .*--no-open/);
});

test('CLI app serves locally with --no-open and --port 0 and can be stopped', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-app 中文 '));
  let child;
  try {
    await writeFile(path.join(dir, 'config.json'), JSON.stringify({ dashboardHost: '0.0.0.0' }));
    child = spawn(process.execPath, [path.join(root, 'bin', 'codex-fp.mjs'), 'app', '--no-open', '--port', '0', '--data-dir', dir, '--codex-home', dir, '--codex-path', path.join(dir, 'unused codex')], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    let output = '';
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const url = await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => {
        output += chunk;
        const found = output.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (found) resolve(found[0]);
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(errors || 'App exited before becoming ready')));
    });
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Codex Fingerprint/);
    const setup = await fetch(url + '/api/status').then(res => res.json());
    assert.equal(setup.environment.platform, process.platform);
    assert.equal(setup.environment.codexHome, dir);
    assert.equal(setup.dataDir, dir);
    child.kill('SIGTERM');
    const [code] = await exited;
    // On Windows child.kill() terminates the process without a signal handler.
    if (process.platform !== 'win32') assert.equal(code, 0);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});
