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

const listed = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
const numberOf = record => processDigits(record?.number || record?.processNumber || record?.process);
const citedNumber = publication => processDigits(publication?.process || publication?.processNumber);
/** Item que a própria pessoa criou: o particular dela, o do escritório que ela excluiu ou o antigo que é dela. */
const isMine = (item, user) => ownerMatchesUser(item?.scope === 'private' ? item.privateOwnerUserId : item?.scope === 'restricted' ? item.restrictedToUserId : item?.deletedByUserId, user);

/**
 * A mesma aba reenvia o pedido que já virou o item particular da pessoa. `requestedAt` guarda a data do pedido;
 * no item de versão anterior, sem ela, o pedido que veio antes do item é o que o criou.
 */
function repeatsOwnItem(request, item, user) {
  if (request.id || item.scope !== 'private' || !ownerMatchesUser(item.privateOwnerUserId, user)) return false;
  if (!request.deletedAt) return true;
  return item.requestedAt ? item.requestedAt === request.deletedAt : Date.parse(request.deletedAt) <= Date.parse(item.deletedAt);
}

/**
 * O que os registros dizem sobre cada número pedido, do ponto de vista de `user`: o processo coletado
 * chega sem escopo, e quem diz de quem ele é são as publicações e os termos. O registro particular de
 * outra pessoa não entra na conta, para a resposta não depender dele.
 */
function evidenceFor(cnjs, { current, derived, user }) {
  const shown = record => record.scope !== 'private' || ownerMatchesUser(ownerOf(record), user);
  const publications = [...listed(current?.intimations), ...listed(derived.publications)].filter(item => cnjs.has(citedNumber(item)));
  const intimations = applyMonitoringScopes({ terms: current?.terms, intimations: publications }).intimations.filter(shown);
  const terms = listed(current?.terms).filter(shown);
  const processes = applyMonitoringScopes({ terms, intimations, processes: listed(derived.processes).filter(record => cnjs.has(numberOf(record)) && shown(record)) }).processes;
  const known = [
    ...[...processes, ...listed(current?.processes).filter(shown)].map(record => [numberOf(record), record]),
    ...intimations.map(record => [citedNumber(record), record]),
    ...terms.filter(term => term.active !== false && isProcessMonitoringTerm(term)).map(term => [monitoringTermProcessDigits(term), term])
  ];
  return {
    processes,
    onlyMine: cnj => {
      const records = known.filter(([number]) => number === cnj);
      return records.length > 0 && records.every(([, record]) => record.scope === 'private');
    }
  };
}

/**
 * Lista a gravar quando uma pessoa salva o estado. O que ela não vê, ou vê e não pode mudar, fica
 * como está; item novo recebe o escopo do processo que esta mesma gravação retirou. `refused` diz se
 * algum pedido não foi atendido, para a tela não anunciar uma mudança que não houve; `unresolved`, se há
 * item novo sem processo retirado do acervo.
 *
 * Três regras impedem que o número particular apareça para a equipe:
 * - pedido sem identificador que repete o de um item da mesma pessoa é a mesma aba salvando de novo: o
 *   item fica como está. Um pedido para o escritório, feito depois do item particular, é outro: só é
 *   atendido se os dados derivados mostram que o escritório tem o processo;
 * - item declarado particular nunca é gravado como do escritório;
 * - processo que só está nos dados derivados (`derived`) tem o escopo apurado antes da decisão.
 *
 * O que está na lista de outra pessoa não muda a resposta a quem pede.
 */
export function mergeSuppressions({ current, nextProcesses, submitted, user, canManage = false, access = {}, derived = {} }) {
  const official = listOf(current);
  if (!Array.isArray(submitted)) return { list: official, refused: false, unresolved: false };
  const wanted = submitted.map(asRecord).map(item => ({ ...item, cnj: suppressionCnj(item) }));
  const sees = item => canSeeSuppression(item, user, access);
  const sameNumber = (request, item) => Boolean(request.cnj) && request.cnj === suppressionCnj(item);
  const isItem = (request, item) => Boolean(request.id && request.id === item.id) || (sameNumber(request, item) && request.scope === item.scope);
  const covers = (request, item) => isItem(request, item)
    || (sameNumber(request, item) && (!SCOPES.has(request.scope) || (!request.id && isMine(item, user))));
  let refused = false;
  let unresolved = false;
  const list = official.filter(item => {
    if (!sees(item) || wanted.some(request => covers(request, item))) return true;
    if (item.scope !== 'office' || canManage || ownerMatchesUser(item.deletedByUserId, user)) return false;
    refused = true;
    return true;
  });

  // Só lê publicações quando há número que o acervo desta gravação não resolve.
  let gathered = null;
  const evidence = () => { gathered ||= evidenceFor(new Set(wanted.map(request => request.cnj).filter(Boolean)), { current, derived, user }); return gathered; };
  const remaining = new Set(listed(nextProcesses).map(record => String(record.id || '')));
  const removedScopes = (cnj, repeated) => {
    const scopes = new Map();
    const collect = (records, office) => {
      for (const record of records) {
        if (remaining.has(String(record.id || '')) || numberOf(record) !== cnj) continue;
        if (record.scope !== 'private') { if (office) scopes.set('office', ''); } else if (ownerMatchesUser(ownerOf(record), user)) scopes.set('private', ownerOf(record));
      }
    };
    collect(listed(current?.processes), true);
    if (!scopes.size && repeated) return scopes;
    // Processo do escritório que ainda não chegou ao acervo não foi retirado por ninguém: só a administração o impede.
    if (listed(derived.processes).length) collect(evidence().processes, canManage);
    return scopes;
  };
  const userId = String(user?.id || user?.userId || user?.username || '');
  const stamp = (request, claim) => ({
    id: `desc-${randomBytes(8).toString('hex')}`,
    cnj: request.cnj,
    deletedAt: new Date().toISOString(),
    source: String(request.source || 'Descoberta judicial').slice(0, 160),
    reason: 'user-deleted',
    ...claim,
    ...(claim.scope === 'private' && request.deletedAt ? { requestedAt: String(request.deletedAt).slice(0, 40) } : {})
  });
  const office = { scope: 'office', deletedByUserId: userId };
  const own = { scope: 'private', privateOwnerUserId: userId };
  /** Escopo do item novo quando nenhum processo saiu do acervo com este pedido. */
  const claimWithoutRemoval = request => {
    if (request.scope === 'private') return own;
    if (request.scope !== 'office') return canManage ? { scope: 'restricted', restrictedToUserId: userId } : own;
    // A tela declara "do escritório" o que recebeu sem escopo; o número que só a pessoa acompanha é dela.
    if (evidence().onlyMine(request.cnj)) return own;
    return canManage ? office : null;
  };
  let added = 0;
  for (const request of wanted) {
    if (!request.cnj || added >= MAX_NEW_PER_SAVE) continue;
    const seen = list.filter(sees);
    if (seen.some(item => isItem(request, item))) continue;
    const declaredOwner = ownerOf(request);
    if (declaredOwner && !ownerMatchesUser(declaredOwner, user)) continue;
    const covering = seen.filter(item => covers(request, item));
    const repeated = covering.some(item => repeatsOwnItem(request, item, user));
    const scopes = removedScopes(request.cnj, repeated);
    if (!scopes.size && covering.length) {
      // Só o item particular da pessoa responde pelo número, e o pedido é para o escritório: não é o mesmo pedido.
      if (repeated || request.scope !== 'office' || covering.some(item => item.scope !== 'private')) continue;
      unresolved = true;
      if (!evidence().processes.some(record => numberOf(record) === request.cnj && record.scope !== 'private')) continue;
    } else if (!scopes.size) {
      // Aba da versão anterior reenvia a lista inteira. A data exata do item prova que ela já o tinha
      // recebido; sem isso o número é tratado como livre, para a resposta não dizer que alguém o excluiu.
      if (!SCOPES.has(request.scope) && request.deletedAt && official.some(item => sameNumber(request, item) && asRecord(item).deletedAt === request.deletedAt)) continue;
      unresolved = true;
    }
    const claims = [];
    if (scopes.size && request.scope !== 'private') {
      for (const [scope, owner] of scopes) {
        if (scopes.size > 1 && SCOPES.has(request.scope) && request.scope !== scope) continue;
        claims.push(scope === 'private' ? { scope, privateOwnerUserId: owner } : office);
      }
    } else {
      const claim = scopes.has('private') ? { scope: 'private', privateOwnerUserId: scopes.get('private') } : claimWithoutRemoval(request);
      if (claim) claims.push(claim);
      else refused = true;
    }
    for (const claim of claims) {
      if (list.some(known => sees(known) && known.scope === claim.scope && sameNumber(request, known))) continue;
      list.push(stamp(request, claim));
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

  const present = new Set((Array.isArray(state.processes) ? state.processes : [])
    .filter(record => record && !record.captureSuppressed && !record.deletedAt && byCnj.has(numberOf(record)))
    .map(record => `${numberOf(record)}|${collectionOf(record)}`));
  // Acompanhar o processo pelo número, depois da exclusão, é um pedido expresso para ele voltar.
  const requests = (Array.isArray(state.terms) ? state.terms : [])
    .filter(term => term && term.active !== false && isProcessMonitoringTerm(term))
    .map(term => ({ cnj: monitoringTermProcessDigits(term), collection: collectionOf(term), at: Date.parse(term.updatedAt || term.createdAt || '') }));

  // Publicações de cada número excluído, lidas uma vez só, no primeiro registro que precisar delas.
  let citations = null;
  const citedIn = cnj => {
    if (!citations) {
      citations = new Map([...byCnj.keys()].map(key => [key, []]));
      for (const collection of [state.intimations, publications]) {
        for (const item of listed(collection)) citations.get(citedNumber(item))?.push(item);
      }
    }
    return citations.get(cnj) || [];
  };
  // Acervos em que o registro entraria: o declarado e o que a leitura do estado vai lhe dar. Publicação
  // do escritório com o mesmo número leva para o escritório o processo descoberto em particular.
  const collectionsOf = (record, cnj) => {
    if (record.scope === 'office') return ['office'];
    const cited = citedIn(cnj);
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
