import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, verifyEvidence } from '../src/store.mjs';
import { canonical, validateEvent, retryDelay, retryable } from '../public/contract.js';
import { sample } from '../public/fixtures.js';

function setup(t, options = {}) {
  let now = 1700000000000;
  const store = new Store(':memory:', { now: () => now, ...options });
  t.after(() => store.close());
  return { store, advance: ms => { now += ms; }, now: () => now };
}
function complete(store, status = 200, detail = 'test response') {
  const event = store.claim(); assert.ok(event);
  assert.equal(store.finish(event.id, event.attempts, { status, detail }), true);
  return store.get(event.id);
}

test('contract accepts zero and maximum safe minor-unit values', () => {
  for (const amount_cents of [0, 24800, Number.MAX_SAFE_INTEGER]) {
    const event = sample(); event.data.amount_cents = amount_cents;
    assert.deepEqual(validateEvent(event), []);
  }
});
test('contract rejects fractional, negative, unsafe and string amounts', () => {
  for (const amount_cents of [0.1, -1, Number.MAX_SAFE_INTEGER + 1, '24800', null, Infinity]) {
    const event = sample(); event.data.amount_cents = amount_cents;
    assert.ok(validateEvent(event).some(issue => issue.includes('amount_cents')));
  }
});
test('contract rejects malformed envelopes and invalid identities', () => {
  for (const value of [null, [], 42, true, 'event', {}, { id: '../escape' }, { ...sample(), id: 'x'.repeat(121) }]) assert.ok(validateEvent(value).length);
});
test('contract rejects unsupported types and unusable data fields', () => {
  const changes = [e => { e.type = 'order.deleted'; }, e => { e.data = []; }, e => { e.data = null; }, e => { e.data.customer = ' '; }, e => { e.data.order_id = 'x'.repeat(161); }, e => { e.data.currency = 'eur'; }];
  for (const change of changes) { const event = sample(); change(event); assert.ok(validateEvent(event).length); }
});
test('canonical hashing ignores nested object key order but preserves array order', () => {
  assert.equal(canonical({ b: { d: 2, c: 1 }, a: [3, 4] }), canonical({ a: [3, 4], b: { c: 1, d: 2 } }));
  assert.notEqual(canonical([1, 2]), canonical([2, 1]));
});
test('retry classification is explicit and backoff is capped', () => {
  for (const code of [0, 408, 425, 429, 500, 503]) assert.equal(retryable(code), true);
  for (const code of [200, 302, 400, 401, 403, 404, 422]) assert.equal(retryable(code), false);
  assert.deepEqual([1, 2, 3, 4].map(n => retryDelay(n)), [1000, 2000, 4000, 8000]);
  assert.equal(retryDelay(100), 60000);
});
test('invalid queue configuration is rejected before opening the database', () => {
  for (const maxAttempts of [0, -1, 1.5, NaN]) assert.throws(() => new Store(':memory:', { maxAttempts }));
  for (const baseDelay of [0, -1, NaN]) assert.throws(() => new Store(':memory:', { baseDelay }));
});
test('accepted event is persisted before claim and has a content hash', t => {
  const { store } = setup(t); const event = sample();
  assert.equal(store.ingest(event).code, 202);
  assert.equal(store.get(event.id).status, 'queued');
  assert.match(store.get(event.id).payload_hash, /^[a-f0-9]{64}$/);
  assert.equal(store.evidence().audit[0].action, 'accepted');
});
test('duplicate receipt acknowledges identical content without another queue entry', t => {
  const { store } = setup(t); const event = sample(); store.ingest(event);
  const reordered = { data: { currency: 'EUR', customer: 'Northstar Studio', amount_cents: 24800, order_id: 'ORD-1048' }, type: event.type, id: event.id };
  assert.deepEqual(store.ingest(reordered), { code: 200, duplicate: true, id: event.id });
  assert.equal(store.stats().total, 1); assert.equal(store.stats().duplicates, 1);
  assert.ok(store.claim()); assert.equal(store.claim(), null);
});
test('duplicate after successful delivery never requeues the event', t => {
  const { store } = setup(t); const event = sample(); store.ingest(event); complete(store);
  assert.equal(store.ingest(event).duplicate, true);
  assert.equal(store.get(event.id).status, 'delivered'); assert.equal(store.claim(), null);
});
test('same id with different payload produces conflict and preserves original', t => {
  const { store } = setup(t); const event = sample(); store.ingest(event);
  const changed = structuredClone(event); changed.data.amount_cents++;
  assert.equal(store.ingest(changed).code, 409);
  assert.deepEqual(store.get(event.id).payload, event);
  assert.equal(store.get(event.id).duplicates, 0);
  assert.equal(store.evidence().audit.at(-1).action, 'identity_conflict');
});
test('invalid identity is rejected without creating an unaddressable quarantine record', t => {
  const { store } = setup(t);
  for (const payload of [null, {}, { ...sample(), id: 'bad/id' }]) assert.equal(store.ingest(payload).code, 400);
  assert.equal(store.stats().total, 0);
});
test('contract failures are durable quarantine records and never claimed', t => {
  const { store } = setup(t); const event = sample(); event.data.amount_cents = '248.00';
  assert.equal(store.ingest(event).code, 422); assert.equal(store.get(event.id).status, 'quarantined');
  assert.ok(store.get(event.id).issues.length); assert.equal(store.claim(), null);
  assert.equal(store.replay(event.id).code, 409);
});
test('correcting a quarantined event requires a new identity', t => {
  const { store } = setup(t); const event = sample(); event.data.currency = 'eur'; store.ingest(event);
  event.data.currency = 'EUR'; assert.equal(store.ingest(event).code, 409);
  event.id = 'corrected-id'; assert.equal(store.ingest(event).code, 202);
});
test('retry waits until its due time and preserves immutable data', t => {
  const { store, advance, now } = setup(t); const event = sample(); store.ingest(event);
  const failed = complete(store, 503);
  assert.equal(failed.status, 'retrying'); assert.equal(failed.next_at, now() + 1000);
  assert.equal(store.claim(), null); advance(999); assert.equal(store.claim(), null); advance(1);
  const claimed = store.claim(); assert.equal(claimed.attempts, 2); assert.deepEqual(claimed.payload, event);
});
test('retry exhaustion moves to dead-letter with complete attempt history', t => {
  const { store, advance } = setup(t); store.ingest(sample());
  for (let attempt = 1; attempt <= 4; attempt++) {
    const event = complete(store, 503);
    assert.equal(event.status, attempt === 4 ? 'dead' : 'retrying');
    advance(60000);
  }
  assert.equal(store.claim(), null);
  assert.equal(store.get(sample().id).history.length, 4);
  assert.equal(store.get(sample().id).next_at, null);
});
test('permanent destination rejection is dead-lettered without retries', t => {
  const { store } = setup(t); store.ingest(sample()); const event = complete(store, 422);
  assert.equal(event.status, 'dead'); assert.equal(event.attempts, 1); assert.equal(store.claim(), null);
});
test('replay starts a new retry cycle without erasing attempts or changing the payload', t => {
  const { store } = setup(t); const event = sample(); store.ingest(event); complete(store, 422);
  const originalHash = store.get(event.id).payload_hash;
  assert.equal(store.replay(event.id).code, 202);
  const replayed = store.claim(); assert.equal(replayed.attempts, 2); assert.equal(replayed.cycle_attempts, 1);
  assert.equal(replayed.payload_hash, originalHash); assert.deepEqual(replayed.payload, event);
  store.finish(event.id, 2, { status: 200 }); assert.equal(store.get(event.id).history.length, 2);
});
test('replay cannot create overlapping deliveries or redeliver success', t => {
  const { store } = setup(t); const event = sample(); store.ingest(event);
  assert.equal(store.replay('unknown').code, 404); assert.equal(store.replay(event.id).code, 409);
  const claimed = store.claim(); assert.equal(store.replay(event.id).code, 409);
  store.finish(event.id, claimed.attempts, { status: 200 }); assert.equal(store.replay(event.id).code, 409);
});
test('expired lease records unknown outcome and fences stale worker completion', t => {
  const { store, advance } = setup(t); const event = sample(); store.ingest(event); const old = store.claim();
  advance(30000); const replacement = store.claim();
  assert.equal(replacement.attempts, 2); assert.equal(replacement.history[0].outcome, 'unknown');
  assert.equal(store.finish(event.id, old.attempts, { status: 200 }), false);
  assert.equal(store.get(event.id).status, 'delivering');
  assert.equal(store.finish(event.id, replacement.attempts, { status: 200 }), true);
});
test('lease exhaustion cannot retry indefinitely', t => {
  const { store, advance } = setup(t, { maxAttempts: 2 }); store.ingest(sample()); store.claim();
  advance(30000); store.claim(); advance(30000); assert.equal(store.claim(), null);
  assert.equal(store.get(sample().id).status, 'dead');
  assert.deepEqual(store.get(sample().id).history.map(row => row.outcome), ['unknown', 'unknown']);
});
test('duplicate completion and completion for missing events are ignored', t => {
  const { store } = setup(t); store.ingest(sample()); complete(store);
  assert.equal(store.finish(sample().id, 1, { status: 503 }), false);
  assert.equal(store.finish('missing', 1, { status: 200 }), false);
  assert.equal(store.get(sample().id).status, 'delivered');
});
test('transactions roll back event mutations and audit records together', t => {
  const { store } = setup(t); const original = store.log;
  store.log = () => { throw new Error('injected storage failure'); };
  assert.throws(() => store.ingest(sample()), /injected/); store.log = original;
  assert.equal(store.stats().total, 0); assert.equal(store.evidence().audit.length, 0);
  assert.equal(store.ingest(sample()).code, 202);
});
test('payload and delivery state survive process restart and separate connections cannot double-claim', t => {
  const directory = mkdtempSync(join(tmpdir(), 'relayguard-core-')), path = join(directory, 'events.db');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = 1700000000000;
  let first = new Store(path, { now: () => now }); first.ingest(sample()); first.claim(); first.close();
  first = new Store(path, { now: () => now }); const second = new Store(path, { now: () => now });
  try {
    assert.equal(second.claim(), null); now += 30000;
    const reclaimed = first.claim(); assert.equal(reclaimed.attempts, 2); assert.equal(second.claim(), null);
    first.finish(reclaimed.id, reclaimed.attempts, { status: 200 });
    assert.equal(second.get(reclaimed.id).status, 'delivered'); assert.equal(second.ingest(sample()).duplicate, true);
    assert.ok(verifyEvidence(second.evidence()));
  } finally { second.close(); first.close(); }
});
test('evidence exports all events beyond the 200-row UI window', t => {
  const { store } = setup(t);
  for (let i = 0; i < 205; i++) store.ingest(sample(`evt_${i}`));
  complete(store); assert.equal(store.list().length, 200);
  const bundle = store.evidence(); assert.equal(bundle.events.length, 205); assert.equal(bundle.stats.total, 205);
  assert.equal(bundle.events.reduce((sum, e) => sum + e.history.length, 0), 1); assert.ok(verifyEvidence(bundle));
});
test('audit chain verifies and detects edit, deletion, reordering and changed sequence', t => {
  const { store } = setup(t); store.ingest(sample()); store.ingest(sample()); complete(store);
  const original = store.evidence(); assert.ok(verifyEvidence(original));
  const changed = structuredClone(original); changed.audit[0].detail.issues = ['tampered']; assert.equal(verifyEvidence(changed), false);
  const deleted = structuredClone(original); deleted.audit.splice(1, 1); assert.equal(verifyEvidence(deleted), false);
  const reordered = structuredClone(original); [reordered.audit[0], reordered.audit[1]] = [reordered.audit[1], reordered.audit[0]]; assert.equal(verifyEvidence(reordered), false);
  const sequence = structuredClone(original); sequence.audit[0].seq = 99; assert.equal(verifyEvidence(sequence), false);
});
test('malformed evidence never verifies accidentally', () => {
  for (const bundle of [null, {}, { audit: [] }, { format: 'relayguard-evidence-v1', audit: [null] }]) assert.equal(verifyEvidence(bundle), false);
});
test('error details are bounded and successful recovery clears the current error', t => {
  const { store } = setup(t); store.ingest(sample()); complete(store, 422, 'x'.repeat(1000));
  assert.equal(store.get(sample().id).last_error.length, 500);
  store.replay(sample().id); complete(store); assert.equal(store.get(sample().id).last_error, null);
});
