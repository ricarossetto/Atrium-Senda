/**
 * Gravação da tela: cliente e vínculo particular não entram em registro do escritório
 * (`specs/office-teams-access.md`, item 19).
 *
 * O vínculo com o contato ou o processo particular esconde o registro da equipe, e o nome mostra a ela o cliente
 * particular. Quem é dona do particular vê os dois acervos, e uma aba aberta antes de uma atualização ainda
 * mistura um com o outro. O servidor devolve só o campo recusado à versão gravada; o resto da gravação vale.
 *
 * O particular é procurado no que chega e no que está gravado: a mesma gravação pode excluí-lo e ainda trazer o nome
 * dele em outros registros.
 */
import { collectionKey, findLinkedProcess } from '../../js/core/office-scope.js';
import { buildContactIndex, buildProcessIndex } from './access-control.mjs';
import { monitoringTermsById, ownerMatchesUser, privateOwnerForRecord } from './monitoring-scope.mjs';
import { clientNameKey, readReservedClients } from './reserved-client.mjs';
import { officialFinder } from './same-record.mjs';

const COLLECTIONS = ['processes', 'tasks', 'intimations', 'communications', 'agenda', 'leads'];
const NAME_FIELDS = ['client', 'clientName'];
const CONTACT_FIELDS = ['contactId', 'clientContactId'];
const NUMBER_FIELDS = ['process', 'processNumber'];
const EVIDENCE_FIELDS = ['clientLinkProvenance', 'autoLinkedAt', 'autoLinkedBy'];

const list = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : []);
const digitsOf = value => String(value || '').replace(/\D/g, '');
const idOf = value => String(value ?? '').trim();
const ownerOf = record => (collectionKey(record) === 'office' ? '' : String(record.privateOwnerUserId || record.ownerUserId || '').trim());

/** A tarefa criada de uma publicação traz um cliente que não é o da publicação nem o do processo? Então alguém o digitou. */
export function informsOwnClient(task, publication, processes) {
  const name = clientNameKey(task.client);
  const process = findLinkedProcess(processes, { ...task, scope: publication.scope, privateOwnerUserId: publication.privateOwnerUserId });
  return Boolean(name) && ![publication.client, publication.clientName, process?.client].map(clientNameKey).includes(name);
}

/** Índices de um acervo: quem é dono de cada registro e quais clientes são particulares em cada número. */
function readScopes(state, user) {
  const processIndex = buildProcessIndex(state?.processes);
  const contactIndex = buildContactIndex(state?.contacts);
  const termsById = monitoringTermsById(list(state?.terms));
  const names = new Set();
  const byNumber = new Map();
  const own = new Map();
  const add = (index, number, name) => { if (number && name) { if (!index.has(number)) index.set(number, new Set()); index.get(number).add(name); } };
  const addAll = (record, numbers, texts) => {
    for (const name of texts.map(clientNameKey).filter(Boolean)) {
      names.add(name);
      for (const number of numbers) {
        add(byNumber, number, name);
        if (ownerMatchesUser(ownerOf(record), user)) add(own, number, name);
      }
    }
  };
  for (const process of list(state?.processes)) {
    if (!ownerOf(process)) continue;
    const contact = contactIndex.get(idOf(process.contactId));
    addAll(process, [digitsOf(process.number || process.cnj)], [process.client, contact && ownerOf(contact) ? contact.name : '']);
  }
  for (const contact of list(state?.contacts)) {
    if (ownerOf(contact)) addAll(contact, (Array.isArray(contact.relatedProcessNumbers) ? contact.relatedProcessNumbers : []).map(digitsOf), [contact.name]);
  }
  return {
    names, byNumber, own, processIndex, contactIndex,
    hiddenBy: record => privateOwnerForRecord(record, { termsById, processIndex, contactIndex })
  };
}

/** O cadastro particular a que o campo leva, se for de quem grava. Vale o que chega e, se ele saiu, o que está gravado. */
function ownTarget(field, value, [after, before], user) {
  const id = idOf(value);
  if (!id) return null;
  const find = scopes => (CONTACT_FIELDS.includes(field) ? scopes.contactIndex.get(id)
    : field === 'processId' ? scopes.processIndex.get(id)
      : scopes.processIndex.get(digitsOf(id)));
  const target = find(after) || find(before);
  return target && ownerMatchesUser(ownerOf(target), user) ? target : null;
}

/** Copia do registro gravado os campos informados; sem versão gravada, o texto fica vazio e o resto sai. */
function restore(record, official, fields) {
  for (const field of fields) {
    if (official?.[field] !== undefined) record[field] = official[field];
    else if (NAME_FIELDS.includes(field) && record[field] !== undefined) record[field] = '';
    else delete record[field];
  }
}

/**
 * Compara o que a tela enviou com o que está gravado. Devolve `state` e as coleções em que algo foi recusado
 * (`refused`). Só o particular de quem grava é recusado com aviso: dizer a outra pessoa que um nome é de um cliente
 * particular revelaria que ele existe. O vínculo com o particular de outra pessoa é barrado pela regra que já impede
 * gravar no acervo alheio.
 */
export function guardClientWrites(current, next, user, { now = new Date().toISOString(), collections = COLLECTIONS } = {}) {
  const refused = new Set();
  if (!next || typeof next !== 'object') return { state: next, refused: [] };
  const hasPrivate = [current, next].some(state => [...list(state?.processes), ...list(state?.contacts)].some(ownerOf));
  const before = hasPrivate ? readScopes(current, user) : null;
  const after = hasPrivate ? readScopes(next, user) : null;
  const reserved = hasPrivate ? readReservedClients(next) : null;
  /** É o cliente particular de quem grava nesse número, agora ou antes desta gravação? */
  const ownName = (number, key) => Boolean(key) && [after, before].some(scopes => scopes?.own.get(number)?.has(key));
  // Os processos são conferidos primeiro: o que foi recusado neles não prova nada nos outros registros.
  const checkedProcesses = new Map();
  const officeProcessOf = record => {
    const process = after.processIndex.get(idOf(record.processId)) || after.processIndex.get(digitsOf(record.process || record.processNumber));
    return process && !ownerOf(process) ? checkedProcesses.get(process) || process : null;
  };
  const numberOf = (record, name) => digitsOf(name === 'processes' ? record.number || record.cnj : record.process || record.processNumber) || digitsOf(officeProcessOf(record)?.number);
  /** O escritório prova que o cliente é dele: pelo próprio processo ou por contato ligado ao caso. */
  const proven = (collection, record, official, number, key) => {
    const process = collection === 'processes' ? null : officeProcessOf(record);
    return Boolean((process && clientNameKey(process.client) === key)
      || reserved.ownContact('office', number, key, { links: [official, process, collection === 'processes' ? record : null] }));
  };

  const guarded = (collection, record, official) => {
    const officialNames = new Set(NAME_FIELDS.map(field => clientNameKey(official?.[field])).filter(Boolean));
    const nameChanged = field => { const key = clientNameKey(record[field]); return Boolean(key) && !officialNames.has(key); };
    const linkChanged = field => idOf(record[field]) !== idOf(official?.[field]);
    const suspectLink = [...CONTACT_FIELDS, 'processId', ...(collection === 'processes' ? [] : NUMBER_FIELDS)]
      .filter(field => linkChanged(field) && ownTarget(field, record[field], [after, before], user));
    const suspectNames = NAME_FIELDS.filter(field => { const key = clientNameKey(record[field]); return key && (after.names.has(key) || before.names.has(key)); });
    if (!suspectLink.length && !suspectNames.length) return record;

    const number = numberOf(record, collection);
    // Registro que já estava oculto continua como está; o que deixa de estar não leva o nome particular para a equipe.
    if (official && before.hiddenBy(official)) {
      if (after.hiddenBy(record)) return record;
      const linked = [...CONTACT_FIELDS.map(field => before.contactIndex.get(idOf(official[field]))?.name), before.processIndex.get(idOf(official.processId))?.client].map(clientNameKey);
      const leaving = suspectNames.filter(field => {
        const key = clientNameKey(record[field]);
        return (linked.includes(key) || before.byNumber.get(number)?.has(key)) && !proven(collection, record, null, number, key);
      });
      if (!leaving.length) return record;
      const clean = { ...record };
      for (const field of leaving) clean[field] = '';
      return clean;
    }
    // O registro novo que a própria pessoa liga ao particular dela nasce particular.
    if (!official && after.hiddenBy(record)) return record;

    const out = { ...record };
    const linkedNames = new Set();
    for (const field of suspectLink) {
      const target = ownTarget(field, record[field], [after, before], user);
      linkedNames.add(clientNameKey(target.client)).add(clientNameKey(target.name));
    }
    if (suspectLink.length) {
      restore(out, official, [...suspectLink, ...(suspectLink.some(field => CONTACT_FIELDS.includes(field)) ? EVIDENCE_FIELDS : [])]);
      refused.add(collection);
    }
    for (const field of suspectNames) {
      const key = clientNameKey(record[field]);
      // No processo, o cliente digitado é a prova de que ele é do escritório; só sai o que veio com o vínculo recusado.
      const foreign = linkedNames.has(key) || (collection !== 'processes' && ownName(number, key));
      if (!foreign || !nameChanged(field) || proven(collection, out, official, number, key)) continue;
      restore(out, official, [field]);
      refused.add(collection);
    }
    return out;
  };

  /** Só o servidor grava `clientTypedAt`: a tela pede, e ele confere que uma pessoa trocou o cliente. */
  const stamped = (record, official) => {
    if (record.clientTypedAt === undefined && official?.clientTypedAt === undefined) return record;
    const { clientTypedAt: asked, ...rest } = record;
    const keys = NAME_FIELDS.map(field => clientNameKey(record[field]));
    if (!keys.some(Boolean) || collectionKey(record) !== 'office') return rest;
    if (NAME_FIELDS.every((field, index) => keys[index] === clientNameKey(official?.[field]))) return official?.clientTypedAt === undefined ? rest : { ...rest, clientTypedAt: official.clientTypedAt };
    if (!asked || asked === official?.clientTypedAt) return rest;
    const number = digitsOf(record.process || record.processNumber);
    return keys.some(key => ownName(number, key)) ? rest : { ...rest, clientTypedAt: now };
  };

  const state = { ...next };
  for (const collection of collections) {
    if (!Array.isArray(next[collection])) continue;
    const officialOf = officialFinder(current?.[collection]);
    state[collection] = next[collection].map(record => {
      if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
      const official = officialOf(record);
      const checked = !hasPrivate || record.captureSuppressed || collectionKey(record) !== 'office' ? record : guarded(collection, record, official);
      if (collection === 'processes' && checked !== record) checkedProcesses.set(record, checked);
      return stamped(checked, official);
    });
  }
  return { state, refused: [...refused] };
}
