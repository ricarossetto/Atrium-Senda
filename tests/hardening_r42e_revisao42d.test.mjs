/**
 * Rodada 42E — observações da revisão da 42D (REV42D-OBS-01 a OBS-05): êxito contado duas vezes na troca para misto,
 * aviso do lançamento que muda o tipo de honorários, aviso da troca sem requisição, recibo com 0% sem o valor do próprio
 * tipo e duas regras que nenhum teste protegia.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createDocumentsFeature } from '../js/features/documents.js';
import { reconcileTjrsSnapshot } from '../lib/judicial/tjrs-sidecar-client.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';
import { dashboardFees, financialView, processForm } from './r41o-form.mjs';
import { financialEntry } from './r42a-financial.mjs';

const CASE = '5001111-04.2099.8.21.0001';
const BASE = { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
/** Requisição antiga, só com o tipo: o valor à vista pode ser o da causa. */
const OLD = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 45000 };
const SUCCESS = { feeType: 'exito', feePercentage: 30 };
const MIXED = { feeType: 'misto' };
const PRO = { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } };
const installment = amount => [{ id: 'i1', amount, status: 'pendente', dueDate: '2099-07-01' }];

/** "Novo lançamento" com o que a pessoa digita. */
function launch(process, type, gross, percentage = '', store = null) {
  const entry = financialEntry(process, store);
  entry.fields.financialEntryBackdrop = { classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {} };
  entry.feature.openEntryModal();
  entry.type({ finTypeSelect: type, finProcessSelect: 'p1', finGrossInput: gross, ...(percentage === '' ? {} : { finFeePctInput: percentage }) });
  return entry;
}
const hint = entry => entry.fields.finFeePctHint.textContent;
const expected = process => financialView([process]).expected;

/** O gerador de documentos com este processo: o texto e o aviso ao lado dele. */
function generate(process, type = 'prestacao_contas_rpv') {
  const elements = Object.fromEntries(['docGenContactSelect', 'docGenProcessSelect', 'docGenPreviewText', 'docGenNotice'].map(id => [id, { value: '', textContent: '', hidden: true }]));
  Object.assign(elements, { docGenTypeSelect: { value: type } });
  elements.docGenProcessSelect.value = process?.id ?? '';
  const feature = createDocumentsFeature({ store: { state: { contacts: [], processes: process ? [process] : [], settings: {}, terms: [] } }, documentRef: { getElementById: id => elements[id] || null }, windowRef: {}, showToast() {} });
  assert.equal(feature.updatePreview(), true);
  return { feature, elements, text: elements.docGenPreviewText.value, notice: elements.docGenNotice.hidden ? '' : elements.docGenNotice.textContent.replaceAll('\u00a0', ' ') };
}
/** Linhas 1 a 3 da prestação de contas: bruto, honorários e líquido. */
const receipt = process => [...generate(process).text.matchAll(/^\d\. .*?\.{2,} (.*)$/gm)].map(([, value]) => value);
const GAP = ['R$ 10.000,00', 'R$ [VALOR DOS HONORÁRIOS]', 'R$ [VALOR LÍQUIDO]'];

/** Abre o formulário do processo no servidor de teste. `open` grava antes o processo pedido. */
const withForm = run => scenario(async ({ context, people, read, write }) => {
  const tab = () => openTab(people.titular, context.url);
  await run({
    read, write, tab,
    open: async process => {
      await write({ processes: [process] });
      return processForm(await tab(), read).open('p1');
    }
  });
}, ['gestor'], PRO);

test('REV42D-OBS-01: a troca para misto mostra quanto o previsto passa a ser, no caminho do Financeiro ao recibo', async () => {
  await withForm(async ({ read, write, tab }) => {
    const stages = [
      [BASE, '10850', 'R$ 10.850,00', '6255.00', 'R$ 6.255,00', 'R$ 4.595,00'],
      [OLD, '12000', 'R$ 12.000,00', '6600.00', 'R$ 6.600,00', 'R$ 5.400,00']
    ];
    for (const [process, gross, grossText, total, totalText, net] of stages) {
      await write({ processes: [process] });
      await launch(process, 'exito', '10000', '30', (await tab()).store).send();
      const [first] = (await read()).processes;
      assert.equal(first.feeAmount, 3000);
      await launch(first, 'rpv', gross, '', (await tab()).store).send();
      const form = processForm(await tab(), read).open('p1').set(MIXED);
      assert.deepEqual(form.shown('feeAmount'), ['3000', `Mantivemos R$ 3.000,00 como parte fixa, porque não é 30% da requisição. O previsto passa a ${totalText}: R$ 3.000,00 + 30% de ${grossText}. Se R$ 3.000,00 for o êxito, ele está somado duas vezes: apague o valor.`]);
      assert.equal(form.highlighted('feeAmount'), true, 'o aviso tem destaque');

      // Salvar sem corrigir: o que a tela disse é o que fica, e o formulário, o recibo e o aviso dele mostram a soma.
      const saved = await form.save();
      assert.equal(expected(saved), total);
      assert.equal(dashboardFees([saved]), total);
      const again = processForm(await tab(), read).open('p1');
      assert.deepEqual(again.shown('feeAmount'), ['3000', `O previsto é ${totalText}: R$ 3.000,00 + 30% de ${grossText}.`], 'o aviso não some depois de salvar');
      assert.deepEqual(receipt(saved), [grossText, `${totalText} (R$ 3.000,00 + 30%)`, net]);
      assert.equal(generate(saved).notice, `Confira os honorários antes de emitir: ${totalText} são R$ 3.000,00 + 30% de ${grossText}. Se R$ 3.000,00 for o próprio êxito, ele está somado duas vezes: apague esse valor no processo.`);

      // Seguir o aviso corrige tudo.
      const fixed = await again.set({ feeAmount: '' }).save();
      const share = (Number(gross) * 0.3).toFixed(2);
      assert.equal(expected(fixed), share);
      assert.match(receipt(fixed)[1], /^R\$ 3\.\d{3},00 \(30%\)$/);
      assert.equal(generate(fixed).notice, '');
    }
  });
});

test('REV42D-OBS-01: a conta do aviso é a do que será gravado, em qualquer ordem', async () => {
  await withForm(async ({ open }) => {
    // A mensalidade também entra, e o aviso acompanha o que a pessoa muda.
    const form = (await open({ ...REQUEST, ...SUCCESS, feeAmount: 1200, feeMonthly: 800 })).set(MIXED);
    assert.match(form.shown('feeAmount')[1], /O previsto passa a R\$ 5\.000,00: R\$ 1\.200,00 \+ R\$ 800,00 de mensalidade \+ 30% de R\$ 10\.000,00\./);
    assert.match(form.set({ feeMonthly: '' }).shown('feeAmount')[1], /O previsto passa a R\$ 4\.200,00: R\$ 1\.200,00 \+ 30% de R\$ 10\.000,00\./);
    assert.match(form.set({ feePercentage: '12.5' }).shown('feeAmount')[1], /não é 12,5% da requisição\. O previsto passa a R\$ 2\.450,00: R\$ 1\.200,00 \+ 12,5% de R\$ 10\.000,00\./);
    assert.match(form.set({ requisitionAmount: '20000' }).shown('feeAmount')[1], /O previsto passa a R\$ 3\.700,00: .* 12,5% de R\$ 20\.000,00\./);
    // Digitar não apaga a conta: só a dúvida sai.
    assert.deepEqual(form.set({ feeAmount: '1300' }).shown('feeAmount'), ['1300', 'O previsto passa a R$ 3.800,00: R$ 1.300,00 + 12,5% de R$ 20.000,00.']);
    assert.equal(form.highlighted('feeAmount'), false);
    const saved = await form.save();
    assert.equal(expected(saved), '3800.00');
    assert.deepEqual(form.set({ feeAmount: '' }).shown('feeAmount'), ['', ''], 'sem parte fixa, não há soma a mostrar');
    assert.deepEqual(form.set({ feeAmount: '1300' }).set({ feeType: 'fixo' }).shown('feeAmount'), ['1300', '']);

    // Com parcelas, todas as telas somam as parcelas, e o aviso não promete outra conta.
    const parcels = (await open({ ...REQUEST, ...SUCCESS, feeAmount: 1200, feeInstallments: installment(500) })).set(MIXED);
    assert.deepEqual(parcels.shown('feeAmount'), ['1200', 'Mantivemos R$ 1.200,00 como parte fixa, porque não é 30% da requisição. O previsto continua sendo a soma das parcelas. Se R$ 1.200,00 for o êxito, apague o valor.']);
    assert.equal(expected(await parcels.save()), '500.00');

    // Processo de outro tipo que vira misto, ou que já é: a conta aparece, sem destaque.
    const other = await open({ ...REQUEST, feeType: 'fixo', feePercentage: 30, feeAmount: 1200 });
    assert.deepEqual(other.shown('feeAmount'), ['1200', '']);
    assert.deepEqual(other.set(MIXED).shown('feeAmount'), ['1200', 'O previsto passa a R$ 4.200,00: R$ 1.200,00 + 30% de R$ 10.000,00.']);
    assert.equal(other.highlighted('feeAmount'), false);
  });
});

test('REV42D-OBS-01: o recibo do misto mostra as partes, e o aviso sai com o documento', () => {
  const mixed = { ...REQUEST, ...MIXED, feePercentage: 30 };
  assert.deepEqual(receipt({ ...mixed, feeAmount: 1200 }), ['R$ 10.000,00', 'R$ 4.200,00 (R$ 1.200,00 + 30%)', 'R$ 5.800,00']);
  assert.deepEqual(receipt({ ...mixed, feeAmount: 1200, feeMonthly: 800, feePercentage: 12.5 }), ['R$ 10.000,00', 'R$ 3.250,00 (R$ 1.200,00 + R$ 800,00 de mensalidade + 12.5%)', 'R$ 6.750,00']);
  assert.match(generate({ ...mixed, feeAmount: 1200, feeMonthly: 800, feePercentage: 12.5 }).notice, /são R\$ 1\.200,00 \+ R\$ 800,00 de mensalidade \+ 12,5% de R\$ 10\.000,00\./);
  // Só há o que conferir quando o texto traz a soma de uma parte fixa com o êxito.
  const silent = [{ ...mixed }, { ...mixed, feePercentage: null, feeAmount: 1200 }, { ...mixed, feePercentage: 0, feeAmount: 1200 }, { ...mixed, feeAmount: 1200, feeStatus: 'quitado' }, { ...mixed, feeAmount: 1200, requisitionAmount: null }, { ...mixed, feeAmount: 1200, feeInstallments: installment(500) }, { ...REQUEST, ...SUCCESS, feeAmount: 1200 }, { ...REQUEST, feeType: 'fixo', feePercentage: 30, feeAmount: 1200 }];
  for (const process of silent) {
    assert.equal(generate(process).notice, '', JSON.stringify(process));
    assert.doesNotMatch(receipt(process)[1], /\+/, JSON.stringify(process));
  }
  const { feature, elements } = generate({ ...mixed, feeAmount: 1200 });
  assert.equal(elements.docGenNotice.hidden, false);
  elements.docGenTypeSelect.value = 'procuracao';
  feature.updatePreview();
  assert.deepEqual([elements.docGenNotice.hidden, elements.docGenNotice.textContent], [true, ''], 'outro documento não leva o aviso');
  assert.equal(generate(null).notice, '');
});

test('REV42D-OBS-02: o lançamento que muda o tipo diz o que substitui e o que deixa de contar', () => {
  const KEEP = 'Para manter os dois, edite o processo.';
  const ALL = 'Para manter tudo, edite o processo.';
  const cases = [
    // O que a revisão testou.
    [{ feeType: 'mensal', feeMonthly: 800 }, 'exito', `Este lançamento muda o tipo para Êxito, e a mensalidade de 800.00 deixa de contar. ${KEEP}`],
    [{ feeType: 'misto', feeMonthly: 800 }, 'exito', `Este lançamento muda o tipo para Êxito, e a mensalidade de 800.00 deixa de contar. ${KEEP}`],
    [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, 'exito', `Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito, e a mensalidade de 800.00 deixa de contar. ${ALL}`],
    [{ feeAmount: 1200 }, 'exito', `Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito. ${KEEP}`],
    [{ feeType: 'horas', feeAmount: 1200 }, 'exito', `Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito. ${KEEP}`],
    // O que ficava gravado sem contar e o lançamento apaga também é substituído; o que não contava e fica não muda nada.
    [{ feeType: 'mensal', feeAmount: 1200, feeMonthly: 800 }, 'exito', `Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito, e a mensalidade de 800.00 deixa de contar. ${ALL}`],
    [{ feeType: 'fixo', feeAmount: 1200, feeMonthly: 800 }, 'exito', `Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito. ${KEEP}`],
    [{ feeMonthly: 800 }, 'exito', `Este lançamento muda o tipo para Êxito, e a mensalidade de 800.00 deixa de contar. ${KEEP}`],
    // Fixo e mensal também mudam o tipo.
    [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, 'fixo', `Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Fixo, e a mensalidade de 800.00 deixa de contar. ${ALL}`],
    [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, 'mensal', `Este lançamento substitui a mensalidade de 800.00 e muda o tipo para Mensal, e o valor fixo de 1200.00 deixa de contar. ${ALL}`],
    [{ ...REQUEST, feeType: 'misto', feeAmount: 1200, feeMonthly: 800, feePercentage: 30 }, 'fixo', `Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Fixo, e a mensalidade de 800.00 e o êxito de 3000.00 deixam de contar. ${ALL}`],
    [{ ...REQUEST, ...SUCCESS, feeAmount: 3000 }, 'fixo', `Este lançamento muda o tipo para Fixo, e o êxito de 3000.00 deixa de contar. ${KEEP}`],
    [{ ...SUCCESS, feeAmount: 3000 }, 'fixo', `Este lançamento substitui o êxito de 3000.00 e muda o tipo para Fixo. ${KEEP}`],
    [{ ...SUCCESS, feeAmount: 3000 }, 'mensal', `Este lançamento muda o tipo para Mensal, e o êxito de 3000.00 deixa de contar. ${KEEP}`]
  ];
  for (const [fees, type, text] of cases) {
    const entry = launch({ ...BASE, ...fees }, type, '10000', type === 'exito' ? '30' : '');
    assert.equal(hint(entry), `${type === 'exito' ? '' : 'Não se aplica a este tipo de lançamento. '}${text}`, JSON.stringify([fees, type]));
  }
  // Com requisição, o êxito continua sendo o do percentual: só a parte fixa sai.
  assert.equal(hint(launch({ ...REQUEST, feeType: 'misto', feeAmount: 1200, feePercentage: 20 }, 'exito', '1', '30')), `Vale o valor da requisição do processo (10000.00), e não a base digitada. Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito. ${KEEP}`);
  // Com parcelas, o previsto não muda, e o aviso não diz que muda.
  assert.equal(hint(launch({ ...BASE, feeType: 'mensal', feeMonthly: 800, feeInstallments: installment(500) }, 'exito', '10000', '30')), `Este lançamento muda o tipo para Êxito, e a mensalidade de 800.00 deixa de valer. O previsto continua sendo a soma das parcelas. ${KEEP}`);

  // Sem valor, ou sem mudar o tipo, não há o que avisar.
  for (const fees of [{}, { feeType: 'mensal' }, { feeType: 'mensal', feeMonthly: 0 }, { feeType: 'misto', feeAmount: 0, feeMonthly: 0 }, { ...SUCCESS, feeAmount: 3000 }, { feeType: 'exito', feeAmount: 1200 }]) assert.equal(hint(launch({ ...BASE, ...fees }, 'exito', '1', '30')), '', JSON.stringify(fees));
  for (const [fees, type] of [[{ feeType: 'fixo', feeAmount: 1200 }, 'fixo'], [{ feeType: 'mensal', feeMonthly: 800 }, 'mensal'], [{}, 'fixo'], [{ feeType: 'exito', feePercentage: 30 }, 'mensal'], [{ feeType: 'misto', feeAmount: 1200 }, 'parcela'], [{ feeType: 'misto', feeAmount: 1200 }, 'despesa']]) {
    assert.equal(hint(launch({ ...BASE, ...fees }, type, '500')), 'Não se aplica a este tipo de lançamento.', JSON.stringify([fees, type]));
  }
  assert.doesNotMatch(hint(launch({ ...REQUEST, feeType: 'misto', feeAmount: 1200, feePercentage: 30 }, 'rpv', '500')), /muda o tipo/, 'requisição não muda o tipo');
});

test('REV42D-OBS-02: o que o aviso diz é o que acontece ao salvar', async () => {
  for (const [fees, type, gross, percentage] of [[{ feeType: 'mensal', feeMonthly: 800 }, 'exito', '10000', '30'], [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, 'exito', '10000', '30'], [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, 'fixo', '500', ''], [{ feeType: 'misto', feeAmount: 1200, feeMonthly: 800 }, 'mensal', '500', ''], [{ feeAmount: 1200 }, 'exito', '10000', '30']]) {
    const before = { ...BASE, ...fees };
    const entry = launch(before, type, gross, percentage);
    const text = hint(entry);
    const saved = await entry.send();
    assert.equal(saved.feeType, type);
    for (const [field, name] of [['feeAmount', 'o valor fixo'], ['feeMonthly', 'a mensalidade']]) {
      if (!before[field]) continue;
      const value = `${name} de ${before[field].toFixed(2)}`;
      assert.equal(text.includes(`substitui ${value}`), saved[field] !== before[field], `${type}: ${value}`);
      assert.equal(new RegExp(`${value}.* deixam? de contar`).test(text.split('muda o tipo')[1]), saved[field] === before[field], `${type}: ${value}`);
    }
    assert.equal(expected(saved), (type === 'exito' ? 3000 : 500).toFixed(2), 'só o lançamento conta');
  }
});

test('REV42D-OBS-03: sem o valor da requisição, o aviso não diz que o percentual já soma', async () => {
  await withForm(async ({ open }) => {
    const removed = await open({ ...BASE, ...SUCCESS, feeAmount: 3000 });
    removed.set(MIXED);
    assert.deepEqual(removed.shown('feeAmount'), ['', 'Retiramos R$ 3.000,00 deste campo, porque pode ser o êxito calculado. Sem o valor da requisição, o percentual ainda não entra no previsto, que passa a R$ 0,00. Se for a parte fixa, digite o valor de novo.']);
    assert.equal(removed.highlighted('feeAmount'), true);
    assert.equal(expected(await removed.save()), '0.00');

    const monthly = (await open({ ...BASE, ...SUCCESS, feeAmount: 3000, feeMonthly: 800 })).set(MIXED);
    assert.match(monthly.shown('feeAmount')[1], /ainda não entra no previsto, que passa a R\$ 800,00\./);
    assert.equal(expected(await monthly.save()), '800.00');

    // O valor da requisição sai depois da troca: era o êxito calculado, mas nada mais o soma.
    const erased = (await open({ ...REQUEST, ...SUCCESS, feeAmount: 3000 })).set(MIXED);
    assert.deepEqual(erased.shown('feeAmount'), ['', 'Retiramos R$ 3.000,00 deste campo: é o êxito calculado, que o percentual já soma.']);
    assert.equal(erased.highlighted('feeAmount'), false);
    assert.deepEqual(erased.set({ requisitionAmount: '' }).shown('feeAmount'), ['', 'Retiramos R$ 3.000,00 deste campo: é o êxito calculado. Sem o valor da requisição, o percentual ainda não entra no previsto, que passa a R$ 0,00.']);
    assert.equal(expected(await erased.save()), '0.00');

    // Requisição antiga: o percentual soma, mas sobre um valor que pode ser o da causa.
    const old = (await open({ ...OLD, ...SUCCESS, feeAmount: 3000 })).set(MIXED);
    assert.deepEqual(old.shown('feeAmount'), ['', 'Retiramos R$ 3.000,00 deste campo, porque pode ser o êxito calculado. O previsto passa a R$ 13.500,00: 30% de R$ 45.000,00, que pode ser o valor da causa. Confirme o valor da requisição. Se for a parte fixa, digite o valor de novo.']);
    assert.equal(expected(await old.save()), '13500.00');

    const parcels = (await open({ ...BASE, ...SUCCESS, feeAmount: 3000, feeInstallments: installment(500) })).set(MIXED);
    assert.equal(parcels.shown('feeAmount')[1], 'Retiramos R$ 3.000,00 deste campo, porque pode ser o êxito calculado. O previsto continua sendo a soma das parcelas. Se for a parte fixa, digite o valor de novo.');
  });
});

test('REV42D-OBS-04: 0% não informa o valor em reais do próprio tipo, e o recibo deixa a lacuna', () => {
  const missing = [{ feeType: 'fixo' }, { feeType: 'mensal' }, { feeType: 'fixo', feeAmount: '' }, { feeType: 'mensal', feeMonthly: null }, { feeType: 'misto' }, { feeType: 'horas' }];
  for (const fees of missing) {
    for (const feeStatus of ['pendente', 'em_dia', 'quitado']) {
      const process = { ...REQUEST, ...fees, feePercentage: 0, feeStatus };
      assert.deepEqual(receipt(process), GAP, JSON.stringify([fees, feeStatus]));
      assert.doesNotMatch(generate(process).text, /0%/, 'o título da linha também não diz 0%');
    }
    assert.match(generate({ ...REQUEST, ...fees, feePercentage: 0 }, 'contrato_honorarios').text, /R\$ \[VALOR (?:DOS HONORÁRIOS|MENSAL|DA HORA)\]/, 'o contrato do mesmo processo também');
  }
  // Zero no campo de outro tipo também não informa o do próprio.
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'fixo', feeMonthly: 0 }), GAP);
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'mensal', feeAmount: 0 }), GAP);
  // O que foi informado continua valendo.
  const zero = ['R$ 10.000,00', 'R$ 0,00', 'R$ 10.000,00'];
  for (const fees of [{ feeType: 'fixo', feeAmount: 0 }, { feeType: 'mensal', feeMonthly: 0 }]) assert.deepEqual(receipt({ ...REQUEST, ...fees, feePercentage: 0 }), zero, JSON.stringify(fees));
  assert.match(receipt({ ...REQUEST, feeType: 'misto', feeAmount: 0, feePercentage: 0 })[1], /^R\$ 0,00/);
  for (const fees of [{}, { feeType: 'exito' }]) assert.deepEqual(receipt({ ...REQUEST, ...fees, feePercentage: 0 }), ['R$ 10.000,00', 'R$ 0,00 (0%)', 'R$ 10.000,00'], JSON.stringify(fees));
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'fixo', feePercentage: 30 }), ['R$ 10.000,00', 'R$ 3.000,00 (30%)', 'R$ 7.000,00'], 'percentual com valor segue a conta das telas');
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'fixo', feePercentage: 30, requisitionAmount: null }), ['R$ [VALOR BRUTO]', '[30% de Honorários]', 'R$ [VALOR LÍQUIDO]'], 'e a lacuna dele, sem a requisição');
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'fixo', feeAmount: 1200, feePercentage: 0 }), ['R$ 10.000,00', 'R$ 1.200,00', 'R$ 8.800,00']);
});

test('REV42D-OBS-05: só o êxito calculado, ao centavo, sai do campo na troca para misto', async () => {
  await withForm(async ({ open }) => {
    for (const [feeAmount, stays] of [[3000, false], [3000.5, true], [2999.5, true], [3000.01, true], [2999.99, true]]) {
      const form = (await open({ ...REQUEST, ...SUCCESS, feeAmount })).set(MIXED);
      assert.equal(form.shown('feeAmount')[0], stays ? String(feeAmount) : '', String(feeAmount));
    }
    // O arredondamento do próprio cálculo não impede o reconhecimento: 33,33% de R$ 100,10 são R$ 33,3633.
    const rounded = { ...REQUEST, ...SUCCESS, requisitionAmount: 100.1, feePercentage: 33.33 };
    assert.equal((await open({ ...rounded, feeAmount: 33.36 })).set(MIXED).shown('feeAmount')[0], '');
    assert.equal((await open({ ...rounded, feeAmount: 33.37 })).set(MIXED).shown('feeAmount')[0], '33.37');
  });
});

test('REV42D-OBS-05: no TJRS, o andamento com documento em comum é o par, e não o que está sem documento', () => {
  let consults = 0;
  const movement = (...ids) => ({ date: '2099-06-01T10:00:00Z', description: 'Juntada de petição', ...(ids.length && { documentReferences: ids.map(id => ({ id, name: 'PET1' })) }) });
  const sync = (process, movements) => reconcileTjrsSnapshot(process, { metadata: { cnj: CASE.replace(/\D/g, ''), court: 'TJRS' }, parties: [], movements, provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2099-06-01T10:00:00Z', sha256Payload: (++consults).toString(16).padStart(64, '0') } }).process;
  const stored = process => process.movements.map(item => item.documentReferences.map(doc => doc.id).join()).sort();
  for (const first of [[movement('d1'), movement()], [movement(), movement('d1')]]) {
    assert.deepEqual(stored(sync(sync(BASE, first), [movement('d1', 'd2')])), ['', 'd1,d2'], 'o que chegou é o d1, com mais um documento');
    assert.deepEqual(stored(sync(sync(BASE, first), [movement('d1', 'd2'), movement()])), ['', 'd1,d2']);
  }
});
