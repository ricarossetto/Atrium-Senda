/**
 * Rodada 42D — observações da revisão da 42C (REV42C-OBS-01 a OBS-04): êxito em requisição de valor não confirmado, troca
 * de êxito para misto, prestação de contas com honorário zero e andamentos do TJRS em consulta parcial repetida.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildClientContext } from '../js/core/client-context.js';
import { createDocumentsFeature } from '../js/features/documents.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { reconcileTjrsSnapshot } from '../lib/judicial/tjrs-sidecar-client.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';
import { dashboardFees, financialView, processForm } from './r41o-form.mjs';
import { financialEntry } from './r42a-financial.mjs';

const CASE = '5001111-04.2099.8.21.0001';
const BASE = { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
/** Requisição antiga, só com o tipo: o valor à vista é o da causa, ou pode ser. */
const OLD = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 45000 };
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

/** "Novo lançamento" de êxito, com o que a pessoa digita. */
function launchSuccess(process, gross, percentage, store = null) {
  const entry = financialEntry(process, store);
  entry.fields.financialEntryBackdrop = { classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {} };
  entry.feature.openEntryModal();
  entry.type({ finTypeSelect: 'exito', finProcessSelect: 'p1', finGrossInput: gross, finFeePctInput: percentage });
  return entry;
}
const summary = entry => [entry.fields.finSumGross.textContent, ...entry.preview()];
const hint = entry => entry.fields.finFeePctHint.textContent;

test('REV42C-OBS-01: êxito em requisição de valor não confirmado usa a base digitada e pede a confirmação', async () => {
  const unconfirmed = [
    [OLD, 'só com o tipo'],
    [{ ...OLD, requisitionType: '' }, 'só com a situação'],
    [{ ...OLD, requisitionAmount: null, rpvAmount: null }, 'com os campos vazios']
  ];
  for (const [process, label] of unconfirmed) {
    const entry = launchSuccess(process, '10000', '30');
    assert.deepEqual(summary(entry), ['10000.00', '3000.00', '7000.00'], `${label}: a prévia usa a base digitada`);
    assert.match(hint(entry), /^Vale a base digitada\..*\(45000\.00\) pode ser o da causa.*confirme/, label);
    assert.doesNotMatch(hint(entry), /não a base digitada/, label);
    const saved = await entry.send();
    assert.deepEqual([saved.feeType, saved.feePercentage, saved.feeAmount, saved.requisitionAmount || null, saved.economicValue], ['exito', 30, 3000, null, 45000], label);
    assert.match(entry.audits.at(-1), /: 10000\.00 \(/, `${label}: a auditoria registra a base que valeu`);
    // O registro antigo só muda quando alguém informa o valor. O aviso diz isso.
    assert.match(hint(entry), /Até lá, os totais continuam calculados sobre ele\./, label);
    assert.deepEqual(everyScreen(saved), all('13500.00'), label);
    assert.deepEqual(everyScreen({ ...saved, economicValueIsCaseValue: true }), all('3000.00'), `${label}: reconhecido como valor da causa, fica o que foi lançado`);
    assert.deepEqual(everyScreen({ ...saved, requisitionAmount: 10000 }), all('3000.00'), `${label}: valor informado`);
  }
  assert.deepEqual(summary(launchSuccess(OLD, '10000', '0')), ['10000.00', '0.00', '10000.00'], '0% continua zero');
  assert.deepEqual(summary(launchSuccess(OLD, '10000', '33.33')), ['10000.00', '3333.00', '6667.00']);

  // Com valor informado, inclusive no campo antigo, vale o da requisição.
  for (const amount of [{ requisitionAmount: 20000 }, { rpvAmount: 20000 }]) {
    const entry = launchSuccess({ ...OLD, ...amount }, '10000', '30');
    assert.deepEqual(summary(entry), ['20000.00', '6000.00', '14000.00'], JSON.stringify(amount));
    assert.match(hint(entry), /^Vale o valor da requisição do processo \(20000\.00\), e não a base digitada\.$/);
    const saved = await entry.send();
    assert.deepEqual([saved.feeAmount, ...everyScreen(saved)], [6000, ...all('6000.00')]);
    assert.match(entry.audits.at(-1), /: 20000\.00 \(/);
  }
  // Marcado como valor da causa, não há valor a confirmar.
  const marked = launchSuccess({ ...OLD, economicValueIsCaseValue: true }, '10000', '30');
  assert.deepEqual([...summary(marked), hint(marked)], ['10000.00', '3000.00', '7000.00', '']);
});

test('REV42C-OBS-01: o valor gravado é o mesmo pelo titular e pelo perfil Financeiro, nos dois modos de acesso', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    await inBothModes(async mode => {
      for (const [process, expected] of [[OLD, 3000], [REQUEST, 3000], [{ ...REQUEST, requisitionAmount: 20000 }, 6000]]) {
        for (const who of ['titular', 'financeiro']) {
          await write({ processes: [process] });
          const { store } = await openTab(people[who], context.url);
          const entry = launchSuccess(process, '10000', '30', store);
          const [, fee] = summary(entry);
          await entry.send();
          const [saved] = (await read()).processes;
          assert.deepEqual([saved.feeType, saved.feeAmount, saved.economicValue ?? null, saved.requisitionAmount ?? null, fee], ['exito', expected, process.economicValue ?? null, process.requisitionAmount ?? null, expected.toFixed(2)], `${mode}, ${who}`);
        }
      }
    });
  }, ['financeiro'], PRO);
});

test('REV42C, fora do escopo: o lançamento de êxito avisa que substitui o valor fixo', () => {
  for (const feeType of ['misto', 'fixo']) {
    const entry = launchSuccess({ ...BASE, feeType, feeAmount: 1200 }, '10000', '30');
    assert.match(hint(entry), /substitui o valor fixo de 1200\.00 e muda o tipo para Êxito\. Para manter os dois, edite o processo\./, feeType);
  }
  assert.match(hint(launchSuccess({ ...REQUEST, feeType: 'misto', feeAmount: 1200 }, '1', '30')), /e não a base digitada\. Este lançamento substitui/, 'os dois avisos juntos');
  for (const fees of [{}, { feeType: 'misto' }, { feeType: 'misto', feeAmount: 0 }]) assert.equal(hint(launchSuccess({ ...BASE, ...fees }, '1', '30')), '', JSON.stringify(fees));
  assert.match(hint(launchSuccess({ ...BASE, feeType: 'exito', feeAmount: 1200 }, '1', '30')), /^Este lançamento substitui o êxito de 1200\.00\. /, 'desde a 42G, também em processo de êxito');
});

test('REV42C-OBS-02: passar de êxito para misto só retira o que é êxito, diz o que saiu e devolve', async () => {
  await scenario(async ({ context, people, read, write }) => {
    const open = async process => {
      await write({ processes: [process] });
      return processForm(await openTab(people.titular, context.url), read).open('p1');
    };
    const success = { feeType: 'exito', feePercentage: 30 };
    const mixed = { feeType: 'misto' };

    // Os quatro cenários da revisão: o que a tela mostra e o que fica gravado.
    const calculated = await open({ ...REQUEST, ...success, feeAmount: 3000 });
    calculated.set(mixed);
    assert.deepEqual(calculated.shown('feeAmount'), ['', 'Retiramos R$ 3.000,00 deste campo: é o êxito calculado, que o percentual já soma.']);
    const one = await calculated.save();
    assert.deepEqual([one.feeAmount, ...everyScreen(one)], [null, ...all('3000.00')]);

    const fixed = await open({ ...REQUEST, ...success, feeAmount: 1200 });
    fixed.set(mixed);
    assert.deepEqual(fixed.shown('feeAmount'), ['1200', 'Mantivemos R$ 1.200,00 como parte fixa, porque não é 30% da requisição. O previsto passa a R$ 4.200,00: R$ 1.200,00 + 30% de R$ 10.000,00. Se R$ 1.200,00 for o êxito, ele está somado duas vezes: apague o valor.']);
    const two = await fixed.save();
    assert.deepEqual([two.feeAmount, ...everyScreen(two)], [1200, ...all('4200.00')]);

    const REMOVED = 'Retiramos R$ 1.200,00 deste campo, porque pode ser o êxito calculado. Sem o valor da requisição, o percentual ainda não entra no previsto, que passa a R$ 0,00. Se for a parte fixa, digite o valor de novo.';
    const unknown = await open({ ...BASE, ...success, feeAmount: 1200 });
    unknown.set(mixed);
    assert.deepEqual(unknown.shown('feeAmount'), ['', REMOVED]);
    unknown.set({ feeAmount: '1200' });
    assert.deepEqual(unknown.shown('feeAmount'), ['1200', ''], 'o aviso sai quando a pessoa digita');
    const three = await unknown.save();
    assert.deepEqual([three.feeType, three.feeAmount, ...everyScreen(three)], ['misto', 1200, ...all('1200.00')]);

    for (const process of [REQUEST, BASE]) {
      for (const percentage of ['', '0']) {
        const form = (await open({ ...process, ...success, feeAmount: 3000 })).set(mixed).set({ feePercentage: percentage });
        assert.deepEqual(form.shown('feeAmount'), ['3000', ''], 'sem percentual, não há êxito em dobro');
        const four = await form.save();
        assert.deepEqual([four.feeAmount, ...everyScreen(four)], [3000, ...all('3000.00')]);
      }
    }

    // Desistir devolve, e escolher de novo retira de novo.
    const undone = await open({ ...BASE, ...success, feeAmount: 1200 });
    undone.set(mixed).set({ feeType: 'exito' });
    assert.deepEqual(undone.shown('feeAmount'), ['1200', '']);
    undone.set(mixed).set({ feePercentage: '' }).set({ feePercentage: '30' });
    assert.deepEqual(undone.shown('feeAmount'), ['', REMOVED]);

    // O que a pessoa digita fica, em qualquer ordem.
    const typed = await open({ ...REQUEST, ...success, feeAmount: 3000 });
    typed.set(mixed).set({ feeAmount: '3000' }).set({ feePercentage: '' }).set({ feePercentage: '30' }).set({ feeType: 'exito' }).set(mixed);
    assert.deepEqual(typed.shown('feeAmount'), ['3000', 'O previsto passa a R$ 6.000,00: R$ 3.000,00 + 30% de R$ 10.000,00.']);
    const erased = await open({ ...REQUEST, ...success, feeAmount: 1200 });
    erased.set(mixed).set({ feeAmount: '' }).set({ feePercentage: '' });
    assert.deepEqual(erased.shown('feeAmount'), ['', ''], 'o que a pessoa apagou não volta');

    // O valor calculado é reconhecido pelo que estava gravado e pelo que está na tela.
    const recorded = await open({ ...REQUEST, ...success, feeAmount: 3000 });
    recorded.set({ feePercentage: '20', requisitionAmount: '12000' }).set(mixed);
    assert.equal(recorded.shown('feeAmount')[0], '', '30% de R$ 10.000, o que estava gravado');
    const onScreen = await open({ ...BASE, ...success, feeAmount: 2400 });
    onScreen.set({ requisitionType: 'rpv_federal', requisitionAmount: '12000', feePercentage: '20' }).set(mixed);
    assert.match(onScreen.shown('feeAmount')[1], /^Retiramos R\$ 2\.400,00 deste campo: é o êxito calculado/);
    const cents = await open({ ...REQUEST, ...success, requisitionAmount: 100.1, feePercentage: 33.33, feeAmount: 33.36 });
    assert.equal(cents.set(mixed).shown('feeAmount')[0], '', 'com centavos');
    const old = await open({ ...REQUEST, ...success, requisitionAmount: undefined, rpvAmount: 10000, feeAmount: 1200 });
    assert.equal(old.set(mixed).shown('feeAmount')[0], '1200', 'valor no campo antigo da requisição também é valor informado');

    // Informar ou apagar o valor da requisição depois da troca chega ao mesmo resultado.
    const later = await open({ ...BASE, ...success, feeAmount: 1200 });
    later.set(mixed).set({ requisitionType: 'rpv_federal', requisitionAmount: '10000' });
    assert.equal(later.shown('feeAmount')[0], '1200');
    assert.deepEqual(later.set({ requisitionAmount: '' }).shown('feeAmount'), ['', REMOVED]);

    // O valor da causa não confirmado não é valor de requisição.
    assert.deepEqual((await open({ ...OLD, ...success, feeAmount: 1200 })).set(mixed).shown('feeAmount'), ['', 'Retiramos R$ 1.200,00 deste campo, porque pode ser o êxito calculado. O previsto passa a R$ 13.500,00: 30% de R$ 45.000,00, que pode ser o valor da causa. Confirme o valor da requisição. Se for a parte fixa, digite o valor de novo.']);

    // Êxito em valor: digitar "50" passa por "5", que coincide, e o valor volta.
    const byValue = await open({ ...REQUEST, feeType: 'exito', feeAmount: 500 });
    byValue.set(mixed);
    assert.deepEqual(byValue.shown('feeAmount'), ['500', '']);
    assert.equal(byValue.set({ feePercentage: '5' }).shown('feeAmount')[0], '');
    assert.match(byValue.set({ feePercentage: '50' }).shown('feeAmount').join(' '), /^500 Mantivemos R\$ 500,00 .* não é 50% /);
    assert.match(byValue.set({ feePercentage: '12.5' }).shown('feeAmount')[1], /não é 12,5% /);

    // Abrir e salvar sem mexer não muda nada, e trocar para outro tipo não retira.
    assert.equal((await (await open({ ...REQUEST, ...success, feeAmount: 3000 })).save()).feeAmount, 3000);
    assert.deepEqual((await open({ ...REQUEST, ...success, feeAmount: 3000 })).set({ feeType: 'fixo' }).shown('feeAmount'), ['3000', '']);
  }, ['gestor'], PRO);
});

/** Linhas 1 a 3 da prestação de contas: bruto, honorários e líquido. */
function receipt(process) {
  const elements = Object.fromEntries(['docGenContactSelect', 'docGenProcessSelect', 'docGenPreviewText'].map(id => [id, { value: '' }]));
  Object.assign(elements, { docGenTypeSelect: { value: 'prestacao_contas_rpv' } });
  elements.docGenProcessSelect.value = process.id;
  const feature = createDocumentsFeature({ store: { state: { contacts: [], processes: [process], settings: {}, terms: [] } }, documentRef: { getElementById: id => elements[id] || null }, windowRef: {} });
  assert.equal(feature.updatePreview(), true);
  return [...elements.docGenPreviewText.value.matchAll(/^\d\. .*?\.{2,} (.*)$/gm)].map(([, value]) => value);
}
const GAP = ['R$ 10.000,00', 'R$ [VALOR DOS HONORÁRIOS]', 'R$ [VALOR LÍQUIDO]'];
const NOTHING = ['R$ 10.000,00', 'R$ 0,00', 'R$ 10.000,00'];
const paid = [{ id: 'r1', amount: 1200, status: 'recebido', date: '2099-05-01' }];
const installment = amount => [{ id: 'i1', amount, status: 'pendente', dueDate: '2099-07-01' }];

test('REV42C-OBS-03: honorário de R$ 0,00 não deixa lacuna na prestação de contas', () => {
  const zero = [
    [{ feeType: 'fixo', feeAmount: 0 }, 'fixo'],
    [{ feeType: 'mensal', feeMonthly: 0 }, 'mensal'],
    [{ feeType: 'misto', feeAmount: 0 }, 'misto'],
    [{ feeType: 'exito', feeAmount: 0 }, 'êxito em valor']
  ];
  for (const [fees, label] of zero) {
    for (const extra of [{ feeStatus: 'quitado' }, { feeStatus: 'em_dia' }, { feeStatus: 'pendente' }, { receipts: paid }, { feeInstallments: installment(0) }]) {
      assert.deepEqual(receipt({ ...REQUEST, ...fees, ...extra }), NOTHING, `${label} ${JSON.stringify(extra)}`);
    }
    // As parcelas prevalecem em todas as telas: com valor, os honorários não são zero.
    assert.deepEqual(receipt({ ...REQUEST, ...fees, feeInstallments: installment(3000) }), GAP, `${label} com parcelas`);
  }
  for (const feeStatus of ['quitado', 'pendente']) assert.deepEqual(receipt({ ...REQUEST, feeStatus }), GAP, 'honorário não informado não é zero');
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'misto', feeMonthly: 800, feeAmount: 0, feeStatus: 'em_dia' }), GAP, 'mensalidade em dia continua lacuna');
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'fixo', feeAmount: 1200, feeStatus: 'quitado' }), GAP);
});

test('REV42C, fora do escopo: 0% informado é R$ 0,00, e não lacuna', () => {
  for (const fees of [{ feePercentage: 0 }, { feeType: 'exito', feePercentage: 0 }, { feeType: 'exito', feePercentage: 0, feeStatus: 'quitado' }]) {
    assert.deepEqual(receipt({ ...REQUEST, ...fees }), ['R$ 10.000,00', 'R$ 0,00 (0%)', 'R$ 10.000,00'], JSON.stringify(fees));
    assert.deepEqual(receipt({ ...REQUEST, ...fees, requisitionAmount: null }), ['R$ [VALOR BRUTO]', 'R$ 0,00 (0%)', 'R$ [VALOR LÍQUIDO]']);
  }
  assert.deepEqual(receipt({ ...REQUEST, feePercentage: 0, feeInstallments: installment(3000) }), GAP, 'as parcelas prevalecem também sobre 0%');
  assert.deepEqual(receipt({ ...REQUEST, feePercentage: 30, requisitionAmount: null })[1], '[30% de Honorários]', 'percentual sem requisição continua lacuna');
});

const movement = (extra = {}, day = 1) => ({ date: `2099-06-0${day}T10:00:00Z`, description: 'Juntada de petição', ...extra });
const documents = (...ids) => ({ documentReferences: ids.map(id => ({ id, name: 'PET1' })) });
let consults = 0;
/** Uma consulta ao TJRS com estes andamentos; cada uma tem conteúdo diferente da anterior. */
const sync = (process, movements) => reconcileTjrsSnapshot(process, { metadata: { cnj: CASE.replace(/\D/g, ''), court: 'TJRS' }, parties: [], movements, provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2099-06-01T10:00:00Z', sha256Payload: (++consults).toString(16).padStart(64, '0') } }).process;
const stored = process => process.movements.map(item => [item.eventNumber, item.sequenceNumber, item.fingerprint.slice(0, 1), item.documentReferences.map(doc => doc.id).join()].map(value => value ?? '').join('|')).sort();

test('REV42C-OBS-04: repetir uma consulta parcial do TJRS não apaga andamento gravado', () => {
  const print = letter => ({ fingerprint: letter.repeat(64) });
  const partial = [
    [[movement(), movement(documents('d2'))], [movement()], 'a sem documento'],
    [[movement(documents('d2')), movement()], [movement()], 'em outra ordem'],
    [[movement(), movement(documents('d2')), movement(documents('d3'))], [movement(), movement(documents('d3'))], 'duas de três'],
    [[movement(), movement({ sequenceNumber: 2 })], [movement()], 'com sequência'],
    [[movement(), movement(print('a'))], [movement()], 'com impressão digital'],
    [[movement(), movement({ eventNumber: 5 })], [movement()], 'com número']
  ];
  for (const [full, part, label] of partial) {
    const first = sync(BASE, full);
    assert.equal(first.movements.length, full.length, label);
    let process = first;
    for (let turn = 1; turn <= 4; turn += 1) {
      process = sync(process, part);
      assert.deepEqual(stored(process), stored(first), `${label}: ${turn}ª repetição`);
    }
    assert.deepEqual(stored(sync(process, full)), stored(first), `${label}: a consulta completa volta sem repetir`);
  }
  // A sequência pode ser só a posição na lista: quem não tem documento fica com quem também não tem.
  const positions = sync(BASE, [movement({ sequenceNumber: 1, ...documents('d2') }), movement({ sequenceNumber: 2 })]);
  let shifted = positions;
  for (const sequenceNumber of [3, 1, 1, 4]) {
    shifted = sync(shifted, [movement({ sequenceNumber })]);
    assert.deepEqual(stored(shifted), [`|1||d2`, `|${sequenceNumber}||`].sort(), `sequência ${sequenceNumber}`);
  }
  // Sem identidade igual, a impressão digital da fonte escolhe o par, e depois a sequência.
  const prints = sync(BASE, [movement(print('a')), movement(print('b'))]);
  assert.deepEqual(stored(sync(prints, [movement({ sequenceNumber: 9, ...print('b') })])), ['|9|b|', '||a|']);
  const numbered = sync(BASE, [movement({ sequenceNumber: 1, ...print('a') }), movement({ sequenceNumber: 2, ...print('b') })]);
  assert.deepEqual(stored(sync(numbered, [movement({ sequenceNumber: 2 })])), ['|1|a|', '|2||']);
  // Um para um: de dois andamentos que chegam sem número, só um pode ser o que já estava gravado com ele.
  for (const more of [[documents('d1'), documents('d2')], [{ sequenceNumber: 1 }, { sequenceNumber: 2 }]]) {
    assert.equal(sync(sync(BASE, [movement({ eventNumber: 5 })]), more.map(item => movement(item))).movements.length, 2, JSON.stringify(more));
  }
  // Um documento novo não toma o lugar de quem está na mesma consulta.
  const added = sync(sync(BASE, [movement({ sequenceNumber: 1 }), movement(documents('d2'))]), [movement(documents('d9')), movement({ sequenceNumber: 5 })]);
  assert.deepEqual(stored(added), ['|5||', '|||d2', '|||d9'].sort());
});

test('REV42C-OBS-04: em sequências sorteadas, repetir a consulta não muda o que está gravado', () => {
  let seed = 42;
  const pick = limit => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 256) % limit; };
  const draw = () => movement({ ...(pick(2) && { sequenceNumber: 1 + pick(3) }), ...(!pick(4) && { fingerprint: 'ab'[pick(2)].repeat(64) }), ...(pick(2) && documents(...new Set(Array.from({ length: 1 + pick(2) }, () => `d${pick(4)}`)))) }, 1 + pick(2));
  const list = () => Array.from({ length: 1 + pick(4) }, draw);
  for (let round = 0; round < 1500; round += 1) {
    const [full, other] = [list(), list()];
    const first = sync(BASE, full);
    const label = JSON.stringify([full, other]);
    assert.deepEqual(stored(sync(first, full.toReversed())), stored(first), `consulta inteira: ${label}`);
    // Só parte do que está gravado, igual ao que está gravado: nada sai, nada entra.
    const part = full.filter(() => pick(2));
    if (part.length) assert.deepEqual(stored(sync(sync(first, part), part)), stored(first), `consulta parcial: ${label}`);
    const second = sync(first, other);
    assert.ok(second.movements.length >= first.movements.length, `nenhum andamento some: ${label}`);
    assert.deepEqual(stored(sync(second, other)), stored(second), `outra consulta, repetida: ${label}`);
  }
});
