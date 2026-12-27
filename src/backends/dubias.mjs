import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PYTHON_PROBE_SCRIPT = `
import json, sys
try:
    import lmfpd
except Exception as e:
    print(json.dumps({"available": False, "error": str(e)}))
    sys.exit(0)

cmd = sys.argv[1]
if cmd == "status":
    ver = getattr(lmfpd, "__version__", None)
    print(json.dumps({"available": True, "version": ver}))
elif cmd == "sync":
    det = lmfpd.load(ttl=0)
    models = []
    scorer = getattr(det, "_scorer", None)
    for attr in ("models", "model_names", "labels", "_models"):
        for obj in (det, scorer):
            val = getattr(obj, attr, None) if obj is not None else None
            if isinstance(val, (list, tuple)) and val:
                models = [m.get("id", m.get("model", str(m))) if isinstance(m, dict) else str(m) for m in val]
                break
        if models:
            break
    print(json.dumps({"ok": True, "builtAt": getattr(det, "built_at", None), "modelCount": len(models), "models": models}))
elif cmd == "analyze":
    payload = json.loads(sys.stdin.read())
    det = lmfpd.load()
    res = det.analyze(payload["outputs"])
    if hasattr(res, "to_dict"):
        res = res.to_dict()
    elif hasattr(res, "__dict__") and not isinstance(res, dict):
        res = dict(res.__dict__)
    if isinstance(res, dict) and not res.get("built_at"):
        res["built_at"] = getattr(det, "built_at", None)
    print(json.dumps({"ok": True, "analysis": res}, default=str))
`;

function normalizeDubiasAnalysis(raw, adapterName) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Dubias backend returned an empty analysis payload');
  }
  const prediction = raw.prediction || raw.predicted_model || raw.top_model || raw.model || null;
  const rawDecision = String(raw.decision || '').toLowerCase();

  const rawList = Array.isArray(raw.results)
    ? raw.results
    : Array.isArray(raw.candidates)
      ? raw.candidates
      : Array.isArray(raw.rankings)
        ? raw.rankings
        : [];

  const candidates = rawList.slice(0, 8).map((item) => ({
    model: item.model || item.id || item.name || String(item),
    displayName: item.display_name || item.displayName || item.model || item.id || String(item),
    family: item.family || null,
    probability: item.probability != null ? Number(item.probability) : (item.prob != null ? Number(item.prob) : null),
    score: item.score != null ? Number(item.score) : null,
    inLibraryProbability: item.in_library_probability != null ? Number(item.in_library_probability) : (item.probability != null ? Number(item.probability) : null),
    profileSimilarity: item.profile_similarity != null ? Number(item.profile_similarity) : null,
  }));

  const topProbRaw = raw.probability ?? raw.confidence ?? candidates[0]?.probability ?? null;
  const topProb = topProbRaw != null ? Number(topProbRaw) : 0;
  const secondProb = Number(raw.runner_up_probability ?? candidates[1]?.probability ?? 0);
  const evidenceInsufficient = Boolean(raw.evidence?.insufficient);

  let accepted = false;
  let rejectReason = raw.reject_reason || null;
  let rejectReasonDetail = raw.reject_reason_zh || raw.evidence?.reason || raw.reject_reason || null;

  if (rawDecision === 'accept' || rawDecision === 'accepted' || rawDecision === 'known') {
    accepted = true;
  } else if (rawDecision === 'scored') {
    const rivalRatio = secondProb > 0 ? topProb / secondProb : Infinity;
    const calibrated = raw.probability_status !== 'unavailable' && topProbRaw != null;
    // Note: lmfpd 0.4.x sets evidence.insufficient=true with threshold=null on all
    // closed-set calibrated rankings to denote absence of an open-set threshold.
    const realEvidenceReject = evidenceInsufficient && raw.evidence?.threshold != null;
    accepted = calibrated && !realEvidenceReject && Boolean(prediction) && (topProb >= 0.45 && rivalRatio >= 1.5);
    if (!accepted && !rejectReason) {
      rejectReason = realEvidenceReject ? 'insufficient_evidence' : 'low_confidence';
    }
  } else if (rawDecision === 'partial') {
    accepted = false;
    rejectReason = 'partial_samples';
    rejectReasonDetail = raw.evidence?.reason || 'Dubias requires 3 samples for calibrated probability (currently partial ranking only)';
  } else if (rawDecision === 'not_model' || rawDecision === 'unscorable') {
    accepted = false;
    rejectReason = rawDecision;
  } else if (raw.accepted_model && rawDecision !== 'reject') {
    accepted = true;
  }

  const acceptedModel = raw.accepted_model || (accepted ? prediction : null);
  const unknownProb = raw.unknown_probability != null
    ? Number(raw.unknown_probability)
    : raw.p_unknown != null
      ? Number(raw.p_unknown)
      : (topProbRaw != null ? Math.max(0, 1 - topProb) : 1);

  const supportedModels = Array.isArray(raw.supported_models)
    ? raw.supported_models
    : rawList.map((r) => r.model || r.id || r.name).filter(Boolean);

  return {
    backendId: 'dubias',
    backendName: 'Dubias / lmfpd (Ikaleio/dubias)',
    source: adapterName,
    builtAt: raw.bank_built_at || raw.built_at || null,
    bankSha256: raw.bank_hash || raw.model_version?.base_sha256?.slice(0, 12) || null,
    supportedModels,
    decision: accepted ? 'accept' : 'reject',
    rawDecision: raw.decision || null,
    acceptedModel,
    topCandidate: prediction || candidates[0]?.model || null,
    topCandidateName: raw.prediction_name || prediction || candidates[0]?.displayName || null,
    topProbability: topProb,
    inLibraryProbability: raw.in_library_probability != null ? Number(raw.in_library_probability) : topProb,
    unknownProbability: unknownProb,
    runnerUp: raw.runner_up_candidate || candidates[1]?.model || null,
    runnerUpProbability: secondProb,
    rivalDominanceRatio: raw.rival_dominance_ratio != null
      ? Number(raw.rival_dominance_ratio)
      : (secondProb > 0 ? topProb / secondProb : null),
    unknownDominanceRatio: raw.unknown_dominance_ratio != null ? Number(raw.unknown_dominance_ratio) : null,
    familyPrediction: raw.family_prediction || raw.family || candidates[0]?.family || null,
    familyProbability: raw.family_probability != null ? Number(raw.family_probability) : null,
    rejectReason,
    rejectReasonDetail,
    operatingPoint: raw.operating_point || 'default',
    usedOutputs: raw.used_outputs ?? null,
    candidates,
  };
}

/**
 * Adapter for the Ikaleio/dubias (`lmfpd-sdk` / Python `lmfpd`) fingerprint
 * repository. Automatically detects either the Node SDK (`lmfpd-sdk`) or the
 * Python SDK (`lmfpd`), caching the loaded reference bank in memory.
 */
export class DubiasBackend {
  constructor(config = {}) {
    this.id = 'dubias';
    this.name = 'Dubias / lmfpd (Ikaleio/dubias)';
    this.repo = 'https://github.com/Ikaleio/dubias';
    this.enabled = config.enabled !== false;
    this.prefer = config.prefer || 'auto';
    this.pythonPath = config.pythonPath || (process.platform === 'win32' ? 'python' : 'python3');
    this._nodeSdkLoader = config._nodeSdkLoader || null;
    this._pythonExec = config._pythonExec || null;
    this._nodeDetector = null;
  }

  async _tryLoadNodeSdk() {
    try {
      const mod = this._nodeSdkLoader ? await this._nodeSdkLoader() : await import('lmfpd-sdk');
      if (typeof mod.loadDetector === 'function') return mod;
    } catch {}
    return null;
  }

  async _runPythonBridge(cmd, stdinPayload = null, env = process.env) {
    if (this._pythonExec) {
      return this._pythonExec(cmd, stdinPayload);
    }
    const args = ['-c', PYTHON_PROBE_SCRIPT, cmd];
    return new Promise((resolve, reject) => {
      const child = execFile(this.pythonPath, args, {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 60000,
        env,
      }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`python lmfpd failed: ${stderr || err.message}`));
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch (parseErr) {
          reject(new Error(`Invalid JSON from python lmfpd bridge: ${parseErr.message}`));
        }
      });
      if (stdinPayload !== null) {
        child.stdin.write(JSON.stringify(stdinPayload));
      }
      child.stdin.end();
    });
  }

  async _detectAdapter(env = process.env) {
    const order = this.prefer === 'python' ? ['python', 'node'] : ['node', 'python'];
    for (const kind of order) {
      if (kind === 'node') {
        const mod = await this._tryLoadNodeSdk();
        if (mod) return { kind: 'node', mod };
      } else {
        try {
          const st = await this._runPythonBridge('status', null, env);
          if (st?.available) return { kind: 'python', version: st.version || null };
        } catch {}
      }
    }
    return null;
  }

  async status(env = process.env) {
    if (!this.enabled) {
      return { id: this.id, name: this.name, repo: this.repo, enabled: false, available: false, reason: 'disabled' };
    }
    const adapter = await this._detectAdapter(env);
    if (!adapter) {
      return {
        id: this.id,
        name: this.name,
        repo: this.repo,
        enabled: true,
        available: false,
        reason: 'SDK not installed. Install with `npm install lmfpd-sdk` or `pip install lmfpd` to enable Dubias reference bank.',
      };
    }
    return {
      id: this.id,
      name: this.name,
      repo: this.repo,
      enabled: true,
      available: true,
      source: adapter.kind === 'node' ? 'node:lmfpd-sdk' : `python:lmfpd${adapter.version ? `@${adapter.version}` : ''}`,
    };
  }

  async sync(env = process.env) {
    const adapter = await this._detectAdapter(env);
    if (!adapter) {
      return {
        id: this.id,
        ok: false,
        skipped: true,
        reason: 'Neither lmfpd-sdk (Node) nor lmfpd (Python) is installed. Run `npm install lmfpd-sdk` or `pip install lmfpd`.',
      };
    }
    if (adapter.kind === 'node') {
      this._nodeDetector = await adapter.mod.loadDetector();
      const models = Array.isArray(this._nodeDetector.models) ? this._nodeDetector.models : [];
      return { id: this.id, ok: true, source: 'node:lmfpd-sdk', modelCount: models.length || null };
    }
    const res = await this._runPythonBridge('sync', null, env);
    return { id: this.id, ok: Boolean(res?.ok), source: 'python:lmfpd', modelCount: res?.modelCount ?? null };
  }

  async analyze(outputs, _options = {}, env = process.env) {
    const adapter = await this._detectAdapter(env);
    if (!adapter) {
      throw new Error('Dubias backend not installed (install `lmfpd-sdk` or `pip install lmfpd`)');
    }
    const normalizedInputs = outputs.map((o) => ({
      text: String(o.text || ''),
      expected_count: Number(o.expected_count || 300),
    }));

    if (adapter.kind === 'node') {
      if (!this._nodeDetector) {
        this._nodeDetector = await adapter.mod.loadDetector();
      }
      const raw = await this._nodeDetector.analyze(normalizedInputs);
      return normalizeDubiasAnalysis(raw, 'node:lmfpd-sdk');
    }
    const bridgeRes = await this._runPythonBridge('analyze', { outputs: normalizedInputs }, env);
    return normalizeDubiasAnalysis(bridgeRes.analysis, 'python:lmfpd');
  }
}

export { normalizeDubiasAnalysis };
