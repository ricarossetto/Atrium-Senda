/**
 * Rodada 42H — observações da revisão da 42G (REV42G-OBS-01 a OBS-03) e itens que ela deixou fora do escopo.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { expectedFees } from '../js/core/plan-access.js';
import { generate, withForm } from './r42e-fees.mjs';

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
  // O recibo só soma as partes quando há requisição: apagar o valor não perde nada.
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
