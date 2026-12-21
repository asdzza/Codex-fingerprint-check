import { EventEmitter } from 'node:events';
import { listCodexSessions } from './codex-client.mjs';
import { executeProbeCheck } from './probe-runner.mjs';

/**
 * Passive, completely non-intrusive Codex session watcher.
 *
 * Polls `thread/list` read-only at a configurable interval. Whenever an active
 * Codex session advances (`updatedAt` changes) and the cooldown gap has elapsed,
 * triggers an isolated ephemeral `fork` probe in a separate child process.
 *
 * Guarantees:
 * - Zero Codex hooks installed.
 * - Zero disruption, pausing, or context injection on active Codex threads.
 * - At most 1 in-flight probe per thread at any time.
 */
export class PassiveCodexWatcher extends EventEmitter {
  constructor({
    config,
    registry,
    store,
    intervalMs = 60000,
    minGapMs = 300000,
    samples = 2,
    backends = 'auto',
    operatingPoint = 'default',
    confirmRetries = 1,
    targetThreadId = null,
    env = process.env,
  }) {
    super();
    this.config = config;
    this.registry = registry;
    this.store = store;
    this.intervalMs = Math.max(5000, intervalMs);
    this.minGapMs = Math.max(15000, minGapMs);
    this.samples = samples;
    this.backends = backends;
    this.operatingPoint = operatingPoint;
    this.confirmRetries = confirmRetries;
    this.targetThreadId = targetThreadId;
    this.env = env;

    this.running = false;
    this.timer = null;
    this.inFlight = new Set();
    this.lastSeenUpdatedAt = new Map();
    this.lastProbedAt = new Map();
    this.probeCount = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.emit('started', {
      intervalMs: this.intervalMs,
      minGapMs: this.minGapMs,
      targetThreadId: this.targetThreadId,
    });
    this._tick().catch(() => {});
    this.timer = setInterval(() => {
      this._tick().catch(() => {});
    }, this.intervalMs);
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.emit('stopped', { probeCount: this.probeCount });
  }

  async _tick() {
    if (!this.running) return;
    let listed;
    try {
      listed = await listCodexSessions({
        limit: 15,
        codexPath: this.config.codexPath,
        env: this.env,
      });
    } catch (err) {
      this.emit('error', new Error(`Watcher failed to list Codex sessions: ${err.message}`));
      return;
    }

    const now = Date.now();
    const candidates = listed.sessions.filter((s) => {
      if (this.targetThreadId) return s.id === this.targetThreadId;
      // Only consider sessions updated within the last 20 minutes as "active"
      const updatedMs = (s.updatedAt || 0) * 1000;
      return updatedMs > 0 && (now - updatedMs) <= 20 * 60 * 1000;
    });

    this.emit('poll', {
      at: new Date(now).toISOString(),
      totalSessions: listed.sessions.length,
      activeSessions: candidates.length,
    });

    for (const session of candidates) {
      if (!this.running) break;
      if (this.inFlight.has(session.id)) continue;

      const prevUpdated = this.lastSeenUpdatedAt.get(session.id);
      const lastProbe = this.lastProbedAt.get(session.id) || 0;
      const firstObservation = prevUpdated === undefined;
      const hasActivity = !firstObservation && session.updatedAt !== prevUpdated;
      const cooldownElapsed = (now - lastProbe) >= this.minGapMs;

      this.lastSeenUpdatedAt.set(session.id, session.updatedAt);

      // Probe immediately on first observation of an active session, or whenever
      // new activity occurs after cooldown has elapsed.
      if ((firstObservation && cooldownElapsed) || (hasActivity && cooldownElapsed)) {
        this._launchProbe(session);
      }
    }
  }

  _launchProbe(session) {
    this.inFlight.add(session.id);
    this.lastProbedAt.set(session.id, Date.now());
    this.emit('probe_start', {
      threadId: session.id,
      model: session.model,
      cwd: session.cwd,
      name: session.name,
    });

    executeProbeCheck({
      config: this.config,
      registry: this.registry,
      store: this.store,
      mode: 'fork',
      threadId: session.id,
      samples: this.samples,
      backends: this.backends,
      operatingPoint: this.operatingPoint,
      confirmRetries: this.confirmRetries,
      env: this.env,
    })
      .then((record) => {
        this.probeCount += 1;
        this.emit('probe_done', record);
      })
      .catch((err) => {
        this.emit('probe_error', { threadId: session.id, error: err.message });
      })
      .finally(() => {
        this.inFlight.delete(session.id);
      });
  }
}
