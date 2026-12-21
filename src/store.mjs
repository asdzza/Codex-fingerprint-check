import path from 'node:path';
import { EventEmitter } from 'node:events';
import { mkdir, appendFile, readFile, writeFile, rename, unlink } from 'node:fs/promises';

export class FingerprintStore extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dataDir = dataDir;
    this.historyPath = path.join(dataDir, 'history.jsonl');
    this.alertsPath = path.join(dataDir, 'alerts.json');
  }

  async ensureDir() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
  }

  async appendRecord(record) {
    await this.ensureDir();
    const entry = {
      id: record.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: record.timestamp || new Date().toISOString(),
      ...record,
    };
    await appendFile(this.historyPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
    this.emit('record', entry);

    if (entry.verdict === 'MISMATCH_ROUTED' || entry.confirmedMismatch) {
      await this.addAlert({
        id: `alert-${entry.id}`,
        recordId: entry.id,
        timestamp: entry.timestamp,
        threadId: entry.declared?.threadId || null,
        threadName: entry.declared?.threadName || null,
        declaredModel: entry.declaredModel,
        predictedModel: entry.predictedModel,
        confidence: entry.confidence,
        confirmed: Boolean(entry.confirmedMismatch),
        summary: entry.summary,
        acknowledged: false,
      });
    }
    return entry;
  }

  async readHistory({ limit = 50, threadId = null, verdict = null } = {}) {
    let raw = '';
    try {
      raw = await readFile(this.historyPath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const items = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (threadId && obj.declared?.threadId !== threadId) continue;
        if (verdict && obj.verdict !== verdict) continue;
        items.push(obj);
      } catch {}
    }
    items.reverse();
    return limit > 0 ? items.slice(0, limit) : items;
  }

  async readAlerts() {
    try {
      const raw = await readFile(this.alertsPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async writeAlerts(alerts) {
    await this.ensureDir();
    const tmp = `${this.alertsPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(alerts.slice(0, 200), null, 2) + '\n', { mode: 0o600 });
    try {
      await rename(tmp, this.alertsPath);
    } finally {
      await unlink(tmp).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    }
  }

  async addAlert(alert) {
    const alerts = await this.readAlerts();
    alerts.unshift(alert);
    await this.writeAlerts(alerts);
    this.emit('alert', alert);
    return alert;
  }

  async acknowledgeAlert(alertId) {
    const alerts = await this.readAlerts();
    const target = alerts.find((a) => a.id === alertId);
    if (!target) return false;
    target.acknowledged = true;
    target.acknowledgedAt = new Date().toISOString();
    await this.writeAlerts(alerts);
    this.emit('alert_ack', target);
    return true;
  }
}
