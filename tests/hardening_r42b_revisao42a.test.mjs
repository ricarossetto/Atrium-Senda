/**
 * Rodada 42B — observações da revisão da 42A (REV42A-OBS-01 a OBS-07): uma conta só de honorários previstos, documentos sem
 * percentual suposto, edição no Financeiro que grava o que mostra, requisição antiga e andamentos do TJRS sem número.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildClientContext } from '../js/core/client-context.js';
import { chargesFeesAgain, expectedFees } from '../js/core/plan-access.js';
import { createDocumentsFeature } from '../js/features/documents.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { reconcileTjrsSnapshot } from '../lib/judicial/tjrs-sidecar-client.mjs';
import { migrate3To4 } from '../lib/state-migrations.mjs';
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

/** Abre a linha do processo como a lista a mostra, com o registro que ela mesma montou. */
function openRow(process) {
  const entry = financialEntry(process);
  entry.fields.financialTableBody = { innerHTML: '' };
  const record = entry.feature.render('').find(item => ['rpv', 'honorarios'].includes(item.kind));
  entry.feature.editRecord(record);
  return entry;
}

test('REV42A-OBS-02: as quatro telas mostram os mesmos honorários previstos em todas as combinações', () => {
  const values = {
    requisitionType: [undefined, 'rpv_federal'], requisitionAmount: [undefined, null, 0, 10000], economicValue: [undefined, 45000],
    economicValueIsCaseValue: [undefined, true], requisitionStatus: [undefined, 'aguardando_deposito'],
    feeType: [undefined, 'exito', 'fixo', 'mensal', 'misto', 'horas'], feePercentage: [undefined, '', 0, 30], feeAmount: [undefined, 0, 1200], feeMonthly: [undefined, 800]
  };
  let combinations = [{}];
  for (const [field, options] of Object.entries(values)) combinations = combinations.flatMap(item => options.map(value => (value === undefined ? item : { ...item, [field]: value })));
  for (const fees of combinations) {
    const screens = everyScreen({ ...BASE, ...fees });
    assert.equal(new Set(screens).size, 1, `${JSON.stringify(fees)}: ${screens}`);
  }
  assert.ok(combinations.length > 3000);
});

test('REV42A-OBS-02: o tipo escolhe o que vale primeiro, e só o misto soma', () => {
  const cases = [
    [{ feeType: 'mensal', feeMonthly: 300, feeAmount: 500 }, '300.00', 'a mensalidade não vira o valor fixo'],
    [{ feeType: 'fixo', feeMonthly: 300, feeAmount: 500 }, '500.00', 'nem o contrário'],
    ...['', undefined, 'exito', 'fixo', 'horas', 'mensal'].map(feeType => [{ feeType, feeMonthly: 800 }, '800.00', `só honorário mensal, tipo ${feeType}`]),
    [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, '2000.00', 'misto sem requisição'],
    [{ ...REQUEST, feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, '2000.00', 'misto com requisição'],
    [{ ...REQUEST, feeType: 'misto', feePercentage: 30, feeAmount: 1200 }, '4200.00', 'misto é fixo mais êxito'],
    [{ ...REQUEST, feeType: 'exito', feePercentage: 30, feeAmount: 2500 }, '3000.00', 'êxito incide sobre a requisição'],
    [{ feeType: 'exito', feePercentage: 30, feeAmount: 2500 }, '2500.00', 'sem requisição, vale o valor lançado'],
    [{ ...REQUEST, feePercentage: 25, feeAmount: 600 }, '600.00', 'sem tipo, o valor informado prevalece'],
    [{ ...REQUEST, feePercentage: 30, feeMonthly: 800 }, '3000.00', 'sem tipo, a requisição usa o percentual antes da mensalidade'],
    [{ ...REQUEST, feeType: 'mensal', feePercentage: 30, feeMonthly: 800 }, '800.00', 'a ordem dos lançamentos não muda o total'],
    [{ ...REQUEST, feeType: 'exito', feePercentage: 30, feeAmount: 0 }, '3000.00', 'zero não esconde o que foi informado'],
    [{ ...REQUEST }, '0.00', 'nada informado, nada suposto'],
    [{ ...REQUEST, feeAmount: 'R$ 500,00', feeMonthly: -10 }, '0.00', 'texto e negativo não contam']
  ];
  for (const [fees, expected, label] of cases) assert.deepEqual(everyScreen({ ...BASE, ...fees }), all(expected), label);
  assert.equal(expectedFees({ ...REQUEST, requisitionAmount: 100.1, feePercentage: 33.33 }), 33.36, 'em centavos');
  assert.equal(expectedFees(undefined), 0);
});

/** Texto que o gerador mostra para o processo. */
function draft(type, process) {
  const elements = Object.fromEntries(['docGenTypeSelect', 'docGenContactSelect', 'docGenProcessSelect', 'docGenPreviewText'].map(id => [id, { value: '' }]));
  Object.assign(elements.docGenTypeSelect, { value: type });
  elements.docGenProcessSelect.value = process?.id || '';
  const toasts = [];
  const feature = createDocumentsFeature({ store: { state: { contacts: [], processes: process ? [process] : [], settings: {}, terms: [] } }, documentRef: { getElementById: id => elements[id] || null }, windowRef: {}, showToast: text => toasts.push(text) });
  assert.equal(feature.updatePreview(), true, toasts.join());
  return elements.docGenPreviewText.value;
}
/** Linhas 1 a 3 da prestação de contas, sem o rótulo, e a quantia que o cliente declara ter recebido. */
const receipt = process => {
  const text = draft('prestacao_contas_rpv', process);
  const lines = [...text.matchAll(/^\d\. .*?\.{2,} (.*)$/gm)].map(([, value]) => value);
  assert.equal(/quantia líquida de (.*?), referente/.exec(text)[1], lines[2], 'o recibo repete o valor líquido');
  return lines;
};
const clause = process => /pagará ao CONTRATADO:\n(.*)/.exec(draft('contrato_honorarios', process))[1];
const FEE_GAP = 'R$ [VALOR DOS HONORÁRIOS]';
const NET_GAP = 'R$ [VALOR LÍQUIDO]';

test('REV42A-OBS-05: a prestação de contas usa os honorários informados e deixa lacuna quando não há', () => {
  for (const feePercentage of [undefined, null, '']) assert.deepEqual(receipt({ ...REQUEST, feePercentage }), ['R$ 10.000,00', FEE_GAP, NET_GAP], String(feePercentage));
  assert.doesNotMatch(draft('prestacao_contas_rpv', REQUEST), /%/);
  assert.doesNotMatch(draft('prestacao_contas_rpv', null), /%/, 'sem processo escolhido');
  const cases = [
    [{ feeType: 'fixo', feeAmount: 1200 }, 'R$ 1.200,00', 'R$ 8.800,00'],
    [{ feeType: 'mensal', feeMonthly: 800 }, 'R$ 800,00', 'R$ 9.200,00'],
    [{ feeType: 'exito', feePercentage: 12.5 }, 'R$ 1.250,00 (12.5%)', 'R$ 8.750,00'],
    [{ feeType: 'exito', feePercentage: 10, feeAmount: 999 }, 'R$ 1.000,00 (10%)', 'R$ 9.000,00'],
    [{ feeType: 'exito', feePercentage: '', feeAmount: 500 }, 'R$ 500,00', 'R$ 9.500,00'],
    [{ feeType: 'fixo', feePercentage: 30, feeAmount: 1200 }, 'R$ 1.200,00', 'R$ 8.800,00'],
    [{ feeType: 'misto', feePercentage: 30, feeAmount: 1200 }, 'R$ 4.200,00 (R$ 1.200,00 + 30%)', 'R$ 5.800,00'],
    [{ feeType: 'exito', feePercentage: 0 }, 'R$ 0,00 (0%)', 'R$ 10.000,00'],
    [{ feeType: 'fixo', feeAmount: 12000 }, 'R$ 12.000,00', NET_GAP]
  ];
  for (const [fees, fee, net] of cases) {
    assert.deepEqual(receipt({ ...REQUEST, ...fees }), ['R$ 10.000,00', fee, net], JSON.stringify(fees));
    if (/^R/.test(fee)) assert.equal(reais(fee.split(' (')[0]), everyScreen({ ...REQUEST, ...fees })[0], 'o mesmo valor das telas');
  }
  // Sem o valor da requisição não há o que calcular, e o valor da causa não é valor levantado.
  for (const missing of [{}, { economicValue: 45000 }, { economicValue: 45000, economicValueIsCaseValue: true }]) {
    assert.deepEqual(receipt({ ...REQUEST, requisitionAmount: null, feePercentage: 30, ...missing }), ['R$ [VALOR BRUTO]', '[30% de Honorários]', NET_GAP]);
  }
  assert.deepEqual(receipt({ ...REQUEST, requisitionAmount: null, feeType: 'misto', feeAmount: 1200, feePercentage: 30 }), ['R$ [VALOR BRUTO]', FEE_GAP, NET_GAP], 'só a parte fixa não é o total');
  assert.deepEqual(receipt({ ...REQUEST, requisitionAmount: 100.1, feePercentage: 33.33 }), ['R$ 100,10', 'R$ 33,36 (33.33%)', 'R$ 66,74'], 'centavos');
  assert.deepEqual(receipt({ ...REQUEST, requisitionAmount: undefined, rpvAmount: 5000, feePercentage: 10 }), ['R$ 5.000,00', 'R$ 500,00 (10%)', 'R$ 4.500,00'], 'campo antigo da requisição');
});

test('REV42A-OBS-05: o contrato não supõe percentual e aceita todos os tipos do formulário', () => {
  const GAP = '[PERCENTUAL]%';
  for (const process of [null, REQUEST, { ...REQUEST, feePercentage: '' }, { ...REQUEST, feeType: 'exito', feePercentage: null }]) assert.match(clause(process), /^Honorários contratuais de \[PERCENTUAL\]% \(quota litis\)/);
  const cases = [
    [{ feeType: 'exito', feePercentage: 12.5 }, 'Honorários contratuais de 12.5% (quota litis) incidentes'],
    [{ feePercentage: 20 }, 'Honorários contratuais de 20% (quota litis) incidentes'],
    [{ feeType: 'Êxito', feePercentage: 20 }, 'Honorários contratuais de 20% (quota litis) incidentes'],
    [{ feeType: 'fixo', feeAmount: 1200 }, 'Honorários fixos no valor de R$ 1.200,00, a serem'],
    [{ feeAmount: 1200 }, 'Honorários fixos no valor de R$ 1.200,00, a serem'],
    [{ feeType: 'fixo' }, `Honorários fixos no valor de ${FEE_GAP}, a serem`],
    [{ feeType: 'mensal', feeMonthly: 800 }, 'Honorários mensais no valor de R$ 800,00, a serem'],
    [{ feeMonthly: 800 }, 'Honorários mensais no valor de R$ 800,00, a serem'],
    [{ feeType: 'mensal' }, 'Honorários mensais no valor de R$ [VALOR MENSAL], a serem'],
    [{ feeType: 'horas' }, 'Honorários por hora de trabalho, no valor de R$ [VALOR DA HORA] por hora'],
    [{ feeType: 'misto', feeAmount: 1200, feePercentage: 30 }, 'Honorários mistos no valor fixo de R$ 1.200,00, acrescidos de 30%'],
    [{ feeAmount: 1200, feePercentage: 30 }, 'Honorários mistos no valor fixo de R$ 1.200,00, acrescidos de 30%'],
    [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, `Honorários mistos no valor fixo de R$ 1.200,00 e mensal de R$ 800,00, acrescidos de ${GAP}`],
    [{ feeType: 'misto', feeMonthly: 800, feePercentage: 30 }, 'Honorários mistos no valor mensal de R$ 800,00, acrescidos de 30%'],
    [{ feeType: 'misto' }, `Honorários mistos no valor fixo de ${FEE_GAP}, acrescidos de ${GAP}`]
  ];
  for (const [fees, expected] of cases) assert.ok(clause({ ...BASE, ...fees }).startsWith(expected), `${JSON.stringify(fees)}: ${clause({ ...BASE, ...fees })}`);
  assert.throws(() => clause({ ...BASE, feeType: 'inventado' }), /tipo de honorários do processo não é válido/);
});

test('REV42A-OBS-06: mudar o percentual de uma RPV grava, e a prévia é o que a lista mostra', async () => {
  const cases = [
    [{ feePercentage: 10 }, 20, '2000.00'],
    [{ feeType: 'exito', feePercentage: 10, feeAmount: 700 }, 20, '2000.00'],
    [{ feeType: 'misto', feePercentage: 10, feeAmount: 500 }, 20, '2500.00'],
    [{}, 20, '2000.00'],
    [{ feePercentage: 10 }, '', '0.00']
  ];
  for (const [fees, percentage, expected] of cases) {
    const entry = openRow({ ...REQUEST, ...fees });
    entry.type({ finFeePctInput: String(percentage) });
    assert.equal(entry.preview()[0], expected, JSON.stringify(fees));
    const saved = await entry.send();
    assert.equal(saved.feePercentage, percentage === '' ? null : percentage);
    assert.deepEqual([saved.feeType, saved.feeAmount, saved.requisitionAmount], [fees.feeType, fees.feeAmount, 10000], 'o resto fica como estava');
    assert.deepEqual(everyScreen(saved), all(expected));
  }
  // Honorários informados em valor: o percentual não mudaria nada, então o campo não aceita edição e diz por quê.
  for (const fees of [{ feeType: 'fixo', feeAmount: 1200, feePercentage: 10 }, { feeType: 'mensal', feeMonthly: 800 }]) {
    const entry = openRow({ ...REQUEST, ...fees });
    assert.equal(entry.fields.finFeePctInput.disabled, true);
    assert.match(entry.fields.finFeePctHint.textContent, /Para mudar, abra o processo/);
    entry.type({ finGrossInput: '20000' });
    assert.equal(entry.preview()[0], expectedFees(fees).toFixed(2));
    const saved = await entry.send();
    assert.deepEqual([saved.requisitionAmount, saved.feePercentage, saved.feeAmount, saved.feeMonthly], [20000, fees.feePercentage, fees.feeAmount, fees.feeMonthly]);
  }
});

test('REV42A-OBS-06: abrir e salvar um lançamento sem mexer não altera nada', async () => {
  const cases = [
    { ...BASE, feeType: 'mensal', feeMonthly: 300, feeAmount: 500 },
    { ...BASE, feeType: 'fixo', feeMonthly: 300, feeAmount: 500 },
    { ...BASE, feeType: 'exito', feePercentage: 0, feeAmount: 500 },
    { ...BASE, feeType: 'exito', feePercentage: '', feeAmount: 500 },
    { ...BASE, feeType: 'exito', feeAmount: 500 },
    { ...BASE, feeType: 'exito', feePercentage: 33, feeAmount: 500 },
    { ...BASE, feeType: 'exito', feePercentage: 33.33, feeAmount: 0.01 },
    { ...BASE, feeType: 'exito', feePercentage: '33', feeAmount: '500' },
    { ...BASE, feeType: 'fixo', feeAmount: 0 },
    ...['mensal', 'fixo'].map(feeType => ({ ...BASE, feeType, feeMonthly: 300, feeAmount: 500, feeStatus: 'em_dia', requisitionStatus: 'repassado' })),
    REQUEST, { ...REQUEST, feePercentage: 12.25 }, { ...REQUEST, feeType: 'exito', feePercentage: 30, feeAmount: 2500 },
    { ...REQUEST, feeType: 'fixo', feeAmount: 1200 }, { ...REQUEST, requisitionAmount: null }, { ...REQUEST, requisitionAmount: undefined, rpvAmount: 5000 }
  ];
  for (const process of cases) {
    const entry = openRow(process);
    const { value } = entry.fields.finGrossInput;
    assert.equal(value, Math.round(value * 100) / 100, 'o navegador recusa fração de centavo');
    const { updatedAt, financialUpdatedAt, ...saved } = await entry.send();
    assert.deepEqual(saved, process, JSON.stringify(process));
    assert.ok(updatedAt && financialUpdatedAt);
    assert.deepEqual(financialView([saved]), financialView([process]));
  }
});

test('REV42A-OBS-06: cada tipo grava só o próprio campo', async () => {
  const both = { ...BASE, feeMonthly: 300, feeAmount: 500, feePercentage: 10 };
  const values = ({ feeType, feePercentage, feeAmount, feeMonthly, feeStatus }) => [feeType, feePercentage, feeAmount, feeMonthly, feeStatus];
  const monthly = openRow({ ...both, feeType: 'mensal' });
  assert.deepEqual([monthly.fields.finGrossInput.value, monthly.fields.finFeePctInput.disabled, monthly.fields.finGrossLabel.textContent], [300, true, 'Valor dos honorários (R$)']);
  monthly.type({ finGrossInput: '350' });
  assert.deepEqual(monthly.preview(), ['350.00', 'Não se aplica']);
  assert.deepEqual(values(await monthly.send()), ['mensal', 10, 500, 350, 'pendente']);
  assert.deepEqual(values(await editEntry({ ...both, feeType: 'fixo' }, 'honorarios', { grossAmount: '700' })), ['fixo', 10, 700, 300, 'pendente']);

  // Êxito sem percentual: o que se edita é o valor. Com percentual, a base é recalculada só quando algo muda.
  const noRate = openRow({ ...BASE, feeType: 'exito', feePercentage: 0, feeAmount: 500 });
  assert.deepEqual([noRate.fields.finGrossInput.value, noRate.fields.finFeePctInput.disabled, noRate.fields.finGrossLabel.textContent], [500, true, 'Valor dos honorários (R$)']);
  noRate.type({ finGrossInput: '650' });
  assert.deepEqual(values(await noRate.send()), ['exito', 0, 650, undefined, 'pendente']);
  const rated = openRow({ ...BASE, feeType: 'exito', feePercentage: 10, feeAmount: 500 });
  assert.deepEqual([rated.fields.finGrossInput.value, rated.fields.finFeePctInput.value, rated.fields.finGrossLabel.textContent], [5000, 10, 'Valor Bruto / Base (R$)']);
  rated.type({ finFeePctInput: '20' });
  assert.equal(rated.preview()[0], '1000.00');
  assert.deepEqual(values(await rated.send()), ['exito', 20, 1000, undefined, 'pendente']);
  assert.deepEqual(values(await editEntry({ ...BASE, feeType: 'exito', feePercentage: 10, feeAmount: 500 }, 'honorarios', { grossAmount: '6000' })), ['exito', 10, 600, undefined, 'pendente']);

  // A linha mostra o campo de outro tipo: a edição é no processo, onde os dois campos aparecem.
  for (const fees of [{ feeType: 'mensal', feeAmount: 500 }, { feeType: 'fixo', feeMonthly: 800 }, { feeType: 'exito', feeMonthly: 800 }, { feeType: 'misto', feeAmount: 500 }]) {
    const entry = openRow({ ...BASE, ...fees });
    assert.deepEqual([entry.opened, entry.fields.finModalTitle.textContent], [['p1'], ''], JSON.stringify(fees));
  }
});

test('REV42A-OBS-01: o lançamento de requisição abre com o percentual do processo ou em branco, e não inventa 30%', async () => {
  const start = process => {
    const entry = financialEntry(process);
    entry.fields.financialEntryBackdrop = { classList: { add() {}, remove() {}, contains: () => false } };
    entry.feature.openEntryModal();
    entry.fields.finTypeSelect.value = 'rpv';
    return entry;
  };
  for (const fees of [{}, { feeType: 'horas' }, { feeType: 'fixo' }, { feePercentage: '' }]) {
    const entry = start({ ...BASE, ...fees });
    entry.type({ finProcessSelect: 'p1', finGrossInput: '10000' });
    assert.deepEqual([entry.fields.finFeePctInput.value, entry.fields.finFeePctInput.disabled, ...entry.preview()], ['', false, '0.00', '10000.00']);
    const saved = await entry.send();
    assert.deepEqual([saved.requisitionAmount, saved.feePercentage, ...everyScreen(saved)], [10000, fees.feePercentage, ...all('0.00')], JSON.stringify(fees));
  }
  for (const fees of [{ feeType: 'exito', feePercentage: 20 }, { feeType: 'fixo', feeAmount: 1200 }, { feeMonthly: 800 }, { feePercentage: 0 }]) {
    const entry = start({ ...BASE, ...fees });
    entry.type({ finFeePctInput: '15', finGrossInput: '10000', finProcessSelect: 'p1' });
    assert.deepEqual([entry.fields.finFeePctInput.value, entry.fields.finFeePctInput.disabled], [fees.feePercentage ?? '', true], 'valem os honorários do processo');
    const [shown] = entry.preview();
    const { feePercentage, ...saved } = await entry.send();
    assert.equal(feePercentage, fees.feePercentage);
    assert.deepEqual(everyScreen({ ...saved, feePercentage }), all(shown), 'a lista repete a prévia');
  }
  // Trocar de processo ou de tipo não carrega o percentual do anterior.
  const entry = start({ ...BASE, feePercentage: 25 });
  entry.type({ finProcessSelect: 'p1' });
  assert.equal(entry.fields.finFeePctInput.value, 25);
  entry.type({ finProcessSelect: '' });
  assert.deepEqual([entry.fields.finFeePctInput.value, entry.fields.finFeePctInput.disabled], ['', false]);
  entry.type({ finFeePctInput: '20', finTypeSelect: 'fixo', finGrossInput: '1200' });
  assert.deepEqual([entry.fields.finFeePctInput.value, entry.fields.finFeePctInput.disabled, ...entry.preview()], ['', true, '1200.00', 'Não se aplica']);
  assert.match(entry.fields.finFeePctHint.textContent, /Não se aplica/);
});

test('REV42A-OBS-03: mudar só a situação não transforma o valor da causa em valor da requisição', async () => {
  const [migrated] = migrate3To4({ schemaVersion: 3, processes: [{ ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'requisitado', economicValue: 30000, feePercentage: 30 }] }).processes;
  assert.deepEqual([financialView([migrated]).rows, ...everyScreen(migrated)], [['RPV / Alvará (30%) | 30000.00 | Requisitado / Expedido'], ...all('9000.00')], 'sem ação de ninguém, continua como estava');
  const changed = await editEntry(migrated, 'rpv', { status: 'disponivel_saque' });
  assert.deepEqual([changed.requisitionStatus, changed.requisitionAmount, changed.economicValue], ['disponivel_saque', null, 30000]);
  const informed = await editEntry(changed, 'rpv', { grossAmount: '12000' });
  assert.deepEqual([informed.requisitionAmount, informed.economicValue, ...everyScreen(informed)], [12000, 30000, ...all('3600.00')], 'informar o valor corrige');

  // Requisição antiga sem tipo: "Requisitado" sozinho a faria sumir, então o valor vai para o campo próprio.
  const old = { ...BASE, economicValue: 2000, feePercentage: 20, requisitionStatus: 'disponivel_saque' };
  assert.equal((await editEntry(old, 'rpv', { status: 'aguardando_deposito' })).requisitionAmount, undefined);
  const requested = await editEntry(old, 'rpv', { status: 'requisitado' });
  assert.deepEqual([requested.requisitionAmount, ...everyScreen(requested)], [2000, ...all('400.00')]);
  assert.equal((await editEntry({ ...REQUEST, requisitionAmount: null }, 'rpv', { status: 'repassado' })).requisitionAmount, null, 'sem valor informado, não grava zero');
  assert.equal((await launch({ ...BASE, requisitionType: 'rpv_federal' }, { entryType: 'rpv', status: 'requisitado', grossAmount: '0' })).requisitionAmount, 0, 'zero lançado é informado');
});

const snapshot = ({ value, movements = [], hash = 'a' }) => ({ metadata: { cnj: CASE.replace(/\D/g, ''), court: 'TJRS', value }, parties: [], movements, provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2099-06-01T10:00:00Z', sha256Payload: hash.repeat(64) } });

test('REV42A-OBS-03: o valor da causa que o TJRS informa corrige a requisição antiga só com o tipo', () => {
  const typeOnly = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 30000, feePercentage: 30 };
  for (const value of [45000, 30000]) {
    const { process, changed } = reconcileTjrsSnapshot(typeOnly, snapshot({ value }));
    assert.deepEqual([changed, process.economicValue, process.economicValueIsCaseValue, ...everyScreen(process)], [true, 30000, true, ...all('0.00')], String(value));
  }
  const synced = { ...reconcileTjrsSnapshot({ ...BASE, requisitionType: 'rpv_federal' }, snapshot({ value: 45000 })).process, economicValue: 30000, economicValueIsCaseValue: undefined };
  assert.equal(reconcileTjrsSnapshot(synced, snapshot({ value: 45000 })).process.economicValueIsCaseValue, true, 'também sem novidade no tribunal');
  // Fora desse caso, um valor diferente não diz o que o gravado significa.
  for (const [process, value] of [[typeOnly, null], [typeOnly, 0], [{ ...typeOnly, requisitionAmount: 10000 }, 45000], [{ ...typeOnly, rpvAmount: 5000 }, 45000], [{ ...typeOnly, requisitionType: '' }, 45000]]) {
    const result = reconcileTjrsSnapshot(process, snapshot({ value })).process;
    assert.deepEqual([result.economicValueIsCaseValue, everyScreen(result)], [undefined, everyScreen(process)], JSON.stringify([process, value]));
  }
});

test('REV42A-OBS-04: mudar a mensalidade ou o percentual também é cobrar de novo', async () => {
  const before = { feeStatus: 'em_dia', feePercentage: 20, feeAmount: 500, feeMonthly: 300 };
  assert.equal(chargesFeesAgain(before, { ...before }), false);
  for (const field of ['feePercentage', 'feeAmount', 'feeMonthly']) {
    for (const value of [90, 0, '', null]) assert.equal(chargesFeesAgain(before, { ...before, [field]: value }), true, `${field}=${value}`);
    assert.equal(chargesFeesAgain(before, { ...before, [field]: `${before[field]}.00` }), false, `${field}: o mesmo valor em texto`);
    assert.equal(chargesFeesAgain(before, { ...before, [field]: 90, feeStatus: 'quitado' }), false, `${field}: quitado`);
  }
  const paid = { ...BASE, feeStatus: 'em_dia', requisitionStatus: 'repassado' };
  await scenario(async ({ context, people, read, write }) => {
    for (const [fees, change, expected] of [[{ feeType: 'mensal', feeMonthly: 300 }, { feeMonthly: '450' }, '450.00'], [{ feeType: 'exito', feePercentage: 20, feeAmount: 500 }, { feePercentage: '30' }, '500.00']]) {
      await write({ processes: [{ ...paid, ...fees }] });
      const form = processForm(await openTab(people.titular, context.url), read).open('p1').set(change);
      assert.equal(form.status()[1], '', JSON.stringify(change));
      const saved = await form.save();
      assert.deepEqual([saved.requisitionStatus, ...everyScreen(saved)], ['', ...all(expected)]);
    }
  }, ['gestor'], PRO);
  assert.equal((await editEntry({ ...paid, feeType: 'mensal', feeMonthly: 300, feeAmount: 500 }, 'honorarios', { grossAmount: '450' })).requisitionStatus, '');
  assert.equal((await editEntry({ ...paid, feeType: 'exito', feePercentage: 20, feeAmount: 500 }, 'honorarios', { feePercentage: '30' })).requisitionStatus, '');
});

test('REV42A-OBS-07: andamentos do TJRS sem número de evento não se juntam nem se repetem', () => {
  const movement = (description, eventNumber, day = 1) => ({ ...(eventNumber === undefined ? {} : { eventNumber }), date: `2099-06-0${day}T10:00:00Z`, description });
  const sync = (process, movements, hash = 'b') => reconcileTjrsSnapshot(process, snapshot({ movements, hash })).process;
  const texts = process => process.movements.map(item => item.description);
  for (const missing of [null, '', ' ', undefined, false]) {
    const sent = [movement('Despacho', missing), movement('Sentença', missing, 2)];
    const first = sync(BASE, sent);
    assert.deepEqual([texts(first), first.lastMovement, first.movements.map(item => item.eventNumber)], [['Despacho', 'Sentença'], 'Sentença', [null, null]], JSON.stringify(missing));
    assert.deepEqual(texts(sync(first, sent, 'c')), ['Despacho', 'Sentença'], 'outra consulta não repete');
    assert.deepEqual(texts(sync(first, [...sent, movement('Recurso', missing, 3)], 'c')), ['Despacho', 'Sentença', 'Recurso']);
    // O que a versão anterior gravou: só o primeiro, com número zero.
    const collapsed = { ...first, movements: [{ ...first.movements[0], eventNumber: 0 }] };
    assert.deepEqual(sync(collapsed, sent, 'c').movements.map(item => [item.description, item.eventNumber]), [['Despacho', null], ['Sentença', null]], 'o que faltava volta, e o gravado não se repete');
    // O número pode chegar depois, ou deixar de vir.
    const numbered = sync(first, [movement('Despacho', 1), movement('Sentença', 2, 2)], 'c');
    assert.deepEqual([texts(numbered), numbered.movements.map(item => item.eventNumber)], [['Despacho', 'Sentença'], [1, 2]]);
    const back = sync(numbered, sent, 'd');
    assert.deepEqual([texts(back), back.movements.map(item => item.eventNumber)], [['Despacho', 'Sentença'], [1, 2]]);
  }
  const mixed = sync(BASE, [movement('Despacho', 1), movement('Despacho', null), movement('Sentença', '2', 2)]);
  assert.deepEqual(mixed.movements.map(item => [item.description, item.eventNumber]), [['Despacho', 1], ['Despacho', null], ['Sentença', 2]], 'com e sem número na mesma consulta');
  assert.deepEqual(texts(sync({ ...BASE, movements: [{ date: '2099-06-01', description: 'Despacho', source: 'Interna' }] }, [movement('Despacho', null)])), ['Despacho', 'Despacho'], 'anotação interna não é tocada');
});
