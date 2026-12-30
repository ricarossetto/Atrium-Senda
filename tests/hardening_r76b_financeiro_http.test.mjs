import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// R76A-AUD-02, R76A-AUD-03 e R76A-AUD-05 pelo caminho HTTP (/api/state e portfólio).
const PASSWORD = 'Senha-Teste-R76B-Financeiro-2026!';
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
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const processBase = (more = {}) => ({
  id: 'p-r76b',
  number: '5021000-09.2026.8.21.0001',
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

before(async () => {
  dataDirectory = await mkdtemp(path.join(tmpdir(), 'r76b-financeiro-http-'));
  server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'titular_r76b',
    displayName: 'Advogada Teste Titular R76B',
    email: 'teste@example.test',
    oab: 'OAB/RS 000000',
    oabUf: 'RS',
    password: PASSWORD,
    workspaceName: 'Escritório Teste R76B'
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

test('R76A-AUD-02: status arbitrário em lançamento aninhado é recusado com 400', async () => {
  const valid = await flushState({
    processes: [processBase({
      receipts: [{ id: 'rec-ok', amount: 50, status: 'recebido', date: '2026-12-01' }],
      expenses: [{ id: 'exp-ok', amount: 20, status: 'pendente', date: '2026-12-01' }],
      feeInstallments: [{ id: 'fi-ok', amount: 30, status: 'pendente', dueDate: '2026-12-10' }]
    })],
    contacts: []
  });
  assert.equal(valid.status, 200, JSON.stringify(valid.body));

  for (const [collection, key] of [['receipts', 'receipts'], ['expenses', 'expenses'], ['feeInstallments', 'feeInstallments']]) {
    const invalid = await flushState({
      processes: [processBase({ [collection]: [{ id: `${key}-invalid`, amount: 10, status: 'status-arbitrario', date: '2026-12-01', dueDate: '2026-12-10' }] })]
    });
    assert.equal(invalid.status, 400, `${collection}: ${JSON.stringify(invalid.body)}`);
  }

  const state = await readState();
  assert.equal(state.state.processes.find(item => item.id === 'p-r76b').receipts[0].status, 'recebido', 'acervo oficial permanece intacto');
});

test('R76A-AUD-03: ids duplicados em lançamentos e aninhados não persistem duplicados', async () => {
  const saved = await flushState({
    processes: [processBase({
      receipts: [
        { id: 'rec-dup', amount: 100, status: 'recebido', date: '2026-12-01' },
        { id: 'rec-dup', amount: 250, status: 'recebido', date: '2026-12-01' }
      ]
    })],
    contacts: [{
      id: 'c-r76b',
      name: 'Contato Teste',
      expenses: [
        { id: 'exp-dup', amount: 10, status: 'pendente', date: '2026-12-01' },
        { id: 'exp-dup', amount: 20, status: 'pendente', date: '2026-12-01' }
      ]
    }],
    officeExpenses: [
      { id: 'oe-1', description: 'Despesa sintética A', amount: 1000, status: 'pendente', date: '2026-12-01' },
      { id: 'oe-1', description: 'Despesa sintética B', amount: 1234, status: 'pendente', date: '2026-12-02' }
    ],
    financialEntries: [
      { id: 'fe-1', description: 'Lançamento sintético A', amount: 10, status: 'pendente', date: '2026-12-01' },
      { id: 'fe-1', description: 'Lançamento sintético B', amount: 20, status: 'pendente', date: '2026-12-02' }
    ]
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const state = (await readState()).state;
  assert.equal(state.officeExpenses.filter(item => item.id === 'oe-1').length, 1, 'officeExpenses sem id duplicado');
  assert.equal(state.officeExpenses.find(item => item.id === 'oe-1').amount, 1234, 'vence a última versão enviada');
  assert.equal(state.financialEntries.filter(item => item.id === 'fe-1').length, 1, 'financialEntries sem id duplicado');
  assert.equal(state.processes.find(item => item.id === 'p-r76b').receipts.filter(item => item.id === 'rec-dup').length, 1, 'receipts aninhados sem duplicata');
  assert.equal(state.contacts.find(item => item.id === 'c-r76b').expenses.filter(item => item.id === 'exp-dup').length, 1, 'expenses do contato sem duplicata');
});

test('R76A-AUD-05: portfólio atribui processo com responsibleUserIds sem texto legado', async () => {
  const saved = await flushState({
    processes: [
      processBase({ id: 'p-own', feeAmount: 500, requisitionAmount: 1000 }),
      processBase({ id: 'p-legado', responsible: 'Advogada Legado, Outro Teste', feeAmount: 200, requisitionAmount: 0 })
    ],
    contacts: []
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const response = await fetch(`${server.baseUrl}/api/office/finance/portfolio`, { headers: authHeaders });
  const portfolio = await response.json();
  assert.equal(response.status, 200, JSON.stringify(portfolio));
  assert.equal(portfolio.rows.find(row => row.responsible === principalName)?.fees, 500, JSON.stringify(portfolio.rows));
  assert.equal(portfolio.rows.find(row => row.responsible === principalName)?.requisitions, 1000);
  assert.equal(portfolio.rows.find(row => row.responsible === 'Advogada Legado')?.fees, 200);
  assert.equal(portfolio.rows.some(row => row.responsible === 'Sem responsável'), false, JSON.stringify(portfolio.rows));
  assert.deepEqual(portfolio.totals, { processes: 2, fees: 700, requisitions: 1000 });
});
