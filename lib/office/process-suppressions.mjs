import { createHash, randomBytes } from 'node:crypto';

import { actorResolver } from './audit-scope.mjs';
import { applyMonitoringScopes, isProcessMonitoringTerm, monitoringTermProcessDigits, ownerMatchesUser, processDigits } from './monitoring-scope.mjs';

/**
 * Processos excluídos que a coleta não deve trazer de volta (`settings.processDiscoverySuppressions`).
 *
 * A lista mora na configuração do escritório, mas cada item vale só para o acervo de onde o processo
 * saiu, e quem lê é quem podia ver o processo (`specs/office-teams-access.md`, invariante 7):
 *
 * - `private`: excluído do acervo particular. Só o dono vê, e só a coleta dele é afetada;
 * - `office`: excluído do acervo do escritório. Muda quem excluiu (`deletedByUserId`) ou quem administra;
 * - `restricted`: item de versão anterior, sem dono gravado. Continua impedindo a descoberta, como
 *   antes, e só aparece para quem excluiu o processo, quando a auditoria diz quem foi.
 */
export const SUPPRESSIONS_KEY = 'processDiscoverySuppressions';
const SCOPES = new Set(['office', 'private', 'restricted']);
const MAX_NEW_PER_SAVE = 200;

const listOf = state => (Array.isArray(state?.settings?.[SUPPRESSIONS_KEY]) ? state.settings[SUPPRESSIONS_KEY] : []);
const asRecord = item => (item && typeof item === 'object' && !Array.isArray(item) ? item : { cnj: String(item ?? '') });
const isStamped = item => SCOPES.has(item?.scope) && Boolean(item.id) && (item.scope !== 'private' || Boolean(item.privateOwnerUserId));
const ownerOf = record => String(record?.privateOwnerUserId || record?.ownerUserId || '').trim();

export function suppressionCnj(item) {
  const digits = processDigits(asRecord(item).cnj);
  return digits.length === 20 ? digits : '';
}

/** Dono de um item antigo, pelo evento "Processo excluído" que cita o mesmo número. */
function legacyClaim(cnj, audit, actorOf) {
  const event = cnj ? audit.find(entry => entry?.action === 'Processo excluído' && processDigits(String(entry.detail || '').split(' · ')[0]) === cnj) : null;
  if (!event) return { scope: 'restricted', restrictedToUserId: '' };
  if (event.scope === 'private' && event.privateOwnerUserId) return { scope: 'private', privateOwnerUserId: String(event.privateOwnerUserId) };
  // Só o registro informado prova que era do escritório: o número pode estar nos dois acervos.
  if (event.scope === 'office' && event.entityType === 'process') return { scope: 'office' };
  return { scope: 'restricted', restrictedToUserId: String(event.restrictedToUserId || actorOf(event)) };
}

/** Marca o escopo dos itens antigos. O resultado fica gravado no próximo salvamento; nenhum item é descartado. */
export function stampSuppressionScopes(state, { members = [] } = {}) {
  const list = listOf(state);
  if (list.every(isStamped)) return state;
  const audit = Array.isArray(state.audit) ? state.audit : [];
  const actorOf = actorResolver(members);
  const stamped = list.map((item, index) => {
    if (isStamped(item)) return item;
    const record = asRecord(item);
    // O identificador se repete a cada leitura até ser gravado: a tela compara versões por ele.
    const id = String(record.id || `desc-${createHash('sha256').update(`${suppressionCnj(record)}|${record.deletedAt || ''}|${index}`).digest('hex').slice(0, 16)}`);
    const owned = SCOPES.has(record.scope) && (record.scope !== 'private' || record.privateOwnerUserId);
    return { ...record, id, ...(owned ? {} : legacyClaim(suppressionCnj(record), audit, actorOf)) };
  });
  return { ...state, settings: { ...state.settings, [SUPPRESSIONS_KEY]: stamped } };
}

/** `enforced`: no acesso por processo, o número excluído do escritório segue a leitura ampla de processos. */
export function canSeeSuppression(item, user, { enforced = false, readsAllProcesses = false } = {}) {
  if (item?.scope === 'private') return ownerMatchesUser(item.privateOwnerUserId, user);
  if (item?.scope === 'restricted') return ownerMatchesUser(item.restrictedToUserId, user);
  if (item?.scope !== 'office') return false;
  return !enforced || readsAllProcesses || ownerMatchesUser(item.deletedByUserId, user);
}

/** Configuração como a pessoa a lê: só os itens que ela pode ver, sem dizer quem excluiu o de outra pessoa. */
export function settingsVisibleTo(settings, user, access = {}) {
  if (!Array.isArray(settings?.[SUPPRESSIONS_KEY])) return settings;
  return {
    ...settings,
    [SUPPRESSIONS_KEY]: settings[SUPPRESSIONS_KEY].filter(item => canSeeSuppression(item, user, access)).map(item => {
      if (!item.deletedByUserId || ownerMatchesUser(item.deletedByUserId, user)) return item;
      const { deletedByUserId: _hidden, ...shown } = item;
      return shown;
    })
  };
}

/**
 * Lista a gravar quando uma pessoa salva o estado. O que ela não vê, ou vê e não pode mudar, fica
 * como está; item novo recebe o escopo do processo que esta mesma gravação retirou. `refused` diz se
 * algum pedido não foi atendido, para a tela não anunciar uma mudança que não houve; `unresolved`, se há
 * item novo sem processo retirado do acervo.
 */
export function mergeSuppressions({ current, nextProcesses, submitted, user, canManage = false, access = {}, derivedProcesses = [] }) {
  const official = listOf(current);
  if (!Array.isArray(submitted)) return { list: official, refused: false, unresolved: false };
  const wanted = submitted.map(asRecord).map(item => ({ ...item, cnj: suppressionCnj(item) }));
  const sees = item => canSeeSuppression(item, user, access);
  const covers = (request, item) => (request.cnj && request.cnj === suppressionCnj(item) && (!SCOPES.has(request.scope) || request.scope === item.scope))
    || Boolean(request.id && request.id === item.id);
  let refused = false;
  let unresolved = false;
  const list = official.filter(item => {
    if (!sees(item) || wanted.some(request => covers(request, item))) return true;
    if (item.scope !== 'office' || canManage || ownerMatchesUser(item.deletedByUserId, user)) return false;
    refused = true;
    return true;
  });

  const remaining = new Set((Array.isArray(nextProcesses) ? nextProcesses : []).map(record => String(record?.id || '')));
  const removedScopes = cnj => {
    const scopes = new Map();
    for (const record of [...(Array.isArray(current?.processes) ? current.processes : []), ...derivedProcesses]) {
      if (!record || remaining.has(String(record.id || '')) || processDigits(record.number || record.processNumber) !== cnj) continue;
      if (record.scope !== 'private') scopes.set('office', '');
      else if (ownerMatchesUser(ownerOf(record), user)) scopes.set('private', ownerOf(record));
    }
    return scopes;
  };
  const userId = String(user?.id || user?.userId || user?.username || '');
  const stamp = (request, claim) => ({
    id: `desc-${randomBytes(8).toString('hex')}`,
    cnj: request.cnj,
    deletedAt: new Date().toISOString(),
    source: String(request.source || 'Descoberta judicial').slice(0, 160),
    reason: 'user-deleted',
    ...claim
  });
  const office = { scope: 'office', deletedByUserId: userId };
  let added = 0;
  for (const request of wanted) {
    if (!request.cnj || added >= MAX_NEW_PER_SAVE || list.some(item => sees(item) && covers(request, item))) continue;
    const declaredOwner = ownerOf(request);
    if (declaredOwner && !ownerMatchesUser(declaredOwner, user)) continue;
    const scopes = removedScopes(request.cnj);
    // Aba da versão anterior ainda guarda a lista inteira: número que já está nela não é pedido novo.
    if (!scopes.size && !SCOPES.has(request.scope) && official.some(item => suppressionCnj(item) === request.cnj)) continue;
    if (!scopes.size) unresolved = true;
    const claims = [];
    if (scopes.size) {
      for (const [scope, owner] of scopes) {
        if (scopes.size > 1 && SCOPES.has(request.scope) && request.scope !== scope) continue;
        claims.push(scope === 'private' ? { scope, privateOwnerUserId: owner } : office);
      }
    } else if (request.scope === 'private') claims.push({ scope: 'private', privateOwnerUserId: userId });
    else if (request.scope === 'office') {
      // Sem processo retirado, só quem administra pode impedir a descoberta para o escritório.
      if (canManage) claims.push(office);
      else refused = true;
    } else claims.push(canManage ? { scope: 'restricted', restrictedToUserId: userId } : { scope: 'private', privateOwnerUserId: userId });
    for (const claim of claims) {
      const item = stamp(request, claim);
      if (list.some(known => known.scope === item.scope && suppressionCnj(known) === item.cnj && ownerOf(known) === ownerOf(item))) continue;
      list.push(item);
      added += 1;
    }
  }
  return { list, refused, unresolved };
}

const NOTHING = Object.freeze({ size: 0, blocks: () => false, keep: records => records });

/**
 * O que a coleta não pode trazer de volta, por acervo. Cada item só alcança o acervo de onde o
 * processo saiu, e nada impede a atualização de processo que está no acervo hoje.
 * `publications`: publicações ainda fora do acervo, que dizem de quem é um processo sem escopo.
 */
export function suppressionRules(state, { publications = [], members = [] } = {}) {
  const byCnj = new Map();
  for (const item of listOf(state)) {
    const cnj = suppressionCnj(item);
    if (cnj) byCnj.set(cnj, [...(byCnj.get(cnj) || []), asRecord(item)]);
  }
  if (!byCnj.size) return NOTHING;
  // O dono pode estar gravado pelo id ou, em registro antigo, pelo nome de usuário.
  const ids = new Map((Array.isArray(members) ? members : []).flatMap(member => (member?.username && member.id ? [[String(member.username), String(member.id)]] : [])));
  const collectionOf = record => (record?.scope === 'private' ? `private:${ids.get(ownerOf(record)) || ownerOf(record)}` : 'office');
  const numberOf = record => processDigits(record?.number || record?.processNumber || record?.process);

  const present = new Set((Array.isArray(state.processes) ? state.processes : [])
    .filter(record => record && !record.captureSuppressed && !record.deletedAt && byCnj.has(numberOf(record)))
    .map(record => `${numberOf(record)}|${collectionOf(record)}`));
  // Acompanhar o processo pelo número, depois da exclusão, é um pedido expresso para ele voltar.
  const requests = (Array.isArray(state.terms) ? state.terms : [])
    .filter(term => term && term.active !== false && isProcessMonitoringTerm(term))
    .map(term => ({ cnj: monitoringTermProcessDigits(term), collection: collectionOf(term), at: Date.parse(term.updatedAt || term.createdAt || '') }));

  // Acervos em que o registro entraria: o declarado e o que a leitura do estado vai lhe dar. Publicação
  // do escritório com o mesmo número leva para o escritório o processo descoberto em particular.
  const collectionsOf = (record, cnj) => {
    if (record.scope === 'office') return ['office'];
    const cited = [...(Array.isArray(state.intimations) ? state.intimations : []), ...publications].filter(item => item && processDigits(item.process || item.processNumber) === cnj);
    const [resolved] = applyMonitoringScopes({ terms: state.terms, intimations: cited, processes: [{ ...record, number: record.number || record.processNumber || record.process }] }).processes;
    return [...new Set([...(record.scope === 'private' ? [collectionOf(record)] : []), collectionOf(resolved)])];
  };
  const applies = (item, cnj, collection) => {
    if (item.scope === 'office') return collection === 'office';
    if (item.scope === 'private') return collection === collectionOf(item);
    const author = String(item.restrictedToUserId || '');
    if (collection !== 'office' && author && collection !== `private:${ids.get(author) || author}`) return false;
    const deletedAt = Date.parse(item.deletedAt || '') || 0;
    return !requests.some(request => request.cnj === cnj && request.collection === collection && request.at > deletedAt);
  };
  const blocks = record => {
    const cnj = numberOf(record);
    const items = byCnj.get(cnj);
    if (!items) return false;
    return collectionsOf(record, cnj).some(collection => !present.has(`${cnj}|${collection}`) && items.some(item => applies(item, cnj, collection)));
  };
  return { size: byCnj.size, blocks, keep: records => records.filter(record => !blocks(record)) };
}
