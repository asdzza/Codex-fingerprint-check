import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, chmod, rm, realpath } from 'node:fs/promises';
import { resolveCodexRuntime } from '../src/codex-runtime.mjs';
import { resolveCodexExecutable, openCodexAppServer, collectCodexProbeSamples, listCodexSessions } from '../src/codex-client.mjs';

async function withDirectory(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-runtime-'));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

async function executable(file, source = '#!/bin/sh\nexit 0\n') {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, source);
  await chmod(file, 0o755);
  return realpath(file);
}

async function npmFixture(directory, local = false) {
  const shim = path.join(directory, local ? 'node_modules/.bin/codex.cmd' : 'codex.cmd');
  const entry = path.join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  await mkdir(path.dirname(shim), { recursive: true });
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(shim, '@echo off\r\nThis shim must never execute & exit /b 99\r\n');
  await writeFile(path.join(path.dirname(entry), '..', 'package.json'), '{"name":"@openai/codex","type":"module"}');
  await writeFile(entry, `import assert from 'node:assert/strict';
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  assert.deepEqual(args, ['app-server']);
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-runtime-fixture', args } }) + '\\n');
  });
} else if (args[0] === 'exec') {
  assert.equal(args[args.indexOf('-m') + 1], process.env.FAKE_EXPECTED_MODEL);
  assert.equal(args[args.indexOf('-C') + 1], process.env.FAKE_EXPECTED_CWD);
  assert.equal(args[args.indexOf('-c') + 1], 'model_reasoning_effort="high"');
  assert.equal(args.at(-1).includes('Reply ONLY with a single JSON integer array'), true);
  assert.equal(args.includes('--ephemeral'), true);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  const numbers = Array.from({ length: 80 }, (_, i) => i + 1);
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(numbers) } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 80 } }));
} else {
  process.exitCode = 99;
}
`);
  return { shim: await realpath(shim), entry: await realpath(entry) };
}

test('runtime honors explicit paths and environment overrides in order', async () => {
  await withDirectory(async (directory) => {
    const explicit = await executable(path.join(directory, 'explicit cli'));
    const preferred = await executable(path.join(directory, 'preferred'));
    const legacy = await executable(path.join(directory, 'legacy'));
    const env = { PATH: '', CODEX_FP_CODEX_PATH: preferred, CODEX_PATH: legacy };
    assert.deepEqual(await resolveCodexRuntime(explicit, env), { path: explicit, command: explicit, args: [] });
    assert.equal((await resolveCodexRuntime(null, env)).path, preferred);
    assert.equal((await resolveCodexRuntime(null, { PATH: '', CODEX_PATH: legacy })).path, legacy);
    assert.equal(await resolveCodexExecutable(explicit, env), explicit);
    assert.equal((await resolveCodexRuntime(path.relative(process.cwd(), explicit), env)).path, explicit);
    await assert.rejects(resolveCodexRuntime(path.join(directory, 'missing'), env), /Configured Codex executable.*not found/);
    await assert.rejects(resolveCodexRuntime(null, { ...env, CODEX_FP_CODEX_PATH: path.join(directory, 'missing') }), /Configured Codex executable.*not found/);
    await assert.rejects(resolveCodexRuntime(directory, env), /not found or is unreadable/);
  });
});

test('runtime discovers POSIX PATH commands and GUI fallback installation locations', { skip: process.platform === 'win32' }, async () => {
  await withDirectory(async (directory) => {
    const bin = path.join(directory, 'bin with spaces');
    const command = await executable(path.join(bin, 'codex'));
    const env = { PATH: `"${bin}"` };
    assert.equal((await resolveCodexRuntime(null, env, { platform: 'linux' })).path, command);
    assert.equal((await resolveCodexRuntime('codex', env, { platform: 'linux' })).path, command);
    const fallback = await executable(path.join(directory, '.local', 'bin', 'codex'));
    for (const platform of ['linux', 'darwin']) {
      const runtime = await resolveCodexRuntime(null, { PATH: '', HOME: directory }, {
        platform, homeDir: directory, nodePath: path.join(directory, 'missing-node', 'node'),
      });
      assert.equal(runtime.path, fallback);
    }
    await assert.rejects(resolveCodexRuntime(null, { PATH: '' }, {
      platform: 'win32', homeDir: directory, nodePath: path.join(directory, 'missing-node', 'node.exe'),
    }), /Codex CLI was not found/);
  });
});

test('app-server startup failures report the exit code without forwarding stderr', async () => {
  await withDirectory(async (directory) => {
    const entry = path.join(directory, 'broken-cli.cjs');
    await writeFile(entry, 'throw new Error("FAKE_STARTUP_FAILURE");\n');
    await assert.rejects(openCodexAppServer({ codexPath: entry, env: { ...process.env, PATH: '' } }), /^Error: codex app-server exited with code 1$/);
    if (process.platform !== 'win32') {
      const missingInterpreter = await executable(path.join(directory, 'missing-interpreter'), '#!/does-not-exist/codex-fixture\n');
      await assert.rejects(openCodexAppServer({ codexPath: missingInterpreter }), { code: 'ENOENT' });
    }
  });
});

test('runtime resolves global and local Windows npm shims without a shell', async () => {
  await withDirectory(async (directory) => {
    for (const local of [false, true]) {
      const fixture = await npmFixture(path.join(directory, local ? 'local package' : 'global package'), local);
      const runtime = await resolveCodexRuntime(fixture.shim, { PATH: '' });
      assert.deepEqual(runtime, { path: fixture.shim, command: process.execPath, args: [fixture.entry] });
      const windowsRuntime = await resolveCodexRuntime(null, { Path: path.dirname(fixture.shim) }, { platform: 'win32' });
      assert.deepEqual(windowsRuntime, runtime);
    }
    const appdata = path.join(directory, 'AppData', 'Roaming');
    const fixture = await npmFixture(path.join(appdata, 'npm'));
    assert.equal((await resolveCodexRuntime(null, { Path: '', APPDATA: appdata }, {
      platform: 'win32', homeDir: directory, nodePath: path.join(directory, 'missing-node', 'node.exe'),
    })).path, fixture.shim);
    const native = await executable(path.join(directory, 'native', 'codex.exe'));
    assert.deepEqual(await resolveCodexRuntime(null, { Path: path.dirname(native) }, { platform: 'win32' }), {
      path: native, command: native, args: [],
    });
    const broken = path.join(directory, 'broken', 'codex.cmd');
    await executable(broken, '@echo off\r\n');
    await assert.rejects(resolveCodexRuntime(broken, { PATH: '' }), /entry point is missing/);
  });
});

test('app-server and exec launch npm entry points with intact argument boundaries', async () => {
  await withDirectory(async (directory) => {
    const { shim, entry } = await npmFixture(path.join(directory, 'package with spaces & punctuation'));
    const runtime = await resolveCodexRuntime(entry, { PATH: '' });
    assert.deepEqual(runtime, { path: entry, command: process.execPath, args: [entry] });
    const env = { ...process.env, PATH: '', CODEX_FP_CODEX_PATH: shim };
    const client = await openCodexAppServer({ env });
    try {
      assert.equal(client.initResult.userAgent, 'codex-runtime-fixture');
      assert.deepEqual(client.initResult.args, ['app-server']);
    } finally { await client.close(); }

    const model = 'model with spaces "quote" & $(do-not-run) %PATH%\nsecond line';
    const workdir = path.join(directory, 'working folder & test');
    await mkdir(workdir);
    const result = await collectCodexProbeSamples({
      mode: 'exec', model, reasoningEffort: 'high', cwd: workdir,
      samples: 1, sampleCounts: [80], timeoutMs: 5000,
      env: { ...env, FAKE_EXPECTED_MODEL: model, FAKE_EXPECTED_CWD: workdir },
    });
    assert.deepEqual(result.errors, []);
    assert.equal(result.samples.length, 1);
    assert.equal(result.samples[0].numbers.length, 80);
    assert.equal(result.samples[0].cacheHit, true);
  });
});

test('account status discovery is optional, read-only, and excludes account details', async () => {
  for (const [accountResponse, expected] of [
    [{ account: { type: 'chatgpt', email: 'private@example.test' }, requiresOpenaiAuth: true }, 'signed_in'],
    [{ account: null, requiresOpenaiAuth: true }, 'signed_out'],
    [{ account: null, requiresOpenaiAuth: false }, 'not_required'],
    [{}, 'unknown'], [null, 'unknown'], ['unsupported', 'unknown'],
  ]) {
    const calls = [];
    let closed = false;
    const connect = async () => ({
      initResult: { userAgent: 'fake', codexHome: '/fixture' },
      request: async (method, params, timeoutMs) => {
        calls.push({ method, params, timeoutMs });
        if (method === 'thread/list') return { data: [{ id: 'thread', model: 'fixture-model' }] };
        if (method === 'config/read') return { config: { model: 'fixture-model' } };
        if (method === 'account/read') {
          if (accountResponse === 'unsupported') throw new Error('Unknown method');
          return accountResponse;
        }
      },
      close: async () => { closed = true; },
    });
    const result = await listCodexSessions({ connect, includeAccount: true });
    assert.equal(result.authStatus, expected);
    assert.equal(result.userAgent, 'fake');
    assert.equal(result.codexHome, '/fixture');
    assert.equal(result.sessions[0].id, 'thread');
    assert.equal(result.defaultConfig.model, 'fixture-model');
    assert.equal(JSON.stringify(result).includes('private@example.test'), false);
    assert.deepEqual(calls.find((call) => call.method === 'account/read'), {
      method: 'account/read', params: { refreshToken: false }, timeoutMs: 5000,
    });
    assert.equal(closed, true);
    calls.length = 0;
    const withoutAccount = await listCodexSessions({ connect });
    assert.equal('authStatus' in withoutAccount, false);
    assert.equal(calls.some((call) => call.method === 'account/read'), false);
  }
});
