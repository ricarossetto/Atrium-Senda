const HEADER_CONTROL_RE = /[\r\n\u0000-\u001f\u007f]/;
const HEADER_CONTROL_GLOBAL_RE = /[\r\n\u0000-\u001f\u007f]+/g;
const FORBIDDEN_EMAIL_CHARS_RE = /[\s,;'"<>\\]/;
const LOCAL_PART_RE = /^[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DOMAIN_TLD_RE = /^[A-Za-z]{2,}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

export function isStrictEmailAddress(value) {
  if (typeof value !== 'string') return false;
  if (HEADER_CONTROL_RE.test(value)) return false;
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 254) return false;
  if (FORBIDDEN_EMAIL_CHARS_RE.test(trimmed)) return false;
  const parts = trimmed.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!LOCAL_PART_RE.test(local)) return false;
  if (!domain || domain.length > 253 || !domain.includes('.')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  if (!DOMAIN_TLD_RE.test(tld)) return false;
  return true;
}

export function sanitizeEmailHeaderValue(value, maxLength = 998) {
  return String(value ?? '')
    .replace(HEADER_CONTROL_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function validateAndSanitizeFromHeader(value) {
  if (typeof value !== 'string') return null;
  if (HEADER_CONTROL_RE.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const angleMatch = trimmed.match(/^([^<>]*)<([^<>]+)>$/);
  if (angleMatch) {
    const rawName = angleMatch[1];
    const address = angleMatch[2].trim();
    if (!isStrictEmailAddress(address)) return null;
    const safeName = sanitizeEmailHeaderValue(rawName, 120).replace(/["\\]/g, '').trim();
    return safeName ? `${safeName} <${address}>` : address;
  }
  if (!isStrictEmailAddress(trimmed)) return null;
  return trimmed;
}

export function sanitizeEmailHeadersMap(headers = {}) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  const clean = {};
  for (const [key, val] of Object.entries(headers)) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || !HEADER_NAME_RE.test(cleanKey) || cleanKey.length > 78) continue;
    const cleanVal = sanitizeEmailHeaderValue(val, 998);
    if (!cleanVal) continue;
    clean[cleanKey] = cleanVal;
  }
  return clean;
}
