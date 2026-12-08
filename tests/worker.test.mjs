import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createWorker } from '../src/worker.mjs';
import { verifySignature } from '../src/security.mjs';
import { sample } from '../public/fixtures.js';

const secret = 'a-test-signing-secret-with-24-plus-characters';
function setup(t) { const store = new Store(); t.after(() => store.close()); return store; }

test('demo destination outage and restoration perform real queue transitions', async t => {
  const store = setup(t), tick = createWorker(store); store.ingest(sample());
  assert.equal((await tick()).status, 'retrying'); store.setDemoHealth('up'); store.replay(sample().id);
  assert.equal((await tick()).status, 'delivered'); assert.equal(store.get(sample().id).history.length, 2);
});
test('demo permanent rejection stays rejected after restore', async t => {
  const store = setup(t), tick = createWorker(store); const payload = sample(); payload.data.order_id = 'REJECT-12';
  store.ingest(payload); store.setDemoHealth('up'); assert.equal((await tick()).status, 'dead');
});
test('HTTP destination requires HTTPS, no embedded credentials, and a signing secret', t => {
  const store = setup(t);
  for (const destination of ['http://example.test', 'https://user:pass@example.test', 'https://example.test/#secret', 'not-a-url']) assert.throws(() => createWorker(store, { destination, secret }));
  assert.throws(() => createWorker(store, { destination: 'https://example.test' }));
});
test('HTTP adapter signs exact bytes and preserves idempotency key and authorization', async t => {
  const store = setup(t); store.ingest(sample()); let request;
  const tick = createWorker(store, { destination: 'https://erp.example.test/hook', destinationToken: 'test-token', secret,
    fetchImpl: async (url, options) => { request = { url, options }; return new Response(null, { status: 204 }); } });
  assert.equal((await tick()).status, 'delivered');
  assert.equal(request.url, 'https://erp.example.test/hook'); assert.equal(request.options.redirect, 'manual');
  assert.equal(request.options.headers['Idempotency-Key'], sample().id);
  assert.equal(request.options.headers.Authorization, 'Bearer test-token');
  assert.deepEqual(JSON.parse(request.options.body), sample());
  assert.ok(verifySignature(Buffer.from(request.options.body), request.options.headers['X-RelayGuard-Signature'], secret));
  assert.ok(request.options.signal instanceof AbortSignal);
});
test('HTTP redirects are not followed and become permanent failures', async t => {
  const store = setup(t); store.ingest(sample());
  const tick = createWorker(store, { destination: 'https://erp.example.test', secret, fetchImpl: async (_, options) => {
    assert.equal(options.redirect, 'manual'); return new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test' } });
  } });
  assert.equal((await tick()).status, 'dead'); assert.equal(store.get(sample().id).last_status, 302);
});
test('network exceptions produce an unknown-outcome retry without leaking error text', async t => {
  const store = setup(t); store.ingest(sample());
  const tick = createWorker(store, { destination: 'https://erp.example.test', secret, fetchImpl: async () => { throw new Error('SECRET-bearer-token'); } });
  const event = await tick(); assert.equal(event.status, 'retrying'); assert.equal(event.last_status, 0);
  assert.ok(!JSON.stringify(store.evidence()).includes('SECRET'));
});
test('response body cancellation failure does not retry an already acknowledged delivery', async t => {
  const store = setup(t); store.ingest(sample());
  const tick = createWorker(store, { destination: 'https://erp.example.test', secret, fetchImpl: async () => ({ status: 200, body: { cancel: async () => { throw new Error('stream closed'); } } }) });
  assert.equal((await tick()).status, 'delivered');
});
test('response bodies are discarded and never persisted into evidence', async t => {
  const store = setup(t); store.ingest(sample()); let cancelled = false;
  const tick = createWorker(store, { destination: 'https://erp.example.test', secret, fetchImpl: async () => ({ status: 503, body: { cancel: async () => { cancelled = true; } }, text: () => { throw new Error('must never read'); } }) });
  await tick(); assert.equal(cancelled, true); assert.equal(store.get(sample().id).last_error, 'Destination returned HTTP 503.');
});
test('overlapping ticks cannot double-deliver and shutdown waits for active work', async t => {
  const store = setup(t); store.ingest(sample()); let release; let calls = 0;
  const tick = createWorker(store, { destination: 'https://erp.example.test', secret, fetchImpl: async () => { calls++; return new Promise(resolve => { release = resolve; }); } });
  const active = tick(); assert.equal(await tick(), null); let idle = false;
  const drained = tick.waitForIdle().then(() => { idle = true; }); await Promise.resolve(); assert.equal(idle, false);
  release(new Response(null, { status: 200 })); await active; await drained;
  assert.equal(idle, true); assert.equal(calls, 1); assert.equal(store.get(sample().id).history.length, 1);
  await tick.waitForIdle();
});
test('empty queue performs no network request', async t => {
  const store = setup(t); const tick = createWorker(store, { destination: 'https://erp.example.test', secret, fetchImpl: () => { throw new Error('unexpected network call'); } });
  assert.equal(await tick(), null);
});
