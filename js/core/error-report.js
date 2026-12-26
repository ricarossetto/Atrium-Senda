/**
 * ATRIUM — Relato de erro (frontend)
 *
 * Gera a prévia e o código exibidos antes do envio com as mesmas regras do
 * servidor (`error-report-text.js`), que as reaplica como autoridade. Se o
 * navegador não oferecer Web Crypto, o código é provisório até a confirmação
 * do servidor.
 */

import { errorReportCodeBasis, errorReportDay, redactErrorReportFields, redactErrorReportText } from './error-report-text.js?v=3.6.1-r40f.3';

export { redactErrorReportText };

function fnvDigest(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0').toUpperCase();
}

async function sha256Digest(value) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const bytes = new TextEncoder().encode(value);
  const digest = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest).slice(0, 4)].map(byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export async function buildErrorReportCode({ scope = '', message = '', details = '', date = new Date() } = {}) {
  const basis = errorReportCodeBasis({ scope, message, details });
  const day = errorReportDay(date);
  const digest = await sha256Digest(basis);
  if (digest) return { code: `ATR-${day}-${digest}`, provisional: false };
  return { code: `ATR-${day}-${fnvDigest(basis)}`, provisional: true };
}

export async function buildErrorReportPayload(input = {}) {
  const fields = redactErrorReportFields(input);
  const { code, provisional } = await buildErrorReportCode({ ...fields, date: input.date });
  return { code, provisional, ...fields };
}
