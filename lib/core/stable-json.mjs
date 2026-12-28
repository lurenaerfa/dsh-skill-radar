import { createHash } from 'node:crypto';

function normalizeValue(value) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? value : null;
  if (t === 'bigint') return Number(value);
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = normalizeValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const normalized = normalizeValue(value[key]);
    if (normalized === undefined) continue;
    out[key] = normalized;
  }
  return out;
}

export function stableStringify(value) {
  return JSON.stringify(normalizeValue(value));
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}
