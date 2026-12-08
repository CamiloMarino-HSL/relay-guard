# Architecture and engineering decisions

RelayGuard separates the control plane (operator API) from the data plane (signed webhook ingestion), even though this local workbench serves both through the same HTTP process.

## Durable acceptance

Webhook verification runs on the raw request bytes before JSON decoding. A valid event is canonicalized with recursively sorted object keys, then hashed with SHA-256. A SQLite transaction either inserts the event and audit record together or recognizes the existing identity.

- Same identity and same canonical content: increment duplicate count; do not schedule work.
- Same identity and different content: reject with `409`; preserve the first payload.
- Invalid contract with a usable identity: persist in quarantine and return `422`.
- Unusable identity: reject with `400`; there is no safe event identity to persist.

The canonical representation is an internal identity algorithm, not a claim of RFC 8785 compatibility. Arrays remain ordered. It is separate from the HMAC, which signs exact raw bytes.

## State machine

```mermaid
stateDiagram-v2
  [*] --> queued: valid contract
  [*] --> quarantined: invalid contract
  queued --> delivering: worker claims lease
  retrying --> delivering: due time reached
  delivering --> delivered: HTTP 2xx
  delivering --> retrying: transient failure and attempts remain
  delivering --> dead: permanent failure or retry exhaustion
  delivering --> retrying: expired lease and attempts remain
  delivering --> dead: expired lease and retry budget exhausted
  dead --> queued: operator replay
  retrying --> queued: operator replay
```

`attempts` is the lifetime count. `cycle_attempts` resets on manual replay, so the operator gets a new bounded cycle without losing evidence. Successful and quarantined events cannot be replayed. A corrected quarantined payload needs a new identity.

## Delivery and crash semantics

Claiming a job and recording its new attempt are atomic. The worker leases it for thirty seconds, longer than the ten-second HTTP timeout. On restart or a later claim, expired leases are recovered and the uncertain attempt is closed. Completion checks the attempt number and current state so an older worker result cannot overwrite a newer claim.

Delivery is **at least once**. Persisting a success locally cannot be atomically coupled to a third-party HTTP server committing a business action. Every attempt therefore carries the stable event ID as `Idempotency-Key`. The receiving system must implement deduplication.

Only `2xx` is successful. `408`, `425`, `429`, `5xx` and network failures are retryable. Redirects and other status codes are terminal. Exponential backoff is deterministic for reproducibility; jitter and `Retry-After` handling are future work.

## Transport boundary

The destination is fixed by the operator's process environment, never by event fields. The service requires HTTPS, rejects embedded credentials/fragments, does not follow redirects, and does not persist response bodies. This prevents a webhook sender from choosing a fetch target. A deployment operator can still configure an internal destination; network policy is that operator's responsibility.

The console API requires a bearer token. Host and Origin checks protect the loopback workbench against ordinary cross-origin requests and DNS rebinding. It intentionally does not bind to a public interface. Authentication is a local operator token, not per-user accounts or role-based permissions.

## Evidence and privacy

Audit rows hash a canonical record including the previous hash. Verification checks continuity and content. Save the final hash independently if you need to detect whole-chain replacement. The evidence bundle includes original payloads; handle it as operational data, not a public screenshot.

The API never stores destination response bodies or authentication tokens in audit detail. Database backups, disk encryption, retention and production telemetry are deployment responsibilities. The sample dataset uses fictional customers.

## Why these technologies

- **Node.js built-ins:** small runtime dependency surface, readable HTTP boundary, no framework setup for a local workbench.
- **SQLite WAL:** inspectable persistence and transactional state changes without a separate database service.
- **Vanilla browser modules:** the same console runs as a static portfolio demo and against the real API, without a build chain.
- **Shared pure contract module:** both demos use the same validation, canonicalization and retry rules. The browser intentionally does not claim to implement real server authentication or durable queue semantics.
- **Playwright only for development:** actual browser interaction checks and exportable screenshots.
