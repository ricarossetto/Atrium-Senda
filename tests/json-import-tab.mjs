/** Importação de JSON pela tela de Publicações: `importJson` de `js/portal.js`, com o Store, a regra de tarefas e o servidor reais. */
import assert from 'node:assert/strict';

import { applyJsonImport } from '../js/core/json-import.js';
import * as planAccess from '../js/core/plan-access.js';
import { createTasksFeature } from '../js/features/tasks.js';
import { savedAndRefused } from '../js/features/importer.js';
import { portalMethods } from './portal-methods.mjs';

/** A sessão da pessoa como a tela a recebe. */
export async function authOf(context, person) {
  const status = await (await fetch(context.url('/api/auth/status'), { headers: person.headers })).json();
  return { currentWorkspace: status.workspace, currentUser: status.user };
}

/** Escolhe o arquivo com a sessão `auth` e devolve o aviso (`type`, `text`) e o que a auditoria registrou. */
export async function importJson(tab, auth, content) {
  const toasts = [];
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const tasks = createTasksFeature({ store: tab.store, documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: {} } }, windowRef: { clearInterval() {}, setInterval: () => 0 }, isTerminalStatus: () => false, showToast() {} });
  const { importJson: run } = portalMethods(['importJson'], {
    Store: tab.store, plural, applyJsonImport, savedAndRefused, ...planAccess, document: { getElementById: () => ({}) },
    financeBlockReason: () => planAccess.financeBlockReason({ AtriumAuth: auth }), getTasksFeature: () => tasks
  });
  const known = new Set(tab.store.state.audit.map(({ id }) => id));
  await run.call({ toast: (message, type) => toasts.push([type, message]), renderAll() {} }, { text: async () => JSON.stringify(content) });
  assert.equal(toasts.length, 1, JSON.stringify(toasts));
  const entry = tab.store.state.audit.find(({ id, action }) => action === 'Arquivo importado' && !known.has(id));
  return { type: toasts[0][0], text: toasts[0][1], audit: entry?.detail || '' };
}
