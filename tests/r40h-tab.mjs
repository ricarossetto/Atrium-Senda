/** Aba sintética da rodada 40H: o Store de verdade, lendo e gravando pelas rotas com a sessão da pessoa. */
import assert from 'node:assert/strict';

import { Store } from '../js/core/store.js';
import { createProcessesFeature } from '../js/features/processes.js';

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.dispatchEvent ??= () => true;
globalThis.CustomEvent ??= class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };

/** Abre a tela como `person`. O Store é um só: abra uma aba por vez. */
export async function openTab(person, url) {
  globalThis.KellerAuth = {
    currentUser: { id: person.id, username: `${person.name}.r40b`, displayName: `Pessoa Teste ${person.name}`, judicialMonitoringEnabled: false },
    secureFetch: (route, options = {}) => fetch(url(route), { ...options, headers: { ...options.headers, ...person.headers } })
  };
  Store.clearSession();
  await Store.load();
  assert.equal(Store.stateStatus, 'READY', person.name);
  const toasts = [];
  const feature = createProcessesFeature({
    store: Store, documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'v2' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders: () => {}, openModal: () => {}, showToast: (text, kind) => toasts.push([kind, text]), secureFetch: async () => ({ json: async () => ({}) }),
    getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false, exportJson: () => {}
  });
  feature.render = () => [];
  return {
    store: Store, feature, toasts,
    find: (collection, id, scope = 'office') => Store.state[collection].find(item => item.id === id && (item.scope === 'private') === (scope === 'private')),
    /** Grava de verdade, mesmo que nada tenha mudado, e devolve as coleções recusadas. */
    async flush() {
      Store.state.settings.lastTabCheck = `${Date.now()}-${Math.random()}`;
      assert.equal(await Store.flush(), true, `${person.name}: ${JSON.stringify(Store.lastFlush)}`);
      return [...Store.lastFlush.discardedCollections];
    }
  };
}
