import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { generateTotp } from '../lib/security.mjs';
import { OFFICE_ROLES, roleById } from '../lib/office/role-catalog.mjs';
import {
  CONTACT_FINANCE_FIELDS,
  PROCESS_FINANCE_FIELDS,
  financePortfolio,
  restoreContactFinanceFields,
  restoreProcessFinanceFields
} from '../lib/office/office-insights.mjs';
import { discardedFinanceCollections } from '../lib/office/finance-entry-scope.mjs';
import {
  filterSecretaryRestrictedState,
  isSecretaryWorkspaceRestricted,
  preserveSecretaryRestrictedCollections
} from '../lib/office/access-control.mjs';
import { resolveDocumentName } from '../lib/documents/document-service.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { NotificationService } from '../lib/notifications/notification-service.mjs';
import { parseDate } from '../js/views/ui-v2/financial-chart.js';
import { postJson, startTestServer } from './helpers.mjs';

const SYNTH_PASSWORD = 'Synthetic-R16-Password-2026!';

function emptyState() {
  return {
    terms: [],
    sources: [],
    intimations: [],
    tasks: [],
    processes: [],
    agenda: [],
    audit: [],
    contacts: [],
    leads: [],
    documents: [],
    customPrompts: [],
    customLinks: [],
    officeExpenses: [],
    financialEntries: [],
    officeRecurringExpenses: [],
    officeImportRules: [],
    calculations: [],
    communications: [],
    settings: {}
  };
}

async function setupServerWithUsers(t, { env = {} } = {}) {
  const server = await startTestServer({
    env: {
      ATRIUM_MOCK_SMTP: 'true',
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      TZ: 'America/Sao_Paulo',
      ...env
    }
  });
  t.after(async () => { await server.stop(); });

  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'master.r16',
    displayName: 'Advogada Master R16',
    email: 'master-r16@example.test',
    oab: '000000',
    oabUf: 'RS',
    workspaceName: 'Escritório Sintético R16',
    password: SYNTH_PASSWORD
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();
  const baseStep = Math.floor(Date.now() / 30000);
  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret, baseStep - 1)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const masterCookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const masterHeaders = { Cookie: masterCookie, 'X-CSRF-Token': verified.csrfToken };
  const recoveryCodes = [...(verified.recoveryCodes || [])];
  const nextStepUp = () => ({
    password: SYNTH_PASSWORD,
    code: recoveryCodes.shift() || generateTotp(setup.manualSecret, baseStep)
  });

  async function setAccessMode(mode) {
    const res = await fetch(`${server.baseUrl}/api/office`, {
      method: 'PATCH',
      headers: { ...masterHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessMode: mode, ...nextStepUp() })
    });
    assert.equal(res.status, 200, `PATCH /api/office -> ${res.status}: ${await res.clone().text()}`);
  }

  async function createAndLoginUser({ username, displayName, email, officeRoleId = 'associate', memberKind = 'lawyer' }) {
    const regRes = await postJson(`${server.baseUrl}/api/auth/register`, {
      username,
      displayName,
      email,
      password: SYNTH_PASSWORD,
      officeRoleId,
      memberKind
    }, masterHeaders);
    assert.equal(regRes.status, 200, `register ${username} falhou: ${regRes.status}`);
    const reg = await regRes.json();
    const vRes = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
      setupToken: reg.setupToken,
      skipMfa: true
    });
    assert.equal(vRes.status, 200, `register/verify ${username} falhou`);

    const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: masterCookie } });
    const memberUser = (await usersRes.json()).users.find(u => u.username === username);
    assert.ok(memberUser, `usuário ${username} não encontrado`);

    const approveRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: memberUser.id,
      status: 'active',
      ...nextStepUp()
    }, masterHeaders);
    assert.equal(approveRes.status, 200, `approve ${username} falhou: ${await approveRes.clone().text()}`);

    const roleRes = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(memberUser.id)}`, {
      method: 'PATCH',
      headers: { ...masterHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ officeRoleId, memberKind, ...nextStepUp() })
    });
    assert.equal(roleRes.status, 200, `role ${username} (${officeRoleId}) falhou: ${await roleRes.clone().text()}`);

    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username,
      password: SYNTH_PASSWORD
    });
    assert.equal(loginRes.status, 200, `login ${username} falhou`);
    const loginBody = await loginRes.json();
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    return {
      id: memberUser.id,
      username,
      cookie,
      csrf: loginBody.csrfToken,
      headers: { Cookie: cookie, 'X-CSRF-Token': loginBody.csrfToken }
    };
  }

  async function readState(user) {
    const res = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: user.cookie } });
    assert.equal(res.status, 200);
    return res.json();
  }

  async function saveState(user, state, revision) {
    const res = await postJson(`${server.baseUrl}/api/state`, { state, revision }, user.headers);
    return { status: res.status, body: await res.json() };
  }

  return {
    server,
    master: { cookie: masterCookie, headers: masterHeaders },
    setAccessMode,
    createAndLoginUser,
    readState,
    saveState
  };
}

function openSse(url, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Cookie: cookie, Accept: 'text/event-stream' } }, res => {
      if (res.statusCode !== 200) {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, close: () => req.destroy() }));
        return;
      }
      res.once('data', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          close: () => {
            res.destroy();
            req.destroy();
          }
        });
      });
    });
    req.on('error', reject);
  });
}

test('R16B-P1-01, P1-02, P1-03, P1-04, P2-01..P2-06, P3-03: suíte HTTP integrada de hardening R16', async t => {
  const ctx = await setupServerWithUsers(t);
  const { server, master, setAccessMode, createAndLoginUser, readState, saveState } = ctx;

  // R16B-P1-02: papel secretary oficial de fábrica no catálogo e via API
  assert.ok(OFFICE_ROLES.some(role => role.id === 'secretary'), 'OFFICE_ROLES deve incluir papel secretary');
  assert.equal(roleById('secretary')?.id, 'secretary');
  const rolesRes = await fetch(`${server.baseUrl}/api/office/roles`, { headers: { Cookie: master.cookie } });
  assert.equal(rolesRes.status, 200);
  const rolesPayload = await rolesRes.json();
  assert.ok(rolesPayload.roles.some(role => role.id === 'secretary' && role.isFactory !== false));

  const assoc1 = await createAndLoginUser({
    username: 'assoc1.r16',
    displayName: 'Advogada Associada 1',
    email: 'assoc1-r16@example.test',
    officeRoleId: 'associate',
    memberKind: 'lawyer'
  });
  const assoc2 = await createAndLoginUser({
    username: 'assoc2.r16',
    displayName: 'Advogada Associada 2',
    email: 'assoc2-r16@example.test',
    officeRoleId: 'associate',
    memberKind: 'lawyer'
  });
  const fin1 = await createAndLoginUser({
    username: 'fin1.r16',
    displayName: 'Analista Financeiro 1',
    email: 'fin1-r16@example.test',
    officeRoleId: 'finance',
    memberKind: 'staff'
  });
  const intern1 = await createAndLoginUser({
    username: 'intern1.r16',
    displayName: 'Estagiário 1',
    email: 'intern1-r16@example.test',
    officeRoleId: 'intern',
    memberKind: 'staff'
  });
  const sec1 = await createAndLoginUser({
    username: 'sec1.r16',
    displayName: 'Secretária 1',
    email: 'sec1-r16@example.test',
    officeRoleId: 'secretary',
    memberKind: 'staff'
  });

  // Seed inicial pelo master
  // Dia civil de Brasília, como o servidor lê os prazos. Em UTC, entre 21h e 0h o
  // "amanhã" cairia dois dias à frente e fora da janela de 48 horas do alerta.
  const brasiliaDay = offsetMs => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(Date.now() + offsetMs);
  const todayIso = brasiliaDay(0);
  const tomorrowIso = brasiliaDay(24 * 3600 * 1000);
  const initialEnv = await readState(master);
  const seedState = {
    ...emptyState(),
    ...(initialEnv.state || {}),
    settings: {
      ...(initialEnv.state?.settings || {}),
      aiClassifier: { enabled: true }
    },
    processes: [
      {
        id: 'proc-office-r16',
        number: '5000100-11.2026.8.21.0001',
        client: 'Cliente Escritório R16',
        scope: 'office',
        responsibleUserIds: [assoc1.id],
        feeAmount: 1000,
        expenses: [{ id: 'p-exp-1', description: 'Custas iniciais', amount: 150 }],
        feeInstallments: [{ id: 'p-inst-1', description: 'Parcela 1', amount: 500 }],
        receipts: [{ id: 'p-rec-1', description: 'Recibo 1', amount: 500 }]
      },
      {
        id: 'proc-secret-r16',
        number: '5000101-11.2026.8.21.0001',
        client: 'Cliente Sigiloso R16',
        scope: 'office',
        secrecy: true,
        responsibleUserIds: [assoc1.id]
      }
    ],
    contacts: [
      {
        id: 'contact-office-r16',
        name: 'Contato Escritório R16',
        scope: 'office',
        expenses: [{ id: 'c-exp-1', description: 'Diligência oficial', amount: 90 }],
        feeInstallments: [{ id: 'c-inst-1', description: 'Parcela contato', amount: 200 }],
        receipts: [{ id: 'c-rec-1', description: 'Recibo contato', amount: 200 }]
      }
    ],
    intimations: [
      {
        id: 'pub-office-r16',
        process: '5000100-11.2026.8.21.0001',
        scope: 'office',
        title: 'Publicação de escritório',
        publishedAt: todayIso,
        treatmentStatus: 'untreated'
      }
    ],
    officeExpenses: [
      { id: 'oe-1', description: 'Aluguel sintético', amount: 1200, status: 'pago', date: todayIso }
    ],
    tasks: [
      {
        id: 'task-secret-deadline-r16',
        title: 'Prazo processo sigiloso',
        processId: 'proc-secret-r16',
        process: '5000101-11.2026.8.21.0001',
        client: 'Cliente Sigiloso R16',
        deadline: tomorrowIso,
        status: 'aberta'
      }
    ]
  };
  const seeded = await saveState(master, seedState, initialEnv.revision);
  assert.equal(seeded.status, 200, JSON.stringify(seeded.body));

  // R16B-P1-02 (shadow): secretary não vê financeiro, publicações, nem arrays financeiros de processes/contacts; funnel-weekly zerado
  const secShadowState = await readState(sec1);
  assert.equal((secShadowState.state.officeExpenses || []).length, 0, 'secretary em shadow não vê officeExpenses');
  assert.equal((secShadowState.state.intimations || []).length, 0, 'secretary em shadow não vê intimations');
  const secProc = secShadowState.state.processes.find(p => p.id === 'proc-office-r16');
  assert.equal(secProc.feeAmount, undefined);
  assert.equal(secProc.expenses, undefined);
  assert.equal(secProc.feeInstallments, undefined);
  assert.equal(secProc.receipts, undefined);
  const secContact = secShadowState.state.contacts.find(c => c.id === 'contact-office-r16');
  assert.equal(secContact.expenses, undefined, 'secretary em shadow não vê contact.expenses');
  assert.equal(secContact.feeInstallments, undefined, 'secretary em shadow não vê contact.feeInstallments');
  assert.equal(secContact.receipts, undefined, 'secretary em shadow não vê contact.receipts');

  const secFunnelShadow = await (await fetch(`${server.baseUrl}/api/publications/funnel-weekly`, {
    headers: { Cookie: sec1.cookie }
  })).json();
  assert.equal(secFunnelShadow.current.received, 0);
  assert.deepEqual(secFunnelShadow.weeks, []);

  // R16B-P1-01 (shadow): assoc1 (sem finance.write) tenta alterar arrays financeiros de processes e contacts
  const assocShadowEnv = await readState(assoc1);
  const tamperedShadow = structuredClone(assocShadowEnv.state);
  tamperedShadow.processes[0].expenses.push({ id: 'p-exp-hack', description: 'Injetada', amount: 777 });
  tamperedShadow.processes[0].feeInstallments.push({ id: 'p-inst-hack', description: 'Injetada', amount: 777 });
  tamperedShadow.processes[0].receipts.push({ id: 'p-rec-hack', description: 'Injetada', amount: 777 });
  tamperedShadow.contacts[0].expenses.push({ id: 'c-exp-hack', description: 'Injetada', amount: 777 });
  tamperedShadow.contacts[0].feeInstallments.push({ id: 'c-inst-hack', description: 'Injetada', amount: 777 });
  tamperedShadow.contacts[0].receipts.push({ id: 'c-rec-hack', description: 'Injetada', amount: 777 });
  const assocShadowSave = await saveState(assoc1, tamperedShadow, assocShadowEnv.revision);
  assert.equal(assocShadowSave.status, 200);
  assert.ok((assocShadowSave.body.discardedCollections || []).includes('processes'), 'discardedCollections deve incluir processes');
  assert.ok((assocShadowSave.body.discardedCollections || []).includes('contacts'), 'discardedCollections deve incluir contacts');
  const afterShadowTamper = await readState(master);
  const procAfterShadow = afterShadowTamper.state.processes.find(p => p.id === 'proc-office-r16');
  const contactAfterShadow = afterShadowTamper.state.contacts.find(c => c.id === 'contact-office-r16');
  assert.equal(procAfterShadow.expenses.some(e => e.id === 'p-exp-hack'), false);
  assert.equal(procAfterShadow.feeInstallments.some(e => e.id === 'p-inst-hack'), false);
  assert.equal(procAfterShadow.receipts.some(e => e.id === 'p-rec-hack'), false);
  assert.equal(contactAfterShadow.expenses.some(e => e.id === 'c-exp-hack'), false);
  assert.equal(contactAfterShadow.feeInstallments.some(e => e.id === 'c-inst-hack'), false);
  assert.equal(contactAfterShadow.receipts.some(e => e.id === 'c-rec-hack'), false);

  // R16B-P1-03 (shadow): assoc1 cria contato privado + processo privado + lead vinculado via contactId + tarefa em processo privado
  const assocPrivEnv = await readState(assoc1);
  const withPrivate = structuredClone(assocPrivEnv.state);
  withPrivate.contacts.push({
    id: 'contact-priv-assoc1',
    name: 'Contato Privado Assoc1',
    scope: 'private',
    privateOwnerUserId: assoc1.id
  });
  withPrivate.processes.push({
    id: 'proc-priv-assoc1',
    number: '5000999-99.2026.8.21.0001',
    client: 'Cliente Privado Assoc1',
    scope: 'private',
    privateOwnerUserId: assoc1.id
  });
  withPrivate.leads.push({
    id: 'lead-linked-priv-contact',
    client: 'Interessado Ligado a Contato Privado',
    contactId: 'contact-priv-assoc1',
    serviceType: 'Consultoria privada',
    status: 'novo',
    estimatedFee: 8500,
    registeredAt: todayIso
  });
  withPrivate.tasks.push({
    id: 'task-on-priv-proc',
    title: 'Prazo em processo privado',
    processId: 'proc-priv-assoc1',
    process: '5000999-99.2026.8.21.0001',
    deadline: tomorrowIso,
    status: 'aberta'
  });
  const privSave = await saveState(assoc1, withPrivate, assocPrivEnv.revision);
  assert.equal(privSave.status, 200, JSON.stringify(privSave.body));

  // Em shadow: assoc1 vê o lead; master, fin1 e assoc2 NÃO veem o lead ligado a contato privado
  assert.ok((await readState(assoc1)).state.leads.some(l => l.id === 'lead-linked-priv-contact'));
  assert.equal((await readState(master)).state.leads.some(l => l.id === 'lead-linked-priv-contact'), false, 'master em shadow não vê lead de contato privado');
  assert.equal((await readState(fin1)).state.leads.some(l => l.id === 'lead-linked-priv-contact'), false, 'fin1 em shadow não vê lead de contato privado');
  assert.equal((await readState(assoc2)).state.leads.some(l => l.id === 'lead-linked-priv-contact'), false, 'assoc2 em shadow não vê lead de contato privado');

  // R16B-P1-04: verificar SQLite de notificações (checkDeadlines recebeu { processes })
  // Aguarda pequeno tick para o fire-and-forget de checkDeadlines concluir
  await new Promise(resolve => setTimeout(resolve, 250));
  const notifDbPath = path.join(server.dataDirectory, 'notifications.sqlite');
  const db = new DatabaseSync(notifDbPath, { open: true, readOnly: true });
  try {
    const deadlineEvents = db.prepare(`SELECT id, fingerprint, event_type FROM notification_events WHERE event_type = 'DEADLINE_CRITICAL'`).all();
    assert.equal(deadlineEvents.length, 1, 'deve registrar exatamente 1 DEADLINE_CRITICAL (processo sigiloso de escritório; processo privado suprimido)');
  } finally {
    db.close();
  }

  // Mudar para modo enforced e revalidar P1-01, P1-02, P1-03
  await setAccessMode('enforced');
  assert.equal((await readState(master)).state.leads.some(l => l.id === 'lead-linked-priv-contact'), false, 'master em enforced não vê lead de contato privado');
  assert.equal((await readState(fin1)).state.leads.some(l => l.id === 'lead-linked-priv-contact'), false, 'fin1 em enforced não vê lead de contato privado');
  assert.equal((await readState(assoc2)).state.leads.some(l => l.id === 'lead-linked-priv-contact'), false, 'assoc2 em enforced não vê lead de contato privado');

  const secFunnelEnforced = await (await fetch(`${server.baseUrl}/api/publications/funnel-weekly`, {
    headers: { Cookie: sec1.cookie }
  })).json();
  assert.equal(secFunnelEnforced.current.received, 0);
  assert.deepEqual(secFunnelEnforced.weeks, []);

  // R16B-P1-01 em enforced
  const assocEnfEnv = await readState(assoc1);
  const tamperedEnf = structuredClone(assocEnfEnv.state);
  const enfProc = tamperedEnf.processes.find(p => p.id === 'proc-office-r16');
  enfProc.expenses.push({ id: 'p-exp-hack-enf', description: 'Injetada enforced', amount: 333 });
  const assocEnfSave = await saveState(assoc1, tamperedEnf, assocEnfEnv.revision);
  assert.equal(assocEnfSave.status, 200);
  assert.ok((assocEnfSave.body.discardedCollections || []).includes('processes'));
  const masterAfterEnf = await readState(master);
  assert.equal(masterAfterEnf.state.processes.find(p => p.id === 'proc-office-r16').expenses.some(e => e.id === 'p-exp-hack-enf'), false);

  // R16B-P2-02: /api/ai-classifier/financial-suggestions e triage-financial exigem canManageFinance
  assert.equal((await fetch(`${server.baseUrl}/api/ai-classifier/financial-suggestions`, { headers: { Cookie: intern1.cookie } })).status, 403);
  assert.equal((await fetch(`${server.baseUrl}/api/ai-classifier/financial-suggestions`, { headers: { Cookie: assoc1.cookie } })).status, 403);
  assert.equal((await postJson(`${server.baseUrl}/api/ai-classifier/triage-financial`, { limit: 1 }, assoc1.headers)).status, 403);
  assert.equal((await fetch(`${server.baseUrl}/api/ai-classifier/financial-suggestions`, { headers: { Cookie: fin1.cookie } })).status, 200);
  assert.equal((await fetch(`${server.baseUrl}/api/ai-classifier/financial-suggestions`, { headers: { Cookie: master.cookie } })).status, 200);
  assert.equal((await postJson(`${server.baseUrl}/api/ai-classifier/triage-financial`, { limit: 1 }, master.headers)).status, 200);

  // R16B-P2-03 & P2-04: validação de esquema em financialEntries, processes/contacts financeiros e leads
  const valEnv = await readState(master);
  const badCases = [
    {
      name: 'financialEntries amount negativo',
      mutate: s => { s.financialEntries = [{ id: 'fe-neg', description: 'Neg', amount: -10, status: 'pendente' }]; }
    },
    {
      name: 'financialEntries data inválida 31/02/2025',
      mutate: s => { s.financialEntries = [{ id: 'fe-date', description: 'Data', amount: 10, date: '31/02/2025' }]; }
    },
    {
      name: 'financialEntries status inválido',
      mutate: s => { s.financialEntries = [{ id: 'fe-st', description: 'St', amount: 10, status: 'estado_invalido' }]; }
    },
    {
      name: 'financialEntries installments excessivo',
      mutate: s => { s.financialEntries = [{ id: 'fe-inst', description: 'Inst', amount: 10, installments: 999999 }]; }
    },
    {
      name: 'process feeAmount negativo',
      mutate: s => { s.processes[0].feeAmount = -500; }
    },
    {
      name: 'process feePercentage > 100',
      mutate: s => { s.processes[0].feePercentage = 150; }
    },
    {
      name: 'process expenses amount não numérico',
      mutate: s => { s.processes[0].expenses = [{ id: 'bad-e', amount: 'not-a-number' }]; }
    },
    {
      name: 'contact expenses amount negativo',
      mutate: s => { s.contacts[0].expenses = [{ id: 'bad-ce', amount: -1 }]; }
    },
    {
      name: 'lead status inválido',
      mutate: s => { s.leads = [{ id: 'l-bad-st', client: 'Teste', status: 'estagio_inexistente' }]; }
    },
    {
      name: 'lead estimatedFee negativo',
      mutate: s => { s.leads = [{ id: 'l-bad-fee', client: 'Teste', status: 'novo', estimatedFee: -100 }]; }
    },
    {
      name: 'lead registeredAt 31/02/2025',
      mutate: s => { s.leads = [{ id: 'l-bad-date', client: 'Teste', status: 'novo', registeredAt: '31/02/2025' }]; }
    },
    {
      name: 'lead client null',
      mutate: s => { s.leads = [{ id: 'l-bad-client', client: null, status: 'novo' }]; }
    }
  ];
  for (const testCase of badCases) {
    const candidate = structuredClone(valEnv.state);
    testCase.mutate(candidate);
    const res = await saveState(master, candidate, valEnv.revision);
    assert.equal(res.status, 400, `Esperava 400 para "${testCase.name}", obteve ${res.status}`);
  }

  // R16B-P2-05: POST /api/import/spreadsheet rejeita/descarta 31/02/2025 e negativos
  const csvContent = [
    'Processo;Cliente;Valor da Causa;Percentual;Tarefa;Data Limite',
    '5000555-55.2026.8.21.0001;Cliente Planilha;-500;-30;Prazo Planilha;31/02/2025'
  ].join('\n');
  const importRes = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
    filename: 'teste.csv',
    content: csvContent
  }, master.headers);
  assert.equal(importRes.status, 200);
  const imported = await importRes.json();
  assert.equal(imported.processes[0].economicValue, '', 'economicValue negativo deve ser descartado');
  assert.equal(imported.processes[0].feePercentage, '', 'feePercentage negativo deve ser descartado');
  assert.equal(imported.tasks[0].deadline, '', 'data 31/02/2025 deve virar string vazia');

  // R16B-P2-06: PATCH /api/documents/settings rejeita template >240, >10 placeholders e chaves aninhadas
  const docEnv = await readState(master);
  for (const badTemplate of [
    '{processo}'.repeat(30),
    '{processo}-'.repeat(11).slice(0, -1),
    '{{processo}}-{cliente}',
    '{processo}-{cliente'
  ]) {
    const docSetRes = await fetch(`${server.baseUrl}/api/documents/settings`, {
      method: 'PATCH',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ template: badTemplate, revision: docEnv.revision })
    });
    assert.equal(docSetRes.status, 400, `Esperava 400 para template "${badTemplate.slice(0, 30)}..."`);
  }
  const goodDocSetRes = await fetch(`${server.baseUrl}/api/documents/settings`, {
    method: 'PATCH',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ template: '{processo}-{cliente}', revision: docEnv.revision })
  });
  assert.equal(goodDocSetRes.status, 200);

  // R16B-P2-01: SSE /api/legal-intelligence/plans/:id/events limite de 3 conexões simultâneas por usuário
  const createPlanRes = await postJson(`${server.baseUrl}/api/legal-intelligence/plans`, {
    message: 'Analisar estratégia processual sintética para teste SSE',
    mode: 'office'
  }, master.headers);
  assert.equal(createPlanRes.status, 200, `createPlan falhou: ${await createPlanRes.clone().text()}`);
  const planId = (await createPlanRes.json()).plan.id;
  const sseUrl = `${server.baseUrl}/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`;
  const openedStreams = [];
  try {
    for (let i = 0; i < 3; i++) {
      const stream = await openSse(sseUrl, master.cookie);
      assert.equal(stream.status, 200, `Conexão SSE #${i + 1} deveria retornar 200`);
      openedStreams.push(stream);
    }
    const fourth = await openSse(sseUrl, master.cookie);
    assert.equal(fourth.status, 429, '4ª conexão SSE simultânea do mesmo usuário deve retornar 429');
    assert.equal(fourth.headers['retry-after'], '5', '429 deve incluir Retry-After: 5');

    // Fecha 1 stream e verifica que nova conexão volta a ser aceita
    openedStreams.pop().close();
    await new Promise(resolve => setTimeout(resolve, 100));
    const reopened = await openSse(sseUrl, master.cookie);
    assert.equal(reopened.status, 200, 'Após fechar uma conexão SSE, nova conexão deve retornar 200');
    openedStreams.push(reopened);
  } finally {
    for (const s of openedStreams) s.close();
  }

  // R16B-P3-03: POST /api/notifications/inbox/read não grava linhas fantasmas para IDs falsos ou alheios
  // Assoc1 conclui tarefa privada para gerar evento TASK_COMPLETED privado apenas para assoc1
  const beforeComplete = await readState(assoc1);
  const completedState = structuredClone(beforeComplete.state);
  const privTask = completedState.tasks.find(item => item.id === 'task-on-priv-proc');
  privTask.status = 'concluida';
  privTask.completedAt = new Date().toISOString();
  const compSave = await saveState(assoc1, completedState, beforeComplete.revision);
  assert.equal(compSave.status, 200);
  await new Promise(resolve => setTimeout(resolve, 250));

  const assoc1Inbox = await (await fetch(`${server.baseUrl}/api/notifications/inbox`, { headers: { Cookie: assoc1.cookie } })).json();
  assert.ok(assoc1Inbox.notifications.length >= 1, 'assoc1 deve ter notificação da sua tarefa privada');
  const assoc1EventId = assoc1Inbox.notifications[0].id;

  // assoc2 tenta marcar evento privado de assoc1 + IDs fictícios
  const phantomRes = await postJson(`${server.baseUrl}/api/notifications/inbox/read`, {
    eventIds: [assoc1EventId, 'fake-event-1', 'fake-event-2']
  }, assoc2.headers);
  assert.equal(phantomRes.status, 200);
  assert.equal((await phantomRes.json()).marked, 0, 'assoc2 não deve marcar evento alheio nem inexistente');

  const dbCheck = new DatabaseSync(notifDbPath, { open: true, readOnly: true });
  try {
    const assoc2Rows = dbCheck.prepare(`SELECT count(*) AS n FROM notification_reads WHERE user_id = ?`).get(assoc2.id).n;
    assert.equal(assoc2Rows, 0, 'zero linhas fantasmas gravadas para assoc2 em notification_reads');
  } finally {
    dbCheck.close();
  }

  // assoc1 marca o próprio evento legítimo -> marked: 1
  const legitReadRes = await postJson(`${server.baseUrl}/api/notifications/inbox/read`, {
    eventIds: [assoc1EventId, 'fake-event-ignored']
  }, assoc1.headers);
  assert.equal(legitReadRes.status, 200);
  assert.equal((await legitReadRes.json()).marked, 1, 'apenas o evento real da audiência de assoc1 deve ser marcado');
});

test('R16B-P1-01 (Senda Basic): financeBlockedByPlan bloqueia arrays financeiros de processes e contacts', async t => {
  const { master, readState, saveState } = await setupServerWithUsers(t, {
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '0',
      ATRIUM_TEST_MODE: '',
      NODE_ENV: 'production'
    }
  });
  const env0 = await readState(master);
  const candidate = {
    ...emptyState(),
    ...(env0.state || {}),
    processes: [{
      id: 'proc-basic-1',
      number: '5000777-77.2026.8.21.0001',
      client: 'Cliente Basic',
      feeAmount: 2000,
      expenses: [{ id: 'pe-basic', description: 'Despesa processo', amount: 100 }],
      feeInstallments: [{ id: 'pi-basic', description: 'Parcela processo', amount: 500 }],
      receipts: [{ id: 'pr-basic', description: 'Recibo processo', amount: 500 }]
    }],
    contacts: [{
      id: 'contact-basic-1',
      name: 'Contato Basic',
      expenses: [{ id: 'ce-basic', description: 'Despesa contato', amount: 80 }],
      feeInstallments: [{ id: 'ci-basic', description: 'Parcela contato', amount: 200 }],
      receipts: [{ id: 'cr-basic', description: 'Recibo contato', amount: 200 }]
    }]
  };
  const saved = await saveState(master, candidate, env0.revision);
  assert.equal(saved.status, 200);
  const after = await readState(master);
  const proc = after.state.processes.find(p => p.id === 'proc-basic-1');
  const contact = after.state.contacts.find(c => c.id === 'contact-basic-1');
  assert.equal(proc.feeAmount, undefined);
  assert.equal(proc.expenses, undefined);
  assert.equal(proc.feeInstallments, undefined);
  assert.equal(proc.receipts, undefined);
  assert.equal(contact.expenses, undefined);
  assert.equal(contact.feeInstallments, undefined);
  assert.equal(contact.receipts, undefined);
});

test('R16B unit contracts: roundCents, money>=0, secretary contacts, resolveDocumentName, FINANCE_WRITE_COLLECTIONS, parseDate, checkDeadlines call sites', async () => {
  // R16B-P3-01 & P2-03: roundCents e money() descartando negativos
  const portfolio = financePortfolio({
    processes: [
      { id: 'p1', responsible: 'Dra. Teste', feeAmount: 0.1, requisitionAmount: 0.1 },
      { id: 'p2', responsible: 'Dra. Teste', feeAmount: 0.2, requisitionAmount: 0.2 },
      { id: 'p3', responsible: 'Dra. Teste', feeAmount: -500, requisitionAmount: -100 }
    ]
  });
  assert.equal(portfolio.totals.fees, 0.3, '0.1 + 0.2 deve ser exatamente 0.3');
  assert.equal(portfolio.totals.requisitions, 0.3);

  // R16B-P1-01 unit: PROCESS_FINANCE_FIELDS, CONTACT_FINANCE_FIELDS, restore & secretary
  for (const field of ['expenses', 'receipts', 'feeInstallments']) {
    assert.ok(PROCESS_FINANCE_FIELDS.includes(field));
    assert.ok(CONTACT_FINANCE_FIELDS.includes(field));
  }
  const restoredProc = restoreProcessFinanceFields(
    [{ id: 'p1', expenses: [{ id: 'x', amount: 1 }] }],
    [{ id: 'p1', expenses: [] }]
  );
  assert.equal(restoredProc.changed, true);
  assert.deepEqual(restoredProc.processes[0].expenses, []);

  const restoredContact = restoreContactFinanceFields(
    [{ id: 'c1', expenses: [{ id: 'x', amount: 1 }] }],
    [{ id: 'c1', expenses: [] }]
  );
  assert.equal(restoredContact.changed, true);
  assert.deepEqual(restoredContact.contacts[0].expenses, []);

  const discarded = discardedFinanceCollections({
    submitted: { contacts: [{ id: 'c1', expenses: [{ id: 'x', amount: 1 }] }] },
    official: { contacts: [{ id: 'c1', expenses: [] }] }
  });
  assert.ok(discarded.includes('contacts'));

  const secUser = { id: 'u-sec', role: 'collaborator', officeRoleId: 'secretary', permissions: [] };
  assert.equal(isSecretaryWorkspaceRestricted(secUser), true);
  const redacted = filterSecretaryRestrictedState({
    contacts: [{ id: 'c1', name: 'A', expenses: [{ id: 'e1' }], receipts: [{ id: 'r1' }], feeInstallments: [{ id: 'f1' }] }]
  }, secUser);
  assert.equal(redacted.contacts[0].expenses, undefined);
  assert.equal(redacted.contacts[0].receipts, undefined);
  assert.equal(redacted.contacts[0].feeInstallments, undefined);

  const preserved = preserveSecretaryRestrictedCollections(
    { contacts: [{ id: 'c1', name: 'A', expenses: [{ id: 'e1', amount: 50 }] }] },
    { contacts: [{ id: 'c1', name: 'A Edit', expenses: [{ id: 'e-hack', amount: 999 }] }] },
    secUser
  );
  assert.deepEqual(preserved.contacts[0].expenses, [{ id: 'e1', amount: 50 }]);

  // R16B-P2-06 unit: resolveDocumentName
  assert.throws(() => resolveDocumentName({ template: '{processo}'.repeat(30), originalName: 'a.pdf' }), /240/);
  assert.throws(() => resolveDocumentName({ template: '{processo}-'.repeat(11), originalName: 'a.pdf' }), /10/);
  assert.throws(() => resolveDocumentName({ template: '{{processo}}-{cliente}', originalName: 'a.pdf' }), /chaves/i);

  // R16B-P3-02 unit: FINANCE_WRITE_COLLECTIONS em js/features/financial.js
  const financialSource = await readFile(new URL('../js/features/financial.js', import.meta.url), 'utf8');
  const match = financialSource.match(/const FINANCE_WRITE_COLLECTIONS = \[([^\]]+)\]/);
  assert.ok(match, 'FINANCE_WRITE_COLLECTIONS deve existir em js/features/financial.js');
  for (const col of ['officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules', 'processes', 'contacts']) {
    assert.ok(match[1].includes(`'${col}'`), `FINANCE_WRITE_COLLECTIONS deve incluir ${col}`);
  }

  // R16B-P3-04 unit: parseDate em financial-chart.js
  assert.equal(parseDate('31/02/2025'), null);
  assert.equal(parseDate('2025-02-31'), null);
  assert.ok(parseDate('28/02/2025') instanceof Date);
  assert.ok(parseDate('2025-02-28') instanceof Date);

  // R16B-P1-04 contract: todos os chamadores de checkDeadlines em server.mjs passam { processes }
  const serverSource = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  const calls = [...serverSource.matchAll(/\.checkDeadlines\(([^)]+)\)/g)].map(m => m[1]);
  assert.equal(calls.length, 3, 'server.mjs deve ter 3 chamadas a checkDeadlines');
  for (const args of calls) {
    assert.match(args, /\{\s*processes\s*:/, `checkDeadlines deve receber { processes }: ${args}`);
  }
  // Verificação direta de restricted: true e supressão de processo privado em checkDeadlines
  const memDb = new NotificationDatabase({ inMemory: true });
  try {
    const notifService = new NotificationService({ db: memDb });
    const now = new Date('2026-12-21T12:00:00-03:00');
    const resCheck = await notifService.checkDeadlines('ws-r16', [
      { id: 't-sec', title: 'Prazo Sigiloso', processId: 'p-sec', deadline: '2026-12-22', status: 'aberta' },
      { id: 't-priv', title: 'Prazo Privado', processId: 'p-priv', deadline: '2026-12-22', status: 'aberta' }
    ], {
      now,
      processes: [
        { id: 'p-sec', scope: 'office', secrecy: true },
        { id: 'p-priv', scope: 'private', privateOwnerUserId: 'u-1' }
      ]
    });
    assert.equal(resCheck.alerts, 1, 'checkDeadlines deve gerar apenas 1 alerta (suprimindo processo privado)');
    const recorded = memDb.getPendingEventsForDigest('ws-r16', ['DEADLINE_CRITICAL'], '');
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].payload.taskId, 't-sec');
    assert.equal(recorded[0].payload.restricted, true, 'processo secrecy: true deve propagar restricted: true');
  } finally {
    memDb.close();
  }
});
