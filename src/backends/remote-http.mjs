import { normalizeDubiasAnalysis } from './dubias.mjs';

/**
 * Generic HTTP JSON fingerprint repository adapter.
 * Allows integrating any self-hosted or third-party fingerprint comparison API.
 *
 * Expected contract:
 *   POST <url>
 *   Body: { outputs: [{ text, expected_count }], declared_model, options }
 *   Response: JSON object with { decision, prediction, accepted_model, probability, results/candidates }
 */
export class RemoteHttpBackend {
  constructor(config = {}) {
    this.id = 'remote';
    this.name = config.name || 'Remote Fingerprint API';
    this.url = config.url || null;
    // An endpoint may include a private path or a token in the query.
    // Keep it out of diagnostics, stored history and exported reports.
    this.repo = this.url ? 'remote://configured' : 'remote://unconfigured';
    this.enabled = Boolean(config.enabled && this.url);
    this.apiKeyEnv = config.apiKeyEnv || null;
    this.timeoutMs = config.timeoutMs || 15000;
    this._fetchImpl = config._fetchImpl || fetch;
  }

  async status() {
    if (!this.enabled || !this.url) {
      return {
        id: this.id,
        name: this.name,
        repo: this.repo,
        enabled: false,
        available: false,
        reason: 'Not configured (set backends.remoteHttp.url in config.json or pass --remote-url)',
      };
    }
    return {
      id: this.id,
      name: this.name,
      repo: this.repo,
      enabled: true,
      available: true,
      source: this.repo,
    };
  }

  async sync() {
    return { id: this.id, ok: true, skipped: true, reason: 'Remote HTTP backend evaluates on demand' };
  }

  async analyze(outputs, options = {}, env = process.env) {
    if (!this.url) throw new Error('Remote HTTP fingerprint URL is not configured');
    const headers = { 'content-type': 'application/json' };
    if (this.apiKeyEnv && env[this.apiKeyEnv]) {
      headers.authorization = `Bearer ${env[this.apiKeyEnv]}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this._fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          outputs: outputs.map((o) => ({ text: o.text, expected_count: o.expected_count })),
          declared_model: options.declaredModel || null,
          options: { operating_point: options.operatingPoint || 'default' },
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`Remote fingerprint API returned HTTP ${resp.status}`);
      }
      const data = await resp.json();
      const norm = normalizeDubiasAnalysis(data.analysis || data, this.repo);
      norm.backendId = this.id;
      norm.backendName = this.name;
      return norm;
    } finally {
      clearTimeout(timer);
    }
  }
}
