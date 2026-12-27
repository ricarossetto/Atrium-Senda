/**
 * Rodada 42G — observações da revisão da 42F (REV42F-OBS-01 e OBS-02) e pendências declaradas nela: o conselho do contrato
 * deixa a cláusula completa para quem o segue, e o lançamento mensal cita a mensalidade que apaga.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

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
