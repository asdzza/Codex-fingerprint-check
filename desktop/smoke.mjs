import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { listCodexSessions, openCodexAppServer } from '../src/codex-client.mjs';

async function waitFor(window, expression, timeout = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The desktop page did not become ready: ' + expression);
}

/** Runs against the packaged window with an isolated account-free data folder. */
export async function runDesktopSmoke({ window, session, url, directory }) {
  const sdk = await import('lmfpd-sdk');
  assert.equal(typeof sdk.loadDetector, 'function', 'The installed app must contain the optional fingerprint SDK');
  const mock = path.join(directory, 'mock Codex 程序.mjs');
  await writeFile(mock, `import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
assert.equal(process.execPath, process.env.CODEX_FP_SMOKE_EXECUTABLE);
assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1');
assert.deepEqual(process.argv.slice(2), ['app-server']);
const lines = createInterface({input: process.stdin});
lines.on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = message.method === 'initialize' ? { userAgent: 'bundled-node-smoke' }
    : message.method === 'thread/list' ? { data: [] }
    : message.method === 'account/read' ? { account: null, requiresOpenaiAuth: false }
    : { config: { model: 'desktop-smoke-model' } };
  process.stdout.write(JSON.stringify({id: message.id, result}) + '\\n');
});
`);
  const childTimeout = new AbortController();
  const timer = setTimeout(() => childTimeout.abort(), 10000);
  try {
    const metadata = await listCodexSessions({
      codexPath: mock,
      env: { ...process.env, PATH: '', CODEX_FP_SMOKE_EXECUTABLE: process.execPath, CODEX_HOME: path.join(directory, 'empty-codex-home') },
      includeAccount: true,
      connect: options => openCodexAppServer({ ...options, signal: childTimeout.signal }),
    });
    assert.equal(metadata.userAgent, 'bundled-node-smoke');
    assert.equal(metadata.defaultConfig.model, 'desktop-smoke-model');
    assert.equal(metadata.authStatus, 'not_required');
  } finally { clearTimeout(timer); }
  const denied = await fetch(url + '/api/status');
  assert.ok([401, 403].includes(denied.status), 'An ordinary loopback request must be denied');
  const deniedPage = await fetch(url + '/');
  assert.ok([401, 403].includes(deniedPage.status), 'The document must require the desktop credential too');
  await waitFor(window, "document.querySelector('#nav a') && document.querySelector('#page .card')");
  const isolated = await window.webContents.executeJavaScript("({ node: typeof process === 'undefined' && typeof require === 'undefined', fonts: [...document.fonts].every(font => font.status !== 'error') })");
  assert.equal(isolated.node, true, 'Node APIs must not be exposed to the page');
  assert.equal(isolated.fonts, true);
  assert.equal(await window.webContents.executeJavaScript("fetch('https://desktop-smoke.invalid/').then(() => false, () => true)"), true, 'External renderer requests must be blocked');
  const status = await window.webContents.executeJavaScript("fetch('/api/status').then(r => r.json())");
  assert.equal(status.ok, true, 'The desktop session must authenticate local requests');
  assert.equal(status.environment.platform, process.platform);
  assert.ok(status.backends.every(b => b.id === 'local' || !b.available));
  const samples = JSON.stringify(Array.from({ length: 300 }, (_, i) => 1 + ((i * 37) % 355)));
  const enrolled = await window.webContents.executeJavaScript(`fetch('/api/baselines', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({label: 'desktop-smoke-model', text: ${JSON.stringify(samples)}})
  }).then(r => r.json())`);
  assert.equal(enrolled.ok, true, 'The packaged backend must enroll a local baseline');
  const analyzed = await window.webContents.executeJavaScript(`fetch('/api/analyze', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({declaredModel: 'desktop-smoke-model', text: ${JSON.stringify(samples)}, backends: ['local']})
  }).then(r => r.json())`);
  assert.equal(analyzed.ok, true);
  assert.equal(analyzed.comparison.verdict, 'MATCH');
  await window.webContents.executeJavaScript("location.hash = '#offline'");
  await waitFor(window, "document.querySelector('#offline select[name=backends] option[value=local]')");
  await window.webContents.executeJavaScript(`(() => {
    const form = document.querySelector('#offline');
    form.elements.declaredModel.value = 'desktop-smoke-model';
    form.elements.backends.value = 'local';
    form.querySelector('textarea').value = ${JSON.stringify(samples)};
    form.requestSubmit();
  })()`);
  await waitFor(window, "document.querySelector('#offline-result .report') && document.querySelector('[data-action=export-offline]')");
  assert.match(await window.webContents.executeJavaScript("document.querySelector('#offline-result').textContent"), /指纹匹配/);
  const saved = new Promise((resolve, reject) => {
    session.once('will-download', (_event, item) => {
      item.once('done', (_done, state) => state === 'completed' ? resolve(item.getSavePath()) : reject(new Error('JSON export ' + state)));
    });
  });
  await window.webContents.executeJavaScript("document.querySelector('[data-action=export-offline]').click()", true);
  const exported = JSON.parse(await readFile(await saved, 'utf8'));
  assert.equal(exported.verdict, 'MATCH');
  await window.webContents.executeJavaScript("location.hash = '#setup'");
  await waitFor(window, "document.querySelector('.setup-grid') && document.querySelector('.setup-heading h2')?.textContent === '未找到 Codex CLI'");
  // The clipboard button is exercised using Chromium's normal browser API.
  window.focus();
  window.webContents.focus();
  const copied = await window.webContents.executeJavaScript("navigator.clipboard.writeText('codex-fingerprint-desktop-smoke').then(() => true)", true);
  assert.equal(copied, true);
  const rendered = await window.webContents.executeJavaScript("({width: innerWidth, scrollWidth: document.documentElement.scrollWidth})");
  assert.ok(rendered.scrollWidth <= rendered.width);
  return { loaded: true, protected: true, bundledNode: true, sdk: true, offline: 'MATCH', exported: true, clipboard: true };
}
