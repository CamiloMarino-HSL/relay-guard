# API

Local base URL: `http://127.0.0.1:4318`. No CORS access is enabled. JSON request bodies are limited to 64 KiB. No real external destination is configured by default.

## Order contract

```json
{
  "id": "evt_order_1048",
  "type": "order.created",
  "data": {
    "order_id": "ORD-1048",
    "customer": "Northstar Studio",
    "amount_cents": 24800,
    "currency": "EUR"
  }
}
```

`id`: 1–120 ASCII letters, numbers, dots, colons, dashes or underscores; the exact values `.` and `..` are reserved because URL paths normalize them. `order_id` and `customer`: nonblank strings, at most 160 characters. `amount_cents`: a nonnegative JavaScript safe integer. `currency`: three uppercase letters. Additional fields are preserved and participate in content identity.

## Signed ingestion

`POST /webhooks/orders` needs `Content-Type: application/json` and `X-RelayGuard-Signature`:

```text
t=<unix-seconds>,v1=<lowercase-hex-HMAC-SHA256>
```

The signed bytes are `<unix-seconds>.` followed by the **exact raw JSON request body**. Use `RELAY_WEBHOOK_SECRET` as the key. Timestamps must be within five minutes of the server clock. Retransmitting the same event under a new timestamp remains deduplicated by event ID.

```js
import { createHmac } from 'node:crypto';
const body = JSON.stringify(event);
const timestamp = Math.floor(Date.now() / 1000);
const signature = createHmac('sha256', secret)
  .update(`${timestamp}.`).update(body).digest('hex');
await fetch('http://127.0.0.1:4318/webhooks/orders', {
  method: 'POST', body,
  headers: {
    'Content-Type': 'application/json',
    'X-RelayGuard-Signature': `t=${timestamp},v1=${signature}`
  }
});
```

| Status | Meaning |
| --- | --- |
| 202 | Accepted and queued |
| 200 | Exact duplicate acknowledged; no extra delivery |
| 400 | Invalid JSON or unusable event identity |
| 401 | Signature missing, invalid or expired |
| 409 | Existing identity with different content |
| 413 | Body larger than 64 KiB |
| 415 | Unsupported content type |
| 422 | Contract failure persisted in quarantine |

## Operator endpoints

All `/api/` endpoints except `/api/health` need `Authorization: Bearer <RELAY_ADMIN_TOKEN>`. The console's event composer is an authenticated operator endpoint; it bypasses webhook signature verification deliberately. POSTs require JSON, including `{}` where there are no arguments.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Minimal process health; no private data |
| GET | `/api/events` | Latest 200 events, full-store counters, adapter mode |
| GET | `/api/events/:id` | Immutable payload and full delivery attempt history |
| POST | `/api/events` | Operator intake with contract and identity validation |
| POST | `/api/events/:id/replay` | Replay a retrying/dead event; `409` for other states |
| POST | `/api/validate` | Validate only; no persistence or delivery |
| GET | `/api/evidence` | Download events, attempts and chained audit log |
| POST | `/api/tick` | Process at most one due event; normal background worker still runs |
| POST | `/api/demo/seed` | Add fictional fixtures; preserves existing identities |
| POST | `/api/demo/health` | `{"health":"up"}` or `{"health":"down"}` |

Demo endpoints are disabled when `RELAY_DESTINATION_URL` is set. Local demo order IDs beginning with `REJECT-` receive permanent HTTP `422` responses regardless of the simulated ERP health. This is a testing convention, not a production contract rule.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4318` | Loopback listener port |
| `RELAY_DATA_DIR` | `./data` | Directory containing `relayguard.db` |
| `RELAY_ADMIN_TOKEN` | Random per process | Operator credential, minimum 24 characters |
| `RELAY_WEBHOOK_SECRET` | Random per process | Shared HMAC secret, minimum 24 characters |
| `RELAY_DESTINATION_URL` | None | Fixed HTTPS destination; omitted means local demo adapter |
| `RELAY_DESTINATION_TOKEN` | None | Optional outgoing bearer credential |

Environment files are not loaded automatically. Export variables in your shell. Stable secrets are required to keep sender configuration valid across process restarts. Do not commit credentials.
