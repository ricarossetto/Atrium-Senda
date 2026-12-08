/**
 * Partição do estado para a coleta por identidade particular
 * (specs/judicial-identities.md, J2, invariantes 1 e 2).
 *
 * A varredura de uma identidade particular trabalha sobre uma visão que contém só
 * os registros privados do dono. Ao gravar, o acervo do escritório e o escopo
 * privado de outros membros voltam exatamente como foram lidos: a coleta privada
 * nunca altera nem rebaixa registro do escritório. Registros novos ganham
 * `scope: private` e o dono. Registro novo de CNJ que já pertence ao escritório é
 * descartado (o escritório vence), na mesma regra da captura privada do DJEN.
 */
import { ownerMatchesUser } from '../office/monitoring-scope.mjs';

export const PARTITIONED_COLLECTIONS = Object.freeze([
  'processes', 'intimations', 'communications', 'tasks', 'agenda', 'contacts', 'documents', 'events', 'leads'
]);

const digits = value => String(value || '').replace(/\D/g, '');

function recordKey(record) {
  if (!record || typeof record !== 'object') return '';
  return String(record.id || record.externalId || '');
}

function recordProcessDigits(record) {
  for (const value of [record?.number, record?.cnj, record?.processNumber, record?.process, record?.externalId]) {
    const found = digits(value);
    if (found.length === 20) return found;
  }
  return '';
}

function isOwnPrivate(record, owner) {
  return record?.scope === 'private' && ownerMatchesUser(record.privateOwnerUserId || record.ownerUserId, owner);
}

/** Divide o estado: visão do dono e o restante, guardado para a gravação. */
export function splitStateForPrivateIdentity(state = {}, ownerUserId) {
  const owner = { id: String(ownerUserId || '') };
  if (!owner.id) throw Object.assign(new Error('Coleta particular sem dono definido.'), { code: 'IDENTITY_OWNER_REQUIRED' });
  const view = { ...state };
  const kept = {};
  const viewIds = {};
  for (const name of PARTITIONED_COLLECTIONS) {
    const list = Array.isArray(state[name]) ? state[name] : [];
    view[name] = list.filter(record => isOwnPrivate(record, owner));
    kept[name] = list.filter(record => !isOwnPrivate(record, owner));
    viewIds[name] = new Set(view[name].map(recordKey).filter(Boolean));
  }
  const officeProcessDigits = new Set(
    [...kept.processes, ...kept.intimations, ...kept.communications]
      .filter(record => record?.scope !== 'private' && !record?.captureSuppressed)
      .map(recordProcessDigits)
      .filter(Boolean)
  );
  return { view, kept, viewIds, officeProcessDigits, owner: owner.id };
}

/**
 * Junta o resultado da varredura com o restante do estado lido. Campos fora das
 * coleções particionadas (configurações, fontes, auditoria) voltam como foram lidos.
 */
export function mergePrivateIdentityState(originalState = {}, sweptState = {}, partition) {
  const merged = { ...originalState };
  const dropped = {};
  for (const name of PARTITIONED_COLLECTIONS) {
    const swept = Array.isArray(sweptState[name]) ? sweptState[name] : [];
    const kept = partition.kept[name] || [];
    const own = [];
    let droppedCount = 0;
    for (const record of swept) {
      if (!record || typeof record !== 'object') continue;
      const isNew = !partition.viewIds[name].has(recordKey(record));
      const processDigits = recordProcessDigits(record);
      if (isNew && processDigits && partition.officeProcessDigits.has(processDigits)) {
        droppedCount += 1;
        continue;
      }
      own.push({ ...record, scope: 'private', privateOwnerUserId: partition.owner });
    }
    if (droppedCount) dropped[name] = droppedCount;
    merged[name] = [...own, ...kept];
  }
  return { state: merged, dropped };
}

/**
 * Envolve a leitura e a gravação oficiais do estado para a varredura particular.
 * A gravação usa a mesma revisão da leitura correspondente: edição concorrente
 * continua produzindo conflito real, sem adotar revisão mais nova.
 */
export function createPrivateIdentityStateAccess({ readStateEnvelope, saveState, ownerUserId }) {
  if (typeof readStateEnvelope !== 'function' || typeof saveState !== 'function') {
    throw Object.assign(new Error('Estado oficial do escritório é obrigatório para a coleta particular.'), { code: 'EPROC_WORKSPACE_STATE_REQUIRED' });
  }
  const reads = new Map();
  let lastPartition = null;
  return {
    get officeProcessDigits() {
      return lastPartition?.officeProcessDigits || new Set();
    },
    async readStateEnvelope() {
      const envelope = await readStateEnvelope();
      const original = envelope?.state || {};
      const partition = splitStateForPrivateIdentity(original, ownerUserId);
      lastPartition = partition;
      reads.set(envelope?.revision ?? null, { original, partition });
      return { ...envelope, state: partition.view };
    },
    async saveState(state, expectedRevision) {
      let entry = reads.get(expectedRevision ?? null);
      if (!entry) {
        const envelope = await readStateEnvelope();
        const original = envelope?.state || {};
        entry = { original, partition: splitStateForPrivateIdentity(original, ownerUserId) };
      }
      const { state: merged } = mergePrivateIdentityState(entry.original, state, entry.partition);
      return await saveState(merged, expectedRevision);
    }
  };
}
