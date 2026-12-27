import test from 'node:test';
import assert from 'node:assert/strict';
import { esc, percent, probability, badge, dateText, report, sessionTable } from '../web/ui.js';

test('percent preserves zero and distinguishes unavailable and boundary probabilities', () => {
  assert.equal(percent(0), '0.0%');
  assert.equal(percent(0.921), '92.1%');
  assert.equal(percent(1), '100.0%');
  assert.equal(percent(0.00001), '<0.1%');
  assert.equal(percent(0.99999), '>99.9%');
  for (const invalid of [null, undefined, NaN, Infinity, -0.01, 1.01, '0.9']) {
    assert.equal(percent(invalid), '—');
  }
});

test('probability excludes failure and conflicting verdicts without discarding a real zero', () => {
  const result = { verdict: 'MATCH', predictedModel: 'model-a', confidence: 0.9 };
  assert.equal(probability(result), 0.9);
  assert.equal(probability({ ...result, confidence: 0 }), 0);
  for (const verdict of ['CONFLICT', 'PROBE_FAILED', 'NO_BACKEND']) {
    assert.equal(probability({ ...result, verdict }), null);
  }
  assert.equal(probability({ ...result, predictedModel: null }), null);
  // A candidate on an abstained result remains useful, with its verdict retained.
  assert.equal(probability({ ...result, verdict: 'INCONCLUSIVE' }), 0.9);
});

test('escaping covers text and quoted attributes, including unknown verdicts', () => {
  const unsafe = `<img src=x onerror="alert('x')">&`;
  assert.equal(esc(unsafe), '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(0), '0');
  const rendered = badge(unsafe);
  assert.ok(rendered.includes(esc(unsafe)));
  assert.ok(!rendered.includes('<img'));
  assert.ok(!rendered.includes('onerror="'));
});

test('badge represents all backend verdicts and distinguishes a confirmed mismatch', () => {
  for (const verdict of ['MATCH', 'MISMATCH_ROUTED', 'UNREGISTERED_MODEL', 'INCONCLUSIVE', 'CONFLICT', 'PROBE_FAILED', 'NO_BACKEND', 'ATTRIBUTED']) {
    assert.ok(badge(verdict).includes(`title="${verdict}"`));
  }
  assert.notEqual(badge('MISMATCH_ROUTED', true), badge('MISMATCH_ROUTED', false));
  assert.doesNotThrow(() => badge(null));
});

test('dateText handles Unix seconds, milliseconds, ISO dates and missing data consistently', () => {
  const instant = new Date('2025-04-07T08:09:10.000Z');
  const expected = `${instant.getFullYear()}-${String(instant.getMonth() + 1).padStart(2, '0')}-${String(instant.getDate()).padStart(2, '0')} ${String(instant.getHours()).padStart(2, '0')}:${String(instant.getMinutes()).padStart(2, '0')}:${String(instant.getSeconds()).padStart(2, '0')}`;
  assert.equal(dateText(instant.toISOString(), true), expected);
  assert.equal(dateText(instant.getTime(), true), expected);
  assert.equal(dateText(instant.getTime() / 1000, true), expected);
  for (const missing of [null, undefined, 'invalid-date']) assert.equal(dateText(missing), '—');
});

test('report renders stored and offline candidate structures with the same evidence', () => {
  const candidate = { model: 'candidate-specific', probability: 0.8123 };
  const backend = { backendId: 'local', backendName: 'Local', status: 'MATCH', unknownProbability: 0.031 };
  const base = { verdict: 'MATCH', declaredModel: 'declared-specific', predictedModel: candidate.model };
  const stored = report({ ...base, perBackend: [{ ...backend, candidates: [candidate] }] });
  const offline = report({ ...base, effectiveMode: 'offline', sampleCount: 3, numberCount: 907, perBackend: [{ ...backend, analysis: { candidates: [candidate] } }] });
  for (const rendered of [stored, offline]) {
    assert.ok(rendered.includes('candidate-specific'));
    assert.ok(rendered.includes('81.2%'));
    assert.ok(rendered.includes('3.1%'));
  }
  assert.match(offline, /<strong>907<\/strong>/);
  assert.match(offline, /<strong>3<\/strong>/);
  assert.doesNotThrow(() => report({ verdict: 'PROBE_FAILED' }));
  const scoreOnly = report({ ...base, perBackend: [{ ...backend, candidates: [{ model: 'score-only', score: 2.75 }] }] });
  assert.ok(scoreOnly.includes('2.75'));
  assert.ok(!scoreOnly.includes('275.0%'));
});

test('report and sessions escape data across text, attributes and action identifiers', () => {
  const unsafe = `\"><script>alert('x')</script><img onerror="boom">`;
  const rendered = report({
    verdict: 'INCONCLUSIVE', declaredModel: unsafe, predictedModel: unsafe,
    summary: unsafe, recommendation: unsafe,
    declared: { threadName: unsafe, cwd: unsafe },
    perBackend: [{ backendId: unsafe, status: unsafe, note: unsafe, candidates: [{ model: unsafe, probability: 0.9 }] }],
    probeErrors: [{ message: unsafe }],
    skippedBackends: [{ backendId: unsafe, error: unsafe }],
  });
  const sessions = sessionTable([{ id: unsafe, name: unsafe, model: unsafe, cwd: unsafe }], new Set());
  for (const html of [rendered, sessions]) {
    assert.ok(html.includes(esc(unsafe)));
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('onerror="'));
  }
});

test('local setup distinguishes missing CLI, signed-out, empty sessions and missing banks', async () => {
  const { readiness, setupPage } = await import('../web/setup.js');
  const state = {
    banks: [], sessions: [], errors: { sessions: '<em>sample</em>' }, config: {},
    environment: { platform: 'win32', codexHome: 'C:\\用户\\<home>' },
  };
  assert.equal(readiness(state), 'missing');
  assert.doesNotMatch(setupPage(state), /<em>|<home>/);
  state.environment.codexPath = 'C:\\Tools\\codex.exe';
  assert.equal(readiness(state), 'disconnected');
  assert.match(setupPage(state), /PowerShell/);
  delete state.errors.sessions;
  state.authStatus = 'signed_out';
  assert.equal(readiness(state), 'login');
  assert.match(setupPage(state), /codex login/);
  state.authStatus = 'not_required';
  assert.equal(readiness(state), 'banks');
  state.banks = [{ id: 'local', available: true }];
  assert.equal(readiness(state), 'ready');
  assert.match(setupPage(state), /独立会话/);
});
