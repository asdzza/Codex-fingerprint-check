import { inferFamily } from './backends/local-baseline.mjs';

const CLOSE_SIBLING_PAIRS = [
  ['gpt-6.1-sol', 'gpt-6-astra'],
];

export function canonicalizeModelId(name) {
  if (!name || typeof name !== 'string') return '';
  let s = name.trim().toLowerCase();
  // Strip provider prefix like "openai/gpt-6-astra" or "anthropic/claude-..."
  if (s.includes('/')) s = s.split('/').pop();
  // Normalize dots vs hyphens in Claude version numbers (e.g. claude-sonnet-4.6 -> claude-sonnet-4-6)
  if (s.startsWith('claude-')) {
    s = s.replace(/(\d)\.(\d)/g, '$1-$2');
  }
  // Strip trailing date stamp like -20251001 or -2026-11-25
  s = s.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '');
  // Normalize gpt-6.0 -> gpt-6
  s = s.replace(/^gpt-(\d+)\.0(?=-|$)/, 'gpt-$1');
  return s;
}

export function modelsMatch(a, b) {
  const ca = canonicalizeModelId(a);
  const cb = canonicalizeModelId(b);
  if (!ca || !cb) return false;
  return ca === cb;
}

export function isModelRegistered(declaredModel, supportedModels = []) {
  if (!declaredModel || !Array.isArray(supportedModels) || !supportedModels.length) return null;
  return supportedModels.some((m) => modelsMatch(declaredModel, m));
}

function isKnownCloseSibling(a, b) {
  const ca = canonicalizeModelId(a);
  const cb = canonicalizeModelId(b);
  return CLOSE_SIBLING_PAIRS.some(([x, y]) => (ca === x && cb === y) || (ca === y && cb === x));
}

export function evaluateBackendVerdict(declaredModel, analysis) {
  const registered = isModelRegistered(declaredModel, analysis.supportedModels);
  const declaredFamily = inferFamily(declaredModel);
  const predictedId = analysis.acceptedModel || analysis.topCandidate;
  const predictedFamily = analysis.familyPrediction || inferFamily(predictedId);

  if (!declaredModel) {
    return {
      backendId: analysis.backendId,
      backendName: analysis.backendName,
      status: analysis.decision === 'accept' ? 'ATTRIBUTED' : 'INCONCLUSIVE',
      registered: null,
      declaredModel: null,
      acceptedModel: analysis.acceptedModel,
      topCandidate: analysis.topCandidate,
      topProbability: analysis.topProbability,
      unknownProbability: analysis.unknownProbability,
      note: analysis.decision === 'accept'
        ? `Attributed to ${analysis.acceptedModel} (${(analysis.topProbability * 100).toFixed(1)}%)`
        : `Abstained (${analysis.rejectReason || 'below threshold'}); top candidate ${analysis.topCandidate}`,
    };
  }

  if (analysis.decision === 'accept' && analysis.acceptedModel) {
    if (modelsMatch(declaredModel, analysis.acceptedModel)) {
      return {
        backendId: analysis.backendId,
        backendName: analysis.backendName,
        status: 'MATCH',
        registered: registered ?? true,
        declaredModel,
        acceptedModel: analysis.acceptedModel,
        topCandidate: analysis.topCandidate,
        topProbability: analysis.topProbability,
        unknownProbability: analysis.unknownProbability,
        note: `Fingerprint matches declared model ${declaredModel} (${(analysis.topProbability * 100).toFixed(1)}%)`,
      };
    }

    const crossFamily = declaredFamily !== 'unknown' && predictedFamily !== 'unknown' && declaredFamily !== predictedFamily;
    const closeSibling = isKnownCloseSibling(declaredModel, analysis.acceptedModel);

    // If declared model is NOT registered in this bank and prediction is same family,
    // treat as UNREGISTERED_MODEL rather than false-positive mismatch.
    if (registered === false && !crossFamily) {
      return {
        backendId: analysis.backendId,
        backendName: analysis.backendName,
        status: 'UNREGISTERED_MODEL',
        registered: false,
        declaredModel,
        acceptedModel: analysis.acceptedModel,
        topCandidate: analysis.topCandidate,
        topProbability: analysis.topProbability,
        unknownProbability: analysis.unknownProbability,
        note: `Declared model "${declaredModel}" is not in ${analysis.backendId} bank; closest same-family match is ${analysis.acceptedModel} (${(analysis.topProbability * 100).toFixed(1)}%)`,
      };
    }

    return {
      backendId: analysis.backendId,
      backendName: analysis.backendName,
      status: 'MISMATCH_ROUTED',
      registered,
      crossFamily,
      closeSibling,
      declaredModel,
      acceptedModel: analysis.acceptedModel,
      topCandidate: analysis.topCandidate,
      topProbability: analysis.topProbability,
      unknownProbability: analysis.unknownProbability,
      note: closeSibling
        ? `Predicted ${analysis.acceptedModel} instead of ${declaredModel} (note: known close-distribution sibling pair; confirm with retries)`
        : crossFamily
          ? `CROSS-FAMILY ROUTING MISMATCH: declared ${declaredModel} (${declaredFamily}), fingerprint strongly matches ${analysis.acceptedModel} (${predictedFamily}, ${(analysis.topProbability * 100).toFixed(1)}%)`
          : `Declared ${declaredModel}, but fingerprint matched ${analysis.acceptedModel} (${(analysis.topProbability * 100).toFixed(1)}%)`,
    };
  }

  // Backend abstained / rejected
  if (registered === false) {
    return {
      backendId: analysis.backendId,
      backendName: analysis.backendName,
      status: 'UNREGISTERED_MODEL',
      registered: false,
      declaredModel,
      acceptedModel: null,
      topCandidate: analysis.topCandidate,
      topProbability: analysis.topProbability,
      unknownProbability: analysis.unknownProbability,
      note: `Declared model "${declaredModel}" is not registered in ${analysis.backendId} bank (p(unknown)=${(analysis.unknownProbability * 100).toFixed(1)}%)`,
    };
  }

  return {
    backendId: analysis.backendId,
    backendName: analysis.backendName,
    status: 'INCONCLUSIVE',
    registered,
    declaredModel,
    acceptedModel: null,
    topCandidate: analysis.topCandidate,
    topProbability: analysis.topProbability,
    unknownProbability: analysis.unknownProbability,
    note: `Abstained (${analysis.rejectReason || 'below_threshold'}); top candidate ${analysis.topCandidate} (${(analysis.topProbability * 100).toFixed(1)}%), p(unknown)=${(analysis.unknownProbability * 100).toFixed(1)}%`,
  };
}

export function summarizeTelemetry(samples = []) {
  if (!samples.length) {
    return { sampleCount: 0, avgDurationMs: null, avgTtftMs: null, cacheHitRate: null, totalInputTokens: null, totalCachedInputTokens: null, totalOutputTokens: null };
  }
  const durations = samples.map((s) => s.durationMs).filter((x) => typeof x === 'number');
  const ttfts = samples.map((s) => s.ttftMs).filter((x) => typeof x === 'number');
  const cacheFlags = samples.map((s) => s.cacheHit).filter((x) => typeof x === 'boolean');
  const inputs = samples.map((s) => s.usage?.inputTokens).filter((x) => typeof x === 'number');
  const cached = samples.map((s) => s.usage?.cachedInputTokens).filter((x) => typeof x === 'number');
  const outputs = samples.map((s) => s.usage?.outputTokens).filter((x) => typeof x === 'number');

  const avg = (arr) => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null);
  const sum = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) : null);

  return {
    sampleCount: samples.length,
    avgDurationMs: avg(durations),
    avgTtftMs: avg(ttfts),
    cacheHitRate: cacheFlags.length ? Number((cacheFlags.filter(Boolean).length / cacheFlags.length).toFixed(2)) : null,
    totalInputTokens: sum(inputs),
    totalCachedInputTokens: sum(cached),
    totalOutputTokens: sum(outputs),
  };
}

/**
 * Combines individual backend analyses into a single ensemble verdict.
 */
export function compareFingerprints({ declaredModel = null, backendResults = [], samples = [] }) {
  const active = backendResults.filter((r) => r.ok && r.analysis);
  const perBackend = active.map((r) => ({
    ...evaluateBackendVerdict(declaredModel, r.analysis),
    analysis: r.analysis,
  }));

  const telemetry = summarizeTelemetry(samples);

  if (!perBackend.length) {
    return {
      verdict: 'NO_BACKEND',
      severity: 'warn',
      declaredModel,
      predictedModel: null,
      confidence: 0,
      summary: 'No fingerprint backend was available to score the collected samples.',
      recommendation: 'Run `codex-fp backends sync` or install `lmfpd-sdk` / `pip install lmfpd`, or enroll a local baseline with `codex-fp enroll`.',
      perBackend: [],
      skippedBackends: backendResults.filter((r) => !r.ok),
      telemetry,
    };
  }

  const matches = perBackend.filter((v) => v.status === 'MATCH');
  const mismatches = perBackend.filter((v) => v.status === 'MISMATCH_ROUTED');
  const unregistered = perBackend.filter((v) => v.status === 'UNREGISTERED_MODEL');
  const attributed = perBackend.filter((v) => v.status === 'ATTRIBUTED');

  if (!declaredModel) {
    const primary = attributed[0] || perBackend[0];
    return {
      verdict: attributed.length ? 'ATTRIBUTED' : 'INCONCLUSIVE',
      severity: 'info',
      declaredModel: null,
      predictedModel: primary.acceptedModel || primary.topCandidate,
      confidence: primary.topProbability,
      summary: attributed.length
        ? `Attributed to ${primary.acceptedModel} (${(primary.topProbability * 100).toFixed(1)}% via ${primary.backendId})`
        : `No backend reached acceptance threshold; top candidate is ${primary.topCandidate} (${(primary.topProbability * 100).toFixed(1)}%)`,
      recommendation: null,
      perBackend,
      skippedBackends: backendResults.filter((r) => !r.ok),
      telemetry,
    };
  }

  if (mismatches.length > 0 && matches.length === 0) {
    // Pick highest-confidence mismatch
    const primary = [...mismatches].sort((a, b) => b.topProbability - a.topProbability)[0];
    const allCloseSiblings = mismatches.every((m) => m.closeSibling);
    return {
      verdict: 'MISMATCH_ROUTED',
      severity: allCloseSiblings ? 'warn' : 'alert',
      declaredModel,
      predictedModel: primary.acceptedModel,
      confidence: primary.topProbability,
      summary: `ROUTING MISMATCH DETECTED: declared "${declaredModel}", but ${mismatches.length}/${perBackend.length} backend(s) attributed output to "${primary.acceptedModel}" (${(primary.topProbability * 100).toFixed(1)}% via ${primary.backendId}).`,
      recommendation: allCloseSiblings
        ? 'Note: this is a known close-distribution model pair. Re-run with `-k 3 --confirm-retries 2` before concluding silent routing.'
        : 'Re-verify with `-k 3 --confirm-retries 2` and inspect your API provider / proxy routing rules.',
      perBackend,
      skippedBackends: backendResults.filter((r) => !r.ok),
      telemetry,
    };
  }

  if (matches.length > 0 && mismatches.length === 0) {
    const primary = [...matches].sort((a, b) => b.topProbability - a.topProbability)[0];
    return {
      verdict: 'MATCH',
      severity: 'ok',
      declaredModel,
      predictedModel: primary.acceptedModel,
      confidence: primary.topProbability,
      summary: `MATCH: fingerprint confirms declared model "${declaredModel}" (${matches.length} backend(s) matched, top confidence ${(primary.topProbability * 100).toFixed(1)}% via ${primary.backendId}).`,
      recommendation: null,
      perBackend,
      skippedBackends: backendResults.filter((r) => !r.ok),
      telemetry,
    };
  }

  if (matches.length > 0 && mismatches.length > 0) {
    return {
      verdict: 'CONFLICT',
      severity: 'warn',
      declaredModel,
      predictedModel: mismatches[0].acceptedModel,
      confidence: Math.max(matches[0].topProbability, mismatches[0].topProbability),
      summary: `BACKEND DISAGREEMENT for "${declaredModel}": ${matches.map((m) => m.backendId).join(', ')} matched, while ${mismatches.map((m) => `${m.backendId}->${m.acceptedModel}`).join(', ')} disagreed.`,
      recommendation: 'Run a 3-sample confirmation probe (`-k 3`) and sync reference banks (`codex-fp backends sync`).',
      perBackend,
      skippedBackends: backendResults.filter((r) => !r.ok),
      telemetry,
    };
  }

  if (unregistered.length === perBackend.length) {
    const primary = unregistered[0];
    return {
      verdict: 'UNREGISTERED_MODEL',
      severity: 'info',
      declaredModel,
      predictedModel: primary.topCandidate,
      confidence: primary.topProbability,
      summary: `Declared model "${declaredModel}" is not yet registered in the active fingerprint bank(s). Closest known candidate: ${primary.topCandidate} (${(primary.topProbability * 100).toFixed(1)}%, p(unknown)=${(primary.unknownProbability * 100).toFixed(1)}%).`,
      recommendation: `Install Dubias (\`npm install lmfpd-sdk\` or \`pip install lmfpd\`), run \`codex-fp backends sync\`, or enroll a local baseline via \`codex-fp enroll --label ${declaredModel} --mode fresh -m ${declaredModel} -k 3\`.`,
      perBackend,
      skippedBackends: backendResults.filter((r) => !r.ok),
      telemetry,
    };
  }

  const primary = perBackend[0];
  return {
    verdict: 'INCONCLUSIVE',
    severity: 'warn',
    declaredModel,
    predictedModel: primary.topCandidate,
    confidence: primary.topProbability,
    summary: `INCONCLUSIVE for "${declaredModel}": backends abstained below acceptance threshold (top candidate ${primary.topCandidate} at ${(primary.topProbability * 100).toFixed(1)}%).`,
    recommendation: 'Run again with `-k 3` for stronger statistical power.',
    perBackend,
    skippedBackends: backendResults.filter((r) => !r.ok),
    telemetry,
  };
}
