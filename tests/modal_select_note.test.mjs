/**
 * Rodada 67B — R67A-P4-01: o ramo select do modal genérico renderiza `field.note`
 * como os ramos input, textarea e combobox (Agenda usa note em recurrenceScope e
 * recurrenceFrequency). 100% Node puro, sem navegador, dados sintéticos.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createModal } from '../js/components/modal.js';
import { createAgendaFeature } from '../js/features/agenda.js';

const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));

/** Monta o formulário de verdade, em uma página de mentira, e devolve o HTML dos campos. */
function mount(mode, fields, defaults = {}) {
  const nodes = new Map();
  const node = id => nodes.get(id) || nodes.set(id, {
    id, innerHTML: '', textContent: '', hidden: false, dataset: {}, style: {}, classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, before() {}, contains: () => true, querySelector: () => null, querySelectorAll: () => []
  }).get(id);
  const saved = Object.fromEntries(['document', 'CSS', 'setTimeout'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { activeElement: null, body: node('body'), documentElement: { dataset: { ui: 'v2' } }, getElementById: node, querySelector: node, querySelectorAll: () => [], createElement: node, addEventListener() {} } });
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: String } });
  Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: () => 0 });
  try {
    createModal({ escapeHtml }).open(mode, 'Novo compromisso', 'Agenda jurídica', fields, defaults);
    return node('modalFields').innerHTML;
  } finally {
    for (const [name, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  }
}

test('R67A-P4-01: select com note renderiza a nota escapada após o select, sem alterar id/aria/opções', () => {
  const html = mount('agenda', [
    { name: 'source', label: 'Origem', type: 'select', options: [{ value: 'Interna', label: 'Interna' }] },
    {
      name: 'recurrenceScope',
      label: 'Aplicar alteração a',
      type: 'select',
      full: true,
      required: true,
      options: [{ value: 'single', label: 'Somente esta ocorrência' }, { value: 'following', label: 'Esta e as seguintes' }, { value: 'series', label: 'Toda a série' }],
      note: 'Ocorrência de série recorrente (Repete a cada semana). <b>&</b>'
    }
  ], { recurrenceScope: 'following' });

  assert.match(html, /<div class="field full"><label for="field-recurrenceScope">Aplicar alteração a<\/label><select id="field-recurrenceScope" name="recurrenceScope"[^>]*required[^>]*>/);
  assert.match(html, /<option value="following" selected>Esta e as seguintes<\/option>/);
  assert.match(html, /<\/select><small class="field-note">Ocorrência de série recorrente \(Repete a cada semana\)\. &lt;b&gt;&amp;&lt;\/b&gt;<\/small><\/div>/);
  assert.doesNotMatch(html, /<b>&<\/b>/, 'note não pode entrar como HTML bruto');
  assert.equal((html.match(/class="field-note"/g) || []).length, 1, 'select sem note não cria nota vazia');
});

test('R67A-P4-01: Agenda exibe as notas de recurrenceScope e recurrenceFrequency no modal', () => {
  let modalArgs = null;
  const feature = createAgendaFeature({
    store: { state: { agenda: [], contacts: [], processes: [], tasks: [], intimations: [] }, upsert() {}, audit() {} },
    documentRef: { getElementById: () => null, documentElement: { dataset: { ui: 'v2' } } },
    openModal: (...args) => { modalArgs = args; },
    showToast: () => {},
    formatDate: value => `DATA:${value}`,
    formatMinutes: value => `${value} min`,
    totalTimeMinutes: () => 0,
    classifyIntimation: () => ({ label: 'Ato', css: 'neutral' }),
    getIntimationParties: () => [],
    onOpenTask: () => {},
    onOpenIntimation: () => {},
    presenter: null
  });
  const series = { id: 'ag-sintetica', title: 'Reunião semanal sintética', date: '2026-12-29', recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: 'ag-sintetica', startDate: '2026-12-29' } };

  feature.openModal({ ...series, id: `${series.id}::2026-12-29`, recurrence: { ...series.recurrence, exceptionOf: series.id, occurrenceDate: '2026-12-29' } });
  assert.equal(modalArgs[0], 'agenda');
  const occurrenceHtml = mount('agenda', modalArgs[3], modalArgs[4]);
  assert.match(occurrenceHtml, /<small class="field-note">Ocorrência de série recorrente \(Repete a cada semana\)\.<\/small>/);

  feature.openModal(series);
  const masterHtml = mount('agenda', modalArgs[3], modalArgs[4]);
  assert.match(masterHtml, /<small class="field-note">Séries podem ser editadas por ocorrência, pelas seguintes ou inteiras\.<\/small>/);
});
