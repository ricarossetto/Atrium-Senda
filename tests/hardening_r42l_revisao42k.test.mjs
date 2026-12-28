/**
 * Rodada 42L — observações da revisão da 42K.
 *
 * REV42K-OBS-01: o cancelador dos avisos do formulário do processo continua rastreando os temporizadores
 * criados depois de um cancelamento com o formulário ainda aberto.
 * REV42K-OBS-02: regra documental registrada em `specs/financial-entries.md` (descarte no fechamento).
 *
 * Módulos reais, com dados sintéticos e sem rede externa.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { FEE_HINT_PAUSE } from '../js/features/processes.js';
import { processForm } from './r41o-form.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const SUCCESS = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
const PREVAILS = 'O previsto passa a ser 30% da requisição: R$ 150,00, e não o êxito gravado de R$ 3.000,00.';

/** O formulário do processo só com o que a tela mostra, sem gravar. */
const shownForm = (process, options) => processForm({ store: { state: { processes: [structuredClone(process)], contacts: [], settings: {} } } }, null, options).open('p1');

test('REV42K-OBS-01: cancelar com o formulário aberto não perde o rastreio dos avisos digitados depois', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [process, values, hint, expected] of [
    [SUCCESS, { requisitionAmount: '500' }, 'requisitionAmount', PREVAILS],
    [{ ...BASE, feeType: 'misto', feeAmount: 1200, feePercentage: 30, requisitionAmount: 10000 }, { feeMonthly: '400' }, 'feeAmount', 'O previsto é R$ 4.600,00: R$ 1.200,00 + R$ 400,00 de mensalidade + 30% de R$ 10.000,00.']
  ]) {
    const form = shownForm(process, { pause: true });
    const before = form.shown(hint)[1];
    // Cancelar sem temporizador e repetir o cancelamento não lança.
    form.cancelHints();
    form.cancelHints();
    // Digita, cancela com o formulário ainda aberto e continua digitando.
    form.set(values);
    form.cancelHints();
    form.set(values);
    // O novo temporizador precisa estar rastreado para o próximo cancelamento.
    form.cancelHints();
    t.mock.timers.tick(FEE_HINT_PAUSE);
    assert.equal(form.shown(hint)[1], before, `${hint}: o aviso digitado depois do cancelamento é descartado no próximo fechamento`);
    // Sem cancelar, o aviso volta depois da pausa.
    form.set(values);
    t.mock.timers.tick(FEE_HINT_PAUSE);
    assert.equal(form.shown(hint)[1], expected, `${hint}: o aviso volta depois da pausa`);
  }
});
