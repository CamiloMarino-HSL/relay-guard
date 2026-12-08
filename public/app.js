import { Demo } from './demo.js';
import { sample } from './fixtures.js';

const $ = id => document.getElementById(id);
const isLive = document.querySelector('meta[name="relay-mode"]').content === 'live';
const demo = isLive ? null : new Demo();
const statuses = { delivered: 'Delivered', dead: 'Dead letter', retrying: 'Retrying', queued: 'Queued', delivering: 'Delivering', quarantined: 'Quarantined' };
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const badge = status => `<span class="badge ${Object.hasOwn(statuses, status) ? status : ''}">${esc(statuses[status] || status)}</span>`;
const time = value => new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const money = data => Number.isSafeInteger(data?.amount_cents) && /^[A-Z]{3}$/.test(data?.currency) ? new Intl.NumberFormat('en', { style: 'currency', currency: data.currency }).format(data.amount_cents / 100) : 'Invalid amount';
let token = '', state = { events: [], stats: {}, health: 'down' }, selected = null, tab = 'timeline', detailKey = '', listKey = '', refreshing = false, toastTimer;
if (isLive && location.hash.startsWith('#token=')) { token = new URLSearchParams(location.hash.slice(1)).get('token') || ''; history.replaceState(null, '', location.pathname + location.search); }

function toast(message, error = false) {
  $('toast').textContent = message; $('toast').classList.toggle('error', error); $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}
async function request(path, { method = 'GET', body } = {}) {
  if (!isLive) return demo.request(path, { method, body });
  const response = await fetch(path, { method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const result = await response.json();
  if (response.status === 401) { token = ''; if (!$('login').open) $('login').showModal(); throw new Error('Connect with the admin token from your terminal.'); }
  if (!response.ok && !(path === '/api/events' && response.status === 422)) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}
async function action(button, task) {
  button.disabled = true;
  try { await task(); detailKey = ''; await refresh(); } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; renderStats(); }
}

function renderList() {
  const query = $('search').value.toLowerCase(), filter = $('status').value;
  const visible = state.events.filter(event => (filter === 'all' || event.status === filter) && `${event.id} ${event.payload?.data?.order_id} ${event.payload?.data?.customer}`.toLowerCase().includes(query));
  const key = JSON.stringify(visible.map(event => [event.id, event.payload?.data, event.status, event.duplicates, event.attempts])) + selected;
  if (key === listKey) return;
  listKey = key;
  const focusedId = $('event-list').contains(document.activeElement) ? document.activeElement.dataset.id : null;
  $('event-list').innerHTML = visible.map(event => `<tr class="${selected === event.id ? 'selected' : ''}"><td><button class="event-link" data-id="${esc(event.id)}" aria-label="Inspect ${esc(event.id)}"><strong>${esc(event.id)}</strong><small>${esc(event.payload?.data?.customer || 'Unknown customer')}${event.duplicates ? ` · ${event.duplicates} duplicate${event.duplicates === 1 ? '' : 's'}` : ''}</small></button></td><td>${badge(event.status)}</td><td class="attempt-count">${esc(event.attempts)} <span aria-hidden="true">↗</span></td><td class="amount">${esc(money(event.payload?.data))}</td></tr>`).join('');
  $('empty').hidden = visible.length > 0;
  $('event-count').textContent = state.events.length;
  $('table-caption').textContent = `${visible.length} of ${state.events.length} loaded events · latest 200 max`;
  if (focusedId) $('event-list').querySelector(`[data-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
}
function renderStats() {
  const s = state.stats;
  $('metric-total').textContent = s.total || 0; $('nav-count').textContent = s.total || 0;
  $('metric-delivered').textContent = s.delivered || 0;
  $('metric-attention').textContent = (s.dead || 0) + (s.quarantined || 0);
  $('metric-duplicates').textContent = s.duplicates || 0;
  $('delivery-rate').textContent = s.total ? `${Math.round(s.delivered / s.total * 100)}% of unique events delivered` : 'Awaiting incoming events';
  const real = state.mode === 'http', up = state.health === 'up';
  $('destination-name').textContent = real ? 'Configured endpoint' : 'Demo ERP';
  $('destination-health').innerHTML = real ? '<span class="dot"></span> Check event outcomes' : `<span class="dot ${up ? '' : 'down'}"></span> ${up ? 'Online · accepting orders' : 'Offline · failures simulated'}`;
  $('health').hidden = real; $('seed').hidden = real;
  $('health').textContent = up ? 'Simulate outage' : 'Restore ERP ↗';
  $('incident-title').textContent = real ? 'Your delivery history, in one place.' : up ? 'Destination restored. Recover the failed deliveries.' : 'The ERP is offline. Your orders are safely in the inbox.';
  $('incident-description').textContent = up || real ? 'Replay eligible events. Permanent rejections still need a corrected order with a new ID.' : 'Restore the destination, then replay failed events. The original payload stays intact.';
  $('replay-all').disabled = !state.events.some(e => ['dead', 'retrying'].includes(e.status));
}
async function renderDetail() {
  if (!selected) return;
  const id = selected;
  const event = await request(`/api/events/${encodeURIComponent(id)}`);
  if (selected !== id) return;
  const key = JSON.stringify(event) + tab;
  if (key === detailKey) return;
  detailKey = key;
  const focused = $('detail-body').contains(document.activeElement) ? document.activeElement : null;
  const focusSelector = focused?.dataset.tab ? `[data-tab="${CSS.escape(focused.dataset.tab)}"]` : focused?.hasAttribute('data-replay') ? '[data-replay]' : null;
  $('detail-title').textContent = event.id;
  const history = event.history || [];
  const timeline = `<ol class="timeline"><li class="success"><strong>Received & persisted</strong><p>Event identity stored before delivery.</p><time>${esc(time(event.created_at))}</time></li>${event.duplicates ? `<li class="success"><strong>${event.duplicates} duplicate${event.duplicates === 1 ? '' : 's'} blocked</strong><p>Same content acknowledged. No extra job created.</p></li>` : ''}${event.issues.length ? `<li class="failed"><strong>Contract rejected</strong><p>${event.issues.map(esc).join('<br>')}</p></li>` : ''}${history.map(attempt => `<li class="${attempt.status >= 200 && attempt.status < 300 ? 'success' : 'failed'}"><strong>Attempt ${esc(attempt.number)} · ${attempt.status ? 'HTTP ' + esc(attempt.status) : 'Outcome unknown'}</strong><p>${esc(attempt.detail || 'Delivery in progress.')}</p><time>${esc(time(attempt.started_at))}</time></li>`).join('')}${event.status === 'retrying' ? `<li><strong>Retry scheduled</strong><p>Exponential backoff · due ${esc(time(event.next_at))}</p></li>` : ''}</ol>`;
  $('detail-body').innerHTML = `<div class="detail-summary">${badge(event.status)}<dl class="detail-meta"><div><dt>Order</dt><dd>${esc(event.payload?.data?.order_id || '—')}</dd></div><div><dt>Value</dt><dd>${esc(money(event.payload?.data))}</dd></div><div><dt>Total attempts</dt><dd>${esc(event.attempts)} · ${event.cycle_attempts}/4 this cycle</dd></div><div><dt>Duplicate receipts</dt><dd>${esc(event.duplicates)}</dd></div></dl></div><div class="tabs" role="group" aria-label="Inspector view"><button class="tab ${tab === 'timeline' ? 'active' : ''}" data-tab="timeline" aria-pressed="${tab === 'timeline'}">Delivery timeline</button><button class="tab ${tab === 'payload' ? 'active' : ''}" data-tab="payload" aria-pressed="${tab === 'payload'}">Original payload</button></div>${tab === 'timeline' ? timeline : `<pre class="payload-view">${esc(JSON.stringify(event.payload, null, 2))}</pre>`}<div class="detail-actions">${['dead', 'retrying'].includes(event.status) ? '<button class="button secondary" data-replay>↻ Replay this event</button><p>Reuses the original payload and idempotency key. A new retry cycle is recorded.</p>' : event.status === 'quarantined' ? '<p>Delivery blocked by the contract. Correct the data in Contract lab and use a new event ID.</p>' : event.status === 'delivered' ? '<p>Delivered successfully. Replay is disabled to reduce accidental downstream side effects.</p>' : '<p>The worker will process this event automatically.</p>'}</div>`;
  if (focusSelector) ($('detail-body').querySelector(focusSelector) || $('detail-title')).focus({ preventScroll: true });
}
async function refresh() {
  if (refreshing || (isLive && !token)) return;
  refreshing = true;
  try {
    state = await request('/api/events');
    if (!state.events.some(e => e.id === selected)) { selected = state.events.find(e => e.status === 'dead' && !e.payload?.data?.order_id?.startsWith('REJECT-'))?.id || state.events[0]?.id || null; detailKey = ''; }
    renderStats(); renderList(); await renderDetail();
  } finally { refreshing = false; }
}

$('search').addEventListener('input', renderList); $('status').addEventListener('change', renderList);
$('event-list').addEventListener('click', event => {
  const button = event.target.closest('[data-id]'); if (!button) return;
  selected = button.dataset.id; detailKey = ''; renderList(); renderDetail().catch(error => toast(error.message, true));
});
$('detail-body').addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.dataset.tab) { tab = button.dataset.tab; renderDetail().catch(error => toast(error.message, true)); }
  if (button.hasAttribute('data-replay')) action(button, async () => { await request(`/api/events/${encodeURIComponent(selected)}/replay`, { method: 'POST', body: {} }); toast('Replay queued. Original event identity preserved.'); });
});
$('seed').addEventListener('click', event => action(event.currentTarget, async () => {
  if (!isLive && !confirm('Reset the browser demo? This removes its local events and restores the sample incident.')) return;
  await request('/api/demo/seed', { method: 'POST', body: {} }); selected = null; toast(isLive ? 'Sample events loaded. Existing events were preserved.' : 'Demo reset. Explore the failed deliveries.');
}));
$('health').addEventListener('click', event => action(event.currentTarget, async () => {
  await request('/api/demo/health', { method: 'POST', body: { health: state.health === 'up' ? 'down' : 'up' } }); toast(state.health === 'up' ? 'Demo outage started.' : 'Demo ERP restored. Replay eligible events to recover.');
}));
$('replay-all').addEventListener('click', event => action(event.currentTarget, async () => {
  const eligible = state.events.filter(e => ['dead', 'retrying'].includes(e.status)); let count = 0;
  for (const row of eligible) { await request(`/api/events/${encodeURIComponent(row.id)}/replay`, { method: 'POST', body: {} }); count++; }
  toast(`${count} replay${count === 1 ? '' : 's'} queued. Permanent rejections may fail again.`);
}));
for (const exportButton of [$('nav-evidence'), $('mobile-evidence')]) exportButton.addEventListener('click', event => action(event.currentTarget, async () => {
  const bundle = await request('/api/evidence'); const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = 'relayguard-evidence.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000); toast('Evidence exported: payloads, attempts and a SHA-256 audit chain.');
}));
$('payload').value = JSON.stringify(sample(`evt_lab_${Date.now()}`), null, 2);
function parseEditor() { try { return JSON.parse($('payload').value); } catch { throw new Error('Invalid JSON. Check quotes, commas and brackets.'); } }
$('validate').addEventListener('click', event => action(event.currentTarget, async () => {
  const result = await request('/api/validate', { method: 'POST', body: parseEditor() });
  $('validation').textContent = result.valid ? 'Contract valid. Ready to send; nothing has been delivered.' : result.issues.join(' ');
}));
$('send').addEventListener('click', event => action(event.currentTarget, async () => {
  const result = await request('/api/events', { method: 'POST', body: parseEditor() }); selected = result.id;
  const message = result.duplicate ? 'Duplicate blocked. No extra delivery scheduled.' : result.status === 'quarantined' ? 'Quarantined: ' + result.issues.join(' ') : 'Accepted and persisted. Delivery queued.';
  $('validation').textContent = message; toast(message);
}));
$('new-id').addEventListener('click', () => { try { const data = parseEditor(); if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('The event must be a JSON object.'); data.id = `evt_lab_${crypto.randomUUID().slice(0, 12)}`; $('payload').value = JSON.stringify(data, null, 2); $('validation').textContent = 'New identity assigned. Validate before sending.'; } catch (error) { toast(error.message, true); } });
$('login').addEventListener('cancel', event => event.preventDefault());
$('login-form').addEventListener('submit', event => {
  event.preventDefault(); token = $('admin-token').value.trim();
  action(event.submitter, async () => { await request('/api/events'); $('login').close(); $('admin-token').value = ''; await refresh(); }).catch(error => toast(error.message, true));
});
if (isLive) {
  $('mode-badge').textContent = 'LOCAL SERVICE'; $('live-label').textContent = 'Live · refreshes every 2s';
  $('mode-note').textContent = 'Connected to your local Node.js service · SQLite persistence · signed webhook endpoint at /webhooks/orders.';
  $('seed').querySelector('span').textContent = 'Load sample incident';
  if (!token) $('login').showModal();
} else if (!demo.events.length) demo.seed();
refresh().catch(error => toast(error.message, true));
setInterval(async () => {
  if (document.hidden || (isLive && !token)) return;
  try { if (demo) demo.tick(); await refresh(); } catch (error) { toast(error.message, true); }
}, isLive ? 2000 : 1200);
