import { isDeepStrictEqual } from 'node:util';
import { mergeExternalContactRecord, mergeExternalProcessRecord } from '../../collector/adapters/datajud.mjs';
import { mergeRecordsByIdentity, normalizeExternalIntimationRecord } from './intimation-merge.mjs';

/**
 * Normalização de processos para o gate de novidade: aplica os campos padrão do
 * helper de merge, mas preserva o número original. A uniformização de formato do
 * número (dígitos crus → formato CNJ) é tratada como mudança real de formato
 * quando o estado oficial guarda o valor fora do formato CNJ; com os dois lados
 * já no formato CNJ, replay de registro legado continua sem novidade.
 */
export function normalizeExternalProcessForGate(record) {
  const normalized = mergeExternalProcessRecord(null, record);
  if (normalized && typeof normalized === 'object' && record && typeof record === 'object'
    && Object.prototype.hasOwnProperty.call(record, 'number')) {
    normalized.number = record.number;
  }
  return normalized;
}

export const normalizeExternalIntimationsForGate = list => (Array.isArray(list) ? list : []).map(normalizeExternalIntimationRecord);
export const normalizeExternalProcessesForGate = list => (Array.isArray(list) ? list : []).map(normalizeExternalProcessForGate);
export const normalizeExternalContactsForGate = list => (Array.isArray(list) ? list : []).map(record => mergeExternalContactRecord(null, record));

export function externalCollectionHasChanges(currentList = [], incomingList = [], mergedList = null, normalizeForComparison = list => list) {
  if (!incomingList.length) return false;
  const merged = mergedList || mergeRecordsByIdentity(currentList, incomingList);
  // Compara o estado oficial e o resultado efetivo do merge depois da mesma normalização
  // (campos padrão que os helpers acrescentam sempre, como contactRole/source/aliases):
  // replay idêntico de registro legado não grava nem altera a revisão só para normalizar,
  // e qualquer mudança real do merge (alias novo, campo atualizado, entrada nova) permanece.
  return !isDeepStrictEqual(normalizeForComparison(currentList), normalizeForComparison(merged));
}

/**
 * Resolve uma coleção externa para a persistência oficial. Coleção sem entrada não
 * roda merge nem normalização: o estado atual é preservado exatamente (inclusive
 * contatos com id repetido e captureSuppressed fora de ordem, que a consolidação
 * lateral do merge só reorganiza quando há entrada). Com entrada, o merge roda uma
 * vez e só é persistido quando o gate vê mudança real; sem novidade, o estado atual
 * também é preservado exatamente, mesmo em gravação mista provocada por outra coleção.
 */
export function resolveExternalCollection(currentList = [], incomingList = [], merge, normalizeForComparison = list => list) {
  if (!incomingList.length) return { changed: false, next: currentList };
  const merged = merge(currentList, incomingList);
  const changed = externalCollectionHasChanges(currentList, incomingList, merged, normalizeForComparison);
  return { changed, next: changed ? merged : currentList };
}
