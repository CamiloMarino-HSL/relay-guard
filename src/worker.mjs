import { sign } from './security.mjs';

export function createWorker(store, { destination, destinationToken, secret, fetchImpl = fetch } = {}) {
  if (destination) {
    const parsed = new URL(destination);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) throw new Error('Destination must be HTTPS, without embedded credentials or fragments.');
    if (typeof secret !== 'string' || secret.length < 24) throw new Error('A signing secret of at least 24 characters is required for HTTP delivery.');
  }
  let busy = false;
  const idleWaiters = [];
  async function tick() {
    if (busy) return null;
    busy = true;
    try {
      const event = store.claim();
      if (!event) return null;
      let result;
      if (!destination) {
        const permanent = event.payload.data.order_id.startsWith('REJECT-');
        result = permanent ? { status: 422, detail: 'Demo ERP rejected this order reference.' } : store.demoHealth() === 'up'
          ? { status: 200, detail: 'Demo ERP accepted the order.' }
          : { status: 503, detail: 'Demo ERP unavailable. Restore the destination to recover.' };
      } else {
        try {
          const body = JSON.stringify(event.payload);
          const response = await fetchImpl(destination, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(10000),
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': event.id, 'X-RelayGuard-Signature': sign(body, secret),
              ...(destinationToken ? { Authorization: `Bearer ${destinationToken}` } : {}) } });
          result = { status: response.status, detail: `Destination returned HTTP ${response.status}.` };
          // Do not store third-party response bodies: they may contain credentials or personal information.
          // A cleanup error must not turn a known successful delivery into a retry.
          try { await response.body?.cancel(); } catch { /* Headers already established the delivery result. */ }
        } catch { result = { status: 0, detail: 'Network error or 10-second timeout. Delivery outcome may be unknown.' }; }
      }
      store.finish(event.id, event.attempts, result);
      return store.get(event.id);
    } finally {
      busy = false;
      for (const resolveIdle of idleWaiters.splice(0)) resolveIdle();
    }
  }
  // Shut down the timer first, then await the in-flight delivery before closing SQLite.
  tick.waitForIdle = () => busy ? new Promise(resolveIdle => idleWaiters.push(resolveIdle)) : Promise.resolve();
  return tick;
}
