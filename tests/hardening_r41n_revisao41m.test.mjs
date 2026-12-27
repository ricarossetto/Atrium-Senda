/**
 * Rodada 41N — achados da 41M: requisição que não existe (R41M-F-01), aviso longo (F-04) e textos do painel (F-05).
 *
 * Servidor, Store, formulário e Financeiro reais, com dados sintéticos e sem rede externa. O que só a tela mostra está em
 * `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { Toast } from '../js/components/toast.js';
import { buildLegalTimeline } from '../js/core/legal-timeline.js';
import { hasRequisition, requisitionStatusOf } from '../js/core/plan-access.js';
import { createFinancialFeature } from '../js/features/financial.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { projectFinancialProcess } from '../lib/office/access-control.mjs';
import { buildSearchEntries } from '../lib/search-index.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';

const CASE = '5001111-04.2099.8.21.0001';
const FIXED = { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente' };

/** O que o Financeiro mostra para estes processos: contagem, total previsto e linhas (`número | tipo | bruto | situação`). */
function financialView(processes) {
  const elements = Object.fromEntries(['financialTableBody', 'finMetricRpvCount', 'finMetricHonorarios'].map(id => [id, { innerHTML: '', textContent: '' }]));
  createFinancialFeature({
    store: { state: { processes } }, documentRef: { getElementById: id => elements[id] || null },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: value => String(value ?? ''), formatCurrency: value => Number(value).toFixed(2)
  }).render();
  const cells = row => [...row.matchAll(/<td>([\s\S]*?)<\/td>/g)].map(([, cell]) => cell.replace(/<[^>]*>/g, '').trim());
  const rows = elements.financialTableBody.innerHTML.split('</tr>').map(cells).filter(row => row.length === 7);
  return { count: elements.finMetricRpvCount.textContent, expected: elements.finMetricHonorarios.textContent, rows: rows.map(row => [row[2], row[3], row[6]].join(' | ')) };
}
const FEES_ONLY = { count: '0 requisições', expected: '500.00', rows: ['fixo | 500.00 | A Faturar'] };

test('R41M-F-01: processo já salvo com a situação automática não conta como requisição', () => {
  assert.deepEqual(financialView([FIXED]), FEES_ONLY, 'importado, sem situação');
  assert.deepEqual(financialView([{ ...FIXED, requisitionType: '', requisitionAmount: null, requisitionBank: '', requisitionStatus: 'requisitado' }]), FEES_ONLY, 'salvo pelo formulário antigo');
  assert.deepEqual(financialView([{ ...FIXED, economicValue: 45000, requisitionStatus: 'requisitado' }]), FEES_ONLY, 'o valor da causa que veio da planilha não é requisição');
  assert.equal(financialView([{ ...FIXED, feeAmount: null, feeType: '', requisitionStatus: 'requisitado' }]).rows.length, 0, 'sem honorários e sem requisição não há linha');
});

test('R41M-F-01: requisição com tipo ou valor continua contada e exibida', () => {
  const view = more => financialView([{ ...FIXED, feePercentage: 20, feeAmount: null, ...more }]);
  assert.deepEqual(view({ requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' }), { count: '1 requisição', expected: '2000.00', rows: ['RPV / Alvará (20%) | 10000.00 | Aguardando Depósito'] });
  assert.deepEqual(view({ requisitionAmount: 10000, requisitionStatus: 'requisitado' }).rows, ['RPV / Alvará (20%) | 10000.00 | Requisitado / Expedido'], 'só o valor');
  assert.deepEqual(view({ requisitionType: 'rpv_federal', requisitionStatus: 'requisitado' }).rows, ['RPV / Alvará (20%) | 0.00 | Requisitado / Expedido'], 'só o tipo');
  assert.deepEqual(view({ rpvAmount: 1000, requisitionStatus: 'requisitado' }).rows, ['RPV / Alvará (20%) | 1000.00 | Requisitado / Expedido'], 'valor no campo antigo');
  assert.equal(view({ requisitionAmount: 0, requisitionStatus: 'requisitado' }).count, '1 requisição', 'lançamento de valor zero feito no Financeiro');
  assert.deepEqual(view({ economicValue: 2000, requisitionStatus: 'disponivel_saque' }).rows, ['RPV / Alvará (20%) | 2000.00 | Disponível para Saque'], 'registro antigo com a situação informada por alguém');
});

test('R41M-F-01: situação que alguém informou antes da regra não muda os totais nem se perde ao salvar', () => {
  const paid = { ...FIXED, requisitionStatus: 'repassado' };
  assert.deepEqual(financialView([paid]), { count: '0 requisições', expected: '0.00', rows: ['fixo | 500.00 | Quitado'] });
  assert.equal(requisitionStatusOf({ ...paid, stage: 'Recursal' }, paid), 'repassado');
  for (const empty of [undefined, null, {}, { requisitionType: ' ', requisitionAmount: '' }, { requisitionStatus: 'requisitado' }]) assert.equal(hasRequisition(empty), false, JSON.stringify(empty));
});

test('R41M-F-01: salvar o processo só grava situação quando há requisição', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    await inBothModes(async mode => {
      for (const [who, person] of [['titular', people.titular], ['financeiro', people.financeiro]]) {
        const summary = mode === 'enforced' && who === 'financeiro';
        await write({ audit: [], processes: [FIXED] });
        const tab = await openTab(person, context.url);
        // O navegador não envia campo desativado; a aba aberta desde antes da correção ainda envia a situação automática.
        const save = async (change, stored = tab.find('processes', 'p1')) => {
          const form = Object.fromEntries(Object.entries({ number: CASE, client: 'Ana Teste', secrecy: 'false', ...stored, ...change }).map(([name, value]) => [name, String(value ?? '')]));
          assert.ok(tab.feature.saveProcess(form, stored), JSON.stringify(tab.toasts));
          assert.deepEqual(await tab.flush(), []);
          return (await read()).processes.find(({ client }) => client === form.client);
        };
        const label = `${who} ${mode}`;
        for (const change of [{ judicialPhase: 'Recursal' }, { judicialPhase: 'Acordo', requisitionType: '', requisitionAmount: '', requisitionStatus: 'requisitado' }]) {
          const saved = await save(change);
          assert.deepEqual([saved.requisitionStatus, saved.feeAmount, saved.judicialPhase], ['', 500, summary ? 'Conhecimento' : change.judicialPhase], label);
          assert.deepEqual(financialView([saved]), FEES_ONLY, label);
        }
        const requested = await save({ requisitionType: 'rpv_federal', requisitionAmount: '10000', requisitionStatus: 'aguardando_deposito' });
        assert.deepEqual([requested.requisitionType, requested.requisitionAmount, requested.requisitionStatus], ['rpv_federal', 10000, 'aguardando_deposito'], label);
        assert.equal(financialView([requested]).count, '1 requisição', label);
        const removed = await save({ requisitionType: '', requisitionAmount: '' });
        assert.equal(removed.requisitionStatus, '', `${label}: sem a requisição, a situação dela sai junto`);
        if (who !== 'titular') continue; // O perfil Financeiro não cadastra processo.
        const created = await save({ number: '', client: 'Bia Teste', feeAmount: '900', requisitionStatus: 'requisitado' }, {});
        assert.equal(created.requisitionStatus, '', `${label}: processo novo`);
        assert.deepEqual(financialView([created]).count, '0 requisições', label);
      }
    });
  }, ['financeiro'], { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
});

const inspector = (item, timeMinutes = 0) => renderInspector({
  item, summary: { openTasks: 0, linkedIntimations: 0, timeMinutes }, escapeHtml: value => String(value ?? ''), formatDate: value => String(value || '—'),
  formatMinutes: minutes => (minutes ? `${minutes}m` : '')
});

test('R41M-F-01: painel, linha do tempo e busca não citam requisição que não existe', async () => {
  for (const [more, shown] of [[{ requisitionStatus: 'requisitado' }, false], [{ requisitionType: 'rpv_federal', requisitionStatus: 'requisitado' }, true]]) {
    const process = { ...FIXED, ...more, createdAt: '2098-01-02T10:00:00.000Z' };
    assert.equal(/<dt>Requisição<\/dt>/.test(inspector(process)), shown);
    const terms = buildLegalTimeline({}, process).find(({ title }) => title === 'Dados financeiros registrados');
    assert.equal(/requisitado/.test(terms.detail), shown, terms.detail);
    assert.equal(/requisitado/.test(JSON.stringify(await buildSearchEntries({ processes: [process] }))), shown);
  }
});

test('R41M-F-05: o painel do perfil Financeiro não chama de público o processo sigiloso, e tempo sem apontamento é zero', () => {
  const panel = secrecy => inspector(projectFinancialProcess({ ...FIXED, secrecy }));
  assert.equal(panel(true), panel(false), 'o texto é o mesmo com e sem sigilo');
  assert.match(panel(true), /class="process-visibility">Resumo financeiro</);
  assert.doesNotMatch(panel(true), /Consulta pública|Segredo de justiça/);
  assert.match(inspector(FIXED), />Consulta pública</);
  assert.match(inspector({ ...FIXED, secrecy: true }), /Segredo de justiça/);
  assert.match(inspector(FIXED), /<strong>0m<\/strong><span>Tempo apontado/);
  assert.match(inspector(FIXED, 30), /<strong>30m<\/strong><span>Tempo apontado/);
});

test('R41M-F-04: o aviso longo fica tempo bastante para ler, e o curto continua como estava', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown = new Set();
  const element = () => ({ appendChild() {}, addEventListener() {}, classList: { add() {} }, remove() { shown.delete(this); } });
  const { document } = globalThis;
  globalThis.document = { createElement: element, getElementById: () => ({ appendChild: toast => shown.add(toast), querySelectorAll: () => [] }) };
  try {
    const visibleFor = (length, action) => {
      Toast.show('a'.repeat(length), 'warning', action);
      let elapsed = 0;
      while (shown.size && elapsed < 60000) { t.mock.timers.tick(100); elapsed += 100; }
      return elapsed;
    };
    const action = { label: 'Desfazer', onClick() {} };
    for (const length of [0, 30, 71]) assert.equal(visibleFor(length), 4300, `${length} letras`);
    assert.equal(visibleFor(30, action), 7000);
    assert.ok(visibleFor(388) >= 20000, 'o maior aviso do JSON');
    assert.ok(visibleFor(388, action) >= 20000);
    assert.equal(visibleFor(5000), 30000, 'nenhum aviso passa de meio minuto');
  } finally { globalThis.document = document; }
});
