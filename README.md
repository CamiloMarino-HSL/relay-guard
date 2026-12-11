# RelayGuard

**Every event. Accounted for.**

[![Tests](https://github.com/hive-systems-labs/relay-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/hive-systems-labs/relay-guard/actions/workflows/ci.yml)

A webhook reliability workbench for the moment an automation meets a real-world failure: an ERP goes offline, the sender retries an order, or a payload changes shape. RelayGuard keeps the original event, shows why delivery stopped, and lets an operator recover it with the same idempotency key.

[Try the interactive demo](https://hive-systems-labs.github.io/relay-guard/) · [Architecture](docs/architecture.md) · [API](docs/api.md)

![RelayGuard event inbox and recovery timeline](docs/screenshot.png)

## The problem it solves

An order reaches your webhook endpoint. Your ERP returns `503`. The sender sends the order again. Without a durable inbox, the order may disappear or produce duplicate downstream work. RelayGuard separates **accepting an event** from **delivering it**, makes each attempt observable, and preserves evidence when an operator intervenes.

Useful for ecommerce-to-ERP integrations, internal automation pipelines, and integration prototypes where recovery must be demonstrated and tested.

## Try the incident in 90 seconds

1. Open the [demo](https://hive-systems-labs.github.io/relay-guard/). It starts with five synthetic orders: one delivered, three dead letters, and one contract failure. A repeated event has already been blocked.
2. Select a dead letter. Inspect its original payload and its four delivery attempts.
3. Click **Restore ERP**, then **Replay eligible**. Two orders recover; the permanent rejection still needs a corrected order. The malformed payload remains quarantined.
4. In **Contract lab**, send an order twice. The second receipt is acknowledged without creating another delivery.
5. Change the amount but reuse the same event ID. RelayGuard rejects the identity conflict and preserves the original.
6. Export the evidence bundle to inspect payloads, attempts, and a chained audit log.

**The hosted demo is a browser simulation with synthetic data stored locally.** It sends no webhooks and does not run the backend. The repository also contains the functioning Node.js service described below. The simulation shares contract validation and retry rules with the backend; browser storage is not a substitute for SQLite durability or server-side signature checks.

## Run the real service

Requires **Node.js 24+**. There are **zero production npm dependencies**. Node's built-in SQLite module may emit an experimental warning on some Node 24 versions.

```sh
git clone https://github.com/hive-systems-labs/relay-guard.git
cd relay-guard
node src/server.mjs
```

Open the console URL printed in your terminal. It contains a randomly generated admin token in a URL fragment; the app removes the fragment and keeps the token in memory for the current tab. The server binds to `127.0.0.1`. **Keep that URL private.** Reloading the tab requires the token again.

Click **Load sample incident** to queue synthetic orders. The local demo adapter initially returns `503`; after four attempts, events enter the dead-letter queue. Restore the ERP and replay them. All events and attempts survive a restart in `data/relayguard.db`.

### Receive a signed webhook

Set a stable secret before starting the server. In PowerShell:

```powershell
$env:RELAY_WEBHOOK_SECRET = 'replace-with-a-random-secret-at-least-24-characters'
node src/server.mjs
```

In another terminal, with the same environment variable:

```powershell
$env:RELAY_WEBHOOK_SECRET = 'replace-with-a-random-secret-at-least-24-characters'
node scripts/send.mjs evt_my_order_01
node scripts/send.mjs evt_my_order_01
```

The first request returns `202`; the duplicate returns `200` with `duplicate: true`. See [the API guide](docs/api.md) for the HMAC format and response codes. In bash/zsh, use `export RELAY_WEBHOOK_SECRET='your-secret'` instead.

### Deliver to your integration

Set `RELAY_DESTINATION_URL` to a trusted HTTPS endpoint at startup. Optionally set `RELAY_DESTINATION_TOKEN` for a bearer-authenticated destination. Changing the destination requires restarting the service. When a real destination is configured, sample seeding and simulated health controls are disabled.

Each POST includes the original event, `Idempotency-Key: <event.id>`, and an HMAC signature in `X-RelayGuard-Signature`. Redirects are not followed. Requests time out after ten seconds. Third-party response bodies are not stored.

**Delivery is at least once.** A crash or timeout can happen after the recipient commits an order but before RelayGuard records success. Your recipient must honor the idempotency key. Intake deduplication alone cannot guarantee exactly-once business effects.

## What is implemented

| Capability | Behavior |
| --- | --- |
| Durable intake | SQLite WAL, atomic event insert and audit record before acknowledgement |
| Signature verification | HMAC-SHA256 over timestamp + raw request bytes; five-minute freshness window |
| Identity protection | Canonical payload hashing; duplicate acknowledgement; `409` for same ID with different content |
| Contract validation | Explicit `order.created` contract; invalid payloads with usable IDs are quarantined |
| Retry policy | 1s / 2s / 4s backoff, four attempts per cycle; retries network failures, `408`, `425`, `429`, and `5xx` |
| Dead-letter handling | Permanent failures stop immediately; exhausted retries require operator intervention |
| Recovery | Replay preserves payload, event ID, and full attempt history; resets the retry cycle |
| Crash recovery | Thirty-second delivery lease; an expired in-flight attempt is recorded with unknown outcome |
| Evidence | JSON export with payloads, attempt history and SHA-256 chained audit records |
| Operator console | Search, status filters, event inspector, contract lab, responsive layout and keyboard controls |

## How it works

```mermaid
flowchart LR
  S[Webhook sender] --> H[Verify HMAC and timestamp]
  H --> I[Check immutable event identity]
  I --> V[Validate contract]
  V -->|valid| Q[(SQLite durable inbox)]
  V -->|invalid| X[Quarantine]
  Q --> W[Leased worker]
  W --> D[Fixed HTTPS destination]
  D -->|2xx| OK[Delivered]
  D -->|transient failure| R[Backoff and retry]
  R --> W
  D -->|permanent or exhausted| DL[Dead-letter queue]
  DL -->|operator replay| Q
```

## Verify it

```sh
npm test
npm run check
# Browser tests only: installs the development dependency and Chromium.
npm ci
npx playwright install chromium
npm run test:browser
# Inspect an exported evidence bundle:
node scripts/verify-evidence.mjs relayguard-evidence.json
```

The tests cover contract boundaries, signatures, identity conflicts, retries, persistence, crash leases, replay, API access controls, and browser workflows. CI runs engine/API tests on Linux and Windows and browser tests on Linux before publishing the static demo.

## Deliberate boundaries

- **Local integration workbench**, not a hosted multi-tenant webhook service. There is one fixed destination and one contract. Remote ingress requires a separately secured reverse proxy, TLS, operational rate limits and authentication architecture.
- The webhook signature format is RelayGuard's format. Vendor-specific signatures need a verified adapter before connecting Stripe, Shopify or another provider directly.
- The store retains payloads and audit records. Use synthetic data for demonstrations. Before storing customer data, define retention, encryption, access controls and backups suitable for your environment.
- The SHA-256 chain provides consistency checks relative to a trusted copy of its final hash. It is not a digital signature; an administrator with write access could rewrite the entire chain. It does not attest that a remote recipient performed a business action.
- The inbox displays the latest 200 events. This is a single-process workbench with a single active delivery; large workloads need queue partitioning, retention and operational monitoring. `Retry-After`, jitter, per-customer routing and horizontal worker orchestration are not implemented.
- `currency` validates the shape of the code, not ISO membership. Amounts are nonnegative safe integers in minor units; financial reconciliation and refunds belong in separate contracts.

## Project layout

```text
src/       HTTP API, SQLite store, delivery worker and HMAC verification
public/    Browser console, shared contract and explicitly labeled simulation
scripts/   Signed webhook sender and evidence verifier
tests/     Engine, API, security and browser tests
docs/      Architecture and API guides, screenshots
```

## Need this for your own integration?

This repository is a demo with synthetic data. Hive Systems Labs builds the production version: connected to your ERP or API, with your contracts and your recovery rules. [Get in touch](https://hivesystemslabs.com/#contacto) or write to hello@hivesystemslabs.com.

[MIT license](LICENSE). Built at [Hive Systems Labs](https://github.com/hive-systems-labs).
