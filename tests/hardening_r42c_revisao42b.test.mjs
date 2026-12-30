/**
 * Rodada 42C — observações da revisão da 42B (REV42B-OBS-01 a OBS-08): recibo que não desconta honorário já pago, zero
 * informado que vale zero, misto sem êxito em dobro, formulário de lançamento e andamentos do TJRS sem número.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildClientContext } from '../js/core/client-context.js';
import { expectedFees, percentageCounts } from '../js/core/plan-access.js';
import { createDocumentsFeature } from '../js/features/documents.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { reconcileTjrsSnapshot } from '../lib/judicial/tjrs-sidecar-client.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';
import { dashboardFees, financialView, processForm } from './r41o-form.mjs';
import { editEntry, financialEntry, launch } from './r42a-financial.mjs';

const CASE = '5001111-04.2099.8.21.0001';
const BASE = { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
const PRO = { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } };

const inspector = item => renderInspector({ item, summary: { openTasks: 0, linkedIntimations: 0, timeMinutes: 0 }, escapeHtml: value => String(value ?? ''), formatDate: value => String(value || '—'), formatMinutes: String });
const reais = text => Number(text.replace(/[^\d,]/g, '').replace(',', '.')).toFixed(2);
/** O total previsto em cada tela: Financeiro, área de trabalho, painel do processo e ficha do contato. */
const everyScreen = process => [
  financialView([process]).expected,
  dashboardFees([process]),
  reais(/<strong>([^<]*)<\/strong><span>Honorários contratados/.exec(inspector(process))?.[1] ?? '0'),
  buildClientContext({ processes: [{ ...process, contactId: 'c1' }] }, { id: 'c1', name: 'Ana Teste', contactRole: 'cliente' }).financialSummary.contracted.toFixed(2)
];
const all = value => Array(4).fill(value);

/** Abre a linha do processo como a lista a mostra. */
function openRow(process) {
  const entry = financialEntry(process);
  entry.fields.financialTableBody = { innerHTML: '' };
  entry.feature.editRecord(entry.feature.render('').find(item => ['rpv', 'honorarios'].includes(item.kind)));
  return entry;
}

/** "Novo lançamento", com um ou mais processos no acervo. */
function newEntry(type, ...processes) {
  const entry = financialEntry(processes[0]);
  entry.fields.financialEntryBackdrop = { classList: { add() {}, remove() {}, contains: () => false } };
  entry.store.state.processes = structuredClone(processes);
  entry.feature.openEntryModal();
  entry.fields.finTypeSelect.value = type;
  return entry;
}
const percentage = entry => [entry.fields.finFeePctInput.value, entry.fields.finFeePctInput.disabled];

/** Linhas 1 a 3 da prestação de contas: bruto, honorários e líquido. */
function receipt(process) {
  const elements = Object.fromEntries(['docGenContactSelect', 'docGenProcessSelect', 'docGenPreviewText'].map(id => [id, { value: '' }]));
  Object.assign(elements, { docGenTypeSelect: { value: 'prestacao_contas_rpv' } });
  elements.docGenProcessSelect.value = process.id;
  const feature = createDocumentsFeature({ store: { state: { contacts: [], processes: [process], settings: {}, terms: [] } }, documentRef: { getElementById: id => elements[id] || null }, windowRef: {} });
  assert.equal(feature.updatePreview(), true);
  const text = elements.docGenPreviewText.value;
  const lines = [...text.matchAll(/^\d\. .*?\.{2,} (.*)$/gm)].map(([, value]) => value);
  assert.equal(/quantia líquida de (.*?), referente/.exec(text)[1], lines[2], 'o recibo repete o valor líquido');
  return lines;
}
const GAP = ['R$ 10.000,00', 'R$ [VALOR DOS HONORÁRIOS]', 'R$ [VALOR LÍQUIDO]'];
const paid = amount => [{ id: 'r1', amount, status: 'recebido', date: '2099-05-01' }];
const installments = [{ id: 'i1', amount: 3000, status: 'pago' }, { id: 'i2', amount: 1500, status: 'pendente', dueDate: '2099-07-01' }];

test('REV42B-OBS-01: a prestação de contas não desconta honorário em valor que pode já ter sido pago', () => {
  const fixed = { feeType: 'fixo', feeAmount: 1200 };
  const monthly = { feeType: 'mensal', feeMonthly: 800 };
  const gaps = [
    [{ ...fixed, feeStatus: 'quitado' }, 'fixo quitado'],
    [{ ...fixed, receipts: paid(1200) }, 'fixo com recebimento'],
    [{ ...fixed, feeAmount: 6000, feeInstallments: installments }, 'fixo com parcelas'],
    [{ ...monthly, feeStatus: 'em_dia' }, 'mensal em dia'],
    ...['pago', 'repassado'].map(feeStatus => [{ ...fixed, feeStatus }, `fixo ${feeStatus}`]),
    [{ ...fixed, receipts: paid(100) }, 'recebimento parcial'],
    [{ ...monthly, feeStatus: 'quitado' }, 'mensal quitado'],
    [{ ...monthly, receipts: paid(800) }, 'mensal com recebimento'],
    [{ ...monthly, feeAmount: 800, feeStatus: 'em_dia' }, 'mensal em dia com o mesmo valor no fixo'],
    [{ feeMonthly: 800, feeStatus: 'em_dia' }, 'mensalidade sem tipo'],
    [{ feeType: 'misto', feeAmount: 1200, feePercentage: 30, feeStatus: 'quitado' }, 'misto quitado'],
    [{ feeType: 'misto', feeAmount: 1200, feePercentage: 30, feeInstallments: [{ id: 'i1', amount: 1200, status: 'pendente' }] }, 'misto com a parte fixa parcelada'],
    [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800, feeStatus: 'em_dia' }, 'misto com mensalidade em dia'],
    [{ feeType: 'exito', feeAmount: 500, feeStatus: 'quitado' }, 'êxito lançado só em valor']
  ];
  for (const [fees, label] of gaps) assert.deepEqual(receipt({ ...REQUEST, ...fees }), GAP, label);
  const filled = [
    [fixed, 'R$ 1.200,00', 'R$ 8.800,00', 'fixo a receber'],
    [{ ...fixed, feeStatus: 'em_dia' }, 'R$ 1.200,00', 'R$ 8.800,00', '"Em dia" é a situação inicial do formulário: em fixo, não diz que foi pago'],
    [{ ...fixed, feeMonthly: 800, feeStatus: 'em_dia' }, 'R$ 1.200,00', 'R$ 8.800,00', 'a mensalidade guardada não entra na conta do fixo'],
    [{ ...fixed, receipts: [{ id: 'r1', amount: 1200, status: 'estornado' }], feeInstallments: [] }, 'R$ 1.200,00', 'R$ 8.800,00', 'recebimento estornado'],
    [monthly, 'R$ 800,00', 'R$ 9.200,00', 'mensalidade pendente'],
    [{ ...fixed, requisitionStatus: 'repassado' }, 'R$ 1.200,00', 'R$ 8.800,00', 'requisição repassada: o honorário saiu dela'],
    ...[{ feeStatus: 'quitado' }, { receipts: paid(3000) }, { feeInstallments: installments }].map(extra => [{ feeType: 'exito', feePercentage: 30, ...extra }, 'R$ 3.000,00 (30%)', 'R$ 7.000,00', 'percentual sobre a requisição'])
  ];
  for (const [fees, fee, net, label] of filled) assert.deepEqual(receipt({ ...REQUEST, ...fees }), ['R$ 10.000,00', fee, net], label);
});

test('REV42B-OBS-02: zero informado no campo do próprio tipo vale zero, na prévia e em todas as telas', async () => {
  const cases = [
    [{ feeType: 'fixo', feeAmount: 500, feeMonthly: 300 }, 'fixo com mensalidade guardada'],
    [{ feeType: 'mensal', feeMonthly: 300, feeAmount: 500 }, 'mensal com valor fixo guardado'],
    [{ feeType: 'exito', feeAmount: 500, feeMonthly: 300 }, 'êxito em valor']
  ];
  for (const [fees, label] of cases) {
    const entry = openRow({ ...BASE, ...fees });
    entry.type({ finGrossInput: '0' });
    assert.deepEqual(entry.preview(), ['0.00', 'Não se aplica'], label);
    const saved = await entry.send();
    assert.deepEqual(everyScreen(saved), all('0.00'), `${label}: a lista repete a prévia`);
    assert.deepEqual([saved.feeType, saved.feeMonthly ?? 0, saved.feeAmount ?? 0], [fees.feeType, fees.feeType === 'mensal' ? 0 : 300, fees.feeType === 'mensal' ? 500 : 0], 'o outro valor continua guardado');
    const again = openRow(saved);
    assert.deepEqual([again.opened, again.fields.finGrossInput.value], [[], 0], `${label}: a linha continua editável aqui`);
  }
  const waived = { ...REQUEST, feeType: 'fixo', feeAmount: 0, feePercentage: 30 };
  assert.deepEqual(everyScreen(waived), all('0.00'), 'fixo sem cobrança não vira o percentual guardado');
  assert.deepEqual(receipt(waived), ['R$ 10.000,00', 'R$ 0,00', 'R$ 10.000,00']);
  const others = [
    [{ feeType: 'exito', feePercentage: 0, feeMonthly: 800 }, '0.00', 'êxito de 0%'],
    [{ feeType: 'exito', feePercentage: 0, feeAmount: 500 }, '500.00', 'êxito de 0% com valor lançado'],
    [{ feeType: 'exito', feePercentage: 30, feeAmount: 0 }, '3000.00', 'o percentual também é do êxito'],
    [{ feeType: 'fixo', feeMonthly: 800 }, '800.00', 'não informado continua dando lugar ao seguinte'],
    [{ feeType: 'fixo', feeAmount: '', feePercentage: 30 }, '3000.00', 'vazio não é zero'],
    [{ feeAmount: 0, feePercentage: 30 }, '3000.00', 'sem tipo, não há campo próprio'],
    [{ feeType: 'horas', feeAmount: 0, feeMonthly: 800 }, '800.00', 'por hora também não'],
    [{ feeType: 'misto', feeAmount: 0, feePercentage: 30 }, '3000.00', 'no misto, zero só não soma']
  ];
  for (const [fees, expected, label] of others) assert.deepEqual(everyScreen({ ...REQUEST, ...fees }), all(expected), label);
});

test('REV42B-OBS-03: o Financeiro só mostra o percentual quando ele explica o valor', () => {
  const label = fees => financialView([{ ...REQUEST, ...fees }]).rows[0].split(' | ')[0];
  assert.equal(label({ feeType: 'misto', feePercentage: 30, feeAmount: 1200 }), 'RPV / Alvará');
  assert.equal(label({ feeType: 'fixo', feePercentage: 30, feeAmount: 1200 }), 'RPV / Alvará');
  assert.equal(label({ feeType: 'fixo', feePercentage: 30, feeAmount: 3000 }), 'RPV / Alvará', 'fixo que coincide com o percentual continua fixo');
  assert.equal(label({ feeType: 'exito', feePercentage: 0, feeAmount: 500 }), 'RPV / Alvará');
  for (const [fees, expected] of [[{ feeType: 'exito', feePercentage: 30, feeAmount: 999 }, '30'], [{ feePercentage: 12.5 }, '12,5'], [{ feePercentage: 0 }, '0'], [{ feeType: 'misto', feePercentage: 30 }, '30'], [{ feePercentage: 30, requisitionAmount: null }, '30']]) {
    assert.equal(label(fees), `RPV / Alvará (${expected}%)`, JSON.stringify(fees));
  }
});

test('REV42B-OBS-03: passar de êxito para misto não conta o êxito duas vezes', async () => {
  const success = await launch(BASE, { entryType: 'exito', status: 'aguardando_exito', grossAmount: '10000', feePercentage: '30' });
  assert.deepEqual([success.feeAmount, expectedFees({ ...REQUEST, ...success, feeType: 'misto' })], [3000, 6000], 'o valor calculado do êxito, somado de novo, daria o dobro');
  await scenario(async ({ context, people, read, write }) => {
    const open = async process => {
      await write({ processes: [process] });
      return processForm(await openTab(people.titular, context.url), read).open('p1');
    };
    const request = { ...REQUEST, ...success, requisitionStatus: 'aguardando_deposito' };
    const mixed = await (await open(request)).set({ feeType: 'misto' }).save();
    assert.deepEqual([mixed.feeType, mixed.feePercentage, mixed.feeAmount, ...everyScreen(mixed)], ['misto', 30, null, ...all('3000.00')]);
    assert.deepEqual(receipt(mixed), ['R$ 10.000,00', 'R$ 3.000,00 (30%)', 'R$ 7.000,00']);

    const withFixed = await (await open(request)).set({ feeType: 'misto', feeAmount: '1200' }).save();
    assert.deepEqual([withFixed.feeAmount, ...everyScreen(withFixed)], [1200, ...all('4200.00')], 'R$ 1.200 + 30% de R$ 10.000');
    const same = await (await open(request)).set({ feeType: 'misto', feeAmount: '3000', feePercentage: '20' }).save();
    assert.deepEqual([same.feeAmount, same.feePercentage], [3000, 20], 'o que a pessoa digita fica, mesmo igual ao que saiu');
    const before = await (await open(request)).set({ feeAmount: '1200' }).set({ feeType: 'misto' }).save();
    assert.equal(before.feeAmount, 1200, 'a parte fixa digitada antes de trocar o tipo também fica');
    const back = await (await open(request)).set({ feeType: 'misto' }).set({ feeType: 'exito' }).save();
    assert.deepEqual([back.feeType, back.feeAmount], ['exito', 3000], 'desistir devolve o valor');
    const typed = await (await open(request)).set({ feeType: 'misto', feeAmount: '1200' }).set({ feeType: 'fixo' }).save();
    assert.equal(typed.feeAmount, 1200);

    // Êxito em valor, sem percentual: não há o que somar em dobro. Com o percentual, só sai o que coincide com ele (REV42C-OBS-02).
    const byValue = { ...REQUEST, feeType: 'exito', feeAmount: 500 };
    assert.equal((await (await open(byValue)).set({ feeType: 'misto' }).save()).feeAmount, 500);
    assert.equal((await (await open(byValue)).set({ feeType: 'misto', feePercentage: '30' }).save()).feeAmount, 500);
    assert.equal((await (await open(byValue)).set({ feeType: 'misto', feePercentage: '5' }).save()).feeAmount, null);
    for (const feeType of ['misto', 'fixo']) assert.equal((await (await open({ ...REQUEST, feeType, feeAmount: 1200, feePercentage: 30 })).set({ feeType: 'horas' }).set({ feeType: 'misto' }).save()).feeAmount, 1200, `${feeType}: a parte fixa não é do êxito`);
  }, ['gestor'], PRO);
});

test('REV42B-OBS-04: honorário de R$ 100,00 não é diferente dos vizinhos', async () => {
  for (const amount of [99, 100, 101]) {
    for (const fees of [{ feeType: 'exito', feePercentage: 10, feeAmount: amount }, { feePercentage: 10, feeMonthly: amount }]) {
      const process = { ...REQUEST, ...fees };
      const label = JSON.stringify(fees);
      assert.equal(percentageCounts(process), true, label);
      assert.deepEqual(percentage(openRow(process)), [10, false], label);
      assert.deepEqual(receipt(process), ['R$ 10.000,00', 'R$ 1.000,00 (10%)', 'R$ 9.000,00'], label);
      assert.deepEqual(receipt({ ...process, requisitionAmount: null }), ['R$ [VALOR BRUTO]', ...GAP.slice(1)], label);
    }
    for (const fees of [{ feeType: 'fixo', feeAmount: amount, feePercentage: 10 }, { feeType: 'mensal', feeMonthly: amount, feePercentage: 10 }]) {
      assert.deepEqual([percentageCounts({ ...REQUEST, ...fees }), percentage(openRow({ ...REQUEST, ...fees }))], [false, [10, true]], JSON.stringify(fees));
    }
  }
});

test('REV42B-OBS-05: lançar êxito em processo com requisição usa o valor dela na prévia, na gravação e nas telas', async () => {
  const entry = newEntry('exito', REQUEST);
  entry.type({ finProcessSelect: 'p1', finGrossInput: '2000', finFeePctInput: '20' });
  assert.deepEqual([entry.fields.finSumGross.textContent, ...entry.preview()], ['10000.00', '2000.00', '8000.00'], 'os três números fecham');
  assert.match(entry.fields.finFeePctHint.textContent, /requisição do processo \(10000\.00\), e não a base digitada/);
  const saved = await entry.send();
  assert.deepEqual([saved.feeType, saved.feePercentage, saved.feeAmount, saved.requisitionAmount, ...everyScreen(saved)], ['exito', 20, 2000, 10000, ...all('2000.00')]);
  assert.match(entry.audits.at(-1), /10000\.00/, 'a auditoria registra a base que valeu');

  // Sem requisição, ou sem o valor dela, vale o que foi digitado.
  for (const process of [BASE, { ...REQUEST, requisitionAmount: null }]) {
    const plain = newEntry('exito', process);
    plain.type({ finProcessSelect: 'p1', finGrossInput: '2000', finFeePctInput: '20' });
    assert.deepEqual([plain.fields.finSumGross.textContent, ...plain.preview(), plain.fields.finFeePctHint.textContent], ['2000.00', '400.00', '1600.00', '']);
    const { feeAmount, ...rest } = await plain.send();
    assert.deepEqual([feeAmount, ...everyScreen({ ...rest, feeAmount })], [400, ...all('400.00')]);
  }
});

test('REV42B-OBS-06: o percentual de um processo não segue para outro', () => {
  const other = { ...BASE, id: 'p2', number: '5002222-68.2099.8.21.0001', client: 'Bia Teste' };
  for (const second of [other, { ...other, feePercentage: 40 }]) {
    const entry = newEntry('rpv', { ...REQUEST, feePercentage: 25 }, second);
    entry.type({ finProcessSelect: 'p1' });
    assert.deepEqual(percentage(entry), [25, true]);
    entry.type({ finTypeSelect: 'exito' });
    assert.deepEqual(percentage(entry), [25, false], 'no mesmo processo, continua sendo o dele');
    entry.type({ finProcessSelect: 'p2' });
    assert.deepEqual(percentage(entry), ['', false], 'em êxito, a pessoa informa');
    entry.type({ finTypeSelect: 'rpv' });
    assert.deepEqual(percentage(entry), [second.feePercentage ?? '', second.feePercentage !== undefined]);
  }
  const typed = newEntry('rpv', { ...REQUEST, feePercentage: 25 }, other);
  typed.type({ finProcessSelect: 'p1', finTypeSelect: 'exito', finFeePctInput: '18' });
  typed.type({ finProcessSelect: 'p2' });
  assert.deepEqual(percentage(typed), ['18', false], 'o que a pessoa digitou fica');
  typed.type({ finProcessSelect: 'p1', finTypeSelect: 'rpv' });
  typed.type({ finTypeSelect: 'exito', finFeePctInput: '18' });
  typed.type({ finFeePctInput: '25' });
  typed.type({ finProcessSelect: 'p2' });
  assert.deepEqual(percentage(typed), ['25', false], 'fica mesmo igual ao do outro processo');
});

test('REV42B-OBS-06: honorário de R$ 0,00 não trava o percentual da requisição nova', async () => {
  for (const fees of [{ feeAmount: 0 }, { feeType: 'fixo', feeAmount: 0 }, { feeType: 'mensal', feeMonthly: 0 }, { feeType: 'mensal', feeMonthly: 0, feeAmount: 0 }, { feeType: 'exito', feeAmount: 0 }, { feeType: 'misto', feeAmount: 0 }]) {
    const label = JSON.stringify(fees);
    const start = () => { const entry = newEntry('rpv', { ...BASE, ...fees }); entry.type({ finProcessSelect: 'p1', finGrossInput: '10000' }); return entry; };
    const entry = start();
    assert.deepEqual(percentage(entry), ['', false], label);
    assert.match(entry.fields.finFeePctHint.textContent, /honorários de R\$ 0,00/);
    entry.type({ finFeePctInput: '30' });
    assert.deepEqual(entry.preview(), ['3000.00', '7000.00'], label);
    const saved = await entry.send();
    assert.deepEqual([saved.feeType, saved.feePercentage, ...everyScreen(saved)], [fees.feeType, 30, ...all('3000.00')], `${label}: a lista repete a prévia`);

    // Sem percentual, nada muda, e a edição depois continua livre.
    const blank = await start().send();
    assert.deepEqual([blank.feePercentage, blank.feeAmount, blank.feeMonthly, ...everyScreen(blank)], [undefined, fees.feeAmount, fees.feeMonthly, ...all('0.00')], label);
    const edited = openRow(blank);
    assert.equal(edited.fields.finFeePctInput.disabled, false, label);
    edited.type({ finFeePctInput: '30' });
    assert.deepEqual([edited.preview()[0], ...everyScreen(await edited.send())], ['3000.00', ...all('3000.00')], label);
  }
  const informed = newEntry('rpv', { ...BASE, feeType: 'fixo', feeAmount: 0, feePercentage: 30 });
  informed.type({ finProcessSelect: 'p1' });
  assert.deepEqual(percentage(informed), [30, true], 'percentual informado continua sendo o do processo');
});

test('REV42B-OBS-06: o valor à vista de uma requisição antiga pode ser confirmado no Financeiro', async () => {
  const old = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 30000, feePercentage: 30 };
  const untouched = openRow(old);
  assert.equal(untouched.fields.finGrossConfirmField.hidden, false, 'a tela pergunta');
  assert.equal((await untouched.send()).requisitionAmount, undefined, 'sem confirmação, o valor da causa não vira valor da requisição');
  assert.equal(receipt(old)[0], 'R$ [VALOR BRUTO]');

  const confirmed = openRow(old);
  confirmed.fields.finGrossConfirmInput.checked = true;
  const typed = openRow(old);
  typed.type({ finGrossInput: '30000' });
  assert.equal(typed.fields.finGrossConfirmInput.checked, true, 'digitar o mesmo valor também o informa');
  for (const entry of [confirmed, typed]) {
    const saved = await entry.send();
    assert.deepEqual([saved.requisitionAmount, saved.economicValue, ...everyScreen(saved)], [30000, 30000, ...all('9000.00')]);
    assert.deepEqual(receipt(saved), ['R$ 30.000,00', 'R$ 9.000,00 (30%)', 'R$ 21.000,00']);
    assert.equal(openRow(saved).fields.finGrossConfirmField.hidden, true, 'depois de informado, a tela não pergunta mais');
  }
  for (const process of [REQUEST, { ...old, economicValueIsCaseValue: true }, { ...old, rpvAmount: 5000 }, { ...REQUEST, requisitionAmount: 0, economicValue: 30000 }]) assert.equal(openRow(process).fields.finGrossConfirmField.hidden, true, JSON.stringify(process));
  const hidden = openRow({ ...old, rpvAmount: 5000 });
  hidden.fields.finGrossConfirmInput.checked = true;
  assert.equal((await hidden.send()).requisitionAmount, undefined, 'a confirmação só vale onde a tela pergunta');
  const fees = openRow({ ...BASE, feeType: 'fixo', feeAmount: 500 });
  assert.equal(fees.fields.finGrossConfirmField.hidden, true);
  assert.equal((await editEntry(REQUEST, 'rpv', { grossConfirmed: 'true', status: 'repassado' })).requisitionAmount, 10000);
});

const movement = (extra = {}, day = 1) => ({ date: `2099-06-0${day}T10:00:00Z`, description: 'Juntada de petição', ...extra });
const documents = (...ids) => ({ documentReferences: ids.map(id => ({ id, name: 'PET1' })) });
let consults = 0;
/** Uma consulta ao TJRS com estes andamentos; cada uma tem conteúdo diferente da anterior. */
const sync = (process, movements) => reconcileTjrsSnapshot(process, { metadata: { cnj: CASE.replace(/\D/g, ''), court: 'TJRS' }, parties: [], movements, provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2099-06-01T10:00:00Z', sha256Payload: (++consults).toString(16).padStart(64, '0') } }).process;
const summary = process => process.movements.map(item => [item.sequenceNumber, item.documentReferences.map(doc => doc.id).join()]);

test('REV42B-OBS-07: andamentos sem número do mesmo dia ficam separados quando algo os distingue', () => {
  const long = 'a'.repeat(500);
  const print = letter => ({ fingerprint: letter.repeat(64) });
  const distinct = [
    [[movement(documents('d1')), movement(documents('d2'))], 'documentos'],
    [[movement({ sequenceNumber: 1 }), movement({ sequenceNumber: 2 })], 'sequência'],
    [[movement({ description: `${long} um` }), movement({ description: `${long} dois` })], 'texto depois das 500 letras'],
    [[movement(print('a')), movement(print('b'))], 'impressão digital da fonte'],
    [[movement({ eventNumber: 0, ...documents('d1') }), movement({ eventNumber: 0, ...documents('d2') })], 'número zero não é número'],
    [[movement(), movement(documents('d1'))], 'com e sem documento']
  ];
  for (const [movements, label] of distinct) {
    const first = sync(BASE, movements);
    assert.equal(first.movements.length, 2, label);
    assert.deepEqual(sync(first, movements).movements, first.movements, `${label}: outra consulta não repete`);
    assert.deepEqual(sync(first, movements.toReversed()).movements.length, 2, `${label}: nem em outra ordem`);
    assert.equal(sync(sync(BASE, [movements[0]]), movements).movements.length, 2, `${label}: o segundo chega depois`);
  }
  assert.equal(sync(BASE, [movement(), movement()]).movements.length, 1, 'iguais em tudo');
  assert.equal(sync(BASE, [movement({ sequenceNumber: 1 }), movement({ sequenceNumber: 1 })]).movements.length, 1);
});

test('REV42B-OBS-07: o que já estava gravado não se repete nem some', () => {
  // A sequência pode ser a posição na lista: um andamento novo no topo muda a dos outros.
  const first = sync(BASE, [movement({ sequenceNumber: 1 }), movement({ sequenceNumber: 2, ...documents('d1') })]);
  const moved = sync(first, [movement({ sequenceNumber: 1, description: 'Sentença' }, 2), movement({ sequenceNumber: 2 }), movement({ sequenceNumber: 3, ...documents('d1') })]);
  assert.deepEqual(summary(moved), [[1, ''], [2, ''], [3, 'd1']]);
  // Documento, sequência ou impressão digital que chega depois, some ou aumenta.
  const later = [[movement(), movement(documents('d1'))], [movement(documents('d1')), movement(documents('d1', 'd2'))], [movement(documents('d1')), movement()], [movement(), movement({ sequenceNumber: 4 })], [movement({ fingerprint: 'a'.repeat(64) }), movement({ fingerprint: 'b'.repeat(64) })]];
  for (const [before, after] of later) assert.equal(sync(sync(BASE, [before]), [after]).movements.length, 1, JSON.stringify([before, after]));
  // O que a versão anterior gravou, com zero no lugar do que faltava.
  const stored = sync(BASE, [movement()]);
  const zeroed = { ...stored, movements: stored.movements.map(item => ({ ...item, eventNumber: 0, sequenceNumber: 0 })) };
  assert.deepEqual(summary(sync(zeroed, [movement(documents('d1')), movement(documents('d2'))])), [[null, 'd1'], [null, 'd2']], 'o segundo, que tinha sumido, volta');
  // Outro documento é outro andamento, e o que não veio nesta consulta continua gravado.
  assert.deepEqual(summary(sync(sync(BASE, [movement(documents('d1'))]), [movement(documents('d2'))])), [[null, 'd1'], [null, 'd2']]);
  assert.deepEqual(summary(sync(sync(BASE, [movement(documents('d2')), movement(documents('d1'))]), [movement(), movement(documents('d2'))])), [[null, ''], [null, 'd2']], 'o par é o mais parecido, em qualquer ordem');
  // Número que deixa de vir ou que chega depois, um para um.
  const numbered = sync(BASE, [movement({ eventNumber: 5, ...documents('d1') })]);
  const lost = sync(numbered, [movement(documents('d1')), movement(documents('d2'))]);
  assert.deepEqual(lost.movements.map(item => item.eventNumber), [5, null], 'só o nº 5 já estava gravado');
  assert.deepEqual(sync(lost, [movement({ eventNumber: 5, ...documents('d1') }), movement({ eventNumber: 6, ...documents('d2') })]).movements.map(item => item.eventNumber), [5, 6]);
  // Outra fonte não é tocada, e o tribunal não a repete.
  const internal = { date: '2099-06-01T10:00:00.000Z', description: 'Juntada de petição', source: 'eproc' };
  assert.deepEqual(sync({ ...BASE, movements: [internal] }, [movement(documents('d1'))]).movements, [internal]);
});

test('REV42B-OBS-08: regras que estavam certas e não tinham teste', () => {
  assert.deepEqual(everyScreen({ ...REQUEST, feeType: 'horas', feeAmount: 1200, feeMonthly: 800, feePercentage: 30 }), all('1200.00'), 'por hora não soma como o misto');
  const entry = newEntry('exito', REQUEST);
  entry.type({ finProcessSelect: 'p1', finGrossInput: '2000', finFeePctInput: '20' });
  assert.equal(entry.preview()[1], '8000.00', 'o líquido sai da requisição, não da base digitada');
  const first = sync(BASE, [movement()]);
  const second = sync(first, [movement({}, 2)]);
  assert.deepEqual(second.movements.map(item => item.date.slice(0, 10)), ['2099-06-01', '2099-06-02'], 'o mesmo texto em outro dia é outro andamento');
});
