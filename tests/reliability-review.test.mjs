import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, verifyEvidence } from '../src/store.mjs';
import { sample } from '../public/fixtures.js';
import { validateEvent } from '../public/contract.js';

const storeUrl = new URL('../src/store.mjs', import.meta.url).href;
const fixtureUrl = new URL('../public/fixtures.js', import.meta.url).href;

test('URL dot-segment identities are rejected before creating unaddressable events', () => {
  const store = new Store();
  try {
    for (const id of ['.', '..']) {
      assert.ok(validateEvent(sample(id)).some(issue => issue.startsWith('id ')), `contract must reject ${id}`);
      assert.equal(store.ingest(sample(id)).code, 400);
    }
    assert.equal(store.stats().total, 0);
    assert.equal(store.evidence().audit.length, 0);
  } finally { store.close(); }
});
function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'relayguard-reliability-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'events.db');
}
function child(code, path) {
  return spawn(process.execPath, ['--input-type=module', '-e', code, path], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('abrupt process termination preserves committed intake and recovers the in-flight lease', async t => {
  const path = database(t);
  const writer = child(`
    import { Store } from ${JSON.stringify(storeUrl)};
    import { sample } from ${JSON.stringify(fixtureUrl)};
    const store = new Store(process.argv[1], { now: () => 1700000000000 });
    store.ingest(sample('evt_crash_review')); store.claim();
    process.stdout.write('committed');
    setInterval(() => {}, 1000);
  `, path);
  t.after(() => { if (writer.exitCode === null) writer.kill('SIGKILL'); });
  await once(writer.stdout, 'data');
  const exited = once(writer, 'exit'); writer.kill('SIGKILL'); await exited;
  const store = new Store(path, { now: () => 1700000030000 });
  try {
    assert.equal(store.get('evt_crash_review').status, 'delivering');
    const event = store.claim();
    assert.equal(event.id, 'evt_crash_review');
    assert.equal(event.attempts, 2);
    assert.equal(event.history[0].outcome, 'unknown');
    assert.equal(store.finish(event.id, 1, { status: 200 }), false);
    assert.equal(store.finish(event.id, 2, { status: 200 }), true);
    assert.deepEqual(store.get(event.id).payload, sample(event.id));
    assert.ok(verifyEvidence(store.evidence()));
  } finally { store.close(); }
});

test('independent concurrent processes deduplicate intake and claim each event once', async t => {
  const path = database(t);
  new Store(path).close();
  const workers = Array.from({ length: 3 }, () => child(`
    import { Store } from ${JSON.stringify(storeUrl)};
    import { sample } from ${JSON.stringify(fixtureUrl)};
    const store = new Store(process.argv[1]);
    for (let i = 0; i < 40; i++) store.ingest(sample('evt_parallel_' + i));
    let event;
    while ((event = store.claim())) store.finish(event.id, event.attempts, { status: 200 });
    store.close();
  `, path));
  for (const worker of workers) t.after(() => { if (worker.exitCode === null) worker.kill('SIGKILL'); });
  const results = await Promise.all(workers.map(async worker => {
    let errors = ''; worker.stderr.on('data', chunk => { errors += chunk; });
    const [code] = await once(worker, 'exit'); return { code, errors };
  }));
  for (const result of results) assert.equal(result.code, 0, result.errors);
  const store = new Store(path);
  try {
    assert.equal(store.stats().total, 40);
    assert.equal(store.stats().duplicates, 80);
    assert.equal(store.stats().delivered, 40);
    for (const event of store.evidence().events) {
      assert.equal(event.history.length, 1); assert.equal(event.attempts, 1);
    }
    assert.ok(verifyEvidence(store.evidence()));
  } finally { store.close(); }
});

test('audit write failure rolls back claim, completion and replay without partial histories', () => {
  const store = new Store();
  try {
    const id = 'evt_atomic_review'; store.ingest(sample(id));
    const log = store.log;
    function failsAtomically(operation) {
      const before = store.evidence();
      store.log = () => { throw new Error('injected audit storage error'); };
      try { assert.throws(operation, /injected audit storage error/); }
      finally { store.log = log; }
      const after = store.evidence();
      assert.deepEqual(after.events, before.events);
      assert.deepEqual(after.audit, before.audit);
      assert.deepEqual(after.stats, before.stats);
    }
    failsAtomically(() => store.claim());
    const claimed = store.claim();
    failsAtomically(() => store.finish(id, claimed.attempts, { status: 422 }));
    store.finish(id, claimed.attempts, { status: 422 });
    failsAtomically(() => store.replay(id));
    assert.ok(verifyEvidence(store.evidence()));
  } finally { store.close(); }
});
