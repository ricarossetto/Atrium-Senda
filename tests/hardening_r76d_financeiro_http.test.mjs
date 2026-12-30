import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// R76C-AUD-01, R76C-AUD-02 e R76C-AUD-03 pelo caminho HTTP e pela reabertura controlada.
const PASSWORD = 'Senha-Teste-R76D-Financeiro-2026!';
const USERNAME = 'titular_r76d';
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
const processBase = (more = {}) => ({
  id: 'p-r76d',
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
  dataDirectory = await mkdtemp(path.join(tmpdir(), 'r76d-financeiro-http-'));
  server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: USERNAME,
    displayName: 'Advogada Teste Titular R76D',
    email: 'teste@example.test',
    oab: 'OAB/RS 000000',
    oabUf: 'RS',
    password: PASSWORD,
    workspaceName: 'Escritório Teste R76D'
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

test('R76C-AUD-01: status cruzado ou legado em lançamento aninhado é recusado com 400 e o canônico passa', async () => {
  const accepted = await flushState({
    processes: [processBase({
      expenses: [{ id: 'exp-ok', amount: 10, status: 'reembolsado', date: '2026-12-01' }],
      receipts: [{ id: 'rec-ok', amount: 20, status: 'estornado', date: '2026-12-01' }],
      feeInstallments: [{ id: 'fi-ok', amount: 30, status: 'pago', dueDate: '2026-12-10' }]
    })],
    contacts: []
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

  const rejected = [
    ['expenses', 'estornado'], ['expenses', 'paga'], ['expenses', 'quitado'], ['expenses', 'cancelado'], ['expenses', 'parcial'], ['expenses', 'vencido'],
    ['receipts', 'pendente'], ['receipts', 'reembolsado'], ['receipts', 'paga'],
    ['feeInstallments', 'recebido'], ['feeInstallments', 'paga'], ['feeInstallments', 'estornado']
  ];
  for (const [field, status] of rejected) {
    const failed = await flushState({
      processes: [processBase({ [field]: [{ id: `${field}-${status}`, amount: 10, status, date: '2026-12-01', dueDate: '2026-12-10' }] })]
    });
    assert.equal(failed.status, 400, `${field}/${status}: ${JSON.stringify(failed.body)}`);
  }
  const contactRejected = await flushState({
    contacts: [{ id: 'c-r76d', name: 'Contato Teste', expenses: [{ id: 'ce-cross', amount: 10, status: 'estornado', date: '2026-12-01' }] }]
  });
  assert.equal(contactRejected.status, 400, JSON.stringify(contactRejected.body));

  const state = (await readState()).state;
  const proc = state.processes.find(item => item.id === 'p-r76d');
  assert.equal(proc.expenses[0].status, 'reembolsado', 'acervo oficial permanece intacto');
  assert.equal(proc.receipts[0].status, 'estornado');
  assert.equal(proc.feeInstallments[0].status, 'pago');
});

test('R76C-AUD-02: reatribuir e desatribuir pela rota oficial reflete no portfólio', async () => {
  const saved = await flushState({
    processes: [
      processBase({
        id: 'p-r76d-assign',
        responsible: principalName,
        responsibleUserIds: [principalId],
        feeAmount: 500,
        requisitionAmount: 1000
      })
    ],
    contacts: []
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const patchAssignment = async (body) => {
    const envelope = await readState();
    return fetch(`${server.baseUrl}/api/processes/p-r76d-assign/assignment`, {
      method: 'PATCH',
      headers: jsonHeaders(),
      body: JSON.stringify({ ...body, expectedRevision: envelope.revision })
    });
  };

  let response = await patchAssignment({ responsibleUserIds: [], teamIds: [] });
  assert.equal(response.status, 200, await response.text());
  let portfolio = await (await fetch(`${server.baseUrl}/api/office/finance/portfolio`, { headers: authHeaders })).json();
  assert.equal(portfolio.rows.find(row => row.responsible === 'Sem responsável')?.fees, 500, JSON.stringify(portfolio.rows));
  assert.equal(portfolio.rows.some(row => row.responsible === principalName), false, JSON.stringify(portfolio.rows));
  assert.deepEqual(portfolio.totals, { processes: 1, fees: 500, requisitions: 1000 });

  response = await patchAssignment({ responsibleUserIds: [principalId], teamIds: [] });
  assert.equal(response.status, 200, await response.text());
  portfolio = await (await fetch(`${server.baseUrl}/api/office/finance/portfolio`, { headers: authHeaders })).json();
  assert.equal(portfolio.rows.find(row => row.responsible === principalName)?.fees, 500, JSON.stringify(portfolio.rows));
  assert.equal(portfolio.rows.some(row => row.responsible === 'Sem responsável'), false, JSON.stringify(portfolio.rows));
  assert.deepEqual(portfolio.totals, { processes: 1, fees: 500, requisitions: 1000 });
});

test('R76C-AUD-03: duplicata de ID em coleção financeira ou aninhada é recusada com 400 indicando coleção e ID', async () => {
  const cases = [
    ['officeExpenses', 'oe-dup-http', {
      officeExpenses: [
        { id: 'oe-dup-http', description: 'Primeira descrição', amount: 1000, status: 'pendente', date: '2026-12-01' },
        { id: 'oe-dup-http', description: 'Última descrição', amount: 1234, status: 'pago', date: '2026-12-02' }
      ]
    }],
    ['financialEntries', 'fe-dup-http', {
      financialEntries: [
        { id: 'fe-dup-http', description: 'Primeiro', amount: 100, status: 'pendente' },
        { id: 'fe-dup-http', description: 'Último', amount: 200, status: 'pago' }
      ]
    }],
    ['officeRecurringExpenses', 'rec-dup-http', {
      officeRecurringExpenses: [
        { id: 'rec-dup-http', description: 'Aluguel', amount: 100, dayOfMonth: 5, startMonth: '2026-01', active: true },
        { id: 'rec-dup-http', description: 'Aluguel', amount: 200, dayOfMonth: 5, startMonth: '2026-01', active: true }
      ]
    }],
    ['officeImportRules', 'rule-dup-http', {
      officeImportRules: [
        { id: 'rule-dup-http', pattern: 'pix', direction: 'any', linkId: 'office' },
        { id: 'rule-dup-http', pattern: 'ted', direction: 'any', linkId: 'office' }
      ]
    }],
    ['processes[p-dup-http].expenses', 'exp-dup-http', {
      processes: [processBase({ id: 'p-dup-http', expenses: [{ id: 'exp-dup-http', amount: 10, status: 'pendente' }, { id: 'exp-dup-http', amount: 20, status: 'pendente' }] })]
    }],
    ['processes[p-dup-http].receipts', 'rec-dup-http', {
      processes: [processBase({ id: 'p-dup-http', receipts: [{ id: 'rec-dup-http', amount: 100, status: 'recebido' }, { id: 'rec-dup-http', amount: 250, status: 'recebido' }] })]
    }],
    ['processes[p-dup-http].feeInstallments', 'fi-dup-http', {
      processes: [processBase({ id: 'p-dup-http', feeInstallments: [{ id: 'fi-dup-http', amount: 10, status: 'pendente' }, { id: 'fi-dup-http', amount: 20, status: 'pago' }] })]
    }],
    ['contacts[c-dup-http].expenses', 'ce-dup-http', {
      contacts: [{ id: 'c-dup-http', name: 'Contato Teste', expenses: [{ id: 'ce-dup-http', amount: 10, status: 'pendente' }, { id: 'ce-dup-http', amount: 20, status: 'pendente' }] }]
    }]
  ];
  for (const [collection, id, extension] of cases) {
    const failed = await flushState(extension);
    assert.equal(failed.status, 400, `${collection}: ${JSON.stringify(failed.body)}`);
    const bodyText = JSON.stringify(failed.body);
    assert.ok(bodyText.includes(collection), `${collection}: resposta cita a coleção (${bodyText})`);
    assert.ok(bodyText.includes(id), `${collection}: resposta cita o ID (${bodyText})`);
  }
  const state = (await readState()).state;
  assert.equal((state.officeExpenses || []).some(item => item.id === 'oe-dup-http'), false, 'nada do lote duplicado foi persistido');
  assert.equal((state.processes || []).some(item => item.id === 'p-dup-http'), false);
});

test('R76C-AUD-03: item legítimo __unkeyed não colide com item sem ID', async () => {
  const saved = await flushState({
    processes: [processBase({
      id: 'p-r76d-unkeyed',
      expenses: [
        { id: '__unkeyed-1', description: 'Legítimo com ID', amount: 100, status: 'pendente' },
        { description: 'Sem ID', amount: 50, status: 'pendente' }
      ]
    })],
    financialEntries: [
      { id: '__unkeyed-1', description: 'Legítimo topo', amount: 10, status: 'pendente' },
      { description: 'Sem ID topo', amount: 20, status: 'pendente' }
    ]
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const state = (await readState()).state;
  const proc = state.processes.find(item => item.id === 'p-r76d-unkeyed');
  assert.equal(proc.expenses.length, 2, 'ambos os itens permanecem');
  assert.equal(proc.expenses.find(item => item.id === '__unkeyed-1')?.description, 'Legítimo com ID');
  assert.equal(proc.expenses.find(item => !item.id)?.description, 'Sem ID');
  assert.equal(state.financialEntries.length, 2, 'itens sem ID no topo também não apagam ID real');
  assert.equal(state.financialEntries.find(item => item.id === '__unkeyed-1')?.description, 'Legítimo topo');
  assert.equal(state.financialEntries.find(item => !item.id)?.description, 'Sem ID topo');
});

test('R76C-AUD-03: duplicatas legadas no acervo persistido são resolvidas ao abrir e não travam gravações futuras', async () => {
  const legacyDirectory = await mkdtemp(path.join(tmpdir(), 'r76d-legacy-boot-'));
  let legacyServer = await startTestServer({ dataDirectory: legacyDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  const runtime = { sessionSecret: legacyServer.sessionSecret, encryptionKey: legacyServer.encryptionKey };
  try {
    let response = await postJson(`${legacyServer.baseUrl}/api/auth/setup`, {
      username: 'titular_r76d_legado',
      displayName: 'Advogada Teste Legado R76D',
      email: 'teste@example.test',
      oab: 'OAB/RS 000000',
      oabUf: 'RS',
      password: PASSWORD,
      workspaceName: 'Escritório Teste Legado R76D'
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
      { id: 'oe-boot', description: 'Primeira descrição', amount: 1000, status: 'pendente', date: '2026-12-01' },
      { id: 'oe-boot', description: 'Última descrição', amount: 1234, status: 'pago', date: '2026-12-02' }
    ];
    legacyState.processes = [{
      id: 'p-boot',
      number: '5021000-09.2026.8.21.0002',
      client: 'Cliente Teste',
      expenses: [
        { id: '__unkeyed-1', description: 'Legítimo com ID', amount: 100, status: 'paga' },
        { description: 'Sem ID', amount: 50, status: 'estornado' }
      ],
      receipts: [
        { id: 'rec-boot', amount: 100, status: 'pendente' },
        { id: 'rec-boot', amount: 250, status: 'pago' }
      ]
    }];
    legacyState.contacts = [{
      id: 'c-boot',
      name: 'Contato Teste',
      feeInstallments: [
        { id: 'fi-boot', amount: 10, status: 'paga' },
        { id: 'fi-boot', amount: 20, status: 'recebido' }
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
      username: 'titular_r76d_legado',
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

    let current = await (await fetch(`${legacyServer.baseUrl}/api/state`, { headers: auth })).json();
    assert.equal(current.state.officeExpenses.length, 1, 'duplicata legada resolvida na abertura');
    assert.equal(current.state.officeExpenses[0].description, 'Última descrição');
    const proc = current.state.processes.find(item => item.id === 'p-boot');
    assert.equal(proc.expenses.length, 2, 'item sem ID e __unkeyed-1 preservados');
    assert.equal(proc.expenses.find(item => item.id === '__unkeyed-1')?.status, 'pago');
    assert.equal(proc.expenses.find(item => item.id === '__unkeyed-1')?.legacyStatus, 'paga');
    assert.equal(proc.expenses.find(item => !item.id)?.status, 'pendente', 'despesa estornada normalizada para pendente');
    assert.equal(proc.expenses.find(item => !item.id)?.legacyStatus, 'estornado');
    assert.equal(proc.receipts.length, 1);
    assert.equal(proc.receipts[0].amount, 250);
    assert.equal(proc.receipts[0].status, 'recebido');
    assert.equal(proc.receipts[0].legacyStatus, 'pago');
    const contact = current.state.contacts.find(item => item.id === 'c-boot');
    assert.equal(contact.feeInstallments.length, 1);
    assert.equal(contact.feeInstallments[0].amount, 20);
    assert.equal(contact.feeInstallments[0].status, 'pago');
    assert.equal(contact.feeInstallments[0].legacyStatus, 'recebido');

    response = await fetch(`${legacyServer.baseUrl}/api/state`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision: current.revision,
        state: { ...current.state, processes: current.state.processes.map(item => item.id === 'p-boot' ? { ...item, client: 'Cliente Teste Atualizado' } : item) }
      })
    });
    assert.equal(response.status, 200, await response.text(), 'gravação futura não é travada pelo legado');
    current = await (await fetch(`${legacyServer.baseUrl}/api/state`, { headers: auth })).json();
    assert.equal(current.state.processes.find(item => item.id === 'p-boot')?.client, 'Cliente Teste Atualizado');
  } finally {
    if (legacyServer) await legacyServer.stop();
    await rm(legacyDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});
