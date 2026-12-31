/**
 * Formulário de processo da rodada 41O, sem navegador: os campos que o módulo pediu, com o que a tela faz de relevante
 * (`<select>` só aceita opção existente, campo desligado não é enviado, mudar um campo avisa os ouvintes).
 */
import assert from 'node:assert/strict';

import { createDashboardFeature } from '../js/features/dashboard.js';
import { createFinancialFeature } from '../js/features/financial.js';
import { createProcessesFeature } from '../js/features/processes.js';

class Field {
  constructor(field, value) {
    this.disabled = Boolean(field.disabled);
    this.listeners = [];
    this.options = field.type === 'select' ? field.options.map(option => ({ value: String(option.value), disabled: false })) : null;
    const initial = String(value ?? '');
    this.current = !this.options || this.options.some(option => option.value === initial) ? initial : this.options[0].value;
  }
  get value() { return this.current; }
  set value(value) { this.current = !this.options || this.options.some(option => option.value === String(value)) ? String(value) : ''; }
  addEventListener(type, listener) { this.listeners.push([type, listener]); }
  /** O campo da tela, onde o módulo põe o aviso que muda com o que a pessoa faz. */
  closest() { return { querySelector: () => this.hint || null, appendChild: hint => { this.hint = hint; } }; }
  /** O módulo avisa os ouvintes quando ele mesmo troca o valor. */
  dispatchEvent({ type }) { this.emit(type); }
  emit(...types) { for (const [type, listener] of this.listeners) if (types.includes(type)) listener({ type, currentTarget: this }); }
}

/** Os avisos saem sem a espera da digitação, salvo com `pause`. `open(id)` abre o processo; `set` muda um campo como a pessoa mudaria; `save` grava de verdade e devolve o processo do servidor. */
export function processForm(tab, read, { pause = false } = {}) {
  let fields = {};
  let defaults = {};
  const toasts = [];
  const feature = createProcessesFeature({
    store: tab.store, ...(pause ? {} : { later: write => { write(); } }),
    documentRef: { getElementById: id => (id.startsWith('field-') && id !== 'field-number' ? fields[id.slice(6)] || null : null), createElement: () => ({ dataset: {}, setAttribute() {}, textContent: '' }), querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'v2' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders() {}, showToast: (text, kind) => toasts.push([kind, text]), secureFetch: async () => ({ json: async () => ({}) }), getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false, exportJson() {},
    openModal(mode, title, eyebrow, asked, values) { fields = Object.fromEntries(asked.filter(({ type }) => type !== 'notice').map(field => [field.name, new Field(field, values[field.name])])); }
  });
  feature.render = () => [];
  const form = {
    open(id) {
      defaults = tab.store.state.processes.find(process => process.id === id);
      feature.openProcessModal(defaults);
      return form;
    },
    set(values) {
      for (const [name, value] of Object.entries(values)) {
        const field = fields[name];
        assert.ok(field && !field.disabled, `campo desligado: ${name}`);
        const option = field.options?.find(item => item.value === String(value));
        assert.ok(!field.options || (option && !option.disabled), `opção indisponível: ${name}=${value}`);
        field.value = value;
        field.emit('input', 'change');
      }
      return form;
    },
    /** Situação da requisição na tela: `[desligado, valor, opções que podem ser escolhidas]`. */
    status: () => [fields.requisitionStatus.disabled, fields.requisitionStatus.value, fields.requisitionStatus.options.filter(option => !option.disabled).length],
    /** O que está no campo e o aviso ao lado dele. */
    shown: name => [fields[name].value, (fields[name].hint?.textContent ?? '').replaceAll('\u00a0', ' ')],
    /** O texto do aviso, com os espaços que a tela usa. */
    hintText: name => fields[name].hint?.textContent ?? '',
    /** A região do aviso, para contar o que o leitor de tela receberia. */
    region: name => fields[name].hint,
    /** O fechamento do formulário descarta os avisos que estavam aguardando a pausa. */
    cancelHints() { feature.cancelProcessFormHints(); return form; },
    /** O aviso ao lado do campo está em destaque? */
    highlighted: name => fields[name].hint?.dataset.state === 'attention',
    async save() {
      const data = Object.fromEntries(Object.entries(fields).filter(([, field]) => !field.disabled).map(([name, field]) => [name, field.value]));
      assert.ok(feature.saveProcess(data, defaults), JSON.stringify(toasts));
      assert.deepEqual(await tab.flush(), []);
      return (await read()).processes.find(process => process.id === defaults.id);
    }
  };
  return form;
}

/** O que o Financeiro mostra: contagem, total previsto e linhas (`tipo | bruto | situação`). */
export function financialView(processes) {
  const elements = Object.fromEntries(['financialTableBody', 'finMetricRpvCount', 'finMetricHonorarios'].map(id => [id, { innerHTML: '', textContent: '' }]));
  createFinancialFeature({
    store: { state: { processes } }, documentRef: { getElementById: id => elements[id] || null },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: value => String(value ?? ''), formatCurrency: value => Number(value).toFixed(2)
  }).render();
  const cells = row => [...row.matchAll(/<td>([\s\S]*?)<\/td>/g)].map(([, cell]) => cell.replace(/<[^>]*>/g, '').trim());
  const rows = elements.financialTableBody.innerHTML.split('</tr>').map(cells).filter(row => row.length === 7);
  return { count: elements.finMetricRpvCount.textContent, expected: elements.finMetricHonorarios.textContent, rows: rows.map(row => [row[2], row[3], row[6]].join(' | ')) };
}

/** "Honorários previstos" da área de trabalho, no mesmo formato do Financeiro. */
export function dashboardFees(processes) {
  const feature = createDashboardFeature({
    store: { state: { processes, tasks: [], leads: [], agenda: [], settings: {} } }, documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null }, windowRef: {},
    normalizeText: String, escapeHtml: String, formatDate: String, isTerminalStatus: () => false, daysUntil: () => 0, formatCurrency: String, formatMinutes: String
  });
  return feature.widgetValues().feesPending.toFixed(2);
}
