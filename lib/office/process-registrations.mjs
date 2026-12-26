import { collectionKey } from '../../js/core/office-scope.js';

const digitsOf = value => String(value || '').replace(/\D/g, '');

/** Cadastros ativos por número. `add` inclui o processo criado durante a própria coleta. */
export function indexRegistrations(processes) {
  const byNumber = new Map();
  const add = process => {
    const cnj = digitsOf(process?.number || process?.cnj);
    if (!cnj || process.captureSuppressed) return;
    if (!byNumber.has(cnj)) byNumber.set(cnj, []);
    byNumber.get(cnj).push(process);
  };
  for (const process of Array.isArray(processes) ? processes : []) add(process);
  return { add, records: number => byNumber.get(digitsOf(number)) || [], of: number => groupByCollection(byNumber.get(digitsOf(number))) };
}

/**
 * Cadastros ativos de um número, um por acervo, o do escritório primeiro. O mesmo processo pode ter um
 * cadastro do escritório e um particular por pessoa (`specs/office-teams-access.md`): a coleta não pode
 * usar o primeiro da lista, cuja ordem muda a cada gravação.
 */
export function registrationsOf(processes, number) {
  return indexRegistrations(processes).of(number);
}

function groupByCollection(processes = []) {
  const byCollection = new Map();
  for (const process of processes) {
    const key = collectionKey(process);
    if (!byCollection.has(key)) byCollection.set(key, { key, scope: scopeOf(process), process });
  }
  return [...byCollection.values()].sort((left, right) => Number(right.key === 'office') - Number(left.key === 'office'));
}

/**
 * Cadastros a que uma publicação ou tarefa se refere: os do mesmo acervo, pelo vínculo ou pelo número. O do
 * outro acervo só responde quando o número não existe no próprio, para o sigilo nunca ficar sem resposta.
 * `keyOf` diz o acervo do registro e a ordem da lista não interfere.
 */
export function registrationsLinkedTo(processes, record, { keyOf = collectionKey } = {}) {
  const id = String(record?.processId || '').trim();
  const number = digitsOf(record?.process || record?.processNumber);
  const linked = (Array.isArray(processes) ? processes : [])
    .filter(process => process && ((id && String(process.id || '') === id) || (number && digitsOf(process.number || process.cnj) === number)));
  const key = keyOf(record);
  const own = linked.filter(process => collectionKey(process) === key);
  const active = list => list.filter(process => !process.captureSuppressed);
  return [active(own), own, active(linked), linked].find(list => list.length) || [];
}

/** Escopo e dono a gravar no registro que nasce no mesmo acervo de `record`; vazio no do escritório. */
export function scopeOf(record) {
  const key = collectionKey(record);
  return key === 'office' ? {} : { scope: 'private', privateOwnerUserId: key.slice('private:'.length) };
}

/** O que o registro coletado de um acervo particular leva: escopo, dono e o próprio cadastro. */
export function linkToRegistration({ scope, process }) {
  return scope.scope ? { ...scope, ...(process?.id ? { processId: process.id } : {}) } : {};
}

/** Contato que o acervo pode usar: o do escritório, que a equipe já vê, ou o do próprio dono. */
export function reachesContact(key, contact) {
  const owner = collectionKey(contact);
  return owner === 'office' || owner === key;
}

/**
 * De quem é o item que o portal informou sobre um número: do escritório, se ele tem o processo ou se
 * ninguém tem; senão, de cada pessoa que o tem como particular. `alreadyHas` diz se o particular já
 * recebeu este item antes: ele continua atualizado mesmo depois que o escritório cadastra o processo.
 */
export function collectionTargets(registrations, alreadyHas) {
  if (!registrations.length) return [{ key: 'office', scope: {}, process: null }];
  if (registrations[0].key === 'office') return registrations.filter(registration => registration.key === 'office' || alreadyHas(registration));
  return registrations.map((registration, index) => ({ ...registration, adopts: index === 0 }));
}

/**
 * Registros coletados (intimações ou tarefas) por identidade e acervo. O escritório usa a identidade da
 * fonte; o particular leva o dono no fim, como no DJEN. `linkOf` é outra identidade aceita na procura.
 */
export function indexCollected(records, linkOf = () => '') {
  const byIdentity = new Map();
  const add = record => {
    if (!record || record.captureSuppressed) return;
    for (const identity of new Set([record.id, record.externalId, linkOf(record)].filter(Boolean).map(String))) {
      if (!byIdentity.has(identity)) byIdentity.set(identity, []);
      byIdentity.get(identity).push(record);
    }
  };
  for (const record of Array.isArray(records) ? records : []) add(record);

  const find = (baseId, registration, { link = '' } = {}) => {
    const { key, adopts, process } = registration;
    const ownId = `${baseId}:${key}`;
    const named = [baseId, ownId, link].filter(Boolean).flatMap(identity => byIdentity.get(identity) || []);
    const existing = named.find(record => collectionKey(record) === key || record.id === ownId)
      // Sem processo do escritório, só o dono do particular enxergava o registro sem escopo: fica com ele.
      || (adopts ? named.find(record => collectionKey(record) === 'office' && digitsOf(record.process || record.processNumber) === digitsOf(process.number || process.cnj)) : null)
      || null;
    if (existing) return { existing, id: [baseId, ownId].find(id => id === existing.externalId || id === existing.id) || existing.externalId || existing.id };
    // A identidade da fonte que já está com outro acervo não se repete.
    return { existing: null, id: key === 'office' && !(byIdentity.get(baseId) || []).length ? baseId : ownId };
  };
  return { add, find };
}
