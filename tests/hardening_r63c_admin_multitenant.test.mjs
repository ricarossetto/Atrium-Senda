/**
 * Rodada 63C — regressões dos achados da Rodada 63B:
 * R63B-P1-01 (backup files/orphan-documents cross-workspace),
 * R63B-P3-01 (offboarding de processo atribuído só por equipe) e
 * R63B-P4-01 (exclusão de usuário sem vínculos órfãos).
 *
 * 100% Node puro, sem navegador; dados e credenciais sintéticos.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { SecurityManager } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { baseState } from './r39-office.mjs';

const PASSWORD_A = 'Senha-Titular-R63C-2026!';
const PASSWORD_B = 'Senha-Beta-R63C-2026!';
const MEMBER_PASSWORD = 'Senha-Membro-R63C-2026!';

function authHeaders(session) {
  return { Cookie: session.cookie, 'X-CSRF-Token': session.csrf };
}

async function createPrimary(baseUrl, { username, displayName, email, password, workspaceName }) {
  let res = await postJson(`${baseUrl}/api/auth/setup`, {
    username, displayName, email, oab: 'OAB/RS 000000', oabUf: 'RS', password, workspaceName
  });
  const pending = await res.json();
  assert.equal(res.status, 200, JSON.stringify(pending));
  res = await postJson(`${baseUrl}/api/auth/setup/verify`, { setupToken: pending.setupToken, skipMfa: true });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  return {
    cookie: res.headers.get('set-cookie').split(';')[0],
    csrf: verified.csrfToken,
    id: verified.user?.id,
    username,
    displayName,
    password,
    workspaceId: verified.user?.workspaceId
  };
}

async function registerWorkspace(baseUrl, { username, displayName, email, password, workspaceName }) {
  let res = await postJson(`${baseUrl}/api/auth/workspaces/register`, {
    username, displayName, email, oab: 'OAB/RS 000000', oabUf: 'RS', password, workspaceName
  });
  const pending = await res.json();
  assert.equal(res.status, 200, JSON.stringify(pending));
  res = await postJson(`${baseUrl}/api/auth/workspaces/register/verify`, { setupToken: pending.setupToken, skipMfa: true });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  return {
    cookie: res.headers.get('set-cookie').split(';')[0],
    csrf: verified.csrfToken,
    id: verified.user?.id,
    username,
    displayName,
    password,
    workspaceId: verified.user?.workspaceId
  };
}

async function registerMember(baseUrl, principal, { username, displayName, email, password = MEMBER_PASSWORD, officeRoleId = 'associate', memberKind = 'lawyer' }) {
  let res = await postJson(`${baseUrl}/api/auth/register`, {
    username, displayName, email, password, officeRoleId, memberKind
  }, authHeaders(principal));
  const registered = await res.json();
  assert.equal(res.status, 200, JSON.stringify(registered));
  res = await postJson(`${baseUrl}/api/auth/register/verify`, { setupToken: registered.setupToken, skipMfa: true });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  const users = (await (await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: principal.cookie } })).json()).users;
  const member = users.find(user => user.username === username);
  assert.ok(member, 'membro registrado deve constar no diretório');
  res = await postJson(`${baseUrl}/api/auth/users/manage`, {
    userId: member.id, status: 'active', password: principal.password
  }, authHeaders(principal));
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  res = await postJson(`${baseUrl}/api/auth/login`, { username, password });
  const login = await res.json();
  assert.equal(res.status, 200, JSON.stringify(login));
  return {
    cookie: res.headers.get('set-cookie').split(';')[0],
    csrf: login.csrfToken,
    id: member.id,
    username,
    displayName,
    password
  };
}

async function readEnvelope(baseUrl, session) {
  const res = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: session.cookie } });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function saveState(baseUrl, session, state) {
  const envelope = await readEnvelope(baseUrl, session);
  const res = await postJson(`${baseUrl}/api/state`, { state, revision: envelope.revision ?? null }, authHeaders(session));
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.revision;
}

async function readPersistedDefaultState(server) {
  const manager = new SecurityManager({
    dataDirectory: server.dataDirectory,
    sessionSecret: server.sessionSecret,
    encryptionKey: server.encryptionKey,
    secureCookies: false
  });
  await manager.init();
  const envelope = JSON.parse(await readFile(path.join(server.dataDirectory, 'app-state.json'), 'utf8'));
  return JSON.parse(manager.decrypt(envelope.encrypted));
}

test('R63B-P1-01: backup files e orphan-documents ficam restritos ao workspace autenticado', async () => {
  const server = await startTestServer({ env: { BETA_DISABLE_AUTOMATIONS: 'true' } });
  try {
    const a = await createPrimary(server.baseUrl, {
      username: 'titular_r63c_a', displayName: 'Advogado Teste A', email: 'titular.a.r63c@example.test',
      password: PASSWORD_A, workspaceName: 'Escritório Teste A'
    });
    const b = await registerWorkspace(server.baseUrl, {
      username: 'titular_r63c_b', displayName: 'Advogado Teste B', email: 'titular.b.r63c@example.test',
      password: PASSWORD_B, workspaceName: 'Escritório Teste B'
    });
    assert.ok(a.workspaceId && b.workspaceId && a.workspaceId !== b.workspaceId, 'workspaces precisam ser distintos');
    await saveState(server.baseUrl, a, baseState({ settings: { officeName: 'Escritório Teste A' }, processes: [{ id: 'proc-r63c-a' }] }));
    await saveState(server.baseUrl, b, baseState({ settings: { officeName: 'Escritório Teste B' } }));

    let res = await postJson(`${server.baseUrl}/api/system/backup/create`, { password: a.password }, authHeaders(a));
    const backupA = await res.json();
    assert.equal(res.status, 200, JSON.stringify(backupA));
    res = await postJson(`${server.baseUrl}/api/system/backup/create`, { password: b.password }, authHeaders(b));
    const backupB = await res.json();
    assert.equal(res.status, 200, JSON.stringify(backupB));
    const fileA = `backups/${backupA.fileName}`;
    const fileB = `backups/${backupB.fileName}`;
    const workspaceBDirectory = path.join(server.dataDirectory, 'workspaces', b.workspaceId);
    assert.ok(existsSync(path.join(server.dataDirectory, 'backups', backupA.fileName)), 'cópia de A deve ficar no diretório do workspace padrão');
    assert.ok(existsSync(path.join(workspaceBDirectory, 'backups', backupB.fileName)), 'cópia de B deve ficar no diretório de B');

    const filesA = await (await fetch(`${server.baseUrl}/api/system/backup/files`, { headers: { Cookie: a.cookie } })).json();
    assert.deepEqual(filesA.files.map(file => file.id), [fileA], 'A lista somente as próprias cópias');
    const filesBResponse = await fetch(`${server.baseUrl}/api/system/backup/files`, { headers: { Cookie: b.cookie } });
    assert.equal(filesBResponse.status, 200);
    const filesB = await filesBResponse.json();
    assert.deepEqual(filesB.files.map(file => file.id), [fileB], 'B deve listar somente as cópias do próprio workspace');

    // O cofre de arquivos sem registro de A está corrompido; B não pode ler o cofre de A.
    const recoveryA = path.join(server.dataDirectory, 'recovery');
    await mkdir(recoveryA, { recursive: true });
    await writeFile(path.join(recoveryA, 'orphan-documents.json'), '{ lista sintética corrompida');
    const orphansA = await (await fetch(`${server.baseUrl}/api/system/backup/orphan-documents`, { headers: { Cookie: a.cookie } })).json();
    assert.match(String(orphansA.warning || ''), /não pôde ser lida/, 'A precisa enxergar a própria lista corrompida');
    const orphansBResponse = await fetch(`${server.baseUrl}/api/system/backup/orphan-documents`, { headers: { Cookie: b.cookie } });
    assert.equal(orphansBResponse.status, 200);
    const orphansB = await orphansBResponse.json();
    assert.ok(!orphansB.warning, `B não pode ler o cofre de A: ${JSON.stringify(orphansB)}`);

    // Retenção definida por B não pode alterar a política de A.
    res = await postJson(`${server.baseUrl}/api/system/backup/files/retention`, {
      retentionDays: 30, confirm: true, password: b.password
    }, authHeaders(b));
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    assert.ok(existsSync(path.join(workspaceBDirectory, 'backup-policy.json')), 'política fica no workspace de B');
    assert.equal(existsSync(path.join(server.dataDirectory, 'backup-policy.json')), false, 'política de A não pode ser criada por B');
    const filesAAfterRetention = await (await fetch(`${server.baseUrl}/api/system/backup/files`, { headers: { Cookie: a.cookie } })).json();
    assert.equal(filesAAfterRetention.retention.days, 0, 'retenção de A permanece intacta');
    const filesBAfterRetention = await (await fetch(`${server.baseUrl}/api/system/backup/files`, { headers: { Cookie: b.cookie } })).json();
    assert.equal(filesBAfterRetention.retention.days, 30, 'retenção de B foi aplicada em B');

    // B não pode excluir a cópia de A; a cópia de B continua excluível.
    res = await postJson(`${server.baseUrl}/api/system/backup/files/delete`, {
      file: fileA, confirm: true, password: b.password
    }, authHeaders(b));
    assert.ok([403, 404].includes(res.status), `B não pode excluir cópia de A (recebido ${res.status})`);
    assert.ok(existsSync(path.join(server.dataDirectory, 'backups', backupA.fileName)), 'cópia de A precisa permanecer intacta');
    res = await postJson(`${server.baseUrl}/api/system/backup/files/delete`, {
      file: fileB, confirm: true, password: b.password
    }, authHeaders(b));
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    assert.equal(existsSync(path.join(workspaceBDirectory, 'backups', backupB.fileName)), false);
    assert.ok(existsSync(path.join(server.dataDirectory, 'backups', backupA.fileName)), 'cópia de A segue intacta após exclusão da de B');
  } finally {
    await server.stop();
  }
});

test('R63B-P3-01: offboarding transfere processo atribuído só por equipe e libera equipe vazia', async () => {
  const server = await startTestServer({ env: { BETA_DISABLE_AUTOMATIONS: 'true' } });
  try {
    const principal = await createPrimary(server.baseUrl, {
      username: 'titular_r63c_offboard', displayName: 'Advogada Teste Titular', email: 'titular.offboard.r63c@example.test',
      password: PASSWORD_A, workspaceName: 'Escritório Teste Offboarding'
    });
    const target = await registerMember(server.baseUrl, principal, {
      username: 'alvo_r63c', displayName: 'Advogada Teste Alvo', email: 'alvo.r63c@example.test'
    });
    const replacement = await registerMember(server.baseUrl, principal, {
      username: 'substituta_r63c', displayName: 'Advogada Teste Substituta', email: 'substituta.r63c@example.test'
    });

    let res = await postJson(`${server.baseUrl}/api/office/teams`, {
      name: 'Equipe Exclusiva R63C', description: 'Sintética', memberIds: [target.id]
    }, authHeaders(principal));
    const exclusiveTeam = (await res.json()).team;
    assert.equal(res.status, 201, JSON.stringify(exclusiveTeam));
    res = await postJson(`${server.baseUrl}/api/office/teams`, {
      name: 'Equipe Compartilhada R63C', description: 'Sintética', memberIds: [target.id, replacement.id]
    }, authHeaders(principal));
    const sharedTeam = (await res.json()).team;
    assert.equal(res.status, 201, JSON.stringify(sharedTeam));

    await saveState(server.baseUrl, principal, baseState({
      settings: { officeName: 'Escritório Teste Offboarding' },
      processes: [
        {
          id: 'proc-team-only-r63c', number: '5021000-11.2026.8.21.0001', client: 'Cliente Teste',
          responsible: '', responsibleUserIds: [], assignedTeamIds: [exclusiveTeam.id], assignmentStatus: 'assigned'
        },
        {
          id: 'proc-shared-team-r63c', number: '5021000-12.2026.8.21.0001', client: 'Cliente Teste',
          responsible: '', responsibleUserIds: [], assignedTeamIds: [sharedTeam.id], assignmentStatus: 'assigned'
        },
        {
          id: 'proc-grant-target-r63c', number: '5021000-14.2026.8.21.0001', client: 'Cliente Teste',
          responsible: replacement.displayName, responsibleUserIds: [replacement.id], assignedTeamIds: [],
          accessGrants: [
            { userId: target.id, reason: 'Concessão sintética ao alvo', grantedBy: principal.id, grantedAt: '2026-12-01T12:00:00.000Z' },
            { userId: replacement.id, reason: 'Concessão legítima à substituta', grantedBy: principal.id, grantedAt: '2026-12-01T12:00:00.000Z' }
          ]
        }
      ]
    }));
    // Processo privado criado pelo próprio alvo: precisa sobreviver ao desligamento sem ser transferido.
    const targetEnvelope = await readEnvelope(server.baseUrl, target);
    res = await postJson(`${server.baseUrl}/api/state`, {
      state: {
        ...targetEnvelope.state,
        processes: [
          ...(targetEnvelope.state.processes || []),
          {
            id: 'proc-private-target-r63c', number: '5021000-13.2026.8.21.0001', client: 'Cliente Teste',
            scope: 'private', ownerUserId: target.id, privateOwnerUserId: target.id,
            responsible: target.displayName, responsibleUserIds: [target.id], assignedTeamIds: []
          }
        ]
      },
      revision: targetEnvelope.revision
    }, authHeaders(target));
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));

    res = await fetch(`${server.baseUrl}/api/office`, {
      method: 'PATCH', headers: { ...authHeaders(principal), 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessMode: 'enforced' })
    });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));

    const replacementBefore = await readEnvelope(server.baseUrl, replacement);
    assert.ok(!(replacementBefore.state.processes || []).some(item => item.id === 'proc-team-only-r63c'),
      'pré-condição: substituta ainda não vê o processo exclusivo da equipe do alvo');

    const envelope = await readEnvelope(server.baseUrl, principal);
    res = await postJson(`${server.baseUrl}/api/office/members/${encodeURIComponent(target.id)}/offboard`, {
      transferToUserId: replacement.id, expectedRevision: envelope.revision, password: principal.password
    }, authHeaders(principal));
    const offboarded = await res.json();
    assert.equal(res.status, 200, JSON.stringify(offboarded));
    assert.equal(offboarded.transferred?.processes, 2, 'processos exclusivo e compartilhado devem ser transferidos');

    const after = (await readEnvelope(server.baseUrl, principal)).state;
    const teamOnly = after.processes.find(item => item.id === 'proc-team-only-r63c');
    assert.deepEqual(teamOnly.responsibleUserIds, [replacement.id], 'substituta assume o processo só por equipe');
    assert.equal(teamOnly.responsible, replacement.displayName);
    assert.ok(!(teamOnly.assignedTeamIds || []).includes(exclusiveTeam.id), 'equipe que ficou vazia sai da atribuição');
    const shared = after.processes.find(item => item.id === 'proc-shared-team-r63c');
    assert.deepEqual(shared.responsibleUserIds, [replacement.id], 'processo da equipe compartilhada também é transferido');
    assert.deepEqual(shared.assignedTeamIds, [sharedTeam.id], 'equipe compartilhada permanece atribuída');
    const grantProcess = after.processes.find(item => item.id === 'proc-grant-target-r63c');
    assert.deepEqual((grantProcess.accessGrants || []).map(grant => grant.userId), [replacement.id],
      'concessão individual do membro desligado é removida sem apagar as demais');
    assert.deepEqual(grantProcess.responsibleUserIds, [replacement.id], 'limpeza de concessão não altera o responsável');
    const persisted = await readPersistedDefaultState(server);
    const privateProcess = persisted.processes.find(item => item.id === 'proc-private-target-r63c');
    assert.equal(privateProcess.scope, 'private');
    assert.equal(privateProcess.privateOwnerUserId, target.id);
    assert.deepEqual(privateProcess.responsibleUserIds, [target.id], 'processo privado não é transferido');

    const replacementAfter = await readEnvelope(server.baseUrl, replacement);
    const visibleIds = (replacementAfter.state.processes || []).map(item => item.id);
    assert.ok(visibleIds.includes('proc-team-only-r63c'), 'substituta precisa ver o processo transferido em modo enforced');
    assert.ok(visibleIds.includes('proc-shared-team-r63c'));
    assert.ok(!visibleIds.includes('proc-private-target-r63c'), 'processo privado do alvo não aparece para a substituta');

    const teamsAfter = (await (await fetch(`${server.baseUrl}/api/office/teams`, { headers: { Cookie: principal.cookie } })).json()).teams;
    assert.deepEqual(teamsAfter.find(team => team.id === exclusiveTeam.id)?.memberIds, [], 'alvo sai da equipe exclusiva');
    assert.ok((teamsAfter.find(team => team.id === sharedTeam.id)?.memberIds || []).includes(replacement.id),
      'membro restante permanece na equipe compartilhada');
    const hygiene = await (await fetch(`${server.baseUrl}/api/office/hygiene`, { headers: { Cookie: principal.cookie } })).json();
    assert.deepEqual(hygiene.orphanTeamAssignments, [], 'higiene não aponta equipe órfã');

    res = await fetch(`${server.baseUrl}/api/office/teams/${encodeURIComponent(exclusiveTeam.id)}`, {
      method: 'DELETE', headers: authHeaders(principal)
    });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  } finally {
    await server.stop();
  }
});

test('R63B-P4-01: exclusão de usuário remove vínculos e não deixa IDs órfãos', async () => {
  const server = await startTestServer({ env: { BETA_DISABLE_AUTOMATIONS: 'true' } });
  try {
    const principal = await createPrimary(server.baseUrl, {
      username: 'titular_r63c_delete', displayName: 'Advogado Teste Titular', email: 'titular.delete.r63c@example.test',
      password: PASSWORD_A, workspaceName: 'Escritório Teste Exclusão'
    });
    const doomed = await registerMember(server.baseUrl, principal, {
      username: 'descartavel_r63c', displayName: 'Advogada Teste Descartável', email: 'descartavel.r63c@example.test'
    });
    let res = await postJson(`${server.baseUrl}/api/office/teams`, {
      name: 'Equipe Descartável R63C', description: 'Sintética', memberIds: [doomed.id]
    }, authHeaders(principal));
    const team = (await res.json()).team;
    assert.equal(res.status, 201, JSON.stringify(team));

    await saveState(server.baseUrl, principal, baseState({
      settings: { officeName: 'Escritório Teste Exclusão' },
      processes: [
        {
          id: 'proc-doomed-direct', number: '5021000-21.2026.8.21.0001', client: 'Cliente Teste',
          responsible: doomed.displayName, responsibleUserIds: [doomed.id], assignedTeamIds: []
        },
        {
          id: 'proc-doomed-team', number: '5021000-22.2026.8.21.0001', client: 'Cliente Teste',
          responsible: '', responsibleUserIds: [], assignedTeamIds: [team.id]
        },
        {
          id: 'proc-doomed-grant', number: '5021000-23.2026.8.21.0001', client: 'Cliente Teste',
          responsible: '', responsibleUserIds: [], assignedTeamIds: [],
          accessGrants: [
            { userId: doomed.id, reason: 'Concessão sintética ao excluído', grantedBy: principal.id, grantedAt: '2026-12-01T12:00:00.000Z' },
            { userId: principal.id, reason: 'Concessão legítima ao titular', grantedBy: principal.id, grantedAt: '2026-12-01T12:00:00.000Z' }
          ]
        }
      ],
      tasks: [
        {
          id: 'task-doomed-assignee', title: 'Tarefa sintética', process: 'proc-doomed-direct', status: 'andamento',
          assigneeUserId: doomed.id, responsible: doomed.displayName, followerUserIds: [doomed.id]
        }
      ],
      terms: []
    }));
    // Termo privado criado pelo próprio usuário que será excluído.
    const doomedEnvelope = await readEnvelope(server.baseUrl, doomed);
    res = await postJson(`${server.baseUrl}/api/state`, {
      state: {
        ...doomedEnvelope.state,
        terms: [
          ...(doomedEnvelope.state.terms || []),
          {
            id: 'term-doomed-private', scope: 'private', ownerUserId: doomed.id, privateOwnerUserId: doomed.id,
            active: true, captureSuppressed: false, label: 'OAB privada sintética', oabNumber: '000000', oabUf: 'RS'
          }
        ]
      },
      revision: doomedEnvelope.revision
    }, authHeaders(doomed));
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));

    res = await postJson(`${server.baseUrl}/api/auth/users/delete`, {
      userId: doomed.id, password: principal.password
    }, authHeaders(principal));
    const deleted = await res.json();
    assert.equal(res.status, 200, JSON.stringify(deleted));

    const users = (await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: principal.cookie } })).json()).users;
    assert.ok(!users.some(user => user.id === doomed.id), 'usuário removido sai do diretório');
    const after = (await readEnvelope(server.baseUrl, principal)).state;
    const direct = after.processes.find(item => item.id === 'proc-doomed-direct');
    assert.deepEqual(direct.responsibleUserIds || [], [], 'processo não pode manter o ID do usuário removido');
    assert.ok(!String(direct.responsible || '').includes(doomed.displayName), 'responsável textual é limpo');
    const teamProcess = after.processes.find(item => item.id === 'proc-doomed-team');
    assert.deepEqual(teamProcess.responsibleUserIds || [], []);
    assert.ok(!(teamProcess.assignedTeamIds || []).includes(team.id), 'equipe vazia é liberada da atribuição');
    const grantProcess = after.processes.find(item => item.id === 'proc-doomed-grant');
    assert.deepEqual((grantProcess.accessGrants || []).map(grant => grant.userId), [principal.id],
      'concessão individual do usuário excluído é removida sem apagar as demais');
    const task = after.tasks.find(item => item.id === 'task-doomed-assignee');
    assert.equal(task.assigneeUserId, '', 'tarefa não pode manter o ID do usuário removido');
    assert.equal(task.responsible, '');
    assert.deepEqual(task.followerUserIds || [], []);
    const teams = (await (await fetch(`${server.baseUrl}/api/office/teams`, { headers: { Cookie: principal.cookie } })).json()).teams;
    const teamAfter = teams.find(item => item.id === team.id);
    assert.ok(teamAfter, 'equipe permanece cadastrada');
    assert.deepEqual(teamAfter.memberIds, [], 'equipe não pode manter o ID do usuário removido');
    const persisted = await readPersistedDefaultState(server);
    const term = (persisted.terms || []).find(item => item.id === 'term-doomed-private');
    assert.equal(term.active, false, 'termo privado do usuário removido é desativado');
    assert.equal(term.captureSuppressed, true);
    assert.ok((persisted.audit || []).some(entry => entry.action === 'Usuário excluído' && String(entry.detail).includes(doomed.id)),
      'auditoria registra a exclusão');
  } finally {
    await server.stop();
  }
});
