import { applyClientReconciliation } from '../../js/core/client-reconciliation.js';
import { limitMarks } from '../bounded-normalize.mjs';

/** O registro com o nome no limite; o que não é texto continua como veio. */
const withLimited = (record, field) => (typeof record?.[field] === 'string' ? { ...record, [field]: limitMarks(record[field]) } : record);

/**
 * Aplica no acervo os vínculos entre cliente e processo sugeridos pela IA, com as regras de
 * `js/core/client-reconciliation.js`. Aquele módulo também roda na tela, não importa nada de `lib/` e compara cada
 * nome sem limite de acentos: aqui os nomes já chegam limitados. Os registros de `state` são alterados no lugar.
 */
export function applyClientLinks(state, links) {
  const contacts = (Array.isArray(state.contacts) ? state.contacts : []).map(contact => withLimited(contact, 'name'));
  return applyClientReconciliation({ ...state, contacts }, links.map(link => withLimited(link, 'clientName')));
}
