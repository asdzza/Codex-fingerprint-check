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

      const status = await fetch(`${srv.url}/api/status`).then((r) => r.json());
      assert.equal(status.ok, true);
      assert.ok(Array.isArray(status.backends));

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
    } finally {
      await srv.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
