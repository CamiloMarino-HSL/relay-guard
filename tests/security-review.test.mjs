import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import { createApp } from '../src/server.mjs';
import { Store } from '../src/store.mjs';
import { sign } from '../src/security.mjs';
import { sample } from '../public/fixtures.js';

const adminToken = 'security-review-admin-token-fixture';
const webhookSecret = 'security-review-webhook-secret-fixture';

async function fixture(t) {
  const store = new Store();
  const app = createApp({ store, adminToken, webhookSecret, autoWork: false });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const port = app.server.address().port;
  t.after(async () => { await app.close(); store.close(); });
  const call = (path, { raw, headers = {}, method = raw === undefined ? 'GET' : 'POST' } = {}) => new Promise((resolve, reject) => {
    const bytes = raw === undefined ? undefined : Buffer.from(raw);
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: {
      ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(bytes);
  });
  const webhook = (raw, headers = {}) => call('/webhooks/orders', { raw, headers: { 'X-RelayGuard-Signature': sign(raw, webhookSecret), ...headers } });
  return { store, port, call, webhook };
}

test('duplicate signature HTTP headers are rejected before writing any event', async t => {
  const { webhook, store } = await fixture(t);
  const raw = JSON.stringify(sample('evt_duplicate_signature'));
  const signature = sign(raw, webhookSecret);
  const response = await webhook(raw, { 'X-RelayGuard-Signature': [signature, signature] });
  assert.equal(response.status, 401);
  assert.equal(store.stats().total, 0);
  assert.equal(store.evidence().audit.length, 0);
});

test('proxy headers cannot override Host, Origin or admin authentication', async t => {
  const { call, port, store } = await fixture(t);
  const proxyHeaders = { 'X-Forwarded-Host': `localhost:${port}`, 'X-Forwarded-Proto': 'http', 'X-Forwarded-For': '127.0.0.1' };
  assert.equal((await call('/api/events', { headers: proxyHeaders })).status, 401);
  assert.equal((await call('/api/events', { headers: { ...proxyHeaders, Host: 'attacker.invalid', Authorization: `Bearer ${adminToken}` } })).status, 403);
  assert.equal((await call('/api/events', { headers: { ...proxyHeaders, Origin: 'https://attacker.invalid', Authorization: `Bearer ${adminToken}` } })).status, 403);
  assert.equal(store.stats().total, 0);
});

test('prototype-shaped signed JSON remains ordinary payload without polluting objects', async t => {
  const { webhook, store } = await fixture(t);
  const payload = JSON.parse(JSON.stringify(sample('evt_prototype_fields')).slice(0, -1) + ',"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
  assert.equal((await webhook(JSON.stringify(payload))).status, 202);
  const saved = store.get(payload.id).payload;
  assert.equal(Object.hasOwn(saved, '__proto__'), true);
  assert.equal(saved.__proto__.polluted, true);
  assert.equal({}.polluted, undefined);
  const changed = { ...payload, ['__proto__']: { polluted: false } };
  assert.equal((await webhook(JSON.stringify(changed))).status, 409);
  assert.equal(store.get(payload.id).payload.__proto__.polluted, true);
});

test('webhook body limit accepts exactly 64 KiB and rejects one additional byte', async t => {
  const { webhook, store } = await fixture(t);
  const payload = { ...sample('evt_exact_body_limit'), padding: '' };
  payload.padding = 'a'.repeat(65536 - Buffer.byteLength(JSON.stringify(payload)));
  const raw = JSON.stringify(payload);
  assert.equal(Buffer.byteLength(raw), 65536);
  assert.equal((await webhook(raw)).status, 202);
  assert.equal((await webhook(raw + ' ')).status, 413);
  assert.equal(store.stats().total, 1);
  assert.equal(store.get(payload.id).duplicates, 0);
});

test('valid HMAC does not bypass UTF-8, numeric or depth validation', async t => {
  const { webhook, store } = await fixture(t);
  const prefix = JSON.stringify(sample('evt_invalid_signed')).slice(0, -1);
  const invalid = [prefix + ',"extra":1e9999}', prefix + ',"extra":' + '['.repeat(34) + '0' + ']'.repeat(34) + '}',
    Buffer.concat([Buffer.from(prefix + ',"extra":"'), Buffer.from([0xff]), Buffer.from('"}')])];
  for (const raw of invalid) assert.equal((await webhook(raw)).status, 400);
  assert.equal(store.stats().total, 0);
  assert.equal(store.evidence().audit.length, 0);
});
