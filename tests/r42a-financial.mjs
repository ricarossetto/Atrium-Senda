/**
 * Lançamento no Financeiro para as suítes da rodada 42A, sem navegador: um processo, o formulário preenchido e a gravação
 * do próprio módulo. Devolve o processo como ficou.
 */
import { createFinancialFeature } from '../js/features/financial.js';

class Field {
  constructor(value = '') { Object.assign(this, { value, dataset: {}, options: [], textContent: '' }); }
  /** Como na tela: ao trocar as opções de um `<select>`, a primeira fica escolhida. */
  set innerHTML(html) { this.value = /<option value="([^"]*)"/.exec(html)?.[1] ?? this.value; }
  focus() {}
  addEventListener() {}
}

function financialEntry(process) {
  const fields = Object.fromEntries(['finModalTitle', 'finProcessSelect', 'finLinkSearch', 'finTypeSelect', 'finStatusSelect', 'finGrossInput', 'finFeePctInput', 'finDescriptionInput', 'finDateInput', 'finSumGross', 'finSumFee', 'finSumNet'].map(id => [id, new Field()]));
  const toasts = [];
  const store = { state: { processes: [structuredClone(process)], contacts: [], officeExpenses: [], audit: [] }, upsert() {}, save() {}, audit() {}, flushWithResult: async () => ({ ok: true, discardedCollections: [] }) };
  const feature = createFinancialFeature({
    store, documentRef: { getElementById: id => fields[id] || null, querySelectorAll: () => [], body: { style: {} }, documentElement: { dataset: {} } },
    normalizeText: String, escapeHtml: String, formatCurrency: value => Number(value).toFixed(2), showToast: (text, kind) => toasts.push([kind, text])
  });
  const submit = async values => {
    const { FormData } = globalThis;
    globalThis.FormData = class { get(name) { return values[name] ?? null; } };
    try { await feature.handleEntrySubmit({ preventDefault() {}, currentTarget: {} }); } finally { globalThis.FormData = FormData; }
    const [last] = toasts.slice(-1);
    if (last?.[0] !== 'success') throw new Error(`Lançamento recusado: ${last?.[1]}`);
    return store.state.processes[0];
  };
  return { feature, fields, submit };
}

/** Lançamento novo. */
export const launch = (process, values) => financialEntry(process).submit({ processId: process.id, feePercentage: '', ...values });

/** "Editar lançamento": abre a linha do tipo pedido e salva com o que a tela mostra, mais o que `changes` mudar. */
export function editEntry(process, kind, changes = {}) {
  const { feature, fields, submit } = financialEntry(process);
  feature.editRecord({ processId: process.id, kind, gross: process.feeAmount ?? process.feeMonthly ?? process.requisitionAmount ?? 0 });
  return submit({ processId: process.id, entryType: fields.finTypeSelect.value, status: fields.finStatusSelect.value, grossAmount: fields.finGrossInput.value, feePercentage: fields.finFeePctInput.value, ...changes });
}
