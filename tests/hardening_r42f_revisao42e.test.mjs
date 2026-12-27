/**
 * Rodada 42F — observações da revisão da 42E (REV42E-OBS-01 a OBS-06): aviso da soma dupla também no contrato, aviso da troca
 * para misto quando a requisição só tem o campo antigo, percentual com vírgula nos documentos, percentual e êxito gravado
 * que o lançamento substitui, e as regras da 42E que nenhum teste protegia.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { financialView } from './r41o-form.mjs';
import { documentGenerator, generate, hint, launch, receipt, withForm } from './r42e-fees.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
/** Requisição antiga, só com o tipo: o valor à vista pode ser o da causa. */
const OLD = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 45000 };
/** Requisição que só tem o valor no campo antigo. */
const LEGACY = { ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', rpvAmount: 12000 };
const SUCCESS = { feeType: 'exito', feePercentage: 30 };
const MIXED = { feeType: 'misto' };
const installment = amount => [{ id: 'i1', amount, status: 'pendente', dueDate: '2099-07-01' }];
const expected = process => financialView([process]).expected;

const contract = process => generate(process, 'contrato_honorarios');
const clause = process => /pagará ao CONTRATADO:\n(.*)/.exec(contract(process).text)[1];
const DOUBLED = value => `Se ${value} for o próprio êxito, ele está somado duas vezes: apague esse valor no processo.`;

test('REV42E-OBS-01: o contrato do misto também pede para conferir se a parte fixa não é o próprio êxito', () => {
  const mixed = { ...REQUEST, ...MIXED, feePercentage: 30, feeAmount: 3000, requisitionAmount: 10850 };
  assert.equal(clause(mixed), 'Honorários mistos no valor fixo de R$ 3.000,00, acrescidos de 30% sobre o êxito econômico auferido.');
  assert.equal(contract(mixed).notice, `Confira os honorários antes de emitir: o contrato soma R$ 3.000,00 + 30% sobre o êxito. ${DOUBLED('R$ 3.000,00').replace('apague esse valor no processo', 'mude o tipo do processo para Êxito')}`);
  assert.doesNotMatch(contract(mixed).text, /Confira os honorários/, 'o aviso fica fora do que o cliente assina');

  // A cláusula soma as partes mesmo sem requisição, com parcelas ou honorário quitado, em que o recibo não mostra a soma.
  for (const extra of [{ requisitionType: '', requisitionAmount: null, requisitionStatus: '' }, { feeInstallments: installment(500) }, { feeStatus: 'quitado' }]) {
    assert.match(contract({ ...mixed, ...extra }).notice, /o contrato soma R\$ 3\.000,00 \+ 30% sobre o êxito\./, JSON.stringify(extra));
  }
  assert.match(contract({ ...mixed, feeMonthly: 800, feePercentage: 12.5 }).notice, /o contrato soma R\$ 3\.000,00 \+ R\$ 800,00 de mensalidade \+ 12,5% sobre o êxito\. Se R\$ 3\.000,00 for/);
  // Processo sem tipo com os dois valores: a cláusula é a do misto.
  assert.match(clause({ ...mixed, feeType: '' }), /^Honorários mistos/);
  assert.match(contract({ ...mixed, feeType: '' }).notice, /o contrato soma R\$ 3\.000,00 \+ 30%/);

  // Só há o que conferir quando a cláusula soma um valor fixo com o êxito.
  for (const fees of [{ feeAmount: null }, { feeAmount: 0 }, { feeAmount: null, feeMonthly: 800 }, { feePercentage: null }, { feePercentage: 0 }, { feeType: 'exito' }, { feeType: 'fixo' }, { feeType: 'mensal', feeMonthly: 800 }, { feeType: 'horas' }]) {
    assert.equal(contract({ ...mixed, ...fees }).notice, '', JSON.stringify(fees));
  }
  assert.equal(generate(null, 'contrato_honorarios').notice, '');
  // O do recibo continua com a conta dele.
  assert.equal(generate(mixed).notice, `Confira os honorários antes de emitir: R$ 6.255,00 são R$ 3.000,00 + 30% de R$ 10.850,00. ${DOUBLED('R$ 3.000,00')}`);
});

test('REV42E-OBS-02: com a requisição só no campo antigo, o aviso segue o que será salvo e não se contradiz', async () => {
  await withForm(async ({ open }) => {
    const KEPT = 'Mantivemos R$ 3.000,00 como parte fixa, porque não é 30% da requisição. O previsto passa a R$ 6.600,00: R$ 3.000,00 + 30% de R$ 12.000,00. Se R$ 3.000,00 for o êxito, ele está somado duas vezes: apague o valor.';
    const REMOVED = 'Retiramos R$ 3.000,00 deste campo, porque pode ser o êxito calculado. Sem o valor da requisição, o percentual ainda não entra no previsto, que passa a R$ 0,00. Se for a parte fixa, digite o valor de novo.';
    for (const [withdraw, undo] of [[{ requisitionType: '' }, { requisitionType: 'rpv_federal' }], [{ requisitionAmount: '0' }, { requisitionAmount: '' }]]) {
      const label = JSON.stringify(withdraw);
      const form = (await open({ ...LEGACY, ...SUCCESS, feeAmount: 3000 })).set(MIXED);
      assert.deepEqual(form.shown('feeAmount'), ['3000', KEPT], label);
      assert.deepEqual(form.set(withdraw).shown('feeAmount'), ['', REMOVED], label);
      assert.deepEqual(form.set(undo).shown('feeAmount'), ['3000', KEPT], `${label}: desfazer devolve o valor`);
      const saved = await form.set(withdraw).save();
      assert.equal(expected(saved), '0.00', label);

      // Era mesmo a parte fixa: digitar de novo a mantém, sem falar em soma que não existe.
      const typed = (await open({ ...LEGACY, ...SUCCESS, feeAmount: 3000 })).set(MIXED).set(withdraw).set({ feeAmount: '3000' });
      assert.deepEqual(typed.shown('feeAmount'), ['3000', ''], label);
      assert.equal(expected(await typed.save()), '3000.00', label);
    }
    // O êxito calculado sobre o campo antigo continua sendo reconhecido.
    assert.deepEqual((await open({ ...LEGACY, ...SUCCESS, feeAmount: 3600 })).set(MIXED).shown('feeAmount'), ['', 'Retiramos R$ 3.600,00 deste campo: é o êxito calculado, que o percentual já soma.']);
    // Requisição antiga que volta a "Requisitado": o valor à vista muda de campo ao salvar, mas ninguém o informou.
    const moved = (await open({ ...OLD, requisitionType: '', ...SUCCESS, feeAmount: 3000 })).set(MIXED).set({ requisitionStatus: 'requisitado' });
    assert.match(moved.shown('feeAmount').join('|'), /^\|Retiramos R\$ 3\.000,00 deste campo, porque pode ser o êxito calculado\. O previsto passa a R\$ 13\.500,00/);
    assert.equal(expected(await moved.save()), '13500.00');
    // Percentual que não chega a um centavo: nada soma, e o aviso não manda apagar o único valor.
    const tiny = (await open({ ...REQUEST, ...SUCCESS, requisitionAmount: 1, feeAmount: 3000 })).set({ ...MIXED, feePercentage: '0.1' });
    assert.deepEqual(tiny.shown('feeAmount'), ['3000', '']);
    assert.equal(expected(await tiny.save()), '3000.00');
  });
});

test('REV42E-OBS-04: a conta do aviso é a do que será gravado quando a requisição muda', async () => {
  await withForm(async ({ open }) => {
    // Apagar o valor da requisição apaga também a cópia do campo antigo: o percentual não soma sobre ela.
    const copied = { ...REQUEST, ...SUCCESS, requisitionAmount: 13332, rpvAmount: 13332, feeAmount: 33.36 };
    const erased = (await open(copied)).set(MIXED);
    assert.match(erased.shown('feeAmount')[1], /O previsto passa a R\$ 4\.032,96: R\$ 33,36 \+ 30% de R\$ 13\.332,00\./);
    assert.match(erased.set({ requisitionAmount: '' }).shown('feeAmount').join('|'), /^\|Retiramos R\$ 33,36 .* que passa a R\$ 0,00\./);
    assert.deepEqual(erased.set({ feeAmount: '33.36' }).shown('feeAmount'), ['33.36', '']);
    const saved = await erased.save();
    assert.deepEqual([saved.rpvAmount ?? null, expected(saved)], [null, '33.36']);

    // Requisição antiga: a situação, sozinha, faz o percentual somar ou não; retirar o tipo também a retira.
    const old = { ...OLD, ...SUCCESS, feeAmount: 3000, economicValue: 7500 };
    for (const [process, change] of [[{ ...old, requisitionType: '' }, { requisitionStatus: '' }], [old, { requisitionType: '' }]]) {
      const form = (await open(process)).set(MIXED);
      assert.match(form.shown('feeAmount')[1], /O previsto passa a R\$ 2\.250,00: 30% de R\$ 7\.500,00, que pode ser o valor da causa\./, JSON.stringify(change));
      assert.match(form.set(change).shown('feeAmount')[1], /o percentual ainda não entra no previsto, que passa a R\$ 0,00\./, JSON.stringify(change));
      assert.equal(expected(await form.save()), '0.00', JSON.stringify(change));
    }
  });
});

test('REV42E-OBS-04: o lançamento não diz que um êxito que não contava deixa de contar', () => {
  const stored = { ...REQUEST, feeType: 'fixo', feeAmount: 1200, feePercentage: 30 };
  assert.equal(expected(stored), '1200.00', 'no fixo, vale o valor');
  assert.equal(hint(launch(stored, 'mensal', '500')), 'Não se aplica a este tipo de lançamento. Este lançamento muda o tipo para Mensal, e o valor fixo de 1200.00 deixa de contar. Para manter os dois, edite o processo.');
  // Fixo sem valor: aí é o percentual que conta.
  assert.match(hint(launch({ ...stored, feeAmount: null }, 'mensal', '500')), /muda o tipo para Mensal, e o êxito de 3000\.00 deixa de contar\./);
});

test('REV42E-OBS-04: o recibo não perde o honorário que existe nem o zero que alguém informou', () => {
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'fixo', feePercentage: 0, feeMonthly: 800 }), ['R$ 10.000,00', 'R$ 800,00', 'R$ 9.200,00']);
  assert.deepEqual(receipt({ ...REQUEST, feeType: 'mensal', feePercentage: 0, feeAmount: 1200 }), ['R$ 10.000,00', 'R$ 1.200,00', 'R$ 8.800,00']);
  for (const zero of [{ feeMonthly: 0 }, { feeAmount: 0 }]) {
    assert.deepEqual(receipt({ ...REQUEST, ...MIXED, feePercentage: 0, ...zero }), ['R$ 10.000,00', 'R$ 0,00 (0%)', 'R$ 10.000,00'], JSON.stringify(zero));
  }
});

test('REV42E-OBS-04: o aviso do gerador não sobrevive ao documento de que ele fala', () => {
  const mixed = { ...REQUEST, ...MIXED, feePercentage: 30, feeAmount: 3000 };
  for (const type of ['contrato_honorarios', 'prestacao_contas_rpv']) {
    for (const next of [['contrato_honorarios', 'p2'], ['modelo_inexistente', 'p1'], ['procuracao', 'p1']]) {
      const { choose, elements } = documentGenerator(mixed, { ...mixed, id: 'p2', feeType: 'tipo-desconhecido' });
      assert.match(choose(type).notice, /somado duas vezes/);
      const { generated, text, notice } = choose(...next);
      assert.equal(generated, next[0] === 'procuracao', next.join());
      assert.deepEqual([Boolean(text), notice, elements.docGenNotice.textContent, elements.docGenNotice.hidden], [generated, '', '', true], `${type} → ${next}`);
    }
  }
});

test('REV42E-OBS-04: em aviso na tela, o "R$" não se separa do número', async () => {
  const joined = (text, where) => {
    assert.match(text, /R\$\u00a0\d/, where);
    assert.doesNotMatch(text, /R\$ /, where);
  };
  const mixed = { ...REQUEST, ...MIXED, feePercentage: 30, feeAmount: 3000 };
  for (const type of ['contrato_honorarios', 'prestacao_contas_rpv']) joined(generate(mixed, type).elements.docGenNotice.textContent, type);
  await withForm(async ({ open }) => {
    joined((await open(mixed)).hintText('feeAmount'), 'conta do misto');
    joined((await open({ ...REQUEST, ...SUCCESS, feeAmount: 1200 })).set(MIXED).hintText('feeAmount'), 'aviso da troca');
  });
});

test('REV42E-OBS-05: percentual com vírgula no recibo, no contrato e nos avisos', () => {
  const mixed = { ...REQUEST, ...MIXED, feePercentage: 12.5, feeAmount: 1200 };
  assert.deepEqual(receipt(mixed), ['R$ 10.000,00', 'R$ 2.450,00 (R$ 1.200,00 + 12,5%)', 'R$ 7.550,00']);
  assert.match(clause(mixed), /acrescidos de 12,5% sobre/);
  const success = { ...REQUEST, ...SUCCESS, feePercentage: 12.5 };
  assert.equal(receipt(success)[1], 'R$ 1.250,00 (12,5%)');
  assert.match(generate(success).text, /CONTRATUAIS \(12,5%\):/, 'o título da linha também');
  assert.equal(receipt({ ...success, requisitionAmount: null })[1], '[12,5% de Honorários]');
  for (const process of [mixed, success]) for (const type of ['contrato_honorarios', 'prestacao_contas_rpv']) {
    const { text, notice } = generate(process, type);
    assert.doesNotMatch(`${text}${notice}`, /\d\.\d+%/, type);
  }
});

test('REV42E-OBS-06: o lançamento de êxito diz o percentual que troca', async () => {
  const KEEP = 'Para manter o que o processo já tem, edite-o.';
  const cases = [
    [{ ...MIXED, feeAmount: 1200, feePercentage: 20 }, '30', `Este lançamento substitui o valor fixo de 1200.00, troca o percentual de 20% por 30% e muda o tipo para Êxito. ${KEEP}`],
    [{ ...MIXED, feeAmount: 1200, feeMonthly: 800, feePercentage: 12.5 }, '7.5', `Este lançamento substitui o valor fixo de 1200.00, troca o percentual de 12,5% por 7,5% e muda o tipo para Êxito, e a mensalidade de 800.00 deixa de contar. ${KEEP}`],
    [{ ...MIXED, feePercentage: 20 }, '30', `Este lançamento troca o percentual de 20% por 30% e muda o tipo para Êxito. ${KEEP}`],
    [{ feeType: 'fixo', feeAmount: 1200, feePercentage: 20 }, '0', `Este lançamento substitui o valor fixo de 1200.00, troca o percentual de 20% por 0% e muda o tipo para Êxito. ${KEEP}`],
    // O mesmo percentual, nenhum ou zero antes: não há percentual perdido.
    [{ ...MIXED, feeAmount: 1200, feePercentage: 30 }, '30.0', 'Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito. Para manter os dois, edite o processo.'],
    [{ ...MIXED, feeAmount: 1200, feePercentage: 0 }, '30', 'Este lançamento substitui o valor fixo de 1200.00 e muda o tipo para Êxito. Para manter os dois, edite o processo.'],
    [{ ...MIXED, feePercentage: 30 }, '30', '']
  ];
  for (const [fees, percentage, text] of cases) {
    const process = { ...BASE, ...fees };
    const entry = launch(process, 'exito', '10000', percentage);
    assert.equal(hint(entry), text, JSON.stringify([fees, percentage]));
    const saved = await entry.send();
    assert.equal(/troca o percentual/.test(text), Number(process.feePercentage) > 0 && saved.feePercentage !== process.feePercentage, 'o que o aviso diz é o que acontece');
  }
  // Enquanto nada foi digitado, não há troca a anunciar. Fixo e mensal não mexem no percentual.
  assert.doesNotMatch(hint(launch({ ...BASE, ...MIXED, feeAmount: 1200, feePercentage: 20 }, 'exito', '10000')), /percentual/);
  for (const type of ['fixo', 'mensal']) assert.doesNotMatch(hint(launch({ ...BASE, ...MIXED, feeAmount: 1200, feeMonthly: 800, feePercentage: 20 }, type, '500')), /percentual/);
});

test('REV42E-OBS-06: o lançamento fixo diz que apaga o êxito gravado sobre outra base', async () => {
  const text = calculated => `Não se aplica a este tipo de lançamento. Este lançamento substitui o êxito gravado de 3000.00 e muda o tipo para Fixo, e o êxito calculado de ${calculated} deixa de contar. Para manter tudo, edite o processo.`;
  for (const [process, calculated] of [[{ ...OLD, ...SUCCESS, feeAmount: 3000 }, '13500.00'], [{ ...REQUEST, ...SUCCESS, requisitionAmount: 10850, feeAmount: 3000 }, '3255.00']]) {
    assert.equal(expected(process), calculated);
    const entry = launch(process, 'fixo', '500');
    assert.equal(hint(entry), text(calculated));
    const saved = await entry.send();
    assert.deepEqual([saved.feeType, saved.feeAmount, expected(saved)], ['fixo', 500, '500.00']);
    // A mensalidade não apaga o êxito gravado, e o aviso não diz que apaga.
    const monthly = launch(process, 'mensal', '500');
    assert.equal(hint(monthly), `Não se aplica a este tipo de lançamento. Este lançamento muda o tipo para Mensal, e o êxito de ${calculated} deixa de contar. Para manter os dois, edite o processo.`);
    assert.equal((await monthly.send()).feeAmount, 3000);
  }
  // Quando o gravado é a cópia do calculado, inclusive sem arredondar, um valor só basta.
  for (const [feeAmount, requisitionAmount, feePercentage, success] of [[3000, 10000, 30, '3000.00'], [33.36333, 100.1, 33.33, '33.36']]) {
    assert.equal(hint(launch({ ...REQUEST, ...SUCCESS, feeAmount, requisitionAmount, feePercentage }, 'fixo', '500')), `Não se aplica a este tipo de lançamento. Este lançamento muda o tipo para Fixo, e o êxito de ${success} deixa de contar. Para manter os dois, edite o processo.`);
  }
});
