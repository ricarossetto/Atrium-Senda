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
import { officeFirstById } from './same-record.mjs';
import { withoutClientName } from './title-client.mjs';

// Publicações antes das tarefas, que costumam repetir o cliente delas.
const PUBLICATIONS = new Set(['intimations', 'communications']);
const LINKED_COLLECTIONS = [...PUBLICATIONS, 'tasks', 'agenda', 'documents'];
const NAME_FIELDS = ['client', 'clientName'];
const CONTACT_FIELDS = ['contactId', 'clientContactId'];

const list = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
const digitsOf = value => String(value || '').replace(/\D/g, '');
const idOf = value => String(value || '').trim();
/** Nome comparável de um cliente; vazio quando o texto não identifica ninguém. */
export const clientNameKey = value => (isKnownClientName(value) && !isGenericClientName(value) ? normalizeContactName(value) : '');
const nameOf = clientNameKey;

const partiesOf = process => [process.author, process.opposingParty, process.defendant,
  ...[process.judicialParties, process.structuredParties].flatMap(list).map(party => party.name)];

/** `digitsOf` que não refaz a conta de um texto repetido: a coleta do DataJud passa pelo acervo uma vez por número. */
function digitsReader() {
  const known = new Map();
  return value => {
    let digits = known.get(value);
    if (digits === undefined) known.set(value, digits = digitsOf(value));
    return digits;
  };
}

/** O nome de cada cadastro é normalizado uma vez, mesmo que a coleta leia o acervo de novo a cada número. */
const knownNames = new WeakMap();
function recordName(record, text) {
  const known = knownNames.get(record);
  if (known?.text === text) return known.name;
  const name = nameOf(text);
  knownNames.set(record, { text, name });
  return name;
}

function lazy(build) {
  let value;
  return () => (value ??= build());
}

const push = (index, key, value) => { const found = index.get(key); if (found) found.push(value); else index.set(key, [value]); };
const linkedProcessId = record => idOf(record.processId) || (record.ownerType === 'process' ? idOf(record.ownerId) : '');
const relatedTo = (contact, number) => (Array.isArray(contact.relatedProcessNumbers) ? contact.relatedProcessNumbers : []).some(value => digitsOf(value) === number);

/**
 * Contatos e processos do acervo, com os clientes particulares indexados por nome e por número. Cada índice é montado
 * na primeira consulta e vale para a coleta inteira; registro nenhum percorre a lista de contatos.
 */
export function readReservedClients({ contacts: contactList, processes: processList } = {}) {
  const contacts = list(contactList);
  const processes = list(processList);
  const contactIndex = lazy(() => officeFirstById(contacts));
  const processIndex = lazy(() => officeFirstById(processes));
  const contactById = id => (id ? contactIndex().get(id) : undefined);
  const processById = id => (id ? processIndex().get(id) : undefined);
  const contactsByName = lazy(() => {
    const index = new Map();
    for (const contact of contacts) if (!contact.captureSuppressed) push(index, recordName(contact, contact.name), contact);
    return index;
  });
  // Nome e número → acervos particulares. O contato vale pelos números a que está ligado; o processo, também o que o dono excluiu.
  const particular = lazy(() => {
    const byName = new Map();
    const byNumber = new Map();
    const namesAt = new Map();
    const add = (record, text, numbers) => {
      const key = collectionKey(record);
      const name = key === 'office' ? '' : recordName(record, text);
      if (!name) return;
      push(byName, name, key);
      for (const number of numbers) {
        if (!number) continue;
        push(byNumber, `${number}|${name}`, key);
        push(namesAt, number, { key, name, text: String(text) });
      }
    };
    for (const process of processes) add(process, process.client, [digitsOf(process.number || process.cnj)]);
    for (const contact of contacts) add(contact, contact.name, new Set((Array.isArray(contact.relatedProcessNumbers) ? contact.relatedProcessNumbers : []).map(digitsOf)));
    return { byName, byNumber, namesAt };
  });
  const outside = (owners, key) => (owners || []).filter(owner => owner !== key);
  /** Acervos particulares, fora o de `key`, que têm esse cliente em qualquer processo. */
  const ownersOf = (key, name) => outside(particular().byName.get(name), key);
  /** O mesmo, só com os cadastros e contatos ligados ao número. */
  const ownersAt = (key, number, name) => outside(particular().byNumber.get(`${number}|${name}`), key);
  /** Os clientes particulares de outras pessoas nesse número, como foram escritos. */
  const namesAt = (key, number) => (particular().namesAt.get(number) || []).filter(item => item.key !== key);
  /** Contatos e processo do registro que pertencem ao acervo de outra pessoa. */
  const contactsOf = record => CONTACT_FIELDS.map(field => contactById(idOf(record[field]))).filter(contact => contact && !reachesContact(collectionKey(record), contact));
  const processOf = record => {
    const process = processById(idOf(record.processId));
    return process && !reachesContact(collectionKey(record), process) ? process : null;
  };
  /**
   * Contato do próprio acervo que prova que o nome é dele. Se o nome for igual ao de um cliente particular, o contato
   * precisa estar ligado ao número, ao próprio registro ou ao processo do acervo (`links`).
   */
  const ownContact = (key, number, name, { foreign = true, links = [] } = {}) => {
    const linked = new Set(links.flatMap(record => CONTACT_FIELDS.map(field => idOf(record?.[field]))).filter(Boolean));
    return (contactsByName().get(name) || []).find(contact => reachesContact(key, contact) && (!foreign || linked.has(idOf(contact.id)) || relatedTo(contact, number)));
  };
  return { contacts, processes, contactById, processById, ownersOf, ownersAt, namesAt, contactsOf, processOf, ownContact };
}

/** Diz se o registro ainda aponta para o contato particular de outra pessoa: o cliente dele não pode ser copiado. */
export function pointsToReservedContact(state, record) {
  const linked = new Set(CONTACT_FIELDS.map(field => idOf(record?.[field])).filter(Boolean));
  if (!linked.size) return false;
  // Com o mesmo `id` nos dois acervos, responde o do escritório, como na leitura.
  const found = officeFirstById((Array.isArray(state?.contacts) ? state.contacts : []).filter(contact => contact && linked.has(idOf(contact.id))));
  return [...found.values()].some(contact => !reachesContact(collectionKey(record), contact));
}

/**
 * O registro nasceu na coleta? A identidade da tarefa coletada começa por `task:`. A criada por pessoa a partir de uma
 * publicação também cita a publicação, e a coleta que a adota copia nela a própria identidade ou grava a da fonte.
 */
function isCollected(collection, record) {
  const id = idOf(record.id);
  const externalId = idOf(record.externalId);
  if (!externalId || /^(?:task|int|agenda|doc)-/.test(id)) return id.startsWith('task:');
  return collection !== 'tasks' || id.startsWith('task:') || (externalId !== id && !externalId.startsWith('task:'));
}

/**
 * O contato veio do vínculo automático por nome (`applyContactAutoLinks`)? Ele só repete o nome que já estava no
 * registro: se o nome entrou errado, o contato homônimo não prova que ele é do escritório.
 */
const linkedByName = record => Boolean(record.autoLinkedAt) && /\(nome\)/.test(String(record.autoLinkedBy || ''));

/** O que muda em um registro ligado ao acervo de outra pessoa; `null` quando nada muda. `undefined` remove o campo. */
function releaseLinked(record, number, reserved, { own = null, ownClient = '', proven = () => false } = {}) {
  const key = collectionKey(record);
  const contacts = reserved.contactsOf(record);
  const process = reserved.processOf(record);
  const missing = CONTACT_FIELDS.filter(field => idOf(record[field]) && !reserved.contactById(idOf(record[field])));
  // O contato apagado já não esconde o registro: vale o nome que o cadastro particular do número ainda tem.
  const orphan = missing.length > 0 && NAME_FIELDS.some(field => reserved.ownersAt(key, number, nameOf(record[field])).length > 0);
  if (!contacts.length && !process && !orphan) return null;

  const linkedNames = new Set([...contacts.map(item => item.name), process?.client].map(nameOf));
  const isForeign = name => linkedNames.has(name) || reserved.ownersOf(key, name).length > 0;
  const patch = {};
  let confirmed = null;
  for (const field of NAME_FIELDS) {
    const name = nameOf(record[field]);
    if (!name) continue;
    const contact = reserved.ownContact(key, number, name, { foreign: isForeign(name), links: [record, own] });
    if (contact) confirmed = contact;
    // Com o contato apagado e sem outro vínculo, nada mais aponta para o particular: fica o nome digitado ou comprovado.
    else if (name === ownClient || (!contacts.length && !process && proven(name))) continue;
    else if (isForeign(name)) patch[field] = '';
    else return null;
  }
  for (const field of CONTACT_FIELDS) {
    if (missing.includes(field) ? orphan : contacts.some(item => idOf(item.id) === idOf(record[field]))) patch[field] = confirmed?.id || '';
  }
  for (const field of ['clientLinkProvenance', 'autoLinkedAt', 'autoLinkedBy']) if (record[field] !== undefined) patch[field] = undefined;
  if (NAME_FIELDS.some(field => patch[field] === '') && record.clientTypedAt !== undefined) patch.clientTypedAt = undefined;
  if (process) patch.processId = own?.id;
  // A varredura do eproc monta o título do processo com o nome do cliente.
  const prefix = patch.client === '' ? `${String(record.client).trim()} — ` : '';
  if (prefix && String(record.title || '').startsWith(prefix)) patch.title = record.title.slice(prefix.length);
  return patch;
}

/**
 * Registro sem vínculo particular que só repete um nome. Sai o que veio de registro ligado ao particular e reparado
 * agora, ou de publicação coletada que o perdeu agora (`removed`), e, no que a coleta criou, também o do cadastro
 * particular do mesmo número. Fica o cliente que o escritório prova ser dele (`proven`): por contato, pelo cliente do
 * processo ou porque uma pessoa digitou.
 */
function releaseCopied(collection, record, number, reserved, { ownClient, removed, proven }) {
  const key = collectionKey(record);
  const patch = {};
  for (const field of NAME_FIELDS) {
    const name = nameOf(record[field]);
    if (!name || name === ownClient || proven(name)) continue;
    if (removed(name) || (isCollected(collection, record) && reserved.ownersAt(key, number, name).length)) patch[field] = '';
  }
  if (!Object.keys(patch).length) return null;
  // O contato que só foi ligado por causa desse nome sai com ele.
  if (linkedByName(record)) {
    const names = new Set(Object.keys(patch).map(field => nameOf(record[field])));
    for (const field of CONTACT_FIELDS) if (names.has(nameOf(reserved.contactById(idOf(record[field]))?.name))) patch[field] = '';
    Object.assign(patch, { autoLinkedAt: undefined, autoLinkedBy: undefined });
  }
  return patch;
}

/**
 * Mudanças que retiram dos cadastros dos números informados, e dos registros ligados a eles, o cliente e o
 * contato particulares de outra pessoa. Devolve um mapa de registro para os campos que mudam.
 */
export function planReservedClientRelease(state, numbers) {
  const wanted = new Set([...numbers].map(digitsOf).filter(Boolean));
  const plan = new Map();
  if (!wanted.size || ![...list(state?.contacts), ...list(state?.processes)].some(record => collectionKey(record) !== 'office')) return plan;
  const reserved = readReservedClients(state);
  const own = new Map();
  const removedAt = new Set();
  const registered = new Set();
  const titled = [];
  const numberOf = digitsReader();
  for (const process of reserved.processes) {
    const number = numberOf(process.number || process.cnj);
    if (!wanted.has(number) || process.captureSuppressed) continue;
    registered.add(number);
    // O processo nunca é comparado com o próprio cliente, que pode ser justamente o nome que entrou errado.
    const patch = releaseLinked(process, number, reserved, { proven: () => Boolean(process.clientTypedAt) });
    if (patch) plan.set(process, patch);
    // O nome que sai do cliente sai também do título, onde quer que esteja (`withoutClientName`).
    titled.push({ process, number, key: collectionKey(process), names: NAME_FIELDS.filter(field => patch?.[field] === '').map(field => ({ name: nameOf(process[field]), text: process[field] })) });
    const id = `${collectionKey(process)}|${number}`;
    if (patch?.client === '') removedAt.add(`${id}|${nameOf(process.client)}`);
    if (!own.has(id)) own.set(id, { process });
  }
  const cited = [];
  const provenAt = new Set();
  for (const collection of LINKED_COLLECTIONS) {
    for (const record of list(state?.[collection])) {
      // Sem número gravado, vale o do processo a que o registro está ligado.
      const number = numberOf(record.process || record.processNumber || record.number) || numberOf(reserved.processById(linkedProcessId(record))?.number);
      if (!wanted.has(number) || record.captureSuppressed) continue;
      const key = collectionKey(record);
      const entry = own.get(`${key}|${number}`) || null;
      // O número só existe como particular: o registro continua oculto e fica com o dono.
      if (!entry && registered.has(number)) continue;
      cited.push({ collection, record, number, key, entry });
      // O nome que uma pessoa digitou no registro do escritório (`clientTypedAt`, gravado pelo servidor) é dele.
      if (record.clientTypedAt && !reserved.contactsOf(record).length && !reserved.processOf(record)) {
        for (const field of NAME_FIELDS) if (nameOf(record[field])) provenAt.add(`${key}|${number}|${nameOf(record[field])}`);
      }
      // O contato do escritório em um registro do número vale para os outros que repetem o nome.
      if (!linkedByName(record)) for (const field of CONTACT_FIELDS) {
        const contact = reserved.contactById(idOf(record[field]));
        const name = contact && reachesContact(key, contact) ? recordName(contact, contact.name) : '';
        if (name && NAME_FIELDS.some(item => nameOf(record[item]) === name)) provenAt.add(`${key}|${number}|${name}`);
      }
    }
  }
  const release = (item, read) => {
    const { record, number, key, entry } = item;
    const process = entry?.process || null;
    entry && (entry.client ??= clientAfterRepair(process, plan.get(process), reserved));
    const patch = read({
      own: process, ownClient: entry?.client || '', removed: name => removedAt.has(`${key}|${number}|${name}`),
      proven: name => provenAt.has(`${key}|${number}|${name}`) || Boolean(reserved.ownContact(key, number, name, { links: [linkedByName(record) ? null : record, process] }))
    });
    if (patch) plan.set(record, patch);
    return NAME_FIELDS.filter(field => patch?.[field] === '').map(field => `${key}|${number}|${nameOf(record[field])}`);
  };
  // Primeiro os vínculos, em todas as coleções; só depois os nomes repetidos: a ordem da lista não muda o resultado.
  for (const item of cited) for (const name of release(item, options => releaseLinked(item.record, item.number, reserved, options))) removedAt.add(name);
  const copies = cited.filter(item => !plan.has(item.record));
  const releaseCopy = item => release(item, options => releaseCopied(item.collection, item.record, item.number, reserved, options));
  // A tela antiga copiava o mesmo nome para a publicação e para a tarefa: o que sai agora da publicação que a coleta criou
  // sai também da tarefa e do compromisso que uma pessoa criou, salvo se ela o digitou.
  const isCollectedPublication = item => PUBLICATIONS.has(item.collection) && isCollected(item.collection, item.record);
  for (const name of copies.filter(isCollectedPublication).flatMap(releaseCopy)) removedAt.add(name);
  for (const item of copies) if (!isCollectedPublication(item)) releaseCopy(item);
  for (const { process, number, key, names } of titled) {
    const patch = plan.get(process);
    const repaired = { ...process, ...patch };
    // Enquanto o processo aponta para o particular, a equipe não o vê e nada nele muda.
    if (!String(repaired.title || '') || reserved.contactsOf(repaired).length || reserved.processOf(repaired)) continue;
    // Fica o nome do cliente do próprio processo e o de quem consta como parte dele, que a equipe já lê no cadastro.
    const kept = new Set([repaired.client, repaired.clientName, ...partiesOf(repaired)].map(nameOf));
    const removed = new Set(names.map(item => item.name));
    let title = repaired.title;
    for (const { name, text } of [...names, ...reserved.namesAt(key, number)].toSorted((a, b) => b.name.length - a.name.length)) {
      if (!removed.has(name) && (kept.has(name) || provenAt.has(`${key}|${number}|${name}`) || reserved.ownContact(key, number, name, { links: [process] }))) continue;
      title = withoutClientName(title, text);
    }
    if (title !== repaired.title) plan.set(process, { ...patch, title: title || String(process.actionClass || process.className || '').trim() || 'Processo judicial' });
  }
  return plan;
}

/** Cliente do processo do acervo depois do reparo; vazio enquanto ele aponta para o contato particular. */
function clientAfterRepair(process, patch, reserved) {
  const repaired = { ...process, ...patch };
  return reserved.contactsOf(repaired).length ? '' : nameOf(repaired.client);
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
