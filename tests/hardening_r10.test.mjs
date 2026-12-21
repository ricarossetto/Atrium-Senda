import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import {
  buildAmortizacaoCalculation,
  buildSingleAmortization,
  AmortizacaoCivelError
} from '../lib/calc/civel-amortizacao.mjs';
import {
  buildJurosTvmCalculation,
  convertEquivalentRates,
  solveTvm,
  JurosTvmCivelError
} from '../lib/calc/civel-juros-tvm.mjs';
import { acumularPensoes, PensaoError } from '../lib/calc/pensao.mjs';
import { buildSingleSfh, SfhCivelError } from '../lib/calc/civel-sfh.mjs';
import { projetarAposentadoria, ProjecaoError } from '../lib/calc/projecao.mjs';
import {
  CURRENT_SCHEMA_VERSION,
  CorruptedStateError,
  applySafeDefaults,
  runStateMigrations,
  validateAppState
} from '../lib/state-migrations.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { filterPrivateScopeState } from '../lib/office/access-control.mjs';
import { buildSearchEntries } from '../lib/search-index.mjs';
import { createConfigurationFeature } from '../js/features/configuration.js';
import { createTasksFeature } from '../js/features/tasks.js';
import { createTasksV2Presenter, safeColumnColor } from '../js/views/ui-v2/tasks-presenter.js';
import { createInpiIntegrationFeature } from '../js/features/inpi-integration.js';
import { createAssistantFeature } from '../js/features/assistant.js';
import { createJudicialIntegrationsFeature } from '../js/features/judicial-integrations.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = 'Senha-Hardening-R10B-2026!';
const MARKER = 'Teste & <Tag>';
const ESCAPED_MARKER = 'Teste &amp; &lt;Tag&gt;';

function cookieHeader(response) {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  return cookies.map(entry => String(entry).split(';')[0]).filter(Boolean).join('; ');
}

async function setupMaster(baseUrl) {
  let response = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'titular.r10',
    displayName: 'Advogada Teste R10',
    password: PASSWORD
  });
  assert.equal(response.status, 200);
  const setup = await response.json();
  response = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret)
  });
  assert.equal(response.status, 200);
  const verified = await response.json();
  const cookie = cookieHeader(response);
  return {
    id: verified.user.id,
    cookie,
    csrfToken: verified.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }
  };
}

function createFakeElement(id = '') {
  const listeners = new Map();
  const children = [];
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    disabled: false,
    scrollTop: 0,
    scrollHeight: 0,
    className: '',
    dataset: {},
    children,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {},
    focus() {},
    contains() { return false; },
    appendChild(child) { children.push(child); return child; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) {
        await fn({ preventDefault() {}, currentTarget: this, target: this, ...event });
      }
    },
    querySelector(selector) {
      if (this._onQuerySelector) return this._onQuerySelector(selector);
      return null;
    },
    querySelectorAll() { return []; }
  };
}

function createFakeDocument(elementsById = {}) {
  const map = new Map(Object.entries(elementsById));
  const queries = [];
  return {
    queries,
    body: { classList: { add() {}, remove() {} } },
    activeElement: null,
    defaultView: { confirm: () => true },
    getElementById(id) { return map.get(id) || null; },
    createElement() { return createFakeElement(); },
    querySelector(selector) {
      queries.push(selector);
      return null;
    },
    querySelectorAll() { return []; }
  };
}

// =========================================================================
// BLOCO 1 — Motores de Cálculo (R10B-01, R10B-02, R10B-08, R10B-09, R10B-10, R10B-13)
// =========================================================================

test('R10B-01/02/08/09/10/13 — validações unitárias dos motores de cálculo', () => {
  // R10B-01 & REV-R10B-05: carenciaMeses fora de 0..120, booleanos e strings vazias
  const baseAmort = { sistema: 'PRICE', valorBem: '100000', prazoMeses: 24, taxaJuros: '1.00' };
  assert.throws(() => buildSingleAmortization({ ...baseAmort, carenciaMeses: 100000 }), AmortizacaoCivelError);
  assert.throws(() => buildSingleAmortization({ ...baseAmort, carenciaMeses: 121 }), AmortizacaoCivelError);
  assert.throws(() => buildSingleAmortization({ ...baseAmort, carenciaMeses: -5 }), AmortizacaoCivelError);
  assert.throws(() => buildSingleAmortization({ ...baseAmort, carenciaMeses: Number.NaN }), AmortizacaoCivelError);
  for (const invalidCarencia of [true, false, '', '   ']) {
    assert.throws(() => buildSingleAmortization({ ...baseAmort, carenciaMeses: invalidCarencia }), AmortizacaoCivelError);
  }
  assert.equal(buildSingleAmortization({ ...baseAmort, carenciaMeses: undefined }).cronograma.length, 24);
  assert.equal(buildSingleAmortization({ ...baseAmort, carenciaMeses: null }).cronograma.length, 24);
  const validAmort = buildSingleAmortization({ ...baseAmort, carenciaMeses: 6 });
  assert.equal(validAmort.cronograma.length, 30);

  // REV-R10B-02: teto superior de taxaJuros em amortização e latência do pior caso permitido
  for (const badRate of ['100000000000000000000', '9'.repeat(40), '50.01']) {
    const tRej = performance.now();
    assert.throws(() => buildAmortizacaoCalculation({
      sistema: 'COMPARATIVO',
      valorBem: '100000',
      prazoMeses: 600,
      taxaJuros: badRate,
      carenciaMeses: 120,
      modoCarencia: 'juros_capitalizados'
    }), AmortizacaoCivelError);
    assert.ok(performance.now() - tRej < 50, `Rejeição de taxaJuros=${badRate.slice(0, 12)} excedeu 50ms`);
  }
  assert.throws(() => buildSingleAmortization({
    ...baseAmort,
    periodicidadeTaxa: 'anual',
    taxaJuros: '1001'
  }), AmortizacaoCivelError);
  const tAmortWorst = performance.now();
  const worstAmort = buildAmortizacaoCalculation({
    sistema: 'COMPARATIVO',
    valorBem: '100000',
    prazoMeses: 600,
    taxaJuros: '50',
    carenciaMeses: 120,
    modoCarencia: 'juros_capitalizados'
  });
  const elapsedAmortWorst = performance.now() - tAmortWorst;
  assert.ok(elapsedAmortWorst < 200, `Pior caso permitido de amortização excedeu 200ms (${elapsedAmortWorst.toFixed(1)}ms)`);
  for (const val of Object.values(worstAmort.resumo)) {
    assert.doesNotMatch(String(val), /NaN|Infinity/);
  }

  // R10B-02, R10B-10 & REV-R10B-01: teto seguro de ratePct, nper em solveTvm(rate) e corpo nulo
  assert.throws(() => buildJurosTvmCalculation(null), JurosTvmCivelError);
  assert.throws(() => buildJurosTvmCalculation([]), JurosTvmCivelError);
  assert.throws(() => convertEquivalentRates({ ratePct: '1000000', basis: 'dia_365' }), JurosTvmCivelError);
  assert.throws(() => convertEquivalentRates({ ratePct: '1500', basis: 'dia_360' }), JurosTvmCivelError);
  assert.throws(() => solveTvm({ solveFor: 'fv', pv: '1000', ratePct: '5000', nper: '12' }), JurosTvmCivelError);
  for (const badNper of ['100000', '1000000', '0', '-5', '0.5']) {
    const tRejTvm = performance.now();
    assert.throws(() => solveTvm({
      solveFor: 'rate',
      pv: '1',
      fv: '1000000000000',
      pmt: '0',
      nper: badNper
    }), JurosTvmCivelError);
    assert.ok(performance.now() - tRejTvm < 50, `Rejeição de solveTvm nper=${badNper} excedeu 50ms`);
  }
  const tTvmWorst = performance.now();
  const worstTvm = solveTvm({
    solveFor: 'rate',
    pv: '1',
    fv: '1000000000000',
    pmt: '0',
    nper: '1200'
  });
  const elapsedTvmWorst = performance.now() - tTvmWorst;
  assert.ok(elapsedTvmWorst < 200, `Pior caso permitido de TVM rate (nper=1200) excedeu 200ms (${elapsedTvmWorst.toFixed(1)}ms)`);
  assert.doesNotMatch(String(worstTvm.ratePct), /NaN|Infinity/);
  const t0 = performance.now();
  const maxDaily = convertEquivalentRates({ ratePct: '25', basis: 'dia_365', capitalizacao: 'composto' });
  const elapsedDaily = performance.now() - t0;
  assert.equal(maxDaily.inputBasis, 'dia_365');
  assert.ok(elapsedDaily < 200, `Taxa máxima diária excedeu 200ms (${elapsedDaily.toFixed(1)}ms)`);

  // R10B-08: validação de calendário real em referenceDate da pensão
  assert.throws(() => acumularPensoes({ referenceDate: '2025-02-29', incomes: ['3000', '2000'], referenceBase: '1518' }), PensaoError);
  assert.throws(() => acumularPensoes({ referenceDate: '2026-13-45', incomes: ['3000', '2000'], referenceBase: '1518' }), PensaoError);
  const leapPensao = acumularPensoes({ referenceDate: '2024-02-29', incomes: ['3000', '2000'], referenceBase: '1518' });
  assert.equal(leapPensao.referenceDate, '2024-02-29');

  // R10B-09 & REV-R10B-04: rejeição de taxas negativas/absurdas e cicloRecalculoMeses inválido em SFH
  const baseSfh = { valorImovel: '300000', valorFinanciado: '200000', taxaJurosAnualNominalPct: '9', prazoAnos: 10 };
  assert.throws(() => buildSingleSfh({ ...baseSfh, mipPctMensal: '-10' }), SfhCivelError);
  assert.throws(() => buildSingleSfh({ ...baseSfh, dfiPctMensal: '-10' }), SfhCivelError);
  assert.throws(() => buildSingleSfh({ ...baseSfh, taxaAdministracaoMensal: '-500' }), SfhCivelError);
  assert.throws(() => buildSingleSfh({ ...baseSfh, mipPctMensal: '150' }), SfhCivelError);
  for (const badCiclo of ['abc', Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, 601, true, false, '', '   ']) {
    assert.throws(() => buildSingleSfh({ ...baseSfh, cicloRecalculoMeses: badCiclo }), SfhCivelError);
  }
  assert.equal(buildSingleSfh({ ...baseSfh, cicloRecalculoMeses: undefined }).prazoMeses, 120);
  assert.equal(buildSingleSfh({ ...baseSfh, cicloRecalculoMeses: null }).prazoMeses, 120);

  // R10B-13: rejeição imediata quando dataReferencia < dataNascimento
  const tProj0 = performance.now();
  assert.throws(() => projetarAposentadoria({
    sexo: 'feminino',
    dataNascimento: '2099-12-31',
    dataReferencia: '2024-01-01',
    competencias: [{ competencia: '2023-01', salario: '3000' }]
  }), ProjecaoError);
  assert.ok(performance.now() - tProj0 < 50, 'Rejeição de dataReferencia < dataNascimento deve ser imediata');
});

test('R10B-01/02/08/09/10/13 — validação HTTP sem travamento de event loop', async t => {
  const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  t.after(async () => { await server.stop(); });
  const master = await setupMaster(server.baseUrl);

  const timedPost = async (endpoint, body) => {
    const start = performance.now();
    const res = await fetch(`${server.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...master.headers },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    });
    return { status: res.status, elapsedMs: performance.now() - start };
  };

  // R10B-01 HTTP
  const amortBig = await timedPost('/api/calc/civel/amortizacao', {
    sistema: 'PRICE', valorBem: '100000', prazoMeses: 24, taxaJuros: '1.00', carenciaMeses: 100000
  });
  assert.equal(amortBig.status, 400);
  assert.ok(amortBig.elapsedMs < 200, `amortizacao carencia 100000 demorou ${amortBig.elapsedMs.toFixed(1)}ms`);

  const amortNeg = await timedPost('/api/calc/civel/amortizacao', {
    sistema: 'PRICE', valorBem: '100000', prazoMeses: 24, taxaJuros: '1.00', carenciaMeses: -5
  });
  assert.equal(amortNeg.status, 400);

  // REV-R10B-05 HTTP: carenciaMeses booleano e string vazia
  for (const invalidCarencia of [true, false, '', '   ']) {
    const resCarencia = await timedPost('/api/calc/civel/amortizacao', {
      sistema: 'PRICE', valorBem: '100000', prazoMeses: 24, taxaJuros: '1.00', carenciaMeses: invalidCarencia
    });
    assert.equal(resCarencia.status, 400);
  }

  // REV-R10B-02 HTTP: teto superior de taxaJuros e pior caso permitido < 200ms
  for (const hugeRate of ['100000000000000000000', '9'.repeat(40)]) {
    const resHuge = await timedPost('/api/calc/civel/amortizacao', {
      sistema: 'COMPARATIVO',
      valorBem: '100000',
      prazoMeses: 600,
      taxaJuros: hugeRate,
      carenciaMeses: 120,
      modoCarencia: 'juros_capitalizados'
    });
    assert.equal(resHuge.status, 400);
    assert.ok(resHuge.elapsedMs < 50, `amortizacao taxa gigante demorou ${resHuge.elapsedMs.toFixed(1)}ms`);
  }
  const amortWorstHttp = await timedPost('/api/calc/civel/amortizacao', {
    sistema: 'COMPARATIVO',
    valorBem: '100000',
    prazoMeses: 600,
    taxaJuros: '50',
    carenciaMeses: 120,
    modoCarencia: 'juros_capitalizados'
  });
  assert.equal(amortWorstHttp.status, 200);
  assert.ok(amortWorstHttp.elapsedMs < 200, `amortizacao pior caso permitido demorou ${amortWorstHttp.elapsedMs.toFixed(1)}ms`);

  // R10B-02, R10B-10 & REV-R10B-01 HTTP
  const tvmBig = await timedPost('/api/calc/civel/tvm', { ratePct: '1000000', basis: 'dia_365' });
  assert.equal(tvmBig.status, 400);
  assert.ok(tvmBig.elapsedMs < 200, `tvm dia_365 1000000 demorou ${tvmBig.elapsedMs.toFixed(1)}ms`);

  const tvm1500 = await timedPost('/api/calc/civel/tvm', { ratePct: '1500', basis: 'dia_360' });
  assert.equal(tvm1500.status, 400);
  assert.ok(tvm1500.elapsedMs < 200, `tvm dia_360 1500 demorou ${tvm1500.elapsedMs.toFixed(1)}ms`);

  for (const hugeNper of ['100000', '1000000']) {
    const tvmHugeNper = await timedPost('/api/calc/civel/tvm', {
      solveFor: 'rate', pv: '1', fv: '1000000000000', pmt: '0', nper: hugeNper
    });
    assert.equal(tvmHugeNper.status, 400);
    assert.ok(tvmHugeNper.elapsedMs < 50, `tvm rate nper=${hugeNper} demorou ${tvmHugeNper.elapsedMs.toFixed(1)}ms`);
  }
  const tvmWorstHttp = await timedPost('/api/calc/civel/tvm', {
    solveFor: 'rate', pv: '1', fv: '1000000000000', pmt: '0', nper: '1200'
  });
  assert.equal(tvmWorstHttp.status, 200);
  assert.ok(tvmWorstHttp.elapsedMs < 200, `tvm rate nper=1200 demorou ${tvmWorstHttp.elapsedMs.toFixed(1)}ms`);

  const tvmNull = await timedPost('/api/calc/civel/tvm', 'null');
  assert.equal(tvmNull.status, 400);

  // R10B-08 HTTP
  assert.equal((await timedPost('/api/calc/previdenciario/pensao', {
    referenceDate: '2025-02-29', incomes: ['3000', '2000'], referenceBase: '1518'
  })).status, 400);
  assert.equal((await timedPost('/api/calc/previdenciario/pensao', {
    referenceDate: '2026-13-45', incomes: ['3000', '2000'], referenceBase: '1518'
  })).status, 400);
  assert.equal((await timedPost('/api/calc/previdenciario/pensao', {
    referenceDate: '2024-02-29', incomes: ['3000', '2000'], referenceBase: '1518'
  })).status, 200);

  // R10B-09 & REV-R10B-04 HTTP
  assert.equal((await timedPost('/api/calc/civel/sfh', {
    valorImovel: '300000', valorFinanciado: '200000', taxaJurosAnualNominalPct: '9',
    prazoAnos: 10, mipPctMensal: '-10', dfiPctMensal: '-10', taxaAdministracaoMensal: '-500'
  })).status, 400);
  for (const badCiclo of ['abc', 0, -2, 1.5, 601, true, '']) {
    assert.equal((await timedPost('/api/calc/civel/sfh', {
      valorImovel: '300000', valorFinanciado: '200000', taxaJurosAnualNominalPct: '9',
      prazoAnos: 10, cicloRecalculoMeses: badCiclo
    })).status, 400);
  }

  // R10B-13 HTTP
  const projInv = await timedPost('/api/calc/previdenciario/projecao', {
    sexo: 'feminino',
    dataNascimento: '2099-12-31',
    dataReferencia: '2024-01-01',
    competencias: [{ competencia: '2023-01', salario: '3000' }]
  });
  assert.equal(projInv.status, 400);
  assert.ok(projInv.elapsedMs < 200);

  // /api/health permanece responsivo
  const health = await fetch(`${server.baseUrl}/api/health`);
  assert.equal(health.status, 200);
});

// =========================================================================
// BLOCO 2 — Boot, Migrações, Escopos e Lazy Playwright (R10B-03, R10B-04, R10B-07)
// =========================================================================

test('R10B-04/07 — saneamento de coleções, escopos e normalização de settings/configuration', () => {
  // R10B-07: validateAppState rejeita settings: null e configuration: null
  assert.throws(() => validateAppState({ schemaVersion: CURRENT_SCHEMA_VERSION, settings: null }, CURRENT_SCHEMA_VERSION), CorruptedStateError);
  assert.throws(() => validateAppState({ schemaVersion: CURRENT_SCHEMA_VERSION, configuration: null }, CURRENT_SCHEMA_VERSION), CorruptedStateError);

  const defaulted = applySafeDefaults({ schemaVersion: CURRENT_SCHEMA_VERSION, settings: null, configuration: null });
  assert.equal(typeof defaulted.settings, 'object');
  assert.notEqual(defaulted.settings, null);
  assert.equal(typeof defaulted.configuration, 'object');
  assert.notEqual(defaulted.configuration, null);

  // R10B-04: migrações v1 e v11 com itens null/primitivos preservam registros válidos
  for (const fromVersion of [1, 11]) {
    const dirty = {
      schemaVersion: fromVersion,
      settings: null,
      configuration: null,
      processes: [null, 'invalido', { id: 'proc-1', number: '0000001-00.2026.8.21.0001', client: 'Cliente Teste' }],
      tasks: [null, 42, { id: 'task-1', title: 'Tarefa Teste', status: 'triagem' }],
      contacts: [null, { id: 'ct-1', name: 'Cliente Teste' }],
      intimations: [null, 'x', { id: 'int-1', text: 'Publicação Teste', process: '0000001-00.2026.8.21.0001' }],
      documents: [null, { id: 'doc-1', name: 'Petição Teste' }],
      agenda: [null, { id: 'ag-1', title: 'Audiência Teste' }],
      audit: [null, { id: 'aud-1', action: 'Teste' }]
    };
    const migrated = runStateMigrations(dirty, '3.5.1');
    assert.equal(migrated.toVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(migrated.state.processes.length, 1);
    assert.equal(migrated.state.tasks.length, 1);
    assert.equal(migrated.state.contacts.length, 1);
    assert.equal(migrated.state.intimations.length, 1);
    assert.equal(migrated.state.documents.length, 1);
    assert.equal(migrated.state.agenda.length, 1);
    assert.ok(migrated.state.audit.length >= 1);
    assert.ok(migrated.state.audit.every(item => item && typeof item === 'object'));
    assert.ok(migrated.state.audit.some(item => item.id === 'aud-1'));
  }

  // R10B-04: applyMonitoringScopes e filterPrivateScopeState toleram null em v12 direto
  const rawV12 = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    terms: [],
    intimations: [null, { id: 'int-v12', text: 'Teste', scope: 'office' }],
    processes: [null, { id: 'proc-v12', number: '0000002-00.2026.8.21.0001', scope: 'office' }],
    tasks: [null, { id: 'task-v12', title: 'Teste', intimationId: 'int-v12', scope: 'office' }],
    contacts: [null, { id: 'ct-v12', name: 'Cliente Teste', scope: 'office' }],
    documents: [null, { id: 'doc-v12', name: 'Doc Teste', scope: 'office' }],
    agenda: [null, { id: 'ag-v12', title: 'Evento Teste', scope: 'office' }]
  };
  const scoped = applyMonitoringScopes(rawV12);
  const filtered = filterPrivateScopeState(scoped, { id: 'u1', role: 'master_admin' });
  assert.equal(filtered.intimations.length, 1);
  assert.equal(filtered.processes.length, 1);
  assert.equal(filtered.tasks.length, 1);
  assert.equal(filtered.contacts.length, 1);
  assert.equal(filtered.documents.length, 1);
  assert.equal(filtered.agenda.length, 1);
});

test('REV-R10B-03 — buildSearchEntries tolera null e primitivos em subcoleções aninhadas', async () => {
  const entries = await buildSearchEntries({
    processes: [{
      id: 'proc-sub-1',
      number: '0000004-00.2026.8.21.0001',
      client: 'Cliente Teste',
      movements: [null, 'invalido', { id: 'mov-1', description: 'Despacho Teste' }],
      expenses: [null, 123, { id: 'exp-1', description: 'Custas Teste', amount: '100' }],
      feeInstallments: [null, { id: 'inst-1', description: 'Parcela 1', amount: '500' }],
      receipts: [null, { id: 'rec-1', description: 'Recibo 1', amount: '500' }]
    }],
    intimations: [{
      id: 'int-sub-1',
      title: 'Publicação Teste',
      process: '0000004-00.2026.8.21.0001',
      workNotes: [null, 'texto-solto', { id: 'note-1', text: 'Nota interna válida' }]
    }]
  });
  assert.ok(entries.some(e => e.entityType === 'movement' && e.key.includes('mov-1')));
  assert.ok(entries.some(e => e.entityType === 'financial' && e.key.includes('exp-1')));
  assert.ok(entries.some(e => e.entityType === 'financial' && e.key.includes('inst-1')));
  assert.ok(entries.some(e => e.entityType === 'financial' && e.key.includes('rec-1')));
  assert.ok(entries.some(e => e.entityType === 'note' && e.key.includes('note-1')));
});

test('R10B-03 — boot com app-state.json descriptografando para null entra em RECOVERY_REQUIRED sem crash', async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r10-null-'));
  t.after(async () => { await rm(dataDirectory, { recursive: true, force: true }); });

  const encryptionKey = randomBytes(32).toString('base64');
  const sessionSecret = randomBytes(48).toString('base64url');
  const sec = new SecurityManager({ dataDirectory, sessionSecret, encryptionKey });
  await sec.init();
  const envelope = {
    encrypted: sec.encrypt(JSON.stringify(null)),
    updatedAt: new Date().toISOString(),
    revision: 'rev-null-test'
  };
  await writeFile(path.join(dataDirectory, 'app-state.json'), JSON.stringify(envelope), 'utf8');

  const server = await startTestServer({ dataDirectory, env: { AUTH_ENCRYPTION_KEY: encryptionKey, AUTH_SESSION_SECRET: sessionSecret } });
  t.after(async () => { await server.stop(); });

  const healthRes = await fetch(`${server.baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.storeStatus, 'RECOVERY_REQUIRED');
});

test('R10B-04 — boot v12 com itens null nas coleções responde 200 sem HTTP 500', async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r10-v12null-'));
  t.after(async () => { await rm(dataDirectory, { recursive: true, force: true }); });

  const encryptionKey = randomBytes(32).toString('base64');
  const sessionSecret = randomBytes(48).toString('base64url');
  const sec = new SecurityManager({ dataDirectory, sessionSecret, encryptionKey });
  await sec.init();
  const v12State = applySafeDefaults({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    dataVersion: CURRENT_SCHEMA_VERSION,
    processes: [{ id: 'p-ok', number: '0000003-00.2026.8.21.0001', client: 'Cliente Teste' }],
    tasks: [{ id: 't-ok', title: 'Tarefa Teste', status: 'triagem' }],
    contacts: [{ id: 'c-ok', name: 'Cliente Teste' }],
    intimations: [{ id: 'i-ok', text: 'Publicação Teste', process: '0000003-00.2026.8.21.0001' }],
    documents: [{ id: 'd-ok', name: 'Documento Teste' }],
    agenda: [{ id: 'a-ok', title: 'Compromisso Teste' }],
    audit: [{ id: 'u-ok', action: 'Auditoria Teste' }]
  });
  // Injeta itens null diretamente no estado v12 persistido
  v12State.processes.unshift(null);
  v12State.tasks.unshift(null);
  v12State.contacts.unshift(null);
  v12State.intimations.unshift(null);
  v12State.documents.unshift(null);
  v12State.agenda.unshift(null);

  await writeFile(path.join(dataDirectory, 'app-state.json'), JSON.stringify({
    encrypted: sec.encrypt(JSON.stringify(v12State)),
    updatedAt: new Date().toISOString(),
    revision: 'rev-v12-null'
  }), 'utf8');

  const server = await startTestServer({ dataDirectory, env: { AUTH_ENCRYPTION_KEY: encryptionKey, AUTH_SESSION_SECRET: sessionSecret } });
  t.after(async () => { await server.stop(); });
  const master = await setupMaster(server.baseUrl);

  for (const endpoint of ['/api/state', '/api/search?q=Teste', '/api/documents', '/api/publications/funnel-weekly']) {
    const res = await fetch(`${server.baseUrl}${endpoint}`, { headers: { Cookie: master.cookie } });
    assert.equal(res.status, 200, `${endpoint} retornou ${res.status}`);
  }
});

test('Complemento R9A — collector/agent.mjs não possui import estático de playwright', async () => {
  const source = await readFile(path.join(ROOT, 'collector', 'agent.mjs'), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s+[^;]*['"]playwright['"]/m, 'collector/agent.mjs não deve importar playwright estaticamente');
  assert.match(source, /await\s+import\(\s*['"]playwright['"]\s*\)/, 'collector/agent.mjs deve carregar playwright sob demanda');
});

// =========================================================================
// BLOCO 3 — Hardening DOM/HTML/CSS em js/ (R10B-05, R10B-06, R10B-11, R10B-12)
// =========================================================================

test('R10B-05 — configuration.js escapa monthlyClosings, estimatedDuration e slaMaxDays', () => {
  const doc = createFakeDocument();
  const feature = createConfigurationFeature({
    documentRef: doc,
    store: { state: { configuration: {}, settings: {}, processes: [] } }
  });

  feature.section = 'goals';
  const goalHtml = feature.row({ name: 'Meta', monthlyClosings: MARKER }, 0);
  assert.ok(goalHtml.includes(ESCAPED_MARKER), 'monthlyClosings deve ser escapado');
  assert.ok(!goalHtml.includes('<Tag>'), 'monthlyClosings não pode conter tag crua');

  feature.section = 'actionTypes';
  const actionHtml = feature.row({ name: 'Ação', estimatedDuration: MARKER }, 0);
  assert.ok(actionHtml.includes(ESCAPED_MARKER), 'estimatedDuration deve ser escapado');
  assert.ok(!actionHtml.includes('<Tag>'), 'estimatedDuration não pode conter tag crua');

  feature.section = 'stages';
  const stageHtml = feature.row({ name: 'Etapa', slaMaxDays: MARKER }, 0);
  assert.ok(stageHtml.includes(ESCAPED_MARKER), 'slaMaxDays deve ser escapado');
  assert.ok(!stageHtml.includes('<Tag>'), 'slaMaxDays não pode conter tag crua');
});

test('R10B-06 — safeColumnColor bloqueia injeção CSS em tasks.js e tasks-presenter.js', () => {
  const maliciousColor = '#fff; background-image: url(x)';
  assert.equal(safeColumnColor(maliciousColor), '#c9a84c');
  assert.equal(safeColumnColor('#40b879'), '#40b879');

  const editorList = createFakeElement('kanbanColumnsList');
  const doc = createFakeDocument({ kanbanColumnsList: editorList });
  const store = {
    state: {
      tasks: [],
      settings: {
        kanbanColumns: [
          { id: 'triagem', title: 'Triagem', color: maliciousColor },
          { id: 'concluida', title: 'Concluída', color: '#40b879' }
        ]
      }
    }
  };
  const tasksFeature = createTasksFeature({
    documentRef: doc,
    store,
    escapeHtml: v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  });
  tasksFeature.openColumnsEditor();
  assert.ok(editorList.innerHTML.includes('--column-editor-color:#c9a84c'));
  assert.ok(!editorList.innerHTML.includes('url('));
  assert.ok(!editorList.innerHTML.includes('; background-image'));

  const board = createFakeElement('kanbanBoard');
  const list = createFakeElement('tasksList');
  const presenterDoc = createFakeDocument({ kanbanBoard: board, tasksList: list });
  const presenter = createTasksV2Presenter({
    documentRef: presenterDoc,
    escapeHtml: v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    formatDate: v => String(v || ''),
    formatMinutes: () => '0m',
    totalTimeMinutes: () => 0,
    daysUntil: () => 5,
    initials: () => 'AT',
    memberFor: () => null,
    sourceLabel: () => 'Manual',
    priorityLabel: () => 'Normal'
  });

  presenter.render({
    board,
    columns: [{ id: 'triagem', title: 'Triagem', color: maliciousColor }],
    tasks: [{ id: 't1', title: 'Tarefa', status: 'triagem', active: true }],
    sourceLabel: () => 'Manual',
    processes: [],
    contacts: [],
    intimations: []
  });
  assert.ok(board.innerHTML.includes('--task-column-color:#c9a84c'));
  assert.ok(!board.innerHTML.includes('url('));

  presenter.renderList({
    container: list,
    columns: [{ id: 'triagem', title: 'Triagem', color: maliciousColor }],
    tasks: [{ id: 't1', title: 'Tarefa', status: 'triagem', active: true }],
    allTasks: [{ id: 't1', title: 'Tarefa', status: 'triagem', active: true }],
    sourceLabel: () => 'Manual',
    processes: [],
    contacts: [],
    intimations: []
  });
  assert.ok(list.innerHTML.includes('--stage-color:#DFBE6A'));
  assert.ok(!list.innerHTML.includes('url('));
});

test('R10B-11 & R10B-12(qrCode) — configuration.js escapa feedback de erro e valida qrCode com safeImageSource', async () => {
  const feedbackEl = createFakeElement('officeNewMemberFeedback');
  const formEl = createFakeElement('officeNewMemberForm');
  const doc = createFakeDocument({
    officeNewMemberFeedback: feedbackEl,
    officeNewMemberForm: formEl
  });

  let nextResponse = { ok: false, json: async () => ({ message: MARKER }) };
  const feature = createConfigurationFeature({
    documentRef: doc,
    store: { state: { configuration: {}, settings: {}, processes: [] } },
    secureFetch: async () => nextResponse
  });
  feature.role = 'master_admin';

  // Erro no registro: feedback escapado mesmo em re-render de officeShell
  feature.bindOfficeEvents();
  await formEl.dispatch('submit');
  assert.equal(feedbackEl.textContent, MARKER);
  const shellAfterError = feature.officeShell();
  assert.ok(shellAfterError.includes(ESCAPED_MARKER), 'Erro no officeNewMemberFeedback deve ser escapado em re-render');
  assert.ok(!shellAfterError.includes('<Tag>'), 'officeShell não pode conter tag crua');

  // QR code inseguro é descartado; data:image/png válido é mantido
  nextResponse = {
    ok: true,
    json: async () => ({
      qrCode: 'javascript:alert(1)',
      setupToken: 'TOK-1',
      manualSecret: 'SEC-1'
    })
  };
  await formEl.dispatch('submit');
  const shellBadQr = feature.officeShell();
  assert.ok(!shellBadQr.includes('javascript:'), 'qrCode inseguro não pode ser renderizado');
  assert.ok(!shellBadQr.includes('office-new-member-qr'), '<img> não deve ser renderizado para qrCode inseguro');

  nextResponse = {
    ok: true,
    json: async () => ({
      qrCode: 'data:image/png;base64,iVBORw0KGgo=',
      setupToken: 'TOK-2',
      manualSecret: 'SEC-2'
    })
  };
  await formEl.dispatch('submit');
  const shellGoodQr = feature.officeShell();
  assert.ok(shellGoodQr.includes('data:image/png;base64,iVBORw0KGgo='), 'qrCode PNG válido deve ser preservado');
});

test('R10B-12 — escape e validação em inpi-integration.js, assistant.js e judicial-integrations.js', async () => {
  // INPI: monitor.type escapado em classe e <option>
  const monitorsEl = createFakeElement('inpiMonitorsList');
  const filterEl = createFakeElement('inpiMonitorFilter');
  const inpiDoc = createFakeDocument({
    inpiMonitorsList: monitorsEl,
    inpiMonitorFilter: filterEl
  });
  const inpi = createInpiIntegrationFeature({
    documentRef: inpiDoc,
    secureFetch: async url => {
      if (url.includes('/monitors')) {
        return {
          ok: true,
          json: async () => ({
            auto: [],
            custom: [{ id: 'm1', auto: false, type: 'marca"><Tag>', label: 'Marca Teste', term: 'Marca Teste' }]
          })
        };
      }
      if (url.includes('/status')) return { ok: true, json: async () => ({ totalMatches: 0, monitorsCount: 1 }) };
      return { ok: true, json: async () => ({ matches: [] }) };
    }
  });
  await inpi.loadData();
  assert.ok(!monitorsEl.innerHTML.includes('<Tag>'), 'inpi-integration não deve interpolar monitor.type sem escape');
  assert.ok(!filterEl.innerHTML.includes('<Tag>'), 'select de monitores INPI não deve conter tag crua');
  assert.ok(filterEl.innerHTML.includes('&lt;TAG&gt;'), 'select deve conter monitor.type escapado');

  // Assistant: docsUrl validado por normalizeExternalUrl + plan.id escapado no seletor CSS
  const guideBox = createFakeElement('aiKeyGuideBox');
  const providerSelect = createFakeElement('aiProviderSelect');
  const chatMessages = createFakeElement('aiChatMessages');
  const chatQueries = [];
  chatMessages._onQuerySelector = sel => { chatQueries.push(sel); return null; };
  const assistantDoc = createFakeDocument({
    aiKeyGuideBox: guideBox,
    aiProviderSelect: providerSelect,
    aiChatMessages: chatMessages
  });
  const assistant = createAssistantFeature({
    documentRef: assistantDoc,
    secureFetch: async url => {
      if (url.includes('/api/ai/providers')) {
        return {
          ok: true,
          json: async () => ({
            active: 'custom-bad',
            providers: [
              { id: 'custom-bad', label: 'Provedor Inseguro', docsUrl: 'javascript:alert(1)' },
              { id: 'custom-ok', label: 'Provedor Seguro', docsUrl: 'https://example.test/docs?a=1&b=2' }
            ]
          })
        };
      }
      return { ok: false, json: async () => ({ message: 'erro' }) };
    }
  });
  await assistant.loadProviders();
  assert.ok(!guideBox.innerHTML.includes('javascript:'), 'docsUrl inseguro não deve gerar href');
  assistant.selectProvider('custom-ok');
  assert.ok(guideBox.innerHTML.includes('https://example.test/docs?a=1&amp;b=2'), 'docsUrl HTTPS válido deve ser escapado');

  const weirdPlanId = 'plan-1"][data-x="y';
  assistant.renderAgenticPlan({ id: weirdPlanId, status: 'pending', steps: [] });
  assert.equal(chatQueries.length, 1);
  assert.ok(!chatQueries[0].includes('"][data-x="'), 'plan.id deve ser escapado no seletor CSS');

  // Judicial integrations: p.level escapado
  const portalsList = createFakeElement('eprocPortalsGrid');
  const judDoc = createFakeDocument({ eprocPortalsGrid: portalsList });
  const jud = createJudicialIntegrationsFeature({
    documentRef: judDoc,
    secureFetch: async () => ({ ok: true, json: async () => ({}) })
  });
  jud.renderEprocStatus({
    portals: [{
      id: 'eproc-teste',
      acronym: 'TJRS',
      name: 'eproc Teste',
      court: 'TJRS',
      level: `1 ${MARKER}`,
      authType: 'A1',
      url: 'https://eproc1g.tjrs.jus.br/'
    }]
  });
  assert.ok(portalsList.innerHTML.includes(ESCAPED_MARKER), 'p.level deve ser escapado');
  assert.ok(!portalsList.innerHTML.includes('<Tag>'), 'p.level não pode conter tag crua');
});
