/**
 * Rodada 42G — observações da revisão da 42F (REV42F-OBS-01 e OBS-02) e pendências declaradas nela: o conselho do contrato
 * deixa a cláusula completa para quem o segue.
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { generate } from './r42e-fees.mjs';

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
