import http from 'node:http';
import os from 'node:os';
import { watchFile, unwatchFile } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { listCodexSessions, openCodexAppServer } from './codex-client.mjs';
import { resolveCodexRuntime } from './codex-runtime.mjs';
import { configPath } from './config.mjs';
import { executeProbeCheck } from './probe-runner.mjs';
import { compareFingerprints } from './comparator.mjs';
import { parseLenientNumbers } from './prompts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_ASSETS = new Map([
  ['/app.js', 'text/javascript; charset=utf-8'],
  ['/ui.js', 'text/javascript; charset=utf-8'],
  ['/setup.js', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'text/css; charset=utf-8'],
  ['/icons.svg', 'image/svg+xml'],
  ['/fingerprint.svg', 'image/svg+xml'],
  ['/fonts/plex-sans.woff2', 'font/woff2'],
  ['/fonts/plex-mono.woff2', 'font/woff2'],
  ['/fonts/noto-sc-ui.woff2', 'font/woff2'],
]);

async function inspectEnvironment(config, env) {
  const runtime = await resolveCodexRuntime(config.codexPath, env).catch(() => null);
  const codexHome = env.CODEX_HOME || config.codexHome || path.join(os.homedir(), '.codex');
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    desktop: Boolean(process.versions.electron),
    codexPath: runtime?.path || null,
    explicitPath: Boolean(config.codexPath || env.CODEX_FP_CODEX_PATH || env.CODEX_PATH),
    codexHome: path.resolve(codexHome),
    configPath: configPath(config.dataDir),
  };
}

// Endpoint URLs can contain query parameters or credentials. Only the local
// adapter needs to know the configured remote address.
function publicBackends(backends) {
  return backends.map(b => b.id === 'remote'
    ? { id: b.id, name: b.name, enabled: b.enabled, available: b.available, reason: b.reason }
    : b);
}

function requestError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function parseOfflineOutputs(body) {
  const integerArrayText = (numbers) => {
    if (!Array.isArray(numbers) || !numbers.every((value) => Number.isInteger(value))) {
      throw requestError('Each sample array must contain integers.');
    }
    return JSON.stringify(numbers);
  };
  const normalize = (item) => {
    let text;
    let expectedCount = body.expected_count;
    if (typeof item === 'string') text = item;
    else if (Array.isArray(item)) text = integerArrayText(item);
    else if (item && typeof item === 'object') {
      if (item.numbers !== undefined) integerArrayText(item.numbers);
      if (typeof item.text === 'string') text = item.text;
      else if (Array.isArray(item.numbers)) text = JSON.stringify(item.numbers);
      expectedCount = item.expected_count ?? expectedCount;
    }
    if (typeof text === 'string' && /^[\[{]/.test(text.trim())) {
      try { integerArrayText(JSON.parse(text)); }
      catch (err) {
        if (err.statusCode) throw err;
        throw requestError('Sample text must contain a valid JSON integer array.');
      }
    }
    const numbers = parseLenientNumbers(text);
    if (!numbers.length) {
      throw requestError('Each sample must contain integers in the range 1–355.');
    }
    expectedCount = Number(expectedCount ?? numbers.length);
    if (!Number.isInteger(expectedCount) || expectedCount < 1) {
      throw requestError('expected_count must be a positive integer.');
    }
    return { text, expected_count: expectedCount };
  };
  const normalizeSampleList = (items) => {
    if (!items.length) throw requestError('Please provide at least one sample to analyze.');
    if (items.some((item) => typeof item === 'number' || (typeof item === 'string' && !/[,\s\[\]]/.test(item.trim())))) {
      throw requestError('A JSON number array must contain integers, without quotes.');
    }
    return items.map(normalize);
  };

  if (Array.isArray(body.outputs)) {
    return normalizeSampleList(body.outputs);
  }
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw requestError('Please provide non-empty integer array text to analyze.');
  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // JSONL samples are kept separate to preserve multi-sample calibration.
      if (!text.includes('\n')) {
        throw requestError('Sample JSON is invalid. Provide an integer array, a sample list, or JSONL.');
      }
      try {
        return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
          const item = JSON.parse(line);
          if (!item || typeof item !== 'object') {
            throw requestError('Each JSONL line must contain a sample object or integer array.');
          }
          return normalize(item);
        });
      } catch (err) {
        if (err.statusCode) throw err;
        throw requestError('Each JSONL line must contain a valid sample object or integer array.');
      }
    }
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'number')) {
      return [normalize(parsed)];
    }
    if (Array.isArray(parsed)) {
      return normalizeSampleList(parsed);
    }
    return [normalize(parsed)];
  }
  return [normalize(text)];
}

function baselineSamples(body) {
  const outputs = parseOfflineOutputs(body);
  return outputs.map(({ text }) => {
    // Do not silently strip negative signs, prose or out-of-range numbers
    // when material will become a permanent reference.
    const values = text.trim().startsWith('[')
      ? JSON.parse(text)
      : text.trim().split(/[\s,，;；]+/).filter(Boolean).map(token => /^\d+$/.test(token) ? Number(token) : NaN);
    if (values.length < 80 || !values.every(n => Number.isInteger(n) && n >= 1 && n <= 355)) {
      throw requestError('每组基线样本至少要有 80 个 1–355 范围内的整数。');
    }
    return { numbers: values };
  });
}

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
    if (total > maxBytes) throw requestError('Request body too large', 413);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  let parsed;
  try { parsed = raw ? JSON.parse(raw) : {}; }
  catch { throw requestError('Request body must contain valid JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw requestError('Request body must be a JSON object.');
  }
  return parsed;
}

export async function startDashboardServer({
  config,
  registry,
  store,
  host = null,
  port = null,
  accessToken = null,
  env = process.env,
  listSessionsImpl = listCodexSessions,
  probeImpl = executeProbeCheck,
}) {
  const listenHost = host || config.dashboardHost || '127.0.0.1';
  const lifetime = new AbortController();
  const connect = options => openCodexAppServer({ ...options, signal: lifetime.signal });
  const listenPort = port ?? config.dashboardPort ?? 4789;
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  if (!env.CODEX_HOME && config.codexHome) env = { ...env, CODEX_HOME: config.codexHome };
  const htmlPath = path.join(ROOT, 'web', 'index.html');
  const htmlCache = await readFile(htmlPath, 'utf8');

  const sseClients = new Set();
  const inFlightProbes = new Set();
  let enrolling = false;

  const broadcast = (eventName, data) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch {}
    }
  };

  const onRecord = (rec) => broadcast('record', rec);
  const onAlert = (al) => broadcast('alert', al);
  const onAlertAck = (al) => broadcast('alert_ack', al);

  // CLI probes and watch processes have separate store instances. Watch file
  // metadata while a browser is connected, including first writes and renames.
  const files = [
    ['history', store.historyPath], ['alerts', store.alertsPath],
  ].filter(([, file]) => file).map(([resource, file]) => ({
    file,
    changed(current, previous) {
      if (current.mtimeMs !== previous.mtimeMs || current.ino !== previous.ino || current.size !== previous.size) {
        broadcast('store_updated', { resource });
      }
    },
  }));
  const stopWatching = () => {
    for (const { file, changed } of files) unwatchFile(file, changed);
  };

  const server = http.createServer(async (req, res) => {
    try {
      // The desktop session supplies this header only for its private origin.
      // It never appears in a URL, in the renderer or on the command line.
      if (accessToken && req.headers['x-codex-fp-token'] !== accessToken) {
        sendJson(res, 403, { ok: false, error: 'Open this page in Codex Fingerprint.' });
        return;
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const p = url.pathname;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      const hostName = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
      if (localHosts.has(listenHost) && !localHosts.has(hostName)) {
        sendJson(res, 403, { ok: false, error: 'Open the dashboard via localhost or the loopback address.' });
        return;
      }
      if (p.startsWith('/api/')) {
        const origin = req.headers.origin;
        if ((origin && origin !== `http://${req.headers.host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
          sendJson(res, 403, { ok: false, error: 'Cross-origin requests are not allowed.' });
          return;
        }
      }

      if (req.method === 'GET' && p === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(htmlCache);
        return;
      }

      if (req.method === 'GET' && WEB_ASSETS.has(p)) {
        let asset;
        try { asset = await readFile(path.join(ROOT, 'web', p.slice(1))); }
        catch (err) {
          if (err.code !== 'ENOENT') throw err;
          sendJson(res, 404, { ok: false, error: 'Not found' });
          return;
        }
        res.writeHead(200, {
          'content-type': WEB_ASSETS.get(p),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(asset);
        return;
      }

      if (req.method === 'GET' && p === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`);
        if (!sseClients.size) {
          for (const { file, changed } of files) watchFile(file, { interval: 1500, persistent: false }, changed);
        }
        sseClients.add(res);
        res.once('close', () => {
          if (sseClients.delete(res) && !sseClients.size) stopWatching();
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/status') {
        const [backends, alerts, environment] = await Promise.all([
          registry.statuses(env),
          store.readAlerts(),
          inspectEnvironment(config, env),
        ]);
        const unacked = alerts.filter((a) => !a.acknowledged).length;
        sendJson(res, 200, {
          ok: true,
          dataDir: config.dataDir,
          environment,
          inFlightProbes: [...inFlightProbes],
          unacknowledgedAlerts: unacked,
          backends: publicBackends(backends),
          defaults: {
            defaultSamples: config.defaultSamples ?? 2,
            confirmRetries: config.confirmRetries ?? 1,
            operatingPoint: config.operatingPoint || 'default',
          },
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/sessions') {
        const limit = Number(url.searchParams.get('limit') || 20);
        const data = await listSessionsImpl({ limit, codexPath: config.codexPath, includeAccount: true, env, connect });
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
        const statuses = publicBackends(await registry.statuses(env));
        broadcast('backends_updated', statuses);
        sendJson(res, 200, { ok: true, results, statuses });
        return;
      }

      if (req.method === 'POST' && p === '/api/baselines') {
        if (!registry.local?.enabled) throw requestError('本地基线库未启用。');
        const body = await readJsonBody(req);
        const label = typeof body.label === 'string' ? body.label.trim() : '';
        if (!label || label.length > 120 || /[\u0000-\u001f]/.test(label) || Object.hasOwn(Object.prototype, label)) {
          throw requestError('请输入有效的模型标识。');
        }
        if (enrolling) throw requestError('正在导入其他样本，请稍后重试。', 409);
        const outputs = baselineSamples(body);
        enrolling = true;
        try {
          const entry = await registry.local.enroll({ label, outputs });
          broadcast('baseline_added', { id: entry.id });
          sendJson(res, 200, { ok: true, id: entry.id, sampleCount: entry.sampleCount });
        } finally {
          enrolling = false;
        }
        return;
      }

      if (req.method === 'POST' && p === '/api/analyze') {
        const body = await readJsonBody(req);
        const outputs = parseOfflineOutputs(body);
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
        sendJson(res, 200, {
          ok: true,
          comparison,
          sampleCount: outputs.length,
          numberCount: outputs.reduce((sum, output) => sum + parseLenientNumbers(output.text).length, 0),
        });
        return;
      }

      if (req.method === 'POST' && p === '/api/probe') {
        const body = await readJsonBody(req);
        if (body.mode != null && !['fork', 'fresh'].includes(body.mode)) {
          throw requestError('请选择会话分叉或独立会话。');
        }
        if (body.mode === 'fork' && !body.threadId) throw requestError('请选择要核验的会话。');
        if (body.samples != null && (!Number.isInteger(body.samples) || body.samples < 1 || body.samples > 3)) {
          throw requestError('请选择 1–3 组样本。');
        }
        if (body.confirmRetries != null && ![0, 1, 2].includes(body.confirmRetries)) {
          throw requestError('异常复测次数应为 0–2。');
        }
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
            connect,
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
      sendJson(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, resolve);
  });

  store.on('record', onRecord);
  store.on('alert', onAlert);
  store.on('alert_ack', onAlertAck);
  const addr = server.address();
  return {
    server,
    url: `http://${listenHost === '::1' ? '[::1]' : listenHost}:${addr.port}`,
    port: addr.port,
    async close() {
      lifetime.abort();
      store.off('record', onRecord);
      store.off('alert', onAlert);
      store.off('alert_ack', onAlertAck);
      stopWatching();
      for (const client of sseClients) {
        try { client.end(); } catch {}
      }
      sseClients.clear();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
