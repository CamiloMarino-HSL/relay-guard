import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { createApp } from '../src/server.mjs';
import { Store, verifyEvidence } from '../src/store.mjs';
import { sign } from '../src/security.mjs';
import { sample } from '../public/fixtures.js';

const adminToken = 'fixture-admin-token-1234567890';
const webhookSecret = 'fixture-webhook-secret-1234567890';

async function fixture(t, options = {}) {
  const store = new Store();
  const app = createApp({ store, adminToken, webhookSecret, autoWork: false, ...options });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const port = app.server.address().port;
  t.after(async () => { await app.close(); store.close(); });
  const call = (path, { method = 'GET', body, raw, headers = {}, auth = true } = {}) => new Promise((resolve, reject) => {
    const bytes = raw !== undefined ? Buffer.from(raw) : body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = httpRequest({ hostname: '127.0.0.1', port, path, method, headers: {
      ...(auth ? { Authorization: `Bearer ${adminToken}` } : {}),
      ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers
    } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => { const text = Buffer.concat(chunks).toString(); let json; try { json = JSON.parse(text); } catch { /* Static assets aren't JSON. */ }
        resolve({ status: response.statusCode, headers: response.headers, text, json }); });
    });
    request.on('error', reject); request.end(bytes);
  });
  const webhook = (payload, options = {}) => { const raw = JSON.stringify(payload); return call('/webhooks/orders', { method: 'POST', raw, auth: false, headers: { 'X-RelayGuard-Signature': sign(raw, webhookSecret) }, ...options }); };
  return { ...app, port, call, webhook };
}

test('server refuses missing, short and non-string credentials at construction', () => {
  assert.throws(() => createApp(), /24 characters/);
  assert.throws(() => createApp({ adminToken: 'short', webhookSecret }), /24 characters/);
  assert.throws(() => createApp({ adminToken: Array(24).fill('a'), webhookSecret }), /24 characters/);
});

test('public health is minimal; console assets contain no secret and use security headers', async t => {
  const { call } = await fixture(t);
  const health = await call('/api/health', { auth: false });
  assert.deepEqual(health.json, { ok: true, service: 'relayguard' });
  const page = await call('/', { auth: false });
  assert.equal(page.status, 200); assert.match(page.text, /name="relay-mode" content="live"/);
  assert.equal(page.text.includes(adminToken), false); assert.equal(page.text.includes(webhookSecret), false);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
});

test('all private read/write routes reject absent and incorrect admin tokens', async t => {
  const { call, store } = await fixture(t);
  for (const path of ['/api/events', '/api/evidence', '/api/events/evt_1']) assert.equal((await call(path, { auth: false })).status, 401);
  for (const path of ['/api/events', '/api/demo/seed', '/api/demo/health', '/api/tick', '/api/events/evt_1/replay']) {
    assert.equal((await call(path, { method: 'POST', body: sample(), auth: false })).status, 401);
  }
  assert.equal((await call('/api/events', { headers: { Authorization: `Bearer ${adminToken}x` } })).status, 401);
  assert.equal(store.stats().total, 0);
});

test('Host and Origin checks block DNS rebinding and cross-origin requests even with a token', async t => {
  const { call, port, store } = await fixture(t);
  for (const host of ['attacker.test', `attacker.test:${port}`, `127.0.0.1:${port + 1}`]) assert.equal((await call('/api/health', { headers: { Host: host } })).status, 403);
  for (const origin of ['null', 'https://attacker.test', `http://localhost:${port + 1}`, `https://localhost:${port}`]) {
    const response = await call('/api/events', { method: 'POST', body: sample(), headers: { Origin: origin } });
    assert.equal(response.status, 403); assert.equal(response.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await call('/api/events', { headers: { Origin: `http://localhost:${port}`, Host: `localhost:${port}` } })).status, 200);
  assert.equal(store.stats().total, 0);
});

test('webhooks authenticate raw bytes, deduplicate equivalent JSON and reject identity conflicts', async t => {
  const { call, webhook, store } = await fixture(t);
  const event = sample('evt_network');
  assert.equal((await webhook(event)).status, 202);
  const reordered = { data: event.data, type: event.type, id: event.id };
  const duplicate = await webhook(reordered);
  assert.equal(duplicate.status, 200); assert.equal(duplicate.json.duplicate, true);
  const conflict = await webhook({ ...event, data: { ...event.data, amount_cents: 2 } });
  assert.equal(conflict.status, 409);
  assert.equal(store.get(event.id).payload.data.amount_cents, event.data.amount_cents);
  assert.equal(store.get(event.id).duplicates, 1);
  const original = JSON.stringify(event);
  const tampered = await call('/webhooks/orders', { method: 'POST', raw: original + '\n', auth: false, headers: { 'X-RelayGuard-Signature': sign(original, webhookSecret) } });
  assert.equal(tampered.status, 401); assert.equal(store.get(event.id).duplicates, 1);
});

test('missing, bad and stale webhook signatures do not persist a payload', async t => {
  const { call, store } = await fixture(t);
  const raw = JSON.stringify(sample('evt_unauthenticated'));
  for (const signature of ['', 'bad', sign(raw, 'wrong-secret'), sign(raw, webhookSecret, Math.floor(Date.now() / 1000) - 301), sign(raw, webhookSecret, Math.floor(Date.now() / 1000) + 302)]) {
    assert.equal((await call('/webhooks/orders', { method: 'POST', raw, auth: false, headers: { 'X-RelayGuard-Signature': signature } })).status, 401);
  }
  assert.equal(store.stats().total, 0); assert.equal(store.evidence().audit.length, 0);
});

test('invalid contract is quarantined, unusable identity rejected, and validation has no side effects', async t => {
  const { call, webhook, store } = await fixture(t);
  const invalid = sample('evt_invalid'); invalid.data.amount_cents = '29.90';
  const check = await call('/api/validate', { method: 'POST', body: invalid });
  assert.equal(check.status, 200); assert.equal(check.json.valid, false); assert.equal(store.stats().total, 0);
  const response = await webhook(invalid);
  assert.equal(response.status, 422); assert.equal(response.json.status, 'quarantined');
  assert.equal(store.get(invalid.id).attempts, 0);
  for (const value of [null, [], 42, { ...sample(), id: '../other' }]) assert.equal((await webhook(value)).status, 400);
  assert.equal(store.stats().total, 1);
});

test('JSON routes reject wrong content types, malformed JSON, invalid UTF-8 and excessive nesting', async t => {
  const { call, store } = await fixture(t);
  assert.equal((await call('/api/events', { method: 'POST', body: sample(), headers: { 'Content-Type': 'text/plain' } })).status, 415);
  for (const raw of ['{broken', '', '{"value":1e9999}', Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]), '['.repeat(40) + '0' + ']'.repeat(40)]) {
    const result = await call('/api/events', { method: 'POST', raw });
    assert.equal(result.status, 400); assert.equal(result.text.includes('node:'), false);
  }
  assert.equal(store.stats().total, 0);
});

test('request body limit rejects oversize input, while a normal request still works afterward', async t => {
  const { call, store } = await fixture(t);
  const response = await call('/api/events', { method: 'POST', body: { ...sample('evt_large'), padding: 'x'.repeat(65536) } });
  assert.equal(response.status, 413); assert.match(response.json.error, /64 KiB/); assert.equal(store.stats().total, 0);
  assert.equal((await call('/api/events', { method: 'POST', body: sample('evt_after_large') })).status, 202);
});

test('unknown paths, malformed encodings and filesystem traversal cannot disclose local files', async t => {
  const { call } = await fixture(t);
  for (const path of ['/package.json', '/src/server.mjs', '/.env', '/data/relayguard.db', '/%2e%2e/src/server.mjs', '/api/events/%27%20OR%201%3D1--']) {
    const result = await call(path); assert.equal(result.status, 404); assert.equal(result.text.includes(adminToken), false);
  }
  for (const path of ['/api/events/%', '/api/events/%E0%A4%A']) assert.equal((await call(path)).status, 400);
});

test('sample incident is repeatable without deletion, and contract rejection never reaches worker', async t => {
  const { call, store } = await fixture(t);
  assert.equal((await call('/api/demo/seed', { method: 'POST', body: {} })).status, 200);
  const first = store.stats(); assert.equal(first.total, 5); assert.equal(first.quarantined, 1);
  assert.equal((await call('/api/demo/seed', { method: 'POST', body: {} })).status, 200);
  assert.equal(store.stats().total, first.total); assert.ok(store.stats().duplicates > first.duplicates);
  await call('/api/tick', { method: 'POST', body: {} });
  assert.equal(store.get('evt_cedar_1050').attempts, 0);
});

test('replay guards delivered/quarantined events and returns useful missing-event errors', async t => {
  const { call, webhook } = await fixture(t);
  await call('/api/demo/health', { method: 'POST', body: { health: 'up' } });
  const event = sample('evt_delivered'); await webhook(event); await call('/api/tick', { method: 'POST', body: {} });
  assert.equal((await call(`/api/events/${event.id}`)).json.status, 'delivered');
  assert.equal((await call(`/api/events/${event.id}/replay`, { method: 'POST', body: {} })).status, 409);
  assert.equal((await call('/api/events/not-found/replay', { method: 'POST', body: {} })).status, 404);
});

test('evidence export is authenticated, valid and never contains server credentials', async t => {
  const { call, webhook } = await fixture(t); await webhook(sample('evt_evidence'));
  const result = await call('/api/evidence');
  assert.equal(result.status, 200); assert.match(result.headers['content-disposition'], /attachment/);
  assert.equal(verifyEvidence(result.json), true); assert.equal(result.json.events.length, 1);
  assert.equal(result.text.includes(adminToken), false); assert.equal(result.text.includes(webhookSecret), false);
});

test('real destination mode disables simulated seed and health mutations', async t => {
  const { call, store } = await fixture(t, { destination: 'https://example.invalid/webhook' });
  for (const path of ['/api/demo/seed', '/api/demo/health']) assert.equal((await call(path, { method: 'POST', body: { health: 'up' } })).status, 409);
  assert.equal(store.stats().total, 0); assert.equal((await call('/api/events')).json.mode, 'http');
});

test('SQL-shaped string input is treated as data and cannot mutate schema', async t => {
  const { webhook, call, store } = await fixture(t);
  const event = sample('evt_sql'); event.data.customer = "'); DROP TABLE events; --";
  assert.equal((await webhook(event)).status, 202);
  assert.equal((await call('/api/events')).json.events[0].payload.data.customer, event.data.customer);
  assert.equal(store.stats().total, 1);
});

test('graceful close is repeatable and leaves the caller-owned store readable', async t => {
  const { close, store, webhook } = await fixture(t);
  await webhook(sample('evt_shutdown'));
  await close(); await close();
  assert.equal(store.get('evt_shutdown').status, 'queued');
});
