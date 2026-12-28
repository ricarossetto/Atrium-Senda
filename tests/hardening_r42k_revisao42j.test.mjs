/**
 * Rodada 42K — observações da revisão da 42J (REV42J-OBS-01 e REV42J-OBS-02).
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `cross_module_navigation.mjs`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { FEE_HINT_PAUSE } from '../js/features/processes.js';
import { processForm } from './r41o-form.mjs';
import { directory, processList } from './r42i-list.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const SUCCESS = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
const PREVAILS = 'O previsto passa a ser 30% da requisição: R$ 150,00, e não o êxito gravado de R$ 3.000,00.';

/** O formulário do processo só com o que a tela mostra, sem gravar. */
const shownForm = (process, options) => processForm({ store: { state: { processes: [structuredClone(process)], contacts: [], settings: {} } } }, null, options).open('p1');

const portal = readFileSync(new URL('../js/portal.js', import.meta.url), 'utf8');
/** Um método ou uma função de `js/portal.js`, como está no arquivo, ligado ao que o teste oferece. */
const fromPortal = (pattern, wrap, scope) => new Function(...Object.keys(scope), `return ${wrap(pattern.exec(portal)[1])};`)(...Object.values(scope));

test('REV42J-OBS-01: abrir um processo limpa a busca anterior, e ele continua na lista depois do redesenho', t => {
  const list = processList(t, directory);
  const document = { getElementById: id => (id === 'processSearch' ? list.search : null), querySelectorAll: () => [] };
  const clearSearchField = fromPortal(/\n  (function clearSearchField\(id\) \{[\s\S]*?\n  \})\n/, source => `(${source})`, { document });
  const opened = [];
  const Store = { state: { processes: list.processes } };
  const App = fromPortal(/\n    (openProcess\(processOrId\) \{[\s\S]*?\n    \}),\n/, source => `{ ${source} }`, {
    Store,
    document,
    clearSearchField,
    findLinkedProcess: () => null,
    getProcessesFeature: () => ({ openDetails: process => { opened.push(process); return true; } })
  });
  Object.assign(App, {
    currentView: 'dashboard', isStateReadyForRender: () => true, syncViewLoadingState() {}, renderOfficeIdentity() {}, renderDashboardMetrics() {},
    switchView(view) { this.currentView = view; this.renderProcesses(document.getElementById('processSearch')?.value || ''); },
    renderProcesses: query => list.feature.render(query)
  });
  Object.assign(App, fromPortal(/\n    (renderAll\(\) \{[\s\S]*?\n    \}),\n/, source => `{ ${source} }`, { document, Store }));

  // A busca ficou no campo: só a Bia. O painel e a tarefa abrem a Ana.
  const ana = list.processes.find(process => process.client === 'Ana Teste');
  list.search.value = 'bia';
  list.feature.handleSort('id');
  App.renderProcesses('bia');
  assert.deepEqual([ana.client, list.rows.includes(ana.id)], ['Ana Teste', false]);
  assert.equal(App.openProcess(ana.id), true);
  assert.deepEqual([App.currentView, list.search.value, list.rows.includes(ana.id), opened[0] === ana], ['processes', '', true, true]);
  App.renderAll();
  assert.deepEqual([list.search.value, list.rows.includes(ana.id)], ['', true], 'o processo aberto continua na lista depois do redesenho');

  // Sem processo, nada muda, nem a busca.
  list.search.value = 'bia';
  assert.equal(App.openProcess('inexistente'), false);
  assert.deepEqual([list.search.value, opened.length], ['bia', 1]);
});

test('REV42J-OBS-02: fechar o formulário do processo cancela os avisos pendentes da digitação', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [process, values, hint, expected] of [
    [SUCCESS, { requisitionAmount: '500' }, 'requisitionAmount', PREVAILS],
    [{ ...BASE, feeType: 'misto', feeAmount: 1200, feePercentage: 30, requisitionAmount: 10000 }, { feeMonthly: '400' }, 'feeAmount', 'O previsto é R$ 4.600,00: R$ 1.200,00 + R$ 400,00 de mensalidade + 30% de R$ 10.000,00.']
  ]) {
    const form = shownForm(process, { pause: true });
    const before = form.shown(hint)[1];
    form.set(values);
    assert.equal(form.shown(hint)[1], before, `${hint}: durante a digitação, o aviso fica como estava`);
    form.cancelHints();
    t.mock.timers.tick(FEE_HINT_PAUSE);
    assert.equal(form.shown(hint)[1], before, `${hint}: fechar descarta o aviso que estava esperando`);
    // Um aviso novo, depois do fechamento anterior, volta a funcionar normalmente.
    form.set(values);
    t.mock.timers.tick(FEE_HINT_PAUSE);
    assert.equal(form.shown(hint)[1], expected, `${hint}: o aviso volta depois da pausa`);
  }
});
