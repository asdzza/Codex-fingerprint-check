import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { listCodexSessions } from './codex-client.mjs';
import { executeProbeCheck } from './probe-runner.mjs';
import { compareFingerprints } from './comparator.mjs';
import { parseLenientNumbers } from './prompts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

export async function startDashboardServer({
  config,
  registry,
  store,
  host = null,
  port = null,
  env = process.env,
  listSessionsImpl = listCodexSessions,
  probeImpl = executeProbeCheck,
}) {
  const listenHost = host || config.dashboardHost || '127.0.0.1';
  const listenPort = port ?? config.dashboardPort ?? 4789;
  const htmlPath = path.join(ROOT, 'web', 'index.html');
  const htmlCache = await readFile(htmlPath, 'utf8');

  const sseClients = new Set();
  const inFlightProbes = new Set();

  const broadcast = (eventName, data) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch {}
    }
  };

  const onRecord = (rec) => broadcast('record', rec);
  const onAlert = (al) => broadcast('alert', al);
  store.on('record', onRecord);
  store.on('alert', onAlert);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${listenHost}`);
      const p = url.pathname;

      if (req.method === 'GET' && p === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(htmlCache);
        return;
      }

      if (req.method === 'GET' && p === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && p === '/api/status') {
        const [backends, alerts] = await Promise.all([
          registry.statuses(env),
          store.readAlerts(),
        ]);
        const unacked = alerts.filter((a) => !a.acknowledged).length;
        sendJson(res, 200, {
          ok: true,
          dataDir: config.dataDir,
          inFlightProbes: [...inFlightProbes],
          unacknowledgedAlerts: unacked,
          backends,
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/sessions') {
        const limit = Number(url.searchParams.get('limit') || 20);
        const data = await listSessionsImpl({ limit, codexPath: config.codexPath, env });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (req.method === 'GET' && p === '/api/history') {
        const limit = Number(url.searchParams.get('limit') || 50);
        const threadId = url.searchParams.get('threadId') || null;
        const items = await store.readHistory({ limit, threadId });
        sendJson(res, 200, { ok: true, items });
        return;
      }

      if (req.method === 'GET' && p === '/api/alerts') {
        const alerts = await store.readAlerts();
        sendJson(res, 200, { ok: true, alerts });
        return;
      }

      if (req.method === 'POST' && p.startsWith('/api/alerts/') && p.endsWith('/ack')) {
        const id = decodeURIComponent(p.slice('/api/alerts/'.length, -'/ack'.length));
        const ok = await store.acknowledgeAlert(id);
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      if (req.method === 'POST' && p === '/api/backends/sync') {
        const body = await readJsonBody(req);
        const selected = Array.isArray(body.backends) ? body.backends : null;
        const results = await registry.sync(selected, env);
        const statuses = await registry.statuses(env);
        broadcast('backends_updated', statuses);
        sendJson(res, 200, { ok: true, results, statuses });
        return;
      }

      if (req.method === 'POST' && p === '/api/analyze') {
        const body = await readJsonBody(req);
        const rawOutputs = Array.isArray(body.outputs)
          ? body.outputs
          : typeof body.text === 'string'
            ? [{ text: body.text, expected_count: Number(body.expected_count || 300) }]
            : [];
        const outputs = rawOutputs.map((o) => ({
          text: String(o.text || ''),
          expected_count: Number(o.expected_count || parseLenientNumbers(String(o.text || '')).length || 300),
        })).filter((o) => o.text.trim());
        if (!outputs.length) {
          sendJson(res, 400, { ok: false, error: 'Please provide non-empty integer array text to analyze.' });
          return;
        }
        const { results } = await registry.analyzeAll(outputs, {
          selected: body.backends || 'auto',
          operatingPoint: body.operatingPoint || config.operatingPoint || 'default',
          declaredModel: body.declaredModel || null,
        }, env);
        const comparison = compareFingerprints({
          declaredModel: body.declaredModel || null,
          backendResults: results,
          samples: [],
        });
        sendJson(res, 200, { ok: true, comparison });
        return;
      }

      if (req.method === 'POST' && p === '/api/probe') {
        const body = await readJsonBody(req);
        const key = body.threadId || `fresh:${body.model || 'default'}`;
        if (inFlightProbes.has(key)) {
          sendJson(res, 409, { ok: false, error: `A probe for ${key} is already running` });
          return;
        }
        inFlightProbes.add(key);
        broadcast('probe_started', { key, mode: body.mode || (body.threadId ? 'fork' : 'fresh'), threadId: body.threadId || null });
        try {
          const record = await probeImpl({
            config,
            registry,
            store,
            mode: body.mode || (body.threadId ? 'fork' : 'fresh'),
            threadId: body.threadId || null,
            model: body.model || null,
            reasoningEffort: body.reasoningEffort || null,
            samples: body.samples || config.defaultSamples || 2,
            backends: body.backends || 'auto',
            operatingPoint: body.operatingPoint || config.operatingPoint || 'default',
            confirmRetries: body.confirmRetries ?? 0,
            env,
            onProgress: (ev) => broadcast('probe_progress', { key, ...ev }),
          });
          sendJson(res, 200, { ok: true, record });
        } finally {
          inFlightProbes.delete(key);
          broadcast('probe_finished', { key });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, resolve);
  });

  const addr = server.address();
  return {
    server,
    url: `http://${listenHost}:${addr.port}`,
    port: addr.port,
    async close() {
      store.off('record', onRecord);
      store.off('alert', onAlert);
      for (const client of sseClients) {
        try { client.end(); } catch {}
      }
      sseClients.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
