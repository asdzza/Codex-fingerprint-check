import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, writeFile, rename, unlink, stat } from 'node:fs/promises';
import { fileExists } from '../config.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_BANK_URL = 'https://raw.githubusercontent.com/xqy2006/ModelTrace/main/data/unified_bank.json';
const DEFAULT_SCORER_URL = 'https://raw.githubusercontent.com/xqy2006/ModelTrace/main/static/fingerprint-core.js';

async function fetchTextWithProxySupport(url, timeoutMs = 30000, env = process.env) {
  const hasProxy = Boolean(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy);
  if (!hasProxy) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      return await resp.text();
    } finally {
      clearTimeout(timer);
    }
  }
  // Node's built-in fetch does not always honor HTTP(S)_PROXY/ALL_PROXY unless
  // NODE_USE_ENV_PROXY=1; curl reliably supports HTTP/SOCKS proxy env vars.
  const { stdout } = await execFileAsync('curl', [
    '-fsSL',
    '--max-time', String(Math.ceil(timeoutMs / 1000)),
    url,
  ], { maxBuffer: 64 * 1024 * 1024, env });
  return stdout;
}

async function discoverLocalPluginAssets(env = process.env) {
  const codexHome = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const baseDir = path.join(codexHome, 'plugins', 'cache', 'modeltrace', 'modeltrace-guard');
  try {
    const entries = await readdir(baseDir, { withFileTypes: true });
    const versions = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
    for (const ver of versions) {
      const bankPath = path.join(baseDir, ver, 'assets', 'unified_bank.json');
      const scorerPath = path.join(baseDir, ver, 'scripts', 'fingerprint-core.mjs');
      if (await fileExists(bankPath) && await fileExists(scorerPath)) {
        return { bankPath, scorerPath, source: `local-codex-plugin:${ver}` };
      }
    }
  } catch {}
  return null;
}

async function atomicWrite(targetPath, content) {
  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, 'utf8');
  try {
    await rename(tmp, targetPath);
  } finally {
    await unlink(tmp).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  }
}

export class ModelTraceBackend {
  constructor(config = {}) {
    this.id = 'modeltrace';
    this.name = 'ModelTrace (xqy2006/ModelTrace)';
    this.repo = 'https://github.com/xqy2006/ModelTrace';
    this.dataDir = config.dataDir;
    this.bankUrl = config.bankUrl || DEFAULT_BANK_URL;
    this.scorerUrl = config.scorerUrl || DEFAULT_SCORER_URL;
    this.enabled = config.enabled !== false;
    this.cacheDir = path.join(this.dataDir, 'banks', 'modeltrace');
    this._cached = null;
  }

  cachePaths() {
    return {
      bankPath: path.join(this.cacheDir, 'unified_bank.json'),
      scorerPath: path.join(this.cacheDir, 'fingerprint-core.mjs'),
      metaPath: path.join(this.cacheDir, 'meta.json'),
    };
  }

  async resolveAssets(env = process.env) {
    const cached = this.cachePaths();
    if (await fileExists(cached.bankPath) && await fileExists(cached.scorerPath)) {
      return { bankPath: cached.bankPath, scorerPath: cached.scorerPath, source: 'synced-cache' };
    }
    const plugin = await discoverLocalPluginAssets(env);
    if (plugin) return plugin;
    return null;
  }

  async load(env = process.env) {
    const assets = await this.resolveAssets(env);
    if (!assets) {
      throw new Error('ModelTrace bank not available locally; run `codex-fp backends sync modeltrace` to download from GitHub');
    }
    const bankStat = await stat(assets.bankPath);
    if (this._cached && this._cached.bankPath === assets.bankPath && this._cached.mtimeMs === bankStat.mtimeMs) {
      return this._cached;
    }
    const bankRaw = await readFile(assets.bankPath, 'utf8');
    const bank = JSON.parse(bankRaw);
    const scorerUrl = `${pathToFileURL(assets.scorerPath).href}?t=${Math.floor(bankStat.mtimeMs)}`;
    const scorer = await import(scorerUrl);
    if (typeof scorer.analyzeGlobalOutputs !== 'function') {
      throw new Error('Loaded ModelTrace scorer module does not export analyzeGlobalOutputs');
    }
    const bankSha256 = createHash('sha256').update(bankRaw).digest('hex');
    this._cached = {
      bankPath: assets.bankPath,
      scorerPath: assets.scorerPath,
      source: assets.source,
      mtimeMs: bankStat.mtimeMs,
      bankSha256,
      bank,
      scorer,
    };
    return this._cached;
  }

  async status(env = process.env) {
    if (!this.enabled) {
      return { id: this.id, name: this.name, repo: this.repo, enabled: false, available: false, reason: 'disabled' };
    }
    const assets = await this.resolveAssets(env);
    if (!assets) {
      return {
        id: this.id,
        name: this.name,
        repo: this.repo,
        enabled: true,
        available: false,
        reason: 'Not cached locally. Run `codex-fp backends sync` to fetch from GitHub.',
      };
    }
    try {
      const loaded = await this.load(env);
      const models = (loaded.bank.models || []).map((m) => m.id);
      return {
        id: this.id,
        name: this.name,
        repo: this.repo,
        enabled: true,
        available: true,
        source: loaded.source,
        builtAt: loaded.bank.built_at || null,
        bankSha256: loaded.bankSha256.slice(0, 12),
        modelCount: models.length,
        models,
      };
    } catch (err) {
      return {
        id: this.id,
        name: this.name,
        repo: this.repo,
        enabled: true,
        available: false,
        reason: err.message,
      };
    }
  }

  async sync(env = process.env) {
    const [bankRaw, scorerRaw] = await Promise.all([
      fetchTextWithProxySupport(this.bankUrl, 45000, env),
      fetchTextWithProxySupport(this.scorerUrl, 45000, env),
    ]);
    const parsedBank = JSON.parse(bankRaw);
    if (!Array.isArray(parsedBank.models) || !parsedBank.v6_portable) {
      throw new Error('Downloaded ModelTrace unified_bank.json has unexpected schema');
    }
    if (!scorerRaw.includes('analyzeGlobalOutputs')) {
      throw new Error('Downloaded ModelTrace fingerprint-core.js does not contain analyzeGlobalOutputs');
    }
    const paths = this.cachePaths();
    await atomicWrite(paths.bankPath, bankRaw);
    await atomicWrite(paths.scorerPath, scorerRaw);
    const meta = {
      syncedAt: new Date().toISOString(),
      bankUrl: this.bankUrl,
      scorerUrl: this.scorerUrl,
      builtAt: parsedBank.built_at || null,
      modelCount: parsedBank.models.length,
      bankSha256: createHash('sha256').update(bankRaw).digest('hex'),
      scorerSha256: createHash('sha256').update(scorerRaw).digest('hex'),
    };
    await atomicWrite(paths.metaPath, JSON.stringify(meta, null, 2) + '\n');
    this._cached = null;
    return {
      id: this.id,
      ok: true,
      modelCount: meta.modelCount,
      builtAt: meta.builtAt,
      bankSha256: meta.bankSha256.slice(0, 12),
    };
  }

  async listModels(env = process.env) {
    const loaded = await this.load(env);
    return (loaded.bank.models || []).map((m) => ({
      id: m.id,
      displayName: m.display_name || m.id,
      family: m.family || null,
    }));
  }

  async analyze(outputs, options = {}, env = process.env) {
    const loaded = await this.load(env);
    const raw = loaded.scorer.analyzeGlobalOutputs(outputs, loaded.bank, {
      operating_point: options.operatingPoint || 'default',
    });

    const candidates = (raw.results || []).slice(0, 8).map((r) => ({
      model: r.model,
      displayName: r.display_name || r.model,
      family: r.family || null,
      probability: Number(r.probability),
      inLibraryProbability: Number(r.in_library_probability),
      profileSimilarity: Number(r.profile_similarity),
    }));

    return {
      backendId: this.id,
      backendName: this.name,
      source: loaded.source,
      builtAt: loaded.bank.built_at || null,
      bankSha256: loaded.bankSha256.slice(0, 12),
      supportedModels: (loaded.bank.models || []).map((m) => m.id),
      decision: raw.decision === 'accept' ? 'accept' : 'reject',
      acceptedModel: raw.accepted_model || null,
      topCandidate: raw.prediction || null,
      topCandidateName: raw.prediction_name || raw.prediction || null,
      topProbability: Number(raw.probability ?? 0),
      inLibraryProbability: Number(raw.in_library_probability ?? 0),
      unknownProbability: Number(raw.unknown_probability ?? 0),
      runnerUp: raw.runner_up_candidate || null,
      runnerUpProbability: Number(raw.runner_up_probability ?? 0),
      rivalDominanceRatio: Number(raw.rival_dominance_ratio ?? 0),
      unknownDominanceRatio: Number(raw.unknown_dominance_ratio ?? 0),
      familyPrediction: raw.family_prediction || null,
      familyProbability: Number(raw.family_probability ?? 0),
      rejectReason: raw.reject_reason || null,
      rejectReasonDetail: raw.reject_reason_zh || null,
      operatingPoint: raw.operating_point || options.operatingPoint || 'default',
      usedOutputs: raw.used_outputs,
      candidates,
    };
  }
}
