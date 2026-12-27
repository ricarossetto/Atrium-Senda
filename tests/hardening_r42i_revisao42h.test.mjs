/**
 * Rodada 42I — observações da revisão da 42H (REV42H-OBS-01 a OBS-06).
 *
 * Módulos reais, com dados sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { resetOfficeDirectoryCache } from '../js/core/office-directory.js?v=3.5.0';
import { expectedFees } from '../js/core/plan-access.js';
import { createConfigurationFeature } from '../js/features/configuration.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { createTasksFeature } from '../js/features/tasks.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';
import { financialView } from './r41o-form.mjs';
import { editEntry } from './r42a-financial.mjs';
import { documentGenerator, hint, launch } from './r42e-fees.mjs';

const BASE = { id: 'p1', number: '5001111-04.2099.8.21.0001', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeStatus: 'pendente' };
const REQUEST = { ...BASE, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };

const NOT_APPLIED = 'Não se aplica a este tipo de lançamento.';
const FROM_PROCESS = 'Valem os honorários já informados no processo. Para mudar, abra o processo.';
const ONLY = { exito: 'O processo guarda um êxito só: para manter o atual, não salve este lançamento.', fixo: 'O processo guarda um valor fixo só: para manter o atual, não salve este lançamento.', mensal: 'O processo guarda uma mensalidade só: para manter a atual, não salve este lançamento.', rpv: 'O processo guarda uma requisição só: para manter a atual, não salve este lançamento.' };
/** O aviso em destaque e o texto de apoio do percentual, cada um no seu lugar. */
const shown = ({ fields }) => [fields.finEntryNotice.textContent, fields.finFeePctHint.textContent];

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
  // Desde a 42J, a região fica sempre na página, vazia: oculta, há leitores de tela que não anunciam o texto que surge nela.
  assert.equal(entry[2], ' role="status"');
  // Dentro da prévia, antes dos números: no celular, ela fica presa ao pé do formulário, e o aviso vai junto.
  assert.match(page.slice(0, entry.index), /<div class="financial-entry-section is-preview"[^>]*>\s*<h4 id="finSectionPreview"[^\n]*<\/h4>\s*$/);
  assert.match(page.slice(entry.index + entry[0].length), /^\s*<div class="financial-entry-summary"/);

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

/** O lançamento como a pessoa o faz: tipo, processo, valor, percentual e, se ela mudar, a situação. */
const record = (process, type, gross, { percentage = '', status = '' } = {}) => {
  const entry = launch(process, type, gross, percentage);
  if (status) entry.type({ finStatusSelect: status });
  return entry;
};
/** "Honorários a faturar", no Financeiro. */
const due = process => financialView([process]).expected;
const EDIT = 'Para manter o que o processo já tem, edite-o.';
const PARCELS = 'O previsto continua sendo a soma das parcelas.';

test('REV42H-OBS-01: honorário quitado que volta a contar gera aviso, mesmo com o mesmo valor', async () => {
  const monthly = { ...BASE, feeType: 'mensal', feeMonthly: 800, feeStatus: 'quitado' };
  const fixed = { ...BASE, feeType: 'fixo', feeAmount: 1200, feeStatus: 'quitado' };
  const success = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000, feeStatus: 'quitado' };
  const back = (what, to = 'Pendente') => `Este lançamento volta ${what} de Quitado para ${to}.`;
  for (const [process, type, gross, options, notice, totals] of [
    // O caso da revisão: lançar a mensalidade do mês seguinte apagava a quitação em silêncio.
    [monthly, 'mensal', '800', {}, `${back('a mensalidade')} ${ONLY.mensal}`, ['0.00', '800.00']],
    [monthly, 'mensal', '800', { status: 'em_dia' }, `${back('a mensalidade', 'Em dia')} ${ONLY.mensal}`, ['0.00', '800.00']],
    [monthly, 'mensal', '800', { status: 'aguardando_exito' }, `${back('a mensalidade', 'Aguardando êxito')} ${ONLY.mensal}`, ['0.00', '800.00']],
    [fixed, 'fixo', '1200', {}, `${back('o valor fixo')} ${ONLY.fixo}`, ['0.00', '1200.00']],
    [success, 'exito', '10000', { percentage: '30' }, `${back('o êxito')} ${ONLY.exito}`, ['0.00', '3000.00']],
    // A quitação que a migração gravou, e a que só estava no "Pago e Repassado" antigo, sem requisição.
    [{ ...monthly, feeStatus: 'repassado' }, 'mensal', '800', {}, `${back('a mensalidade')} ${ONLY.mensal}`, ['0.00', '800.00']],
    [{ ...monthly, feeStatus: 'pago' }, 'mensal', '800', {}, `${back('a mensalidade')} ${ONLY.mensal}`, ['0.00', '800.00']],
    [{ ...monthly, feeStatus: 'em_dia', requisitionStatus: 'repassado' }, 'mensal', '800', {}, `${back('a mensalidade')} ${ONLY.mensal}`, ['0.00', '800.00']],
    // Outra mudança no mesmo lançamento: a quitação entra na mesma frase.
    [monthly, 'mensal', '900', {}, `Este lançamento substitui a mensalidade de 800.00 por 900.00 e volta a situação de Quitado para Pendente. ${ONLY.mensal}`, ['0.00', '900.00']],
    [success, 'exito', '10000', { percentage: '20' }, `Este lançamento substitui o êxito de 3000.00, troca o percentual de 30% por 20% e volta a situação de Quitado para Pendente. ${ONLY.exito}`, ['0.00', '2000.00']],
    [fixed, 'mensal', '800', {}, `Este lançamento muda o tipo para Mensal e volta a situação de Quitado para Pendente, e o valor fixo de 1200.00 deixa de contar. ${EDIT}`, ['0.00', '800.00']],
    [{ ...fixed, feeType: '' }, 'fixo', '1200', {}, `Este lançamento substitui o valor fixo de 1200.00, muda o tipo para Fixo e volta a situação de Quitado para Pendente. ${EDIT}`, ['0.00', '1200.00']],
    [{ ...monthly, feeMonthly: null, feeAmount: 1200 }, 'mensal', '800', {}, `Este lançamento volta os honorários de Quitado para Pendente, e o valor fixo de 1200.00 deixa de contar. ${EDIT}`, ['0.00', '800.00']],
    // Com parcelas, o total é a soma delas, mas a quitação gravada muda do mesmo jeito.
    [{ ...monthly, feeInstallments: [{ id: 'i1', amount: 500, status: 'pendente', dueDate: '2099-07-01' }] }, 'mensal', '800', {}, `${back('a mensalidade')} ${PARCELS} ${ONLY.mensal}`, ['500.00', '500.00']],
    // "Em dia" não é quitação, mas o recibo a trata como possível pagamento: desde a 42J, sair dela também avisa.
    [{ ...monthly, feeStatus: 'em_dia' }, 'mensal', '800', {}, `Este lançamento volta a mensalidade de Em dia para Pendente. Com "Pendente", a prestação de contas desconta 800.00 do cliente, mesmo que ele já tenha pago. Se a mensalidade está em dia, escolha "Em dia".`, ['800.00', '800.00']],
    // Nada se perde: a quitação ou o "Em dia" continua, não havia quitação, ou o quitado era R$ 0,00.
    [monthly, 'mensal', '800', { status: 'quitado' }, '', ['0.00', '0.00']],
    [{ ...monthly, feeStatus: 'em_dia' }, 'mensal', '800', { status: 'em_dia' }, '', ['800.00', '800.00']],
    [{ ...monthly, feeStatus: 'pendente' }, 'mensal', '800', {}, '', ['800.00', '800.00']],
    [{ ...monthly, feeMonthly: 0 }, 'mensal', '800', {}, '', ['0.00', '800.00']],
    [{ ...BASE, feeStatus: 'quitado' }, 'mensal', '800', {}, '', ['0.00', '800.00']],
    // A quitação da requisição de verdade não é dos honorários: ela não muda por aqui, e o total também não.
    [{ ...REQUEST, feeType: 'mensal', feeMonthly: 800, requisitionStatus: 'repassado' }, 'mensal', '800', {}, '', ['0.00', '0.00']]
  ]) {
    const label = JSON.stringify([process.feeType, process.feeStatus, process.requisitionStatus ?? null, type, gross, options]);
    const entry = record(process, type, gross, options);
    assert.equal(shown(entry)[0], notice, label);
    const saved = await entry.send();
    assert.deepEqual([due(process), due(saved)], totals, `${label}: honorários a faturar`);
    assert.deepEqual([saved.feeType, saved.feeStatus], [type, options.status || 'pendente'], `${label}: o que é gravado não muda`);
  }
  // Escolher "Quitado" retira o aviso; sem valor digitado, ainda não há o que dizer.
  const entry = record(monthly, 'mensal', '800');
  entry.type({ finStatusSelect: 'quitado' });
  assert.equal(shown(entry)[0], '');
  entry.type({ finStatusSelect: 'pendente' });
  assert.notEqual(shown(entry)[0], '');
  entry.type({ finGrossInput: '' });
  assert.equal(shown(entry)[0], '');
  // Editar a situação do próprio lançamento é mudar o que está à vista.
  const editing = launch(monthly, 'mensal', '');
  editing.feature.editRecord({ processId: 'p1', kind: 'honorarios' });
  editing.type({ finStatusSelect: 'pendente' });
  assert.equal(hint(editing), NOT_APPLIED);
});

test('REV42H-OBS-01: requisição repassada que volta a "Requisitado" gera aviso, mesmo com o mesmo valor', async () => {
  const paid = { ...REQUEST, feeType: 'exito', feePercentage: 30, requisitionStatus: 'repassado' };
  const back = to => `Este lançamento volta a requisição de Repassado para ${to}.`;
  const UNSETTLED = 'Com este lançamento, os honorários deixam de constar como quitados. Se já foram pagos, marque "Quitado" na situação deles, no processo.';
  for (const [process, gross, options, notice, totals] of [
    // O caso da revisão: o total ia de zero a 3.000 em silêncio.
    [paid, '10000', {}, `${back('Requisitado')} ${ONLY.rpv}`, ['0.00', '3000.00']],
    [paid, '10000', { status: 'aguardando_deposito' }, `${back('Aguardando Depósito')} ${ONLY.rpv}`, ['0.00', '3000.00']],
    [paid, '10000', { status: 'disponivel_saque' }, `${back('Disponível para Saque')} ${ONLY.rpv}`, ['0.00', '3000.00']],
    [{ ...paid, requisitionStatus: 'pago' }, '10000', {}, `${back('Requisitado')} ${ONLY.rpv}`, ['0.00', '3000.00']],
    [paid, '500', {}, `Este lançamento substitui o valor da requisição de 10000.00 por 500.00 e volta a situação de Repassado para Requisitado. ${ONLY.rpv}`, ['0.00', '150.00']],
    // Requisição que só tinha o tipo, e a antiga, com o valor que pode ser o da causa.
    [{ ...paid, requisitionAmount: null }, '10000', {}, `${back('Requisitado')} ${ONLY.rpv}`, ['0.00', '3000.00']],
    [{ ...paid, requisitionType: undefined, requisitionAmount: undefined, economicValue: 45000 }, '10000', {}, `Este lançamento substitui o valor da requisição de 45000.00, que pode ser o da causa, por 10000.00 e volta a situação de Repassado para Requisitado. ${ONLY.rpv}`, ['0.00', '3000.00']],
    // Os honorários têm quitação própria: o total não muda, mas a situação da requisição muda.
    [{ ...paid, feeStatus: 'quitado' }, '10000', {}, `${back('Requisitado')} ${ONLY.rpv}`, ['0.00', '0.00']],
    [{ ...paid, feeInstallments: [{ id: 'i1', amount: 500, status: 'pendente', dueDate: '2099-07-01' }] }, '10000', {}, `${back('Requisitado')} ${PARCELS} ${ONLY.rpv}`, ['500.00', '500.00']],
    // "Pago e Repassado" antigo, sem requisição: quem perde a quitação são os honorários.
    [{ ...BASE, feeType: 'fixo', feeAmount: 1200, requisitionStatus: 'repassado' }, '10000', {}, UNSETTLED, ['0.00', '1200.00']],
    [{ ...BASE, feeType: 'fixo', feeAmount: 1200, requisitionStatus: 'repassado', economicValue: 45000, economicValueIsCaseValue: true }, '10000', {}, UNSETTLED, ['0.00', '1200.00']],
    [{ ...BASE, feeType: 'fixo', feeAmount: 1200, feeStatus: 'quitado', requisitionStatus: 'repassado' }, '10000', {}, '', ['0.00', '0.00']],
    [{ ...BASE, requisitionStatus: 'repassado' }, '10000', {}, '', ['0.00', '0.00']],
    // Nada se perde: a requisição continua repassada, ou não estava.
    [paid, '10000', { status: 'repassado' }, '', ['0.00', '0.00']],
    [{ ...paid, requisitionStatus: 'disponivel_saque' }, '10000', {}, '', ['3000.00', '3000.00']],
    [{ ...REQUEST, feeType: 'fixo', feeAmount: 1200, feeStatus: 'quitado' }, '10000', {}, '', ['0.00', '0.00']]
  ]) {
    const label = JSON.stringify([process.requisitionAmount ?? null, process.economicValue ?? null, process.requisitionStatus, process.feeStatus, gross, options]);
    const entry = record(process, 'rpv', gross, options);
    assert.equal(shown(entry)[0], notice, label);
    const saved = await entry.send();
    assert.deepEqual([due(process), due(saved)], totals, `${label}: honorários a faturar`);
    assert.deepEqual([saved.requisitionAmount, saved.requisitionStatus, saved.feeStatus, saved.feeAmount], [Number(gross), options.status || 'requisitado', process.feeStatus, process.feeAmount], `${label}: o que é gravado não muda`);
  }
  assert.equal(shown(record(paid, 'rpv', ''))[0], '', 'sem valor digitado');
  const editing = launch(paid, 'rpv', '');
  editing.feature.editRecord({ processId: 'p1', kind: 'rpv' });
  editing.type({ finStatusSelect: 'requisitado' });
  assert.equal(shown(editing)[0], '', 'na edição, a situação está à vista');
});

/** O previsto deixa de ser o valor gravado e passa a ser o percentual sobre a requisição. */
const prevails = (rate, success, before, stored = 'o êxito gravado') => `O previsto passa a ser ${rate}% da requisição: ${success}, e não ${stored} de ${before}.`;

test('REV42H-OBS-02: a requisição que faz o êxito gravado deixar de contar avisa, para menos e para mais', async () => {
  const success = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
  const typed = { requisitionType: 'rpv_federal' };
  for (const [process, gross, notice, [before, after]] of [
    // O caso da revisão: o previsto caía de 3.000 para 150, e só a prévia mostrava.
    [success, '500', prevails(30, '150.00', '3000.00'), [3000, 150]],
    [success, '20000', prevails(30, '6000.00', '3000.00'), [3000, 6000]],
    [{ ...success, feePercentage: 12.5 }, '10850', prevails('12,5', '1356.25', '3000.00'), [3000, 1356.25]],
    // A requisição já existe, mas só com o tipo, com zero ou com o valor da causa, que não é dela.
    [{ ...success, ...typed }, '500', prevails(30, '150.00', '3000.00'), [3000, 150]],
    [{ ...success, ...typed, requisitionAmount: 0 }, '500', prevails(30, '150.00', '3000.00'), [3000, 150]],
    [{ ...success, economicValue: 45000 }, '500', prevails(30, '150.00', '3000.00'), [3000, 150]],
    [{ ...success, ...typed, economicValue: 45000, economicValueIsCaseValue: true }, '500', prevails(30, '150.00', '3000.00'), [3000, 150]],
    // Quando o que contava era a mensalidade, é ela que o aviso cita.
    [{ ...success, feeAmount: null, feeMonthly: 800 }, '10000', prevails(30, '3000.00', '800.00', 'a mensalidade'), [800, 3000]],
    [{ ...success, feeType: '', feeAmount: null, feeMonthly: 800 }, '500', prevails(30, '150.00', '800.00', 'a mensalidade'), [800, 150]],
    // Com a requisição repassada, os dois avisos.
    [{ ...success, ...typed, requisitionStatus: 'repassado' }, '500', `Este lançamento volta a requisição de Repassado para Requisitado. ${ONLY.rpv} ${prevails(30, '150.00', '3000.00')}`, [3000, 150]],
    // O previsto não muda, ou o gravado continua contando.
    [success, '10000', '', [3000, 3000]],
    [success, '0', '', [3000, 3000]],
    [{ ...success, feePercentage: null }, '500', '', [3000, 3000]],
    [{ ...success, feePercentage: 0 }, '500', '', [3000, 3000]],
    [{ ...success, feeAmount: null }, '500', '', [0, 150]],
    [{ ...success, feeType: 'fixo' }, '500', '', [3000, 3000]],
    [{ ...success, feeType: 'misto' }, '500', '', [3000, 3150]],
    [{ ...success, feeInstallments: [{ id: 'i1', amount: 500, status: 'pendente', dueDate: '2099-07-01' }] }, '500', '', [3000, 150]],
    // Com valor na requisição, o gravado já não contava: vale só o aviso da troca.
    [{ ...REQUEST, ...success, ...typed }, '500', `Este lançamento substitui o valor da requisição de 10000.00 por 500.00. ${ONLY.rpv}`, [3000, 150]],
    [{ ...success, ...typed, economicValue: 45000 }, '10000', `Este lançamento substitui o valor da requisição de 45000.00, que pode ser o da causa, por 10000.00. ${ONLY.rpv}`, [13500, 3000]]
  ]) {
    const label = JSON.stringify([process.feeType, process.feePercentage, process.requisitionType ?? null, process.requisitionAmount ?? null, process.economicValue ?? null, gross]);
    const entry = record(process, 'rpv', gross);
    assert.equal(shown(entry)[0], notice, label);
    const saved = await entry.send();
    assert.deepEqual([expectedFees(process), expectedFees(saved)], [before, after], `${label}: honorários previstos`);
    assert.deepEqual([saved.requisitionAmount, saved.feeAmount, saved.feePercentage, saved.feeMonthly], [Number(gross), process.feeAmount, process.feePercentage, process.feeMonthly], `${label}: só o valor da requisição é gravado`);
  }
  for (const gross of ['', '-5', 'x']) assert.equal(shown(record(success, 'rpv', gross))[0], '', JSON.stringify(gross));
  // No lançamento do próprio êxito, o percentual também passa a valer sobre a requisição: quem diz a troca é o aviso de sempre.
  const own = shown(record({ ...REQUEST, ...success, ...typed, feePercentage: null }, 'exito', '500', { percentage: '20' }))[0];
  assert.match(own, /^Este lançamento substitui o êxito/);
  assert.doesNotMatch(own, /O previsto passa a ser/);
});

test('REV42H-OBS-02: informar o valor ao editar a requisição que só tem o tipo dá o mesmo aviso', async () => {
  const process = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito' };
  const edit = item => {
    const entry = launch(item, 'rpv', '');
    entry.feature.editRecord({ processId: 'p1', kind: 'rpv' });
    return entry;
  };
  const entry = edit(process);
  assert.equal(shown(entry)[0], '');
  entry.type({ finGrossInput: '500' });
  assert.equal(shown(entry)[0], prevails(30, '150.00', '3000.00'));
  entry.type({ finFeePctInput: '20' });
  assert.equal(shown(entry)[0], prevails(20, '100.00', '3000.00'));
  assert.equal(expectedFees(await editEntry(process, 'rpv', { grossAmount: '500', feePercentage: '20' })), 100);
  // Trocar um valor pelo outro continua à vista na própria edição.
  const other = edit({ ...process, requisitionAmount: 10000 });
  other.type({ finGrossInput: '500' });
  assert.equal(shown(other)[0], '');
  // Confirmar o valor de um cadastro antigo não muda o previsto, que já saía dele.
  const old = { ...process, economicValue: 45000 };
  const confirming = edit(old);
  confirming.fields.finGrossConfirmInput.checked = true;
  confirming.feature.updateModalSummary();
  assert.equal(shown(confirming)[0], '');
  const confirmed = await editEntry(old, 'rpv', { grossConfirmed: 'true' });
  assert.deepEqual([confirmed.requisitionAmount, expectedFees(old), expectedFees(confirmed)], [45000, 13500, 13500]);
});

test('REV42H-OBS-01 e OBS-02: o aviso segue o que cada perfil vê, e o valor da causa não aparece para o Financeiro restrito', async () => {
  const old = { ...BASE, feeType: 'exito', feePercentage: 30, feeAmount: 3000, requisitionType: 'rpv_federal', requisitionStatus: 'repassado', economicValue: 45000 };
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    await inBothModes(async mode => {
      for (const who of ['titular', 'financeiro']) {
        await write({ processes: [old] });
        const { store } = await openTab(people[who], context.url);
        const restricted = mode === 'enforced' && who === 'financeiro';
        assert.equal(store.state.processes[0].economicValue ?? null, restricted ? null : 45000, `${mode}, ${who}`);
        const entry = launch(old, 'rpv', '500', '', store);
        const [notice, support] = shown(entry);
        assert.equal(notice, restricted
          ? `Este lançamento volta a requisição de Repassado para Requisitado. ${ONLY.rpv} ${prevails(30, '150.00', '3000.00')}`
          : `Este lançamento substitui o valor da requisição de 45000.00, que pode ser o da causa, por 500.00 e volta a situação de Repassado para Requisitado. ${ONLY.rpv}`, `${mode}, ${who}`);
        if (restricted) assert.doesNotMatch(`${notice} ${support}`, /45000|13500|causa/);
        await entry.send();
        const [saved] = (await read()).processes;
        assert.deepEqual([saved.requisitionAmount, saved.requisitionStatus, saved.feeAmount, saved.feePercentage, saved.economicValue, expectedFees(saved)], [500, 'requisitado', 3000, 30, 45000, 150], `${mode}, ${who}: o gravado é o mesmo`);
      }
    });
  }, ['financeiro'], { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
});

test('REV42H-OBS-04: o painel do processo e a meta em Configurações mostram os valores com os centavos', () => {
  const terms = item => {
    const html = renderInspector({ item, summary: { openTasks: 0, linkedIntimations: 0, timeMinutes: 0 }, escapeHtml: String, formatDate: value => String(value || '—'), formatMinutes: String });
    return html.replace(/<[^>]*>/g, '|').replace(/\|+/g, '|');
  };
  const mixed = { ...BASE, feeType: 'misto', feePercentage: 12.5, feeAmount: 1200.5, feeMonthly: 800.1 };
  const panel = terms(mixed);
  assert.ok(panel.includes('|misto · 12,5% · R$ 1.200,50 · Mensal R$ 800,10 · pendente|'), panel);
  assert.ok(panel.includes('|R$ 2.000,60|'), 'o mesmo formato do total');
  assert.ok(terms({ ...mixed, feeAmount: 1200, feeMonthly: 1234567.89 }).includes('R$ 1.200,00 · Mensal R$ 1.234.567,89'));
  assert.ok(terms({ ...mixed, feeAmount: '33.36333', feeMonthly: 0 }).includes('|misto · 12,5% · R$ 33,36 · pendente|'), 'zero continua fora da linha');

  const feature = createConfigurationFeature({ documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: {} } }, store: { state: { configuration: {}, settings: {}, processes: [] } } });
  feature.section = 'goals';
  const goal = financialGoal => />(\d+ fechamentos[^<]*)</.exec(feature.row({ group: 'Equipe Teste', monthlyClosings: 4, financialGoal }, 0))?.[1];
  assert.deepEqual([50000.5, 50000, '1200.1', 0, null].map(goal), ['4 fechamentos · R$ 50.000,50', '4 fechamentos · R$ 50.000,00', '4 fechamentos · R$ 1.200,10', '4 fechamentos', '4 fechamentos']);
});

test('REV42H-OBS-05: o recibo e o contrato dão o mesmo conselho, e seguir qualquer um deles completa os dois', () => {
  const [TYPE, AMOUNT] = ['mude o tipo do processo para Êxito.', 'apague esse valor no processo.'];
  const both = process => {
    const generator = documentGenerator(process);
    const [receipt, contract] = ['prestacao_contas_rpv', 'contrato_honorarios'].map(type => generator.choose(type));
    return { receipt, contract, fee: /^2\. .*?\.{2,} (.*)$/m.exec(receipt.text)[1], clause: /pagará ao CONTRATADO:\n(.*)/.exec(contract.text)[1] };
  };
  const mixed = { ...REQUEST, feeType: 'misto', feePercentage: 30, feeAmount: 3000, requisitionAmount: 10850 };
  for (const [process, advice, sum, fee, clause] of [
    // O caso da revisão: quem seguia só o recibo ficava com "R$ [VALOR DOS HONORÁRIOS]" no contrato, sem aviso.
    [mixed, TYPE, 'R$ 6.255,00 são R$ 3.000,00 + 30% de R$ 10.850,00', 'R$ 3.255,00 (30%)', /^Honorários contratuais de 30% \(quota litis\)/],
    [{ ...mixed, feeMonthly: 0 }, TYPE, 'R$ 6.255,00 são R$ 3.000,00 + 30% de R$ 10.850,00', 'R$ 3.255,00 (30%)', /^Honorários contratuais de 30% \(quota litis\)/],
    // Com mensalidade, o processo continua misto nos dois documentos.
    [{ ...mixed, feeMonthly: 800 }, AMOUNT, 'R$ 7.055,00 são R$ 3.000,00 + R$ 800,00 de mensalidade + 30% de R$ 10.850,00', 'R$ 4.055,00 (R$ 800,00 de mensalidade + 30%)', /^Honorários mistos no valor mensal de R\$ 800,00, acrescidos de 30%/]
  ]) {
    const label = JSON.stringify(process.feeMonthly ?? null);
    const before = both(process);
    assert.equal(before.receipt.notice, `Confira os honorários antes de emitir: ${sum}. Se R$ 3.000,00 for o próprio êxito, ele está somado duas vezes: ${advice}`, label);
    assert.ok(before.contract.notice.endsWith(`ele está somado duas vezes: ${advice}`), `${label}: ${before.contract.notice}`);
    const after = both({ ...process, ...(advice === TYPE ? { feeType: 'exito' } : { feeAmount: null }) });
    assert.equal(after.fee, fee, label);
    assert.match(after.clause, clause, label);
    assert.doesNotMatch(`${after.fee} ${after.clause}`, /\[/, `${label}: sem lacuna`);
    assert.deepEqual([after.receipt.notice, after.contract.notice], ['', ''], label);
  }
});

const portal = readFileSync(new URL('../js/portal.js', import.meta.url), 'utf8');

/** A lista de processos com o que a pessoa deixou nela: texto no campo de busca, ordem e página. */
function processList(t, secureFetch) {
  resetOfficeDirectoryCache();
  const { KellerAuth, CSS } = globalThis;
  t.after(() => { Object.assign(globalThis, { KellerAuth, CSS }); resetOfficeDirectoryCache(); });
  globalThis.KellerAuth = { currentUser: {}, secureFetch };
  globalThis.CSS = { escape: String };
  // 90 processos, 60 deles da mesma cliente: a busca deixa três páginas de 25.
  const processes = Array.from({ length: 90 }, (_, index) => ({ ...BASE, id: `p${String(index).padStart(2, '0')}`, number: `processo ${index}`, client: index % 3 ? 'Bia Teste' : 'Ana Teste' }));
  const search = { value: '', addEventListener() {} };
  const list = { drawn: 0, html: '', search, processes, get rows() { return [...list.html.matchAll(/data-process-id="([^"]*)" tabindex/g)].map(([, id]) => id); } };
  const elements = {
    processSearch: search,
    processTableBody: { set innerHTML(html) { list.drawn += 1; list.html = html; }, querySelectorAll: () => [], querySelector: () => null },
    processInspectorContent: { querySelector: () => null, querySelectorAll: selector => (selector.includes('team') ? [{ value: 't1' }] : []) }
  };
  list.feature = createProcessesFeature({
    store: { state: { processes, contacts: [] }, revision: 1, upsert: (name, item) => { processes[processes.findIndex(({ id }) => id === item.id)] = item; }, adoptServerRevision() {} }, windowRef: {},
    documentRef: { getElementById: id => elements[id] || null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0,
    sortRecords: (records, { field, direction }) => [...records].sort((a, b) => String(a[field] ?? '').localeCompare(String(b[field] ?? '')) * (direction === 'asc' ? 1 : -1)),
    secureFetch, updateTableSortHeaders() {}, showToast: (text, kind) => { list.toast = [kind, text]; }, getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false
  });
  return list;
}
const settled = () => new Promise(resolve => { setTimeout(resolve, 20); });
const directory = async url => ({ ok: true, status: 200, json: async () => (String(url).includes('/teams') ? { teams: [{ id: 't1', name: 'Equipe Teste' }] } : { users: [] }) });
/** Busca "bia", pelo identificador em ordem crescente, na segunda página. */
const leaveOnSecondPage = list => {
  list.search.value = 'bia';
  list.feature.handleSort('id');
  list.feature.setPage(2);
  const ids = list.processes.filter(({ client }) => client === 'Bia Teste').map(({ id }) => id);
  const expected = { page: 2, total: 60, rows: ids.slice(25, 50) };
  assert.deepEqual({ page: list.feature.page, total: list.feature.pagination.total, rows: list.rows }, expected);
  return () => assert.deepEqual({ page: list.feature.page, total: list.feature.pagination.total, rows: list.rows }, expected);
};

test('REV42H-OBS-06: a segunda passagem da lista mantém o texto da busca, a ordem e a página', async t => {
  const list = processList(t, directory);
  const same = leaveOnSecondPage(list);
  const { drawn } = list;
  await settled();
  assert.ok(list.drawn > drawn, 'o diretório chegou e a lista foi desenhada de novo');
  same();
});

test('REV42H-OBS-06: salvar a equipe do processo mantém a busca, a ordem e a página', async t => {
  const calls = [];
  const list = processList(t, async (url, options) => {
    if (!String(url).includes('/assignment')) return directory(url);
    calls.push([url, options.method, JSON.parse(options.body)]);
    return { ok: true, json: async () => ({ process: { ...list.processes[40], teamIds: ['t1'] }, revision: 2 }) };
  });
  const same = leaveOnSecondPage(list);
  await settled();
  const { drawn } = list;
  assert.equal(await list.feature.saveProcessAccess(list.processes[40]), true);
  assert.deepEqual([calls, list.toast[0], list.drawn], [[['/api/processes/p40/assignment', 'PATCH', { teamIds: ['t1'], responsibleUserIds: [], expectedRevision: 1 }]], 'success', drawn + 1]);
  assert.deepEqual(list.processes[40].teamIds, ['t1']);
  same();
});

test('REV42H-OBS-06: redesenhar a tela inteira mantém a busca da lista de processos', t => {
  const list = processList(t, directory);
  const same = leaveOnSecondPage(list);
  // O corpo de `renderAll`, como está em `js/portal.js`, com a lista de verdade.
  const source = /\n    (renderAll\(\) \{[\s\S]*?\n    \}),\n/.exec(portal)[1];
  const app = new Function('document', `return { ${source} };`)({ getElementById: id => (id === 'processSearch' ? list.search : null) });
  const drawn = [];
  Object.assign(app, {
    currentView: 'processes', isStateReadyForRender: () => true, syncViewLoadingState() {},
    renderOfficeIdentity: (...args) => drawn.push(['identidade', ...args]), renderDashboardMetrics: (...args) => drawn.push(['contadores', ...args]),
    renderProcesses: (query = '') => list.feature.render(query), renderContacts: (query = '') => drawn.push(['contatos', query])
  });
  app.renderAll();
  same();
  assert.deepEqual(drawn, [['identidade', undefined], ['contadores', undefined]], 'as outras partes da tela não recebem o texto');
  app.currentView = 'contacts';
  app.renderAll();
  assert.deepEqual(drawn.at(-1), ['contatos', '']);
  list.search.value = '';
  app.currentView = 'processes';
  app.renderAll();
  assert.equal(list.feature.pagination.total, 90, 'sem texto, a lista volta inteira');
});

test('REV42H, dívida do Kanban: o quadro só é redesenhado quando o diretório do escritório traz alguém', async t => {
  const { KellerAuth } = globalThis;
  t.after(() => { globalThis.KellerAuth = KellerAuth; resetOfficeDirectoryCache(); });
  const answer = (users, teams, ok = true) => async url => ({ ok, status: ok ? 200 : 401, json: async () => (String(url).includes('/teams') ? { teams } : { users }) });
  const ana = [{ id: 'u1', username: 'ana', displayName: 'Ana Teste' }];
  for (const [label, secureFetch, expected] of [
    // Sem o módulo de sessão, o diretório nunca carrega: era aqui que o quadro se redesenhava sem parar.
    ['sem sessão', null, 1], ['recusado', answer([], [], false), 1], ['sem rede', async () => { throw new Error('rede fora'); }, 1], ['vazio', answer([], []), 1],
    ['integrante', answer(ana, []), 2], ['equipe', answer([], [{ id: 't1', name: 'Equipe Teste' }]), 2]
  ]) {
    resetOfficeDirectoryCache();
    globalThis.KellerAuth = secureFetch ? { currentUser: {}, secureFetch } : undefined;
    let [drawn, html] = [0, ''];
    const board = { classList: { add() {}, remove() {} }, addEventListener() {}, get innerHTML() { return html; }, set innerHTML(value) { drawn += 1; html = value; }, querySelectorAll: () => [], querySelector: () => null };
    const feature = createTasksFeature({
      store: { state: { tasks: [{ id: 't1', title: 'Tarefa Teste', status: 'triagem', responsible: 'Ana Teste' }], processes: [], intimations: [], contacts: [], terms: [], settings: {} } },
      documentRef: { getElementById: id => (id === 'kanbanBoard' ? board : null), querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } },
      windowRef: {}, navigatorRef: {}, escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, daysUntil: () => 0,
      decodeHtmlEntities: String, initials: String, isTerminalStatus: () => false, getCurrentUserName: () => 'Ana Teste', now: () => 0
    });
    // Com o laço, o quadro se redesenha sem parar e o teste não termina: a partir da quinta vez, ele acusa.
    const { renderKanban } = feature;
    feature.renderKanban = function (...args) { assert.ok(drawn < 5, `${label}: laço no Kanban`); return renderKanban.apply(this, args); };
    feature.renderKanban();
    await settled();
    assert.equal(drawn, expected, label);
    assert.match(html, /Tarefa Teste/, label);
  }
});
