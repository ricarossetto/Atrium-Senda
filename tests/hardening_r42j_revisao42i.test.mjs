/**
 * Rodada 42J — observações da revisão da 42I (REV42I-OBS-01 a OBS-05) e as lacunas de teste que ela apontou.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createConfigurationFeature } from '../js/features/configuration.js';
import { createContactsFeature } from '../js/features/contacts.js';
import { ENTRY_NOTICE_PAUSE } from '../js/features/financial.js';
import { createLeadsFeature } from '../js/features/leads.js';
import { FEE_HINT_PAUSE } from '../js/features/processes.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { financialView, processForm } from './r41o-form.mjs';
import { financialEntry } from './r42a-financial.mjs';
import { documentGenerator, launch, receipt, withForm } from './r42e-fees.mjs';
import { directory, processList } from './r42i-list.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
const PARCELS = [{ id: 'i1', amount: 500, status: 'pendente', dueDate: '2099-07-01' }];

/** O aviso em destaque do lançamento. */
const notice = ({ fields }) => fields.finEntryNotice.textContent;
/** O lançamento como a pessoa o faz: tipo, processo, valor, percentual e, se ela mudar, a situação. */
const record = (process, type, gross, { percentage = '', status = '' } = {}) => {
  const entry = launch(process, type, gross, percentage);
  if (status) entry.type({ finStatusSelect: status });
  return entry;
};

const MONTHLY = { ...REQUEST, feeType: 'mensal', feeMonthly: 800, feeStatus: 'em_dia' };
const KEEP = 'Se a mensalidade está em dia, escolha "Em dia".';
const ONLY_MONTHLY = 'O processo guarda uma mensalidade só: para manter a atual, não salve este lançamento.';
const EDIT = 'Para manter o que o processo já tem, edite-o.';
const discounts = (amount, status = 'Pendente') => `Com "${status}", a prestação de contas desconta ${amount} do cliente, mesmo que ele já tenha pago.`;
const GAP = ['R$ 10.000,00', 'R$ [VALOR DOS HONORÁRIOS]', 'R$ [VALOR LÍQUIDO]'];

test('REV42I-OBS-01: mensalidade "Em dia" que deixa de estar gera aviso, e o aviso diz o que o recibo passa a descontar', async () => {
  const back = (status = 'Pendente') => `Este lançamento volta a mensalidade de Em dia para ${status}.`;
  for (const [process, gross, status, text, before, after] of [
    // O caso da revisão: lançar a mensalidade do mês seguinte fazia o recibo descontar R$ 800,00 em silêncio.
    [MONTHLY, '800', '', `${back()} ${discounts('800.00')} ${KEEP}`, GAP, ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    [MONTHLY, '800', 'aguardando_exito', `${back('Aguardando êxito')} ${discounts('800.00', 'Aguardando êxito')} ${KEEP}`, GAP, ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    // Continua "Em dia", ou a situação escolhida quita: o recibo continua com a lacuna.
    [MONTHLY, '800', 'em_dia', '', GAP, GAP],
    [MONTHLY, '800', 'quitado', '', GAP, GAP],
    // Não estava "Em dia": o recibo já descontava.
    [{ ...MONTHLY, feeStatus: 'pendente' }, '800', '', '', ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00'], ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    [{ ...MONTHLY, feeStatus: 'aguardando_exito' }, '800', '', '', ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00'], ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    // O valor muda junto: o aviso cita o valor novo, que é o do recibo.
    [MONTHLY, '900', '', `Este lançamento substitui a mensalidade de 800.00 por 900.00 e volta a situação de Em dia para Pendente. ${discounts('900.00')} ${KEEP} ${ONLY_MONTHLY}`, GAP, ['R$ 10.000,00', 'R$ 900,00', 'R$ 9.100,00']],
    [MONTHLY, '900', 'em_dia', `Este lançamento substitui a mensalidade de 800.00 por 900.00. ${ONLY_MONTHLY}`, GAP, GAP],
    [MONTHLY, '0', '', `Este lançamento substitui a mensalidade de 800.00 por 0.00 e volta a situação de Em dia para Pendente. ${KEEP} ${ONLY_MONTHLY}`, GAP, ['R$ 10.000,00', 'R$ 0,00', 'R$ 10.000,00']],
    // O tipo muda junto: misto que somava a mensalidade, e processo sem tipo.
    [{ ...MONTHLY, feeType: 'misto', feeAmount: 1200 }, '800', '', `Este lançamento substitui a mensalidade de 800.00, muda o tipo para Mensal e volta a situação de Em dia para Pendente, e o valor fixo de 1200.00 deixa de contar. ${discounts('800.00')} ${KEEP} ${EDIT}`, GAP, ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    [{ ...MONTHLY, feeType: '' }, '800', '', `Este lançamento substitui a mensalidade de 800.00, muda o tipo para Mensal e volta a situação de Em dia para Pendente. ${discounts('800.00')} ${KEEP} ${EDIT}`, GAP, ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    // Recebimento ou parcelas mantêm a lacuna: a situação volta, mas o recibo não muda.
    [{ ...MONTHLY, receipts: [{ id: 'r1', amount: 800, status: 'recebido' }] }, '800', '', `${back()} ${KEEP}`, GAP, GAP],
    [{ ...MONTHLY, feeInstallments: PARCELS }, '800', '', `${back()} O previsto continua sendo a soma das parcelas. ${KEEP}`, GAP, GAP],
    [{ ...MONTHLY, receipts: [{ id: 'r1', amount: 800, status: 'estornado' }] }, '800', '', `${back()} ${discounts('800.00')} ${KEEP}`, GAP, ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    // Requisição antiga, de valor não confirmado: o recibo não o usa, então a mensalidade é que conta nele.
    [{ ...MONTHLY, feeType: '', feePercentage: 30, requisitionAmount: undefined, economicValue: 45000 }, '800', '', `Este lançamento substitui a mensalidade de 800.00, muda o tipo para Mensal e volta a situação de Em dia para Pendente, e o êxito de 13500.00 deixa de contar. ${discounts('800.00')} ${KEEP} ${EDIT}`, ['R$ [VALOR BRUTO]', 'R$ [VALOR DOS HONORÁRIOS]', 'R$ [VALOR LÍQUIDO]'], ['R$ [VALOR BRUTO]', 'R$ 800,00', 'R$ [VALOR LÍQUIDO]']],
    [{ ...MONTHLY, feeType: 'exito', feePercentage: 0, requisitionAmount: undefined, economicValue: 45000 }, '800', '', `Este lançamento substitui a mensalidade de 800.00 e muda o tipo para Mensal. Para manter os dois, edite o processo.`, ['R$ [VALOR BRUTO]', 'R$ 0,00 (0%)', 'R$ [VALOR LÍQUIDO]'], ['R$ [VALOR BRUTO]', 'R$ 800,00', 'R$ [VALOR LÍQUIDO]']],
    // Sem requisição, o recibo ainda não tem líquido, mas a mensalidade já aparece nele como honorário a descontar.
    [{ ...BASE, feeType: 'mensal', feeMonthly: 800, feeStatus: 'em_dia' }, '800', '', `${back()} ${discounts('800.00')} ${KEEP}`, null, null],
    // "Em dia" sem mensalidade que conte é só a situação inicial do cadastro: não há pagamento a perder.
    [{ ...MONTHLY, feeMonthly: 0 }, '800', '', '', ['R$ 10.000,00', 'R$ 0,00', 'R$ 10.000,00'], ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']],
    [{ ...REQUEST, feeStatus: 'em_dia' }, '800', '', '', null, null],
    [{ ...MONTHLY, feeType: 'fixo', feeAmount: 1200 }, '800', '', `Este lançamento substitui a mensalidade de 800.00 e muda o tipo para Mensal, e o valor fixo de 1200.00 deixa de contar. Para manter tudo, edite o processo.`, ['R$ 10.000,00', 'R$ 1.200,00', 'R$ 8.800,00'], ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']]
  ]) {
    const label = JSON.stringify([process.feeType, process.feeAmount ?? null, process.feeMonthly ?? null, process.feeStatus, gross, status]);
    const entry = record(process, 'mensal', gross, { status });
    assert.equal(notice(entry), text, label);
    if (before) assert.deepEqual(receipt(process), before, `${label}: o recibo antes`);
    const saved = await entry.send();
    if (after) assert.deepEqual(receipt(saved), after, `${label}: o recibo depois`);
    assert.deepEqual([saved.feeType, saved.feeMonthly, saved.feeStatus, saved.feeAmount], ['mensal', Number(gross), status || 'pendente', process.feeAmount], `${label}: o que é gravado não muda`);
  }
  // O aviso acompanha a situação escolhida; sem valor digitado, ainda não há o que dizer.
  const entry = record(MONTHLY, 'mensal', '800');
  assert.notEqual(notice(entry), '');
  entry.type({ finStatusSelect: 'em_dia' });
  assert.equal(notice(entry), '');
  entry.type({ finStatusSelect: 'aguardando_exito' });
  assert.match(notice(entry), /^Este lançamento volta a mensalidade de Em dia para Aguardando êxito\./);
  entry.type({ finGrossInput: '' });
  assert.equal(notice(entry), '');
  // Fixo e êxito não têm essa regra: neles, "Em dia" é a situação inicial do cadastro, e o recibo já os descontava.
  assert.equal(notice(record({ ...REQUEST, feeType: 'fixo', feeAmount: 1200, feeStatus: 'em_dia' }, 'fixo', '1200')), '');
  assert.equal(notice(record({ ...REQUEST, feeType: 'exito', feePercentage: 30, feeStatus: 'em_dia' }, 'rpv', '10000')), '');
  // Quitação antiga e "Em dia" juntos: o que se perde é a quitação.
  assert.equal(notice(record({ ...BASE, feeType: 'mensal', feeMonthly: 800, feeStatus: 'em_dia', requisitionStatus: 'repassado' }, 'mensal', '800')), `Este lançamento volta a mensalidade de Quitado para Pendente. ${ONLY_MONTHLY}`);
  // Na edição, a situação está à vista de quem a muda.
  const editing = launch(MONTHLY, 'mensal', '');
  editing.feature.editRecord({ processId: 'p1', kind: 'rpv' });
  assert.equal(notice(editing), '');
});

test('REV42I-OBS-01: lançar êxito ou valor fixo sobre a mensalidade "Em dia" avisa só da troca, porque a situação do novo honorário é outra', () => {
  for (const [type, gross, options] of [['fixo', '1200', {}], ['exito', '10000', { percentage: '30' }]]) {
    const shown = notice(record(MONTHLY, type, gross, options));
    assert.match(shown, /a mensalidade de 800\.00 deixa de contar\./, type);
    assert.doesNotMatch(shown, /Em dia|prestação de contas/, type);
  }
});

test('REV42I-OBS-02: a região do aviso fica sempre na página, vazia, sem ocupar espaço nas duas interfaces', () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const css = name => readFileSync(new URL(`../css/${name}`, import.meta.url), 'utf8');
  for (const [id, own, module] of [['finEntryNotice', 'financial-entry-notice', 'financial'], ['docGenNotice', 'doc-preview-notice', 'documents']]) {
    // Sem `hidden` e sem nada dentro: um espaço já faria `:empty` falhar.
    assert.match(page, new RegExp(`<p class="v2-inline-alert is-warning ${own}" id="${id}" role="status"></p>`));
    const empty = [...`${css('portal.css')}\n${css(`views/ui-v2/${module}.css`)}`.matchAll(new RegExp(`[^{}]*\\.${own}:empty[^{}]*\\{([^}]*)\\}`, 'g'))].map(([, rules]) => rules);
    assert.equal(empty.length, 2, `${id}: interface clássica e atual`);
    for (const rules of empty) {
      assert.match(rules, /position: absolute/, id);
      assert.doesNotMatch(rules, /display|visibility/, `${id}: fora da tela, mas não da árvore de acessibilidade`);
    }
  }
  // Os módulos não escondem a região.
  const entry = record(MONTHLY, 'mensal', '900');
  assert.notEqual(notice(entry), '');
  entry.type({ finGrossInput: '800', finStatusSelect: 'em_dia' });
  assert.deepEqual([notice(entry), entry.fields.finEntryNotice.hidden], ['', false]);
  const generator = documentGenerator({ ...REQUEST, feeType: 'misto', feePercentage: 30, feeAmount: 3000 });
  const region = generator.elements.docGenNotice;
  assert.notEqual(generator.choose('contrato_honorarios').notice, '');
  assert.equal(region.hidden, undefined);
  // Gerar de novo o mesmo documento não escreve o mesmo aviso outra vez.
  let [written, text] = [0, region.textContent];
  Object.defineProperty(region, 'textContent', { get: () => text, set: value => { written += 1; text = value; } });
  generator.choose('contrato_honorarios');
  assert.equal(written, 0);
  assert.equal(generator.choose('procuracao').notice, '');
  assert.deepEqual([written, region.hidden], [1, undefined]);
});

test('REV42I-OBS-02: durante a digitação, o aviso espera a pausa, e só o texto final é anunciado', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** Digita algarismo por algarismo, só com o evento que a tecla gera, e devolve cada texto que o leitor de tela receberia. */
  const typing = (process, type, { percentage = '', open = '' } = {}) => {
    const entry = launch(process, type, open, percentage);
    const region = entry.fields.finEntryNotice;
    const said = [];
    let text = region.textContent;
    Object.defineProperty(region, 'textContent', { get: () => text, set: value => { said.push(value); text = value; } });
    const press = (id, value, pause = 150) => {
      entry.fields[id].value = value;
      for (const listener of entry.fields[id].listeners) listener();
      t.mock.timers.tick(pause);
    };
    return { ...entry, said, press, keys: (id, value, pause) => { for (let size = 1; size <= value.length; size += 1) press(id, value.slice(0, size), pause); }, rest: () => t.mock.timers.tick(ENTRY_NOTICE_PAUSE) };
  };
  const monthly = { ...BASE, feeType: 'mensal', feeMonthly: 800 };
  const success = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
  const replaces = value => `Este lançamento substitui a mensalidade de 800.00 por ${value}. ${ONLY_MONTHLY}`;
  // Os três casos da revisão: antes, 4, 2 e 5 textos.
  for (const [process, type, value, said] of [
    [{ ...REQUEST, requisitionAmount: 10850 }, 'rpv', '10850', []],
    [monthly, 'mensal', '800', []],
    [success, 'rpv', '20000', ['O previsto passa a ser 30% da requisição: 6000.00, e não o êxito gravado de 3000.00.']],
    [monthly, 'mensal', '900', [replaces('900.00')]]
  ]) {
    const entry = typing(process, type);
    entry.keys('finGrossInput', value);
    assert.deepEqual(entry.said, [], `${type} ${value}: nada durante a digitação`);
    entry.rest();
    assert.deepEqual(entry.said, said, `${type} ${value}: depois da pausa`);
  }

  // A prévia não espera, e o aviso só surge depois da pausa inteira, contada da última tecla.
  const entry = typing(monthly, 'mensal');
  entry.press('finGrossInput', '9', 0);
  assert.equal(entry.fields.finSumFee.textContent, '9.00');
  t.mock.timers.tick(ENTRY_NOTICE_PAUSE - 1);
  assert.deepEqual(entry.said, []);
  entry.press('finGrossInput', '90', 0);
  t.mock.timers.tick(ENTRY_NOTICE_PAUSE - 1);
  assert.deepEqual(entry.said, []);
  t.mock.timers.tick(1);
  assert.deepEqual(entry.said, [replaces('90.00')]);
  // O aviso à vista só é trocado, ou retirado, depois da pausa; voltar ao mesmo valor antes dela não o repete.
  entry.keys('finGrossInput', '700');
  entry.press('finGrossInput', '90');
  entry.rest();
  assert.equal(entry.said.length, 1);
  entry.keys('finGrossInput', '800');
  assert.equal(entry.said.length, 1);
  entry.rest();
  assert.deepEqual(entry.said, [replaces('90.00'), '']);

  // Uma escolha atualiza na hora e dispensa o que estava à espera.
  entry.press('finGrossInput', '900');
  entry.fields.finTypeSelect.value = 'despesa';
  entry.feature.updateModalSummary();
  entry.rest();
  assert.equal(entry.said.length, 2);
  entry.fields.finTypeSelect.value = 'mensal';
  entry.feature.updateModalSummary();
  assert.deepEqual(entry.said.slice(2), [replaces('900.00')]);

  // O percentual também é digitado. Fechar ou abrir outro lançamento não deixa um aviso atrasado.
  const rate = typing(success, 'exito', { open: '10000', percentage: '30' });
  rate.keys('finFeePctInput', '12.5');
  assert.deepEqual(rate.said, []);
  rate.rest();
  assert.equal(rate.said.length, 1);
  assert.match(rate.said[0], /troca o percentual de 30% por 12,5%/);
  rate.press('finFeePctInput', '20');
  rate.feature.closeEntryModal();
  rate.rest();
  assert.equal(rate.said.length, 1);
  rate.press('finFeePctInput', '25');
  rate.fields.finProcessSelect.value = '';
  rate.feature.openEntryModal();
  rate.rest();
  assert.deepEqual(rate.said.slice(1), ['']);
});

const portal = readFileSync(new URL('../js/portal.js', import.meta.url), 'utf8');
/** Um método ou uma função de `js/portal.js`, como está no arquivo, ligado ao que o teste oferece. */
const fromPortal = (pattern, wrap, scope) => new Function(...Object.keys(scope), `return ${wrap(pattern.exec(portal)[1])};`)(...Object.values(scope));
const documentWith = fields => ({ getElementById: id => fields[id] ?? null, querySelectorAll: () => [] });
const renderAllWith = document => fromPortal(/\n    (renderAll\(\) \{[\s\S]*?\n    \}),\n/, source => `{ ${source} }`, { document });
/** Abrir pela publicação: `onOpenProcess` ou `onOpenContact`. */
const openedFromPublication = (name, scope) => {
  const document = scope.document;
  const clearSearchField = fromPortal(/\n  (function clearSearchField\(id\) \{[\s\S]*?\n  \})\n/, source => `(${source})`, { document });
  return fromPortal(new RegExp(`\\n      ${name}: (\\w+ => \\{[\\s\\S]*?\\n      \\}),\\n`), source => `(${source})`, { clearSearchField, getPublicationsFeature: () => ({ closeDetail() {} }), ...scope });
};

test('REV42I-OBS-05: o processo aberto por uma publicação continua na lista depois do redesenho', t => {
  const list = processList(t, directory);
  const document = documentWith({ processSearch: list.search });
  const App = renderAllWith(document);
  Object.assign(App, {
    currentView: 'inbox', isStateReadyForRender: () => true, syncViewLoadingState() {}, renderOfficeIdentity() {}, renderDashboardMetrics() {},
    switchView(view) { App.currentView = view; App.renderProcesses(list.search.value); },
    renderProcesses: (query = '') => list.feature.render(query)
  });
  // A busca ficou no campo: só a Bia. A publicação é da Ana.
  list.search.value = 'bia';
  list.feature.handleSort('id');
  App.renderProcesses('bia');
  const ana = list.processes[0];
  assert.deepEqual([ana.client, list.rows.includes(ana.id), list.feature.pagination.total], ['Ana Teste', false, 60]);
  openedFromPublication('onOpenProcess', { document, App })(ana);
  const whole = () => assert.deepEqual([App.currentView, list.search.value, list.rows.includes(ana.id), list.feature.pagination.total], ['processes', '', true, 90]);
  whole();
  App.renderAll();
  whole();
  // Sem processo, nada muda, nem a busca.
  list.search.value = 'bia';
  openedFromPublication('onOpenProcess', { document, App })(null);
  assert.equal(list.search.value, 'bia');
});

test('REV42I-OBS-05: abrir o contato pela publicação também retira o texto da busca anterior', () => {
  const search = { value: 'busca anterior' };
  const calls = [];
  const App = { switchView: view => calls.push(['tela', view, search.value]), renderContacts: query => calls.push(['lista', query, search.value]) };
  const feature = { setRoleFilter: role => calls.push(['papel', role]), selectContact: id => calls.push(['contato', id, search.value]) };
  openedFromPublication('onOpenContact', { document: documentWith({ contactSearch: search }), App, getContactsFeature: () => feature })({ id: 'c1' });
  assert.deepEqual(calls, [['tela', 'contacts', ''], ['papel', 'all'], ['lista', '', ''], ['contato', 'c1', '']]);
});

/** As três listas de verdade, com três registros cada, e o texto "Bia" no campo de busca de todas. */
function searchedLists({ store: extra = {} } = {}) {
  const people = [['p1', 'Ana Teste'], ['p2', 'Bia Teste'], ['p3', 'Caio Teste']];
  const state = {
    processes: people.map(([id, client]) => ({ ...BASE, id, number: id, client, feeType: 'fixo', feeAmount: 100 })),
    contacts: people.map(([id, name]) => ({ id: id.replace('p', 'c'), name })),
    leads: people.map(([id, client]) => ({ id: id.replace('p', 'l'), client, status: 'novo' })),
    officeExpenses: [], audit: []
  };
  const store = { state, upsert() {}, save() {}, audit() {}, flushWithResult: async () => ({ ok: true, discardedCollections: [] }), ...extra };
  const entry = financialEntry(null, store);
  const field = () => ({ value: 'Bia', addEventListener() {} });
  Object.assign(entry.fields, { financialSearch: field(), contactSearch: field(), leadSearch: field(), financialTableBody: { innerHTML: '' }, contactTableBody: { innerHTML: '' }, leadTableBody: { innerHTML: '', querySelectorAll: () => [] }, financialEntryBackdrop: { classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {} } });
  const documentRef = { getElementById: id => entry.fields[id] || null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } };
  const common = { store, documentRef, normalizeText: value => String(value || '').toLowerCase(), escapeHtml: value => String(value ?? ''), formatDate: String, formatCurrency: String, sortRecords: records => records, updateTableSortHeaders() {} };
  const features = { financial: entry.feature, contacts: createContactsFeature(common), leads: createLeadsFeature(common) };
  // Quem aparece em cada lista, pela coluna do nome.
  const shown = view => people.map(([, name]) => name).filter(name => entry.fields[{ financial: 'financialTableBody', contacts: 'contactTableBody', leads: 'leadTableBody' }[view]].innerHTML.includes(name));
  return { ...entry, store, features, shown };
}
const ALL = ['Ana Teste', 'Bia Teste', 'Caio Teste'];

test('REV42I-OBS-03: salvar um lançamento e excluir uma despesa mantêm a busca do Financeiro', async () => {
  const entry = searchedLists();
  entry.feature.render('Bia');
  assert.deepEqual(entry.shown('financial'), ['Bia Teste']);
  entry.feature.openEntryModal();
  entry.type({ finTypeSelect: 'fixo', finProcessSelect: 'p2', finGrossInput: '500' });
  const saved = await entry.send();
  assert.deepEqual([saved.id, entry.store.state.processes[1].feeAmount, entry.shown('financial')], ['p1', 500, ['Bia Teste']]);
  assert.match(entry.fields.financialTableBody.innerHTML, /500\.00/, 'a lista foi redesenhada com o valor novo');

  entry.store.state.processes[1].expenses = [{ id: 'e1', description: 'Preparo', amount: 40, status: 'pendente' }];
  entry.feature.editRecord({ id: 'e1', processId: 'p2', kind: 'despesa' });
  let drawn = 0;
  const { render } = entry.feature;
  entry.feature.render = function (...args) { drawn += 1; return render.apply(this, args); };
  await entry.feature.deleteExpense();
  assert.deepEqual([entry.store.state.processes[1].expenses, drawn, entry.shown('financial')], [[], 1, ['Bia Teste']]);

  // Sem texto no campo, a lista volta inteira.
  entry.fields.financialSearch.value = '';
  entry.feature.openEntryModal();
  entry.type({ finTypeSelect: 'fixo', finProcessSelect: 'p2', finGrossInput: '600' });
  await entry.send();
  assert.deepEqual(entry.shown('financial'), ALL);
});

test('REV42I-OBS-03: redesenhar a tela e voltar a ela mantêm a busca do Financeiro, de Contatos e de Atendimentos', () => {
  const { fields, features, shown } = searchedLists();
  const document = { getElementById: id => fields[id] ?? null, querySelectorAll: () => [] };
  const other = new Proxy({}, { get: () => () => {} });
  const App = fromPortal(/\n    (switchView\(view[\s\S]*?\n    \},\n)/, source => `{ ${source} ${/\n    (renderAll\(\) \{[\s\S]*?\n    \}),\n/.exec(portal)[1]} }`, {
    document, window: { innerWidth: 1250, scrollTo() {}, location: {}, history: other }, reauthRunner: null, promptsFeature: null, getUiShellComponent: () => other, getProcessesFeature: () => other, getContactsFeature: () => other
  });
  const App2 = new Proxy(App, { get: (target, name) => target[name] ?? (() => {}) });
  Object.assign(App, {
    isStateReadyForRender: () => true,
    renderFinancial: (query = '') => features.financial.render(query), renderContacts: (query = '') => features.contacts.render(query), renderLeads: (query = '') => features.leads.render(query)
  });
  for (const view of ['financial', 'contacts', 'leads']) {
    const search = fields[`${{ financial: 'financial', contacts: 'contact', leads: 'lead' }[view]}Search`];
    App.currentView = 'dashboard';
    App2.switchView(view);
    assert.deepEqual([App.currentView, shown(view)], [view, ['Bia Teste']], `${view}: ao entrar na tela`);
    App2.renderAll();
    assert.deepEqual(shown(view), ['Bia Teste'], `${view}: ao redesenhar`);
    search.value = '';
    App2.renderAll();
    assert.deepEqual(shown(view), ALL, `${view}: sem texto`);
  }
  // O texto de uma lista não vai para as outras telas.
  const others = [];
  Object.assign(App, { currentView: 'documents', renderDocuments: (...args) => others.push(args) });
  for (const id of ['financialSearch', 'contactSearch', 'leadSearch']) fields[id].value = 'Bia';
  App2.renderAll();
  assert.deepEqual(others, [[undefined]]);
});

/** O formulário do processo só com o que a tela mostra, sem gravar. */
const shownForm = (process, options) => processForm({ store: { state: { processes: [structuredClone(process)], contacts: [], settings: {} } } }, null, options).open('p1');
const SUCCESS = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
const TO_SUCCESS = 'mude o tipo do processo para Êxito.';
const ERASE = 'apague esse valor no processo.';

test('REV42I-OBS-04: a troca de êxito para misto dá o mesmo conselho do contrato e do recibo, e segui-lo desfaz a soma dupla', async () => {
  const requested = { ...SUCCESS, ...REQUEST, requisitionAmount: 10850 };
  const doubled = (advice, parts, total) => `Mantivemos R$ 3.000,00 como parte fixa, porque não é 30% da requisição. O previsto passa a ${total}: ${parts}. Se R$ 3.000,00 for o êxito, ele está somado duas vezes: ${advice}`;
  for (const [process, advice, text] of [
    [requested, TO_SUCCESS, doubled(TO_SUCCESS, 'R$ 3.000,00 + 30% de R$ 10.850,00', 'R$ 6.255,00')],
    [{ ...requested, feeMonthly: 0 }, TO_SUCCESS, doubled(TO_SUCCESS, 'R$ 3.000,00 + 30% de R$ 10.850,00', 'R$ 6.255,00')],
    [{ ...requested, feeMonthly: 400 }, ERASE, doubled(ERASE, 'R$ 3.000,00 + R$ 400,00 de mensalidade + 30% de R$ 10.850,00', 'R$ 6.655,00')],
    [{ ...requested, feeInstallments: PARCELS }, TO_SUCCESS, `Mantivemos R$ 3.000,00 como parte fixa, porque não é 30% da requisição. O previsto continua sendo a soma das parcelas. Se R$ 3.000,00 for o êxito, ${TO_SUCCESS}`]
  ]) {
    const form = shownForm(process).set({ feeType: 'misto' });
    assert.deepEqual([form.shown('feeAmount'), form.highlighted('feeAmount')], [['3000', text], true]);
    // O contrato e o recibo do processo salvo assim terminam com o mesmo pedido.
    const contract = documentGenerator({ ...process, feeType: 'misto' }).choose('contrato_honorarios').notice;
    assert.ok(contract.endsWith(`ele está somado duas vezes: ${advice}`), contract);
  }
  // A mensalidade digitada na mesma edição muda o conselho; retirada, ele volta.
  const typed = shownForm(requested).set({ feeType: 'misto', feeMonthly: 400 });
  assert.ok(typed.shown('feeAmount')[1].endsWith(ERASE));
  assert.ok(typed.set({ feeMonthly: '' }).shown('feeAmount')[1].endsWith(TO_SUCCESS));

  // Seguir o conselho: o aviso sai, o previsto volta a ser só o êxito, e os dois documentos ficam completos.
  await withForm(async ({ open }) => {
    for (const [process, follow, fees, clause] of [
      [requested, { feeType: 'exito' }, 'R$ 3.255,00 (30%)', /Honorários contratuais de 30% \(quota litis\)/],
      [{ ...requested, feeMonthly: 400 }, { feeAmount: '' }, 'R$ 3.655,00 (R$ 400,00 de mensalidade + 30%)', /Honorários mistos no valor mensal de R\$ 400,00, acrescidos de 30%/]
    ]) {
      const form = await open(process);
      form.set({ feeType: 'misto' }).set(follow);
      assert.equal(form.highlighted('feeAmount'), false);
      const saved = await form.save();
      assert.equal(receipt(saved)[1], fees);
      const contract = documentGenerator(saved).choose('contrato_honorarios');
      assert.match(contract.text, clause);
      assert.deepEqual([contract.notice, documentGenerator(saved).choose('prestacao_contas_rpv').notice], ['', '']);
    }
  });
});

const PREVAILS = 'O previsto passa a ser 30% da requisição: R$ 150,00, e não o êxito gravado de R$ 3.000,00.';

test('REV42I-OBS-04: informar a requisição no processo avisa que o percentual sobre ela passa a valer, como no Financeiro', async () => {
  await withForm(async ({ open }) => {
    const form = (await open(SUCCESS)).set({ requisitionAmount: 500 });
    assert.deepEqual([form.shown('requisitionAmount'), form.highlighted('requisitionAmount')], [['500', PREVAILS], true]);
    assert.match(form.hintText('requisitionAmount'), /R\$\u00a0150,00/);
    // Só informa: grava o mesmo de antes, e o previsto é o que o aviso disse.
    const saved = await form.save();
    assert.deepEqual([saved.feeType, saved.feeAmount, saved.feePercentage, saved.requisitionAmount, financialView([saved]).expected], ['exito', 3000, 30, 500, '150.00']);
  });

  const requisition = (process, values) => shownForm(process).set(values).shown('requisitionAmount')[1];
  // Desfazer retira o aviso, por qualquer dos caminhos.
  const form = shownForm(SUCCESS);
  for (const undo of [{ requisitionAmount: '' }, { requisitionAmount: 10000 }, { feePercentage: '' }, { feePercentage: 0 }, { feeType: 'misto' }, { feeType: 'fixo' }]) {
    assert.equal(form.set({ feeType: 'exito', feePercentage: 30, requisitionAmount: 500 }).shown('requisitionAmount')[1], PREVAILS, JSON.stringify(undo));
    form.set(undo);
    assert.deepEqual([form.shown('requisitionAmount')[1], form.highlighted('requisitionAmount')], ['', false], JSON.stringify(undo));
  }
  // O percentual que muda na mesma edição e o que só chega depois da requisição.
  assert.equal(requisition(SUCCESS, { requisitionAmount: 500, feePercentage: '12.5' }), 'O previsto passa a ser 12,5% da requisição: R$ 62,50, e não o êxito gravado de R$ 3.000,00.');
  assert.equal(requisition({ ...SUCCESS, feePercentage: null, requisitionAmount: 500 }, { feePercentage: 30 }), PREVAILS);
  for (const [why, process, values] of [
    ['o previsto não muda', SUCCESS, { requisitionAmount: 10000 }],
    ['só o tipo da requisição, sem valor', SUCCESS, { requisitionType: 'rpv_federal' }],
    ['o percentual já valia', { ...SUCCESS, ...REQUEST }, { requisitionAmount: 500 }],
    ['valem as parcelas', { ...SUCCESS, feeInstallments: PARCELS }, { requisitionAmount: 500 }],
    ['não havia honorário em valor', { ...SUCCESS, feeAmount: null }, { requisitionAmount: 500 }],
    ['não há percentual', { ...SUCCESS, feePercentage: null }, { requisitionAmount: 500 }],
    ['vale o valor fixo', { ...SUCCESS, feeType: 'fixo' }, { requisitionAmount: 500 }],
    ['o misto soma', { ...SUCCESS, feeType: 'misto' }, { requisitionAmount: 500 }],
    ['apagar o êxito não faz valer o percentual sem requisição', SUCCESS, { feeAmount: '' }],
    ['o fixo que vira êxito na mesma edição não era êxito gravado', { ...SUCCESS, feeType: 'fixo' }, { feeType: 'exito', requisitionAmount: 500 }]
  ]) assert.equal(requisition(process, values), '', why);
  // Requisição antiga, de valor não confirmado, que passa a contar com o percentual: o valor pode ser o da causa.
  assert.equal(requisition({ ...SUCCESS, feePercentage: null, economicValue: 500, requisitionStatus: 'aguardando_deposito' }, { feePercentage: 30 }), `${PREVAILS} O valor da requisição pode ser o da causa: confirme-o.`);
});

test('REV42I-OBS-04: o aviso da requisição é igual no formulário do processo e no Financeiro', () => {
  let same = 0;
  let shown = 0;
  for (const feeType of ['exito', 'fixo', 'mensal', 'misto', 'horas', '']) for (const feeAmount of [null, 0, 3000]) for (const feeMonthly of [null, 800]) for (const feePercentage of [null, 0, 12.5, 30]) {
    for (const extra of [{}, { feeInstallments: PARCELS }, { requisitionAmount: 700 }]) for (const gross of ['500', '10000']) {
      const process = { ...BASE, feeType, feeAmount, feeMonthly, feePercentage, ...extra };
      const inForm = shownForm(process).set({ requisitionAmount: gross }).shown('requisitionAmount')[1];
      const inFinancial = notice(launch(process, 'rpv', gross)).replace(/(\d+)\.(\d\d)(?=[,.]?(?: |$))/g, (_, whole, cents) => `R$ ${Number(whole).toLocaleString('pt-BR')},${cents}`);
      assert.equal(inForm, inFinancial.match(/O previsto passa a ser .*$/)?.[0] ?? '', JSON.stringify([process, gross]));
      same += 1;
      shown += Boolean(inForm);
    }
  }
  assert.ok(same === 864 && shown > 20, `${shown} de ${same}`);
});

test('REV42I-OBS-04: os avisos do formulário esperam a pausa da digitação, e uma escolha os atualiza na hora', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const form = shownForm(SUCCESS, { pause: true });
  const read = name => form.shown(name)[1];
  // "1000" passa por três valores que dariam outros avisos.
  for (const value of ['1', '10', '100', '1000']) {
    form.set({ requisitionAmount: value });
    t.mock.timers.tick(FEE_HINT_PAUSE - 1);
    assert.equal(read('requisitionAmount'), '');
  }
  t.mock.timers.tick(1);
  const thousand = 'O previsto passa a ser 30% da requisição: R$ 300,00, e não o êxito gravado de R$ 3.000,00.';
  assert.equal(read('requisitionAmount'), thousand);
  // A escolha vale na hora e dispensa o que estava à espera.
  form.set({ requisitionAmount: '10850', feeType: 'misto' });
  const mixed = `Mantivemos R$ 3.000,00 como parte fixa, porque não é 30% da requisição. O previsto passa a R$ 6.255,00: R$ 3.000,00 + 30% de R$ 10.850,00. Se R$ 3.000,00 for o êxito, ele está somado duas vezes: ${TO_SUCCESS}`;
  assert.deepEqual([read('requisitionAmount'), read('feeAmount')], ['', mixed]);
  t.mock.timers.tick(FEE_HINT_PAUSE);
  assert.deepEqual([read('requisitionAmount'), read('feeAmount')], ['', mixed]);
  // O aviso do misto também espera: a mensalidade digitada só muda o texto depois da pausa.
  form.set({ feeMonthly: '4' }).set({ feeMonthly: '400' });
  assert.equal(read('feeAmount'), mixed);
  t.mock.timers.tick(FEE_HINT_PAUSE);
  assert.match(read('feeAmount'), /R\$ 6\.655,00: R\$ 3\.000,00 \+ R\$ 400,00 de mensalidade .* apague esse valor no processo\.$/);
  // Texto igual não é escrito de novo: escolher a situação da requisição não muda a conta.
  const region = form.region('feeAmount');
  const said = [];
  let text = region.textContent;
  Object.defineProperty(region, 'textContent', { get: () => text, set: value => { said.push(value); text = value; } });
  form.set({ requisitionStatus: 'disponivel_saque' }).set({ requisitionAmount: '10850.00' });
  t.mock.timers.tick(FEE_HINT_PAUSE);
  assert.deepEqual(said, []);
  form.set({ feeMonthly: '500' });
  t.mock.timers.tick(FEE_HINT_PAUSE);
  assert.equal(said.length, 1);
  assert.equal(FEE_HINT_PAUSE, ENTRY_NOTICE_PAUSE);
});

test('Lacunas da revisão da 42I: valor zero no painel do processo, centavos arredondados na meta e parcelas no "Pago e Repassado" antigo', async () => {
  const line = item => {
    const html = renderInspector({ item: { ...BASE, ...item }, summary: { openTasks: 0, linkedIntimations: 0, timeMinutes: 0 }, escapeHtml: String, formatDate: value => String(value || '—'), formatMinutes: String });
    return /Honorários cadastrados(?:<[^>]*>|\s)*([^<]*)</.exec(html)?.[1];
  };
  // Zero não é valor cadastrado: a linha mostra o tipo e a situação, sem "R$ 0,00".
  for (const zero of [0, '0', '0.00', null, '', undefined]) {
    assert.equal(line({ feeType: 'fixo', feeAmount: zero }), 'fixo · pendente', `valor fixo ${JSON.stringify(zero)}`);
    assert.equal(line({ feeType: 'mensal', feeMonthly: zero }), 'mensal · pendente', `mensalidade ${JSON.stringify(zero)}`);
    assert.equal(line({ feeType: 'exito', feePercentage: zero }), 'exito · pendente', `percentual ${JSON.stringify(zero)}`);
  }
  assert.equal(line({ feeType: 'fixo', feeAmount: 0.01 }), 'fixo · R$ 0,01 · pendente');

  // A meta com mais de dois decimais aparece com dois, arredondada.
  const feature = createConfigurationFeature({ documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: {} } }, store: { state: { configuration: {}, settings: {}, processes: [] } } });
  feature.section = 'goals';
  const goal = financialGoal => />(\d+ fechamentos[^<]*)</.exec(feature.row({ group: 'Equipe Teste', monthlyClosings: 4, financialGoal }, 0))?.[1];
  assert.deepEqual([1200.456, '1200.454', 1200.999, 1234567.891].map(goal), ['1.200,46', '1.200,45', '1.201,00', '1.234.567,89'].map(value => `4 fechamentos · R$ ${value}`));

  // Sem requisição, quem perde a quitação são os honorários. As parcelas continuam somando o mesmo, e o aviso não muda.
  const old = { ...BASE, feeType: 'fixo', feeAmount: 1200, requisitionStatus: 'repassado', feeInstallments: PARCELS };
  const entry = record(old, 'rpv', '10000');
  assert.equal(notice(entry), 'Com este lançamento, os honorários deixam de constar como quitados. Se já foram pagos, marque "Quitado" na situação deles, no processo.');
  const saved = await entry.send();
  assert.deepEqual([old, saved].map(process => financialView([process]).expected), ['500.00', '500.00']);
});
