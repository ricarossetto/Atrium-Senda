/**
 * Lançamento no Financeiro para as suítes das rodadas 42A a 42D, sem navegador: um processo, o formulário preenchido e a
 * gravação do próprio módulo. Devolve o processo como ficou. Com `realStore`, grava pelo Store de uma aba de verdade.
 */
import assert from 'node:assert/strict';

import { createFinancialFeature } from '../js/features/financial.js';

class Field {
  constructor(value = '') { Object.assign(this, { value, dataset: {}, options: [], textContent: '', disabled: false, hidden: false, checked: false, listeners: [] }); }
  /** Como na tela: ao trocar as opções de um `<select>`, a primeira fica escolhida. */
  set innerHTML(html) { this.value = /<option value="([^"]*)"/.exec(html)?.[1] ?? this.value; }
  focus() {}
  addEventListener(type, listener) { if (type === 'input') this.listeners.push(listener); }
}

export function financialEntry(process, realStore = null) {
  const fields = Object.fromEntries(['finModalTitle', 'finProcessSelect', 'finLinkSearch', 'finTypeSelect', 'finStatusSelect', 'finGrossInput', 'finFeePctInput', 'finDescriptionInput', 'finDateInput', 'finGrossLabel', 'finFeePctHint', 'finEntryNotice', 'finSumGross', 'finSumFee', 'finSumNet', 'finGrossConfirmField', 'finGrossConfirmInput'].map(id => [id, new Field()]));
  const toasts = [];
  const opened = [];
  const audits = [];
  const store = realStore ?? { state: { processes: [structuredClone(process)], contacts: [], officeExpenses: [], audit: [] }, upsert() {}, save() {}, audit: (action, detail) => audits.push(detail), flushWithResult: async () => ({ ok: true, discardedCollections: [] }) };
  const feature = createFinancialFeature({
    store, documentRef: { getElementById: id => fields[id] || null, querySelectorAll: () => [], body: { style: {} }, documentElement: { dataset: {} } },
    normalizeText: String, escapeHtml: String, formatCurrency: value => Number(value).toFixed(2), showToast: (text, kind) => toasts.push([kind, text]), onOpenProcess: item => opened.push(item.id)
  });
  feature.init();
  const submit = async values => {
    const { FormData } = globalThis;
    globalThis.FormData = class { get(name) { return values[name] ?? null; } };
    try { await feature.handleEntrySubmit({ preventDefault() {}, currentTarget: {} }); } finally { globalThis.FormData = FormData; }
    const [last] = toasts.slice(-1);
    if (last?.[0] !== 'success') throw new Error(`Lançamento recusado: ${last?.[1]}`);
    return store.state.processes[0];
  };
  /** O que a pessoa faz na tela: escolhe, digita (só em campo ligado) e envia o que está à vista. */
  const type = values => {
    for (const [id, value] of Object.entries(values)) {
      assert.equal(fields[id].disabled, false, `campo desligado: ${id}`);
      fields[id].value = value;
      for (const listener of fields[id].listeners) listener();
      feature.updateModalSummary();
    }
  };
  const send = () => submit({
    processId: fields.finProcessSelect.value, entryType: fields.finTypeSelect.value, status: fields.finStatusSelect.value, grossAmount: fields.finGrossInput.value,
    feePercentage: fields.finFeePctInput.disabled ? null : fields.finFeePctInput.value, grossConfirmed: fields.finGrossConfirmInput.checked ? 'true' : null
  });
  const preview = () => [fields.finSumFee.textContent, fields.finSumNet.textContent];
  return { feature, store, fields, submit, type, send, preview, opened, audits };
}

/** Lançamento novo. */
export const launch = (process, values) => financialEntry(process).submit({ processId: process.id, feePercentage: '', ...values });

/** "Editar lançamento": abre a linha do tipo pedido e salva com o que a tela mostra, mais o que `changes` mudar. */
export function editEntry(process, kind, changes = {}) {
  const { feature, fields, submit } = financialEntry(process);
  feature.editRecord({ processId: process.id, kind, gross: process.feeAmount ?? process.feeMonthly ?? process.requisitionAmount ?? 0 });
  return submit({ processId: process.id, entryType: fields.finTypeSelect.value, status: fields.finStatusSelect.value, grossAmount: fields.finGrossInput.value, feePercentage: fields.finFeePctInput.disabled ? null : fields.finFeePctInput.value, ...changes });
}
