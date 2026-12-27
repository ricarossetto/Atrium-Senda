/**
 * Rodada 41O — observações da revisão da 41N (REV41N-OBS-01 a OBS-04): retirar a requisição de processo com valor da causa,
 * "Pago e Repassado" antigo que travava o formulário, a mesma conta em todas as telas e as proteções que estavam sem teste.
 *
 * Servidor, Store, formulário, Financeiro e área de trabalho reais, com dados sintéticos e sem rede externa. O formulário
 * na tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createGlobalSearch } from '../js/components/global-search.js';
import { buildClientContext } from '../js/core/client-context.js';
import { hasOwnRequisition, hasRequisition, requisitionGross, requisitionStatusOf, requisitionToSave } from '../js/core/plan-access.js';
import { createFinancialFeature } from '../js/features/financial.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { reconcileTjrsSnapshot } from '../lib/judicial/tjrs-sidecar-client.mjs';
import { projectFinancialProcess } from '../lib/office/access-control.mjs';
import { buildSearchEntries, SEARCH_INDEX_VERSION, SearchIndex } from '../lib/search-index.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';
import { dashboardFees, financialView, processForm } from './r41o-form.mjs';

const CASE = '5001111-04.2099.8.21.0001';
const BASE = { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento' };
const CASE_VALUE = { ...BASE, economicValue: 45000, feeType: 'exito', feePercentage: 30, feeStatus: 'pendente' };
const REQUESTED = { ...CASE_VALUE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
const NOTHING = { count: '0 requisições', expected: '0.00', rows: [] };
const PRO = { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } };

/** Repete o caso para o titular e o perfil Financeiro, com o acesso por processo desligado e ligado. */
const forEveryone = run => scenario(async ({ context, people, read, write, inBothModes }) => {
  await inBothModes(async mode => {
    for (const who of ['titular', 'financeiro']) {
      const start = async process => {
        await write({ audit: [], processes: [process] });
        const tab = await openTab(people[who], context.url);
        assert.equal(Boolean(tab.find('processes', 'p1').financeSummary), mode === 'enforced' && who === 'financeiro');
        return { tab, form: processForm(tab, read) };
      };
      await run({ start, label: `${who} ${mode}` });
    }
  });
}, ['financeiro'], PRO);

test('REV41N-OBS-01: retirar tipo e valor retira a requisição, mesmo com valor da causa no processo', async () => {
  assert.deepEqual(financialView([REQUESTED]), { count: '1 requisição', expected: '3000.00', rows: ['RPV / Alvará (30%) | 10000.00 | Aguardando Depósito'] });
  await forEveryone(async ({ start, label }) => {
    for (const requisitionStatus of ['aguardando_deposito', 'disponivel_saque', 'repassado', 'requisitado']) {
      // `rpvAmount` é a cópia que a migração antiga deixa ao lado do valor.
      const { form } = await start({ ...REQUESTED, requisitionStatus, rpvAmount: 10000 });
      form.open('p1').set({ requisitionType: '', requisitionAmount: '' });
      assert.deepEqual(form.status().slice(0, 2), [true, ''], `${label}: ${requisitionStatus}`);
      const removed = await form.save();
      assert.deepEqual([removed.requisitionType, removed.requisitionAmount, removed.rpvAmount, removed.requisitionStatus, removed.economicValue], ['', null, null, '', 45000], `${label}: ${requisitionStatus}`);
      assert.deepEqual(financialView([removed]), NOTHING, `${label}: ${requisitionStatus}`);
      const edited = await form.open('p1').set({ feeNotes: 'Condição sintética' }).save();
      assert.deepEqual([edited.requisitionStatus, edited.feeNotes], ['', 'Condição sintética'], label);
      assert.deepEqual(financialView([edited]), NOTHING, `${label}: continua retirada na edição seguinte`);
    }
    // Só um dos dois retirado: a requisição continua, com a situação que tinha.
    const { form } = await start(REQUESTED);
    const kept = await form.open('p1').set({ requisitionType: '' }).save();
    assert.deepEqual([kept.requisitionAmount, kept.requisitionStatus], [10000, 'aguardando_deposito'], label);
    // Retirar e informar de novo, antes de salvar, mantém a escolha feita.
    form.open('p1').set({ requisitionAmount: '' }).set({ requisitionAmount: '8000' });
    assert.deepEqual(form.status(), [false, 'aguardando_deposito', 5], label);
  });
});

test('REV41N-OBS-01: requisição antiga, só com o valor no campo antigo, muda de situação sem sumir e pode ser retirada', async () => {
  const old = { ...BASE, economicValue: 2000, feePercentage: 20, requisitionStatus: 'disponivel_saque' };
  await scenario(async ({ context, people, read, write }) => {
    const start = async () => {
      await write({ processes: [old] });
      return processForm(await openTab(people.titular, context.url), read);
    };
    const untouched = await (await start()).open('p1').set({ judicialPhase: 'Recursal' }).save();
    assert.deepEqual([untouched.requisitionStatus, untouched.requisitionAmount], ['disponivel_saque', null]);
    assert.deepEqual(financialView([untouched]).rows, ['RPV / Alvará (20%) | 2000.00 | Disponível para Saque']);

    const requested = await (await start()).open('p1').set({ requisitionStatus: 'requisitado' }).save();
    assert.deepEqual([requested.requisitionStatus, requested.requisitionAmount], ['requisitado', 2000]);
    assert.deepEqual(financialView([requested]), { count: '1 requisição', expected: '400.00', rows: ['RPV / Alvará (20%) | 2000.00 | Requisitado / Expedido'] });

    const removed = await (await start()).open('p1').set({ requisitionStatus: '' }).save();
    assert.equal(removed.requisitionStatus, '');
    assert.deepEqual(financialView([removed]), NOTHING);
  }, ['gestor'], PRO);
});

test('REV41N-OBS-01 e OBS-04: valor da causa que chega do TJRS ou da planilha não vira requisição', () => {
  // O caso mais comum de processo importado: valor da causa e nenhuma situação.
  for (const requisitionStatus of [undefined, null, '', ' ']) {
    assert.equal(hasRequisition({ ...CASE_VALUE, requisitionStatus }), false);
    assert.deepEqual(financialView([{ ...CASE_VALUE, requisitionStatus }]), NOTHING);
  }

  const waiting = { ...BASE, feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente', requisitionStatus: 'aguardando_deposito' };
  const onlyFees = { count: '0 requisições', expected: '500.00', rows: ['fixo | 500.00 | A Faturar'] };
  assert.deepEqual(financialView([waiting]), onlyFees);
  const snapshot = (value, hash) => ({ metadata: { cnj: CASE.replace(/\D/g, ''), court: 'TJRS', value }, parties: [], movements: [], provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2099-06-01T10:00:00Z', sha256Payload: hash.repeat(64) } });
  const synced = reconcileTjrsSnapshot(waiting, snapshot(45000, 'a')).process;
  assert.deepEqual([synced.economicValue, synced.requisitionStatus], [45000, 'aguardando_deposito'], 'o valor da causa e a situação ficam gravados');
  assert.deepEqual(financialView([synced]), onlyFees);
  assert.deepEqual(financialView([reconcileTjrsSnapshot(synced, snapshot(50000, 'b')).process]), onlyFees, 'a consulta seguinte, com outro valor, não desfaz a marca');
  assert.deepEqual(financialView([reconcileTjrsSnapshot({ ...waiting, economicValue: 45000 }, snapshot(45000, 'a')).process]), onlyFees, 'valor recebido antes desta regra é reconhecido na consulta seguinte');
  const { economicValueIsCaseValue, ...unmarked } = synced;
  const repeated = reconcileTjrsSnapshot(unmarked, snapshot(45000, 'a'));
  assert.deepEqual([repeated.changed, financialView([repeated.process])], [true, onlyFees], 'também quando o tribunal não trouxe nada de novo');
  assert.equal(reconcileTjrsSnapshot(repeated.process, snapshot(45000, 'a')).changed, false, 'e só uma vez');
  const old = { ...waiting, economicValue: 2000 };
  assert.equal(financialView([reconcileTjrsSnapshot(old, snapshot(45000, 'a')).process]).count, '1 requisição', 'a requisição antiga, com outro valor, continua');
  assert.equal(reconcileTjrsSnapshot(waiting, snapshot(undefined, 'a')).process.economicValueIsCaseValue, undefined, 'sem valor no tribunal, nada é marcado');

  const imported = (stored, incoming) => {
    const store = { state: { processes: [stored] } };
    createProcessesFeature({ store, documentRef: { getElementById: () => null, documentElement: { dataset: {} } } }).upsertExternalProcess({ number: CASE, ...incoming });
    return store.state.processes[0];
  };
  assert.deepEqual(financialView([imported(waiting, { economicValue: 45000, source: 'Planilha' })]), onlyFees);
  assert.equal(financialView([imported(old, { economicValue: 45000, economicValueIsCaseValue: true, source: 'Planilha' })]).count, '1 requisição', 'o valor que já estava não muda, nem o que ele significa');
  assert.equal(imported(BASE, { economicValue: 2000, requisitionStatus: 'disponivel_saque' }).economicValueIsCaseValue, undefined, 'registro externo que já traz a requisição antiga');
});

test('REV41N-OBS-02: "Pago e Repassado" sem requisição não trava o formulário, e cobrar de novo volta a contar', async () => {
  const paid = { ...BASE, requisitionStatus: 'repassado' };
  const charged = { count: '0 requisições', expected: '1200.00', rows: ['fixo | 1200.00 | A Faturar'] };
  await forEveryone(async ({ start, label }) => {
    let { form } = await start(paid);
    form.open('p1');
    assert.deepEqual(form.status(), [false, 'repassado', 2], `${label}: pode manter ou retirar`);
    form.set({ feeType: 'fixo', feeAmount: '1200', feeStatus: 'pendente' });
    assert.deepEqual(form.status().slice(0, 2), [false, ''], `${label}: a mudança aparece antes de salvar`);
    const saved = await form.save();
    assert.deepEqual([saved.requisitionStatus, saved.feeAmount, saved.feeStatus], ['', 1200, 'pendente'], label);
    assert.deepEqual(financialView([saved]), charged, label);
    assert.equal(dashboardFees([saved]), charged.expected, label);

    // Já estava como pendente: mudar o valor basta.
    ({ form } = await start({ ...paid, feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente' }));
    assert.deepEqual(financialView([await form.open('p1').set({ feeAmount: '1200' }).save()]), charged, label);

    // Retirar à mão também vale.
    ({ form } = await start({ ...paid, feeType: 'fixo', feeAmount: 1200, feeStatus: 'pendente' }));
    assert.deepEqual(financialView([await form.open('p1').set({ requisitionStatus: '' }).save()]), charged, label);
  });
});

test('REV41N-OBS-02: a quitação antiga continua quando ninguém a retira', async () => {
  const paid = { ...BASE, feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente', requisitionStatus: 'repassado' };
  const settled = { count: '0 requisições', expected: '0.00', rows: ['fixo | 500.00 | Quitado'] };
  await scenario(async ({ context, people, read, write }) => {
    const start = async (process = paid) => {
      await write({ processes: [process] });
      return processForm(await openTab(people.titular, context.url), read).open('p1');
    };
    assert.deepEqual(financialView([await (await start()).set({ judicialPhase: 'Recursal', feeNotes: 'Nota' }).save()]), settled);
    // Sem `feeStatus` gravado, o formulário mostra "Em dia", e isso não é uma escolha da pessoa.
    const { feeStatus, ...withoutStatus } = paid;
    assert.deepEqual(financialView([await (await start(withoutStatus)).set({ judicialPhase: 'Recursal' }).save()]), settled);

    let form = await start();
    form.set({ feeAmount: '1200' });
    assert.equal(form.status()[1], '');
    form.set({ feeAmount: '500' });
    assert.equal(form.status()[1], 'repassado', 'desfazer devolve a quitação');
    form.set({ feeAmount: '1200', requisitionStatus: 'repassado', feeMonthly: '10' });
    assert.equal(form.status()[1], 'repassado', 'a escolha feita à mão prevalece');
    form = await start();
    form.set({ feeStatus: 'quitado' });
    assert.equal(form.status()[1], 'repassado');

    // Requisição nova informada e retirada na mesma edição: a situação volta ao que estava.
    form = await start();
    form.set({ requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito' });
    assert.deepEqual(form.status(), [false, 'aguardando_deposito', 5]);
    form.set({ requisitionType: '' });
    assert.deepEqual(form.status(), [false, 'repassado', 2]);
    assert.equal((await form.save()).requisitionStatus, 'repassado');

    // Requisição verdadeira já paga: os honorários do formulário não mexem na situação dela.
    form = await start({ ...paid, requisitionType: 'rpv_federal', requisitionAmount: 1000 });
    form.set({ feeAmount: '1200', feeStatus: 'aguardando_exito' });
    assert.deepEqual(form.status(), [false, 'repassado', 5]);
  }, ['gestor'], PRO);

  assert.equal(requisitionStatusOf({ ...paid, stage: 'Recursal' }, paid), 'repassado');
  assert.deepEqual(requisitionToSave({ ...paid, requisitionStatus: 'aguardando_deposito' }, paid), { requisitionStatus: '' }, 'sem requisição, outra etapa dela não é gravada');
  assert.deepEqual(requisitionToSave({ ...CASE_VALUE, requisitionStatus: 'aguardando_deposito' }, CASE_VALUE), { requisitionStatus: '' }, 'nem transforma o valor da causa em requisição');
});

test('REV41N-OBS-02: lançar os honorários como pendentes no Financeiro também retira a quitação antiga', async () => {
  const { FormData, document } = globalThis;
  globalThis.FormData = class { constructor(form) { this.values = form.values; } get(name) { return this.values[name] ?? null; } };
  try {
    const launch = async (process, status, entryType = 'fixo') => {
      const store = { state: { processes: [structuredClone(process)], contacts: [], officeExpenses: [], audit: [] }, upsert() {}, save() {}, audit() {}, flushWithResult: async () => ({ ok: true, discardedCollections: [] }) };
      const feature = createFinancialFeature({
        store, documentRef: { getElementById: () => null, querySelectorAll: () => [], body: { style: {} }, documentElement: { dataset: {} } },
        normalizeText: String, escapeHtml: String, formatCurrency: String, showToast() {}
      });
      await feature.handleEntrySubmit({ preventDefault() {}, currentTarget: { values: { processId: 'p1', entryType, status, grossAmount: '1200', feePercentage: '30' } } });
      return store.state.processes[0];
    };
    const paid = { ...BASE, requisitionStatus: 'repassado' };
    const fees = await launch(paid, 'pendente');
    assert.deepEqual([fees.feeAmount, fees.requisitionStatus], [1200, '']);
    assert.deepEqual(financialView([fees]).rows, ['fixo | 1200.00 | A Faturar']);
    assert.equal((await launch(paid, 'quitado')).requisitionStatus, 'repassado');
    assert.equal((await launch({ ...paid, requisitionAmount: 1000 }, 'pendente')).requisitionStatus, 'repassado', 'a requisição de verdade não muda');
  } finally { Object.assign(globalThis, { FormData, document }); }
});

const inspector = item => renderInspector({ item, summary: { openTasks: 0, linkedIntimations: 0, timeMinutes: 0 }, escapeHtml: value => String(value ?? ''), formatDate: value => String(value || '—'), formatMinutes: String });

test('REV41N-OBS-03: valor da causa não é honorário previsto em nenhuma tela', () => {
  const contracted = process => [
    /<strong>([^<]*)<\/strong><span>Honorários contratados/.exec(inspector(process))?.[1],
    buildClientContext({ processes: [{ ...process, contactId: 'c1' }] }, { id: 'c1', name: 'Ana Teste', contactRole: 'cliente' }).financialSummary.contracted
  ];
  for (const requisitionStatus of ['', 'requisitado']) {
    const process = { ...CASE_VALUE, requisitionStatus };
    assert.equal(requisitionGross(process), 0);
    assert.deepEqual([financialView([process]).expected, dashboardFees([process]), ...contracted(process)], ['0.00', '0.00', 'R$ 0,00', 0], 'importado e salvo pelo formulário antigo');
  }
  assert.deepEqual([financialView([REQUESTED]).expected, dashboardFees([REQUESTED]), ...contracted(REQUESTED)], ['3000.00', '3000.00', 'R$ 3.000,00', 3000], 'requisição de verdade');
  const old = { ...CASE_VALUE, economicValue: 2000, requisitionStatus: 'disponivel_saque' };
  assert.deepEqual([financialView([old]).expected, dashboardFees([old]), ...contracted(old)], ['600.00', '600.00', 'R$ 600,00', 600], 'requisição antiga');
  const withAmount = { ...CASE_VALUE, feeAmount: 500 };
  assert.deepEqual([financialView([withAmount]).expected, dashboardFees([withAmount])], ['500.00', '500.00'], 'êxito com valor informado');
  assert.equal(hasOwnRequisition(CASE_VALUE), false);

  // O perfil Financeiro com acesso por processo não recebe o valor da causa, e as duas telas dele concordam.
  for (const process of [CASE_VALUE, old, { ...CASE_VALUE, economicValueIsCaseValue: true }]) {
    const summary = projectFinancialProcess(process);
    assert.doesNotMatch(JSON.stringify(summary), /economicValue|45000|2000/);
    assert.deepEqual([financialView([summary]).expected, dashboardFees([summary])], ['0.00', '0.00']);
  }
});

test('REV41N-OBS-04: o índice de busca anterior à regra da requisição é recusado e refeito', async () => {
  const state = { processes: [{ ...BASE, feeType: 'fixo', feeAmount: 500, requisitionStatus: 'requisitado' }] };
  const entries = await buildSearchEntries(state);
  assert.equal(SEARCH_INDEX_VERSION, 20);
  assert.equal(new SearchIndex({ snapshot: { version: 20, sourceRevision: 7, entries } }).status.healthy, true);
  const old = new SearchIndex({ snapshot: { version: 19, sourceRevision: 7, entries: [{ ...entries[0], fields: [] }] } });
  assert.equal(old.status.healthy, false, 'versão 19');
  const { rebuilt, version } = await old.ensure({ state, revision: 7 });
  assert.deepEqual([rebuilt, version, old.snapshot.entries.length], [true, 20, entries.length], 'refeito mesmo sem mudança no acervo');
});

test('REV41N-OBS-04: a busca da tela não encontra pela situação a requisição que não existe', async () => {
  const { document } = globalThis;
  const element = () => ({ classList: { add() {}, remove() {}, contains: () => false, toggle() {} }, setAttribute() {}, removeAttribute() {}, querySelectorAll: () => [], querySelector: () => null, dataset: {}, innerHTML: '' });
  const elements = { globalSearch: element(), searchPaletteResults: element(), globalSearchPalette: element() };
  globalThis.document = { getElementById: id => elements[id] || null };
  try {
    const found = async process => {
      const search = createGlobalSearch({ getState: () => ({ processes: [process] }), normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String });
      return (await search.perform('requisitado')).filter(({ entityType }) => entityType === 'financial').length;
    };
    const saved = { ...BASE, feeType: 'fixo', feeAmount: 500, requisitionStatus: 'requisitado' };
    assert.equal(await found(saved), 0);
    assert.equal(await found({ ...saved, economicValue: 45000 }), 0);
    assert.equal(await found({ ...saved, requisitionAmount: 10000 }), 1);
  } finally { globalThis.document = document; }
});

test('REV41N-OBS-04: a lista clássica não chama de público o processo que o perfil Financeiro vê em resumo', t => {
  const { KellerAuth } = globalThis;
  t.after(() => { globalThis.KellerAuth = KellerAuth; });
  globalThis.KellerAuth = { currentUser: {}, secureFetch: async () => ({ ok: false, json: async () => ({}) }) };
  const list = process => {
    const body = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
    createProcessesFeature({
      store: { state: { processes: [process], contacts: [] } }, windowRef: {},
      documentRef: { getElementById: id => (id === 'processTableBody' ? body : null), querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } },
      normalizeText: value => String(value || '').toLowerCase(), escapeHtml: value => String(value ?? ''), formatDate: value => String(value || '—'), formatMinutes: String, totalTimeMinutes: () => 0,
      sortRecords: records => records, updateTableSortHeaders() {}, showToast() {}, getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false
    }).render();
    assert.match(body.innerHTML, /Ana Teste/);
    return body.innerHTML;
  };
  const summary = secrecy => list(projectFinancialProcess({ ...BASE, secrecy }));
  assert.match(summary(true), /Resumo financeiro/);
  assert.doesNotMatch(summary(true), /Consulta pública|Segredo de justiça/);
  assert.equal(summary(true), summary(false), 'o texto é o mesmo com e sem sigilo');
  assert.match(list(BASE), /Consulta pública/);
  assert.match(list({ ...BASE, secrecy: true }), /Segredo de justiça/);
});
