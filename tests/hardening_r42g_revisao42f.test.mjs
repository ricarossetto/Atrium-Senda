/**
 * Rodada 42G — observações da revisão da 42F (REV42F-OBS-01 e OBS-02) e pendências declaradas nela: o conselho do contrato
 * deixa a cláusula completa para quem o segue, o lançamento mensal cita a mensalidade que apaga, o êxito lançado em processo
 * que já é de êxito diz o que troca, e o percentual sai com vírgula nas listas.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createProcessesFeature } from '../js/features/processes.js';
import { financialView } from './r41o-form.mjs';
import { generate, hint, launch } from './r42e-fees.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };

const contract = process => generate(process, 'contrato_honorarios');
const clause = process => /pagará ao CONTRATADO:\n(.*)/.exec(contract(process).text)[1];

test('REV42F-OBS-01: quem segue o conselho do contrato fica com a cláusula completa', () => {
  const mixed = { ...REQUEST, feeType: 'misto', feePercentage: 30, feeAmount: 3000 };
  const ONLY_AMOUNT = 'apague esse valor no processo.';
  const TYPE_TOO = 'apague esse valor no processo e mude o tipo para Êxito.';
  const SUCCESS = 'Honorários contratuais de 30% (quota litis) incidentes sobre o proveito econômico auferido pelo CONTRATANTE ao final da demanda.';
  const cases = [
    [mixed, TYPE_TOO, SUCCESS],
    [{ ...mixed, requisitionType: '', requisitionAmount: null, requisitionStatus: '' }, TYPE_TOO, SUCCESS],
    // Mensalidade de R$ 0,00 não é parte fixa: sem mudar o tipo, a cláusula cobraria "valor mensal de R$ 0,00".
    [{ ...mixed, feeMonthly: 0 }, TYPE_TOO, SUCCESS],
    [{ ...mixed, feeType: '', feeMonthly: 0 }, TYPE_TOO, SUCCESS],
    // Com mensalidade, o processo continua misto; sem tipo, a cláusula já segue os valores que restam.
    [{ ...mixed, feeMonthly: 800 }, ONLY_AMOUNT, 'Honorários mistos no valor mensal de R$ 800,00, acrescidos de 30% sobre o êxito econômico auferido.'],
    [{ ...mixed, feeType: '', feeMonthly: 800 }, ONLY_AMOUNT, 'Honorários mistos no valor mensal de R$ 800,00, acrescidos de 30% sobre o êxito econômico auferido.'],
    [{ ...mixed, feeType: '' }, ONLY_AMOUNT, SUCCESS]
  ];
  for (const [process, advice, after] of cases) {
    const label = JSON.stringify([process.feeType, process.feeMonthly ?? null, process.requisitionType]);
    const { notice } = contract(process);
    assert.ok(notice.endsWith(`Se R$ 3.000,00 for o próprio êxito, ele está somado duas vezes: ${advice}`), `${label}: ${notice}`);
    // O que a pessoa faz ao seguir o conselho, ao pé da letra.
    const followed = { ...process, feeAmount: null, ...(advice === TYPE_TOO ? { feeType: 'exito' } : {}) };
    assert.equal(clause(followed), after, label);
    assert.equal(contract(followed).notice, '', label);
  }
  // No recibo, apagar o valor basta: o conselho não muda.
  const receipt = generate(mixed).notice;
  assert.ok(receipt.endsWith(`somado duas vezes: ${ONLY_AMOUNT}`), receipt);
  assert.match(generate({ ...mixed, feeAmount: null }).text, /R\$ 3\.000,00 \(30%\)\n.*R\$ 7\.000,00/);
});

test('REV42F-OBS-02: o lançamento mensal cita a mensalidade que apaga, mesmo quando o êxito gravado é cópia do calculado', async () => {
  const success = { ...REQUEST, feeType: 'exito', feePercentage: 30, feeMonthly: 800 };
  const text = amount => `Não se aplica a este tipo de lançamento. Este lançamento substitui a mensalidade de 800.00 e muda o tipo para Mensal, e o êxito de ${amount} deixa de contar. Para manter tudo, edite o processo.`;
  for (const [process, amount] of [
    [{ ...success, feeAmount: 3000 }, '3000.00'],
    // Sem êxito gravado, gravado sobre outra base ou com requisição antiga: a mensalidade apagada é a mesma.
    [{ ...success, feeAmount: null }, '3000.00'],
    [{ ...success, feeAmount: 3000, requisitionAmount: 10850 }, '3255.00'],
    [{ ...success, feeAmount: 13500, requisitionAmount: null, economicValue: 45000 }, '13500.00'],
    // Sem requisição, o êxito que conta é o gravado.
    [{ ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000, feeMonthly: 800 }, '3000.00']
  ]) {
    const label = JSON.stringify([process.feeAmount, process.requisitionAmount ?? null]);
    const entry = launch(process, 'mensal', '500');
    assert.equal(hint(entry), text(amount), label);
    const saved = await entry.send();
    assert.deepEqual([saved.feeType, saved.feeMonthly, saved.feeAmount], ['mensal', 500, process.feeAmount], `${label}: a mensalidade é trocada, e o êxito gravado fica`);
  }
  // Sem mensalidade, ou com ela em zero, não há o que citar; e o lançamento fixo não apaga a mensalidade.
  for (const feeMonthly of [null, 0]) assert.doesNotMatch(hint(launch({ ...success, feeAmount: 3000, feeMonthly }, 'mensal', '500')), /mensalidade|substitui/);
  const fixed = launch({ ...success, feeAmount: 3000 }, 'fixo', '500');
  assert.equal(hint(fixed), 'Não se aplica a este tipo de lançamento. Este lançamento muda o tipo para Fixo, e o êxito de 3000.00 deixa de contar. Para manter os dois, edite o processo.');
  assert.equal((await fixed.send()).feeMonthly, 800);
});

test('Pendência da 42F: o êxito lançado em processo que já é de êxito diz o que troca', async () => {
  const ONE = 'O processo guarda um êxito só: para manter o atual, não salve este lançamento.';
  const REQUESTED = 'Vale o valor da requisição do processo (10000.00), e não a base digitada. ';
  const success = { ...BASE, feeType: 'exito', feePercentage: 20, feeAmount: 2000 };
  const requested = { ...success, ...REQUEST };
  /** O que está à vista ao digitar, e o que fica gravado: percentual, valor e mensalidade. */
  const cases = [
    [success, ['10000', '30'], `Este lançamento substitui o êxito de 2000.00 e troca o percentual de 20% por 30%. ${ONE}`, [30, 3000]],
    [success, ['15000', '20'], `Este lançamento substitui o êxito de 2000.00. ${ONE}`, [20, 3000]],
    [success, ['10000', '0'], `Este lançamento substitui o êxito de 2000.00 e troca o percentual de 20% por 0%. ${ONE}`, [0, 0]],
    // O valor pode coincidir com outro percentual, e o percentual pode nunca ter tido valor.
    [success, ['16000', '12.5'], `Este lançamento troca o percentual de 20% por 12,5%. ${ONE}`, [12.5, 2000]],
    [{ ...success, feeAmount: null }, ['10000', '30'], `Este lançamento troca o percentual de 20% por 30%. ${ONE}`, [30, 3000]],
    [{ ...success, feePercentage: null }, ['10000', '30'], `Este lançamento substitui o êxito de 2000.00. ${ONE}`, [30, 3000]],
    // Com requisição, a base é a dela. Se o gravado não é o que conta, o aviso diz de qual fala.
    [requested, ['1', '30'], `${REQUESTED}Este lançamento substitui o êxito de 2000.00 e troca o percentual de 20% por 30%. ${ONE}`, [30, 3000]],
    [{ ...requested, feeAmount: 3000 }, ['1', '20'], `${REQUESTED}Este lançamento substitui o êxito gravado de 3000.00. ${ONE}`, [20, 2000]],
    // Com parcelas, o previsto é o delas.
    [{ ...success, feeInstallments: [{ id: 'i1', amount: 500, status: 'pendente', dueDate: '2099-07-01' }] }, ['10000', '30'], `Este lançamento substitui o êxito de 2000.00 e troca o percentual de 20% por 30%. O previsto continua sendo a soma das parcelas. ${ONE}`, [30, 3000]],
    // Processo de êxito que só tinha a mensalidade: ela deixa de contar, e dá para manter as duas.
    [{ ...success, feePercentage: null, feeAmount: null, feeMonthly: 800 }, ['10000', '30'], 'Com este lançamento, a mensalidade de 800.00 deixa de contar. Para manter os dois, edite o processo.', [30, 3000]],
    [{ ...success, feeAmount: null, feeMonthly: 800 }, ['10000', '30'], 'Este lançamento troca o percentual de 20% por 30%, e a mensalidade de 800.00 deixa de contar. Para manter o que o processo já tem, edite-o.', [30, 3000]],
    // Nada se perde: o mesmo êxito, inclusive sem arredondar, ou o primeiro.
    [success, ['10000', '20.0'], '', [20, 2000]],
    [requested, ['1', '20'], REQUESTED.trim(), [20, 2000]],
    [{ ...success, feePercentage: 33.33, feeAmount: 33.36333 }, ['100.1', '33.33'], '', [33.33, 33.36]],
    [{ ...success, feePercentage: null, feeAmount: null }, ['10000', '30'], '', [30, 3000]],
    [{ ...success, feePercentage: 0, feeAmount: 0 }, ['10000', '30'], '', [30, 3000]]
  ];
  for (const [process, typed, text, written] of cases) {
    const label = JSON.stringify([process.feePercentage, process.feeAmount, process.requisitionAmount ?? null, typed]);
    const entry = launch(process, 'exito', ...typed);
    assert.equal(hint(entry), text, label);
    const saved = await entry.send();
    assert.deepEqual([saved.feeType, saved.feePercentage, saved.feeAmount, saved.feeMonthly], ['exito', ...written, process.feeMonthly], label);
  }
  // Falta digitar a base ou o percentual: ainda não há o que comparar.
  for (const typed of [['', '30'], ['10000', ''], ['', '']]) assert.equal(hint(launch(success, 'exito', ...typed)), '', JSON.stringify(typed));
  // Editar o próprio êxito é mudar o que está à vista: não há aviso.
  const editing = launch(success, 'exito', '');
  editing.feature.editRecord({ processId: 'p1', kind: 'honorarios' });
  editing.type({ finFeePctInput: '30' });
  assert.equal(hint(editing), '');
});

test('Pendência da 42F: com requisição antiga, o aviso do êxito não fala do valor que pode ser o da causa', async () => {
  const old = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 45000, feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
  const entry = launch(old, 'exito', '20000', '30');
  assert.match(hint(entry), /^Vale a base digitada\. .* Este lançamento substitui o êxito gravado de 3000\.00\. O processo guarda um êxito só: para manter o atual, não salve este lançamento\.$/);
  assert.doesNotMatch(hint(entry), /13500/, 'os totais continuam sobre o valor à vista: esse êxito não deixa de contar');
  assert.equal((await entry.send()).feeAmount, 6000);
});

/** A etiqueta de honorários da lista clássica de processos. */
function feeChip(process) {
  const body = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  createProcessesFeature({
    store: { state: { processes: [process], contacts: [] } }, windowRef: {},
    documentRef: { getElementById: id => (id === 'processTableBody' ? body : null), querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } },
    normalizeText: String, escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0,
    sortRecords: records => records, updateTableSortHeaders() {}, showToast() {}, getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false
  }).render();
  return /<span class="fee-chip [^"]*">([^<]*)/.exec(body.innerHTML)?.[1] ?? null;
}

test('Pendência da 42F: o percentual sai com vírgula no Financeiro e na lista clássica de processos', t => {
  const { KellerAuth } = globalThis;
  t.after(() => { globalThis.KellerAuth = KellerAuth; });
  globalThis.KellerAuth = { currentUser: {}, secureFetch: async () => ({ ok: false, json: async () => ({}) }) };
  for (const [feePercentage, text] of [[12.5, '12,5%'], [33.33, '33,33%'], [30, '30%']]) {
    const process = { ...REQUEST, feeType: 'exito', feePercentage };
    assert.equal(financialView([process]).rows[0].split(' | ')[0], `RPV / Alvará (${text})`);
    assert.equal(feeChip(process), `${text} êxito`);
  }
  assert.equal(financialView([{ ...REQUEST, feeType: 'exito', feePercentage: 0 }]).rows[0].split(' | ')[0], 'RPV / Alvará (0%)');
});
