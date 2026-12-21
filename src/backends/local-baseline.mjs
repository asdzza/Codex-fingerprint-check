import path from 'node:path';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { VALUE_MIN, VALUE_MAX, parseLenientNumbers } from '../prompts.mjs';

const DIM = VALUE_MAX - VALUE_MIN + 1; // 355
const GAP_EDGES = [1, 3, 7, 15, 31, 63, 127, 400]; // 8 bins

function normalizeDist(counts, alpha = 0.5) {
  const n = counts.length;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += counts[i] + alpha;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (counts[i] + alpha) / sum;
  return out;
}

function jsDivergence(p, q) {
  let d = 0;
  for (let i = 0; i < p.length; i += 1) {
    const m = 0.5 * (p[i] + q[i]);
    if (p[i] > 0) d += 0.5 * p[i] * Math.log(p[i] / m);
    if (q[i] > 0) d += 0.5 * q[i] * Math.log(q[i] / m);
  }
  return Math.max(0, d / Math.LN2); // in [0, 1]
}

export function extractFeatureCounts(numberArrays) {
  const values = new Array(DIM).fill(0);
  const units = new Array(10).fill(0);
  const tens = new Array(10).fill(0);
  const hundreds = new Array(4).fill(0);
  const gaps = new Array(GAP_EDGES.length).fill(0);
  let totalNumbers = 0;
  let repeatPairs = 0;
  let totalPairs = 0;

  for (const arr of numberArrays) {
    let prev = null;
    for (const v of arr) {
      if (v < VALUE_MIN || v > VALUE_MAX) continue;
      values[v - 1] += 1;
      units[v % 10] += 1;
      tens[Math.floor(v / 10) % 10] += 1;
      hundreds[Math.min(3, Math.floor(v / 100))] += 1;
      totalNumbers += 1;
      if (prev !== null) {
        totalPairs += 1;
        const diff = Math.abs(v - prev);
        if (diff === 0) repeatPairs += 1;
        let bin = GAP_EDGES.length - 1;
        for (let b = 0; b < GAP_EDGES.length; b += 1) {
          if (diff <= GAP_EDGES[b]) { bin = b; break; }
        }
        gaps[bin] += 1;
      }
      prev = v;
    }
  }

  return { values, units, tens, hundreds, gaps, totalNumbers, repeatPairs, totalPairs };
}

function mergeCounts(base, inc) {
  const addVec = (a, b) => a.map((x, i) => x + (b[i] || 0));
  return {
    values: addVec(base.values, inc.values),
    units: addVec(base.units, inc.units),
    tens: addVec(base.tens, inc.tens),
    hundreds: addVec(base.hundreds, inc.hundreds),
    gaps: addVec(base.gaps, inc.gaps),
    totalNumbers: base.totalNumbers + inc.totalNumbers,
    repeatPairs: base.repeatPairs + inc.repeatPairs,
    totalPairs: base.totalPairs + inc.totalPairs,
  };
}

function computeDistance(queryCounts, refCounts) {
  const dVal = jsDivergence(normalizeDist(queryCounts.values, 0.5), normalizeDist(refCounts.values, 0.5));
  const dUnit = jsDivergence(normalizeDist(queryCounts.units, 0.5), normalizeDist(refCounts.units, 0.5));
  const dTen = jsDivergence(normalizeDist(queryCounts.tens, 0.5), normalizeDist(refCounts.tens, 0.5));
  const dHund = jsDivergence(normalizeDist(queryCounts.hundreds, 0.5), normalizeDist(refCounts.hundreds, 0.5));
  const dGap = jsDivergence(normalizeDist(queryCounts.gaps, 0.5), normalizeDist(refCounts.gaps, 0.5));
  const qRep = queryCounts.totalPairs ? queryCounts.repeatPairs / queryCounts.totalPairs : 0;
  const rRep = refCounts.totalPairs ? refCounts.repeatPairs / refCounts.totalPairs : 0;
  const dRep = Math.abs(qRep - rRep);

  // Weighted composite distance in [0, ~1]
  const combined = 0.45 * dVal + 0.18 * dUnit + 0.15 * dTen + 0.08 * dHund + 0.12 * dGap + 0.02 * dRep;
  return {
    combined,
    similarity: Math.max(0, 1 - combined),
    components: { dVal, dUnit, dTen, dHund, dGap, dRep },
  };
}

/**
 * Local user-enrolled baseline fingerprint repository.
 * Ideal for brand-new models (e.g., gpt-6.3-astra) or pinning an official
 * Codex endpoint baseline to catch silent routing / proxy swaps later.
 */
export class LocalBaselineBackend {
  constructor(config = {}) {
    this.id = 'local';
    this.name = 'Local Enrolled Baselines';
    this.repo = 'local://banks/local-baselines.json';
    this.dataDir = config.dataDir;
    this.enabled = config.enabled !== false;
    this.bankPath = path.join(this.dataDir, 'banks', 'local-baselines.json');
  }

  async loadBank() {
    try {
      const raw = await readFile(this.bankPath, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data.models === 'object') return data;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return { schema: 1, updatedAt: null, models: {} };
  }

  async saveBank(bank) {
    await mkdir(path.dirname(this.bankPath), { recursive: true, mode: 0o700 });
    bank.updatedAt = new Date().toISOString();
    const tmp = `${this.bankPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(bank, null, 2) + '\n', { mode: 0o600 });
    try {
      await rename(tmp, this.bankPath);
    } finally {
      await unlink(tmp).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    }
  }

  async enroll({ label, model = null, family = null, outputs = [], metadata = {} }) {
    if (!label || !String(label).trim()) throw new Error('Baseline label is required');
    const parsedArrays = outputs
      .map((o) => (Array.isArray(o.numbers) ? o.numbers : parseLenientNumbers(o.text || '')))
      .filter((arr) => arr.length >= 80);
    if (!parsedArrays.length) {
      throw new Error('No valid integer arrays (>= 80 integers in [1, 355]) to enroll');
    }

    const inc = extractFeatureCounts(parsedArrays);
    const bank = await this.loadBank();
    const existing = bank.models[label];
    if (existing) {
      existing.counts = mergeCounts(existing.counts, inc);
      existing.sampleCount += parsedArrays.length;
      existing.updatedAt = new Date().toISOString();
      if (model) existing.model = model;
      if (family) existing.family = family;
    } else {
      bank.models[label] = {
        id: label,
        model: model || label,
        family: family || inferFamily(model || label),
        sampleCount: parsedArrays.length,
        enrolledAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        metadata,
        counts: inc,
      };
    }
    await this.saveBank(bank);
    return bank.models[label];
  }

  async remove(label) {
    const bank = await this.loadBank();
    if (!bank.models[label]) return false;
    delete bank.models[label];
    await this.saveBank(bank);
    return true;
  }

  async status() {
    if (!this.enabled) {
      return { id: this.id, name: this.name, repo: this.repo, enabled: false, available: false, reason: 'disabled' };
    }
    const bank = await this.loadBank();
    const entries = Object.values(bank.models || {});
    return {
      id: this.id,
      name: this.name,
      repo: this.repo,
      enabled: true,
      available: entries.length > 0,
      source: this.bankPath,
      builtAt: bank.updatedAt,
      modelCount: entries.length,
      models: entries.map((e) => e.id),
      reason: entries.length === 0 ? 'No local baselines enrolled yet. Use `codex-fp enroll --label <model>` to pin a baseline.' : null,
    };
  }

  async sync() {
    const st = await this.status();
    return { id: this.id, ok: true, modelCount: st.modelCount || 0 };
  }

  async analyze(outputs, options = {}) {
    const bank = await this.loadBank();
    const entries = Object.values(bank.models || {});
    if (!entries.length) {
      throw new Error('Local baseline bank is empty');
    }
    const parsedArrays = outputs
      .map((o) => (Array.isArray(o.numbers) ? o.numbers : parseLenientNumbers(o.text || '')))
      .filter((arr) => arr.length >= 80);
    if (!parsedArrays.length) {
      throw new Error('No valid numeric samples to compare against local baselines');
    }
    const queryCounts = extractFeatureCounts(parsedArrays);

    // Calibrate sharpness by total sample tokens
    const beta = parsedArrays.length >= 3 ? 28.0 : parsedArrays.length === 2 ? 22.0 : 16.0;
    const unknownDistThreshold = options.operatingPoint === 'strict' ? 0.14 : options.operatingPoint === 'relaxed' ? 0.24 : 0.19;

    const scored = entries.map((entry) => {
      const dist = computeDistance(queryCounts, entry.counts);
      return {
        entry,
        dist: dist.combined,
        similarity: dist.similarity,
        rawLogit: -beta * dist.combined,
      };
    }).sort((a, b) => a.dist - b.dist);

    const unknownLogit = -beta * unknownDistThreshold;
    const maxLogit = Math.max(unknownLogit, ...scored.map((s) => s.rawLogit));
    const exps = scored.map((s) => Math.exp(s.rawLogit - maxLogit));
    const expUnknown = Math.exp(unknownLogit - maxLogit);
    const totalExp = expUnknown + exps.reduce((a, b) => a + b, 0);
    const knownExp = exps.reduce((a, b) => a + b, 0);

    const candidates = scored.map((s, idx) => ({
      model: s.entry.id,
      displayName: s.entry.model || s.entry.id,
      family: s.entry.family || null,
      probability: exps[idx] / totalExp,
      inLibraryProbability: knownExp > 0 ? exps[idx] / knownExp : 0,
      profileSimilarity: s.similarity,
      distance: Number(s.dist.toFixed(4)),
    }));

    const unknownProb = expUnknown / totalExp;
    const top = candidates[0];
    const second = candidates[1] || null;
    const rivalRatio = second && second.probability > 0 ? top.probability / second.probability : Infinity;
    const unknownRatio = unknownProb > 0 ? top.probability / unknownProb : Infinity;

    const minAbs = options.operatingPoint === 'strict' ? 0.60 : options.operatingPoint === 'relaxed' ? 0.40 : 0.48;
    const minRival = entries.length === 1 ? 1.0 : (options.operatingPoint === 'strict' ? 2.5 : 1.5);
    const minUnknown = options.operatingPoint === 'strict' ? 2.0 : 1.3;

    const accepted = top.probability >= minAbs && rivalRatio >= minRival && unknownRatio >= minUnknown;

    return {
      backendId: this.id,
      backendName: this.name,
      source: this.bankPath,
      builtAt: bank.updatedAt,
      supportedModels: entries.map((e) => e.id),
      decision: accepted ? 'accept' : 'reject',
      acceptedModel: accepted ? top.model : null,
      topCandidate: top.model,
      topCandidateName: top.displayName,
      topProbability: top.probability,
      inLibraryProbability: top.inLibraryProbability,
      unknownProbability: unknownProb,
      runnerUp: second?.model || null,
      runnerUpProbability: second?.probability ?? 0,
      rivalDominanceRatio: Number.isFinite(rivalRatio) ? rivalRatio : null,
      unknownDominanceRatio: Number.isFinite(unknownRatio) ? unknownRatio : null,
      familyPrediction: top.family,
      familyProbability: top.probability,
      rejectReason: accepted ? null : 'below_threshold',
      rejectReasonDetail: accepted ? null : `Top similarity ${top.profileSimilarity.toFixed(3)} / p=${top.probability.toFixed(3)} did not exceed acceptance threshold`,
      operatingPoint: options.operatingPoint || 'default',
      usedOutputs: parsedArrays.length,
      candidates: candidates.slice(0, 8),
    };
  }
}

export function inferFamily(modelName) {
  const s = String(modelName || '').toLowerCase();
  if (/^(gpt|o[1-9]|codex)/.test(s)) return 'gpt';
  if (/^claude/.test(s)) return 'claude';
  if (/^gemini/.test(s)) return 'gemini';
  if (/^deepseek/.test(s)) return 'deepseek';
  if (/^qwen/.test(s)) return 'qwen';
  if (/^grok/.test(s)) return 'grok';
  if (/^llama/.test(s)) return 'llama';
  return 'unknown';
}
