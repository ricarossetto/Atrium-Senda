/**
 * Rodada 42I — observações da revisão da 42H (REV42H-OBS-01 a OBS-06).
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { launch } from './r42e-fees.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };

const NOT_APPLIED = 'Não se aplica a este tipo de lançamento.';
const FROM_PROCESS = 'Valem os honorários já informados no processo. Para mudar, abra o processo.';
const ONLY = { fixo: 'O processo guarda um valor fixo só: para manter o atual, não salve este lançamento.', mensal: 'O processo guarda uma mensalidade só: para manter a atual, não salve este lançamento.', rpv: 'O processo guarda uma requisição só: para manter a atual, não salve este lançamento.' };
/** O aviso em destaque e o texto de apoio do percentual, cada um no seu lugar. */
const shown = ({ fields }) => [fields.finEntryNotice.hidden ? '' : fields.finEntryNotice.textContent, fields.finFeePctHint.textContent];

test('REV42H-OBS-03: a troca aparece em aviso próprio, e o campo do percentual mantém o texto dele', () => {
  const success = { ...REQUEST, feeType: 'exito', feePercentage: 30 };
  for (const [process, type, typed, notice, support] of [
    [{ ...BASE, feeType: 'fixo', feeAmount: 1200 }, 'fixo', '500', `Este lançamento substitui o valor fixo de 1200.00 por 500.00. ${ONLY.fixo}`, NOT_APPLIED],
    [{ ...BASE, feeType: 'mensal', feeMonthly: 800 }, 'mensal', '500', `Este lançamento substitui a mensalidade de 800.00 por 500.00. ${ONLY.mensal}`, NOT_APPLIED],
    [success, 'rpv', '500', `Este lançamento substitui o valor da requisição de 10000.00 por 500.00. ${ONLY.rpv}`, FROM_PROCESS],
    // Sem troca, o aviso não ocupa lugar na tela.
    [{ ...BASE, feeType: 'fixo', feeAmount: 1200 }, 'fixo', '1200', '', NOT_APPLIED],
    [BASE, 'rpv', '500', '', 'Deixe em branco se não houver percentual.'],
    [success, 'despesa', '500', '', NOT_APPLIED]
  ]) {
    const entry = launch(process, type, typed);
    assert.deepEqual(shown(entry), [notice, support], JSON.stringify([type, typed]));
    assert.equal(entry.fields.finEntryNotice.hidden, !notice);
  }
  // No êxito, a base que vale fica no campo do percentual, e a troca, no aviso.
  const exito = launch({ ...REQUEST, feeType: 'misto', feeAmount: 1200 }, 'exito', '1', '30');
  const [notice, support] = shown(exito);
  assert.match(notice, /^Este lançamento substitui o valor fixo de 1200\.00 e muda o tipo para Êxito\./);
  assert.equal(support, 'Vale o valor da requisição do processo (10000.00), e não a base digitada.');

  // O aviso some ao corrigir o valor, ao trocar de tipo e ao abrir outro lançamento.
  const entry = launch({ ...BASE, feeType: 'fixo', feeAmount: 1200 }, 'fixo', '500');
  entry.type({ finGrossInput: '1200' });
  assert.deepEqual(shown(entry), ['', NOT_APPLIED]);
  entry.type({ finGrossInput: '500' });
  assert.notEqual(shown(entry)[0], '');
  entry.type({ finTypeSelect: 'recebimento' });
  assert.equal(shown(entry)[0], '');
  entry.type({ finTypeSelect: 'fixo' });
  assert.notEqual(shown(entry)[0], '');
  entry.fields.finProcessSelect.value = '';
  entry.feature.openEntryModal();
  assert.equal(shown(entry)[0], '');
});

test('REV42H-OBS-03: o leitor de tela é avisado uma vez por texto, pelo mesmo componente do gerador de documentos', () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const [entry, generator] = ['finEntryNotice', 'docGenNotice'].map(id => new RegExp(`<p class="([^"]*)" id="${id}"([^>]*)></p>`).exec(page));
  assert.deepEqual([entry[1].split(' ').slice(0, 2), entry[2]], [generator[1].split(' ').slice(0, 2), generator[2]]);
  assert.match(entry[2], /role="status" hidden/);
  // Logo antes da prévia, e fora dela: no celular, a prévia fica presa ao pé do formulário.
  assert.match(page.slice(entry.index + entry[0].length), /^\s*<div class="financial-entry-section is-preview"/);

  const lancamento = launch({ ...BASE, feeType: 'fixo', feeAmount: 1200 }, 'fixo', '500');
  let written = 0;
  let text = lancamento.fields.finEntryNotice.textContent;
  Object.defineProperty(lancamento.fields.finEntryNotice, 'textContent', { get: () => text, set: value => { written += 1; text = value; } });
  lancamento.type({ finGrossInput: '500.0' });
  lancamento.type({ finGrossInput: '500.00' });
  assert.equal(written, 0, 'texto igual não é escrito de novo');
  lancamento.type({ finGrossInput: '600' });
  assert.deepEqual([written, /por 600\.00\./.test(text)], [1, true]);
});
