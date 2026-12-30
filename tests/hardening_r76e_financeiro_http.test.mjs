import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { applyJsonImport } from '../js/core/json-import.js';
import { financePortfolio } from '../lib/office/office-insights.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// R76E-AUD-01, R76E-AUD-02 e R76E-AUD-03 pelo caminho HTTP e pela reabertura controlada.
const PASSWORD = 'Senha-Teste-R76E-Financeiro-2026!';
const USERNAME = 'titular_r76e';
let dataDirectory;
let server;
let authHeaders;
let principalId;
let principalName;

const jsonHeaders = () => ({ ...authHeaders, 'Content-Type': 'application/json' });
const readState = async () => (await fetch(`${server.baseUrl}/api/state`, { headers: authHeaders })).json();
const flushState = async (state) => {
  const envelope = await readState();
  const response = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ revision: envelope.revision, state: { ...envelope.state, ...state } })
  });
  return { status: response.status, body: await response.json().catch(() => ({})), envelope };
};
const flushEnvelope = async () => {
  const envelope = await readState();
  const response = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ revision: envelope.revision, state: envelope.state })
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const portfolio = async () => (await (await fetch(`${server.baseUrl}/api/office/finance/portfolio`, { headers: authHeaders })).json());
const processBase = (more = {}) => ({
  id: 'p-r76e',
  number: '5030000-09.2026.8.21.0001',
  client: 'Cliente Teste',
  scope: 'office',
  assignmentStatus: 'assigned',
  responsibleUserIds: [principalId],
  assignedTeamIds: [],
  accessGrants: [],
  feeAmount: 1000,
  requisitionAmount: 500,
  ...more
});

function decryptStateFile(envelope, keyBase64) {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyBase64, 'base64'), Buffer.from(envelope.encrypted.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.encrypted.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.encrypted.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
}

function encryptStateFile(state, keyBase64) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyBase64, 'base64'), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

before(async () => {
  dataDirectory = await mkdtemp(path.join(tmpdir(), 'r76e-financeiro-http-'));
  server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: USERNAME,
    displayName: 'Advogada Teste Titular R76E',
    email: 'teste@example.test',
    oab: 'OAB/RS 000000',
    oabUf: 'RS',
    password: PASSWORD,
    workspaceName: 'Escritório Teste R76E'
  });
  const setup = await response.json();
  assert.equal(response.status, 200, JSON.stringify(setup));
  response = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, code: await freshTotp(setup.manualSecret) });
  const verified = await response.json();
  assert.equal(response.status, 200, JSON.stringify(verified));
  authHeaders = {
    Cookie: response.headers.get('set-cookie').split(';')[0],
    'X-CSRF-Token': verified.csrfToken,
    Accept: 'application/json'
  };
  principalId = verified.user?.id;
  principalName = verified.user?.displayName;
  assert.ok(principalId && principalName, 'sessão sintética deve identificar o titular');
});

after(async () => {
  if (server) await server.stop();
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
});

test('R76E-AUD-01: desatribuir e reatribuir pela rota oficial sobrevivem ao flush ordinário', async () => {
  const saved = await flushState({
    processes: [processBase({
      id: 'p-r76e-assign',
      responsible: principalName,
      responsibleUserIds: [principalId],
      feeAmount: 500,
      requisitionAmount: 1000
    })],
    contacts: []
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const patchAssignment = async (body) => {
    const envelope = await readState();
    return fetch(`${server.baseUrl}/api/processes/p-r76e-assign/assignment`, {
      method: 'PATCH',
      headers: jsonHeaders(),
      body: JSON.stringify({ ...body, expectedRevision: envelope.revision })
    });
  };

  let response = await patchAssignment({ responsibleUserIds: [], teamIds: [] });
  assert.equal(response.status, 200, await response.text());
  let rows = await portfolio();
  assert.equal(rows.rows.find(row => row.responsible === 'Sem responsável')?.fees, 500, JSON.stringify(rows.rows));
  assert.equal(rows.rows.some(row => row.responsible === principalName), false, JSON.stringify(rows.rows));

  let flushed = await flushEnvelope();
  assert.equal(flushed.status, 200, JSON.stringify(flushed.body));
  let state = await readState();
  let proc = state.state.processes.find(item => item.id === 'p-r76e-assign');
  assert.deepEqual(proc.responsibleUserIds, [], 'desatribuição não é revertida pelo flush');
  assert.equal(proc.assignmentStatus, 'unassigned');
  assert.equal(proc.responsible, '');
  rows = await portfolio();
  assert.equal(rows.rows.find(row => row.responsible === 'Sem responsável')?.fees, 500, JSON.stringify(rows.rows));
  assert.equal(rows.rows.some(row => row.responsible === principalName), false, JSON.stringify(rows.rows));
  assert.deepEqual(rows.totals, { processes: 1, fees: 500, requisitions: 1000 });

  response = await patchAssignment({ responsibleUserIds: [principalId], teamIds: [] });
  assert.equal(response.status, 200, await response.text());
  flushed = await flushEnvelope();
  assert.equal(flushed.status, 200, JSON.stringify(flushed.body));
  state = await readState();
  proc = state.state.processes.find(item => item.id === 'p-r76e-assign');
  assert.deepEqual(proc.responsibleUserIds, [principalId], 'reatribuição não é revertida pelo flush');
  assert.equal(proc.assignmentStatus, 'assigned');
  assert.equal(proc.responsible, principalName);
  rows = await portfolio();
  assert.equal(rows.rows.find(row => row.responsible === principalName)?.fees, 500, JSON.stringify(rows.rows));
  assert.equal(rows.rows.some(row => row.responsible === 'Sem responsável'), false, JSON.stringify(rows.rows));
  assert.deepEqual(rows.totals, { processes: 1, fees: 500, requisitions: 1000 });
});

test('R76E-AUD-01: legado com responsible não reconhecido mantém nome legado antes e depois do save', async () => {
  const legacy = {
    id: 'p-r76e-legacy',
    number: '5030000-10.2026.8.21.0001',
    client: 'Cliente Teste',
    scope: 'office',
    responsible: 'Advogada Legado Inexistente R76E',
    feeAmount: 200,
    requisitionAmount: 100
  };
  const before = financePortfolio({ processes: [legacy] });
  assert.equal(before.rows.find(row => row.responsible === 'Advogada Legado Inexistente R76E')?.fees, 200);

  const saved = await flushState({ processes: [legacy], contacts: [] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  let state = await readState();
  let proc = state.state.processes.find(item => item.id === 'p-r76e-legacy');
  assert.equal(proc.responsible, 'Advogada Legado Inexistente R76E');
  assert.equal(Object.hasOwn(proc, 'responsibleUserIds'), false, 'save não materializa lista vazia no legado');
  let rows = await portfolio();
  assert.equal(rows.rows.find(row => row.responsible === 'Advogada Legado Inexistente R76E')?.fees, 200, JSON.stringify(rows.rows));
  assert.equal(rows.rows.some(row => row.responsible === 'Sem responsável' && row.fees === 200), false);

  const flushed = await flushEnvelope();
  assert.equal(flushed.status, 200, JSON.stringify(flushed.body));
  state = await readState();
  proc = state.state.processes.find(item => item.id === 'p-r76e-legacy');
  assert.equal(proc.responsible, 'Advogada Legado Inexistente R76E');
  assert.equal(Object.hasOwn(proc, 'responsibleUserIds'), false);
  rows = await portfolio();
  assert.equal(rows.rows.find(row => row.responsible === 'Advogada Legado Inexistente R76E')?.fees, 200, JSON.stringify(rows.rows));
});

test('R76H: vínculo oficial prevalece sobre responsible legado stale e texto vazio sem vínculo materializa lista vazia', async () => {
  const saved = await flushState({
    processes: [
      processBase({ id: 'p-r76h-link', responsible: principalName, responsibleUserIds: [principalId], feeAmount: 100, requisitionAmount: 10 }),
      processBase({ id: 'p-r76h-vazia', responsible: '', responsibleUserIds: undefined, assignmentStatus: undefined, assignedTeamIds: undefined, accessGrants: undefined, feeAmount: 0, requisitionAmount: 0 })
    ],
    contacts: []
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  let state = await readState();
  assert.deepEqual(state.state.processes.find(item => item.id === 'p-r76h-vazia').responsibleUserIds, [], 'responsible vazio sem vínculo materializa lista vazia');

  const forced = {
    ...state.state,
    processes: state.state.processes.map(item => item.id === 'p-r76h-link'
      ? { ...item, responsible: principalName, responsibleUserIds: [], assignmentStatus: 'unassigned' }
      : item)
  };
  const response = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ revision: state.revision, state: forced })
  });
  assert.equal(response.status, 200, await response.text());
  state = await readState();
  assert.deepEqual(state.state.processes.find(item => item.id === 'p-r76h-link').responsibleUserIds, [], 'vínculo oficial não é re-resolvido pelo texto legado stale');
});

test('R76E-AUD-02: duplicatas pós-normalização no acervo cifrado abrem em estado operacional', async () => {
  const legacyDirectory = await mkdtemp(path.join(tmpdir(), 'r76e-legacy-boot-'));
  let legacyServer = await startTestServer({ dataDirectory: legacyDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  const runtime = { sessionSecret: legacyServer.sessionSecret, encryptionKey: legacyServer.encryptionKey };
  try {
    let response = await postJson(`${legacyServer.baseUrl}/api/auth/setup`, {
      username: 'titular_r76e_legado',
      displayName: 'Advogada Teste Legado R76E',
      email: 'teste@example.test',
      oab: 'OAB/RS 000000',
      oabUf: 'RS',
      password: PASSWORD,
      workspaceName: 'Escritório Teste Legado R76E'
    });
    const setup = await response.json();
    assert.equal(response.status, 200, JSON.stringify(setup));
    response = await postJson(`${legacyServer.baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, code: await freshTotp(setup.manualSecret) });
    assert.equal(response.status, 200, await response.clone().text());
    const setupSecret = setup.manualSecret;
    const headers = {
      Cookie: response.headers.get('set-cookie').split(';')[0],
      'X-CSRF-Token': (await response.json()).csrfToken,
      'Content-Type': 'application/json'
    };

    const seeded = await fetch(`${legacyServer.baseUrl}/api/state`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ state: { processes: [], contacts: [], officeExpenses: [] } })
    });
    assert.equal(seeded.status, 200, await seeded.text());

    const statePath = path.join(legacyDirectory, 'app-state.json');
    const envelope = JSON.parse(await readFile(statePath, 'utf8'));
    const legacyState = decryptStateFile(envelope, runtime.encryptionKey);
    legacyState.officeExpenses = [
      { description: 'Igual', amount: 10, status: 'pendente', date: '2026-12-01' },
      { description: 'Igual', amount: 10, status: 'pendente', date: '2026-12-01' },
      { id: 1, description: 'Numérica', amount: 20, status: 'pago', date: '2026-12-02' },
      { id: '1', description: 'String', amount: 30, status: 'pago', date: '2026-12-03' }
    ];
    legacyState.processes = [{
      id: 'p-boot-r76e',
      number: '5030000-11.2026.8.21.0002',
      client: 'Cliente Teste',
      expenses: [
        { id: 3, description: 'Aninhada numérica', amount: 10, status: 'pendente' },
        { id: '3', description: 'Aninhada string', amount: 15, status: 'pendente' }
      ],
      receipts: [
        { id: 2, amount: 10, status: 'recebido' },
        { id: '2', amount: 20, status: 'recebido' }
      ]
    }];
    envelope.encrypted = encryptStateFile(legacyState, runtime.encryptionKey);
    await writeFile(statePath, JSON.stringify(envelope));
    await legacyServer.stop();

    legacyServer = await startTestServer({
      dataDirectory: legacyDirectory,
      env: {
        ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
        AUTH_SESSION_SECRET: runtime.sessionSecret,
        AUTH_ENCRYPTION_KEY: runtime.encryptionKey
      }
    });
    response = await postJson(`${legacyServer.baseUrl}/api/auth/login`, {
      username: 'titular_r76e_legado',
      password: PASSWORD,
      code: await freshTotp(setupSecret)
    });
    assert.equal(response.status, 200, await response.clone().text());
    const login = await response.json();
    const auth = {
      Cookie: response.headers.get('set-cookie').split(';')[0],
      'X-CSRF-Token': login.csrfToken,
      Accept: 'application/json'
    };

    const healthResponse = await fetch(`${legacyServer.baseUrl}/api/health`, { headers: auth });
    assert.equal(healthResponse.status, 200);
    const health = await healthResponse.json();
    assert.equal(health.storeStatus, 'READY', JSON.stringify(health));
    assert.equal(health.storeIntegrity, 'ok');

    const stateResponse = await fetch(`${legacyServer.baseUrl}/api/state`, { headers: auth });
    assert.equal(stateResponse.status, 200);
    let current = await stateResponse.json();
    assert.ok(current.state, 'acervo aberto e legível');
    assert.equal(current.state.officeExpenses.length, 2);
    assert.deepEqual(
      current.state.officeExpenses.map(item => [item.id, item.description, item.amount]).sort(),
      [['1', 'String', 30], [current.state.officeExpenses.find(item => /^expense-legacy-/.test(item.id)).id, 'Igual', 10]]
    );
    const proc = current.state.processes.find(item => item.id === 'p-boot-r76e');
    assert.equal(proc.expenses.length, 1);
    assert.equal(proc.expenses[0].id, '3');
    assert.equal(proc.expenses[0].description, 'Aninhada string');
    assert.equal(proc.expenses[0].amount, 15);
    assert.equal(proc.receipts.length, 1);
    assert.equal(proc.receipts[0].id, '2');
    assert.equal(proc.receipts[0].amount, 20);
    assert.ok(current.state.migrationHistory.some(entry => entry.isolatedCount >= 2 && entry.adjustments?.some(item => item.action === 'isolado')));

    response = await fetch(`${legacyServer.baseUrl}/api/state`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision: current.revision,
        state: { ...current.state, processes: current.state.processes.map(item => item.id === 'p-boot-r76e' ? { ...item, client: 'Cliente Teste Atualizado' } : item) }
      })
    });
    assert.equal(response.status, 200, await response.text(), 'gravação futura não é travada');
    current = await (await fetch(`${legacyServer.baseUrl}/api/state`, { headers: auth })).json();
    assert.equal(current.state.processes.find(item => item.id === 'p-boot-r76e')?.client, 'Cliente Teste Atualizado');
  } finally {
    if (legacyServer) await legacyServer.stop();
    await rm(legacyDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});

test('R76E-AUD-03: importação JSON normaliza status aninhados legados e mantém recusa de desconhecidos', async () => {
  const envelope = await readState();
  const store = { state: structuredClone(envelope.state), save() {} };
  const payload = {
    processes: [{
      id: 'p-import-r76e',
      number: '5030000-12.2026.8.21.0001',
      client: 'Cliente Teste',
      expenses: [
        { id: 'e-paga', description: 'Legado', amount: 10, status: 'paga' },
        { id: 'e-quitado', description: 'Legado', amount: 10, status: 'quitado' },
        { id: 'e-estornado', description: 'Cruzado', amount: 10, status: 'estornado' }
      ],
      receipts: [
        { id: 'r-repassado', amount: 20, status: 'repassado' },
        { id: 'r-estorno', amount: 20, status: 'estorno' },
        { id: 'r-estornado', amount: 20, status: 'estornado' }
      ],
      feeInstallments: [
        { id: 'f-paga', amount: 30, status: 'paga' },
        { id: 'f-recebido', amount: 30, status: 'recebido' },
        { id: 'f-quitado', amount: 30, status: 'quitado' }
      ]
    }]
  };
  const { requested } = applyJsonImport(store, payload, { upsertTask: record => record });
  assert.deepEqual(requested, [{ collection: 'processes', id: 'p-import-r76e' }]);
  const imported = store.state.processes.find(item => item.id === 'p-import-r76e');
  assert.deepEqual([imported.expenses.find(item => item.id === 'e-paga').status, imported.expenses.find(item => item.id === 'e-paga').legacyStatus], ['pago', 'paga']);

  const saved = await flushState({ processes: store.state.processes, contacts: store.state.contacts });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  let state = await readState();
  let proc = state.state.processes.find(item => item.id === 'p-import-r76e');
  assert.ok(proc, 'processo importado persistido');
  const byId = (rows, id) => rows.find(row => row.id === id);
  assert.deepEqual([byId(proc.expenses, 'e-quitado').status, byId(proc.expenses, 'e-quitado').legacyStatus], ['pago', 'quitado']);
  assert.deepEqual([byId(proc.expenses, 'e-estornado').status, byId(proc.expenses, 'e-estornado').legacyStatus], ['pendente', 'estornado']);
  assert.deepEqual([byId(proc.receipts, 'r-repassado').status, byId(proc.receipts, 'r-repassado').legacyStatus], ['recebido', 'repassado']);
  assert.deepEqual([byId(proc.receipts, 'r-estorno').status, byId(proc.receipts, 'r-estorno').legacyStatus], ['estornado', 'estorno']);
  assert.equal(byId(proc.receipts, 'r-estornado').status, 'estornado');
  assert.deepEqual([byId(proc.feeInstallments, 'f-recebido').status, byId(proc.feeInstallments, 'f-recebido').legacyStatus], ['pago', 'recebido']);
  assert.deepEqual([byId(proc.feeInstallments, 'f-paga').status, byId(proc.feeInstallments, 'f-paga').legacyStatus], ['pago', 'paga']);

  const badStore = { state: structuredClone(state.state), save() {} };
  applyJsonImport(badStore, {
    processes: [{
      id: 'p-import-bad-r76e',
      number: '5030000-13.2026.8.21.0001',
      client: 'Cliente Teste',
      expenses: [{ id: 'e-bad-r76e', description: 'Arbitrário', amount: 10, status: 'status-arbitrario' }]
    }]
  }, { upsertTask: record => record });
  const badProc = badStore.state.processes.find(item => item.id === 'p-import-bad-r76e');
  assert.equal(badProc.expenses[0].status, 'status-arbitrario', 'status desconhecido não vira padrão silencioso');
  const rejected = await flushState({ processes: badStore.state.processes });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  const bodyText = JSON.stringify(rejected.body);
  assert.match(bodyText, /Lançamento financeiro vinculado ao processo é inválido/);
  assert.match(bodyText, /p-import-bad-r76e/);
  state = await readState();
  assert.equal(state.state.processes.some(item => item.id === 'p-import-bad-r76e'), false, 'lote recusado não é persistido');
});
