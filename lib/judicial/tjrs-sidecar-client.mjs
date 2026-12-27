import { readResponseTextWithLimit } from '../core/http-body-limit.mjs';
import { hasOwnRequisition } from '../../js/core/plan-access.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:3100';
const DEFAULT_TIMEOUT_MS = 4_000;
const LIVE_COLLECTION_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 12_000_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);

export class TjrsSidecarError extends Error {
  constructor(message, { code = 'ERROR', statusCode = 502, cause } = {}) {
    super(message, { cause });
    this.name = 'TjrsSidecarError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class TjrsSidecarClient {
  constructor({
    baseUrl = process.env.ATRIUM_TJRS_SIDECAR_URL || DEFAULT_BASE_URL,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('Cliente HTTP do sidecar TJRS indisponível.');
    this.baseUrl = normalizeLoopbackBaseUrl(baseUrl);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = Math.max(250, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 15_000));
  }

  async health() {
    const payload = await this.#get('/health');
    if (payload?.status !== 'ok' || payload?.database !== 'connected') {
      throw new TjrsSidecarError('O coletor TJRS local não está pronto para leitura.', { code: 'STALE', statusCode: 503 });
    }
    return {
      state: 'AVAILABLE',
      collectorVersion: safeText(payload.collectorVersion, 40),
      timestamp: safeIso(payload.timestamp)
    };
  }

  async getProcess(cnj, { accessKey = '' } = {}) {
    const digits = assertTjrsCnj(cnj);
    const payload = await this.#get(`/v1/processes/${digits}`, { notFoundCode: 'NOT_FOUND', accessKey });
    if (!payload?.metadata || normalizeDigits(payload.metadata.cnj) !== digits) {
      throw new TjrsSidecarError('O coletor TJRS devolveu um snapshot incompatível.', { code: 'INVALID_RESPONSE' });
    }
    return normalizeSnapshot(payload, digits);
  }

  async getDiff(cnj, { accessKey = '' } = {}) {
    const digits = assertTjrsCnj(cnj);
    const payload = await this.#get(`/v1/processes/${digits}/diff`, { notFoundCode: 'NOT_FOUND', accessKey });
    if (!payload?.diff || normalizeDigits(payload.cnj || payload.diff.cnj) !== digits) {
      throw new TjrsSidecarError('O coletor TJRS devolveu um diff incompatível.', { code: 'INVALID_RESPONSE' });
    }
    return normalizeDiff(payload.diff, digits);
  }

  async collectProcess(cnj, { accessKey = '', forceLive = true } = {}) {
    const digits = assertTjrsCnj(cnj);
    const key = String(accessKey || '').trim().slice(0, 500);
    const payload = await this.#post('/v1/processes/collect', {
      cnj: digits,
      forceLive: Boolean(forceLive),
      ...(key ? { accessKey: key } : {})
    });
    if (payload?.status !== 'success' || !payload?.data) {
      throw new TjrsSidecarError('O coletor TJRS não confirmou a primeira consulta do processo.', { code: 'INVALID_RESPONSE' });
    }
    return normalizeSnapshot(payload.data, digits);
  }

  async #get(pathname, { notFoundCode = 'UNAVAILABLE', accessKey = '' } = {}) {
    let response;
    const key = String(accessKey || '').trim().slice(0, 500);
    const headers = {
      Accept: 'application/json',
      ...(key ? { 'X-Atrium-Access-Key': key } : {})
    };
    try {
      response = await this.fetchImpl(new URL(pathname, this.baseUrl), {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      throw new TjrsSidecarError('O coletor TJRS local está indisponível.', {
        code: 'UNAVAILABLE',
        statusCode: 503,
        cause: error
      });
    }

    if (response.status === 404) {
      throw new TjrsSidecarError('Ainda não há snapshot local para este processo no coletor TJRS.', {
        code: notFoundCode,
        statusCode: 404
      });
    }
    if (!response.ok) {
      throw new TjrsSidecarError('O coletor TJRS local não conseguiu concluir a leitura.', {
        code: response.status >= 500 ? 'ERROR' : 'INVALID_RESPONSE',
        statusCode: 502
      });
    }
    try {
      const raw = await readResponseTextWithLimit(response, { maxBytes: MAX_RESPONSE_BYTES, label: 'resposta do coletor TJRS' });
      return JSON.parse(raw);
    } catch (error) {
      throw new TjrsSidecarError('O coletor TJRS devolveu uma resposta inválida.', {
        code: 'INVALID_RESPONSE',
        cause: error
      });
    }
  }

  async #post(pathname, body) {
    let response;
    try {
      response = await this.fetchImpl(new URL(pathname, this.baseUrl), {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(LIVE_COLLECTION_TIMEOUT_MS)
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new TjrsSidecarError('A consulta ao TJRS demorou mais de dois minutos e foi interrompida.', { code: 'COLLECTION_TIMEOUT', statusCode: 504, cause: error });
      }
      throw new TjrsSidecarError('O coletor TJRS local está indisponível.', { code: 'UNAVAILABLE', statusCode: 503, cause: error });
    }

    let raw = '';
    try {
      raw = await readResponseTextWithLimit(response, { maxBytes: MAX_RESPONSE_BYTES, label: 'resposta do coletor TJRS' });
    } catch {
      throw new TjrsSidecarError('O coletor TJRS devolveu uma resposta inválida.', { code: 'INVALID_RESPONSE' });
    }
    let payload = {};
    try { payload = raw ? JSON.parse(raw) : {}; }
    catch { throw new TjrsSidecarError('O coletor TJRS devolveu uma resposta inválida.', { code: 'INVALID_RESPONSE' }); }

    if (!response.ok) {
      if (payload?.isHumanActionRequired) {
        throw new TjrsSidecarError('O TJRS solicitou uma confirmação manual no navegador antes de liberar a consulta.', { code: 'HUMAN_ACTION_REQUIRED', statusCode: 409 });
      }
      if (response.status === 404) {
        throw new TjrsSidecarError('O processo não foi localizado no TJRS com os dados informados.', { code: 'PROCESS_NOT_FOUND', statusCode: 404 });
      }
      if ([400, 401, 403, 422].includes(response.status)) {
        throw new TjrsSidecarError('O TJRS não aceitou a chave informada. Confira os caracteres e tente novamente.', { code: 'ACCESS_KEY_REJECTED', statusCode: 422 });
      }
      throw new TjrsSidecarError('O coletor não conseguiu fazer a primeira consulta deste processo no TJRS.', { code: 'COLLECTION_FAILED', statusCode: response.status >= 500 ? 503 : 502 });
    }
    return payload;
  }
}

export function assertTjrsCnj(value) {
  const digits = normalizeDigits(value);
  if (digits.length !== 20 || digits[13] !== '8' || digits.slice(14, 16) !== '21') {
    throw new TjrsSidecarError('Informe um número CNJ válido do TJRS.', { code: 'INVALID_CNJ', statusCode: 400 });
  }
  return digits;
}

export function formatCnj(value) {
  const digits = normalizeDigits(value);
  if (digits.length !== 20) return safeText(value, 80);
  return `${digits.slice(0, 7)}-${digits.slice(7, 9)}.${digits.slice(9, 13)}.${digits[13]}.${digits.slice(14, 16)}.${digits.slice(16)}`;
}

export function reconcileTjrsSnapshot(existingProcess, snapshot, diff = null) {
  if (!existingProcess || typeof existingProcess !== 'object') {
    throw new TypeError('Processo local obrigatório para reconciliação TJRS.');
  }
  const current = structuredClone(existingProcess);
  const normalized = normalizeSnapshot(snapshot, assertTjrsCnj(snapshot?.metadata?.cnj || existingProcess.number));
  const normalizedDiff = diff ? normalizeDiff(diff, normalized.metadata.cnj) : null;
  const metadata = normalized.metadata;
  if (normalized.provenance.sha256Payload && current.tjrsCollector?.payloadHash === normalized.provenance.sha256Payload) {
    return {
      process: current,
      changed: markCaseValue(current, metadata.value),
      summary: {
        parties: normalized.parties.length,
        movements: normalized.movements.length,
        newMovements: normalizedDiff?.newMovements.length || 0,
        changedMovements: normalizedDiff?.changedMovements.length || 0,
        possiblyMissingMovements: normalizedDiff?.possiblyMissingMovements.length || 0
      }
    };
  }

  fillEmpty(current, 'number', metadata.rawCnj || formatCnj(metadata.cnj));
  fillEmpty(current, 'court', metadata.court);
  fillEmpty(current, 'county', metadata.district);
  fillEmpty(current, 'courtUnit', metadata.judicialUnit);
  fillEmpty(current, 'actionType', metadata.processClass);
  fillEmpty(current, 'subject', metadata.subject);
  fillEmpty(current, 'registeredAt', metadata.distributionDate);
  const declaresSecrecy = metadata.isSecret !== null && metadata.isSecret !== undefined;
  const sourceSecrecy = metadata.isSecret === true;
  // A fonte é autoritativa para registros cobertos pelo coletor TJRS (a marcação
  // manual em processo coberto pela fonte é substituída na próxima coleta) — mas
  // só quando o payload DECLARA o campo; ausência de campo não é evidência.
  if (declaresSecrecy && (current.secrecy === undefined || current.secrecy === null || current.tjrsCollector)) {
    current.secrecy = sourceSecrecy;
  }
  // Uma versão anterior gravava zero quando o tribunal não informava o valor: esse zero dá lugar ao valor que chegar depois.
  const noCaseValue = current.economicValue === undefined || current.economicValue === null || current.economicValue === ''
    || (Boolean(current.tjrsCollector) && Number(current.economicValue) === 0);
  if (noCaseValue && metadata.value !== null) current.economicValue = metadata.value;
  markCaseValue(current, metadata.value);

  current.judicialParties = normalized.parties;
  current.movements = mergeMovements(current.movements, normalized.movements, normalizedDiff);
  const latest = current.movements
    .filter(item => item?.description || item?.text || item?.name)
    .slice()
    .sort((a, b) => String(b.date || b.occurredAt || b.at || '').localeCompare(String(a.date || a.occurredAt || a.at || '')))[0];
  if (latest) {
    current.lastMovement = latest.description || latest.text || latest.name;
    current.lastMovementAt = latest.date || latest.occurredAt || latest.at || current.lastMovementAt;
  }

  current.tjrsCollector = {
    status: 'AVAILABLE',
    cnj: metadata.cnj,
    system: metadata.system,
    classCode: metadata.classCode,
    subjectCode: metadata.subjectCode,
    districtCode: metadata.districtCode,
    syncedAt: normalized.provenance.queryTimestamp,
    source: normalized.provenance.source,
    queryKind: normalized.provenance.queryKind,
    collectorVersion: normalized.provenance.collectorVersion,
    payloadHash: normalized.provenance.sha256Payload,
    snapshotsCount: normalized.snapshotsCount,
    diff: normalizedDiff ? {
      previousSnapshotTimestamp: normalizedDiff.previousSnapshotTimestamp,
      currentSnapshotTimestamp: normalizedDiff.currentSnapshotTimestamp,
      hasChanges: normalizedDiff.hasChanges,
      newMovements: normalizedDiff.newMovements.length,
      changedMovements: normalizedDiff.changedMovements.length,
      possiblyMissingMovements: normalizedDiff.possiblyMissingMovements.length
    } : null
  };

  const changed = stableJson(current) !== stableJson(existingProcess);
  return {
    process: current,
    changed,
    summary: {
      parties: normalized.parties.length,
      movements: normalized.movements.length,
      newMovements: normalizedDiff?.newMovements.length || 0,
      changedMovements: normalizedDiff?.changedMovements.length || 0,
      possiblyMissingMovements: normalizedDiff?.possiblyMissingMovements.length || 0
    }
  };
}

export function normalizeLoopbackBaseUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || DEFAULT_BASE_URL));
  } catch {
    throw new TypeError('Endereço do sidecar TJRS inválido.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username || parsed.password) {
    throw new TypeError('O sidecar TJRS deve usar exclusivamente uma interface de loopback local.');
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') + '/';
  parsed.search = '';
  parsed.hash = '';
  return parsed;
}

function normalizeSnapshot(payload, expectedCnj) {
  const metadata = payload?.metadata || {};
  const cnj = assertTjrsCnj(metadata.cnj || expectedCnj);
  if (cnj !== expectedCnj) throw new TjrsSidecarError('O snapshot TJRS pertence a outro processo.', { code: 'INVALID_RESPONSE' });
  const parties = Array.isArray(payload.parties) ? payload.parties.slice(0, 500).map(normalizeParty).filter(Boolean) : [];
  const movements = Array.isArray(payload.movements) ? payload.movements.slice(0, 10_000).map(normalizeMovement).filter(Boolean) : [];
  const provenance = payload?.provenance || {};
  return {
    metadata: {
      cnj,
      rawCnj: formatCnj(metadata.rawCnj || cnj),
      court: safeText(metadata.court, 120),
      district: safeText(metadata.district, 200),
      districtCode: finiteNumber(metadata.districtCode),
      judicialUnit: safeText(metadata.judicialUnit, 300),
      system: safeText(metadata.system, 80),
      processClass: safeText(metadata.processClass, 300),
      classCode: finiteNumber(metadata.classCode),
      subject: safeText(metadata.subject, 500),
      subjectCode: finiteNumber(metadata.subjectCode),
      distributionDate: safeIso(metadata.distributionDate),
      isSecret: (metadata.isSecret !== undefined && metadata.isSecret !== null && String(metadata.isSecret).trim() !== '')
        ? toBooleanFlag(metadata.isSecret)
        : null,
      value: finiteNumber(metadata.value)
    },
    parties,
    movements,
    provenance: {
      source: provenance.source === 'TJRS_PUBLIC' ? 'TJRS_PUBLIC' : 'TJRS_PUBLIC',
      queryTimestamp: safeIso(provenance.queryTimestamp),
      collectorVersion: safeText(provenance.collectorVersion, 40),
      queryKind: ['PROCESS_CNJ', 'OAB_SEARCH', 'DAILY_MONITOR'].includes(provenance.queryKind) ? provenance.queryKind : 'PROCESS_CNJ',
      sha256Payload: /^[a-f\d]{64}$/i.test(String(provenance.sha256Payload || '')) ? String(provenance.sha256Payload).toLowerCase() : ''
    },
    snapshotsCount: Math.max(0, Math.trunc(Number(payload.snapshotsCount) || 0))
  };
}

function normalizeParty(value) {
  const name = safeText(value?.name, 300);
  const role = safeText(value?.role, 100);
  if (!name || !role) return null;
  return {
    name,
    role,
    documentType: safeText(value?.documentType, 20),
    documentRedacted: safeText(value?.documentRedacted, 80),
    lawyers: (Array.isArray(value?.lawyers) ? value.lawyers : []).slice(0, 100).map(item => ({
      name: safeText(item?.name, 300),
      oabNumber: safeText(item?.oabNumber, 40),
      oabUf: safeText(item?.oabUf, 2).toUpperCase()
    })).filter(item => item.name)
  };
}

function normalizeMovement(value) {
  const description = safeText(value?.description, 4_000);
  const date = safeIso(value?.date);
  if (!description || !date) return null;
  return {
    eventNumber: finiteNumber(value?.eventNumber),
    sequenceNumber: finiteNumber(value?.sequenceNumber),
    date,
    description,
    cnjCode: finiteNumber(value?.cnjCode),
    documentReferences: (Array.isArray(value?.documentReferences) ? value.documentReferences : []).slice(0, 100).map(item => ({
      id: safeText(item?.id, 200),
      name: safeText(item?.name, 300)
    })).filter(item => item.id || item.name),
    fingerprint: /^[a-f\d]{64}$/i.test(String(value?.fingerprint || '')) ? String(value.fingerprint).toLowerCase() : '',
    source: 'TJRS_PUBLIC'
  };
}

function normalizeDiff(value, expectedCnj) {
  const cnj = assertTjrsCnj(value?.cnj || expectedCnj);
  if (cnj !== expectedCnj) throw new TjrsSidecarError('O diff TJRS pertence a outro processo.', { code: 'INVALID_RESPONSE' });
  return {
    cnj,
    previousSnapshotTimestamp: safeIso(value?.previousSnapshotTimestamp),
    currentSnapshotTimestamp: safeIso(value?.currentSnapshotTimestamp),
    hasChanges: Boolean(value?.hasChanges),
    newMovements: Array.isArray(value?.newMovements) ? value.newMovements.slice(0, 10_000).map(normalizeMovement).filter(Boolean) : [],
    unchangedMovements: Array.isArray(value?.unchangedMovements) ? value.unchangedMovements.slice(0, 10_000).map(normalizeMovement).filter(Boolean) : [],
    changedMovements: Array.isArray(value?.changedMovements) ? value.changedMovements.slice(0, 10_000).map(item => ({
      previous: normalizeMovement(item?.previous),
      current: normalizeMovement(item?.current)
    })).filter(item => item.previous && item.current) : [],
    possiblyMissingMovements: Array.isArray(value?.possiblyMissingMovements) ? value.possiblyMissingMovements.slice(0, 10_000).map(normalizeMovement).filter(Boolean) : []
  };
}

/** Data e texto inteiro: o que dois andamentos sem número têm de ter em comum para serem o mesmo. */
const movementContent = value => `${safeIso(value?.date || value?.occurredAt || value?.at)}|${safeText(value?.description || value?.text || value?.name, 4_000)}`;
/** Uma versão anterior gravava zero no andamento que chegava sem número ou sem sequência. */
const declared = number => (Number.isFinite(number) && number !== 0 ? number : null);
const isNumbered = movement => declared(movement?.eventNumber) !== null;
const documentsOf = movement => (Array.isArray(movement?.documentReferences) ? movement.documentReferences : [])
  .map(item => safeText(item?.id, 200) || safeText(item?.name, 300)).filter(Boolean).sort();
/** Identidade dentro de uma mesma consulta: andamentos iguais com sequência, documentos ou impressão digital diferentes são outros. */
const movementIdentity = value => (isNumbered(value) ? `tjrs:${value.eventNumber}`
  : JSON.stringify([movementContent(value), safeText(value?.fingerprint, 80), declared(value?.sequenceNumber), documentsOf(value)]));

const LIKENESS = Object.freeze({ sharedDocument: 8, fingerprint: 4, documents: 2, sequence: 1 });
const HIGHEST_LIKENESS = Object.values(LIKENESS).reduce((sum, weight) => sum + weight, 0);
const traitsOf = movement => {
  const documents = documentsOf(movement);
  return { movement, documents, sameDocuments: JSON.stringify(documents), fingerprint: movement?.fingerprint || '', sequence: declared(movement?.sequenceNumber) };
};

/**
 * Quanto dois andamentos de mesmo conteúdo se parecem, ou -1 quando os documentos não têm nada em comum: aí são dois. Ter
 * os mesmos documentos, ou nenhum dos dois ter, vale mais do que a sequência, que pode ser só a posição na lista.
 */
function movementLikeness(left, right) {
  const shared = left.documents.length > 0 && right.documents.length > 0 && left.documents.some(item => right.documents.includes(item));
  if (left.documents.length && right.documents.length && !shared) return -1;
  return (shared ? LIKENESS.sharedDocument : 0)
    + (left.fingerprint && left.fingerprint === right.fingerprint ? LIKENESS.fingerprint : 0)
    + (left.sameDocuments === right.sameDocuments ? LIKENESS.documents : 0)
    + (left.sequence !== null && left.sequence === right.sequence ? LIKENESS.sequence : 0);
}

/**
 * Pares entre o que chegou e o já gravado com o mesmo conteúdo, um para um. Primeiro os de identidade igual: repetir uma
 * consulta, inteira ou em parte, não muda o que está gravado. Depois os mais parecidos: entre duas consultas, a sequência
 * pode ser só a posição na lista e mudar, e os documentos podem chegar depois. Por isso, elas escolhem o par, mas não o
 * impedem.
 */
function pairMovements(received, stored) {
  const pairs = new Map();
  const available = new Set(stored);
  const byIdentity = Map.groupBy(stored, movementIdentity);
  for (const item of received) {
    const same = byIdentity.get(movementIdentity(item))?.shift();
    if (!same) continue;
    pairs.set(item, same);
    available.delete(same);
  }
  const byContent = Map.groupBy(available, movementContent);
  const waiting = Map.groupBy(received.filter(item => !pairs.has(item)), movementContent);
  for (const [content, items] of waiting) {
    const open = (byContent.get(content) || []).map(traitsOf);
    if (!open.length) continue;
    // `limit` é o melhor que ainda resta para cada um: como os gravados só saem da lista, ele nunca sobe, e poupa comparações.
    let candidates = items.map(item => ({ ...traitsOf(item), limit: HIGHEST_LIKENESS }));
    for (let minimum = HIGHEST_LIKENESS; minimum >= 0 && open.length; minimum -= 1) {
      for (const candidate of candidates) {
        if (candidate.limit < minimum) continue;
        let best = -1;
        candidate.limit = -1;
        for (let index = 0; index < open.length; index += 1) {
          const likeness = movementLikeness(candidate, open[index]);
          if (likeness > candidate.limit) [best, candidate.limit] = [index, likeness];
        }
        if (candidate.limit < minimum) continue;
        pairs.set(candidate.movement, open.splice(best, 1)[0].movement);
        candidate.paired = true;
        candidate.limit = -1;
      }
      candidates = candidates.filter(candidate => !candidate.paired);
    }
  }
  return pairs;
}

function mergeMovements(existing, received, diff) {
  const incoming = [];
  const identities = new Set();
  for (const item of received) {
    const identity = movementIdentity(item);
    if (!identities.has(identity)) incoming.push(item);
    identities.add(identity);
  }
  const stored = Array.isArray(existing) ? existing : [];
  const fromCourt = stored.filter(item => item?.source === 'TJRS_PUBLIC');
  const incomingEvents = new Set(incoming.filter(isNumbered).map(item => item.eventNumber));
  const storedEvents = new Set(fromCourt.filter(isNumbered).map(item => item.eventNumber));
  const missingEvents = new Set((diff?.possiblyMissingMovements || []).filter(isNumbered).map(item => item.eventNumber));
  // Com número, o par é o número. Quem nunca teve, perdeu ou só agora recebeu o número é reconhecido pelo conteúdo.
  const replaced = new Set(fromCourt.filter(item => isNumbered(item) && incomingEvents.has(item.eventNumber)));
  const unnumbered = fromCourt.filter(item => !isNumbered(item));
  const withoutNumber = incoming.filter(item => !isNumbered(item));
  const samePairs = pairMovements(withoutNumber, unnumbered);
  const recognized = new Set(samePairs.values());
  const newlyNumbered = pairMovements(incoming.filter(item => isNumbered(item) && !storedEvents.has(item.eventNumber)), unnumbered.filter(item => !recognized.has(item)));
  const lostNumber = pairMovements(withoutNumber.filter(item => !samePairs.has(item)), fromCourt.filter(item => isNumbered(item) && !replaced.has(item)));
  for (const item of [...recognized, ...newlyNumbered.values()]) replaced.add(item);
  // O que veio de outra fonte não é tocado, e o tribunal não o repete.
  const others = new Set(stored.filter(item => item?.source !== 'TJRS_PUBLIC').map(plainMovementKey));
  const kept = stored.filter(item => !replaced.has(item))
    .map(item => (item?.source === 'TJRS_PUBLIC' && missingEvents.has(item.eventNumber) ? { ...structuredClone(item), possiblyMissing: true } : structuredClone(item)));
  // E o que chegou sem número não repete o que já estava gravado com ele.
  const added = incoming.filter(item => !lostNumber.has(item) && (isNumbered(item) || !others.has(plainMovementKey(item))));
  const seen = new Set();
  return [...kept, ...added.map(item => ({ ...item, possiblyMissing: false }))].filter(item => {
    const key = item?.source === 'TJRS_PUBLIC' ? movementIdentity(item) : plainMovementKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Chave de andamento de qualquer fonte, com o texto inteiro. */
function plainMovementKey(value) {
  return `${safeText(value?.fingerprint, 80)}|${safeText(value?.date || value?.occurredAt || value?.at, 80)}|${safeText(value?.description || value?.text || value?.name, 4_000)}`;
}

/**
 * O valor que coincide com o do tribunal é o da causa, e não o de uma requisição (`hasRequisition`). Em requisição cadastrada
 * só com o tipo, também é o da causa quando o tribunal informa outro: o valor dela sempre teve campo próprio, e nenhuma versão
 * o gravou em `economicValue`. Devolve se marcou agora.
 */
function markCaseValue(process, caseValue) {
  const stored = String(process.economicValue ?? '').trim();
  if (process.economicValueIsCaseValue === true || !stored || caseValue === null) return false;
  const typeOnly = hasOwnRequisition(process) && !hasOwnRequisition({ ...process, requisitionType: '' });
  if (Number(stored) !== caseValue && !(typeOnly && caseValue > 0)) return false;
  process.economicValueIsCaseValue = true;
  return true;
}

function fillEmpty(target, key, value) {
  if ((target[key] === undefined || target[key] === null || String(target[key]).trim() === '') && value !== undefined && value !== null && String(value).trim() !== '') {
    target[key] = value;
  }
}

function normalizeDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function safeText(value, maxLength = 500) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/**
 * Converte o sinal de sigilo do coletor em booleano estrito: a string "false"
 * (ou "0"/"N"/"não") não pode virar verdadeiro por coerção de tipo.
 */
function toBooleanFlag(value) {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') return /^(?:true|1|s|sim|yes)$/i.test(value.trim());
  return false;
}

function safeIso(value) {
  const raw = safeText(value, 80);
  if (!raw) return '';
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : '';
}

/** Número declarado pela fonte, ou `null`: ausente, vazio e nulo não são zero. */
function finiteNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function stableJson(value) {
  return JSON.stringify(value);
}
