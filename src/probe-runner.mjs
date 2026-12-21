import { collectCodexProbeSamples } from './codex-client.mjs';
import { compareFingerprints } from './comparator.mjs';

/**
 * Executes a full non-intrusive Codex fingerprint check (with optional
 * confirmation retries if a routing mismatch is detected), compares against all
 * selected fingerprint backends, and persists the record to the standalone store.
 */
export async function executeProbeCheck({
  config,
  registry,
  store = null,
  mode = 'fresh',
  threadId = null,
  model = null,
  provider = null,
  reasoningEffort = null,
  cwd = null,
  samples = null,
  languages = null,
  backends = 'auto',
  operatingPoint = null,
  confirmRetries = null,
  timeoutMs = null,
  useCacheTransport = true,
  save = true,
  env = process.env,
  connect = undefined,
  onProgress = null,
}) {
  const numSamples = samples ?? config.defaultSamples ?? 2;
  const langs = languages?.length ? languages : (config.defaultLanguages || ['en', 'zh']);
  const opPoint = operatingPoint || config.operatingPoint || 'default';
  const retries = confirmRetries ?? config.confirmRetries ?? 1;
  const timeout = timeoutMs ?? ((config.probeTimeoutSeconds || 180) * 1000);

  const runOnce = async (attemptIndex) => {
    onProgress?.({ stage: 'attempt_start', attempt: attemptIndex + 1 });
    const probe = await collectCodexProbeSamples({
      mode,
      threadId,
      model,
      provider,
      reasoningEffort,
      cwd,
      samples: numSamples,
      sampleCounts: config.sampleCounts || [300, 311, 296],
      languages: langs,
      timeoutMs: timeout,
      codexPath: config.codexPath,
      env,
      ...(connect ? { connect } : {}),
      useCacheTransport,
      onProgress,
    });

    if (!probe.samples.length) {
      return {
        ok: false,
        attempt: attemptIndex + 1,
        probe,
        comparison: {
          verdict: 'PROBE_FAILED',
          severity: 'warn',
          declaredModel: probe.declared.model,
          predictedModel: null,
          confidence: 0,
          summary: `Probe failed to collect valid integer samples (${probe.errors.map((e) => e.message).join('; ')})`,
          recommendation: 'Check Codex connectivity/proxy or retry with `--mode fresh`.',
          perBackend: [],
          skippedBackends: [],
          telemetry: { sampleCount: 0 },
        },
      };
    }

    const outputs = probe.samples.map((s) => ({
      text: s.text,
      expected_count: s.expected_count,
    }));

    const { results } = await registry.analyzeAll(outputs, {
      selected: backends,
      operatingPoint: opPoint,
      declaredModel: probe.declared.model,
    }, env);

    const comparison = compareFingerprints({
      declaredModel: probe.declared.model,
      backendResults: results,
      samples: probe.samples,
    });

    return { ok: true, attempt: attemptIndex + 1, probe, comparison };
  };

  const first = await runOnce(0);
  const confirmations = [];
  let confirmedMismatch = false;

  if (first.comparison.verdict === 'MISMATCH_ROUTED' && retries > 0) {
    let mismatchCount = 1;
    for (let r = 0; r < retries; r += 1) {
      onProgress?.({ stage: 'confirm_retry', retry: r + 1, totalRetries: retries });
      const retryRes = await runOnce(r + 1);
      confirmations.push({
        attempt: r + 2,
        verdict: retryRes.comparison.verdict,
        predictedModel: retryRes.comparison.predictedModel,
        confidence: retryRes.comparison.confidence,
        summary: retryRes.comparison.summary,
      });
      if (retryRes.comparison.verdict === 'MISMATCH_ROUTED') {
        mismatchCount += 1;
      } else if (retryRes.comparison.verdict === 'MATCH') {
        break;
      }
    }
    confirmedMismatch = mismatchCount === retries + 1;
  }

  const record = {
    timestamp: new Date().toISOString(),
    requestedMode: first.probe.requestedMode,
    effectiveMode: first.probe.effectiveMode,
    declared: first.probe.declared,
    declaredModel: first.comparison.declaredModel,
    verdict: first.comparison.verdict,
    severity: confirmedMismatch ? 'critical' : first.comparison.severity,
    confirmedMismatch,
    predictedModel: first.comparison.predictedModel,
    confidence: first.comparison.confidence,
    summary: first.comparison.summary,
    recommendation: first.comparison.recommendation,
    telemetry: first.comparison.telemetry,
    sampleStats: first.probe.samples.map((s) => ({
      expectedCount: s.expected_count,
      validCount: s.stats.validCount,
      uniqueCount: s.stats.uniqueCount,
      language: s.language,
      durationMs: s.durationMs,
      ttftMs: s.ttftMs,
      cacheHit: s.cacheHit,
      usage: s.usage,
    })),
    probeErrors: first.probe.errors,
    confirmations,
    perBackend: first.comparison.perBackend.map((b) => ({
      backendId: b.backendId,
      backendName: b.backendName,
      status: b.status,
      registered: b.registered,
      acceptedModel: b.acceptedModel,
      topCandidate: b.topCandidate,
      topProbability: b.topProbability,
      unknownProbability: b.unknownProbability,
      note: b.note,
      candidates: (b.analysis?.candidates || []).slice(0, 5),
    })),
    skippedBackends: first.comparison.skippedBackends,
  };

  if (save && store) {
    await store.appendRecord(record);
  }
  return record;
}
