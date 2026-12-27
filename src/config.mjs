import os from 'node:os';
import path from 'node:path';
import { mkdir, readFile, writeFile, rename, unlink, access } from 'node:fs/promises';

export const DEFAULT_DATA_DIR = path.join(os.homedir(), '.codex-fingerprint');

export const DEFAULT_CONFIG = Object.freeze({
  codexPath: null,
  codexHome: null,
  dataDir: DEFAULT_DATA_DIR,
  defaultSamples: 2,
  sampleCounts: [300, 311, 296],
  defaultLanguages: ['en', 'zh'],
  operatingPoint: 'default',
  probeTimeoutSeconds: 180,
  confirmRetries: 1,
  watchIntervalSeconds: 60,
  watchProbeEveryTurns: 12,
  watchMinGapSeconds: 300,
  dashboardHost: '127.0.0.1',
  dashboardPort: 4789,
  backends: {
    modeltrace: {
      enabled: true,
      bankUrl: 'https://raw.githubusercontent.com/xqy2006/ModelTrace/main/data/unified_bank.json',
      scorerUrl: 'https://raw.githubusercontent.com/xqy2006/ModelTrace/main/static/fingerprint-core.js',
    },
    dubias: {
      enabled: true,
      prefer: 'auto', // 'auto' | 'node' | 'python'
      pythonPath: process.platform === 'win32' ? 'python' : 'python3',
    },
    localBaseline: {
      enabled: true,
    },
    remoteHttp: {
      enabled: false,
      url: null,
      apiKeyEnv: null,
      timeoutMs: 15000,
    },
  },
});

export function resolveDataDir(override = null, env = process.env) {
  return path.resolve(override || env.CODEX_FP_DATA_DIR || DEFAULT_DATA_DIR);
}

export function configPath(dataDir) {
  return path.join(dataDir, 'config.json');
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export async function loadConfig(dataDir = resolveDataDir()) {
  const file = configPath(dataDir);
  let userCfg = {};
  try {
    userCfg = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const merged = deepMerge(DEFAULT_CONFIG, userCfg);
  merged.dataDir = dataDir;
  return merged;
}

export async function saveConfig(cfg, dataDir = resolveDataDir()) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = configPath(dataDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try {
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  }
}

export async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
