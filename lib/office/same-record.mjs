import { collectionKey, recordKey } from '../../js/core/office-scope.js';

export { recordKey };

const idOf = record => String(record?.id ?? '').trim();

/**
 * Procura a versão gravada de um registro recebido: a do mesmo acervo; sem ela, a única que tem o `id`, para
 * que quem envia não troque o acervo do registro.
 */
export function officialFinder(records) {
  const byId = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const id = idOf(record);
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(record);
  }
  return record => {
    const same = byId.get(idOf(record)) || [];
    return (same.length > 1 && same.find(item => collectionKey(item) === collectionKey(record))) || same[0] || null;
  };
}

/** Índice por `id` para resolver vínculos: com o mesmo `id` nos dois acervos, responde o do escritório, em qualquer ordem. */
export function officeFirstById(records, keyOf = idOf) {
  const byId = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const id = record && typeof record === 'object' ? keyOf(record) : '';
    if (!id) continue;
    if (!byId.has(id) || (byId.get(id).scope === 'private' && record.scope !== 'private')) byId.set(id, record);
  }
  return byId;
}
