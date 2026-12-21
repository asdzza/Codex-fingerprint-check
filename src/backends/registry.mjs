import { ModelTraceBackend } from './modeltrace.mjs';
import { DubiasBackend } from './dubias.mjs';
import { LocalBaselineBackend } from './local-baseline.mjs';
import { RemoteHttpBackend } from './remote-http.mjs';

export function createBackendRegistry(config, overrides = {}) {
  const bCfg = config.backends || {};
  const remoteUrl = overrides.remoteUrl || bCfg.remoteHttp?.url || null;

  const modeltrace = new ModelTraceBackend({
    ...(bCfg.modeltrace || {}),
    dataDir: config.dataDir,
  });
  const dubias = new DubiasBackend({
    ...(bCfg.dubias || {}),
    ...(overrides.dubias || {}),
  });
  const local = new LocalBaselineBackend({
    ...(bCfg.localBaseline || {}),
    dataDir: config.dataDir,
  });
  const remote = new RemoteHttpBackend({
    ...(bCfg.remoteHttp || {}),
    url: remoteUrl,
    enabled: Boolean(remoteUrl && (overrides.remoteUrl || bCfg.remoteHttp?.enabled)),
  });

  const all = [dubias, modeltrace, local, remote];
  const byId = Object.fromEntries(all.map((b) => [b.id, b]));

  return {
    all,
    byId,
    dubias,
    modeltrace,
    local,
    remote,

    async statuses(env = process.env) {
      return Promise.all(all.map((b) => b.status(env)));
    },

    async sync(selected = null, env = process.env) {
      const targets = selected?.length
        ? selected.map((id) => byId[id]).filter(Boolean)
        : all.filter((b) => b.enabled);
      const results = [];
      for (const b of targets) {
        try {
          results.push(await b.sync(env));
        } catch (err) {
          results.push({ id: b.id, ok: false, error: err.message });
        }
      }
      return results;
    },

    async analyzeAll(outputs, { selected = 'auto', operatingPoint = 'default', declaredModel = null } = {}, env = process.env) {
      const statuses = await this.statuses(env);
      const statusMap = Object.fromEntries(statuses.map((s) => [s.id, s]));

      let chosen;
      if (!selected || selected === 'auto' || selected === 'all') {
        chosen = all.filter((b) => statusMap[b.id]?.available);
      } else {
        const ids = Array.isArray(selected)
          ? selected
          : String(selected).split(',').map((s) => s.trim()).filter(Boolean);
        chosen = ids.map((id) => byId[id]).filter(Boolean);
      }

      const settled = await Promise.all(chosen.map(async (backend) => {
        const st = statusMap[backend.id];
        if (!st?.available) {
          return {
            backendId: backend.id,
            backendName: backend.name,
            skipped: true,
            error: st?.reason || 'Backend unavailable',
          };
        }
        try {
          const analysis = await backend.analyze(outputs, { operatingPoint, declaredModel }, env);
          return { backendId: backend.id, ok: true, analysis };
        } catch (err) {
          return { backendId: backend.id, backendName: backend.name, ok: false, error: err.message };
        }
      }));

      return {
        statuses,
        results: settled,
      };
    },
  };
}
