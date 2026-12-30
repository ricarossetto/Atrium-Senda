/**
 * Rodada 42A — observações da revisão da 41O (REV41O-OBS-01 a OBS-04): requisição sem valor não usa o valor da causa, uma
 * regra só para retirar a quitação antiga, nenhum percentual que ninguém informou e as duas entradas de dados antigas.
 *
 * Servidor, Store, formulário, Financeiro, área de trabalho, painel do processo e ficha do contato reais, com dados
 * sintéticos e sem rede externa. O que depende da tela está em `hardening_r41n_telas.test.mjs`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildClientContext } from '../js/core/client-context.js';
import { hasRequisition, requisitionGross, requisitionToSave } from '../js/core/plan-access.js';
import { renderInspector } from '../js/views/ui-v2/processes-presenter.js';
import { reconcileTjrsSnapshot } from '../lib/judicial/tjrs-sidecar-client.mjs';
import { CURRENT_SCHEMA_VERSION, migrate3To4, runStateMigrations } from '../lib/state-migrations.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';
import { dashboardFees, financialView, processForm } from './r41o-form.mjs';
import { editEntry, launch } from './r42a-financial.mjs';

const CASE = '5001111-04.2099.8.21.0001';
const BASE = { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento' };
/** Valor da causa vindo do TJRS, com a marca, e o mesmo dado gravado antes de a marca existir. */
const CASE_VALUE = { ...BASE, economicValue: 45000, economicValueIsCaseValue: true, feeType: 'exito', feePercentage: 30, feeStatus: 'pendente' };
const { economicValueIsCaseValue, ...UNMARKED } = CASE_VALUE;
const REQUESTED = { requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
const PRO = { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } };

const inspector = item => renderInspector({ item, summary: { openTasks: 0, linkedIntimations: 0, timeMinutes: 0 }, escapeHtml: value => String(value ?? ''), formatDate: value => String(value || '—'), formatMinutes: String });
const reais = text => Number(text.replace(/[^\d,]/g, '').replace(',', '.')).toFixed(2);
/** O total previsto em cada tela: Financeiro, área de trabalho, painel do processo e ficha do contato. */
const everyScreen = process => [
  financialView([process]).expected,
  dashboardFees([process]),
  reais(/<strong>([^<]*)<\/strong><span>Honorários contratados/.exec(inspector(process))[1]),
  buildClientContext({ processes: [{ ...process, contactId: 'c1' }] }, { id: 'c1', name: 'Ana Teste', contactRole: 'cliente' }).financialSummary.contracted.toFixed(2)
];
const all = value => Array(4).fill(value);

/** Repete o caso para o titular e o perfil Financeiro, com o acesso por processo desligado e ligado. */
const forEveryone = run => scenario(async ({ context, people, read, write, inBothModes }) => {
  await inBothModes(async mode => {
    for (const who of ['titular', 'financeiro']) {
      const start = async process => {
        await write({ audit: [], processes: [process] });
        return processForm(await openTab(people[who], context.url), read).open('p1');
      };
      await run({ start, label: `${who} ${mode}` });
    }
  });
}, ['financeiro'], PRO);

test('REV41O-OBS-01: requisição só com o tipo conta com valor zero, e não com o valor da causa', async () => {
  const onlyType = { ...CASE_VALUE, requisitionType: 'rpv_federal', requisitionAmount: null, requisitionStatus: 'requisitado' };
  assert.equal(requisitionGross(onlyType), 0);
  assert.deepEqual(financialView([onlyType]), { count: '1 requisição', expected: '0.00', rows: ['RPV / Alvará (30%) | 0.00 | Requisitado / Expedido'] });
  assert.deepEqual(everyScreen(onlyType), all('0.00'));
  // Gravado antes de a marca existir, sem ação de ninguém: não muda.
  const { economicValueIsCaseValue: mark, ...before } = onlyType;
  assert.deepEqual([mark, ...everyScreen(before)], [true, ...all('13500.00')]);
  // Só o valor `true` é a marca.
  assert.equal(requisitionGross({ ...onlyType, economicValueIsCaseValue: 'false' }), 45000);

  await forEveryone(async ({ start, label }) => {
    // Também no processo que recebeu o valor da causa antes da marca: sem requisição, ele só pode ser o da causa.
    for (const process of [CASE_VALUE, UNMARKED, { ...UNMARKED, requisitionStatus: 'requisitado' }]) {
      const created = await (await start(process)).set({ requisitionType: 'rpv_federal' }).save();
      assert.deepEqual([created.requisitionType, created.requisitionAmount, created.requisitionStatus, created.economicValue], ['rpv_federal', null, 'requisitado', 45000], label);
      assert.equal(financialView([created]).count, '1 requisição', `${label}: continua contada`);
      assert.deepEqual(everyScreen(created), all('0.00'), label);
    }
    const informed = await (await start({ ...CASE_VALUE, requisitionType: 'rpv_federal', requisitionStatus: 'requisitado' })).set({ requisitionAmount: '10000' }).save();
    assert.deepEqual(everyScreen(informed), all('3000.00'), `${label}: conta quando alguém informa o valor`);
  });
});

test('REV41O-OBS-01: apagar só o valor da requisição não o troca pelo valor da causa nem pela cópia antiga', async () => {
  await forEveryone(async ({ start, label }) => {
    for (const process of [CASE_VALUE, UNMARKED, { ...CASE_VALUE, rpvAmount: 10000 }, { ...UNMARKED, rpvAmount: 10000 }]) {
      const erased = await (await start({ ...process, ...REQUESTED })).set({ requisitionAmount: '' }).save();
      assert.deepEqual([erased.requisitionType, erased.requisitionAmount, erased.requisitionStatus, erased.economicValue], ['rpv_federal', null, 'aguardando_deposito', 45000], label);
      assert.deepEqual(financialView([erased]), { count: '1 requisição', expected: '0.00', rows: ['RPV / Alvará (30%) | 0.00 | Aguardando Depósito'] }, label);
      assert.deepEqual(everyScreen(erased), all('0.00'), label);
    }
  });
});

test('REV41O-OBS-01: a requisição antiga, só com o valor no campo antigo, continua valendo', async () => {
  const old = { ...BASE, economicValue: 2000, feeType: 'exito', feePercentage: 20, feeStatus: 'pendente', requisitionStatus: 'disponivel_saque' };
  assert.deepEqual(everyScreen(old), all('400.00'));
  await scenario(async ({ context, people, read, write }) => {
    const save = async (process, changes) => {
      await write({ processes: [process] });
      return processForm(await openTab(people.titular, context.url), read).open('p1').set(changes).save();
    };
    for (const changes of [{ judicialPhase: 'Recursal' }, { requisitionType: 'rpv_federal' }]) {
      const saved = await save(old, changes);
      assert.deepEqual([saved.economicValueIsCaseValue, ...everyScreen(saved)], [undefined, ...all('400.00')], JSON.stringify(changes));
    }
    // Requisição antiga já com o tipo, e outra com o valor só em `rpvAmount`: mudar a fase não mexe nelas.
    const typed = await save({ ...old, requisitionType: 'rpv_federal' }, { judicialPhase: 'Recursal' });
    assert.deepEqual(everyScreen(typed), all('400.00'));
    const copy = await save({ ...old, economicValue: 45000, requisitionType: 'rpv_federal', rpvAmount: 2000 }, { judicialPhase: 'Recursal' });
    assert.deepEqual([copy.rpvAmount, copy.economicValueIsCaseValue, ...everyScreen(copy)], [2000, undefined, ...all('400.00')]);
  }, ['gestor'], PRO);
  assert.deepEqual(requisitionToSave({ ...BASE, requisitionType: 'rpv_federal', requisitionStatus: 'requisitado' }, BASE), { requisitionStatus: 'requisitado' }, 'sem valor da causa não há o que marcar');
});

test('REV41O-OBS-02: mudar o valor com situação não quitada é cobrar de novo, no formulário e no Financeiro', async () => {
  const paid = { ...BASE, requisitionStatus: 'repassado' };
  const charged = { count: '0 requisições', expected: '1200.00', rows: ['fixo | 1200.00 | A Faturar'] };
  await scenario(async ({ context, people, read, write }) => {
    for (const feeStatus of ['em_dia', 'aguardando_exito', 'pendente']) {
      // O processo antigo da revisão, sem honorários, e o que já tinha um valor nessa mesma situação.
      for (const process of [{ ...paid, feeStatus }, { ...paid, feeType: 'fixo', feeAmount: 500, feeStatus }]) {
        await write({ processes: [process] });
        const form = processForm(await openTab(people.titular, context.url), read).open('p1').set({ feeType: 'fixo', feeAmount: '1200' });
        assert.equal(form.status()[1], '', `${feeStatus}: a mudança aparece antes de salvar`);
        const saved = await form.save();
        assert.deepEqual([saved.requisitionStatus, saved.feeStatus], ['', feeStatus]);
        assert.deepEqual([financialView([saved]), dashboardFees([saved])], [charged, charged.expected], `formulário, ${feeStatus}`);
        const launched = await launch(process, { entryType: 'fixo', status: feeStatus, grossAmount: '1200' });
        assert.deepEqual([financialView([launched]), dashboardFees([launched])], [charged, charged.expected], `lançamento, ${feeStatus}`);
        if (process.feeAmount) assert.deepEqual(financialView([await editEntry(process, 'honorarios', { grossAmount: '1200' })]), charged, `edição do lançamento, ${feeStatus}`);
      }
    }
  }, ['gestor'], PRO);
});

test('REV41O-OBS-02: a quitação antiga fica quando o valor não muda ou quando a situação é "Quitado"', async () => {
  const paid = { ...BASE, feeType: 'fixo', feeAmount: 500, feeStatus: 'em_dia', requisitionStatus: 'repassado' };
  const settled = { count: '0 requisições', expected: '0.00', rows: ['fixo | 500.00 | Quitado'] };
  await scenario(async ({ context, people, read, write }) => {
    const open = async process => {
      await write({ processes: [process] });
      return processForm(await openTab(people.titular, context.url), read).open('p1');
    };
    for (const feeStatus of ['em_dia', 'aguardando_exito', undefined]) {
      const process = { ...paid, feeStatus };
      assert.deepEqual(financialView([await (await open(process)).set({ judicialPhase: 'Recursal', feeNotes: 'Nota' }).save()]), settled, `fase e notas, ${feeStatus}`);
      assert.deepEqual(financialView([await editEntry(process, 'honorarios')]), settled, `abrir e salvar no Financeiro, ${feeStatus}`);
    }
    const form = (await open(paid)).set({ feeAmount: '1200' });
    assert.equal(form.status()[1], '');
    assert.equal(form.set({ feeAmount: '500.00' }).status()[1], 'repassado', 'voltar ao mesmo valor devolve a quitação');
    assert.equal(form.set({ feeAmount: '1200', feeStatus: 'quitado' }).status()[1], 'repassado');
    assert.equal(form.set({ feeStatus: 'em_dia' }).status()[1], '');
  }, ['gestor'], PRO);
  assert.equal((await editEntry(paid, 'honorarios', { grossAmount: '1200', status: 'quitado' })).requisitionStatus, 'repassado');
  assert.equal((await editEntry(paid, 'honorarios', { status: 'pendente' })).requisitionStatus, '', 'mudar só a situação também é cobrar');
  const real = { ...paid, requisitionType: 'rpv_federal', requisitionAmount: 1000 };
  assert.equal((await launch(real, { entryType: 'fixo', status: 'em_dia', grossAmount: '1200' })).requisitionStatus, 'repassado', 'a requisição de verdade não muda');
});

test('REV41O-OBS-03: sem percentual informado, nenhuma tela supõe um', async () => {
  const request = { ...BASE, ...REQUESTED };
  for (const feePercentage of [undefined, null, '']) {
    const process = { ...request, feePercentage };
    assert.deepEqual(financialView([process]), { count: '1 requisição', expected: '0.00', rows: ['RPV / Alvará | 10000.00 | Aguardando Depósito'] });
    assert.deepEqual(everyScreen(process), all('0.00'));
  }
  assert.deepEqual(financialView([{ ...request, feePercentage: 0 }]).rows, ['RPV / Alvará (0%) | 10000.00 | Aguardando Depósito'], 'zero informado é informado');
  assert.deepEqual(everyScreen({ ...request, feePercentage: 30 }), all('3000.00'));
  assert.deepEqual([financialView([{ ...request, feeAmount: 700 }]), ...everyScreen({ ...request, feeAmount: 700 })],
    [{ count: '1 requisição', expected: '700.00', rows: ['RPV / Alvará | 10000.00 | Aguardando Depósito'] }, ...all('700.00')], 'honorários informados em valor');
  const monthly = { ...request, feeType: 'mensal', feeMonthly: 800 };
  assert.deepEqual([financialView([monthly]).rows, ...everyScreen(monthly)], [['RPV / Alvará | 10000.00 | Aguardando Depósito'], ...all('800.00')], 'honorário mensal informado');
});

test('REV41O-OBS-03: o percentual confirmado ao lançar a requisição é gravado, e a lista repete a prévia', async () => {
  const values = { entryType: 'rpv', status: 'requisitado', grossAmount: '10000' };
  const launched = await launch(BASE, { ...values, feePercentage: '20' });
  assert.deepEqual([launched.feePercentage, launched.feeType, launched.feeAmount], [20, undefined, undefined]);
  assert.deepEqual(everyScreen(launched), all('2000.00'));
  const blank = await launch(BASE, values);
  assert.deepEqual([blank.feePercentage, ...everyScreen(blank)], [undefined, ...all('0.00')]);
  // Quem já tem honorários informados continua com eles.
  for (const fees of [{ feePercentage: 25 }, { feePercentage: 0 }, { feeType: 'fixo', feeAmount: 1200 }, { feeType: 'mensal', feeMonthly: 300 }]) {
    const { feePercentage, feeType, feeAmount, feeMonthly } = await launch({ ...BASE, ...fees }, { ...values, feePercentage: '30' });
    assert.deepEqual({ feePercentage, feeType, feeAmount, feeMonthly }, { feePercentage: undefined, feeType: undefined, feeAmount: undefined, feeMonthly: undefined, ...fees });
  }
});

test('REV41O-OBS-04: a migração de dados antigos não transforma o valor da causa em requisição', () => {
  const migrated = process => migrate3To4({ schemaVersion: 3, processes: [process] }).processes[0];
  const caseOnly = migrated({ ...UNMARKED, economicValue: 30000 });
  assert.deepEqual([caseOnly.requisitionAmount, caseOnly.economicValue, hasRequisition(caseOnly)], [null, 30000, false]);
  assert.deepEqual([financialView([caseOnly]).count, ...everyScreen(caseOnly)], ['0 requisições', ...all('0.00')]);
  // A requisição de verdade continua, com o valor no campo antigo ou no próprio.
  assert.deepEqual(everyScreen(migrated({ ...UNMARKED, rpvAmount: 5000, requisitionStatus: 'aguardando_deposito' })), all('1500.00'));
  const old = migrated({ ...UNMARKED, economicValue: 2000, requisitionStatus: 'disponivel_saque' });
  assert.deepEqual([financialView([old]).count, ...everyScreen(old)], ['1 requisição', ...all('600.00')]);

  const { state } = runStateMigrations({ schemaVersion: 1, processes: [{ ...UNMARKED, economicValue: 30000 }] }, 'teste');
  assert.equal(state.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.deepEqual([state.processes[0].economicValue, financialView(state.processes).count], [30000, '0 requisições'], 'do esquema 1 ao atual');
});

test('REV41O-OBS-04: o TJRS sem valor não grava zero, e o valor que chega depois é aceito', () => {
  const snapshot = (value, hash) => ({ metadata: { cnj: CASE.replace(/\D/g, ''), court: 'TJRS', value }, parties: [], movements: [], provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2099-06-01T10:00:00Z', sha256Payload: hash.repeat(64) } });
  const consult = (process, value, hash = 'a') => reconcileTjrsSnapshot(process, snapshot(value, hash)).process;
  for (const missing of [null, undefined, '', '  ', false, [], 'não informado']) {
    const empty = consult(BASE, missing);
    assert.deepEqual([Object.hasOwn(empty, 'economicValue'), empty.economicValueIsCaseValue], [false, undefined], JSON.stringify(missing));
    const filled = consult(empty, 45000, 'b');
    assert.deepEqual([filled.economicValue, filled.economicValueIsCaseValue], [45000, true], JSON.stringify(missing));
  }
  assert.deepEqual([consult(BASE, 0).economicValue, consult(BASE, '1500.5').economicValue], [0, 1500.5], 'zero declarado e número em texto continuam valendo');

  // O zero que a versão anterior gravou, com ou sem a marca, dá lugar ao valor do tribunal.
  for (const mark of [{}, { economicValueIsCaseValue: true }]) {
    const zeroed = { ...consult(BASE, null), economicValue: 0, ...mark };
    assert.equal(consult(zeroed, null, 'b').economicValue, 0);
    const corrected = consult(zeroed, 45000, 'b');
    assert.deepEqual([corrected.economicValue, corrected.economicValueIsCaseValue], [45000, true]);
  }
  assert.equal(consult({ ...BASE, economicValue: 0 }, 45000).economicValue, 0, 'zero que não veio do TJRS não é trocado');
  assert.equal(consult({ ...consult(BASE, null), economicValue: 2000 }, 45000, 'b').economicValue, 2000, 'nem um valor já informado');
});
