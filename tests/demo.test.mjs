import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Demo } from '../public/demo.js';
import { canonical } from '../public/contract.js';
import { sample } from '../public/fixtures.js';

const memory = (initial = null) => {
  let value = initial;
  return { getItem: () => value, setItem: (_, next) => { value = next; } };
};

test('sample incident has a delivered order, exhausted retries, permanent rejection and quarantine', () => {
  const demo = new Demo(null); demo.seed();
  assert.deepEqual(demo.stats(), { total: 5, queued: 0, delivering: 0, retrying: 0, delivered: 1, dead: 3, quarantined: 1, duplicates: 1 });
  assert.equal(demo.events.find(e => e.id === 'evt_meridian_1051').attempts, 1);
  assert.equal(demo.events.find(e => e.id === 'evt_atelier_1049').attempts, 4);
});

test('restoring and replaying recovers transient errors without changing payload or identity', async () => {
  const demo = new Demo(null); demo.seed();
  const before = structuredClone(demo.events.find(e => e.id === 'evt_atelier_1049'));
  await demo.request('/api/demo/health', { method: 'POST', body: { health: 'up' } });
  await demo.request(`/api/events/${before.id}/replay`, { method: 'POST', body: {} });
  demo.tick();
  const recovered = demo.events.find(e => e.id === before.id);
  assert.equal(recovered.status, 'delivered'); assert.equal(recovered.attempts, 5);
  assert.equal(recovered.cycle_attempts, 1); assert.deepEqual(recovered.payload, before.payload);
  assert.equal(recovered.history.length, 5);
});

test('permanent rejection remains rejected after healthy destination and replay', async () => {
  const demo = new Demo(null); demo.seed(); demo.health = 'up';
  await demo.request('/api/events/evt_meridian_1051/replay', { method: 'POST', body: {} });
  demo.tick();
  const event = demo.events.find(e => e.id === 'evt_meridian_1051');
  assert.equal(event.status, 'dead'); assert.equal(event.attempts, 2);
});

test('canonical duplicates do not create delivery jobs; conflicts preserve original', () => {
  const demo = new Demo(null); const payload = sample('evt_test');
  demo.ingest(payload);
  assert.equal(demo.ingest({ data: payload.data, type: payload.type, id: payload.id }).duplicate, true);
  assert.equal(demo.events.length, 1); assert.equal(demo.events[0].duplicates, 1);
  assert.throws(() => demo.ingest({ ...payload, data: { ...payload.data, amount_cents: 42 } }), /different content/);
  assert.deepEqual(demo.events[0].payload, payload);
});

test('queued payload and returned event snapshots cannot be mutated by callers', async () => {
  const demo = new Demo(null); const payload = sample('evt_original'); demo.ingest(payload);
  payload.data.customer = 'mutated';
  const result = await demo.request('/api/events'); result.events[0].payload.data.customer = 'mutated again';
  assert.equal(demo.events[0].payload.data.customer, 'Northstar Studio');
});

test('bad contracts quarantine and cannot be replayed', async () => {
  const demo = new Demo(null); const payload = sample('evt_invalid'); payload.data.amount_cents = '248.00';
  assert.equal(demo.ingest(payload).status, 'quarantined'); assert.equal(demo.tick(), null);
  await assert.rejects(() => demo.request('/api/events/evt_invalid/replay', { method: 'POST', body: {} }), /cannot be replayed/);
  assert.throws(() => demo.ingest({ id: '../bad' }), /valid event ID/);
});

test('validate-only produces no events or audit entries', async () => {
  const demo = new Demo(null);
  assert.equal((await demo.request('/api/validate', { method: 'POST', body: sample() })).valid, true);
  assert.equal(demo.events.length, 0); assert.equal(demo.audit.length, 0);
});

test('scheduled retries wait and cap at four attempts', () => {
  const demo = new Demo(null); let clock = 100000; demo.now = () => clock;
  demo.ingest(sample()); demo.tick(); assert.equal(demo.tick(), null);
  clock += 1000; demo.tick(); assert.equal(demo.events[0].next_at, 103000);
  clock += 2000; demo.tick(); clock += 4000; demo.tick();
  assert.equal(demo.events[0].status, 'dead'); assert.equal(demo.events[0].attempts, 4); assert.equal(demo.tick(), null);
});

test('saved state survives reload and corrupted shapes fail closed', () => {
  const storage = memory(), demo = new Demo(storage); demo.seed();
  assert.deepEqual(new Demo(storage).stats(), demo.stats());
  for (const bad of ['{broken', JSON.stringify({ events: [null], audit: [], health: 'up' }), JSON.stringify({ events: [{}], audit: [], health: 'up' })]) {
    assert.equal(new Demo(memory(bad)).events.length, 0);
  }
});

test('unavailable storage does not prevent use', () => {
  const demo = new Demo({ getItem() { throw new Error('Access denied'); }, setItem() { throw new Error('Quota exceeded'); } });
  demo.seed(); assert.equal(demo.stats().total, 5);
});

test('evidence hashes are verifiable and export takes one consistent snapshot', async () => {
  const demo = new Demo(null); demo.seed();
  const exporting = demo.evidence(); demo.ingest(sample('evt_after_snapshot'));
  const bundle = await exporting;
  assert.equal(bundle.events.length, 5); assert.equal(bundle.stats.total, 5);
  assert.equal(bundle.audit.some(row => row.event_id === 'evt_after_snapshot'), false);
  let previous = '0'.repeat(64);
  for (const row of bundle.audit) {
    const { at, event_id, action, detail, previous_hash } = row;
    assert.equal(previous_hash, previous);
    assert.equal(row.hash, createHash('sha256').update(canonical({ at, event_id, action, detail, previous_hash })).digest('hex'));
    previous = row.hash;
  }
});

test('invalid demo destination state is rejected', async () => {
  const demo = new Demo(null);
  await assert.rejects(() => demo.request('/api/demo/health', { method: 'POST', body: { health: 'maybe' } }), /up or down/);
  assert.equal(demo.health, 'down');
});
