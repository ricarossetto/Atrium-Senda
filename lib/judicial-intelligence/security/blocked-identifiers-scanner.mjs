import { createHash } from 'node:crypto';

// Hashes SHA-256 de identificadores reais (apenas dígitos, sem pontuação)
// banidos do repositório público. Nunca registrar os valores originais em claro.
export const BLOCKED_IDENTIFIER_HASHES = Object.freeze([
  Object.freeze({
    id: 'blocked-real-cnj-b1',
    length: 20,
    sha256: '1b3aba0c4becc59ccb54556bc9c33615c87071cc1cd1635b7bb2a7b52b7043af',
    description: 'CNJ real bloqueado (B1) detectado no código ou em fixture.'
  }),
  Object.freeze({
    id: 'blocked-real-cnj-b1-prefix',
    length: 16,
    sha256: '8770782f20efaa80372622c5a6bc6883db6ec216740455506d8e772e3817db73',
    description: 'Prefixo de CNJ real bloqueado (B1) detectado no código ou em fixture.'
  }),
  Object.freeze({
    id: 'blocked-real-cnj-b2',
    length: 20,
    sha256: '080018be050010d4dd7cfb827ec4bc88e36331fe0aa6b97fb0dad60dabb315d9',
    description: 'CNJ real bloqueado (B2) detectado no código ou em fixture.'
  }),
  Object.freeze({
    id: 'blocked-real-cnj-b2-prefix',
    length: 17,
    sha256: 'c17359097dca9951a4af124491080de416abbb6a33d1e073c43dfda779fd2b10',
    description: 'Prefixo de 17 dígitos de CNJ real bloqueado (B2) detectado no código ou em fixture.'
  }),
  Object.freeze({
    id: 'blocked-real-oab-b3',
    length: 6,
    sha256: 'b6bf1e96e74dee6094ed4cb919d820b85f9bc0ae65a2f6937fe701ef54c93494',
    description: 'Número real de inscrição OAB bloqueado (B3) detectado no código, HTML ou fixture.'
  }),
  Object.freeze({
    id: 'blocked-suspect-pje-expediente',
    length: 8,
    sha256: '6cb6cf51430b18f65c295680a0631dc8875e41c0e359921a8ea7585bb7dd283f',
    description: 'Identificador de expediente PJe suspeito bloqueado detectado em fixture ou código.'
  }),
  Object.freeze({
    id: 'blocked-suspect-pje-expediente-pair',
    length: 8,
    sha256: '1555518cdd2aff228908094dde3eb16d3a2254437a4e9d7fd6228120d8cb6392',
    description: 'Identificador par de expediente PJe suspeito bloqueado detectado em fixture ou código.'
  })
]);

const REMEDIATION = 'Substituir por valor 100% sintético (ex.: OAB 000000/000001, CNJ 5000101-34.2026.8.21.7000 ou expediente 900000001) e nunca versionar dados reais.';

const FORMATTED_CNJ_RE = /\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/g;
const LONG_DIGITS_RE = /(?<!\d)\d{16,20}(?!\d)/g;
const EIGHT_DIGITS_RE = /(?<!\d)\d{8}(?!\d)/g;
const SIX_DIGITS_RE = /(?<!\d)\d{3}[.\s-]?\d{3}(?!\d)/g;
const NINE_DIGITS_RE = /(?<!\d)\d{9}(?!\d)/g;

export function hashNormalizedDigits(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return createHash('sha256').update(digits, 'utf8').digest('hex');
}

function buildLookup(entries) {
  const byLength = new Map();
  for (const entry of entries) {
    if (!byLength.has(entry.length)) byLength.set(entry.length, new Map());
    byLength.get(entry.length).set(entry.sha256, entry);
  }
  return byLength;
}

const DEFAULT_LOOKUP = buildLookup(BLOCKED_IDENTIFIER_HASHES);

function collectLineCandidates(line) {
  const candidates = [];

  for (const match of line.matchAll(FORMATTED_CNJ_RE)) {
    const digits = match[0].replace(/\D/g, '');
    candidates.push(digits, digits.slice(0, 17), digits.slice(0, 16));
  }
  for (const match of line.matchAll(LONG_DIGITS_RE)) {
    const digits = match[0];
    candidates.push(digits);
    if (digits.length >= 17) candidates.push(digits.slice(0, 17));
    if (digits.length >= 16) candidates.push(digits.slice(0, 16));
  }
  for (const match of line.matchAll(EIGHT_DIGITS_RE)) {
    candidates.push(match[0]);
  }
  for (const match of line.matchAll(SIX_DIGITS_RE)) {
    const digits = match[0].replace(/\D/g, '');
    if (digits.length === 6) candidates.push(digits);
  }
  for (const match of line.matchAll(NINE_DIGITS_RE)) {
    candidates.push(match[0].slice(-6));
  }

  return candidates;
}

export function scanBlockedIdentifiers({ file, content, lines = null, entries = BLOCKED_IDENTIFIER_HASHES }) {
  const lookup = entries === BLOCKED_IDENTIFIER_HASHES ? DEFAULT_LOOKUP : buildLookup(entries);
  const findings = [];
  const source = lines ?? String(content ?? '').split(/\r?\n/);

  for (let index = 0; index < source.length; index += 1) {
    const line = source[index];
    if (!line || !/\d/.test(line)) continue;
    const candidates = collectLineCandidates(line);
    if (candidates.length === 0) continue;

    const matchedIdsOnLine = new Set();
    for (const digits of candidates) {
      const bucket = lookup.get(digits.length);
      if (!bucket) continue;
      const digest = createHash('sha256').update(digits, 'utf8').digest('hex');
      const rule = bucket.get(digest);
      if (!rule || matchedIdsOnLine.has(rule.id)) continue;
      matchedIdsOnLine.add(rule.id);
      findings.push({
        id: rule.id,
        severity: 'CRITICAL',
        category: 'blocked-identifier',
        file,
        line: index + 1,
        description: rule.description,
        evidence: `[identificador bloqueado; sha256=${digest.slice(0, 12)}…]`,
        remediation: REMEDIATION
      });
    }
  }

  return findings;
}
