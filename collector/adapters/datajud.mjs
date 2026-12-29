import { findStrongDuplicateIndexes, pickKeeperIndex } from '../../js/core/contact-identity.js';
import { todayIsoInSaoPaulo } from '../../lib/core/strict-date.mjs';
import { isValidCalendarDate } from '../../lib/core/strict-date.mjs';
import { parseStrictDateOnly } from '../../lib/core/strict-date.mjs';
import { isValidCalendarIsoDate } from '../../lib/state-record-rules.mjs';
import {
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
  DEFAULT_MAX_HTTP_BODY_BYTES
} from '../../lib/core/http-body-limit.mjs';
import { normalizeBounded } from '../../lib/bounded-normalize.mjs';
import { applyMonitoringScopes, monitoringTermsById } from '../../lib/office/monitoring-scope.mjs';
import { pointsToReservedContact, releaseReservedClients } from '../../lib/office/reserved-client.mjs';

const API_BASE = 'https://api-publica.datajud.cnj.jus.br';
export const OFFICIAL_DEFAULT_KEY = 'cDZHYzlZa0JadVREZDJCendQbXY6SkJlTzNjLV9TRENyQk1RdnFKZGRQdw==';
const OFFICIAL_KEY_PAGE = 'https://datajud-wiki.cnj.jus.br/api-publica/acesso/';
const PROCESS_RE = /\b\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}\b/g;
const STATE_ALIASES = {
  '01': 'tjac', '02': 'tjal', '03': 'tjap', '04': 'tjam', '05': 'tjba', '06': 'tjce', '07': 'tjdft',
  '08': 'tjes', '09': 'tjgo', '10': 'tjma', '11': 'tjmt', '12': 'tjms', '13': 'tjmg', '14': 'tjpa',
  '15': 'tjpb', '16': 'tjpr', '17': 'tjpe', '18': 'tjpi', '19': 'tjrj', '20': 'tjrn', '21': 'tjrs',
  '22': 'tjro', '23': 'tjrr', '24': 'tjsc', '25': 'tjse', '26': 'tjsp', '27': 'tjto'
};

// DataJud identifica os TREs pela UF (api_publica_tre-rs) e a Justiça Militar
// estadual por tjmmg/tjmrs/tjmsp — códigos TR da Resolução CNJ 65/2008.
// DF usa `tre-df`: a wiki oficial ainda lista `tre-dft`, mas o endpoint vivo
// responde 200 em `tre-df` e index_not_found em `tre-dft` (verificado 20/09/2026).
const TRE_ALIASES = {
  '01': 'tre-ac', '02': 'tre-al', '03': 'tre-ap', '04': 'tre-am', '05': 'tre-ba', '06': 'tre-ce', '07': 'tre-df',
  '08': 'tre-es', '09': 'tre-go', '10': 'tre-ma', '11': 'tre-mt', '12': 'tre-ms', '13': 'tre-mg', '14': 'tre-pa',
  '15': 'tre-pb', '16': 'tre-pr', '17': 'tre-pe', '18': 'tre-pi', '19': 'tre-rj', '20': 'tre-rn', '21': 'tre-rs',
  '22': 'tre-ro', '23': 'tre-rr', '24': 'tre-sc', '25': 'tre-se', '26': 'tre-sp', '27': 'tre-to'
};
const STATE_MILITARY_ALIASES = { '13': 'tjmmg', '21': 'tjmrs', '26': 'tjmsp' };
const SUPERIOR_ALIASES = Object.freeze(['tst', 'tse', 'stj', 'stm']);
const FEDERAL_ALIASES = Object.freeze(['trf1', 'trf2', 'trf3', 'trf4', 'trf5', 'trf6']);
const LABOR_ALIASES = Object.freeze(Array.from({ length: 24 }, (_, idx) => `trt${idx + 1}`));

// Relação completa dos 91 tribunais/aliases da API Pública DataJud (CNJ) + CJF.
export const DATAJUD_TRIBUNAL_ALIASES = Object.freeze([
  ...SUPERIOR_ALIASES,
  ...FEDERAL_ALIASES,
  ...Object.values(STATE_ALIASES),
  ...LABOR_ALIASES,
  ...Object.values(TRE_ALIASES),
  ...Object.values(STATE_MILITARY_ALIASES),
  'cjf'
]);

export const DATAJUD_PUBLIC_ENDPOINTS = Object.freeze(
  Object.fromEntries(DATAJUD_TRIBUNAL_ALIASES.map(alias => [alias, `${API_BASE}/api_publica_${alias}/_search`]))
);

const KNOWN_DATAJUD_ALIAS_SET = new Set(DATAJUD_TRIBUNAL_ALIASES);

/**
 * Normaliza sigla de tribunal, alias ou URL parcial para o alias vivo do DataJud
 * (ex.: "TRE-RS" ou "TRERS" -> "tre-rs"; "tre-dft" -> "tre-df"; "api_publica_tjrs" -> "tjrs").
 */
export function normalizeDatajudAlias(value) {
  let clean = String(value || '').trim().toLowerCase();
  if (!clean) return '';
  clean = clean.replace(/^https?:\/\/[^/]+\//i, '').replace(/\/_search$/i, '').replace(/^api_publica_/i, '').trim();
  if (clean === 'tre-dft' || clean === 'tredft' || clean === 'tredf') return 'tre-df';
  const treNoHyphen = /^tre([a-z]{2})$/.exec(clean);
  if (treNoHyphen) clean = `tre-${treNoHyphen[1]}`;
  return KNOWN_DATAJUD_ALIAS_SET.has(clean) ? clean : '';
}

export async function collectDatajud(portal, config, target, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  const candidates = Array.isArray(options.processNumbers)
    ? options.processNumbers
    : [...(options.seedProcessNumbers || []), ...processNumbersFrom(target)];
  const numbers = [...new Map(candidates.map(formatProcessNumber).filter(Boolean).map(value => [digits(value), value])).values()]
    .slice(0, Math.min(500, Math.max(1, Number(portal.maxProcessesPerRun || 250))));
  let apiKey = normalizeApiKey(options.apiKey || process.env.DATAJUD_API_KEY) || OFFICIAL_DEFAULT_KEY;
  let refreshedKey = false;
  let keyRefreshAttempted = false;
  let keyRefreshFailed = false;
  let found = 0;
  let updated = 0;
  let partial = 0;
  let failed = 0;
  // Motivo da falha, sem PII: separa "sem indice para este tribunal" de "rede/servidor"
  // e de "chave rejeitada". Sem isso o painel so dizia "1 falha" e nao havia como agir.
  const failureReasons = { alias: 0, forbidden: 0, server: 0, network: 0, other: 0 };
  let restricted = 0;

  if (!numbers.length) return { queried: 0, found, updated, partial, failed, failureReasons, restricted, refreshedKey, complete: true };
  if (!apiKey && allowKeyRefresh(portal)) {
    apiKey = await fetchCurrentPublicKey(fetchImpl, portal).catch(() => OFFICIAL_DEFAULT_KEY);
    refreshedKey = true;
  }
  if (!apiKey) apiKey = OFFICIAL_DEFAULT_KEY;

  const processRecordHit = (hits, number, alias) => {
    if (!hits.length) return;
    const record = newestRecord(hits);
    // Guarda de contrato (Res. 331/2020, art. 11; Res. 121/2010): o índice público
    // não devolve processos com nível de sigilo > 0 (verificado: 0 de 14,4M no TJRS).
    // Se algum dia devolver, o registro não entra no acervo, no digest nem na UI.
    if (Number(record?.nivelSigilo ?? 0) > 0) { restricted += 1; return; }
    found += 1;
    if (mergeDatajudRecord(record, number, alias, portal, config, target)) updated += 1;
  };

  const queryWithKeyRefresh = async (requestFn) => {
    let result = await requestFn(apiKey);
    if ((result.status === 401 || result.status === 403) && allowKeyRefresh(portal) && !keyRefreshAttempted) {
      keyRefreshAttempted = true;
      try {
        apiKey = await fetchCurrentPublicKey(fetchImpl, portal);
        refreshedKey = true;
        result = await requestFn(apiKey);
      } catch {
        keyRefreshFailed = true;
        // Mantém o resultado original 401/403 para diagnóstico acionável abaixo sem travar em retries repetidos.
      }
    }
    if (result.status === 401 || result.status === 403) {
      const authError = new Error(buildDatajudAuthErrorMessage(result.status, apiKey === OFFICIAL_DEFAULT_KEY, { refreshFailed: keyRefreshFailed }));
      authError.code = 'DATAJUD_AUTH_REJECTED';
      authError.statusCode = result.status;
      authError.keyRefreshFailed = keyRefreshFailed;
      throw authError;
    }
    if (!result.ok) throw new Error(`DataJud respondeu HTTP ${result.status}${result.esRejected ? ' (es_rejected_execution_exception)' : ''}.`);
    return result;
  };

  const emitProgress = (currentIndex, number) => {
    const bar = renderProgressBar(currentIndex, numbers.length, 20);
    const pct = Math.round((currentIndex / numbers.length) * 100);
    if (typeof options.onProgress === 'function') {
      try { options.onProgress({ current: currentIndex, total: numbers.length, number, percent: pct }); } catch {}
    }
    if (process.stdout?.isTTY) {
      process.stdout.write(`\r  DataJud: ${bar} ${pct}% (${currentIndex}/${numbers.length})   `);
    } else if (currentIndex === 1 || currentIndex % 5 === 0 || currentIndex === numbers.length) {
      console.log(`  DataJud: ${bar} ${pct}% (${currentIndex}/${numbers.length})`);
    }
  };

  let index = 0;
  if (portal.batchByAlias === true && numbers.length > 1) {
    const groups = new Map();
    for (const number of numbers) {
      const alias = aliasForProcess(number);
      if (!alias) {
        index += 1;
        emitProgress(index, number);
        failed += 1;
        failureReasons.alias += 1;
        continue;
      }
      if (!groups.has(alias)) groups.set(alias, []);
      groups.get(alias).push(number);
    }
    const maxBatchSize = Math.min(20, Math.max(2, Number(portal.maxBatchSize || 10)));
    for (const [alias, aliasNumbers] of groups.entries()) {
      for (let start = 0; start < aliasNumbers.length; start += maxBatchSize) {
        const batch = aliasNumbers.slice(start, start + maxBatchSize);
        if (batch.length === 1) {
          const number = batch[0];
          index += 1;
          emitProgress(index, number);
          try {
            const result = await queryWithKeyRefresh(key => queryProcess({ number, alias, apiKey: key, portal, fetchImpl, sleep }));
            const payload = result.payload;
            if (Number(payload?._shards?.failed || 0) > 0) partial += 1;
            const hits = Array.isArray(payload?.hits?.hits) ? payload.hits.hits.map(hit => hit?._source).filter(Boolean) : [];
            processRecordHit(hits, number, alias);
          } catch (error) {
            failed += 1;
            failureReasons[classifyDatajudFailure(error)] += 1;
          }
          if (Number(portal.requestSpacingMs || 150) > 0) await sleep(Number(portal.requestSpacingMs || 150));
          continue;
        }
        try {
          const result = await queryWithKeyRefresh(key => queryProcessBatch({ numbers: batch, alias, apiKey: key, portal, fetchImpl, sleep }));
          const payload = result.payload;
          if (Number(payload?._shards?.failed || 0) > 0) partial += 1;
          const allHits = Array.isArray(payload?.hits?.hits) ? payload.hits.hits.map(hit => hit?._source).filter(Boolean) : [];
          const hitsByDigits = new Map();
          for (const hit of allHits) {
            const key = digits(hit?.numeroProcesso);
            if (!key) continue;
            if (!hitsByDigits.has(key)) hitsByDigits.set(key, []);
            hitsByDigits.get(key).push(hit);
          }
          for (const number of batch) {
            index += 1;
            emitProgress(index, number);
            processRecordHit(hitsByDigits.get(digits(number)) || [], number, alias);
          }
        } catch (error) {
          const reason = classifyDatajudFailure(error);
          for (const number of batch) {
            index += 1;
            emitProgress(index, number);
            failed += 1;
            failureReasons[reason] += 1;
          }
        }
        if (Number(portal.requestSpacingMs || 150) > 0) await sleep(Number(portal.requestSpacingMs || 150));
      }
    }
  } else {
    for (const number of numbers) {
      index += 1;
      emitProgress(index, number);
      const alias = aliasForProcess(number);
      if (!alias) {
        failed += 1;
        failureReasons.alias += 1;
        continue;
      }
      try {
        const result = await queryWithKeyRefresh(key => queryProcess({ number, alias, apiKey: key, portal, fetchImpl, sleep }));
        const payload = result.payload;
        if (Number(payload?._shards?.failed || 0) > 0) partial += 1;
        const hits = Array.isArray(payload?.hits?.hits) ? payload.hits.hits.map(hit => hit?._source).filter(Boolean) : [];
        processRecordHit(hits, number, alias);
      } catch (error) {
        failed += 1;
        failureReasons[classifyDatajudFailure(error)] += 1;
      }
      if (Number(portal.requestSpacingMs || 150) > 0) await sleep(Number(portal.requestSpacingMs || 150));
    }
  }
  if (process.stdout?.isTTY) {
    process.stdout.write(`\r  DataJud: [████████████████████] 100% (${numbers.length}/${numbers.length}) concluído!          \n`);
  }

  const authDiagnostic = failureReasons.forbidden > 0
    ? buildDatajudAuthErrorMessage(401, apiKey === OFFICIAL_DEFAULT_KEY, { refreshFailed: keyRefreshFailed })
    : '';

  return {
    queried: numbers.length,
    found,
    updated,
    partial,
    failed,
    failureReasons,
    restricted,
    refreshedKey,
    ...(keyRefreshFailed ? { keyRefreshFailed: true } : {}),
    ...(authDiagnostic ? { authRejected: true, authDiagnostic } : {}),
    complete: failed === 0 && partial === 0
  };
}

export function buildDatajudAuthErrorMessage(status, usingDefaultKey = false, { refreshFailed = false } = {}) {
  const refreshNote = refreshFailed
    ? ' A atualização automática via wiki CNJ falhou ou expirou.'
    : '';
  return usingDefaultKey
    ? `DataJud rejeitou a chave pública padrão (HTTP ${status}).${refreshNote} Configure DATAJUD_API_KEY com a chave vigente em ${OFFICIAL_KEY_PAGE}.`
    : `DataJud rejeitou a chave pública informada (HTTP ${status}).${refreshNote} Verifique DATAJUD_API_KEY ou obtenha a chave vigente em ${OFFICIAL_KEY_PAGE}.`;
}

// Classifica a falha sem expor payload: apenas a categoria, para o painel explicar
// o "N falha(s)" e permitir a acao certa (chave, rede, ou tribunal sem indice).
export function classifyDatajudFailure(error) {
  const message = String(error?.message || error || '').toLowerCase();
  if (message.includes('rejeitou a chave') || message.includes('401') || message.includes('403')) return 'forbidden';
  if (message.includes('429') || message.includes('es_rejected_execution_exception') || /http 5\d\d/.test(message)) return 'server';
  if (/fetch failed|econn|enotfound|etimedout|timeout|aborted|network|socket/.test(message)) return 'network';
  return 'other';
}

function renderProgressBar(current, total, width = 20) {
  const progress = Math.min(1, Math.max(0, current / (total || 1)));
  const filled = Math.round(width * progress);
  const empty = width - filled;
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}]`;
}

async function executeDatajudSearch({ alias, body, apiKey, portal, fetchImpl, sleep }) {
  const url = `${API_BASE}/api_publica_${alias}/_search`;
  const maxAttempts = Math.min(4, Math.max(1, Number(portal.maxAttempts || 3)));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await fetchWithTimeout(fetchImpl, url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `APIKey ${apiKey}`,
        'User-Agent': 'ATRIUM-Senda/3.6 (+monitoramento-local)'
      },
      body: JSON.stringify(body),
      redirect: 'error'
    }, Number(portal.timeoutMs || 45_000));
    if (response.status === 401 || response.status === 403) return { ok: false, status: response.status };
    const maxResponseBytes = Number(portal.maxResponseBytes || DEFAULT_MAX_HTTP_BODY_BYTES);
    const isBusy = response.status === 429 || response.status >= 500;
    if (!isBusy) {
      return {
        ok: response.ok,
        status: response.status,
        payload: response.ok
          ? await readResponseJsonWithLimit(response, { maxBytes: maxResponseBytes, label: 'resposta do DataJud' })
          : null
      };
    }
    const errText = await readResponseTextWithLimit(response, { maxBytes: Math.min(maxResponseBytes, 256 * 1024), label: 'erro do DataJud' }).catch(() => '');
    const esRejected = /es_rejected_execution_exception/i.test(errText);
    if (attempt === maxAttempts) return { ok: false, status: response.status, esRejected };
    const headerWait = Number(response.headers?.get?.('retry-after') || 0) * 1000;
    const backoff = Math.min(15_000, Math.max(1_000, headerWait || (2_500 * (2 ** (attempt - 1)))));
    await sleep(backoff);
  }
}

async function queryProcess({ number, alias, apiKey, portal, fetchImpl, sleep }) {
  return executeDatajudSearch({
    alias,
    body: { size: 10, query: { match: { numeroProcesso: digits(number) } } },
    apiKey,
    portal,
    fetchImpl,
    sleep
  });
}

async function queryProcessBatch({ numbers, alias, apiKey, portal, fetchImpl, sleep }) {
  return executeDatajudSearch({
    alias,
    body: {
      size: Math.min(200, Math.max(10, numbers.length * 5)),
      query: {
        bool: {
          should: numbers.map(item => ({ match: { numeroProcesso: digits(item) } })),
          minimum_should_match: 1
        }
      }
    },
    apiKey,
    portal,
    fetchImpl,
    sleep
  });
}

function extractPublicKeyFromWikiHtml(html) {
  const plain = String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ');
  const match = plain.match(/Authorization\s*:\s*APIKey\s+([A-Za-z0-9_+\/=.-]{20,500})/i)
    || plain.match(/APIKey\s+([A-Za-z0-9_+\/=.-]{20,500})/i);
  return normalizeApiKey(match?.[1]);
}

async function fetchCurrentPublicKey(fetchImpl, portal) {
  const requested = new URL(portal.keyPageUrl || process.env.DATAJUD_KEY_URL || OFFICIAL_KEY_PAGE);
  if (requested.protocol !== 'https:' || requested.hostname !== 'datajud-wiki.cnj.jus.br') throw new Error('A atualização da chave DataJud aceita somente a página oficial do CNJ.');
  const keyRefreshTimeoutMs = Math.min(10_000, Math.max(1_000, Number(portal.keyRefreshTimeoutMs || 8_000)));
  const response = await fetchWithTimeout(fetchImpl, requested, { headers: { Accept: 'text/html', 'User-Agent': 'ATRIUM-Senda/3.6 (+monitoramento-local)' }, redirect: 'error' }, keyRefreshTimeoutMs);
  if (!response.ok) throw new Error(`A página oficial da chave DataJud respondeu HTTP ${response.status}.`);
  const html = await readResponseTextWithLimit(response, { maxBytes: 2 * 1024 * 1024, label: 'página oficial da chave DataJud' });
  const key = extractPublicKeyFromWikiHtml(html);
  if (!key) throw new Error('A chave pública não foi localizada na página oficial do DataJud.');
  return key;
}

const ownerKey = record => (record?.scope === 'private' ? `private:${String(record.privateOwnerUserId || record.ownerUserId || '').trim()}` : 'office');

/**
 * Cadastros do mesmo número, por acervo: o do escritório e o particular de cada pessoa são registros
 * diferentes (`specs/office-teams-access.md`). Quem ainda não tem escopo gravado recebe, só para esta
 * separação, o que a leitura do estado lhe daria. Sem cadastro, há um grupo vazio para o processo novo.
 */
function registrationsOf(number, target, terms, { withParties = false } = {}) {
  const cnj = digits(number);
  const records = target.processes.filter(item => item && digits(item.number) === cnj);
  const live = records.filter(item => !item.captureSuppressed);
  const known = live.length ? live : records;
  const cited = target.intimations.filter(item => item && digits(item.process) === cnj);
  // Sem parte para comparar, só importam os contatos já ligados a este número.
  const contacts = withParties ? target.contacts : target.contacts.filter(contact => (contact?.relatedProcessNumbers || []).some(value => digits(value) === cnj));
  const termIds = uniqueStrings(cited.flatMap(item => item.monitoredTermIds || []));
  const resolved = applyMonitoringScopes({
    terms,
    intimations: cited,
    processes: known.length ? known : [{ number, source: 'DataJud/CNJ', monitoredTermIds: termIds }],
    contacts
  });
  const groups = new Map();
  resolved.processes.forEach((scoped, index) => {
    const key = ownerKey(scoped);
    if (!groups.has(key)) groups.set(key, { key, scope: scoped.scope, owner: String(scoped.privateOwnerUserId || '').trim(), records: [] });
    if (known[index]) groups.get(key).records.push(known[index]);
  });
  // O particular que passou ao escritório por uma publicação dele não vem antes do cadastro do próprio escritório.
  for (const group of groups.values()) group.records.sort((left, right) => Number(ownerKey(left) !== group.key) - Number(ownerKey(right) !== group.key));
  return {
    // O escritório primeiro: o contato que ele reconhece é o que vale para todos.
    groups: [...groups.values()].sort((left, right) => Number(right.key === 'office') - Number(left.key === 'office')),
    publications: resolved.intimations,
    keyOf: record => ownerKey(applyMonitoringScopes({ terms, intimations: resolved.intimations, processes: [record] }).processes[0]),
    contactOwners: new Map(contacts.map((contact, index) => [contact, ownerKey(resolved.contacts[index])]))
  };
}

function mergeDatajudRecord(record, number, alias, portal, config, target) {
  target.processes = Array.isArray(target.processes) ? target.processes : [];
  target.intimations = Array.isArray(target.intimations) ? target.intimations : [];
  target.tasks = Array.isArray(target.tasks) ? target.tasks : [];
  target.contacts = Array.isArray(target.contacts) ? target.contacts : [];
  const normalizedNumber = formatProcessNumber(record.numeroProcesso || number) || number;
  const terms = uniqueTerms([...(target.terms || []), ...(config.monitoredTerms || []), config.monitoredTerm].filter(Boolean));
  const poles = Array.isArray(record.dadosBasicos?.polo) ? record.dadosBasicos.polo : (Array.isArray(record.polos) ? record.polos : []);
  // Versões anteriores podiam gravar no registro da equipe o cliente particular de alguém: ele sai antes da coleta.
  releaseReservedClients(target, [normalizedNumber]);
  const registrations = registrationsOf(normalizedNumber, target, terms, { withParties: poles.length > 0 });
  // Um por número: a contagem é lida por toda a equipe e não pode dizer que há também um cadastro particular.
  return registrations.groups
    .map(group => mergeIntoRegistration(record, normalizedNumber, group, registrations, { alias, portal, terms, target, poles }))
    .some(Boolean);
}

/** Atualiza os registros de um acervo e cria a tarefa dele, só com os termos, contatos e publicações que ele pode ver. */
function mergeIntoRegistration(record, normalizedNumber, group, registrations, { alias, portal, terms, target, poles }) {
  const reaches = key => key === 'office' || key === group.key;
  const existing = group.records[0];
  const movements = [...(Array.isArray(record.movimentos) ? record.movimentos : [])].sort((a, b) => timestamp(b?.dataHora) - timestamp(a?.dataHora));
  const latest = movements[0] || {};
  const latestAt = toIso(latest.dataHora);
  const previousAt = toIso(group.records.map(item => item.lastMovementAt).sort((a, b) => timestamp(b) - timestamp(a))[0]);
  const flatAssuntos = flattenAssuntos(record.assuntos);
  const subject = uniqueStrings(flatAssuntos.map(item => normalizeText(item?.nome || '')).filter(Boolean)).join(' · ');
  const subjectCodes = uniqueStrings(flatAssuntos
    .map(item => item?.codigo)
    .filter(value => value !== undefined && value !== null && value !== '')
    .map(value => String(value)));
  const court = normalizeText([record.tribunal, record.grau, record.orgaoJulgador?.nome].filter(Boolean).join(' · '));
  const movementText = normalizeText(latest.nome || '');
  const policeReports = normalizeStringList(record.numeroBoletimOcorrencia ?? record.dadosBasicos?.numeroBoletimOcorrencia);
  const policeInquiries = normalizeStringList(record.numeroInqueritoPolicial ?? record.dadosBasicos?.numeroInqueritoPolicial);
  const now = new Date().toISOString();
  // Cada cadastro tem identificador externo próprio: ao gravar, o registro de quem salva que repete o
  // identificador de um registro oculto para ele é descartado.
  const recordId = `${portal.id}:process:${normalizedNumber}${group.key === 'office' ? '' : `:${group.key}`}`;
  const incomingProcess = {
    id: recordId,
    externalId: recordId,
    number: normalizedNumber,
    source: portal.name || 'DataJud/CNJ',
    datajudAlias: `api_publica_${alias}`,
    datajudUpdatedAt: toIso(record.dataHoraUltimaAtualizacao || record['@timestamp']),
    collectedAt: now,
    monitoring: 'active',
    ...(court ? { court } : {}),
    ...(normalizeText(record.grau) ? { judicialDegree: normalizeText(record.grau) } : {}),
    ...(normalizeText(record.classe?.nome) ? { actionType: normalizeText(record.classe.nome) } : {}),
    ...(record.classe?.codigo !== undefined && record.classe?.codigo !== null && record.classe?.codigo !== ''
      ? { classCode: String(record.classe.codigo) }
      : {}),
    ...(subject ? { subject } : {}),
    ...(subjectCodes.length ? { subjectCodes } : {}),
    ...(datajudFiledAt(record.dataAjuizamento) ? { filedAt: datajudFiledAt(record.dataAjuizamento) } : {}),
    ...(processFormat(record.formato) ? { processFormat: processFormat(record.formato) } : {}),
    ...(courtSystem(record.sistema) ? { courtSystem: courtSystem(record.sistema) } : {}),
    ...(record.orgaoJulgador?.codigo !== undefined && record.orgaoJulgador?.codigo !== null
      ? { judicialUnitCode: String(record.orgaoJulgador.codigo) }
      : {}),
    ...(record.orgaoJulgador?.codigoMunicipioIBGE !== undefined && record.orgaoJulgador?.codigoMunicipioIBGE !== null
      ? { municipalityIbgeCode: String(record.orgaoJulgador.codigoMunicipioIBGE) }
      : {}),
    ...(policeReports.length ? { policeReports } : {}),
    ...(policeInquiries.length ? { policeInquiries } : {}),
    ...(movementText && latestAt ? {
      lastMovement: movementText,
      lastMovementAt: latestAt,
      movements: movements.slice(0, 20).map(item => ({
        code: String(item.codigo ?? ''),
        name: normalizeText(item.nome || ''),
        at: toIso(item.dataHora),
        ...(item.orgaoJulgador && (item.orgaoJulgador.codigoOrgao != null || item.orgaoJulgador.nomeOrgao)
          ? {
            organ: {
              ...(item.orgaoJulgador.codigoOrgao != null ? { code: String(item.orgaoJulgador.codigoOrgao) } : {}),
              ...(normalizeText(item.orgaoJulgador.nomeOrgao) ? { name: normalizeText(item.orgaoJulgador.nomeOrgao) } : {})
            }
          }
          : {}),
        ...(Array.isArray(item.complementosTabelados) && item.complementosTabelados.length
          ? {
            complements: item.complementosTabelados.slice(0, 5).map(complement => ({
              code: String(complement?.codigo ?? ''),
              name: normalizeText(complement?.nome || ''),
              value: String(complement?.valor ?? ''),
              ...(normalizeText(complement?.descricao) ? { description: normalizeText(complement.descricao) } : {})
            }))
          }
          : {})
      }))
    } : {})
  };
  const monitoredTerms = terms.filter(term => reaches(ownerKey(term)));
  const termsById = monitoringTermsById(terms);
  const visibleTermIds = ids => ids.filter(id => !termsById.has(String(id)) || reaches(ownerKey(termsById.get(String(id)))));
  const parties = poles.flatMap(polo => {
    const pole = normalizePole(polo.polo || polo.tipoPolo);
    return (Array.isArray(polo.partes) ? polo.partes : []).map(party => {
      const matchedTerms = monitoredTerms.filter(term => partyMatchesTerm(party, term));
      return { party, pole, matchedTerms };
    });
  });
  const representedPoles = [...new Set(parties.filter(item => item.matchedTerms.length).map(item => item.pole).filter(Boolean))];
  const representedPole = representedPoles.length === 1 ? representedPoles[0] : '';
  const relatedTermIds = registrations.publications
    .filter(item => reaches(ownerKey(item)))
    .flatMap(item => item.monitoredTermIds || []);
  const matchedTermIds = parties.flatMap(item => item.matchedTerms.map(termIdentity));
  incomingProcess.monitoredTermIds = uniqueStrings([...group.records.flatMap(item => item.monitoredTermIds || []), ...visibleTermIds(relatedTermIds), ...matchedTermIds]);

  const discoveredContacts = parties.map(({ party, pole, matchedTerms }) => {
    const selfRepresentedProfessional = matchedTerms.some(term => partyIdentityMatchesTerm(party, term));
    const representedByTermIds = representedPole && pole === representedPole ? matchedTerms.map(termIdentity) : [];
    return partyContact(party, {
      alias,
      normalizedNumber,
      now,
      portal,
      contactRole: selfRepresentedProfessional
        ? 'outro'
        : representedPole
          ? (pole === representedPole ? (matchedTerms.length ? 'cliente' : 'outro') : 'adverso')
          : 'outro',
      monitoredTermIds: representedByTermIds.length ? representedByTermIds : incomingProcess.monitoredTermIds,
      relationship: selfRepresentedProfessional
        ? { status: 'requires-human-confirmation', reason: 'monitored-professional-is-party', representedByTermIds }
        : representedByTermIds.length
          ? { status: 'inferred-from-authoritative-source', reason: 'represented-by-monitored-oab', representedByTermIds }
          : null
    });
  }).filter(Boolean);
  const clients = discoveredContacts.filter(contact => contact.contactRole === 'cliente');
  const opponents = discoveredContacts.filter(contact => contact.contactRole === 'adverso');
  const contacts = mergeRegistrationContacts(discoveredContacts, group, registrations, target, reaches);
  const relatedClients = contacts.filter(contact => contact.contactRole === 'cliente'
    && (contact.relatedProcessNumbers || []).some(processNumber => digits(processNumber) === digits(normalizedNumber)));
  const officialClients = clients.length ? clients : relatedClients;
  if (officialClients.length === 1) {
    incomingProcess.client = officialClients[0].name;
    const officialClientIndex = contactMatchIndex(contacts, officialClients[0]);
    const officialClient = officialClientIndex >= 0 ? contacts[officialClientIndex] : null;
    if (officialClient?.id) incomingProcess.contactId = officialClient.id;
  }
  if (opponents.length === 1) {
    incomingProcess.counterpart = opponents[0].name;
    incomingProcess.opposingParty = opponents[0].name;
  }

  const takenIds = new Set(registrations.groups.filter(other => other !== group).flatMap(other => other.records.flatMap(item => [item.id, item.externalId])).filter(Boolean));
  const ownership = group.scope === 'private' ? { scope: 'private', ...(group.owner ? { privateOwnerUserId: group.owner } : {}) } : {};
  const before = JSON.stringify(group.records);
  if (existing) {
    for (const item of group.records) {
      const merged = mergeExternalProcessRecord(item, incomingProcess);
      // Processo cuja origem cita o CNJ segue o dono da publicação: a consulta não pode trocar o cadastro de acervo.
      if (merged.source !== item.source && registrations.keyOf(merged) !== registrations.keyOf(item)) merged.source = item.source;
      if (merged.externalId !== item.externalId && takenIds.has(merged.externalId)) delete merged.externalId;
      Object.assign(item, merged);
    }
  } else target.processes.push(mergeExternalProcessRecord(null, { ...incomingProcess, ...ownership }));
  const processRecord = existing || target.processes.at(-1);

  // Particular sem escopo gravado: os demais já passaram pelo reparo, que mantém o cliente provado do escritório.
  const reservedClients = new Set(registrations.groups
    .filter(other => !reaches(other.key))
    .flatMap(other => other.records.filter(item => ownerKey(item) === 'office').map(item => normalizeIdentity(item.client)))
    .filter(Boolean));
  const isNewMovement = latestAt && (!previousAt || timestamp(latestAt) > timestamp(previousAt));
  const recentEnough = latestAt && Date.now() - timestamp(latestAt) <= Math.max(1, Number(portal.movementLookbackDays || 7)) * 86_400_000;
  if (isNewMovement && recentEnough) {
    // A tarefa do cadastro particular tem identidade própria: não se funde à do escritório nem à de outra pessoa.
    const eventId = `datajud:${digits(normalizedNumber)}:${String(latest.codigo || 'mov')}:${latestAt}${group.key === 'office' ? '' : `:${group.key}`}`;
    const task = {
      id: `task:${eventId}`, externalId: `task:${eventId}`,
      title: 'Revisar nova movimentação no DataJud',
      description: normalizeText([movementText, processRecord.actionType, subject, court].filter(Boolean).join(' · ')),
      status: 'triagem', source: portal.name || 'DataJud/CNJ', client: pointsToReservedContact(target, processRecord) ? '' : processRecord.client || '', process: normalizedNumber,
      deadline: '', priority: 'normal',
      responsible: incomingProcess.monitoredTermIds.length === 1
        ? monitoredTerms.find(term => termIdentity(term) === incomingProcess.monitoredTermIds[0])?.shortName
          || monitoredTerms.find(term => termIdentity(term) === incomingProcess.monitoredTermIds[0])?.name
          || 'Advogado(a)'
        : 'Equipe jurídica',
      monitoredTermIds: incomingProcess.monitoredTermIds,
      ...(group.scope === 'private' ? { ...ownership, ...(processRecord.id ? { processId: processRecord.id } : {}) } : {}),
      createdAt: now
    };
    const taskIndex = target.tasks.findIndex(item => (item.externalId || item.id) === task.externalId);
    if (taskIndex >= 0) {
      const currentTask = target.tasks[taskIndex];
      const mergedTask = { ...currentTask };
      for (const [field, value] of Object.entries(task)) {
        if (meaningful(value) && !meaningful(mergedTask[field])) mergedTask[field] = value;
      }
      // Versões anteriores podiam gravar na tarefa do escritório o cliente do cadastro particular.
      if (mergedTask.client !== task.client && reservedClients.has(normalizeIdentity(mergedTask.client))) mergedTask.client = task.client;
      mergedTask.source = mergeSources(currentTask.source, task.source);
      mergedTask.monitoredTermIds = uniqueStrings([...(currentTask.monitoredTermIds || []), ...task.monitoredTermIds]);
      target.tasks[taskIndex] = mergedTask;
    } else target.tasks.push(task);
  }
  return !existing || before !== JSON.stringify(group.records);
}

/**
 * Junta as partes localizadas aos contatos que este acervo pode ver e devolve esses contatos. O cadastro
 * particular não escreve em contato do escritório, que é lido pela equipe, nem no de outra pessoa.
 */
function mergeRegistrationContacts(discovered, group, registrations, target, reaches) {
  const ownerOf = contact => registrations.contactOwners.get(contact) || 'office';
  if (!discovered.length) return [...registrations.contactOwners.keys()].filter(contact => reaches(ownerOf(contact)));
  const visible = target.contacts.filter(contact => reaches(ownerOf(contact)));
  const outside = target.contacts.filter(contact => !reaches(ownerOf(contact)));
  const taken = new Set(outside.flatMap(contact => [contact.id, contact.externalId]).filter(Boolean).map(String));
  const incoming = discovered.filter(contact => {
    if (taken.has(contact.id) || taken.has(contact.externalId)) return false;
    if (group.key === 'office') return true;
    const index = contactMatchIndex(visible, contact);
    return index < 0 || ownerOf(visible[index]) === group.key;
  }).map(contact => (group.scope === 'private' && group.owner ? { ...contact, scope: 'private', privateOwnerUserId: group.owner } : contact));
  const ownerById = new Map(visible.map(contact => [String(contact.id || ''), ownerOf(contact)]));
  const contacts = mergeExternalContacts(visible, incoming);
  for (const contact of contacts) registrations.contactOwners.set(contact, ownerById.get(String(contact.id || '')) || group.key);
  target.contacts = [...contacts, ...outside];
  return contacts;
}

export function mergeExternalProcesses(left = [], right = []) {
  const result = [];
  const suppressedTail = [];
  const suppressedKeys = new Set();
  const suppressedKeysFor = record => [record?.id, processIdentity(record)]
    .map(value => String(value || '').trim())
    .filter(Boolean);
  for (const record of Array.isArray(left) ? left : []) {
    const existing = safeRecord(record);
    if (existing?.captureSuppressed) {
      const keys = suppressedKeysFor(existing);
      if (keys.length && keys.some(key => suppressedKeys.has(key))) continue;
      for (const key of keys) suppressedKeys.add(key);
      suppressedTail.push(existing);
      continue;
    }
    result.push(existing);
  }
  for (const record of Array.isArray(right) ? right : []) {
    const incoming = safeRecord(record);
    if (incoming?.captureSuppressed) {
      const keys = suppressedKeysFor(incoming);
      if (keys.some(key => suppressedKeys.has(key))) continue;
      for (const key of keys) suppressedKeys.add(key);
      suppressedTail.push(mergeExternalProcessRecord(null, incoming));
      continue;
    }
    const identity = processIdentity(incoming);
    const index = identity ? result.findIndex(item => !item?.captureSuppressed && processIdentity(item) === identity) : -1;
    if (index >= 0) result[index] = mergeExternalProcessRecord(result[index], incoming);
    else result.push(mergeExternalProcessRecord(null, incoming));
  }
  return suppressedTail.length ? [...result, ...suppressedTail] : result;
}

export function mergeExternalProcessRecord(existing, incoming) {
  const current = safeRecord(existing || {});
  const external = safeRecord(incoming || {});
  const merged = { ...current };
  const officialFields = new Set(['court', 'actionType', 'subject', 'datajudAlias', 'collectedAt', 'classCode', 'subjectCodes', 'filedAt', 'processFormat', 'courtSystem', 'municipalityIbgeCode']);
  const currentExternalAt = timestamp(current.datajudUpdatedAt || current.collectedAt);
  const incomingExternalAt = timestamp(external.datajudUpdatedAt || external.collectedAt);
  const currentIsDatajud = /DataJud|CNJ/i.test(String(current.source || '')) || Boolean(current.datajudAlias);
  const currentIsJudicialDiscoveryOnly = /DataJud|DJEN|CNJ/i.test(String(current.source || '')) && !/Cadastro|Manual|Importa/i.test(String(current.source || ''));
  const incomingIsDatajud = /DataJud|CNJ/i.test(String(external.source || '')) || Boolean(external.datajudAlias);

  for (const [field, value] of Object.entries(external)) {
    if (!meaningful(value) || ['lastMovement', 'lastMovementAt', 'movements', 'monitoredTermIds', 'source'].includes(field)) continue;
    if (field === 'id' || field === 'externalId' || field === 'number') {
      if (!meaningful(merged[field])) merged[field] = value;
    } else if (field === 'datajudUpdatedAt') {
      if (!timestamp(merged[field]) || timestamp(value) >= timestamp(merged[field])) merged[field] = value;
    } else if (officialFields.has(field)) {
      if (!meaningful(merged[field]) || (incomingIsDatajud && currentIsJudicialDiscoveryOnly) || (currentIsDatajud && incomingExternalAt && incomingExternalAt >= currentExternalAt)) merged[field] = value;
    } else if (!meaningful(merged[field])) {
      merged[field] = value;
    }
  }

  // Coletor antigo ou runtime legado podia guardar a Distribuição em DD/MM/AAAA; a
  // gravação oficial valida ISO, então converte a data legítima sem mexer em ISO válido.
  if (typeof merged.filedAt === 'string' && merged.filedAt.trim() && !isValidCalendarIsoDate(merged.filedAt)) {
    const filedAtIso = parseStrictDateOnly(merged.filedAt);
    if (filedAtIso) merged.filedAt = filedAtIso;
  }
  const canonicalNumber = formatProcessNumber(external.number || current.number);
  if (canonicalNumber) merged.number = canonicalNumber;
  merged.source = mergeSources(current.source, external.source);
  merged.monitoredTermIds = uniqueStrings([...(current.monitoredTermIds || []), ...(external.monitoredTermIds || [])]);
  const currentMovementAt = timestamp(current.lastMovementAt);
  const incomingMovementAt = timestamp(external.lastMovementAt);
  if (incomingMovementAt && (!currentMovementAt || incomingMovementAt > currentMovementAt || (incomingMovementAt === currentMovementAt && !meaningful(current.lastMovement)))) {
    merged.lastMovementAt = external.lastMovementAt;
    if (meaningful(external.lastMovement)) merged.lastMovement = external.lastMovement;
  }
  if (Array.isArray(current.movements) || Array.isArray(external.movements)) merged.movements = mergeMovements(current.movements, external.movements);
  return merged;
}

export function mergeExternalContacts(left = [], right = []) {
  const result = [];
  const indexById = new Map();
  for (const record of Array.isArray(left) ? left : []) {
    const clean = safeRecord(record);
    const id = normalizeText(clean.id);
    if (id && indexById.has(id)) {
      const targetIndex = indexById.get(id);
      result[targetIndex] = mergeExternalContactRecord(result[targetIndex], clean);
      continue;
    }
    if (id) indexById.set(id, result.length);
    result.push(clean);
  }
  for (const record of Array.isArray(right) ? right : []) {
    const incoming = safeRecord(record);
    const index = contactMatchIndex(result, incoming);
    if (index >= 0) {
      result[index] = mergeExternalContactRecord(result[index], incoming);
      continue;
    }
    // Colapso de duplicados fortes: mesmo documento/externalId/id em 2+ registros
    // fundem o recebido no mais antigo em vez de gerar outro. Sem deleção aqui
    // (o merge opera em arrays destacadas); a limpeza com religação é papel do
    // script de deduplicação.
    const strong = findStrongDuplicateIndexes(result, incoming);
    if (strong.length > 1) {
      const keeperIndex = pickKeeperIndex(result, strong);
      result[keeperIndex] = mergeExternalContactRecord(result[keeperIndex], incoming);
      continue;
    }
    const id = normalizeText(incoming.id);
    if (id) indexById.set(id, result.length);
    result.push(mergeExternalContactRecord(null, incoming));
  }
  return result;
}

export function mergeExternalContactRecord(existing, incoming) {
  const current = safeRecord(existing || {});
  const external = safeRecord(incoming || {});
  const merged = { ...current };
  for (const [field, value] of Object.entries(external)) {
    if (!meaningful(value) || ['source', 'relatedProcessNumbers', 'monitoredTermIds', 'contactRole'].includes(field)) continue;
    if (['datajudAlias', 'collectedAt'].includes(field) || !meaningful(merged[field])) merged[field] = value;
  }
  const currentWasExternal = /DataJud|DJEN/i.test(String(current.source || ''));
  if (!meaningful(current.contactRole) || (currentWasExternal && current.contactRole === 'outro')) {
    merged.contactRole = external.contactRole || current.contactRole || 'outro';
  }
  merged.source = mergeSources(current.source, external.source);
  merged.relatedProcessNumbers = uniqueStrings([...(current.relatedProcessNumbers || []), ...(external.relatedProcessNumbers || [])]);
  merged.monitoredTermIds = uniqueStrings([...(current.monitoredTermIds || []), ...(external.monitoredTermIds || [])]);
  return merged;
}

function partyContact(party, { alias, normalizedNumber, now, portal, contactRole, monitoredTermIds, relationship = null }) {
  const person = party?.pessoa && typeof party.pessoa === 'object' ? party.pessoa : party;
  const name = normalizeText(person?.nome || party?.nome || '');
  if (!name) return null;
  const document = normalizeText(person?.numeroDocumentoPrincipal || party?.numeroDocumentoPrincipal || person?.documento || party?.documento || person?.cpf || person?.cnpj || '');
  const addressData = person?.endereco && typeof person.endereco === 'object' ? person.endereco : {};
  const address = normalizeText(typeof person?.endereco === 'string'
    ? person.endereco
    : [addressData.logradouro, addressData.numero, addressData.complemento].filter(Boolean).join(', '));
  const sourceId = normalizeText(party?.id || person?.id || '');
  const externalId = sourceId
    ? `datajud:party:${sourceId}`
    : document
      ? `datajud:document:${normalizeDocument(document)}`
      : `datajud:${digits(normalizedNumber)}:party:${normalizeIdentity(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
  return {
    id: `contact:${externalId}`,
    externalId,
    name,
    contactRole,
    ...(document ? { document } : {}),
    ...(normalizeText(person?.rg || party?.rg) ? { rg: normalizeText(person?.rg || party?.rg) } : {}),
    ...(normalizeText(person?.celular || party?.celular) ? { mobile: normalizeText(person?.celular || party?.celular) } : {}),
    ...(normalizeText(person?.telefone || party?.telefone) ? { phone: normalizeText(person?.telefone || party?.telefone) } : {}),
    ...(normalizeText(person?.email || party?.email) ? { email: normalizeText(person?.email || party?.email) } : {}),
    ...(normalizeText(person?.cidade || addressData.municipio) ? { city: normalizeText(person?.cidade || addressData.municipio) } : {}),
    ...(normalizeText(person?.uf || person?.estado || addressData.uf) ? { state: normalizeText(person?.uf || person?.estado || addressData.uf) } : {}),
    ...(address ? { address } : {}),
    ...(normalizeText(person?.bairro || addressData.bairro) ? { district: normalizeText(person?.bairro || addressData.bairro) } : {}),
    ...(normalizeText(person?.cep || addressData.cep) ? { zip: normalizeText(person?.cep || addressData.cep) } : {}),
    source: portal.name || 'DataJud/CNJ',
    datajudAlias: `api_publica_${alias}`,
    relatedProcessNumbers: [normalizedNumber],
    monitoredTermIds: uniqueStrings(monitoredTermIds),
    ...(relationship ? { relationshipProvenance: { ...relationship, source: portal.name || 'DataJud/CNJ', collectedAt: now } } : {}),
    registeredAt: todayIsoInSaoPaulo(now),
    collectedAt: now
  };
}

function partyMatchesTerm(party, term) {
  const lawyers = Array.isArray(party?.advogado) ? party.advogado : (Array.isArray(party?.advogados) ? party.advogados : []);
  const termOab = digits(term?.oabNumber || term?.registration || '');
  const termRegistration = String(term?.registration || '');
  const termUf = normalizeText(term?.oabUf || termRegistration.match(/OAB\s*[\/\-]?\s*([A-Z]{2})/i)?.[1] || '').toUpperCase();
  const termName = normalizeIdentity(term?.name);
  return lawyers.some(lawyer => {
    const lawyerRegistration = String(lawyer?.inscricao || lawyer?.numero || lawyer?.oab || '');
    const lawyerOab = digits(lawyerRegistration);
    const lawyerUf = normalizeText(lawyer?.uf || lawyer?.oabUf || lawyerRegistration.match(/OAB\s*[\/\-]?\s*([A-Z]{2})/i)?.[1] || '').toUpperCase();
    const lawyerName = normalizeIdentity(lawyer?.nome);
    const exactName = termName && lawyerName && termName === lawyerName;
    const exactRegistration = termOab && lawyerOab && termOab === lawyerOab && termUf && lawyerUf && termUf === lawyerUf;
    if (termOab && lawyerOab) {
      if (termOab !== lawyerOab) return false;
      if (termUf && lawyerUf) return termUf === lawyerUf;
      return Boolean(exactName);
    }
    return Boolean(exactName);
  });
}

function partyIdentityMatchesTerm(party, term) {
  const person = party?.pessoa && typeof party.pessoa === 'object' ? party.pessoa : party;
  const partyName = normalizeIdentity(person?.nome || party?.nome);
  const termName = normalizeIdentity(term?.name);
  return Boolean(partyName && termName && partyName === termName);
}

function contactEmails(contact) {
  return [contact?.email].map(value => normalizeText(value).toLowerCase()).filter(Boolean);
}

function contactPhones(contact) {
  return [contact?.mobile, contact?.phone].map(value => digits(value)).filter(Boolean);
}

function contactIdentityCompatible(record, incoming, { document, externalId }) {
  const conflictingExternalId = externalId && normalizeText(record.externalId) && normalizeText(record.externalId) !== externalId;
  if (conflictingExternalId) return false;
  const recordDocument = normalizeDocument(record.document);
  if (document && recordDocument && recordDocument !== document) return false;
  const recordEmails = contactEmails(record);
  const incomingEmails = contactEmails(incoming);
  if (recordEmails.length && incomingEmails.length && !recordEmails.some(email => incomingEmails.includes(email))) return false;
  const recordPhones = contactPhones(record);
  const incomingPhones = contactPhones(incoming);
  if (recordPhones.length && incomingPhones.length && !recordPhones.some(phone => incomingPhones.includes(phone))) return false;
  const sharedEmail = recordEmails.some(email => incomingEmails.includes(email));
  const sharedPhone = recordPhones.some(phone => incomingPhones.includes(phone));
  // Nome + documento em um dos lados (sem conflito) é sinal forte; nome isolado
  // sem documento nem contato compartilhado continua sendo sinal fraco.
  const documentIdentity = Boolean(recordDocument || document);
  return sharedEmail || sharedPhone || documentIdentity;
}

function contactMatchIndex(records, incoming) {
  const document = normalizeDocument(incoming.document);
  let strongerIdentityAmbiguous = false;
  if (document) {
    const matches = records.map((record, index) => normalizeDocument(record.document) === document ? index : -1).filter(index => index >= 0);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) strongerIdentityAmbiguous = true;
  }
  const externalId = normalizeText(incoming.externalId);
  if (externalId) {
    const matches = records.map((record, index) => normalizeText(record.externalId) === externalId ? index : -1).filter(index => index >= 0);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return -1;
  }
  const recordId = normalizeText(incoming.id);
  if (recordId) {
    const matches = records.map((record, index) => normalizeText(record.id) === recordId ? index : -1).filter(index => index >= 0);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return -1;
  }
  if (strongerIdentityAmbiguous) return -1;
  // Nome isolado é sinal fraco: homônimos sem documento não se fundem. O nome só
  // desempata quando há contato compartilhado (e-mail ou telefone) sem conflito,
  // para nunca descartar e-mail/telefone divergente do segundo registro.
  const name = normalizeIdentity(incoming.name);
  if (!name) return -1;
  const matches = records.map((record, index) => {
    if (normalizeIdentity(record.name) !== name) return -1;
    return contactIdentityCompatible(record, incoming, { document, externalId }) ? index : -1;
  }).filter(index => index >= 0);
  return matches.length === 1 ? matches[0] : -1;
}

function processIdentity(record) {
  const number = digits(record?.number);
  const privateOwner = String(record?.scope || '').toLowerCase() === 'private'
    ? String(record?.privateOwnerUserId || record?.ownerUserId || '').trim()
    : '';
  if (privateOwner && number) return `private:${privateOwner}:number:${number}`;
  if (number) return `number:${number}`;
  const externalId = normalizeText(record?.externalId || record?.id);
  return externalId ? `external:${externalId}` : '';
}

function mergeMovements(left, right) {
  const combined = [...(Array.isArray(left) ? left : []), ...(Array.isArray(right) ? right : [])];
  const byIdentity = new Map();
  for (const movement of combined) {
    if (!movement || typeof movement !== 'object') continue;
    const key = `${movement.code || ''}:${toIso(movement.at) || movement.at || ''}:${normalizeText(movement.name)}`;
    if (!byIdentity.has(key)) byIdentity.set(key, safeRecord(movement));
  }
  return [...byIdentity.values()].sort((a, b) => timestamp(b.at) - timestamp(a.at)).slice(0, 20);
}

function safeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {};
  return Object.fromEntries(Object.entries(record).filter(([key]) => !['__proto__', 'prototype', 'constructor'].includes(key)));
}

function meaningful(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '' && !/^cliente n[aã]o informado$/i.test(value.trim());
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function uniqueTerms(terms) {
  return [...new Map(terms.map(term => [termIdentity(term), term]).filter(([id]) => id)).values()];
}

function termIdentity(term) {
  if (String(term?.id || '').trim()) return String(term.id).trim();
  const registration = String(term?.registration || '');
  const uf = String(term?.oabUf || registration.match(/OAB\s*[\/\-]?\s*([A-Z]{2})/i)?.[1] || '').toUpperCase();
  const number = digits(term?.oabNumber || registration);
  if (uf && number) return `oab:${uf}:${number}`;
  return normalizeIdentity(term?.name);
}

function normalizePole(value) { return normalizeText(value || '').toUpperCase(); }
function normalizeDocument(value) { return String(value || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase(); }
function normalizeIdentity(value) {
  return normalizeBounded(normalizeText(value), 'NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function uniqueStrings(values) { return [...new Set((Array.isArray(values) ? values : []).map(value => String(value || '').trim()).filter(Boolean))]; }

function processNumbersFrom(target) {
  const values = [];
  for (const record of [...(target.processes || []), ...(target.intimations || []), ...(target.tasks || [])]) {
    const candidates = [record.number, record.process, record.text, record.description].filter(Boolean).join(' ');
    values.push(...(candidates.match(PROCESS_RE) || []));
  }
  return [...new Map(values.map(value => [digits(value), formatProcessNumber(value)])).values()].filter(Boolean);
}

export function aliasForProcess(value) {
  const valueDigits = digits(value);
  if (valueDigits.length !== 20) return '';
  const justice = valueDigits[13];
  const tribunal = valueDigits.slice(14, 16);
  const numericTribunal = Number(tribunal);
  if (justice === '1') return '';
  if (justice === '2') return '';
  if (justice === '3') return tribunal === '00' ? 'stj' : '';
  if (justice === '4') {
    if (tribunal === '90') return 'cjf';
    return numericTribunal >= 1 && numericTribunal <= 6 ? `trf${numericTribunal}` : '';
  }
  if (justice === '5') {
    if (tribunal === '00') return 'tst';
    return numericTribunal >= 1 && numericTribunal <= 24 ? `trt${numericTribunal}` : '';
  }
  if (justice === '6') {
    if (tribunal === '00') return 'tse';
    return TRE_ALIASES[tribunal] || '';
  }
  if (justice === '7') return tribunal === '00' ? 'stm' : '';
  if (justice === '8') return STATE_ALIASES[tribunal] || '';
  if (justice === '9') return STATE_MILITARY_ALIASES[tribunal] || '';
  return '';
}

function flattenAssuntos(raw) {
  if (!Array.isArray(raw)) return raw && typeof raw === 'object' ? [raw] : [];
  const out = [];
  for (const item of raw) {
    if (Array.isArray(item)) out.push(...flattenAssuntos(item));
    else if (item && typeof item === 'object') out.push(item);
  }
  return out;
}

function normalizeStringList(raw) {
  const items = Array.isArray(raw) ? raw : (raw != null ? [raw] : []);
  return uniqueStrings(items.map(value => normalizeText(value)).filter(Boolean));
}

function newestRecord(records) {
  return [...records].sort((a, b) => timestamp(b.dataHoraUltimaAtualizacao || b['@timestamp']) - timestamp(a.dataHoraUltimaAtualizacao || a['@timestamp']))[0];
}

function datajudFiledAt(value) {
  const raw = String(value || '').replace(/\D/g, '');
  if (raw.length < 8) return '';
  const year = raw.slice(0, 4);
  const month = raw.slice(4, 6);
  const day = raw.slice(6, 8);
  if (!isValidCalendarDate(year, month, day)) return '';
  return `${year}-${month}-${day}`;
}

function processFormat(formato) {
  return normalizeText(formato?.nome || '');
}

function courtSystem(sistema) {
  const name = normalizeText(sistema?.nome || '');
  return /^inv[aá]lido$/i.test(name) ? '' : name;
}

function allowKeyRefresh(portal) { return portal.autoRefreshKey !== false && String(process.env.DATAJUD_AUTO_REFRESH_KEY ?? 'true').toLowerCase() !== 'false'; }
function normalizeApiKey(value) { return String(value || '').replace(/^\s*(?:Authorization\s*:\s*)?APIKey\s+/i, '').trim(); }
function digits(value) { return String(value || '').replace(/\D/g, ''); }
function formatProcessNumber(value) { const d = digits(value); return d.length === 20 ? `${d.slice(0, 7)}-${d.slice(7, 9)}.${d.slice(9, 13)}.${d.slice(13, 14)}.${d.slice(14, 16)}.${d.slice(16)}` : ''; }
function normalizeText(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
function mergeSources(left, right) {
  const sources = [left, right].flatMap(value => String(value || '').split(' + ')).map(normalizeText).filter(Boolean);
  const unique = new Map();
  for (const source of sources) {
    const key = source.toLocaleLowerCase('pt-BR');
    if (!unique.has(key)) unique.set(key, source);
  }
  return [...unique.values()].join(' + ');
}
function timestamp(value) { const parsed = Date.parse(String(value || '')); return Number.isFinite(parsed) ? parsed : 0; }
function toIso(value) { const parsed = timestamp(value); return parsed ? new Date(parsed).toISOString() : ''; }

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(60_000, Math.max(1_000, timeoutMs)));
  try { return await fetchImpl(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

export const datajudInternals = {
  aliasForProcess,
  buildDatajudAuthErrorMessage,
  normalizeDatajudAlias,
  flattenAssuntos,
  extractPublicKeyFromWikiHtml,
  formatProcessNumber,
  mergeSources,
  mergeDatajudRecord,
  normalizeApiKey,
  processNumbersFrom,
  classifyDatajudFailure
};
