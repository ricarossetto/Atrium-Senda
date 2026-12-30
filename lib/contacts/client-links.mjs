import { applyClientReconciliation } from '../../js/core/client-reconciliation.js';
import { collectionKey } from '../../js/core/office-scope.js';
import { limitMarks } from '../bounded-normalize.mjs';
import { applyMonitoringScopes } from '../office/monitoring-scope.mjs';

/** O registro com o nome no limite; o que não é texto continua como veio. */
const withLimited = (record, field) => (typeof record?.[field] === 'string' ? { ...record, [field]: limitMarks(record[field]) } : record);

/**
 * Aplica no acervo os vínculos entre cliente e processo sugeridos pela IA, com as regras de
 * `js/core/client-reconciliation.js`. Aquele módulo também roda na tela, não importa nada de `lib/` e compara cada
 * nome sem limite de acentos: aqui os nomes já chegam limitados. Os registros de `state` são alterados no lugar.
 * O que acabou de ser coletado pode ainda não ter escopo gravado: ele sai dos termos e vínculos de `appState`.
 */
export function applyClientLinks(state, links, appState = null) {
  const contacts = (Array.isArray(state.contacts) ? state.contacts : []).map(contact => withLimited(contact, 'name'));
  const limited = { ...state, contacts };
  return applyClientReconciliation(limited, links.map(link => withLimited(link, 'clientName')), { collectionOf: collectionResolver(limited, appState) });
}

/** Acervo de cada registro de `state`, com os termos e os processos já cadastrados em `appState`. */
function collectionResolver(state, appState) {
  if (!appState) return collectionKey;
  const names = ['processes', 'intimations', 'tasks', 'contacts'].filter(name => Array.isArray(state[name]));
  const known = Object.fromEntries(names.map(name => [name, [...state[name], ...(name === 'processes' && Array.isArray(appState.processes) ? appState.processes : [])]]));
  // `events` é a agenda coletada: segue a mesma regra dos compromissos.
  const scoped = applyMonitoringScopes({ ...known, agenda: Array.isArray(state.events) ? state.events : [], terms: appState.terms });
  const keys = new Map();
  for (const name of names) state[name].forEach((record, index) => keys.set(record, collectionKey(scoped[name][index])));
  (Array.isArray(state.events) ? state.events : []).forEach((record, index) => keys.set(record, collectionKey(scoped.agenda[index])));
  return record => keys.get(record) || collectionKey(record);
}

/** Do vínculo ou do processo, os campos que dizem de qual acervo ele é. */
export function clientLinkCollection(record) {
  const key = collectionKey(record);
  return key === 'office' ? { scope: 'office' } : { scope: 'private', privateOwnerUserId: key.slice('private:'.length) };
}
