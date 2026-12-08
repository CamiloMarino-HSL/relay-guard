import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { digest, equalSecret, sign, verifySignature } from '../src/security.mjs';

const secret = 'fixture-webhook-secret-1234567890';
const raw = Buffer.from('{"id":"evt_1","value":"é"}');
const timestamp = 1800000000;

test('SHA-256 matches the standard known vector', () => {
  assert.equal(digest('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('secret comparison rejects absent, non-string, wrong-length and wrong-content values', () => {
  assert.equal(equalSecret(secret, secret), true);
  for (const value of [undefined, null, '', [], {}, secret + 'x', secret.slice(0, -1) + 'x']) assert.equal(equalSecret(value, secret), false);
  assert.equal(equalSecret(undefined, undefined), false);
});

test('signature format covers timestamp, separator, and exact UTF-8 body bytes', () => {
  const expected = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(timestamp + '.'), raw])).digest('hex');
  const header = sign(raw, secret, timestamp);
  assert.equal(header, `t=${timestamp},v1=${expected}`);
  assert.equal(verifySignature(raw, header, secret, timestamp * 1000), true);
  assert.equal(verifySignature(Buffer.concat([raw, Buffer.from('\n')]), header, secret, timestamp * 1000), false);
  assert.equal(verifySignature(raw, header, secret + 'x', timestamp * 1000), false);
});

test('signature timestamp window accepts exact boundaries and rejects stale or far-future requests', () => {
  const header = sign(raw, secret, timestamp);
  for (const delta of [-300000, 0, 300000]) assert.equal(verifySignature(raw, header, secret, timestamp * 1000 + delta), true);
  for (const delta of [-300001, 300001]) assert.equal(verifySignature(raw, header, secret, timestamp * 1000 + delta), false);
});

test('malformed, duplicated, version-confused and missing signature headers fail closed', () => {
  const header = sign(raw, secret, timestamp);
  for (const value of [undefined, null, [], {}, '', header + ',v1=' + '0'.repeat(64), header.replace('v1=', 'v2='), header.replace('t=', 't=0'), header + ' ', header.replace(/.$/, 'g')]) {
    assert.equal(verifySignature(raw, value, secret, timestamp * 1000), false);
  }
  assert.equal(verifySignature(raw, header, secret, NaN), false);
  assert.equal(verifySignature(raw, header, '', timestamp * 1000), false);
});
