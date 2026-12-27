/**
 * A lista de processos de verdade, sem navegador, para as suítes das rodadas 42I e 42J.
 */
import { resetOfficeDirectoryCache } from '../js/core/office-directory.js?v=3.5.0';
import { createProcessesFeature } from '../js/features/processes.js';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };

/** A lista de processos com o que a pessoa deixou nela: texto no campo de busca, ordem e página. */
export function processList(t, secureFetch) {
  resetOfficeDirectoryCache();
  const { KellerAuth, CSS } = globalThis;
  t.after(() => { Object.assign(globalThis, { KellerAuth, CSS }); resetOfficeDirectoryCache(); });
  globalThis.KellerAuth = { currentUser: {}, secureFetch };
  globalThis.CSS = { escape: String };
  // 90 processos, 60 deles da mesma cliente: a busca deixa três páginas de 25.
  const processes = Array.from({ length: 90 }, (_, index) => ({ ...BASE, id: `p${String(index).padStart(2, '0')}`, number: `processo ${index}`, client: index % 3 ? 'Bia Teste' : 'Ana Teste' }));
  const search = { value: '', addEventListener() {} };
  const list = { drawn: 0, html: '', search, processes, get rows() { return [...list.html.matchAll(/data-process-id="([^"]*)" tabindex/g)].map(([, id]) => id); } };
  const elements = {
    processSearch: search,
    processTableBody: { set innerHTML(html) { list.drawn += 1; list.html = html; }, querySelectorAll: () => [], querySelector: () => null },
    processInspectorContent: { querySelector: () => null, querySelectorAll: selector => (selector.includes('team') ? [{ value: 't1' }] : []) }
  };
  list.feature = createProcessesFeature({
    store: { state: { processes, contacts: [] }, revision: 1, upsert: (name, item) => { processes[processes.findIndex(({ id }) => id === item.id)] = item; }, adoptServerRevision() {} }, windowRef: {},
    documentRef: { getElementById: id => elements[id] || null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0,
    sortRecords: (records, { field, direction }) => [...records].sort((a, b) => String(a[field] ?? '').localeCompare(String(b[field] ?? '')) * (direction === 'asc' ? 1 : -1)),
    secureFetch, updateTableSortHeaders() {}, showToast: (text, kind) => { list.toast = [kind, text]; }, getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false
  });
  return list;
}
export const settled = () => new Promise(resolve => { setTimeout(resolve, 20); });
export const directory = async url => ({ ok: true, status: 200, json: async () => (String(url).includes('/teams') ? { teams: [{ id: 't1', name: 'Equipe Teste' }] } : { users: [] }) });
