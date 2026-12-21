import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { LocalBaselineBackend } from '../src/backends/local-baseline.mjs';
import { DubiasBackend } from '../src/backends/dubias.mjs';
import { ModelTraceBackend } from '../src/backends/modeltrace.mjs';
import { RemoteHttpBackend } from '../src/backends/remote-http.mjs';
import { compareFingerprints, canonicalizeModelId, modelsMatch } from '../src/comparator.mjs';

function makeBiasedSample(n, mode, seed = 1) {
  // Creates clearly distinct distributions in [1, 355]
  const out = [];
  let x = seed;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    if (mode === 'low_odd') {
      const base = (x % 90) * 2 + 1; // odd numbers in [1, 179]
      out.push(base);
    } else if (mode === 'high_even') {
      const base = 180 + (x % 85) * 2; // even numbers in [180, 348]
      out.push(base);
    } else {
      out.push((x % 355) + 1);
    }
  }
  return out;
}

test('model alias canonicalization handles dates, provider prefixes, and claude dots', () => {
  assert.equal(canonicalizeModelId('openai/gpt-6.3-astra-2026-12-01'), 'gpt-6.3-astra');
  assert.equal(canonicalizeModelId('claude-sonnet-4.6'), 'claude-sonnet-4-6');
  assert.equal(modelsMatch('claude-haiku-4-5-20251001', 'claude-haiku-4.5'), true);
  assert.equal(modelsMatch('gpt-6.0-astra', 'gpt-6-astra'), true);
});

test('LocalBaselineBackend enrolls baselines, matches same model, and catches routed swap', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-local-'));
  try {
    const backend = new LocalBaselineBackend({ dataDir: dir });
    await backend.enroll({
      label: 'gpt-6.3-astra',
      outputs: [
        { numbers: makeBiasedSample(300, 'low_odd', 11) },
        { numbers: makeBiasedSample(300, 'low_odd', 22) },
      ],
    });
    await backend.enroll({
      label: 'gpt-5.6-luna',
      outputs: [
        { numbers: makeBiasedSample(300, 'high_even', 33) },
        { numbers: makeBiasedSample(300, 'high_even', 44) },
      ],
    });

    const okSample = [{ text: JSON.stringify(makeBiasedSample(300, 'low_odd', 99)), expected_count: 300 }];
    const okAnalysis = await backend.analyze(okSample);
    assert.equal(okAnalysis.decision, 'accept');
    assert.equal(okAnalysis.acceptedModel, 'gpt-6.3-astra');

    const okVerdict = compareFingerprints({
      declaredModel: 'gpt-6.3-astra',
      backendResults: [{ backendId: 'local', ok: true, analysis: okAnalysis }],
    });
    assert.equal(okVerdict.verdict, 'MATCH');

    const swappedSample = [{ text: JSON.stringify(makeBiasedSample(300, 'high_even', 77)), expected_count: 300 }];
    const swapAnalysis = await backend.analyze(swappedSample);
    assert.equal(swapAnalysis.decision, 'accept');
    assert.equal(swapAnalysis.acceptedModel, 'gpt-5.6-luna');

    const swapVerdict = compareFingerprints({
      declaredModel: 'gpt-6.3-astra',
      backendResults: [{ backendId: 'local', ok: true, analysis: swapAnalysis }],
    });
    assert.equal(swapVerdict.verdict, 'MISMATCH_ROUTED');
    assert.equal(swapVerdict.predictedModel, 'gpt-5.6-luna');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DubiasBackend normalizes mocked Node SDK and Python bridge responses', async () => {
  const nodeBackend = new DubiasBackend({
    _nodeSdkLoader: async () => ({
      async loadDetector() {
        return {
          models: ['gpt-6.3-astra', 'gpt-5.6-luna'],
          analyze() {
            return {
              decision: 'accept',
              prediction: 'gpt-6.3-astra',
              probability: 0.94,
              unknown_probability: 0.03,
              supported_models: ['gpt-6.3-astra', 'gpt-5.6-luna'],
              results: [
                { model: 'gpt-6.3-astra', probability: 0.94, family: 'gpt' },
                { model: 'gpt-5.6-luna', probability: 0.03, family: 'gpt' },
              ],
            };
          },
        };
      },
    }),
  });
  const st = await nodeBackend.status();
  assert.equal(st.available, true);
  assert.equal(st.source, 'node:lmfpd-sdk');

  const analysis = await nodeBackend.analyze([{ text: '[1,2,3]', expected_count: 300 }]);
  assert.equal(analysis.decision, 'accept');
  assert.equal(analysis.acceptedModel, 'gpt-6.3-astra');
  assert.equal(analysis.topProbability, 0.94);

  const pyBackend = new DubiasBackend({
    prefer: 'python',
    _nodeSdkLoader: async () => null,
    _pythonExec: async (cmd) => {
      if (cmd === 'status') return { available: true, version: '0.4.0' };
      if (cmd === 'analyze') {
        return {
          ok: true,
          analysis: {
            decision: 'scored',
            prediction: 'gpt-6.3-astra',
            probability: 0.995,
            probability_status: 'reference_calibrated',
            evidence: { insufficient: true, label: 'reference-calibrated', reason: 'closed-set', threshold: null },
            results: [
              { model: 'gpt-6.3-astra', probability: 0.995, family: 'gpt' },
              { model: 'gpt-6.2-astra', probability: 0.0046, family: 'gpt' },
            ],
          },
        };
      }
      return { ok: true };
    },
  });
  const pyAnalysis = await pyBackend.analyze([{ text: '[1,2,3]', expected_count: 300 }]);
  assert.equal(pyAnalysis.decision, 'accept');
  assert.equal(pyAnalysis.acceptedModel, 'gpt-6.3-astra');
  assert.equal(pyAnalysis.source, 'python:lmfpd');
});

test('RemoteHttpBackend posts samples and parses remote repository verdict', async () => {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.outputs.length, 1);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        decision: 'accept',
        prediction: 'gpt-6.2-sol',
        probability: 0.88,
        results: [{ model: 'gpt-6.2-sol', probability: 0.88, family: 'gpt' }],
      }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/verify`;
    const remote = new RemoteHttpBackend({ enabled: true, url });
    const res = await remote.analyze([{ text: '[10,20,30]', expected_count: 300 }], { declaredModel: 'gpt-6.2-sol' });
    assert.equal(res.acceptedModel, 'gpt-6.2-sol');
    assert.equal(res.decision, 'accept');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('comparator distinguishes UNREGISTERED_MODEL from cross-family MISMATCH_ROUTED', () => {
  // Declared gpt-6.3-astra is NOT in bank; bank returns same-family neighbor -> UNREGISTERED_MODEL
  const sameFamily = compareFingerprints({
    declaredModel: 'gpt-6.3-astra',
    backendResults: [{
      backendId: 'modeltrace',
      ok: true,
      analysis: {
        backendId: 'modeltrace',
        backendName: 'ModelTrace',
        supportedModels: ['gpt-6.2-astra', 'claude-sonnet-4-6'],
        decision: 'accept',
        acceptedModel: 'gpt-6.2-astra',
        topCandidate: 'gpt-6.2-astra',
        topProbability: 0.72,
        unknownProbability: 0.15,
        familyPrediction: 'gpt',
      },
    }],
  });
  assert.equal(sameFamily.verdict, 'UNREGISTERED_MODEL');

  // Declared gpt-6.3-astra is NOT in bank, BUT output strongly matches Claude -> MISMATCH_ROUTED!
  const crossFamily = compareFingerprints({
    declaredModel: 'gpt-6.3-astra',
    backendResults: [{
      backendId: 'modeltrace',
      ok: true,
      analysis: {
        backendId: 'modeltrace',
        backendName: 'ModelTrace',
        supportedModels: ['gpt-6.2-astra', 'claude-sonnet-4-6'],
        decision: 'accept',
        acceptedModel: 'claude-sonnet-4-6',
        topCandidate: 'claude-sonnet-4-6',
        topProbability: 0.96,
        unknownProbability: 0.01,
        familyPrediction: 'claude',
      },
    }],
  });
  assert.equal(crossFamily.verdict, 'MISMATCH_ROUTED');
});

test('ModelTraceBackend loads discovered local bank and executes v6 scorer', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fp-mt-'));
  try {
    const mt = new ModelTraceBackend({ dataDir: dir });
    const st = await mt.status();
    if (!st.available) return; // Skip cleanly if host has no local ModelTrace bank cached
    assert.ok(st.modelCount >= 10);
    const sample = JSON.stringify(makeBiasedSample(300, 'uniform', 123));
    const res = await mt.analyze([{ text: sample, expected_count: 300 }]);
    assert.equal(res.backendId, 'modeltrace');
    assert.ok(Array.isArray(res.candidates) && res.candidates.length > 0);
    assert.ok(res.unknownProbability >= 0 && res.unknownProbability <= 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
