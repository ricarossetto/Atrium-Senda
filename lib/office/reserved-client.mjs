/**
 * Reparo dos registros que versões anteriores ligaram ao cliente particular de alguém
 * (`specs/office-teams-access.md`).
 *
 * O vínculo com o contato particular é o que esconde o registro da equipe: tirar só o vínculo deixa o nome à
 * vista. Por isso o nome, o trecho da publicação que o justificou e o vínculo saem juntos. Se não der para dizer
 * de onde veio o nome, nada muda e o registro continua oculto.
 */
import { isKnownClientName } from '../../js/core/client-reconciliation.js';
import { collectionKey } from '../../js/core/office-scope.js';
import { isGenericClientName, normalizeContactName } from '../contacts/auto-link.mjs';
import { reachesContact } from './process-registrations.mjs';

// Publicações antes das tarefas, que costumam repetir o cliente delas.
const LINKED_COLLECTIONS = ['intimations', 'communications', 'tasks', 'agenda', 'documents'];
const NAME_FIELDS = ['client', 'clientName'];
const CONTACT_FIELDS = ['contactId', 'clientContactId'];

const list = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
const digitsOf = value => String(value || '').replace(/\D/g, '');
const idOf = value => String(value || '').trim();
const nameOf = value => (isKnownClientName(value) && !isGenericClientName(value) ? normalizeContactName(value) : '');

/** `digitsOf` que não refaz a conta de um texto repetido: a coleta do DataJud passa pelo acervo uma vez por número. */
function digitsReader() {
  const known = new Map();
  return value => {
    let digits = known.get(value);
    if (digits === undefined) known.set(value, digits = digitsOf(value));
    return digits;
  };
}

/** Índice por identificador, montado só se algum registro precisar dele. */
function lazyById(records) {
  let index = null;
  return id => (id ? (index ??= new Map(records.filter(item => item.id).map(item => [idOf(item.id), item]))).get(id) : undefined);
}

const relatedTo = (contact, number) => (contact.relatedProcessNumbers || []).some(value => digitsOf(value) === number);

/** Contatos e processos que não são do acervo de cada registro, lidos uma vez por coleta. */
function readReserved(state) {
  const contacts = list(state?.contacts);
  const processes = list(state?.processes);
  const contactById = lazyById(contacts);
  const processById = lazyById(processes);
  const cache = new Map();
  const cached = (id, read) => {
    if (!cache.has(id)) cache.set(id, new Set(read().map(nameOf).filter(Boolean)));
    return cache.get(id);
  };
  const others = key => record => !reachesContact(key, record);
  /** Nome de qualquer cliente particular que não é do acervo `key`. */
  const isReserved = (key, name) => cached(key, () => [...contacts.filter(others(key)).map(item => item.name), ...processes.filter(others(key)).map(item => item.client)]).has(name);
  /** Clientes particulares do número: dos cadastros, inclusive os que o dono excluiu, e dos contatos ligados a ele. */
  const registeredNames = (key, number) => cached(`${key}|${number}`, () => [
    ...processes.filter(item => digitsOf(item.number || item.cnj) === number && others(key)(item)).map(item => item.client),
    ...contacts.filter(item => others(key)(item) && relatedTo(item, number)).map(item => item.name)
  ]);
  const contactsOf = record => CONTACT_FIELDS.map(field => contactById(idOf(record[field]))).filter(contact => contact && !reachesContact(collectionKey(record), contact));
  const processOf = record => {
    const process = processById(idOf(record.processId));
    return process && !reachesContact(collectionKey(record), process) ? process : null;
  };
  return { contacts, processes, contactById, isReserved, registeredNames, contactsOf, processOf };
}

/** Diz se o registro ainda aponta para o contato particular de outra pessoa: o cliente dele não pode ser copiado. */
export function pointsToReservedContact(state, record) {
  const linked = new Set(CONTACT_FIELDS.map(field => idOf(record?.[field])).filter(Boolean));
  return linked.size > 0 && (Array.isArray(state?.contacts) ? state.contacts : [])
    .some(contact => contact && linked.has(idOf(contact.id)) && !reachesContact(collectionKey(record), contact));
}

/** O que muda em um registro ligado ao acervo de outra pessoa; `null` quando nada muda. `undefined` remove o campo. */
function releaseLinked(record, number, reserved, { own = null, ownClient = '' } = {}) {
  const key = collectionKey(record);
  const contacts = reserved.contactsOf(record);
  const process = reserved.processOf(record);
  const missing = CONTACT_FIELDS.filter(field => idOf(record[field]) && !reserved.contactById(idOf(record[field])));
  // O contato apagado já não esconde o registro: vale o nome que o cadastro particular do número ainda tem.
  const orphan = missing.length > 0 && NAME_FIELDS.some(field => reserved.registeredNames(key, number).has(nameOf(record[field])));
  if (!contacts.length && !process && !orphan) return null;

  const linkedNames = new Set([...contacts.map(item => item.name), process?.client].map(nameOf));
  const isForeign = name => linkedNames.has(name) || reserved.isReserved(key, name);
  // O contato do próprio acervo prova que o nome também é dele; se o nome for igual ao de um cliente particular,
  // só quando esse contato já está ligado a este número.
  const ownContact = name => reserved.contacts.find(item => reachesContact(key, item) && !item.captureSuppressed && nameOf(item.name) === name
    && (!isForeign(name) || relatedTo(item, number)));
  const patch = {};
  let confirmed = null;
  for (const field of NAME_FIELDS) {
    const name = nameOf(record[field]);
    if (!name) continue;
    const contact = ownContact(name);
    if (contact) confirmed = contact;
    else if (name === ownClient) continue;
    else if (isForeign(name)) patch[field] = '';
    else return null;
  }
  for (const field of CONTACT_FIELDS) {
    if (missing.includes(field) ? orphan : contacts.some(item => idOf(item.id) === idOf(record[field]))) patch[field] = confirmed?.id || '';
  }
  for (const field of ['clientLinkProvenance', 'autoLinkedAt', 'autoLinkedBy']) if (record[field] !== undefined) patch[field] = undefined;
  if (process) patch.processId = own?.id;
  // A varredura do eproc monta o título do processo com o nome do cliente.
  const prefix = patch.client === '' ? `${String(record.client).trim()} — ` : '';
  if (prefix && String(record.title || '').startsWith(prefix)) patch.title = record.title.slice(prefix.length);
  return patch;
}

/**
 * Registro sem vínculo que só repete um nome: sai o que veio do processo ou da publicação reparados agora e, no que
 * a coleta criou, também o do cadastro particular do mesmo número. O nome digitado por pessoa em outra situação fica.
 */
function releaseCopied(record, number, reserved, { ownClient, removed }) {
  const collected = Boolean(record.externalId || record.sourceIntimationId);
  const patch = {};
  for (const field of NAME_FIELDS) {
    const name = nameOf(record[field]);
    if (name && name !== ownClient && (removed.has(name) || (collected && reserved.registeredNames(collectionKey(record), number).has(name)))) patch[field] = '';
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * Mudanças que retiram dos cadastros dos números informados, e dos registros ligados a eles, o cliente e o
 * contato particulares de outra pessoa. Devolve um mapa de registro para os campos que mudam.
 */
export function planReservedClientRelease(state, numbers) {
  const wanted = new Set([...numbers].map(digitsOf).filter(Boolean));
  const plan = new Map();
  if (!wanted.size || ![...list(state?.contacts), ...list(state?.processes)].some(record => collectionKey(record) !== 'office')) return plan;
  const reserved = readReserved(state);
  const own = new Map();
  const registered = new Set();
  const numberOf = digitsReader();
  for (const process of reserved.processes) {
    const number = numberOf(process.number || process.cnj);
    if (!wanted.has(number) || process.captureSuppressed) continue;
    registered.add(number);
    // O processo nunca é comparado com o próprio cliente, que pode ser justamente o nome que entrou errado.
    const patch = releaseLinked(process, number, reserved);
    if (patch) plan.set(process, patch);
    const id = `${collectionKey(process)}|${number}`;
    const entry = own.get(id) || { process, removed: new Set() };
    if (patch?.client === '') entry.removed.add(nameOf(process.client));
    own.set(id, entry);
  }
  for (const collection of LINKED_COLLECTIONS) {
    for (const record of list(state?.[collection])) {
      const number = numberOf(record.process || record.processNumber || record.number);
      if (!wanted.has(number) || record.captureSuppressed) continue;
      const entry = own.get(`${collectionKey(record)}|${number}`);
      // O número só existe como particular: o registro continua oculto e fica com o dono.
      if (!entry && registered.has(number)) continue;
      const process = entry?.process || null;
      const repaired = process && { ...process, ...plan.get(process) };
      const ownClient = repaired && !reserved.contactsOf(repaired).length ? nameOf(repaired.client) : '';
      const patch = releaseLinked(record, number, reserved, { own: process, ownClient })
        || releaseCopied(record, number, reserved, { ownClient, removed: entry?.removed || new Set() });
      if (!patch) continue;
      plan.set(record, patch);
      for (const field of NAME_FIELDS) if (patch[field] === '') entry?.removed.add(nameOf(record[field]));
    }
  }
  return plan;
}

/** Aplica no registro os campos de `patch`; `undefined` remove o campo. */
export function applyRelease(record, patch) {
  for (const [field, value] of Object.entries(patch || {})) {
    if (value === undefined) delete record[field];
    else record[field] = value;
  }
  return record;
}

/** Repara no próprio estado; para as coletas que alteram os registros no lugar. */
export function releaseReservedClients(state, numbers) {
  const plan = planReservedClientRelease(state, numbers);
  for (const [record, patch] of plan) applyRelease(record, patch);
  return plan.size;
}

/** Repara em uma cópia dos registros afetados; os demais continuam os mesmos objetos. */
export function withoutReservedClients(state, numbers) {
  const plan = planReservedClientRelease(state, numbers);
  if (!plan.size) return state;
  const next = { ...state };
  for (const name of ['processes', ...LINKED_COLLECTIONS]) {
    if (Array.isArray(state[name])) next[name] = state[name].map(record => (plan.has(record) ? applyRelease({ ...record }, plan.get(record)) : record));
  }
  return next;
}
