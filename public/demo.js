import { canonical, validateEvent, retryDelay, retryable } from './contract.js';
import { fixtures } from './fixtures.js';

const KEY = 'relayguard-demo-v1';
const allowedStatuses = new Set(['queued', 'delivering', 'retrying', 'delivered', 'dead', 'quarantined']);
function validSnapshot(saved) {
  if (!saved || !Array.isArray(saved.events) || saved.events.length > 200 || !Array.isArray(saved.audit) || saved.audit.length > 5000 || !['up', 'down'].includes(saved.health)) return false;
  const identities = new Set();
  for (const event of saved.events) {
    if (!event || !event.payload || typeof event.id !== 'string' || event.id !== event.payload.id || identities.has(event.id) || !allowedStatuses.has(event.status)) return false;
    if (!/^[a-zA-Z0-9._:-]{1,120}$/.test(event.id) || !Array.isArray(event.issues) || !event.issues.every(issue => typeof issue === 'string') || !Array.isArray(event.history)) return false;
    if (![event.attempts, event.cycle_attempts, event.duplicates, event.created_at, event.updated_at].every(n => Number.isSafeInteger(n) && n >= 0)) return false;
    if (event.status !== 'quarantined' && validateEvent(event.payload).length) return false;
    if (!event.history.every(attempt => attempt && Number.isSafeInteger(attempt.number) && Number.isFinite(attempt.started_at) && typeof attempt.detail === 'string')) return false;
    identities.add(event.id);
  }
  return saved.audit.every(row => row && Number.isFinite(row.at) && typeof row.action === 'string' && row.detail && typeof row.detail === 'object');
}
export class Demo {
  constructor(storage) {
    this.storage = null; this.events = []; this.audit = []; this.health = 'down'; this.offset = 0;
    try {
      this.storage = storage === undefined ? globalThis.localStorage : storage;
      const saved = JSON.parse(this.storage?.getItem(KEY) || 'null');
      if (validSnapshot(saved)) {
        this.events = saved.events; this.audit = saved.audit; this.health = saved.health;
      }
    } catch { /* Storage is optional; the demo also works in a private tab. */ }
  }
  now() { return Date.now() + this.offset; }
  save() {
    try { this.storage?.setItem(KEY, JSON.stringify({ events: this.events, audit: this.audit, health: this.health, offset: this.offset })); } catch { /* Memory-only fallback. */ }
  }
  log(id, action, detail = {}) {
    this.audit.push({ seq: this.audit.length + 1, at: this.now(), event_id: id, action, detail });
  }
  ingest(payload) {
    const issues = validateEvent(payload);
    if (!payload || typeof payload.id !== 'string' || !/^[a-zA-Z0-9._:-]{1,120}$/.test(payload.id)) throw new Error('Provide a valid event ID first.');
    const existing = this.events.find(e => e.id === payload.id);
    if (existing) {
      if (canonical(existing.payload) !== canonical(payload)) { this.log(payload.id, 'identity_conflict'); this.save(); throw new Error('Same ID, different content. Use a new event ID.'); }
      existing.duplicates++; this.log(payload.id, 'duplicate_blocked'); this.save(); return { duplicate: true, id: payload.id };
    }
    if (this.events.length >= 200) throw new Error('The browser demo holds 200 events. Reset it to start again.');
    const now = this.now();
    const event = { id: payload.id, payload: structuredClone(payload), status: issues.length ? 'quarantined' : 'queued', issues,
      attempts: 0, cycle_attempts: 0, duplicates: 0, created_at: now, updated_at: now, next_at: now, history: [], last_error: null };
    this.events.unshift(event); this.log(event.id, issues.length ? 'contract_rejected' : 'accepted', { issues }); this.save();
    return { id: event.id, status: event.status, issues };
  }
  tick() {
    const event = [...this.events].reverse().find(e => ['queued', 'retrying'].includes(e.status) && e.next_at <= this.now());
    if (!event) return null;
    event.attempts++; event.cycle_attempts++;
    const status = event.payload.data.order_id.startsWith('REJECT-') ? 422 : this.health === 'up' ? 200 : 503;
    const success = status === 200, retry = !success && retryable(status) && event.cycle_attempts < 4;
    event.status = success ? 'delivered' : retry ? 'retrying' : 'dead';
    event.last_status = status;
    event.last_error = success ? null : status === 422 ? 'Demo ERP rejected this order reference.' : 'Demo ERP unavailable. Restore the destination to recover.';
    event.updated_at = this.now(); event.next_at = retry ? this.now() + retryDelay(event.cycle_attempts) : null;
    event.history.push({ number: event.attempts, started_at: this.now(), finished_at: this.now(), status, outcome: event.status, detail: event.last_error || 'Demo ERP accepted the order.' });
    this.log(event.id, success ? 'delivered' : retry ? 'retry_scheduled' : 'dead_lettered', { attempt: event.attempts, status });
    this.save(); return event;
  }
  seed() {
    this.events = []; this.audit = []; this.offset = -60000; this.health = 'up';
    const rows = fixtures(); this.ingest(rows[0]); this.tick(); this.health = 'down';
    rows.slice(1).forEach(event => this.ingest(event));
    for (let round = 0; round < 4; round++) { this.offset += 10000; for (let n = 0; n < 4; n++) this.tick(); }
    this.offset = 0; this.save();
  }
  stats() {
    const counts = { total: this.events.length, queued: 0, delivering: 0, retrying: 0, delivered: 0, dead: 0, quarantined: 0, duplicates: 0 };
    for (const event of this.events) { counts[event.status]++; counts.duplicates += event.duplicates; }
    return counts;
  }
  async evidence() {
    // Hash a single snapshot even if a scheduled delivery finishes while Web Crypto yields.
    const snapshot = { audit: structuredClone(this.audit), events: structuredClone(this.events), stats: this.stats(), exported_at: this.now() };
    let previous = '0'.repeat(64); const audit = [];
    for (const row of snapshot.audit) {
      const record = { at: row.at, event_id: row.event_id, action: row.action, detail: row.detail, previous_hash: previous };
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(record)));
      const hash = [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('');
      audit.push({ seq: row.seq, ...record, hash }); previous = hash;
    }
    return { format: 'relayguard-evidence-v1', simulation: true, exported_at: snapshot.exported_at, stats: snapshot.stats, events: snapshot.events, audit,
      note: 'Browser simulation; synthetic events. Hash chain is not a digital signature.' };
  }
  async request(path, { method = 'GET', body } = {}) {
    if (path === '/api/events' && method === 'GET') return { events: structuredClone(this.events), stats: this.stats(), mode: 'browser', health: this.health, limit: 200 };
    if (path === '/api/events' && method === 'POST') return this.ingest(body);
    if (path === '/api/validate') { const issues = validateEvent(body); return { valid: !issues.length, issues }; }
    if (path === '/api/evidence') return this.evidence();
    if (path === '/api/demo/seed') { this.seed(); return { ok: true }; }
    if (path === '/api/demo/health') {
      if (!body || !['up', 'down'].includes(body.health)) throw new Error('health must be up or down.');
      this.health = body.health; this.log(null, 'demo_destination_changed', body); this.save(); return { ok: true };
    }
    if (path === '/api/tick') return { event: this.tick() };
    const match = /^\/api\/events\/([^/]+)(\/replay)?$/.exec(path);
    if (match) {
      const event = this.events.find(e => e.id === decodeURIComponent(match[1]));
      if (!event) throw new Error('Event not found.');
      if (match[2]) {
        if (!['dead', 'retrying'].includes(event.status)) throw new Error('This event cannot be replayed.');
        event.status = 'queued'; event.cycle_attempts = 0; event.next_at = this.now(); event.updated_at = this.now();
        this.log(event.id, 'replay_requested'); this.save();
      }
      return structuredClone(event);
    }
    throw new Error('Unknown demo operation.');
  }
}
