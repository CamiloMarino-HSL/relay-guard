import { sign } from '../src/security.mjs';
import { sample } from '../public/fixtures.js';
const secret = process.env.RELAY_WEBHOOK_SECRET;
if (!secret) { console.error('Set RELAY_WEBHOOK_SECRET to the same value as your server.'); process.exit(1); }
const event = sample(process.argv[2] || `evt_${Date.now()}`);
const body = JSON.stringify(event);
const response = await fetch(`http://127.0.0.1:${process.env.PORT || 4318}/webhooks/orders`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-RelayGuard-Signature': sign(body, secret) }, body
});
console.log(response.status, await response.json());
if (!response.ok) process.exitCode = 1;
