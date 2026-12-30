import { randomUUID } from 'node:crypto';
import { assertCnj, formatCnj, resolveCourtFromCnj } from './contracts.mjs';
import { computeSha256 } from './fingerprint.mjs';
import { redactEprocSecrets } from '../eproc/key-redaction.mjs';
import { filterPrivateScopeState, isSuppressedRecord } from '../../office/access-control.mjs';
import { ownerMatchesUser, privateOwnerForRecord } from '../../office/monitoring-scope.mjs';

const prefix = '/api/integrations/';
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const RESTRICTED_EXTERNAL_ROLES = new Set(['intern', 'estagiario', 'secretary', 'secretaria', 'finance', 'financeiro']);
const EXTERNAL_LOOKUP_PERMISSIONS = ['office.manage', 'processes.create', 'processes.update', 'integrations.manage'];
function isAuthorizedExternalLookupFallback(session) {
  const role = String(session?.role || '').toLowerCase();
  if (role === 'admin' || role === 'master_admin') return true;
  const officeRoleId = String(session?.officeRoleId || '').toLowerCase();
  if (RESTRICTED_EXTERNAL_ROLES.has(role) || RESTRICTED_EXTERNAL_ROLES.has(officeRoleId)) return false;
  if (Array.isArray(session?.permissions)) {
    return session.permissions.some(perm => EXTERNAL_LOOKUP_PERMISSIONS.includes(String(perm || '').trim()));
  }
  return true;
}
const movementDateValue = movement => String(movement?.occurredAt || movement?.date || movement?.at || '').trim();
const movementTimestamp = movement => {
  const raw = movementDateValue(movement);
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};
const normalizeMovementDateKey = raw => {
  const str = String(raw || '').trim();
  if (!str) return '';
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : str;
};
const compareMovementsDesc = (a, b) => {
  const diff = movementTimestamp(b) - movementTimestamp(a);
  if (Number.isFinite(diff) && diff !== 0) return diff;
  return movementDateValue(b).localeCompare(movementDateValue(a));
};
const canonicalHash = canonical => computeSha256({
  metadata: canonical.metadata, parties: canonical.parties, movements: canonical.movements,
  documents: canonical.documents || [], publications: canonical.publications || []
});

export function createOmniHttpHandler({ hub: fixedHub, storage: fixedStorage, resolveServices, assertAuthenticated, assertAdmin = null, canManageWatchlist = null, canUseExternalLookup = null, readJson, readStateEnvelope, saveState, json, requireAccessKey = null, credentialManager = null, canAccessProcess = null, disabledCourts = [] } = {}) {
  const disabled = new Set((Array.isArray(disabledCourts) ? disabledCourts : []).map(court => String(court).toUpperCase()));
  if ((!fixedHub && typeof resolveServices !== 'function') || !assertAuthenticated || !readJson || !json) throw new TypeError('Dependências Omni obrigatórias.');
  const allowedExternalLookup = session => {
    if (typeof canUseExternalLookup === 'function') return Boolean(canUseExternalLookup(session));
    if (typeof canManageWatchlist === 'function') return Boolean(canManageWatchlist(session));
    return isAuthorizedExternalLookupFallback(session);
  };
  const processAccessible = (session, state, proc) => {
    if (!proc || typeof proc !== 'object') return false;
    if (isSuppressedRecord(proc)) return false;
    const owner = privateOwnerForRecord(proc);
    if (owner && !ownerMatchesUser(owner, session)) return false;
    if (typeof canAccessProcess === 'function') return canAccessProcess(session, state, proc);
    const visible = filterPrivateScopeState({ ...state, processes: [proc] }, session);
    return Array.isArray(visible?.processes) && visible.processes.some(item => String(item?.id || '') === String(proc.id || ''));
  };
  return async function handleOmniRequest(req, res, url) {
    const legacy = url.pathname.startsWith(prefix + 'tjrs-sidecar/');
    const omni = url.pathname.startsWith(prefix + 'omni/');
    if (!legacy && !omni) return false;
    // Authentication establishes the server-owned workspace context before a
    // workspace-specific cache or provider is selected.
    assertAuthenticated(req);
    const services = typeof resolveServices === 'function' ? await resolveServices() : { hub: fixedHub, storage: fixedStorage };
    const { hub, storage } = services;
    const route = url.pathname.slice((prefix + (legacy ? 'tjrs-sidecar/' : 'omni/')).length);
    if (req.method === 'GET' && route === 'status') {
      assertAuthenticated(req);
      const health = await hub.health();
      json(res, 200, { ok: true, readOnly: true, state: 'AVAILABLE', engine: 'internal',
        collectorVersion: '2.1', health, providers: health.providers, timestamp: health.timestamp });
      return true;
    }
    if (req.method === 'POST' && ['processes/preview', 'processes/sync'].includes(route)) {
      const sync = route === 'processes/sync';
      // A prévia também grava a chave de acesso do processo no cofre: toda mutação
      // autenticada exige CSRF (AGENTS §32), não só a importação.
      const actor = assertAuthenticated(req, true);
      if (!sync && !allowedExternalLookup(actor)) {
        throw fail('Acesso restrito a perfis autorizados do escritório.', 403);
      }
      const body = await readJson(req, sync ? 50_000 : 10_000);
      const cnj = assertCnj(body.processNumber);
      const resolvedCourt = resolveCourtFromCnj(cnj);
      if (legacy && resolvedCourt !== 'TJRS') throw fail('Informe um CNJ do TJRS.', 400);
      // Tribunal desativado no produto (a consulta ao TJRS por chave, desde 22/11/2026).
      if (disabled.has(String(resolvedCourt || '').toUpperCase())) {
        json(res, 410, {
          ok: false,
          readOnly: true,
          state: 'TJRS_KEY_CONSULTATION_DISABLED',
          message: 'A consulta ao TJRS por chave foi desativada. Os processos do TJRS são atualizados pelo eproc com o Certificado A1.'
        });
        return true;
      }
      if (body.court && String(body.court).toUpperCase() !== resolvedCourt) throw fail('Tribunal divergente do CNJ.', 400);
      // O sidecar físico é compartilhado e indexado por CNJ; workspace não-default
      // só acessa esse snapshot com a chave de acesso do processo.
      const suppliedAccessKey = safeAccessKey(body.accessKey || body.chaveAcesso);
      let accessKey = suppliedAccessKey;
      if (!accessKey && typeof requireAccessKey === 'function' && requireAccessKey()) {
        const stored = credentialManager?.getProcessAccessKey
          ? await credentialManager.getProcessAccessKey(cnj, sessionIdentity(actor)).catch(() => '')
          : '';
        accessKey = safeAccessKey(stored);
      }
      if (!accessKey && typeof requireAccessKey === 'function' && requireAccessKey()) {
        throw fail('A consulta de snapshot compartilhado exige a chave de acesso deste processo para o seu escritório.', 403);
      }
      let envelope, existing, index;
      if (sync) {
        if (!body.processId) throw fail('Processo local não informado.', 400);
        envelope = await readStateEnvelope();
        if (!body.revision || !envelope?.state || body.revision !== envelope.revision) {
          throw fail('Os dados foram atualizados. Recarregue antes de importar.', 409);
        }
        index = (envelope.state.processes || []).findIndex(p => String(p?.id) === String(body.processId));
        if (index < 0) throw fail('Processo não encontrado no acervo local.', 404);
        existing = envelope.state.processes[index];
        if (!processAccessible(actor, envelope.state, existing)) {
          throw fail('Processo não encontrado no acervo acessível ao seu perfil.', 404);
        }
        if (assertCnj(existing.number) !== cnj) throw fail('O CNJ informado diverge do processo local.', 409);
      }
      try {
        // The cache must not mutate before the canonical Store accepts the import.
        const result = await hub.syncProcess(cnj, { explicitCourt: resolvedCourt, persist: false, accessKey });
        if (suppliedAccessKey && credentialManager?.saveProcessAccessKey) {
          await credentialManager.saveProcessAccessKey(cnj, { accessKey: suppliedAccessKey, userId: sessionIdentity(actor) }).catch(() => {});
        }
        const c = result.canonical;
        const hash = canonicalHash(c);
        if (assertCnj(c.cnj) !== cnj) throw fail('O provedor retornou outro processo.', 409);
        const movements = Array.isArray(c.movements) ? c.movements : [];
        const parties = Array.isArray(c.parties) ? c.parties : [];
        const latest = movements.slice().sort(compareMovementsDesc)[0];
        const draft = {
          number: formatCnj(cnj), client: '', court: c.metadata.court || resolvedCourt,
          county: c.metadata.district || '', courtUnit: c.metadata.judicialUnit || '',
          actionType: c.metadata.processClass || '', subject: c.metadata.subject || '',
          lastMovement: latest?.description || '', lastMovementAt: movementDateValue(latest),
          judicialParties: parties, judicialMovements: movements, source: result.source
        };
        const summary = { movementsCount: movements.length, partiesCount: parties.length,
          movements: movements.length, parties: parties.length,
          newMovements: result.diff.newMovements.length, changedMovements: result.diff.changedMovements.length };
        if (!sync) {
          json(res, 200, { ok: true, readOnly: true, state: 'AVAILABLE', draft, summary,
            message: 'Consulta concluída. Revise os dados antes de cadastrar; nenhum dado foi salvo.' });
          return true;
        }
        if (existing.judicialSnapshot?.payloadHash === hash) {
          json(res, 200, { ok: true, readOnly: true, state: 'AVAILABLE', idempotent: true,
            process: redactEprocSecrets(existing), revision: envelope.revision, summary, message: 'O processo já está atualizado.' });
          return true;
        }
        const updated = { ...existing };
        for (const key of ['court','county','courtUnit','actionType','subject']) {
          if (!updated[key]) updated[key] = draft[key];
        }
        // Sigilo: mais restritivo vence — nunca rebaixar segredo já marcado.
        if (c.metadata?.isSecret === true) {
          updated.secrecy = true;
        }
        const allMovements = new Map();
        for (const movement of [...(existing.movements || []), ...movements]) {
          if (!movement) continue;
          const dateKey = normalizeMovementDateKey(movementDateValue(movement));
          const description = String(movement.description || movement.text || '').replace(/\s+/g, ' ').trim();
          const key = computeSha256({ date: dateKey, description });
          allMovements.set(key, movement);
        }
        updated.movements = [...allMovements.values()];
        updated.judicialParties = parties;
        // Never infer or replace client/contactId from the party list.
        const last = updated.movements.slice().sort(compareMovementsDesc)[0];
        if (last?.description) { updated.lastMovement = last.description; updated.lastMovementAt = movementDateValue(last); }
        updated.judicialSnapshot = { ...c, payloadHash: hash, source: result.source,
          court: c.metadata.court, syncedAt: new Date().toISOString(), movementsCount: movements.length, diff: result.diff };
        const nextState = structuredClone(envelope.state);
        nextState.processes[index] = updated;
        nextState.audit = [{ id: 'audit-omni-' + randomUUID(), at: new Date().toISOString(),
          action: 'Snapshot judicial importado', detail: 'Consulta supervisionada, sem ato processual.',
          actor: String(actor?.displayName || actor?.username || 'Usuário autenticado') },
          ...(Array.isArray(nextState.audit) ? nextState.audit : [])].slice(0,1000);
        const saved = await saveState(nextState, envelope.revision);
        let cacheWarning = false;
        if (storage) {
          try { storage.saveObservation(c, result.diff, storage.getLatestSnapshot(cnj)?.id); }
          catch { cacheWarning = true; }
        }
        json(res, 200, { ok: true, readOnly: true, state: 'AVAILABLE', idempotent: false,
          process: redactEprocSecrets(updated), revision: saved.revision, summary, cacheWarning,
          message: cacheWarning ? 'Processo salvo; cache do coletor indisponível.' : 'Dados judiciais incorporados ao processo.' });
      } catch (error) {
        const challengeStatus = error.challengeStatus === 'HUMAN_ACTION_REQUIRED'
          ? 'HUMAN_ACTION_REQUIRED'
          : (error.challengeStatus === 'GEO_BLOCKED' || error.geoBlocked === true)
            ? 'GEO_BLOCKED'
            : 'NONE';
        const state = challengeStatus === 'HUMAN_ACTION_REQUIRED'
          ? 'HUMAN_ACTION_REQUIRED'
          : challengeStatus === 'GEO_BLOCKED'
            ? 'GEO_BLOCKED'
            : 'UNAVAILABLE';
        const message = challengeStatus === 'HUMAN_ACTION_REQUIRED'
          ? 'O tribunal exige ação humana. A consulta foi interrompida.'
          : challengeStatus === 'GEO_BLOCKED'
            ? 'A consulta foi bloqueada por restrição geográfica (GeoIP) na fonte oficial.'
            : error.statusCode === 409
              ? error.message
              : 'Consulta indisponível. Nenhuma alteração foi confirmada nesta operação.';
        json(res, error.statusCode || 502, {
          ok: false,
          readOnly: true,
          state,
          challengeStatus,
          ...(challengeStatus === 'GEO_BLOCKED' ? { geoBlocked: true } : {}),
          message
        });
      }
      return true;
    }
    if (!omni) return false;
    if (req.method === 'POST' && route === 'discover/oab') {
      const actor = assertAuthenticated(req, true);
      if (!allowedExternalLookup(actor)) {
        throw fail('Acesso restrito a perfis autorizados do escritório.', 403);
      }
      const body = await readJson(req, 10_000);
      const oab = String(body.oab || '');
      const uf = String(body.uf || '').toUpperCase();
      if (!/^\d{1,10}$/.test(oab) || !['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'].includes(uf)) {
        throw fail('Informe OAB e UF válidas.', 400);
      }
      // O tribunal é opcional, mas quando informado precisa pertencer à
      // enumeração de provedores realmente registrados no hub. Um valor
      // arbitrário não pode virar chave de fila nem escapar do pacing educado.
      const requestedCourt = body.court == null ? '' : String(body.court).trim().toUpperCase();
      if (requestedCourt && !hub.isKnownCourt(requestedCourt)) {
        throw fail('Tribunal não reconhecido pelo coletor.', 400);
      }
      const result = await hub.discoverByOab({ oab, uf, court: requestedCourt || undefined });
      json(res, result.success ? 200 : 502, { ...result, ok: result.success,
        error: result.success ? undefined : 'Descoberta indisponível; nenhuma importação realizada.' });
      return true;
    }
    if (req.method === 'GET' && route === 'watchlist') {
      const session = assertAuthenticated(req);
      let items = storage?.getWatchlist() || [];
      if (typeof readStateEnvelope === 'function' && items.length) {
        const envelope = await readStateEnvelope().catch(() => null);
        const state = envelope?.state || envelope;
        const processes = Array.isArray(state?.processes) ? state.processes : [];
        if (processes.length) {
          items = items.filter(entry => {
            const cnjDigits = String(entry?.cnj || entry?.processNumber || '').replace(/\D/g, '');
            const matches = processes.filter(proc => String(proc?.number || proc?.processNumber || '').replace(/\D/g, '') === cnjDigits);
            return !matches.length || matches.some(proc => processAccessible(session, state, proc));
          });
        }
      }
      json(res, 200, { ok: true, count: items.length, items });
      return true;
    }
    if (req.method === 'POST' && route === 'watchlist') {
      const session = assertAuthenticated(req, true);
      const allowedWatchlist = typeof canManageWatchlist === 'function'
        ? canManageWatchlist(session)
        : !['intern', 'estagiario', 'secretary', 'secretaria'].includes(String(session?.role || '').toLowerCase());
      if (!allowedWatchlist) {
        throw fail('Sem permissão para alterar a lista de monitoramento.', 403);
      }
      const body = await readJson(req, 10_000);
      const cnj = assertCnj(body.cnj);
      if (readStateEnvelope) {
        const { state } = await readStateEnvelope();
        const matches = (Array.isArray(state?.processes) ? state.processes : [])
          .filter(proc => String(proc?.number || proc?.processNumber || '').replace(/\D/g, '') === cnj);
        if (matches.length > 0 && !matches.some(proc => processAccessible(session, state, proc))) {
          throw fail('Processo fora do seu escopo de acesso.', 403);
        }
      }
      if (!storage) throw fail('Cache indisponível.',503);
      storage.addToWatchlist({ cnj, court: resolveCourtFromCnj(cnj) || 'GENERIC' });
      json(res, 200, { ok: true, message: 'Processo incluído na lista de consultas manuais.' });
      return true;
    }
    if (req.method === 'POST' && route === 'runs/daily') {
      if (typeof assertAdmin === 'function') {
        assertAdmin(req, true);
      } else {
        const session = assertAuthenticated(req, true);
        if (session?.role && !['admin', 'master_admin'].includes(String(session.role).toLowerCase())) {
          throw fail('Somente quem administra o escritório pode iniciar a rotina diária.', 403);
        }
      }
      json(res, 200, { ok: true, run: await hub.runDailyMonitoring() });
      return true;
    }
    return false;
  };
}

function safeAccessKey(value) {
  return String(value || '').trim().slice(0, 500);
}

function sessionIdentity(session) {
  return String(session?.username || session?.userId || session?.id || '').trim();
}
