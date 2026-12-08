export const CONTRACT = {
  type: 'order.created',
  fields: { order_id: 'string', amount_cents: 'nonnegative integer', currency: '3 uppercase letters', customer: 'string' }
};

export function validEventId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,120}$/.test(id) && id !== '.' && id !== '..';
}

export function validateEvent(event) {
  const issues = [];
  if (!event || typeof event !== 'object' || Array.isArray(event)) return ['Event must be a JSON object.'];
  if (!validEventId(event.id)) issues.push('id must contain 1–120 letters, numbers, dots, colons, dashes or underscores; "." and ".." are reserved.');
  if (event.type !== CONTRACT.type) issues.push('type must be order.created.');
  const d = event.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return [...issues, 'data must be an object.'];
  for (const key of ['order_id', 'customer']) {
    if (typeof d[key] !== 'string' || !d[key].trim() || d[key].length > 160) issues.push(`data.${key} must be a non-empty string of at most 160 characters.`);
  }
  if (!Number.isSafeInteger(d.amount_cents) || d.amount_cents < 0) issues.push('data.amount_cents must be a nonnegative safe integer (minor units, not decimals).');
  if (typeof d.currency !== 'string' || !/^[A-Z]{3}$/.test(d.currency)) issues.push('data.currency must be a 3-letter uppercase code.');
  return issues;
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}

export function retryDelay(attempt, base = 1000, cap = 60000) {
  return Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
}

export function retryable(status) {
  return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
}
