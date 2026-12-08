import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { Store } from './store.mjs';
import { createWorker } from './worker.mjs';
import { equalSecret, verifySignature } from './security.mjs';
import { validateEvent } from '../public/contract.js';
import { fixtures } from '../public/fixtures.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../public');
const files = { '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'], '/demo.js': ['demo.js', 'text/javascript'], '/contract.js': ['contract.js', 'text/javascript'],
  '/fixtures.js': ['fixtures.js', 'text/javascript'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'] };

function bodyOf(request) {
  return new Promise((resolveBody, reject) => {
    let size = 0, rejected = false; const chunks = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > 65536 && !rejected) { rejected = true; chunks.length = 0; reject(Object.assign(new Error('Body exceeds 64 KiB.'), { status: 413 })); }
      if (!rejected) chunks.push(chunk);
    });
    request.on('end', () => { if (!rejected) resolveBody(Buffer.concat(chunks)); });
    request.on('error', reject);
    request.on('aborted', () => reject(new Error('Request aborted.')));
  });
}

function parseJson(raw) {
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { throw Object.assign(new Error('Invalid JSON or UTF-8 encoding.'), { status: 400 }); }
  // Bound recursive canonicalization even for small but adversarial JSON documents.
  const pending = [[payload, 0]];
  while (pending.length) {
    const [value, depth] = pending.pop();
    if (depth > 32) throw Object.assign(new Error('JSON nesting exceeds 32 levels.'), { status: 400 });
    if (typeof value === 'number' && !Number.isFinite(value)) throw Object.assign(new Error('JSON numbers must be finite.'), { status: 400 });
    if (value && typeof value === 'object') for (const child of Object.values(value)) pending.push([child, depth + 1]);
  }
  return payload;
}

export function createApp({ store, adminToken, webhookSecret, destination, destinationToken, autoWork = true } = {}) {
  if (typeof adminToken !== 'string' || adminToken.length < 24 || typeof webhookSecret !== 'string' || webhookSecret.length < 24) throw new Error('Admin token and webhook secret must each have at least 24 characters.');
  store ||= new Store();
  const tick = createWorker(store, { destination, destinationToken, secret: webhookSecret });
  const timer = autoWork ? setInterval(() => tick().catch(error => console.error('Worker failed:', error.message)), 500) : null;
  timer?.unref();
  const server = createServer(async (req, res) => {
    const send = (code, data, extra = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
      res.end(JSON.stringify(data));
    };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const port = server.address()?.port;
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!allowed.includes(req.headers.host)) return send(403, { error: 'Untrusted Host header. Use localhost or 127.0.0.1.' });
    if (req.headers.origin && !allowed.map(h => `http://${h}`).includes(req.headers.origin)) return send(403, { error: 'Cross-origin access is disabled.' });
    try {
      let path;
      try {
        path = new URL(req.url, 'http://localhost').pathname;
        decodeURIComponent(path); // Reject malformed escape sequences consistently on every route.
      } catch { return send(400, { error: 'Invalid request path.' }); }
      if (req.method === 'GET' && path === '/api/health') return send(200, { ok: true, service: 'relayguard' });
      if (req.method === 'GET' && files[path]) {
        const [file, type] = files[path]; let body = await readFile(join(root, file));
        if (file === 'index.html') body = Buffer.from(body.toString().replace('name="relay-mode" content="demo"', 'name="relay-mode" content="live"'));
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': file === 'index.html' ? 'no-store' : 'no-cache' });
        return res.end(body);
      }
      const webhook = path === '/webhooks/orders' && req.method === 'POST';
      if (!webhook && !equalSecret(req.headers.authorization, `Bearer ${adminToken}`)) return send(401, { error: 'Enter the admin token printed in your server terminal.' });
      if (req.method === 'GET' && path === '/api/events') return send(200, { events: store.list(), stats: store.stats(), mode: destination ? 'http' : 'local', health: store.demoHealth(), limit: 200 });
      if (req.method === 'GET' && path === '/api/evidence') return send(200, store.evidence(), { 'Content-Disposition': 'attachment; filename="relayguard-evidence.json"' });
      if (req.method === 'GET' && path.startsWith('/api/events/')) {
        const event = store.get(decodeURIComponent(path.slice(12)));
        return send(event ? 200 : 404, event || { error: 'Event not found.' });
      }
      if (req.method !== 'POST') return send(404, { error: 'Route not found.' });
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(415, { error: 'Use application/json.' });
      const raw = await bodyOf(req);
      if (webhook && !verifySignature(raw, req.headers['x-relayguard-signature'], webhookSecret)) return send(401, { error: 'Invalid signature or timestamp outside the five-minute window.' });
      const payload = parseJson(raw);
      if (webhook) { const result = store.ingest(payload); return send(result.code, result); }
      if (path === '/api/validate') { const issues = validateEvent(payload); return send(200, { issues, valid: issues.length === 0 }); }
      if (path === '/api/events') { const result = store.ingest(payload); return send(result.code, result); }
      const replay = /^\/api\/events\/([^/]+)\/replay$/.exec(path);
      if (replay) { const result = store.replay(decodeURIComponent(replay[1])); return send(result.code, result); }
      if (path === '/api/demo/seed') {
        if (destination) return send(409, { error: 'Demo fixtures are disabled when a real destination is configured.' });
        for (const event of fixtures()) store.ingest(event);
        return send(200, { ok: true });
      }
      if (path === '/api/demo/health') {
        if (destination) return send(409, { error: 'The real destination cannot be controlled here.' });
        if (!payload || !['up', 'down'].includes(payload.health)) return send(400, { error: 'health must be up or down.' });
        store.setDemoHealth(payload.health); return send(200, { ok: true });
      }
      if (path === '/api/tick') return send(200, { event: await tick() });
      return send(404, { error: 'Route not found.' });
    } catch (error) {
      if (!res.headersSent) send(error.status || 500, { error: error.status ? error.message : 'Request could not be completed.' });
    }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  server.on('close', () => clearInterval(timer));
  const close = async () => {
    clearInterval(timer);
    await new Promise((resolveClose, reject) => server.close(error => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolveClose();
    }));
    // The timer may have started delivery outside an HTTP request. Keep SQLite
    // open until that result has been persisted, even after the socket closes.
    await tick.waitForIdle();
  };
  return { server, store, tick, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const adminToken = process.env.RELAY_ADMIN_TOKEN || randomBytes(24).toString('hex');
  const webhookSecret = process.env.RELAY_WEBHOOK_SECRET || randomBytes(24).toString('hex');
  const dataPath = resolve(process.env.RELAY_DATA_DIR || 'data'); mkdirSync(dataPath, { recursive: true });
  const store = new Store(join(dataPath, 'relayguard.db'));
  const { server, close } = createApp({ store, adminToken, webhookSecret, destination: process.env.RELAY_DESTINATION_URL, destinationToken: process.env.RELAY_DESTINATION_TOKEN });
  const port = Number(process.env.PORT || 4318);
  server.listen(port, '127.0.0.1', () => {
    console.log(`RelayGuard ready: http://127.0.0.1:${server.address().port}/#token=${adminToken}`);
    console.log('The URL grants admin access. Keep it private. Server binds only to loopback.');
    if (!process.env.RELAY_WEBHOOK_SECRET) console.log('Set RELAY_WEBHOOK_SECRET to a stable secret before connecting a webhook sender.');
  });
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    try { await close(); store.close(); process.exit(0); }
    catch (error) { console.error('Shutdown failed:', error.message); process.exit(1); }
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
