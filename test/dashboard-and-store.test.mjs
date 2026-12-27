import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { FingerprintStore } from '../src/store.mjs';
import { createBackendRegistry } from '../src/backends/registry.mjs';
import { loadConfig } from '../src/config.mjs';
import { startDashboardServer } from '../src/dashboard.mjs';

test('FingerprintStore persists records and generates/acknowledges mismatch alerts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-store-'));
  try {
    const store = new FingerprintStore(dir);
    await store.appendRecord({
      declaredModel: 'gpt-6.3-astra',
      predictedModel: 'gpt-5.6-luna',
      verdict: 'MISMATCH_ROUTED',
      severity: 'alert',
      confidence: 0.92,
      summary: 'Mismatch test',
      declared: { threadId: 't-1' },
    });

    const history = await store.readHistory({ limit: 10 });
    assert.equal(history.length, 1);
    assert.equal(history[0].verdict, 'MISMATCH_ROUTED');

    const alerts = await store.readAlerts();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].acknowledged, false);

    const acked = await store.acknowledgeAlert(alerts[0].id);
    assert.equal(acked, true);
    const after = await store.readAlerts();
    assert.equal(after[0].acknowledged, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Dashboard server serves HTML, status, sessions, history, and offline analyze API', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-dash-'));
  try {
    const config = await loadConfig(dir);
    const registry = createBackendRegistry(config);
    const store = new FingerprintStore(dir);

    // Enroll one local baseline so /api/analyze always has an active backend
    const nums = Array.from({ length: 300 }, (_, i) => ((i * 37) % 355) + 1);
    await registry.local.enroll({ label: 'gpt-6.3-astra', outputs: [{ numbers: nums }] });

    const srv = await startDashboardServer({
      config,
      registry,
      store,
      port: 0,
      listSessionsImpl: async () => ({
        userAgent: 'mock/1.0',
        defaultConfig: { model: 'gpt-6.3-astra', reasoningEffort: 'high' },
        sessions: [{ id: 'sess-1', model: 'gpt-6.3-astra', reasoningEffort: 'high', cwd: '/tmp', updatedAt: 1797820000 }],
      }),
    });

    try {
      const html = await fetch(`${srv.url}/`).then((r) => r.text());
      assert.match(html, /Codex Fingerprint/);
      for (const [asset, mime] of [
        ['app.js', 'text/javascript'], ['ui.js', 'text/javascript'], ['setup.js', 'text/javascript'], ['styles.css', 'text/css'],
        ['icons.svg', 'image/svg+xml'], ['fingerprint.svg', 'image/svg+xml'],
        ['fonts/plex-sans.woff2', 'font/woff2'], ['fonts/plex-mono.woff2', 'font/woff2'],
        ['fonts/noto-sc-ui.woff2', 'font/woff2'],
      ]) {
        const res = await fetch(`${srv.url}/${asset}`);
        assert.equal(res.status, 200, asset);
        assert.equal(res.headers.get('content-type').split(';')[0], mime, asset);
        assert.ok((await res.arrayBuffer()).byteLength > 0, asset);
      }

      const status = await fetch(`${srv.url}/api/status`).then((r) => r.json());
      assert.equal(status.ok, true);
      assert.ok(Array.isArray(status.backends));
      assert.deepEqual(status.defaults, {
        defaultSamples: config.defaultSamples,
        confirmRetries: config.confirmRetries,
        operatingPoint: config.operatingPoint,
      });

      const sessions = await fetch(`${srv.url}/api/sessions`).then((r) => r.json());
      assert.equal(sessions.ok, true);
      assert.equal(sessions.sessions.length, 1);

      const analyzed = await fetch(`${srv.url}/api/analyze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: JSON.stringify(nums), declaredModel: 'gpt-6.3-astra', backends: 'local' }),
      }).then((r) => r.json());
      assert.equal(analyzed.ok, true);
      assert.equal(analyzed.comparison.verdict, 'MATCH');
      assert.equal(analyzed.sampleCount, 1);
      assert.equal(analyzed.numberCount, 300);

      const events = await fetch(`${srv.url}/api/events`);
      const reader = events.body.getReader();
      const decoder = new TextDecoder();
      assert.match(decoder.decode((await reader.read()).value), /event: ready/);
      await store.addAlert({ id: 'test-live-alert', acknowledged: false });
      assert.match(decoder.decode((await reader.read()).value), /event: alert\n/);
      const acknowledgment = await fetch(`${srv.url}/api/alerts/test-live-alert/ack`, { method: 'POST' });
      assert.equal(acknowledgment.status, 200);
      const frame = decoder.decode((await reader.read()).value);
      assert.match(frame, /event: alert_ack\n/);
      assert.match(frame, /"acknowledged":true/);
      await reader.cancel();
    } finally {
      await srv.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Dashboard preserves separate offline samples and returns useful input errors', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-input-'));
  const received = [];
  const registry = {
    statuses: async () => [],
    analyzeAll: async (outputs) => {
      received.push(outputs);
      return { results: [] };
    },
  };
  const store = new FingerprintStore(dir);
  const srv = await startDashboardServer({
    config: await loadConfig(dir), registry, store, port: 0,
    listSessionsImpl: async () => ({ sessions: [] }),
  });
  const post = (body, headers = {}) => fetch(`${srv.url}/api/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  try {
    const samples = [Array.from({ length: 300 }, (_, i) => i + 1), [1, 8, 13, 42]];
    const cases = [
      [{ text: JSON.stringify(samples) }, [300, 4]],
      [{ text: JSON.stringify(samples.map((numbers) => ({ numbers }))) }, [300, 4]],
      [{ text: samples.map((numbers) => JSON.stringify(numbers)).join('\n') }, [300, 4]],
      [{ text: samples.map((numbers) => JSON.stringify(numbers)).join('\r\n\r\n') }, [300, 4]],
      [{ text: JSON.stringify(samples.map((numbers) => JSON.stringify(numbers))) }, [300, 4]],
      [{ text: samples.map((numbers) => JSON.stringify({ text: JSON.stringify(numbers), expected_count: 311 })).join('\n') }, [311, 311]],
      [{ outputs: samples.map((numbers) => ({ text: JSON.stringify(numbers), expected_count: 296 })) }, [296, 296]],
      [{ text: '1, 8 13\n42', expected_count: 300 }, [300]],
      [{ text: JSON.stringify({ numbers: [1, 8, 13, 42], expected_count: 9 }) }, [9]],
    ];
    for (const [body, expectedCounts] of cases) {
      const response = await post(body);
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.ok, true);
      assert.equal(data.sampleCount, expectedCounts.length);
      assert.deepEqual(received.at(-1).map((item) => item.expected_count), expectedCounts);
    }

    for (const body of [
      {}, { text: '' }, { text: '[]' }, { outputs: [] },
      { text: 'hello world' }, { text: '[1, 2,' },
      { text: '{"numbers":[1,2]}\ninvalid' },
      { text: '1 2 3', expected_count: -1 },
      { text: '1 2 3', expected_count: 'hello' },
      { outputs: [{ text: ' ' }] },
      { text: '[0, 356]' },
      { text: '[[1, 2], ["3"]]' },
      { text: '["1", "2"]' },
      { text: '[1, "2"]' },
      { text: '[1,2]\n["3",4]' },
      { text: '[1,2]\ninvalid' },
      { text: '{"numbers":["1","2"]}' },
      { text: '{"numbers":[1,"2"]}' },
      { text: '{"numbers":[1.2,3]}' },
      { outputs: [{ numbers: ['1', '2'] }] },
      { outputs: [{ text: '["1", "2"]' }] },
      { outputs: ['1', '2'] },
    ]) {
      const before = received.length;
      const response = await post(body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json()).ok, false);
      assert.equal(received.length, before);
    }

    const invalidJson = await fetch(`${srv.url}/api/analyze`, { method: 'POST', body: '{' });
    assert.equal(invalidJson.status, 400);

    assert.equal((await post({ text: '[1,2,3]' }, { origin: srv.url })).status, 200);
    const before = received.length;
    assert.equal((await post({ text: '[1,2,3]' }, { origin: 'https://unrelated.example' })).status, 403);
    assert.equal((await post({ text: '[1,2,3]' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal(received.length, before);
    for (const route of ['/package.json', '/src/config.mjs', '/%2e%2e/src/config.mjs', '/web/../src/config.mjs']) {
      assert.equal((await fetch(`${srv.url}${route}`)).status, 404);
    }
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Dashboard notifies connected clients about records and alerts written by a separate store', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-external-'));
  const cli = new FingerprintStore(dir);
  const srv = await startDashboardServer({
    config: await loadConfig(dir), registry: {}, store: new FingerprintStore(dir), port: 0,
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const events = await fetch(`${srv.url}/api/events`, { signal: controller.signal });
    const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value, /event: ready/);

    await cli.appendRecord({ declaredModel: 'test', verdict: 'MISMATCH_ROUTED' });
    let frames = '';
    while (!frames.includes('"resource":"alerts"') || !frames.includes('"resource":"history"')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      frames += value;
    }
    assert.match(frames, /event: store_updated/);
    const { items } = await fetch(`${srv.url}/api/history`).then(r => r.json());
    assert.equal(items[0].declaredModel, 'test');
    await reader.cancel();
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('fresh installation checks local metadata and can enroll a baseline without Codex or network access', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-setup-'));
  const config = await loadConfig(dir);
  config.backends = {
    dubias: { enabled: false }, modeltrace: { enabled: false },
    remoteHttp: { enabled: true, url: 'https://example.invalid/check?token=private-fixture' },
  };
  config.codexPath = path.join(dir, 'missing');
  config.codexHome = path.join(dir, '用户目录');
  const registry = createBackendRegistry(config);
  const store = new FingerprintStore(dir);
  const srv = await startDashboardServer({
    config, registry, store, port: 0, env: {},
    listSessionsImpl: async ({ env, includeAccount }) => {
      assert.equal(env.CODEX_HOME, config.codexHome);
      assert.equal(includeAccount, true);
      return { authStatus: 'signed_out', sessions: [] };
    },
    probeImpl: () => assert.fail('Enrollment must not submit a probe'),
  });
  const post = (endpoint, body) => fetch(srv.url + endpoint, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', origin: srv.url },
  });
  try {
    const status = await fetch(srv.url + '/api/status').then(r => r.json());
    assert.equal(status.environment.codexPath, null);
    assert.equal(status.environment.explicitPath, true);
    assert.equal(status.environment.codexHome, config.codexHome);
    assert.equal(status.environment.platform, process.platform);
    assert.equal(status.environment.configPath, path.join(dir, 'config.json'));
    assert.equal(JSON.stringify(status).includes('private-fixture'), false);
    const sessions = await fetch(srv.url + '/api/sessions').then(r => r.json());
    assert.equal(sessions.authStatus, 'signed_out');
    const crossSite = await fetch(srv.url + '/api/sessions', { headers: { origin: 'https://example.invalid' } });
    assert.equal(crossSite.status, 403);
    const numbers = Array.from({ length: 300 }, (_, i) => i + 1);
    const text = JSON.stringify([numbers, numbers]);
    const label = 'trusted-model';
    for (const input of [
      { label, text: '1 2 3' }, { label: '__proto__', text }, { label: '', text },
      { label, text: JSON.stringify([...numbers, -1]) },
      { label, text: JSON.stringify([...numbers, 356]) },
      { label, text: numbers.join(' ') + ' invalid' },
    ]) {
      assert.equal((await post('/api/baselines', input)).status, 400);
    }
    assert.equal((await registry.local.status()).available, false);
    const enrolled = await post('/api/baselines', { label, text }).then(r => r.json());
    assert.deepEqual(enrolled, { ok: true, id: label, sampleCount: 2 });
    const again = await post('/api/baselines', { label, text: numbers.join(' ') }).then(r => r.json());
    assert.equal(again.sampleCount, 3);
    const result = await post('/api/analyze', { text, declaredModel: label, backends: 'local' }).then(r => r.json());
    assert.equal(result.comparison.verdict, 'MATCH');
    assert.deepEqual(await store.readHistory(), []);
    for (const input of [{ mode: 'fork' }, { samples: 0 }, { confirmRetries: 1000 }]) {
      assert.equal((await post('/api/probe', input)).status, 400);
    }
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('desktop token protects HTML, assets, API reads, SSE and writes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-protected-'));
  const config = await loadConfig(dir);
  const store = new FingerprintStore(dir);
  const accessToken = 'temporary-test-token';
  const server = await startDashboardServer({
    config, store, registry: createBackendRegistry(config), port: 0, accessToken,
  });
  try {
    for (const endpoint of ['/', '/app.js', '/api/history', '/api/events', '/api/probe']) {
      const method = endpoint === '/api/probe' ? 'POST' : 'GET';
      for (const headers of [{}, { 'X-Codex-FP-Token': 'wrong' }]) {
        const response = await fetch(server.url + endpoint, { method, headers });
        assert.equal(response.status, 403);
        assert.doesNotMatch(await response.text(), /temporary-test-token/);
      }
    }
    const headers = { 'X-Codex-FP-Token': accessToken };
    const response = await fetch(server.url + '/', { headers });
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /temporary-test-token/);
    assert.equal((await fetch(server.url + '/api/history', { headers })).status, 200);
    const foreign = { ...headers, origin: 'https://example.invalid' };
    assert.equal((await fetch(server.url + '/api/history', { headers: foreign })).status, 403);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
