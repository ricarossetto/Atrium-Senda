import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isValidCnj } from '../../../js/core/cnj.js';

// Nenhum identificador real, nem hash dele, pode constar deste arquivo: CNJ, OAB e
// expediente têm poucos valores possíveis, e um hash sem chave é revertido por
// tentativa. O número CNJ é reconhecido pela estrutura (dígito verificador). Os
// demais só podem ser conferidos por uma lista externa, com HMAC e chave própria.

/** Faixas reservadas a dados de teste. Fora delas, CNJ com dígito válido é tratado como real. */
export const SYNTHETIC_CNJ_RANGES = Object.freeze([
  Object.freeze({ from: 5000000, to: 5000999 }),
  Object.freeze({ from: 9000000, to: 9999999 })
]);
export const SYNTHETIC_CNJ_MIN_YEAR = 2090;

export const HMAC_KEY_MIN_LENGTH = 32;

const HMAC_RE = /^[0-9a-f]{64}$/;
const REMEDIATION = 'Substituir por valor sintético (ex.: CNJ 5000101-34.2026.8.21.7000, OAB 000000 ou expediente 900000001) e nunca versionar dados reais.';

const CNJ_RE = /(?<!\d)\d{7}[-.\s]?\d{2}[.\s]?\d{4}[.\s]?\d[.\s]?\d{2}[.\s]?\d{4}(?!\d)/g;
const LONG_DIGITS_RE = /(?<!\d)\d{16,20}(?!\d)/g;
const EIGHT_DIGITS_RE = /(?<!\d)\d{8}(?!\d)/g;
const SIX_DIGITS_RE = /(?<!\d)\d{3}[.\s-]?\d{3}(?!\d)/g;
const NINE_DIGITS_RE = /(?<!\d)\d{9}(?!\d)/g;

const onlyDigits = value => String(value ?? '').replace(/\D/g, '');

export function isSyntheticCnj(value) {
  const digits = onlyDigits(value);
  const sequential = Number(digits.slice(0, 7));
  return Number(digits.slice(9, 13)) >= SYNTHETIC_CNJ_MIN_YEAR
    || SYNTHETIC_CNJ_RANGES.some(range => sequential >= range.from && sequential <= range.to);
}

/** CNJ plausível (dígito, ano e segmento) que não pertence às faixas de teste. */
export function looksLikeRealCnj(value) {
  const digits = onlyDigits(value);
  if (digits.length !== 20 || digits[13] === '0') return false;
  const year = Number(digits.slice(9, 13));
  if (year < 1950) return false;
  return isValidCnj(digits) && !isSyntheticCnj(digits);
}

export function hmacIdentifier(value, key) {
  const normalizedKey = String(key ?? '').trim();
  if (normalizedKey.length < HMAC_KEY_MIN_LENGTH) {
    throw new Error(`ATRIUM_PRIVACY_HMAC_KEY deve ter ao menos ${HMAC_KEY_MIN_LENGTH} caracteres.`);
  }
  return createHmac('sha256', normalizedKey).update(onlyDigits(value), 'utf8').digest('hex');
}

/**
 * Lista externa opcional: `ATRIUM_PRIVACY_BLOCKLIST_FILE` aponta para um JSON
 * `[{ id, length, hmac }]`, guardado fora do repositório. Lista sem chave, ilegível
 * ou malformada é erro: ignorá-la faria a auditoria passar sem conferir nada.
 */
export async function loadExternalBlocklist(env = process.env) {
  const file = String(env.ATRIUM_PRIVACY_BLOCKLIST_FILE ?? '').trim();
  if (!file) return null;
  const key = String(env.ATRIUM_PRIVACY_HMAC_KEY ?? '').trim();
  hmacIdentifier('0', key);
  const entries = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  const valid = Array.isArray(entries) && entries.every(entry => typeof entry?.id === 'string'
    && Number.isInteger(entry.length) && HMAC_RE.test(entry.hmac ?? ''));
  if (!valid) throw new Error('ATRIUM_PRIVACY_BLOCKLIST_FILE deve ser um JSON com itens { id, length, hmac }.');
  return { key, entries };
}

function collectBlocklistCandidates(line) {
  const candidates = [];
  const addWithPrefixes = digits => candidates.push(digits, digits.slice(0, 17), digits.slice(0, 16));
  for (const [match] of line.matchAll(CNJ_RE)) addWithPrefixes(onlyDigits(match));
  for (const [match] of line.matchAll(LONG_DIGITS_RE)) addWithPrefixes(match);
  for (const [match] of line.matchAll(EIGHT_DIGITS_RE)) candidates.push(match);
  for (const [match] of line.matchAll(SIX_DIGITS_RE)) candidates.push(onlyDigits(match));
  for (const [match] of line.matchAll(NINE_DIGITS_RE)) candidates.push(match.slice(-6));
  return new Set(candidates);
}

export function scanBlockedIdentifiers({ file, content, lines = null, blocklist = null }) {
  const findings = [];
  const source = lines ?? String(content ?? '').split(/\r?\n/);
  const lengths = new Set(blocklist?.entries.map(entry => entry.length));
  const byHmac = new Map(blocklist?.entries.map(entry => [`${entry.length}:${entry.hmac}`, entry]));

  const report = (index, id, description, evidence) => findings.push({
    id, severity: 'CRITICAL', category: 'blocked-identifier', file, line: index + 1, description, evidence, remediation: REMEDIATION
  });

  source.forEach((line, index) => {
    if (!line || !/\d{3}/.test(line)) return;

    const real = [...line.matchAll(CNJ_RE)].map(([match]) => onlyDigits(match)).filter(looksLikeRealCnj);
    if (real.length > 0) {
      const [first] = real;
      report(index, 'real-cnj', 'Número CNJ com dígito verificador válido fora das faixas de teste.',
        `[CNJ mascarado; ano ${first.slice(9, 13)}, segmento ${first[13]}, tribunal ${first.slice(14, 16)}]`);
    }

    if (byHmac.size === 0) return;
    const reported = new Set();
    for (const digits of collectBlocklistCandidates(line)) {
      if (!lengths.has(digits.length)) continue;
      const entry = byHmac.get(`${digits.length}:${hmacIdentifier(digits, blocklist.key)}`);
      if (!entry || reported.has(entry.id)) continue;
      reported.add(entry.id);
      report(index, entry.id, 'Identificador da lista externa de bloqueio.', '[identificador bloqueado]');
    }
  });

  return findings;
}
