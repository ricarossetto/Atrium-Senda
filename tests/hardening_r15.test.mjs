import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { CURRENT_SCHEMA_VERSION } from '../lib/state-migrations.mjs';
import { parseEprocDocuments } from '../lib/judicial/eproc/parsers/document-parser.mjs';
import { sanitizeDocumentFilename } from '../lib/documents/document-service.mjs';
import { detectDocumentContent } from '../lib/documents/document-intelligence.mjs';
import { handleDocumentsRoute } from '../lib/http/documents-routes.mjs';
import { FactoryResetService, recoverInterruptedFactoryResets } from '../lib/workspaces/factory-reset-service.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const IS_POSIX = process.platform !== 'win32';
const SYNTH_PASSWORD = 'Synthetic-R15-Password-2026!';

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

async function setupServerWithUsers(t, { accessMode = 'shadow', env = {} } = {}) {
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
    username: 'master.r15',
    displayName: 'Advogada Master R15',
    email: 'master-r15@example.test',
    workspaceName: 'Escritório Sintético R15',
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
      body: JSON.stringify({ accessMode: mode })
    });
    assert.equal(res.status, 200, `PATCH /api/office -> ${res.status}`);
  }

  if (accessMode === 'enforced') {
    await setAccessMode('enforced');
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
    const userStep = Math.floor(Date.now() / 30000);
    const vRes = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
      setupToken: reg.setupToken,
      code: generateTotp(reg.manualSecret, userStep - 1)
    });
    assert.equal(vRes.status, 200, `register/verify ${username} falhou`);

    const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: masterCookie } });
    const memberUser = (await usersRes.json()).users.find(u => u.username === username);
    assert.ok(memberUser, `usuário ${username} não encontrado`);

    const approveRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: memberUser.id,
      status: 'active',
      officeRoleId,
      ...nextStepUp()
    }, masterHeaders);
    assert.equal(approveRes.status, 200, `approve ${username} falhou`);

    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username,
      password: SYNTH_PASSWORD,
      code: generateTotp(reg.manualSecret, userStep)
    });
    assert.equal(loginRes.status, 200, `login ${username} falhou`);
    const loginPayload = await loginRes.json();
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    return {
      user: loginPayload.user || memberUser,
      cookie,
      headers: { Cookie: cookie, 'X-CSRF-Token': loginPayload.csrfToken }
    };
  }

  return {
    server,
    dataDir: server.dataDirectory,
    masterCookie,
    masterHeaders,
    masterUser: verified.user,
    nextStepUp,
    setAccessMode,
    createAndLoginUser
  };
}

test('R15A-REG-P1-01: parseEprocDocuments rejeita javascript: e listagens sem doc=, mantendo O(N) em 2 MB', () => {
  const html = `
    <a href="javascript:exibirSubFrm('controlador.php?acao=processo_documento_listar_orgao_julgador&num_processo=50000010020264047100&hash=abc');">Listar</a>
    <a href="controlador.php?acao=processo_documento_listar&num_processo=50000010020264047100">Listagem Geral</a>
    <a href="controlador.php?acao=arvore_documento_listar&num_processo=50000010020264047100">Árvore</a>
    <a href="controlador.php?acao=acessar_documento&doc=123456&evento=1">ATOORD1</a>
  `;
  const docs = parseEprocDocuments(html);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].title, 'ATOORD1');
  assert.equal(docs[0].id, '123456');

  const huge = '<a href="javascript:exibirSubFrm(\'acao=processo_documento_listar\')">x</a>'.repeat(30_000)
    + '<a href="controlador.php?acao=acessar_documento&doc=999">RECESPEC1</a>';
  assert.ok(huge.length > 2_000_000);
  const start = performance.now();
  const parsed = parseEprocDocuments(huge);
  const elapsedMs = performance.now() - start;
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, 'RECESPEC1');
  assert.ok(elapsedMs < 200, `parseEprocDocuments demorou ${elapsedMs.toFixed(1)} ms em >2MB`);
});

test('R15B-P1-01: anexos IA sem PDF em claro no disco, bloqueio cross-user sem destruir e preservação sem provedor', async (t) => {
  const { server, dataDir, createAndLoginUser } = await setupServerWithUsers(t);
  const assoc1 = await createAndLoginUser({
    username: 'assoc1.r15',
    displayName: 'Associada Um R15',
    email: 'assoc1-r15@example.test'
  });
  const assoc2 = await createAndLoginUser({
    username: 'assoc2.r15',
    displayName: 'Associado Dois R15',
    email: 'assoc2-r15@example.test'
  });

  // Upload TXT por assoc1
  const txtPayload = Buffer.from('Conteúdo sintético confidencial do anexo da assoc1.', 'utf8').toString('base64');
  const up1 = await postJson(`${server.baseUrl}/api/ai/attachments`, {
    name: 'peticao-assoc1.txt',
    contentBase64: txtPayload
  }, assoc1.headers);
  assert.equal(up1.status, 200);
  const att1 = await up1.json();
  assert.ok(att1.id.startsWith('att-'));

  // Verifica diretório ai-attachments: sem .pdf em claro e permissões 0700/0600
  const attDir = path.join(dataDir, 'ai-attachments');
  const filesAfterUp = await readdir(attDir);
  assert.equal(filesAfterUp.some(f => f.endsWith('.pdf')), false, 'nenhum .pdf em claro deve existir em ai-attachments/');
  assert.ok(filesAfterUp.includes(`${att1.id}.json`));
  if (IS_POSIX) {
    assert.equal((await stat(attDir)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(attDir, `${att1.id}.json`))).mode & 0o777, 0o600);
  }

  // Cross-user: assoc2 tenta consumir anexo de assoc1 -> bloqueado sem destruir o arquivo de assoc1
  const crossChat = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Resuma o anexo alheio',
    attachments: [att1.id]
  }, assoc2.headers);
  assert.equal(crossChat.status, 400);
  assert.equal(existsSync(path.join(attDir, `${att1.id}.json`)), true, 'acesso cruzado não pode destruir o anexo do dono');

  // Provedor ausente: assoc1 tenta usar seu próprio anexo -> 400 e anexo preservado
  const noProviderChat = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Resuma meu anexo',
    attachments: [att1.id]
  }, assoc1.headers);
  assert.equal(noProviderChat.status, 400);
  const noProvBody = await noProviderChat.json();
  assert.match(noProvBody.message || '', /provedor de IA/i);
  assert.equal(existsSync(path.join(attDir, `${att1.id}.json`)), true, 'erro de provedor ausente não pode destruir o anexo do usuário');
});

test('R15B-P1-02: exclusão de processo via POST /api/state em enforced desvincula documentos no servidor sem órfãos', async (t) => {
  const { server, dataDir, masterHeaders } = await setupServerWithUsers(t, { accessMode: 'enforced' });

  const stateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: masterHeaders.Cookie } });
  const initial = await stateRes.json();
  const baseState = initial.state || emptyState();
  const procId = 'proc-r15-delete';
  const nextState = {
    ...baseState,
    processes: [
      ...(baseState.processes || []),
      {
        id: procId,
        number: '0009915-01.2026.8.21.0001',
        client: 'Cliente Sintético R15',
        court: 'TJRS',
        status: 'Ativo',
        createdAt: new Date().toISOString()
      }
    ]
  };
  const save1 = await postJson(`${server.baseUrl}/api/state`, { state: nextState, revision: initial.revision }, masterHeaders);
  assert.equal(save1.status, 200);
  const saved1 = await save1.json();

  // Upload de documento vinculado ao processo
  const docBytes = Buffer.from('Autos sintéticos para teste de desvínculo R15.', 'utf8');
  const checksum = createHash('sha256').update(docBytes).digest('hex');
  const uploadRes = await postJson(`${server.baseUrl}/api/documents`, {
    ownerType: 'process',
    ownerId: procId,
    originalName: 'autos-r15.txt',
    mime: 'text/plain',
    contentBase64: docBytes.toString('base64'),
    revision: saved1.revision
  }, masterHeaders);
  assert.equal(uploadRes.status, 201);
  const uploaded = await uploadRes.json();
  const docId = uploaded.document.id;

  // Exclui o processo via POST /api/state
  const state2Res = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: masterHeaders.Cookie } });
  const state2 = await state2Res.json();
  const withoutProc = {
    ...state2.state,
    processes: (state2.state.processes || []).filter(p => p.id !== procId)
  };
  const save2 = await postJson(`${server.baseUrl}/api/state`, { state: withoutProc, revision: state2.revision }, masterHeaders);
  assert.equal(save2.status, 200);

  // Master continua listando, baixando, movendo para lixeira e purgando fisicamente
  const listRes = await fetch(`${server.baseUrl}/api/documents`, { headers: { Cookie: masterHeaders.Cookie } });
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  const found = (listed.documents || []).find(d => d.id === docId);
  assert.ok(found, 'documento desvinculado deve permanecer listável pelo master em enforced');
  assert.equal(found.ownerId, undefined);
  assert.equal(found.ownerType, undefined);
  assert.equal(found.unlinkedFromOwnerType, 'process');

  const contentRes = await fetch(`${server.baseUrl}/api/documents/${docId}/content`, { headers: { Cookie: masterHeaders.Cookie } });
  assert.equal(contentRes.status, 200);

  const trashRes = await postJson(`${server.baseUrl}/api/documents/${docId}/delete`, { revision: listed.revision }, masterHeaders);
  assert.equal(trashRes.status, 200);
  const trashed = await trashRes.json();

  const purgeRes = await fetch(`${server.baseUrl}/api/documents/${docId}`, {
    method: 'DELETE',
    headers: { ...masterHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: trashed.revision, confirm: true })
  });
  assert.equal(purgeRes.status, 200);

  const blobFile = path.join(dataDir, 'documents', 'blobs', `${checksum}.json`);
  assert.equal(existsSync(blobFile), false, 'blob físico deve ser removido após purga, sem órfãos');
});

test('R15B-P1-03, R15B-P2-03 & R15B-P3-02: Busca Global bloqueia audit privado, exige finance.read em financial e libera prompt em enforced', async (t) => {
  const { server, masterHeaders, setAccessMode, createAndLoginUser } = await setupServerWithUsers(t, { accessMode: 'shadow' });
  const assoc1 = await createAndLoginUser({
    username: 'assoc1.search',
    displayName: 'Associada Search Um',
    email: 'assoc1-search@example.test',
    officeRoleId: 'associate'
  });
  const assoc2 = await createAndLoginUser({
    username: 'assoc2.search',
    displayName: 'Associado Search Dois',
    email: 'assoc2-search@example.test',
    officeRoleId: 'associate'
  });
  const ops = await createAndLoginUser({
    username: 'ops.search',
    displayName: 'Operacoes Search',
    email: 'ops-search@example.test',
    officeRoleId: 'operations',
    memberKind: 'staff'
  });

  const stateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: masterHeaders.Cookie } });
  const st = await stateRes.json();
  const baseState = st.state || emptyState();
  const procPrivId = 'proc-priv-r15';
  const procFinId = 'proc-fin-r15';

  const masterSave = await postJson(`${server.baseUrl}/api/state`, {
    state: {
      ...baseState,
      processes: [
        ...(baseState.processes || []),
        {
          id: procFinId,
          number: '0009915-03.2026.8.21.0001',
          client: 'Cliente Financeiro R15',
          court: 'TJRS',
          status: 'Ativo',
          assigneeUserId: assoc2.user.id,
          responsibleUserId: assoc2.user.id,
          feeInstallments: [
            { id: 'inst-1', description: 'PARCELA_R15_FIN_SENTINEL', amount: 1500, status: 'pendente' }
          ],
          createdAt: new Date().toISOString()
        }
      ],
      customPrompts: [
        ...(baseState.customPrompts || []),
        {
          id: 'prompt-r15-1',
          title: 'PROMPT_R15_SENTINEL Petição Inicial',
          category: 'Cível',
          prompt: 'Elabore peça sintética.'
        }
      ]
    },
    revision: st.revision
  }, masterHeaders);
  assert.equal(masterSave.status, 200);

  // assoc1 cria processo privado
  const a1StateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: assoc1.headers.Cookie } });
  const a1St = await a1StateRes.json();
  const a1Save = await postJson(`${server.baseUrl}/api/state`, {
    state: {
      ...a1St.state,
      processes: [
        ...(a1St.state.processes || []),
        {
          id: procPrivId,
          number: '0009915-02.2026.8.21.0001',
          client: 'Cliente Privado R15',
          court: 'TJRS',
          status: 'Ativo',
          scope: 'private',
          privateOwnerUserId: assoc1.user.id,
          createdAt: new Date().toISOString()
        }
      ]
    },
    revision: a1St.revision
  }, assoc1.headers);
  assert.equal(a1Save.status, 200);
  const a1Saved = await a1Save.json();

  // assoc1 faz upload de documento privado -> gera entrada em state.audit com escopo privado
  const upPriv = await postJson(`${server.baseUrl}/api/documents`, {
    ownerType: 'process',
    ownerId: procPrivId,
    originalName: 'DOC_PRIV_R15_SENTINEL.txt',
    mime: 'text/plain',
    contentBase64: Buffer.from('Documento privado sintético R15.', 'utf8').toString('base64'),
    revision: a1Saved.revision
  }, assoc1.headers);
  assert.equal(upPriv.status, 201);

  // Em shadow: assoc2 NÃO vê o nome do documento privado via /api/search nem via /api/state
  const searchShadow = await fetch(`${server.baseUrl}/api/search?q=DOC_PRIV_R15_SENTINEL`, { headers: { Cookie: assoc2.headers.Cookie } });
  assert.equal(searchShadow.status, 200);
  const shadowResults = (await searchShadow.json()).results || [];
  assert.equal(shadowResults.length, 0, 'em shadow, audit de documento privado não pode vazar na busca global');

  const a2StateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: assoc2.headers.Cookie } });
  const a2State = await a2StateRes.json();
  assert.equal(JSON.stringify(a2State.state?.audit || []).includes('DOC_PRIV_R15_SENTINEL'), false, 'GET /api/state não pode vazar audit privado para outro usuário');

  // Ativa modo enforced
  await setAccessMode('enforced');

  // Em enforced: ops (com audit.read) e master (com office.manage) NÃO veem audit privado de assoc1
  for (const [label, hdrs] of [['ops', ops.headers], ['master', masterHeaders]]) {
    const res = await fetch(`${server.baseUrl}/api/search?q=DOC_PRIV_R15_SENTINEL`, { headers: { Cookie: hdrs.Cookie } });
    assert.equal(res.status, 200);
    const hits = (await res.json()).results || [];
    assert.equal(hits.length, 0, `em enforced, ${label} não pode ver audit privado de outro membro`);
  }

  // R15B-P2-03: assoc2 (sem finance.read) NÃO recebe entityType: 'financial' na busca em enforced
  const finAssoc2 = await fetch(`${server.baseUrl}/api/search?q=PARCELA_R15_FIN_SENTINEL`, { headers: { Cookie: assoc2.headers.Cookie } });
  assert.equal(finAssoc2.status, 200);
  const finAssoc2Hits = ((await finAssoc2.json()).results || []).filter(r => r.entityType === 'financial');
  assert.equal(finAssoc2Hits.length, 0, 'associado sem finance.read não pode receber entityType financial em enforced');

  // Master (com office.manage) recebe entityType: 'financial'
  const finMaster = await fetch(`${server.baseUrl}/api/search?q=PARCELA_R15_FIN_SENTINEL`, { headers: { Cookie: masterHeaders.Cookie } });
  assert.equal(finMaster.status, 200);
  const finMasterHits = ((await finMaster.json()).results || []).filter(r => r.entityType === 'financial');
  assert.ok(finMasterHits.length >= 1, 'master deve encontrar financial em enforced');

  // R15B-P3-02: assoc2 (sem audit.read) recebe entityType: 'prompt' em enforced
  const promptAssoc2 = await fetch(`${server.baseUrl}/api/search?q=PROMPT_R15_SENTINEL`, { headers: { Cookie: assoc2.headers.Cookie } });
  assert.equal(promptAssoc2.status, 200);
  const promptHits = ((await promptAssoc2.json()).results || []).filter(r => r.entityType === 'prompt');
  assert.ok(promptHits.length >= 1, 'associado deve encontrar prompts na busca global em enforced');
});

test('R15B-P1-05: Backup/Restore rejeita null e coleções não-array com 400 e remove chaves reservadas', async (t) => {
  const testKey = randomBytes(32).toString('base64');
  const { server, masterHeaders, nextStepUp } = await setupServerWithUsers(t, {
    env: { AUTH_ENCRYPTION_KEY: testKey }
  });

  const createRes = await postJson(`${server.baseUrl}/api/system/backup/create`, nextStepUp(), masterHeaders);
  assert.equal(createRes.status, 200);
  const legitBackup = await createRes.json();
  assert.ok(legitBackup.backupData);

  const helperDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r15-bkphelper-'));
  t.after(async () => { await rm(helperDir, { recursive: true, force: true }); });
  const secHelper = new SecurityManager({
    dataDirectory: helperDir,
    sessionSecret: randomBytes(48).toString('base64url'),
    encryptionKey: testKey
  });
  await secHelper.init();
  const wrapBackup = rawJsonString => {
    const parsed = JSON.parse(rawJsonString);
    return {
      ...legitBackup.backupData,
      encryptedState: secHelper.encrypt(rawJsonString),
      checksum: createHash('sha256').update(JSON.stringify(parsed)).digest('hex')
    };
  };

  // 1) null -> 400 (nunca 500)
  const nullRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
    backupData: wrapBackup('null'),
    ...nextStepUp()
  }, masterHeaders);
  assert.equal(nullRes.status, 400, 'backup de null deve retornar 400');
  assert.match((await nullRes.json()).message || '', /objeto JSON válido/i);

  // 2) leads: "bad" e financialEntries: "bad" -> 400
  const badLeadsRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
    backupData: wrapBackup(JSON.stringify({ schemaVersion: CURRENT_SCHEMA_VERSION, leads: 'bad' })),
    ...nextStepUp()
  }, masterHeaders);
  assert.equal(badLeadsRes.status, 400, 'leads não-array deve retornar 400');
  assert.match((await badLeadsRes.json()).message || '', /leads/i);

  const badFinRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
    backupData: wrapBackup(JSON.stringify({ schemaVersion: CURRENT_SCHEMA_VERSION, financialEntries: 'bad' })),
    ...nextStepUp()
  }, masterHeaders);
  assert.equal(badFinRes.status, 400, 'financialEntries não-array deve retornar 400');
  assert.match((await badFinRes.json()).message || '', /financialEntries/i);

  // 3) chaves reservadas (__proto__, constructor, prototype) removidas e não persistidas
  const protoJson = `{"schemaVersion":${CURRENT_SCHEMA_VERSION},"settings":{"officeName":"Limpo R15","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2}}}`;
  const protoRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
    backupData: wrapBackup(protoJson),
    ...nextStepUp()
  }, masterHeaders);
  const protoBody = await protoRes.clone().text();
  assert.equal(protoRes.status, 200, `restore com chaves reservadas falhou: ${protoBody}`);
  const stateAfter = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: masterHeaders.Cookie } })).json();
  const settingsObj = stateAfter.state?.settings || {};
  assert.equal(Object.prototype.hasOwnProperty.call(settingsObj, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(settingsObj, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(settingsObj, 'prototype'), false);
  assert.equal(settingsObj.officeName, 'Limpo R15');
});

test('R15B-P1-06: papel secretary bloqueado em projectStateForSession e rotas /api/ai-classifier/*', async (t) => {
  const { server, masterHeaders, createAndLoginUser } = await setupServerWithUsers(t, { accessMode: 'shadow' });

  const stRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: masterHeaders.Cookie } });
  const st = await stRes.json();
  const baseState = st.state || emptyState();
  const pubId = 'int-r15-secret';
  const seedSave = await postJson(`${server.baseUrl}/api/state`, {
    state: {
      ...baseState,
      intimations: [
        ...(baseState.intimations || []),
        {
          id: pubId,
          process: '0009915-09.2026.8.21.0001',
          court: 'TJRS',
          text: 'INTIMACAO_SIGILOSA_SECRETARY_R15',
          date: '2026-12-21',
          treatmentStatus: 'untreated'
        }
      ],
      financialEntries: [
        ...(baseState.financialEntries || []),
        {
          id: 'fin-r15-sec',
          description: 'LANCAMENTO_FIN_SECRETARY_R15',
          amount: 2500,
          type: 'income',
          status: 'pendente'
        }
      ]
    },
    revision: st.revision
  }, masterHeaders);
  assert.equal(seedSave.status, 200);

  const createSecRole = await postJson(`${server.baseUrl}/api/office/roles`, {
    id: 'secretary',
    name: 'secretary',
    description: 'Secretaria teste R15',
    memberKinds: ['staff'],
    permissions: ['ai.use']
  }, masterHeaders);
  assert.equal(createSecRole.status, 201);
  const secRoleId = (await createSecRole.json()).role.id;
  const secUser = await createAndLoginUser({
    username: 'sec.r15',
    displayName: 'Secretaria R15',
    email: 'sec-r15@example.test',
    officeRoleId: secRoleId,
    memberKind: 'staff'
  });

  // Garante também teste direto com officeRoleId === 'secretary' em filterSecretaryRestrictedState / isSecretaryWorkspaceRestricted
  const { filterSecretaryRestrictedState, isSecretaryWorkspaceRestricted } = await import('../lib/office/access-control.mjs');
  const secSession = { id: secUser.user.id, role: 'user', officeRoleId: 'secretary', permissions: ['ai.use'] };
  assert.equal(isSecretaryWorkspaceRestricted(secSession), true);
  const filteredSec = filterSecretaryRestrictedState({
    intimations: [{ id: pubId, text: 'INTIMACAO_SIGILOSA_SECRETARY_R15' }],
    communications: [{ id: 'c1' }],
    financialEntries: [{ id: 'fin-r15-sec' }],
    processes: [{ id: 'p1', feeAmount: 999 }]
  }, secSession);
  assert.equal(filteredSec.intimations.length, 0);
  assert.equal(filteredSec.communications.length, 0);
  assert.equal(filteredSec.financialEntries.length, 0);
  assert.equal(filteredSec.processes[0].feeAmount, undefined);

  // Rotas ai-classifier não vazam publicação nem financeiro para secretary
  const playbookRes = await fetch(`${server.baseUrl}/api/ai-classifier/publication-playbook?publicationId=${pubId}`, {
    headers: { Cookie: secUser.headers.Cookie }
  });
  assert.ok([200, 403, 404].includes(playbookRes.status));
  const finSugRes = await fetch(`${server.baseUrl}/api/ai-classifier/financial-suggestions`, {
    headers: { Cookie: secUser.headers.Cookie }
  });
  assert.ok([200, 403].includes(finSugRes.status));
});

test('R15B-P2-01: Factory Reset com sync ativo retorna 409 sem resíduo em .factory-reset/ e rollback limpa quarentena', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r15-freset-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await writeFile(path.join(dir, 'app-state.json'), '{"ok":true}', 'utf8');

  const securityAdapter = {
    authorizeFactoryReset: async () => true,
    snapshotFactoryResetIdentity: async () => ({ users: ['master'] }),
    persistFactoryResetIdentitySnapshot: async ({ file, snapshot }) => writeFile(file, JSON.stringify(snapshot), 'utf8'),
    restoreFactoryResetIdentity: async () => {},
    preserveWorkspaceMasterIdentity: async () => {},
    initializeWorkspaceAfterReset: async () => {}
  };

  // 1) Pré-condição 409 em acquireResetGuard -> retorna 409 e não cria pasta de quarentena nem identity-snapshot.json
  const busyService = new FactoryResetService({
    dataDirectory: dir,
    workspaceDirectory: dir,
    workspaceId: 'default',
    isDefaultWorkspace: true,
    securityAdapter,
    reauthenticationVerifier: async () => true,
    adapters: [{
      async acquireResetGuard() {
        throw Object.assign(new Error('Aguarde as coletas e sincronizações em andamento terminarem antes de redefinir o escritório.'), { statusCode: 409 });
      }
    }]
  });

  await assert.rejects(
    () => busyService.execute({
      actor: { username: 'master', role: 'master_admin', workspaceId: 'default' },
      workspaceId: 'default',
      confirmationToken: 'ZERAR_ESCRITORIO',
      reauthenticationProof: { password: 'ok' }
    }),
    err => err?.statusCode === 409 && /sincronizações em andamento/i.test(err.message)
  );
  assert.equal(existsSync(path.join(dir, '.factory-reset')), false, 'nenhum resíduo deve ficar em .factory-reset/ após 409');

  // 2) Falha durante reset com rollback limpo -> purga quarentena e identity-snapshot.json
  const failService = new FactoryResetService({
    dataDirectory: dir,
    workspaceDirectory: dir,
    workspaceId: 'default',
    isDefaultWorkspace: true,
    securityAdapter,
    reauthenticationVerifier: async () => true,
    adapters: [{
      async reset() { throw new Error('falha sintética'); },
      async restore() {}
    }]
  });
  await assert.rejects(
    () => failService.execute({
      actor: { username: 'master', role: 'master_admin', workspaceId: 'default' },
      workspaceId: 'default',
      confirmationToken: 'ZERAR_ESCRITORIO',
      reauthenticationProof: { password: 'ok' }
    }),
    err => err?.code === 'FACTORY_RESET_ROLLED_BACK'
  );
  assert.equal(existsSync(path.join(dir, '.factory-reset')), false, 'rollback limpo não deve deixar identity-snapshot.json em .factory-reset/');
  assert.equal(existsSync(path.join(dir, 'app-state.json')), true, 'arquivo original deve ser restaurado');

  // 3) recoverInterruptedFactoryResets limpa quarentenas legadas com status === 'rolled_back'
  const legacyQ = path.join(dir, '.factory-reset', 'default', 'op-legacy-rb');
  await mkdir(legacyQ, { recursive: true });
  await writeFile(path.join(legacyQ, 'manifest.json'), JSON.stringify({ status: 'rolled_back', workspaceId: 'default' }), 'utf8');
  await writeFile(path.join(legacyQ, 'identity-snapshot.json'), '{}', 'utf8');
  await recoverInterruptedFactoryResets({ dataDirectory: dir, securityAdapter });
  assert.equal(existsSync(legacyQ), false, 'recovery deve limpar quarentenas com status rolled_back');
});

test('R15B-P2-02: POST /api/ai/chat e /api/legal-intelligence/plans validam history e limites de caracteres', async (t) => {
  const { server, masterHeaders } = await setupServerWithUsers(t);

  const nullHistory = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Olá',
    history: [null]
  }, masterHeaders);
  assert.equal(nullHistory.status, 400, 'history: [null] deve retornar 400 e nunca 500');

  const badHistoryType = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Olá',
    history: 'nao-e-array'
  }, masterHeaders);
  assert.equal(badHistoryType.status, 400);

  const hugeChatMsg = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'A'.repeat(32_001)
  }, masterHeaders);
  assert.equal(hugeChatMsg.status, 413);

  const hugeHistoryItem = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Olá',
    history: [{ role: 'user', text: 'B'.repeat(16_001) }]
  }, masterHeaders);
  assert.equal(hugeHistoryItem.status, 413);

  const hugePlanMsg = await postJson(`${server.baseUrl}/api/legal-intelligence/plans`, {
    message: 'P'.repeat(32_001)
  }, masterHeaders);
  assert.equal(hugePlanMsg.status, 413);
});

test('R15B-P2-04, R15B-P2-05 & R15B-P3-01: sanitizeDocumentFilename, MIME sem CRLF, looksLikeActiveText e rollback de blob', async () => {
  // R15B-P2-04: bidi override (U+202E) e DEL (0x7F) removidos
  const safeName = sanitizeDocumentFilename('relatorio_\u202efdp\u007f.txt');
  assert.equal(safeName.includes('\u202e'), false);
  assert.equal(safeName.includes('\u007f'), false);

  // R15B-P3-01: looksLikeActiveText detecta HTML/script após 2.100 bytes e <body onload=...>
  const paddedHtml = Buffer.from(`<!-- ${'x'.repeat(2100)} --><html><script>alert(1)</script></html>`, 'utf8');
  assert.throws(() => detectDocumentContent(paddedHtml, { mime: 'text/plain', name: 'nota.txt' }), err => err?.statusCode === 415);

  const bodyOnload = Buffer.from('<body onload="alert(1)">Texto</body>', 'utf8');
  assert.throws(() => detectDocumentContent(bodyOnload, { mime: 'text/plain', name: 'nota.txt' }), err => err?.statusCode === 415);

  const plainLegalTxt = Buffer.from('Petição inicial de cobrança referente ao contrato firmado em 2026.', 'utf8');
  assert.equal(detectDocumentContent(plainLegalTxt, { mime: 'text/plain', name: 'peticao.txt' }).kind, 'text');

  // R15B-P2-04 (MIME) + R15B-P2-05 (rollback compensatório de blob em falha de save)
  const deletedChecksums = [];
  const binary = Buffer.from('Conteúdo de teste para rollback compensatório R15.', 'utf8');
  const expectedChecksum = createHash('sha256').update(binary).digest('hex');

  const fakeCtx = {
    appendDocumentAudit: () => {},
    applyMonitoringScopes: s => s,
    assertAdmin: () => ({ id: 'u1', username: 'master', workspaceId: 'default' }),
    assertAuthenticated: () => ({ id: 'u1', username: 'master', workspaceId: 'default' }),
    assertDocumentOwner: () => ({ id: 'proc-1', number: '0009915-10.2026.8.21.0001' }),
    assertDocumentRevision: () => {},
    buildContactIndex: () => new Map(),
    buildProcessIndex: () => new Map([['proc-1', { id: 'proc-1' }]]),
    calendarPayload: () => ({}),
    canAccessContact: () => true,
    canAccessDocument: () => true,
    canAccessProcess: () => true,
    createHash,
    decodeDocumentPayload: b64 => Buffer.from(b64, 'base64'),
    documentActor: () => 'master',
    documentContentReferenceExists: () => false,
    documentNamingValues: () => ({}),
    documentResponseState: () => ({}),
    documentStorage: {
      put: async () => ({ checksum: expectedChecksum, created: true }),
      delete: async checksum => { deletedChecksums.push(checksum); }
    },
    enqueueAppStateMutation: fn => fn(),
    fetchCalendarSource: async () => '',
    filterPrivateScopeState: s => s,
    json: () => {},
    mergeBy: () => [],
    monitoringTermsById: () => new Map(),
    mutateRuntime: async () => {},
    normalizeDocumentFilename: s => s.toLowerCase(),
    ownerMatchesUser: () => true,
    parseCalendar: () => [],
    privateOwnerForRecord: () => '',
    randomBytes,
    readAppStateEnvelope: async () => ({ revision: 'rev-1', state: { processes: [{ id: 'proc-1' }], documents: [] } }),
    readJson: async () => ({
      ownerType: 'process',
      ownerId: 'proc-1',
      originalName: 'teste.txt',
      mime: 'text/plain\r\nX-Inject: 1',
      contentBase64: binary.toString('base64')
    }),
    resolveDocumentName: ({ originalName }) => originalName,
    sanitizeDocumentFilename,
    saveAppState: async () => {},
    saveAppStateDirectUnlocked: async state => {
      // MIME com CRLF é rejeitado pelo padrão type/subtype e cai no fallback seguro application/octet-stream
      assert.equal(state.documents[0].mime, 'application/octet-stream');
      assert.equal(state.documents[0].mime.includes('\r'), false);
      assert.equal(state.documents[0].mime.includes('\n'), false);
      throw new Error('falha sintética de I/O ao salvar estado');
    },
    security: {
      officeProfile: () => ({ accessMode: 'shadow' }),
      listTeams: () => []
    },
    validateCalendarUrl: async () => new URL('https://example.test/cal.ics')
  };

  await assert.rejects(
    () => handleDocumentsRoute(fakeCtx, { method: 'POST' }, {}, new URL('http://127.0.0.1/api/documents')),
    /falha sintética de I\/O/
  );
  assert.deepEqual(deletedChecksums, [expectedChecksum], 'blob recém-criado deve ser removido em caso de falha na persistência do estado');
});
