/**
 * Rotas do estado do escritório (/api/state).
 *
 * Movidas de server.mjs sem mudar o comportamento. As dependências entram por parâmetro.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { todayIsoInSaoPaulo } from '../core/strict-date.mjs';
import { canCreateProcess, filterShadowRestrictedState, isReadOnlyOfficeRole } from '../office/access-control.mjs';
import { guardClientWrites } from '../office/client-write-guard.mjs';
import { officialFinder, recordKey } from '../office/same-record.mjs';
import { submittedSeries, undoIncompleteSplits } from '../office/series-split.mjs';
import { contar } from '../plural.mjs';
import { writeIsolatedRecords } from '../state-backup.mjs';
import { STATE_ARRAY_COLLECTIONS } from '../state-record-rules.mjs';

export const STATE_ROUTE_MISS = Symbol('state-route-miss');

const PREFIXES = ['/api/state'];

export function isStateRoute(url) {
  return PREFIXES.some(prefix => url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
}

/**
 * Recompõe a lista de publicações a partir do que o servidor guarda e do que a tela mudou.
 * Publicação nova entra na frente, como na tela; ausência nunca apaga. Com o mesmo `id` no escritório e no
 * particular, cada alteração vale para a do próprio acervo; as cópias que versões anteriores deixaram dela saem.
 */
export function applyChangedIntimations(visible, changed) {
  const officialOf = officialFinder(visible);
  const pending = new Map();
  for (const record of changed) {
    if (!record || typeof record !== 'object' || Array.isArray(record) || !String(record.id || '').trim()) continue;
    // Sem a do mesmo acervo, responde a única que tem o `id`: quem envia não troca o acervo da publicação.
    pending.set(recordKey(officialOf(record) || record), record);
  }
  const applied = new Set();
  // Cópia: as etapas seguintes alteram os registros e o acervo atual precisa continuar intacto.
  const kept = structuredClone(Array.isArray(visible) ? visible : []).flatMap(record => {
    const key = record && typeof record === 'object' ? recordKey(record) : '';
    if (!pending.has(key)) return [record];
    if (applied.has(key)) return [];
    applied.add(key);
    return [pending.get(key)];
  });
  return [...[...pending].filter(([key]) => !applied.has(key)).map(([, record]) => record), ...kept];
}

/** Coleções em que a tela cria registros por formulário e que as regras de acesso e de acervo podem descartar. */
const NOTIFIED_COLLECTIONS = ['processes', 'contacts', 'tasks', 'intimations', 'agenda', 'leads'];
const recordIds = records => new Set((Array.isArray(records) ? records : []).map(record => String(record?.id ?? '').trim()).filter(Boolean));

/**
 * Registros novos que a tela enviou, por coleção. `discardedFrom` diz quais deles as regras retiraram, para a resposta
 * não confirmar uma gravação que não aconteceu. Não diz o motivo: ele revelaria um processo que a pessoa não vê.
 */
function trackNewRecords(submitted, current) {
  const added = NOTIFIED_COLLECTIONS.map(name => {
    const known = recordIds(current?.[name]);
    return [name, [...recordIds(submitted?.[name])].filter(id => !known.has(id))];
  }).filter(([, ids]) => ids.length);
  return {
    discardedFrom(next) {
      return new Map(added.map(([name, ids]) => {
        const kept = recordIds(next?.[name]);
        return [name, new Set(ids.filter(id => !kept.has(id)))];
      }).filter(([, ids]) => ids.size));
    }
  };
}

/** Identidade do que a tela enviou, antes de qualquer regra: é o que separa a exclusão pedida da edição recusada. */
function submittedIdentities(submitted) {
  return Object.fromEntries(STATE_ARRAY_COLLECTIONS.filter(name => Array.isArray(submitted?.[name])).map(name => [
    name,
    submitted[name].filter(record => record && typeof record === 'object' && !Array.isArray(record))
      .map(({ id, scope, privateOwnerUserId, ownerUserId }) => ({ id, scope, privateOwnerUserId, ownerUserId }))
  ]));
}

/** Um registro por coleção e identificador, com teto: a tela só precisa reconhecer o que acabou de enviar. */
const uniqueRecords = records => [...new Map((records || []).map(record => [`${record.collection}|${record.id}`, record])).values()].slice(0, 500);

export async function handleStateRoute(ctx, req, res, url) {
  const {
    APP_VERSION,
    MAX_CLIENT_STATE_BYTES,
    appStateFile,
    applyMonitoringScopes,
    applySecurityHeaders,
    applySourceDeadlineTaskConsolidation,
    applyTaskCompletionTreatment,
    assertAdmin,
    assertAuthenticated,
    buildContactIndex,
    buildProcessIndex,
    canSessionAccessPublication,
    canTreatPublications,
    canWriteFinancial,
    discardedFinanceCollections,
    enqueueAppStateMutation,
    existsSync,
    filterOfficeState,
    filterPrivateScopeState,
    filterSecretaryRestrictedState,
    json,
    keepNewestSourceChecks,
    mergePrivateScopeState,
    mergeVisibleClientState,
    monitoringTermsById,
    officeStats,
    ownerMatchesUser,
    planSourceDeadlineTaskConsolidation,
    planTaskCompletionTreatment,
    preserveCanonicalTreatment,
    preserveSecretaryRestrictedCollections,
    privateOwnerForRecord,
    randomBytes,
    readAppStateEnvelope,
    readJson,
    readPublicAppStateEnvelope,
    recoveryDirectory,
    restoreRecordsUnseenByClient,
    runStateMigrations,
    sanitizeArray,
    saveAppStateDirect,
    saveClientAppState,
    saveClientAppStateUnlocked,
    security,
    stateHealth
  } = ctx;

  if (req.method === 'GET' && url.pathname === '/api/state') {
    const session = assertAuthenticated(req);
    const envelope = await readPublicAppStateEnvelope();
    const accessMode = security.officeProfile(session.workspaceId).accessMode;
    // A resposta é projetada por principal (escopo privado/papéis) e inclui officeStats
    // (cujos prazos vencidos dependem do dia UTC). O ETag é calculado antes da projeção
    // para servir 304 Not Modified em fast-path sem clonar/filtrar o acervo inteiro.
    const permissionsTag = [...(session.permissions || [])].map(String).sort().join(',');
    const teamsTag = [...(session.teamIds || [])].map(String).sort().join(',');
    const dayTag = todayIsoInSaoPaulo();
    const principalTag = `${session.workspaceId || ''}:${session.username || ''}:${session.role || ''}:${accessMode}:${session.officeRoleId || ''}:${session.memberKind || ''}:${session.isPrincipal ? '1' : '0'}:${teamsTag}:${permissionsTag}:${dayTag}`;
    const etag = envelope.revision
      ? `"${createHash('sha256').update(`${envelope.revision}:${principalTag}`).digest('hex').slice(0, 32)}"`
      : null;
    if (etag) {
      res.setHeader('ETag', etag);
      const existingVary = res.getHeader('Vary');
      const varyValue = existingVary ? `${existingVary}, Cookie` : 'Cookie';
      res.setHeader('Vary', varyValue);
      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}`)) {
        applySecurityHeaders(res);
        res.writeHead(304, { 'Cache-Control': 'no-store, private', ETag: etag, Vary: varyValue });
        return res.end();
      }
    }
    const teams = security.listTeams(session.workspaceId);
    let visibleState = envelope.state;
    const processIndex = visibleState ? buildProcessIndex(visibleState.processes) : new Map();
    const contactIndex = visibleState ? buildContactIndex(visibleState.contacts) : new Map();
    if (visibleState) visibleState = filterPrivateScopeState(visibleState, session, { teams });
    if (visibleState && accessMode === 'enforced') visibleState = filterOfficeState(visibleState, session, { teams, processIndex, contactIndex });
    if (visibleState && accessMode !== 'enforced') visibleState = filterShadowRestrictedState(visibleState, session, { teams, processIndex, contactIndex });
    if (visibleState && typeof filterSecretaryRestrictedState === 'function') visibleState = filterSecretaryRestrictedState(visibleState, session);
    if (visibleState && typeof visibleState === 'object' && 'contactMergeHistory' in visibleState) {
      const { contactMergeHistory: _removed, ...rest } = visibleState;
      visibleState = rest;
    }
    const authRole = String(session.role || '').trim().toLowerCase();
    const canViewCalendarUrl = authRole === 'admin' || authRole === 'master_admin'
      || session.isPrincipal === true
      || (typeof security.hasOfficePermission === 'function' && security.hasOfficePermission(session, 'office.manage'));
    if (visibleState && typeof visibleState === 'object' && visibleState.settings && typeof visibleState.settings === 'object' && !canViewCalendarUrl) {
      const nextSettings = { ...visibleState.settings };
      nextSettings.calendarConfigured = Boolean(nextSettings.calendarUrl || nextSettings.externalCalendarUrl || nextSettings.calendarConfigured);
      delete nextSettings.calendarUrl;
      delete nextSettings.externalCalendarUrl;
      visibleState = { ...visibleState, settings: nextSettings };
    }
    const payload = envelope.state ? { ...envelope, state: visibleState, officeStats: officeStats(visibleState) } : envelope;
    return json(res, 200, payload, etag ? { ETag: etag, 'Cache-Control': 'no-store, private' } : { 'Cache-Control': 'no-store, private' });
  }

  if (req.method === 'POST' && url.pathname === '/api/state') {
    const session = assertAuthenticated(req, true);
    const body = await readJson(req, MAX_CLIENT_STATE_BYTES);
    if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
      throw Object.assign(new Error('Estado do cliente inválido.'), { statusCode: 400 });
    }
    for (const collection of STATE_ARRAY_COLLECTIONS) {
      if (body.state[collection] !== undefined && !Array.isArray(body.state[collection])) {
        throw Object.assign(new Error(`A coleção "${collection}" deve ser uma lista (array).`), { statusCode: 400 });
      }
    }
    if (body.changedIntimations !== undefined && (!Array.isArray(body.changedIntimations) || body.state.intimations !== undefined)) {
      throw Object.assign(new Error('As publicações alteradas devem vir em uma lista própria, sem a lista completa.'), { statusCode: 400 });
    }
    // Só os bytes do que a tela envia contam aqui: as publicações já guardadas não viajam.
    const sentBytes = Number(req.headers?.['content-length']) || 0;
    const runLocked = typeof enqueueAppStateMutation === 'function' ? enqueueAppStateMutation : fn => fn();
    const submittedSuppressions = body.state.settings?.processDiscoverySuppressions;
    return runLocked(async () => {
      const current = await readAppStateEnvelope();
      const officeProfile = typeof security.officeProfile === 'function' ? security.officeProfile(session.workspaceId) : {};
      const accessMode = officeProfile.accessMode;
      const teams = security.listTeams(session.workspaceId);
      // O que a leitura entrega a esta sessão. Base para saber o que ela não recebeu e,
      // quando a tela manda só as publicações alteradas, para recompor a lista.
      let readView = null;
      if (current.state) {
        readView = applyMonitoringScopes({ ...current.state, intimations: sanitizeArray(current.state.intimations).filter(item => !item?.mergedInto) });
        const readProcessIndex = buildProcessIndex(readView.processes);
        const readContactIndex = typeof buildContactIndex === 'function' ? buildContactIndex(readView.contacts) : new Map();
        readView = filterPrivateScopeState(readView, session, { teams });
        if (accessMode === 'enforced') readView = filterOfficeState(readView, session, { teams, processIndex: readProcessIndex, contactIndex: readContactIndex });
        if (accessMode !== 'enforced') readView = filterShadowRestrictedState(readView, session, { teams, processIndex: readProcessIndex, contactIndex: readContactIndex });
        if (typeof filterSecretaryRestrictedState === 'function') readView = filterSecretaryRestrictedState(readView, session);
      }
      if (body.changedIntimations) body.state.intimations = applyChangedIntimations(readView?.intimations, body.changedIntimations);
      const newRecords = trackNewRecords(body.state, current.state);
      const submitted = submittedIdentities(body.state);
      const newSeries = submittedSeries(body.state, current.state);
      // Edições que uma regra devolveu à versão gravada (`restored`), as que tiraram o acesso de quem gravou (`released`) e
      // as de resumo financeiro que perderam o que não é financeiro (`partial`).
      const accessReport = { restored: [], released: [], partial: [], discarded: [] };
      const actorId = String(session.id || session.userId || '').trim();
      const hasPrivateMonitoringPerm = typeof security.hasOfficePermission === 'function'
        ? security.hasOfficePermission(session, 'private_monitoring.self')
        : Array.isArray(session.permissions) && session.permissions.includes('private_monitoring.self');
      const allowPrivateTermCreation = officeProfile.privateMonitoring !== 'disabled'
        && Boolean(actorId)
        && hasPrivateMonitoringPerm;
      const allowPrivateCreation = allowPrivateTermCreation
        && String(session.memberKind || '').trim().toLowerCase() === 'lawyer';
      let processCreateDiscarded = false;
      if (body.state && typeof body.state === 'object' && !Array.isArray(body.state)) {
        for (const collection of ['processes', 'tasks', 'intimations', 'communications', 'contacts', 'agenda', 'documents', 'leads', 'terms', 'calculations', 'officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules']) {
          if (!Array.isArray(body.state[collection])) continue;
          const cleaned = sanitizeArray(body.state[collection]);
          // Marca da leitura (`projectFinancialProcess`): gravada, faria a tela de todos tratar o processo como resumo.
          if (collection === 'processes') for (const record of cleaned) if (record && typeof record === 'object') delete record.financeSummary;
          const officialOf = officialFinder(current.state?.[collection]);
          // Bloqueia plantio de registro novo com dono privado de colega antes da normalização de escopo.
          body.state[collection] = cleaned.filter(record => {
            if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
            if (officialOf(record)) return true;
            const declaredPrivateOwner = String(record.privateOwnerUserId || (record.scope === 'private' ? record.ownerUserId : '') || '').trim();
            if (declaredPrivateOwner && !ownerMatchesUser(declaredPrivateOwner, session)) return false;
            return true;
          });
          if (collection === 'processes' && !canCreateProcess(session)) {
            const beforeCount = body.state.processes.length;
            body.state.processes = body.state.processes.filter(record => {
              const rawId = String(record?.id ?? '');
              const id = rawId.trim();
              // Rejeita criação de processo novo e também IDs adulterados com espaços
              // à esquerda/direita que poderiam tentar clonar um registro oficial.
              if (!id || rawId !== id) return false;
              return Boolean(officialOf(record));
            });
            if (body.state.processes.length < beforeCount) {
              processCreateDiscarded = true;
            }
          }
          if (collection === 'calculations') {
            body.state.calculations = body.state.calculations.map(record => {
              const official = officialOf(record);
              if (official) {
                if (official.createdByUserId !== undefined) {
                  return { ...record, createdByUserId: official.createdByUserId };
                }
                const { createdByUserId: _ignored, ...rest } = record;
                return rest;
              }
              if (actorId) return { ...record, createdByUserId: actorId };
              const { createdByUserId: _ignored, ...rest } = record;
              return rest;
            });
          }
        }
      }
      const canManageOfficeTerms = ['admin', 'master_admin'].includes(String(session.role || ''))
        || (typeof security.hasOfficePermission === 'function' && security.hasOfficePermission(session, 'office.manage'));
      const officialTerms = Array.isArray(current.state?.terms) ? current.state.terms : [];
      const officialTermOf = officialFinder(officialTerms);
      const officialOfficeTerms = officialTerms.filter(term => term && term.scope !== 'private' && !term.privateOwnerUserId);
      if (body.state && Array.isArray(body.state.terms)) {
        body.state.terms = body.state.terms.flatMap(term => {
          if (!term || typeof term !== 'object' || Array.isArray(term)) return [];
          const official = officialTermOf(term);
          const oabDigits = String(term?.oabNumber || '').replace(/\D/g, '');
          const oabUf = String(term?.oabUf || '').trim().toUpperCase();
          const syncedRegistration = oabDigits.length >= 3 && /^[A-Z]{2}$/.test(oabUf)
            ? `OAB/${oabUf} ${oabDigits}`
            : term?.registration;
          if (!official) {
            const declaredPrivate = String(term.scope || '').trim().toLowerCase() === 'private'
              || Boolean(String(term.privateOwnerUserId || '').trim());
            if (declaredPrivate) {
              // Fail-closed: termo declarado privado nunca é convertido silenciosamente em termo do escritório.
              const declaredOwner = String(term.privateOwnerUserId || term.ownerUserId || '').trim();
              if (declaredOwner && !ownerMatchesUser(declaredOwner, session)) return [];
              if (!allowPrivateTermCreation) return [];
              return [{
                ...term,
                ...(syncedRegistration ? { registration: syncedRegistration } : {}),
                scope: 'private',
                privateOwnerUserId: actorId,
                ownerUserId: actorId
              }];
            }
            if (!canManageOfficeTerms) return [];
            return [{
              ...term,
              ...(syncedRegistration ? { registration: syncedRegistration } : {}),
              scope: 'office',
              privateOwnerUserId: undefined,
              ownerUserId: undefined
            }];
          }
          if (official.scope === 'private') {
            const officialOwner = String(official.privateOwnerUserId || official.ownerUserId || '').trim();
            if (!ownerMatchesUser(officialOwner, session)) return [];
            return [{
              ...term,
              ...(syncedRegistration ? { registration: syncedRegistration } : {}),
              scope: 'private',
              ...(official.privateOwnerUserId !== undefined ? { privateOwnerUserId: official.privateOwnerUserId } : { privateOwnerUserId: undefined }),
              ...(official.ownerUserId !== undefined ? { ownerUserId: official.ownerUserId } : { ownerUserId: undefined })
            }];
          }
          if (!canManageOfficeTerms) return [];
          return [{
            ...term,
            ...(syncedRegistration ? { registration: syncedRegistration } : {}),
            scope: 'office',
            privateOwnerUserId: undefined,
            ownerUserId: undefined
          }];
        });
      }
      let nextState = body.state;
      // Quem não grava financeiro tem o corpo revertido à versão oficial. A tentativa de
      // escrita precisa ser medida no corpo cru do cliente, antes da fusão de acesso —
      // depois dela as coleções já estão iguais às oficiais. Guardamos as coleções
      // descartadas para a resposta: é o contrato que impede a tela de fingir sucesso.
      // A base do cálculo é a visão de leitura do usuário, com o escopo privado aplicado:
      // lançamento privado de colega nunca chega ao corpo dele, e contá-lo como removido
      // anunciaria a existência de um registro que ele não pode ver.
      let financeOfficialView = current.state
        ? filterPrivateScopeState(applyMonitoringScopes(current.state), session, { teams })
        : current.state;
      if (financeOfficialView && accessMode !== 'enforced') {
        financeOfficialView = filterShadowRestrictedState(financeOfficialView, session, { teams });
      }
      if (financeOfficialView && typeof filterSecretaryRestrictedState === 'function') {
        financeOfficialView = filterSecretaryRestrictedState(financeOfficialView, session);
      }
      const financeDiscarded = canWriteFinancial(session)
        ? []
        : discardedFinanceCollections({
          submitted: body.state,
          official: financeOfficialView,
          user: session,
          teams,
          visibleOnly: accessMode === 'enforced'
        });
      if (current.state || isReadOnlyOfficeRole(session)) {
        nextState = accessMode === 'enforced'
          ? mergeVisibleClientState(current.state || {}, nextState, session, { teams, allowPrivateCreation, allowPrivateTermCreation, readView, report: accessReport })
          : mergePrivateScopeState(current.state || {}, nextState, session, { teams, allowPrivateCreation, allowPrivateTermCreation, readView, report: accessReport });
      }
      if (nextState && typeof nextState === 'object' && Array.isArray(nextState.terms)) {
        const preservedOffice = !canManageOfficeTerms ? structuredClone(officialOfficeTerms) : null;
        if (preservedOffice) {
          const retained = nextState.terms.filter(term => {
            if (!term || typeof term !== 'object') return false;
            return term.scope === 'private' || Boolean(term.privateOwnerUserId);
          });
          nextState.terms = [
            ...preservedOffice,
            ...retained
          ];
        }
      }
      if (typeof preserveSecretaryRestrictedCollections === 'function') {
        nextState = preserveSecretaryRestrictedCollections(current.state || {}, nextState, session);
      }
      // Antes de apurar o escopo: depois dele, o vínculo particular já teria escondido da equipe o registro do escritório.
      const clientGuard = guardClientWrites(current.state, nextState, session);
      nextState = applyMonitoringScopes(clientGuard.state);
      nextState = preserveCanonicalTreatment(current.state, nextState, {
        allowInitialTreatment: !current.state || ['admin', 'master_admin'].includes(String(session.role || '')) || (Array.isArray(session.permissions) && session.permissions.includes('office.manage'))
      });
      if (nextState && current.state) nextState.sources = keepNewestSourceChecks(current.state.sources, nextState.sources);
      // Isolamento de escopo privado no flush: nas coleções de escrita do cliente,
      // um registro com dono privado diferente da sessão só é válido se já existia
      // no estado oficial (registro oculto re-adicionado pela mesclagem). Registros
      // novos com dono alheio são descartados — não dá para "plantar" na área de outro.
      // Vale também para as coleções financeiras: gravar financeiro não autoriza plantar
      // lançamento no escopo privado de colega.
      if (nextState && typeof nextState === 'object') {
        const privateIndex = buildProcessIndex(nextState.processes);
        const privateContactIndex = typeof buildContactIndex === 'function' ? buildContactIndex(nextState.contacts) : new Map();
        const privateTerms = monitoringTermsById(nextState.terms);
        for (const name of ['processes', 'tasks', 'intimations', 'communications', 'contacts', 'agenda', 'documents', 'leads', 'terms', 'calculations', 'officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules']) {
          if (!Array.isArray(nextState[name])) continue;
          const officialOf = officialFinder(current.state?.[name]);
          nextState[name] = nextState[name].flatMap(record => {
            if (!record || typeof record !== 'object') return [record];
            const owner = privateOwnerForRecord(record, { termsById: privateTerms, processIndex: privateIndex, contactIndex: privateContactIndex });
            if (!owner || ownerMatchesUser(owner, session)) return [record];
            const official = officialOf(record);
            if (!official) return []; // registro novo com dono alheio: descarta (plantio)
            const officialOwner = privateOwnerForRecord(official, { termsById: privateTerms, processIndex: privateIndex, contactIndex: privateContactIndex });
            if (officialOwner && !ownerMatchesUser(officialOwner, session)) return [record]; // oculto legítimo re-adicionado
            // Id oficial do próprio autor: restaura o oficial (não aceita dono forjado), e a tela é avisada.
            accessReport.restored.push({ collection: name, id: String(official.id ?? '').trim() });
            return [official];
          });
        }
      }
      // Depois de todas as regras que recusam registro: a série antiga não fica encerrada sem a que a continua.
      for (const id of undoIncompleteSplits(current.state, nextState, newSeries)) accessReport.restored.push({ collection: 'agenda', id });
      // Antes das fusões de duplicatas: o registro absorvido por outro foi gravado, não descartado.
      const discardedRecords = newRecords.discardedFrom(nextState);
      const restoredRecords = uniqueRecords(accessReport.restored);
      const partialRecords = uniqueRecords(accessReport.partial);
      const discardedAttempts = accessReport.discarded;
      const restoredKeys = new Set(restoredRecords.map(({ collection, id }) => `${collection}|${id}`));
      const releasedRecords = uniqueRecords(accessReport.released).filter(({ collection, id }) => !restoredKeys.has(`${collection}|${id}`));
      if ((discardedRecords.size || restoredRecords.length || discardedAttempts.length) && Array.isArray(nextState?.audit)) {
        const ids = new Set([...[...discardedRecords.values()].flatMap(found => [...found]), ...restoredRecords.map(({ id }) => id), ...discardedAttempts.map(({ id }) => id)]);
        nextState.audit = nextState.audit.filter(entry => !ids.has(String(entry?.entityId || '')));
      }
      // O flush substitui as coleções inteiras. Um registro que este navegador não recebeu não
      // pode sumir porque não voltou no corpo, e publicação só muda pelas rotas oficiais.
      if (nextState && typeof nextState === 'object' && current.state) {
        const { removed } = restoreRecordsUnseenByClient(current.state, nextState, readView, submitted);
        if (removed.length) {
          nextState.audit = [{
            id: `audit-flush-${randomBytes(6).toString('hex')}`,
            at: new Date().toISOString(),
            action: 'Registros removidos ao salvar',
            detail: removed.map(entry => `${entry.collection}: ${entry.count}`).join(', '),
            actor: session.displayName || session.username || 'Usuário autenticado'
          }, ...(Array.isArray(nextState.audit) ? nextState.audit : [])];
        }
      }
      // Concluir tarefa vinculada encerra a triagem da publicação (autoridade do servidor):
      // o cliente aplica a mesma regra para refletir na hora e o save converge qualquer
      // cliente antigo ou edição feita fora do painel. Perfis sem `publications.treat`
      // podem concluir a tarefa normalmente, sem alterar `treatmentStatus`.
      const actorCanTreatPublications = typeof canTreatPublications !== 'function' || canTreatPublications(session);
      if (actorCanTreatPublications && nextState && Array.isArray(nextState.tasks)) {
        const treatmentPlan = planTaskCompletionTreatment({
          previousTasks: current.state?.tasks || [],
          nextTasks: nextState.tasks,
          intimations: nextState.intimations || []
        });
        // A derivação casa tarefa↔publicação por id, sem checar acesso. Só quem
        // pode ler a publicação pode encerrar sua triagem (mesmo predicado da rota
        // oficial de tratamento). Publicações fora do acesso são descartadas.
        if (treatmentPlan.treatments.length) {
          const publicationsById = new Map();
          for (const publication of nextState.intimations || []) {
            for (const key of [publication?.id, publication?.externalId]) {
              const value = String(key || '').trim();
              if (value && !publicationsById.has(value)) publicationsById.set(value, publication);
            }
          }
          treatmentPlan.treatments = treatmentPlan.treatments.filter(treatment => {
            const publication = publicationsById.get(String(treatment.publicationId));
            if (!publication) return false;
            // Espelha a leitura: escopo privado sempre; RBAC de escritório só em `enforced`.
            const owner = privateOwnerForRecord(publication, { termsById: monitoringTermsById(nextState.terms), processIndex: buildProcessIndex(nextState.processes) });
            if (owner && !ownerMatchesUser(owner, session)) return false;
            return accessMode === 'enforced' ? canSessionAccessPublication(session, nextState, publication) : true;
          });
        }
        if (treatmentPlan.treatments.length) {
          applyTaskCompletionTreatment(nextState, treatmentPlan, {
            actor: session.displayName || session.username || 'Sistema',
            nowIso: new Date().toISOString()
          });
        }
      }
      // Duplicatas do mesmo prazo da fonte convergem também no save do cliente (não só no sync):
      // só tarefa projetada e intocada é absorvida; curadoria humana permanece.
      if (nextState && Array.isArray(nextState.tasks) && nextState.tasks.length > 1) {
        applySourceDeadlineTaskConsolidation(nextState, planSourceDeadlineTaskConsolidation({
          tasks: nextState.tasks,
          intimations: nextState.intimations || []
        }), { actor: session.displayName || session.username || 'Sincronização', nowIso: new Date().toISOString() });
      }
      if (nextState && typeof nextState === 'object') {
        if (Array.isArray(current.state?.contactMergeHistory)) {
          nextState.contactMergeHistory = structuredClone(current.state.contactMergeHistory);
        } else {
          delete nextState.contactMergeHistory;
        }
      }
      const saveFn = typeof saveClientAppStateUnlocked === 'function' ? saveClientAppStateUnlocked : saveClientAppState;
      const saved = await saveFn(nextState, body.revision ?? null, session, { discardedFinance: financeDiscarded, currentEnvelope: current, submittedConfiguration: body.state?.configuration, submittedSuppressions });
      const nextOfficeName = String(nextState?.settings?.officeName || '').trim().replace(/\s+/g, ' ');
      const genericNames = new Set(['meu escritório', 'meu escritorio', 'atrium', 'escritório principal', 'escritorio principal']);
      const canRenameWorkspace = ['admin', 'master_admin'].includes(String(session.role || ''))
        || (typeof security.hasOfficePermission === 'function' && (security.hasOfficePermission(session, 'office.manage') || security.hasOfficePermission(session, 'settings.manage')));
      if (canRenameWorkspace && nextOfficeName.length >= 2 && nextOfficeName.length <= 120 && !genericNames.has(nextOfficeName.toLowerCase()) && typeof security.updateWorkspaceName === 'function') {
        await security.updateWorkspaceName(session.workspaceId, nextOfficeName).catch(() => {});
      }
      const combinedDiscarded = [
        ...financeDiscarded,
        ...(processCreateDiscarded ? ['processes'] : []),
        ...clientGuard.refused,
        ...discardedRecords.keys(),
        ...accessReport.restored.map(({ collection }) => collection),
        ...partialRecords.map(({ collection }) => collection),
        ...discardedAttempts.map(({ collection }) => collection),
        ...(saved?.discardedCollections || [])
      ];
      return json(res, 200, {
        ok: true,
        ...saved,
        // Contrato: o flush é 200 e continua gravando o resto do estado, mas quando o
        // financeiro, a criação de processo ou um registro novo foi descartado a tela precisa
        // saber — sem isso ela anunciava sucesso de uma alteração que o servidor recusou.
        ...(combinedDiscarded.length
          ? { discardedCollections: [...new Set(combinedDiscarded)] }
          : {}),
        // Edição de registro que já existia: devolvida inteira à versão gravada, sem dizer por quê, ou gravada com perda
        // do acesso de quem editou. A tela usa os identificadores para avisar no próprio formulário.
        ...(restoredRecords.length ? { restoredRecords } : {}),
        ...(releasedRecords.length ? { releasedRecords } : {}),
        // Resumo financeiro do processo: honorários e requisição gravados, demais campos devolvidos à versão gravada.
        ...(partialRecords.length ? { partialRecords } : {}),
        ...(sentBytes >= MAX_CLIENT_STATE_BYTES * 0.8
          ? { sizeWarning: { usedBytes: sentBytes, limitBytes: MAX_CLIENT_STATE_BYTES } }
          : {})
      });
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/state/import-legacy') {
    const session = assertAdmin(req, true, 'Apenas o administrador principal pode importar dados legados.');
    if (stateHealth().status !== 'NEW_INSTALL' || existsSync(appStateFile())) {
      throw Object.assign(new Error('A importação legada só é permitida em uma instalação nova, antes da criação do estado principal.'), { statusCode: 409 });
    }
    const body = await readJson(req, 4_000_000);
    const legacy = body.legacyState;
    if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw Object.assign(new Error('Estado legado inválido.'), { statusCode: 400 });
    const migrationResult = runStateMigrations(legacy, APP_VERSION);
    // Registro que não coube no acervo sai daqui para um arquivo cifrado, antes de gravar o resto.
    const isolated = migrationResult.isolatedRecords || [];
    const written = await writeIsolatedRecords(isolated, { security, directory: recoveryDirectory(), appVersion: APP_VERSION });
    const isolatedFile = written ? path.posix.join('recovery', path.basename(written)) : null;
    if (isolatedFile) {
      migrationResult.state.audit = [{
        id: `aud-${Date.now()}-${randomBytes(4).toString('hex')}`,
        at: new Date().toISOString(),
        action: 'Dados anteriores importados',
        detail: `${contar(isolated.length, 'registro separado', 'registros separados')} em ${isolatedFile}`,
        actor: String(session.displayName || session.username || 'Sistema').slice(0, 100),
        source: 'server'
      }, ...(Array.isArray(migrationResult.state.audit) ? migrationResult.state.audit : [])];
    }
    const saved = await saveAppStateDirect(migrationResult.state, null);
    return json(res, 200, {
      ok: true,
      ...saved,
      ...(isolatedFile ? { isolatedRecords: isolated.length, isolatedFile } : {}),
      message: isolatedFile
        ? `Dados anteriores importados. ${contar(isolated.length, 'registro estava', 'registros estavam')} em formato inválido e não ${isolated.length === 1 ? 'entrou' : 'entraram'} no acervo: ${isolated.length === 1 ? 'foi guardado' : 'foram guardados'} em ${isolatedFile}.`
        : 'Dados anteriores importados com sucesso.'
    });
  }

  return STATE_ROUTE_MISS;
}
