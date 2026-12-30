/**
 * Rodada 42H — observações da revisão da 42G (REV42G-OBS-01 a OBS-03) e itens que ela deixou fora do escopo.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { resetOfficeDirectoryCache } from '../js/core/office-directory.js?v=3.5.0';
import { expectedFees } from '../js/core/plan-access.js';
import { createConfigurationFeature } from '../js/features/configuration.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { editEntry } from './r42a-financial.mjs';
import { generate, hint, launch, withForm } from './r42e-fees.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
/** Requisição antiga, só com o tipo: o valor à vista pode ser o da causa. */
const OLD = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 45000 };

const contract = process => generate(process, 'contrato_honorarios');
const clause = process => /pagará ao CONTRATADO:\n(.*)/.exec(contract(process).text)[1];
const TYPE = 'mude o tipo do processo para Êxito.';
const AMOUNT = 'apague esse valor no processo.';
/** O que a pessoa faz ao seguir o conselho, ao pé da letra. */
const follow = (process, notice) => {
  const [type, amount] = [TYPE, AMOUNT].map(advice => notice.endsWith(`ele está somado duas vezes: ${advice}`));
  assert.ok(type !== amount, notice);
  return type ? { ...process, feeType: 'exito' } : { ...process, feeAmount: null };
};

test('REV42G-OBS-01: quem segue o conselho do contrato não perde o êxito previsto e fica com a cláusula completa', () => {
  const mixed = { ...BASE, feeType: 'misto', feePercentage: 30, feeAmount: 3000 };
  const SUCCESS = 'Honorários contratuais de 30% (quota litis) incidentes sobre o proveito econômico auferido pelo CONTRATANTE ao final da demanda.';
  const MONTHLY = 'Honorários mistos no valor mensal de R$ 800,00, acrescidos de 30% sobre o êxito econômico auferido.';
  const request = { requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  for (const [process, advice, before, after, text] of [
    // Sem requisição, o valor é o único registro do êxito em reais: ele fica.
    [mixed, TYPE, 3000, 3000, SUCCESS],
    [{ ...mixed, feeMonthly: 0 }, TYPE, 3000, 3000, SUCCESS],
    [{ ...mixed, feeType: '' }, TYPE, 3000, 3000, SUCCESS],
    // Requisição ainda sem valor: o mesmo.
    [{ ...mixed, requisitionType: 'rpv_federal' }, TYPE, 3000, 3000, SUCCESS],
    // Com o valor da requisição, a soma dupla acaba.
    [{ ...mixed, ...request }, TYPE, 6000, 3000, SUCCESS],
    [{ ...mixed, ...request, requisitionAmount: 10850 }, TYPE, 6255, 3255, SUCCESS],
    [{ ...mixed, ...request, feeType: '' }, TYPE, 3000, 3000, SUCCESS],
    // Com mensalidade, o processo continua misto, e o valor precisa sair.
    [{ ...mixed, ...request, feeMonthly: 800 }, AMOUNT, 6800, 3800, MONTHLY],
    [{ ...mixed, feeMonthly: 800 }, AMOUNT, 3800, 800, MONTHLY],
    [{ ...mixed, feeType: '', feeMonthly: 800 }, AMOUNT, 3000, 800, MONTHLY]
  ]) {
    const label = JSON.stringify([process.feeType, process.feeMonthly ?? null, process.requisitionType ?? null, process.requisitionAmount ?? null]);
    const { notice } = contract(process);
    assert.ok(notice.endsWith(advice), `${label}: ${notice}`);
    const followed = follow(process, notice);
    assert.deepEqual([expectedFees(process), expectedFees(followed)], [before, after], `${label}: honorários previstos`);
    assert.equal(clause(followed), text, label);
    assert.equal(contract(followed).notice, '', label);
  }
  // O recibo só soma as partes quando há requisição, e o conselho dele também não perde o êxito.
  const summed = { ...mixed, ...request };
  assert.equal(expectedFees(follow(summed, generate(summed).notice)), 3000);
});

test('REV42G-OBS-01: seguir o conselho no formulário grava só o tipo', async () => {
  await withForm(async ({ open }) => {
    for (const [process, expected] of [[{ ...BASE }, 3000], [{ ...REQUEST, requisitionAmount: 10850 }, 3255]]) {
      const form = await open({ ...process, feeType: 'misto', feePercentage: 30, feeAmount: 3000 });
      const saved = await form.set({ feeType: 'exito' }).save();
      assert.deepEqual([saved.feeType, saved.feePercentage, saved.feeAmount, expectedFees(saved)], ['exito', 30, 3000, expected]);
      assert.deepEqual([contract(saved).notice, /\[/.test(clause(saved))], ['', false]);
    }
  });
});

const NOT_APPLIED = 'Não se aplica a este tipo de lançamento.';
const FROM_PROCESS = 'Valem os honorários já informados no processo. Para mudar, abra o processo.';
const BLANK = 'Deixe em branco se não houver percentual.';
const NO_CHARGE = 'O processo tem honorários de R$ 0,00. Se você informar um percentual, ele passa a valer.';
const ONLY = { fixo: 'O processo guarda um valor fixo só: para manter o atual, não salve este lançamento.', mensal: 'O processo guarda uma mensalidade só: para manter a atual, não salve este lançamento.', rpv: 'O processo guarda uma requisição só: para manter a atual, não salve este lançamento.' };
const installment = amount => [{ id: 'i1', amount, status: 'pendente', dueDate: '2099-07-01' }];

test('REV42G-OBS-02: fixo sobre fixo e mensal sobre mensal dizem o valor que trocam', async () => {
  const PARCELS = 'O previsto continua sendo a soma das parcelas.';
  for (const [type, field, other, what] of [['fixo', 'feeAmount', 'feeMonthly', 'o valor fixo'], ['mensal', 'feeMonthly', 'feeAmount', 'a mensalidade']]) {
    const process = { ...BASE, feeType: type, [field]: 1200 };
    const replaced = (from, to, middle = '') => `${NOT_APPLIED} Este lançamento substitui ${what} de ${from} por ${to}. ${middle}${ONLY[type]}`;
    for (const [current, typed, text, written] of [
      [process, '500', replaced('1200.00', '500.00'), 500],
      [process, '1500', replaced('1200.00', '1500.00'), 1500],
      [process, '0', replaced('1200.00', '0.00'), 0],
      [process, '1200.01', replaced('1200.00', '1200.01'), 1200.01],
      // O que está gravado no outro campo não conta neste tipo, e nada muda nele.
      [{ ...process, [other]: 800 }, '500', replaced('1200.00', '500.00'), 500],
      [{ ...process, ...REQUEST, feePercentage: 30 }, '500', replaced('1200.00', '500.00'), 500],
      [{ ...process, feeInstallments: installment(500) }, '700', replaced('1200.00', '700.00', `${PARCELS} `), 700],
      // O mesmo valor, escrito de outro jeito ou gravado com mais casas, não troca nada.
      [process, '1200', NOT_APPLIED, 1200],
      [process, '1200.00', NOT_APPLIED, 1200],
      [{ ...process, [field]: '1200.00' }, '1200', NOT_APPLIED, 1200],
      [{ ...process, [field]: 33.36333 }, '33.36', NOT_APPLIED, 33.36],
      // Sem valor antes, ou com ele em zero, nada se perde.
      [{ ...process, [field]: null }, '500', NOT_APPLIED, 500],
      [{ ...process, [field]: 0, [other]: 800 }, '500', NOT_APPLIED, 500]
    ]) {
      const label = JSON.stringify([type, current.feeAmount ?? null, current.feeMonthly ?? null, typed]);
      const entry = launch(current, type, typed);
      assert.equal(hint(entry), text, label);
      const saved = await entry.send();
      assert.deepEqual([saved.feeType, saved[field], saved[other], saved.feePercentage], [type, written, current[other], current.feePercentage], `${label}: só este campo é gravado`);
    }
    // O tipo ainda sem valor próprio conta o que houver nos outros campos, e isso deixa de contar.
    const borrowed = launch({ ...process, [field]: null, [other]: 800 }, type, '500');
    assert.equal(hint(borrowed), `${NOT_APPLIED} Com este lançamento, ${type === 'fixo' ? 'a mensalidade' : 'o valor fixo'} de 800.00 deixa de contar. Para manter os dois, edite o processo.`);
    assert.equal(expectedFees(await borrowed.send()), 500);
    assert.equal(hint(launch({ ...REQUEST, feeType: type, feePercentage: 30 }, type, '500')), `${NOT_APPLIED} Com este lançamento, o êxito de 3000.00 deixa de contar. Para manter os dois, edite o processo.`);
    // Sem valor digitado, ou com um que não seria gravado, não há o que comparar.
    for (const typed of ['', ' ', '-5', 'x']) assert.equal(hint(launch(process, type, typed)), NOT_APPLIED, JSON.stringify([type, typed]));
    // Editar o próprio lançamento é mudar o que está à vista.
    const editing = launch(process, type, '');
    editing.feature.editRecord({ processId: 'p1', kind: 'honorarios' });
    editing.type({ finGrossInput: '500' });
    assert.equal(hint(editing), NOT_APPLIED);
    assert.equal((await editEntry(process, 'honorarios', { grossAmount: '500' }))[field], 500);
  }
});

test('REV42G-OBS-02: requisição sobre requisição diz o valor que troca', async () => {
  const success = { feeType: 'exito', feePercentage: 30 };
  const replaced = (before, from, to, middle = '') => `${before} Este lançamento substitui o valor da requisição de ${from} por ${to}. ${middle}${ONLY.rpv}`;
  for (const [process, typed, text, [before, after]] of [
    // O caso da revisão: o previsto caía de 3.000 para 150 em silêncio.
    [{ ...REQUEST, ...success }, '500', replaced(FROM_PROCESS, '10000.00', '500.00'), [3000, 150]],
    [{ ...REQUEST, ...success }, '20000', replaced(FROM_PROCESS, '10000.00', '20000.00'), [3000, 6000]],
    [{ ...REQUEST, ...success }, '0', replaced(FROM_PROCESS, '10000.00', '0.00'), [3000, 0]],
    // Valor só no campo antigo, honorário que não depende da requisição, sem honorários e com parcelas.
    [{ ...REQUEST, ...success, requisitionAmount: null, rpvAmount: 12000 }, '500', replaced(FROM_PROCESS, '12000.00', '500.00'), [3600, 150]],
    [{ ...REQUEST, feeType: 'fixo', feeAmount: 1200 }, '500', replaced(FROM_PROCESS, '10000.00', '500.00'), [1200, 1200]],
    [REQUEST, '500', replaced(BLANK, '10000.00', '500.00'), [0, 0]],
    [{ ...REQUEST, feeType: 'fixo', feeAmount: 0 }, '500', replaced(NO_CHARGE, '10000.00', '500.00'), [0, 0]],
    [{ ...REQUEST, ...success, feeInstallments: installment(500) }, '700', replaced(FROM_PROCESS, '10000.00', '700.00', 'O previsto continua sendo a soma das parcelas. '), [3000, 210]],
    // Registro antigo: o valor à vista deixa de valer, e o aviso repete que ele pode ser o da causa.
    [{ ...OLD, ...success }, '10000', replaced(FROM_PROCESS, '45000.00, que pode ser o da causa,', '10000.00'), [13500, 3000]],
    // Nada se perde: o mesmo valor, a primeira requisição, a que não tinha valor e o valor da causa, que não é requisição.
    [{ ...REQUEST, ...success }, '10000.00', FROM_PROCESS, [3000, 3000]],
    [{ ...REQUEST, ...success, requisitionAmount: null, rpvAmount: 12000 }, '12000', FROM_PROCESS, [3600, 3600]],
    [{ ...OLD, ...success }, '45000', FROM_PROCESS, [13500, 13500]],
    [{ ...BASE, ...success }, '500', FROM_PROCESS, [0, 150]],
    [{ ...BASE, ...success, economicValue: 45000 }, '500', FROM_PROCESS, [0, 150]],
    [{ ...REQUEST, ...success, requisitionAmount: null }, '500', FROM_PROCESS, [0, 150]],
    [{ ...REQUEST, ...success, requisitionAmount: 0 }, '500', FROM_PROCESS, [0, 150]],
    [{ ...OLD, ...success, economicValueIsCaseValue: true }, '500', FROM_PROCESS, [0, 150]]
  ]) {
    const label = JSON.stringify([process.requisitionAmount ?? null, process.rpvAmount ?? null, process.economicValue ?? null, typed]);
    const entry = launch(process, 'rpv', typed);
    assert.equal(hint(entry), text, label);
    const saved = await entry.send();
    assert.deepEqual([saved.requisitionAmount, saved.rpvAmount, saved.economicValue, saved.feeAmount, saved.feePercentage], [Number(typed), process.rpvAmount, process.economicValue, process.feeAmount, process.feePercentage], `${label}: só o valor da requisição é gravado`);
    assert.deepEqual([expectedFees(process), expectedFees(saved)], [before, after], `${label}: honorários previstos`);
  }
  // O percentual digitado em processo sem honorários continua valendo, e o aviso fica.
  const typed = launch(REQUEST, 'rpv', '500', '30');
  assert.equal(hint(typed), replaced(BLANK, '10000.00', '500.00'));
  assert.equal((await typed.send()).feePercentage, 30);
  for (const gross of ['', '-5', 'x']) assert.equal(hint(launch({ ...REQUEST, ...success }, 'rpv', gross)), FROM_PROCESS, JSON.stringify(gross));
  // Editar a requisição é mudar o valor que está à vista.
  const editing = launch({ ...REQUEST, ...success }, 'rpv', '');
  editing.feature.editRecord({ processId: 'p1', kind: 'rpv' });
  editing.type({ finGrossInput: '500' });
  assert.equal(hint(editing), BLANK, 'na edição, o percentual da requisição pode ser mudado');
});

test('REV42G-OBS-03: com o valor da requisição não confirmado, o mesmo êxito sobre a base digitada não gera aviso', async () => {
  const old = { ...OLD, feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
  const base = 'Vale a base digitada. O valor da requisição (45000.00) pode ser o da causa: abra o lançamento da requisição e confirme. Até lá, os totais continuam calculados sobre ele.';
  for (const [gross, percentage, extra, feeAmount] of [
    // 30% de 10.000 é o que já está gravado. Sobre os 45.000 à vista seriam 13.500, e o aviso seria falso.
    ['10000', '30', '', 3000],
    // O contrário também: a base igual ao valor à vista muda o que está gravado.
    ['45000', '30', ' Este lançamento substitui o êxito gravado de 3000.00. O processo guarda um êxito só: para manter o atual, não salve este lançamento.', 13500]
  ]) {
    const entry = launch(old, 'exito', gross, percentage);
    assert.equal(hint(entry), `${base}${extra}`, gross);
    const saved = await entry.send();
    assert.deepEqual([saved.feeAmount, saved.feePercentage, saved.economicValue, saved.requisitionAmount], [feeAmount, 30, 45000, undefined], gross);
  }
});

test('REV42G, fora do escopo: a comissão de parceria sai com vírgula nas Origens', () => {
  const feature = createConfigurationFeature({ documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: {} } }, store: { state: { configuration: {}, settings: {}, processes: [] } } });
  feature.section = 'origins';
  for (const [partnerCommission, text] of [[12.5, 'Parceria · 12,5%'], ['12.5', 'Parceria · 12,5%'], [10, 'Parceria · 10%'], [0, 'Parceria'], [null, 'Parceria']]) {
    const row = feature.row({ name: 'Origem Teste', channelType: 'Parceria', partnerCommission }, 0);
    assert.ok(row.includes(`<span>${text}</span>`), `${partnerCommission}: ${row}`);
  }
  assert.ok(feature.row({ name: 'Origem Teste', channelType: 'Parceria', partnerCommission: '<b>5</b>' }, 0).includes('&lt;b&gt;5&lt;/b&gt;%'), 'valor importado continua escapado');
});

/** Sessão da página durante um teste. `null`: `js/auth.js` não carregou. */
function session(t, secureFetch) {
  const { KellerAuth } = globalThis;
  t.after(() => { globalThis.KellerAuth = KellerAuth; });
  globalThis.KellerAuth = secureFetch ? { currentUser: {}, secureFetch } : undefined;
}

/** A lista clássica de processos, com o texto da busca e quantas vezes ela foi desenhada. */
function classicList(...processes) {
  const list = { drawn: 0, html: '', get rows() { return [...list.html.matchAll(/data-process-id="([^"]*)" tabindex/g)].map(([, id]) => id); } };
  const body = { set innerHTML(html) { list.drawn += 1; list.html = html; }, querySelectorAll: () => [], querySelector: () => null };
  list.feature = createProcessesFeature({
    store: { state: { processes, contacts: [] } }, windowRef: {},
    documentRef: { getElementById: id => (id === 'processTableBody' ? body : null), querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0,
    sortRecords: records => records, updateTableSortHeaders() {}, showToast() {}, getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false
  });
  return list;
}

test('REV42G, fora do escopo: o valor dos honorários sai com duas casas na lista clássica de processos', t => {
  session(t, async () => ({ ok: false, json: async () => ({}) }));
  for (const [feeAmount, text] of [[1200.5, 'Valor: R$ 1.200,50'], [1200, 'Valor: R$ 1.200,00'], ['1200.5', 'Valor: R$ 1.200,50'], [33.36333, 'Valor: R$ 33,36'], [1234567.89, 'Valor: R$ 1.234.567,89']]) {
    const list = classicList({ ...BASE, feeType: 'fixo', feeAmount });
    list.feature.render();
    assert.equal(/<span class="fee-chip fixo">([^<]*)/.exec(list.html)?.[1], text);
  }
});

test('REV42G, fora do escopo: a lista de processos só é redesenhada quando o diretório do escritório traz alguém, e mantém a busca', async t => {
  t.after(resetOfficeDirectoryCache);
  const processes = [{ ...BASE, client: 'Ana Teste' }, { ...BASE, id: 'p2', number: '5002222-73.2099.8.21.0001', client: 'Bia Teste' }];
  const settled = () => new Promise(resolve => { setTimeout(resolve, 20); });
  const answer = (users, teams, ok = true) => async url => ({ ok, status: ok ? 200 : 401, json: async () => (String(url).includes('/teams') ? { teams } : { users }) });
  const open = secureFetch => {
    resetOfficeDirectoryCache();
    session(t, secureFetch);
    const list = classicList(...processes);
    // Com o laço, a lista se redesenha sem parar e o teste não termina: a partir da quinta vez, ele acusa.
    const { render } = list.feature;
    list.feature.render = function (...args) { assert.ok(list.drawn < 5, 'laço na lista de processos'); return render.apply(this, args); };
    return list;
  };

  // Sem o módulo de sessão, sem permissão, com a rede fora ou com o diretório vazio, não há nome novo a mostrar.
  for (const [label, secureFetch] of [['sem sessão', null], ['recusado', answer([], [], false)], ['sem rede', async () => { throw new Error('rede fora'); }], ['vazio', answer([], [])]]) {
    const list = open(secureFetch);
    list.feature.render('bia');
    await settled();
    assert.deepEqual([list.drawn, list.rows], [1, ['p2']], label);
  }
  // Com alguém no diretório, ou só com uma equipe, a segunda passagem mantém o texto da busca.
  for (const [label, secureFetch] of [['integrante', answer([{ id: 'u1', username: 'ana', displayName: 'Ana Teste' }], [])], ['equipe', answer([], [{ id: 't1', name: 'Equipe Teste' }])]]) {
    const list = open(secureFetch);
    list.feature.render('bia');
    await settled();
    assert.deepEqual([list.drawn, list.rows], [2, ['p2']], label);
    list.feature.render('ana');
    await settled();
    assert.deepEqual([list.drawn, list.rows], [3, ['p1']], `${label}: diretório já carregado`);
  }
  // O que a pessoa digita enquanto o diretório carrega prevalece.
  const list = open(answer([{ id: 'u1', username: 'ana', displayName: 'Ana Teste' }], []));
  list.feature.render('');
  assert.deepEqual(list.rows, ['p1', 'p2']);
  list.feature.render('bia', { resetPage: true });
  await settled();
  assert.deepEqual([list.drawn, list.rows], [4, ['p2']]);
});
