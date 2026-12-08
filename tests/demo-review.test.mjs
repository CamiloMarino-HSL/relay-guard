import test from 'node:test';
import assert from 'node:assert/strict';
import { Demo } from '../public/demo.js';
import { sample } from '../public/fixtures.js';

test('browser demo rejects dot-only identities that URL routing cannot preserve', () => {
  const demo = new Demo(null);
  for (const id of ['.', '..']) assert.throws(() => demo.ingest(sample(id)), /valid event ID/);
  assert.equal(demo.events.length, 0);
  assert.equal(demo.audit.length, 0);
});

test('a valid demo with more than 5000 audit records survives reload', () => {
  // Accumulate actual duplicate receipts without repeated storage serialization.
  const demo = new Demo(null);
  const payload = sample('evt_audit_boundary');
  demo.ingest(payload);
  for (let count = 0; count < 5000; count++) demo.ingest(payload);
  assert.equal(demo.audit.length, 5001);
  let saved;
  const storage = { getItem: () => saved, setItem: (_, value) => { saved = value; } };
  demo.storage = storage;
  demo.save();
  const reloaded = new Demo(storage);
  assert.equal(reloaded.events.length, 1, 'reload must preserve accepted event');
  assert.equal(reloaded.events[0].duplicates, 5000);
  assert.equal(reloaded.audit.length, 5001);
});

test('reload preserves due times and only processes retries when due', () => {
  let saved;
  const storage = { getItem: () => saved, setItem: (_, value) => { saved = value; } };
  const demo = new Demo(storage);
  demo.now = () => 100000;
  demo.ingest(sample('evt_retry_reload'));
  demo.tick();
  const reloaded = new Demo(storage);
  reloaded.now = () => 100999;
  assert.equal(reloaded.tick(), null);
  assert.equal(reloaded.events[0].attempts, 1);
  reloaded.now = () => 101000;
  reloaded.tick();
  assert.equal(reloaded.events[0].attempts, 2);
  assert.equal(reloaded.events[0].next_at, 103000);
});
