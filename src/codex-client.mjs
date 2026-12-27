import { spawn } from 'node:child_process';
import os from 'node:os';
import { buildProbePrompt, parseStrictProbeReply, ProbeOutputError } from './prompts.mjs';
import { prepareCacheTransport } from './cache-transport.mjs';
import { resolveCodexRuntime } from './codex-runtime.mjs';

export { resolveCodexRuntime } from './codex-runtime.mjs';

export const CLIENT_INFO = Object.freeze({ name: 'codex_fingerprint', version: '1.1.0' });
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function resolveCodexExecutable(explicitPath = null, env = process.env) {
  return (await resolveCodexRuntime(explicitPath, env)).path;
}

function attachLineReader(stream, onMessage, onError) {
  let chunks = [];
  let totalBytes = 0;
  let closed = false;

  const flushLine = (buf) => {
    const text = buf.toString('utf8').trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (err) {
      onError(new Error(`Invalid JSON-RPC line from codex app-server: ${err.message}`));
      return;
    }
    onMessage(msg);
  };

  const onData = (chunk) => {
    if (closed) return;
    let start = 0;
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk[i] === 0x0a) {
        const piece = chunk.subarray(start, i);
        if (totalBytes + piece.length > MAX_LINE_BYTES) {
          onError(new Error('JSON-RPC line exceeded maximum allowed size'));
          return;
        }
        const full = chunks.length ? Buffer.concat([...chunks, piece]) : piece;
        chunks = [];
        totalBytes = 0;
        flushLine(full);
        start = i + 1;
      }
    }
    if (start < chunk.length) {
      const rem = chunk.subarray(start);
      if (totalBytes + rem.length > MAX_LINE_BYTES) {
        onError(new Error('JSON-RPC line exceeded maximum allowed size'));
        return;
      }
      chunks.push(rem);
      totalBytes += rem.length;
    }
  };

  stream.on('data', onData);
  return {
    close() {
      if (closed) return;
      closed = true;
      stream.off('data', onData);
      chunks = [];
      totalBytes = 0;
    },
  };
}

/**
 * Isolated JSON-RPC client for `codex app-server` using its default stdio transport.
 *
 * Non-interference invariants enforced at the transport layer:
 * 1. Never installs or triggers Codex hooks on the user's running sessions.
 * 2. Refuses EVERY server-initiated tool/permission/approval request (-32601).
 * 3. Only permits explicitly requested `turn/start` calls (`allowedTurns`).
 *    Any unrequested continuation/subagent turn aborts and kills the child.
 * 4. Every inference thread is strictly `ephemeral: true` and `sandbox: "read-only"`,
 *    so zero session files are created in `~/.codex/sessions/`.
 */
export class CodexAppServerClient {
  constructor(child) {
    this.child = child;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.allowedTurns = new Set();
    this.closed = false;
    this.closing = false;
    this.failure = null;

    const rejectPending = (err) => {
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(err);
      }
      this.pending.clear();
    };

    const fail = (err) => {
      if (this.failure || this.closed) return;
      this.failure = err;
      rejectPending(err);
      this.reader?.close();
      try { child.kill(); } catch {}
    };

    this.exited = new Promise((resolve) => {
      const done = () => {
        if (this.closed) return;
        this.closed = true;
        this.reader?.close();
        rejectPending(this.failure || new Error('codex app-server transport closed'));
        resolve();
      };
      child.once('exit', (code, signal) => {
        if (!this.failure && !this.closing && (code !== 0 || signal)) {
          this.failure = new Error(`codex app-server exited ${signal ? `with signal ${signal}` : `with code ${code}`}`);
        }
        done();
      });
      child.once('error', (err) => {
        this.failure ||= err;
        done();
      });
    });

    this.reader = attachLineReader(child.stdout, (msg) => {
      const waiter = this.pending.get(msg.id);
      if (waiter && !msg.method) {
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) {
          if (waiter.method === 'turn/start') this.allowedTurns.delete(waiter.threadId);
          waiter.reject(new Error(`codex ${waiter.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }

      if (msg.method) {
        if (msg.method === 'turn/started') {
          const tid = msg.params?.threadId;
          if (!this.allowedTurns.delete(tid)) {
            const err = new Error('Codex probe attempted an unrequested turn; aborting to prevent side effects');
            err.code = 'UNREQUESTED_TURN';
            fail(err);
            return;
          }
        }
        // Strictly reject ANY server-initiated tool/permission/approval request.
        if (msg.id !== undefined) {
          this.write({
            id: msg.id,
            error: {
              code: -32601,
              message: 'codex-fingerprint probes are strictly read-only text-only and never grant tool permissions',
            },
          });
        }
        for (const fn of this.listeners) {
          try { fn(msg); } catch {}
        }
      }
    }, fail);

    // Startup logs can contain private configuration. Never forward them to the UI.
    child.stderr?.resume();
    child.stdin.on('error', (err) => {
      if (!this.closing) fail(err);
    });
  }

  write(obj) {
    if (this.failure) throw this.failure;
    if (!this.closed) {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    }
  }

  request(method, params = {}, timeoutMs = 20000) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('codex app-server transport is closed'));
    if (method === 'turn/start') {
      this.allowedTurns.add(params.threadId);
    }
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (method === 'turn/start') this.allowedTurns.delete(params.threadId);
        reject(new Error(`codex ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, threadId: params.threadId });
      try {
        this.write({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (method === 'turn/start') this.allowedTurns.delete(params.threadId);
        reject(err);
      }
    });
  }

  async close() {
    if (this.closed) return;
    this.closing = true;
    try { this.child.stdin.end(); } catch {}
    let timer;
    await Promise.race([
      this.exited,
      new Promise((r) => { timer = setTimeout(r, 1500); }),
    ]);
    clearTimeout(timer);
    if (!this.closed) {
      try { this.child.kill(); } catch {}
      await Promise.race([
        this.exited,
        new Promise((r) => { timer = setTimeout(r, 2000); }),
      ]);
      clearTimeout(timer);
    }
    this.reader?.close();
  }
}

function codexChildEnvironment(runtime, env) {
  const childEnv = { ...env, CODEX_FP_PROBE_PROCESS: '1' };
  // A JavaScript CLI or npm shim runs with the bundled Node runtime. A native
  // Codex binary must never inherit Electron's special startup mode.
  if (process.versions.electron && runtime.command === process.execPath && runtime.args.length) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  }
  return childEnv;
}

export async function openCodexAppServer({ codexPath = null, env = process.env, signal } = {}) {
  const runtime = await resolveCodexRuntime(codexPath, env);
  signal?.throwIfAborted();
  // Both legacy and current Codex use stdio by default. Omitting transport
  // flags avoids the --stdio / --listen spelling differences between releases.
  const child = spawn(runtime.command, [...runtime.args, 'app-server'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: codexChildEnvironment(runtime, env),
    signal,
  });
  const client = new CodexAppServerClient(child);
  try {
    const initResult = await client.request('initialize', {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: true },
    });
    client.write({ method: 'initialized' });
    client.initResult = initResult;
    return client;
  } catch (err) {
    await client.close();
    throw err;
  }
}

/**
 * Read-only listing of Codex threads (never modifies or interrupts any session).
 */
export async function listCodexSessions({ limit = 20, codexPath = null, env = process.env, connect = openCodexAppServer, includeAccount = false } = {}) {
  const client = await connect({ codexPath, env });
  try {
    const [listResp, cfgResp, accountResp] = await Promise.all([
      client.request('thread/list', { limit }),
      client.request('config/read', { includeLayers: false }).catch(() => ({ config: {} })),
      includeAccount
        ? client.request('account/read', { refreshToken: false }, 5000).catch(() => null)
        : null,
    ]);
    const sessions = (listResp?.data || [])
      .filter((t) => !t.ephemeral)
      .map((t) => ({
        id: t.id,
        name: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : null,
        model: t.model || null,
        provider: t.modelProvider || null,
        reasoningEffort: t.reasoningEffort ?? null,
        cwd: t.cwd || null,
        updatedAt: t.updatedAt || null,
        createdAt: t.createdAt || null,
        sessionId: t.sessionId || null,
      }));
    return {
      userAgent: client.initResult?.userAgent || null,
      codexHome: client.initResult?.codexHome || null,
      defaultConfig: {
        model: cfgResp?.config?.model || null,
        provider: cfgResp?.config?.model_provider || 'openai',
        reasoningEffort: cfgResp?.config?.model_reasoning_effort || null,
      },
      sessions,
      ...(includeAccount ? {
        authStatus: accountResp?.account != null
          ? 'signed_in'
          : accountResp?.account === null && accountResp?.requiresOpenaiAuth === true
            ? 'signed_out'
            : accountResp?.account === null && accountResp?.requiresOpenaiAuth === false
              ? 'not_required'
              : 'unknown',
      } : {}),
    };
  } finally {
    await client.close();
  }
}

/**
 * Read-only metadata inspection of a specific Codex thread including its latest
 * completed turn boundary (so we can create an in-memory ephemeral fork at that
 * exact boundary without touching or pausing the live thread).
 */
export async function readSourceThreadMetadata(client, threadId) {
  const { thread } = await client.request('thread/read', { threadId, includeTurns: false });
  if (!thread || thread.id !== threadId) {
    throw new Error(`Codex thread ${threadId} not found`);
  }
  const turnsResp = await client.request('thread/turns/list', {
    threadId,
    limit: 10,
    itemsView: 'notLoaded',
    sortDirection: 'desc',
  }, 45000);
  const turns = Array.isArray(turnsResp?.data) ? turnsResp.data : [];
  // Active turns in live Codex sessions can appear in rollout metadata with
  // status === 'interrupted' and completedAt === null, which thread/fork
  // rejects as an in-progress turn. Prefer genuinely finished turns.
  const isFinishedTurn = (t) => {
    if (!t || typeof t.id !== 'string') return false;
    if (t.status === 'inProgress') return false;
    if (Object.hasOwn(t, 'completedAt') && t.completedAt === null) return false;
    return t.status === 'completed' || t.status === 'failed' || t.status === 'interrupted';
  };
  const lastCompletedTurn = turns.find((t) => t.status === 'completed' && (!Object.hasOwn(t, 'completedAt') || t.completedAt !== null))
    || turns.find(isFinishedTurn)
    || null;
  const inProgressTurn = turns.find((t) => t.status === 'inProgress' || (Object.hasOwn(t, 'completedAt') && t.completedAt === null)) || null;
  return {
    threadId: thread.id,
    name: typeof thread.name === 'string' && thread.name.trim() ? thread.name.trim() : null,
    model: thread.model || null,
    provider: thread.modelProvider || 'openai',
    reasoningEffort: thread.reasoningEffort ?? null,
    serviceTier: thread.serviceTier ?? null,
    cwd: thread.cwd || os.homedir(),
    cacheSessionId: UUID_RE.test(thread.sessionId || '') ? thread.sessionId : null,
    lastCompletedTurnId: lastCompletedTurn?.id || null,
    hasInProgressTurn: Boolean(inProgressTurn),
    recentTurnCount: turns.length,
    updatedAt: thread.updatedAt || null,
  };
}

/**
 * Executes a single isolated, text-only turn on an already-created ephemeral
 * thread and returns the raw text, latency metrics, and token/cache usage.
 */
export async function runSingleProbeTurn(client, threadId, { promptText, timeoutMs = 180000 } = {}) {
  const startedAt = Date.now();
  let firstDeltaAt = null;
  let finalText = null;
  const otherText = [];
  let turnId = null;
  let settled = false;
  const usageByTurn = new Map();

  let resolveDone;
  let rejectDone;
  const completed = new Promise((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  completed.catch(() => {});

  const fail = (err) => {
    if (settled) return;
    settled = true;
    rejectDone(err instanceof Error ? err : new Error(String(err)));
  };

  const onMessage = (msg) => {
    const p = msg.params;
    if (p?.threadId !== threadId) return;

    if (msg.method === 'thread/tokenUsage/updated' && typeof p.turnId === 'string') {
      const last = p.tokenUsage?.last;
      if (last) {
        usageByTurn.set(p.turnId, {
          inputTokens: last.inputTokens ?? null,
          cachedInputTokens: last.cachedInputTokens ?? null,
          outputTokens: last.outputTokens ?? null,
          cacheWriteInputTokens: last.cacheWriteInputTokens ?? null,
        });
      }
    }

    if (msg.method === 'item/agentMessage/delta' || msg.method === 'item/reasoning/summaryTextDelta') {
      if (firstDeltaAt === null) firstDeltaAt = Date.now();
    }

    if (msg.method === 'item/started') {
      const itemType = p.item?.type;
      if (!['userMessage', 'agentMessage', 'reasoning'].includes(itemType)) {
        fail(new ProbeOutputError('tool_attempted', `Probe attempted disallowed item type "${itemType}"; aborted`));
        return;
      }
    }

    if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
      if (firstDeltaAt === null) firstDeltaAt = Date.now();
      if (p.item.phase === 'final_answer' || p.item.phase === 'final') {
        finalText = p.item.text;
      } else if (!p.item.phase && typeof p.item.text === 'string') {
        otherText.push(p.item.text);
      }
    }

    if (msg.method === 'turn/completed') {
      if (turnId && p.turn?.id !== turnId) return;
      if (p.turn?.status !== 'completed') {
        fail(new ProbeOutputError('turn_incomplete', `Probe turn ended with status "${p.turn?.status}"`));
        return;
      }
      if (!settled) {
        settled = true;
        resolveDone(finalText ?? (otherText.length === 1 ? otherText[0] : otherText.join('\n')));
      }
    }

    if (msg.method === 'error' && !p.willRetry) {
      fail(new ProbeOutputError('inference_error', p.message || 'Codex probe inference failed'));
    }
  };

  client.listeners.add(onMessage);
  client.exited.then(() => fail(new Error('Codex probe transport exited before turn completion')));
  const timer = setTimeout(() => {
    fail(new ProbeOutputError('timeout', `Probe turn timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const startResp = await client.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: promptText }],
    }, Math.min(20000, timeoutMs));
    turnId = startResp?.turn?.id || null;
    const text = await completed;
    const finishedAt = Date.now();
    if (typeof text !== 'string' || !text.trim()) {
      throw new ProbeOutputError('missing_final_answer', 'Probe did not return a text answer');
    }
    const usage = turnId ? (usageByTurn.get(turnId) || null) : null;
    return {
      text,
      turnId,
      durationMs: finishedAt - startedAt,
      ttftMs: firstDeltaAt ? firstDeltaAt - startedAt : null,
      usage,
      cacheHit: usage && typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens > 0 : null,
    };
  } finally {
    clearTimeout(timer);
    client.listeners.delete(onMessage);
    if (turnId && !client.closed) {
      await client.request('turn/interrupt', { threadId, turnId }, 1000).catch(() => {});
    }
  }
}

/**
 * Collects K non-intrusive fingerprint samples from Codex in either:
 * - `fork` mode: in-memory ephemeral fork of a real working Codex session at its
 *   latest completed turn (never mutates, pauses, or writes to disk).
 * - `fresh` mode: isolated in-memory ephemeral thread with declared model/effort.
 * - `exec` mode: fallback using `codex exec --ephemeral --sandbox read-only`.
 */
export async function collectCodexProbeSamples({
  mode = 'fresh',
  threadId = null,
  model = null,
  provider = null,
  reasoningEffort = null,
  cwd = null,
  samples = 2,
  sampleCounts = [300, 311, 296],
  languages = ['en', 'zh'],
  timeoutMs = 180000,
  codexPath = null,
  env = process.env,
  connect = openCodexAppServer,
  useCacheTransport = true,
  onProgress = null,
} = {}) {
  const k = Math.max(1, Math.min(5, Number(samples) || 2));
  const counts = Array.from({ length: k }, (_, i) => sampleCounts[i % sampleCounts.length]);
  const langs = Array.from({ length: k }, (_, i) => languages[i % languages.length]);

  if (mode === 'exec') {
    return collectViaCodexExec({
      model, reasoningEffort, cwd, counts, langs, timeoutMs, codexPath, env, onProgress,
    });
  }

  let effectiveMode = mode;
  let sourceMeta = null;
  let declared = {
    model: model || null,
    provider: provider || null,
    reasoningEffort: reasoningEffort || null,
    serviceTier: null,
    cwd: cwd || os.homedir(),
    threadId: threadId || null,
    threadName: null,
    lastTurnId: null,
    cacheScope: 'native',
  };

  // Pre-inspect source thread or default config once (read-only)
  const metaClient = await connect({ codexPath, env });
  try {
    if (effectiveMode === 'fork') {
      if (!threadId) {
        const listResp = await metaClient.request('thread/list', { limit: 10 });
        const latest = (listResp?.data || []).find((t) => !t.ephemeral);
        if (!latest) {
          throw new Error('No persisted Codex session found to fork; use --mode fresh instead');
        }
        threadId = latest.id;
      }
      sourceMeta = await readSourceThreadMetadata(metaClient, threadId);
      if (!sourceMeta.lastCompletedTurnId) {
        // Thread has no completed turns yet; fall back cleanly to fresh ephemeral
        // probe with the thread's exact declared model/provider/effort.
        effectiveMode = 'fresh';
      }
      declared = {
        model: model || sourceMeta.model,
        provider: provider || sourceMeta.provider,
        reasoningEffort: reasoningEffort ?? sourceMeta.reasoningEffort,
        serviceTier: sourceMeta.serviceTier,
        cwd: cwd || sourceMeta.cwd,
        threadId: sourceMeta.threadId,
        threadName: sourceMeta.name,
        lastTurnId: sourceMeta.lastCompletedTurnId,
        cacheScope: 'native_fork',
      };
    } else {
      const cfgResp = await metaClient.request('config/read', { includeLayers: false }).catch(() => ({ config: {} }));
      declared = {
        model: model || cfgResp?.config?.model || null,
        provider: provider || cfgResp?.config?.model_provider || 'openai',
        reasoningEffort: reasoningEffort ?? cfgResp?.config?.model_reasoning_effort ?? null,
        serviceTier: null,
        cwd: cwd || process.cwd(),
        threadId: null,
        threadName: null,
        lastTurnId: null,
        cacheScope: 'fresh_ephemeral',
      };
    }
  } finally {
    await metaClient.close();
  }

  const collected = [];
  const errors = [];

  for (let i = 0; i < k; i += 1) {
    const expectedCount = counts[i];
    const language = langs[i];
    onProgress?.({ stage: 'sample_start', index: i + 1, total: k, expectedCount, language, mode: effectiveMode });

    let client = null;
    let cacheTransport = null;
    try {
      client = await connect({ codexPath, env });
      let probeThreadId;
      let effectiveResp;

      if (effectiveMode === 'fork' && sourceMeta) {
        if (useCacheTransport) {
          cacheTransport = await prepareCacheTransport(client, sourceMeta, env);
        }
        const forkParams = {
          threadId: sourceMeta.threadId,
          lastTurnId: sourceMeta.lastCompletedTurnId,
          ephemeral: true,
          excludeTurns: true,
          sandbox: 'read-only',
          approvalPolicy: 'untrusted',
          model: declared.model,
          modelProvider: declared.provider,
          cwd: declared.cwd,
          ...(declared.reasoningEffort || cacheTransport ? {
            config: {
              ...(declared.reasoningEffort ? { model_reasoning_effort: declared.reasoningEffort } : {}),
              ...(cacheTransport ? { openai_base_url: cacheTransport.url } : {}),
            },
          } : {}),
        };
        effectiveResp = await client.request('thread/fork', forkParams, 60000);
        if (!effectiveResp?.thread?.ephemeral || !effectiveResp?.thread?.id || effectiveResp.thread.id === sourceMeta.threadId) {
          throw new Error('Codex did not return an isolated ephemeral fork thread');
        }
        probeThreadId = effectiveResp.thread.id;
        cacheTransport?.authorize(probeThreadId);
        declared.cacheScope = cacheTransport ? 'source_session' : 'native_fork';
      } else {
        const startParams = {
          ephemeral: true,
          sandbox: 'read-only',
          approvalPolicy: 'untrusted',
          cwd: declared.cwd,
          ...(declared.model ? { model: declared.model } : {}),
          ...(declared.provider ? { modelProvider: declared.provider } : {}),
          ...(declared.reasoningEffort ? { config: { model_reasoning_effort: declared.reasoningEffort } } : {}),
        };
        effectiveResp = await client.request('thread/start', startParams, 30000);
        if (!effectiveResp?.thread?.ephemeral || !effectiveResp?.thread?.id) {
          throw new Error('Codex did not return an isolated ephemeral thread');
        }
        probeThreadId = effectiveResp.thread.id;
      }

      // Capture effective runtime metadata reported by Codex
      if (effectiveResp.model) declared.model = effectiveResp.model;
      if (effectiveResp.modelProvider) declared.provider = effectiveResp.modelProvider;
      if (effectiveResp.reasoningEffort !== undefined) declared.reasoningEffort = effectiveResp.reasoningEffort;
      if (effectiveResp.serviceTier !== undefined) declared.serviceTier = effectiveResp.serviceTier;

      const promptText = buildProbePrompt({ count: expectedCount, language, mode: effectiveMode });
      const turnResult = await runSingleProbeTurn(client, probeThreadId, { promptText, timeoutMs });
      const parsed = parseStrictProbeReply(turnResult.text, expectedCount);

      collected.push({
        index: i,
        expected_count: expectedCount,
        language,
        text: parsed.normalizedText,
        numbers: parsed.numbers,
        stats: parsed.stats,
        durationMs: turnResult.durationMs,
        ttftMs: turnResult.ttftMs,
        usage: turnResult.usage,
        cacheHit: turnResult.cacheHit,
      });

      onProgress?.({
        stage: 'sample_done',
        index: i + 1,
        total: k,
        validCount: parsed.stats.validCount,
        durationMs: turnResult.durationMs,
        ttftMs: turnResult.ttftMs,
        cacheHit: turnResult.cacheHit,
      });
    } catch (err) {
      errors.push({
        index: i,
        expectedCount,
        language,
        code: err.code || 'probe_error',
        message: err.message,
      });
      onProgress?.({ stage: 'sample_error', index: i + 1, total: k, message: err.message });
    } finally {
      if (client) await client.close().catch(() => {});
      if (cacheTransport) await cacheTransport.close().catch(() => {});
    }
  }

  return {
    requestedMode: mode,
    effectiveMode,
    declared,
    samples: collected,
    errors,
  };
}

async function collectViaCodexExec({
  model, reasoningEffort, cwd, counts, langs, timeoutMs, codexPath, env, onProgress,
}) {
  const runtime = await resolveCodexRuntime(codexPath, env);
  const collected = [];
  const errors = [];
  const workdir = cwd || process.cwd();

  for (let i = 0; i < counts.length; i += 1) {
    const expectedCount = counts[i];
    const language = langs[i];
    const promptText = buildProbePrompt({ count: expectedCount, language, mode: 'fresh' });
    onProgress?.({ stage: 'sample_start', index: i + 1, total: counts.length, expectedCount, language, mode: 'exec' });

    const args = [
      'exec',
      '--ephemeral',
      '--sandbox', 'read-only',
      '--skip-git-repo-check',
      '--json',
      '-C', workdir,
    ];
    if (model) args.push('-m', model);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    args.push(promptText);

    const startedAt = Date.now();
    try {
      const output = await new Promise((resolve, reject) => {
        const child = spawn(runtime.command, [...runtime.args, ...args], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: codexChildEnvironment(runtime, env),
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill();
          reject(new ProbeOutputError('timeout', `codex exec timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
        child.once('error', (err) => { clearTimeout(timer); reject(err); });
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(`codex exec exited with code ${code}: ${stderr.slice(0, 300)}`));
          } else {
            resolve(stdout);
          }
        });
      });

      let finalText = null;
      let usage = null;
      for (const line of output.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed);
          if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
            finalText = ev.item.text;
          } else if (ev.type === 'turn.completed' && ev.usage) {
            usage = {
              inputTokens: ev.usage.input_tokens ?? null,
              cachedInputTokens: ev.usage.cached_input_tokens ?? null,
              outputTokens: ev.usage.output_tokens ?? null,
            };
          }
        } catch {}
      }

      const parsed = parseStrictProbeReply(finalText || '', expectedCount);
      collected.push({
        index: i,
        expected_count: expectedCount,
        language,
        text: parsed.normalizedText,
        numbers: parsed.numbers,
        stats: parsed.stats,
        durationMs: Date.now() - startedAt,
        ttftMs: null,
        usage,
        cacheHit: usage && typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens > 0 : null,
      });
    } catch (err) {
      errors.push({ index: i, expectedCount, language, code: err.code || 'exec_error', message: err.message });
    }
  }

  return {
    requestedMode: 'exec',
    effectiveMode: 'exec',
    declared: {
      model: model || null,
      provider: 'openai',
      reasoningEffort: reasoningEffort || null,
      serviceTier: null,
      cwd: workdir,
      threadId: null,
      threadName: null,
      lastTurnId: null,
      cacheScope: 'codex_exec_ephemeral',
    },
    samples: collected,
    errors,
  };
}
