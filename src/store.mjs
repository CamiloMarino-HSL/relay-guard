import { DatabaseSync } from 'node:sqlite';
import { canonical, validateEvent, retryDelay, retryable } from '../public/contract.js';
import { digest } from './security.mjs';

export class Store {
  constructor(path = ':memory:', { now = () => Date.now(), maxAttempts = 4, baseDelay = 1000 } = {}) {
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError('maxAttempts must be a positive safe integer.');
    if (!Number.isSafeInteger(baseDelay) || baseDelay < 1) throw new RangeError('baseDelay must be a positive number of milliseconds.');
    this.now = now; this.maxAttempts = maxAttempts; this.baseDelay = baseDelay;
    this.statements = new Map();
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
        status TEXT NOT NULL, issues TEXT NOT NULL DEFAULT '[]', attempts INTEGER NOT NULL DEFAULT 0,
        cycle_attempts INTEGER NOT NULL DEFAULT 0, duplicates INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, next_at INTEGER,
        lease_until INTEGER, last_error TEXT, last_status INTEGER);
      CREATE INDEX IF NOT EXISTS events_due ON events(status, next_at);
      CREATE INDEX IF NOT EXISTS events_recent ON events(created_at DESC, id);
      CREATE TABLE IF NOT EXISTS attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL REFERENCES events(id),
        number INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, status INTEGER,
        outcome TEXT, detail TEXT, UNIQUE(event_id, number));
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event_id TEXT,
        action TEXT NOT NULL, detail TEXT NOT NULL, previous_hash TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO settings VALUES ('demo_health','down');`);
  }
  prepare(sql) {
    if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql));
    return this.statements.get(sql);
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  log(eventId, action, detail) {
    const previous = this.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get()?.hash || '0'.repeat(64);
    const record = { at: this.now(), event_id: eventId, action, detail, previous_hash: previous };
    const hash = digest(canonical(record));
    this.prepare('INSERT INTO audit (at,event_id,action,detail,previous_hash,hash) VALUES (?,?,?,?,?,?)')
      .run(record.at, eventId, action, canonical(detail), previous, hash);
  }
  ingest(payload) {
    // An unusable identity cannot be quarantined or deduplicated safely.
    if (!payload || typeof payload.id !== 'string' || !/^[a-zA-Z0-9._:-]{1,120}$/.test(payload.id)) {
      return { code: 400, error: 'A valid event id is required.', issues: validateEvent(payload) };
    }
    const serialized = canonical(payload), hash = digest(serialized), now = this.now();
    return this.transaction(() => {
      const existing = this.prepare('SELECT * FROM events WHERE id=?').get(payload.id);
      if (existing) {
        if (existing.payload_hash !== hash) {
          this.log(payload.id, 'identity_conflict', { message: 'Same id, different payload. Original preserved.' });
          return { code: 409, error: 'This event id already exists with different content.' };
        }
        this.prepare('UPDATE events SET duplicates=duplicates+1, updated_at=? WHERE id=?').run(now, payload.id);
        this.log(payload.id, 'duplicate_blocked', { message: 'Acknowledged without scheduling another delivery.' });
        return { code: 200, duplicate: true, id: payload.id };
      }
      const issues = validateEvent(payload), status = issues.length ? 'quarantined' : 'queued';
      this.prepare('INSERT INTO events (id,payload,payload_hash,status,issues,created_at,updated_at,next_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(payload.id, serialized, hash, status, JSON.stringify(issues), now, now, issues.length ? null : now);
      this.log(payload.id, issues.length ? 'contract_rejected' : 'accepted', { issues, payload_hash: hash });
      return { code: issues.length ? 422 : 202, id: payload.id, status, issues };
    });
  }
  decode(row) {
    if (!row) return null;
    return { ...row, payload: JSON.parse(row.payload), issues: JSON.parse(row.issues) };
  }
  get(id) {
    const event = this.decode(this.prepare('SELECT * FROM events WHERE id=?').get(id));
    if (!event) return null;
    return { ...event, history: this.prepare('SELECT * FROM attempts WHERE event_id=? ORDER BY number').all(id) };
  }
  list() { return this.prepare('SELECT * FROM events ORDER BY created_at DESC, id LIMIT 200').all().map(row => this.decode(row)); }
  stats() {
    const counts = { total: 0, queued: 0, delivering: 0, retrying: 0, delivered: 0, dead: 0, quarantined: 0, duplicates: 0 };
    for (const row of this.prepare('SELECT status, COUNT(*) n, SUM(duplicates) dup FROM events GROUP BY status').all()) {
      counts[row.status] = Number(row.n); counts.total += Number(row.n); counts.duplicates += Number(row.dup);
    }
    return counts;
  }
  claim() {
    return this.transaction(() => {
      const now = this.now();
      for (const row of this.prepare("SELECT * FROM events WHERE status='delivering' AND lease_until<=?").all(now)) {
        const status = row.cycle_attempts >= this.maxAttempts ? 'dead' : 'retrying';
        this.prepare('UPDATE events SET status=?, next_at=?, lease_until=NULL, last_error=?, updated_at=? WHERE id=?')
          .run(status, status === 'dead' ? null : now, 'Worker lease expired; delivery outcome unknown.', now, row.id);
        this.prepare("UPDATE attempts SET finished_at=?, status=0, outcome='unknown', detail='Worker lease expired' WHERE event_id=? AND number=? AND finished_at IS NULL").run(now, row.id, row.attempts);
        this.log(row.id, 'lease_recovered', { status, attempt: row.attempts });
      }
      const row = this.prepare("SELECT * FROM events WHERE status IN ('queued','retrying') AND next_at<=? ORDER BY next_at, created_at LIMIT 1").get(now);
      if (!row) return null;
      this.prepare("UPDATE events SET status='delivering', attempts=attempts+1, cycle_attempts=cycle_attempts+1, lease_until=?, updated_at=? WHERE id=?")
        .run(now + 30000, now, row.id);
      this.prepare('INSERT INTO attempts (event_id,number,started_at) VALUES (?,?,?)').run(row.id, row.attempts + 1, now);
      this.log(row.id, 'delivery_started', { attempt: row.attempts + 1 });
      return this.get(row.id);
    });
  }
  finish(id, attempt, result) {
    return this.transaction(() => {
      const row = this.get(id);
      if (!row || row.status !== 'delivering' || row.attempts !== attempt) return false;
      const now = this.now(), success = result.status >= 200 && result.status < 300;
      const retry = !success && retryable(result.status) && row.cycle_attempts < this.maxAttempts;
      const status = success ? 'delivered' : retry ? 'retrying' : 'dead';
      const next = retry ? now + retryDelay(row.cycle_attempts, this.baseDelay) : null;
      const detail = String(result.detail || '').slice(0, 500);
      this.prepare('UPDATE events SET status=?, next_at=?, lease_until=NULL, updated_at=?, last_error=?, last_status=? WHERE id=?')
        .run(status, next, now, success ? null : detail, result.status, id);
      this.prepare('UPDATE attempts SET finished_at=?, status=?, outcome=?, detail=? WHERE event_id=? AND number=?')
        .run(now, result.status, status, detail, id, attempt);
      this.log(id, success ? 'delivered' : retry ? 'retry_scheduled' : 'dead_lettered', { attempt, status: result.status, next_at: next, detail });
      return true;
    });
  }
  replay(id) {
    return this.transaction(() => {
      const row = this.get(id);
      if (!row) return { code: 404, error: 'Event not found.' };
      if (!['dead', 'retrying'].includes(row.status)) return { code: 409, error: 'Only dead-letter or retrying events can be replayed.' };
      this.prepare("UPDATE events SET status='queued', cycle_attempts=0, next_at=?, updated_at=? WHERE id=?").run(this.now(), this.now(), id);
      this.log(id, 'replay_requested', { message: 'Original payload and idempotency key preserved.', previous_status: row.status });
      return { code: 202, id, status: 'queued' };
    });
  }
  demoHealth() { return this.prepare("SELECT value FROM settings WHERE key='demo_health'").get().value; }
  setDemoHealth(value) {
    if (!['up', 'down'].includes(value)) throw new Error('Invalid health');
    this.transaction(() => {
      this.prepare("UPDATE settings SET value=? WHERE key='demo_health'").run(value);
      this.log(null, 'demo_destination_changed', { health: value });
    });
  }
  evidence() {
    // Export one consistent database snapshot, not the UI's 200-event window.
    // Bulk-load attempts instead of issuing one query per event.
    return this.transaction(() => {
      const histories = new Map();
      for (const attempt of this.prepare('SELECT * FROM attempts ORDER BY event_id, number').all()) {
        if (!histories.has(attempt.event_id)) histories.set(attempt.event_id, []);
        histories.get(attempt.event_id).push(attempt);
      }
      const events = this.prepare('SELECT * FROM events ORDER BY created_at DESC, id').all()
        .map(row => ({ ...this.decode(row), history: histories.get(row.id) || [] }));
      const audit = this.prepare('SELECT * FROM audit ORDER BY seq').all().map(row => ({ ...row, detail: JSON.parse(row.detail) }));
      return { format: 'relayguard-evidence-v1', exported_at: this.now(), stats: this.stats(), events, audit,
        note: 'SHA-256 chain detects edits relative to a trusted head. It is not a digital signature or protection against an administrator rewriting the full chain.' };
    });
  }
  close() { this.db.close(); }
}

export function verifyEvidence(bundle) {
  if (!bundle || bundle.format !== 'relayguard-evidence-v1' || !Array.isArray(bundle.audit)) return false;
  let previous = '0'.repeat(64), sequence = 1;
  try {
    for (const row of bundle.audit) {
      const { at, event_id, action, detail, previous_hash } = row;
      if (row.seq !== sequence++ || previous_hash !== previous || digest(canonical({ at, event_id, action, detail, previous_hash })) !== row.hash) return false;
      previous = row.hash;
    }
  } catch {
    return false;
  }
  return true;
}
