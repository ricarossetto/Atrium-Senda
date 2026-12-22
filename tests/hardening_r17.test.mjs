import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLegalIntelligenceHttpHandler } from '../lib/http/legal-intelligence-routes.mjs';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { TenantManager } from '../lib/tenant/tenant-manager.mjs';
import { PROCESS_FINANCE_FIELDS } from '../lib/office/office-insights.mjs';
import { SECRETARY_REDACTED_PROCESS_FIELDS } from '../lib/office/access-control.mjs';
import { CURRENT_SCHEMA_VERSION, validateAppState } from '../lib/state-migrations.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYNTH_PASSWORD = 'Synthetic-R17-Password-2026!';
const SYNTH_NEW_PASSWORD = 'Synthetic-R17-NewPass-2026!';

function extractCookie(res, name) {
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  const found = cookies.map(c => c.split(';')[0]).find(c => c.startsWith(`${name}=`));
  return found || '';
}

function getSetCookies(res) {
  return typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
}

function openSseStream(baseUrl, pathname, cookie) {
  return new Promise((resolve, reject) => {
    const target = new URL(pathname, baseUrl);
    const req = http.request(target, {
      method: 'GET',
      headers: {
        Cookie: cookie,
        Accept: 'text/event-stream'
      }
    }, res => {
      if (res.statusCode !== 200) {
        let body = '';
        res.on('data', chunk => { body += chunk.toString('utf8'); });
        res.on('end', () => reject(new Error(`SSE ${pathname} -> HTTP ${res.statusCode}: ${body}`)));
        return;
      }
      const events = [];
      let buffer = '';
      let closed = false;
      let resolveClosed;
      const closedPromise = new Promise(r => { resolveClosed = r; });
      const markClosed = () => {
        if (!closed) {
          closed = true;
          resolveClosed();
        }
      };
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer += chunk;
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const raw of parts) {
          if (raw.trim() && !raw.trim().startsWith(':')) events.push(raw);
        }
      });
      res.on('end', markClosed);
      res.on('close', markClosed);
      res.on('error', markClosed);
      resolve({
        req,
        res,
        events,
        isClosed: () => closed,
        waitForClosed: (timeoutMs = 2000) => Promise.race([
          closedPromise.then(() => true),
          new Promise(r => setTimeout(() => r(false), timeoutMs))
        ]),
        close: () => {
          try { req.destroy(); } catch {}
          markClosed();
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function setupWorkspace(t) {
  const server = await startTestServer({
    env: {
      ATRIUM_MOCK_SMTP: 'true',
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      TZ: 'America/Sao_Paulo'
    }
  });
  t.after(async () => { await server.stop(); });

  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'master.r17',
    displayName: 'Advogada Master R17',
    email: 'master-r17@example.test',
    oab: '000000',
    oabUf: 'RS',
    workspaceName: 'Escritório Sintético R17',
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
  const masterCookie = extractCookie(verifyRes, 'keller_session');
  const masterHeaders = { Cookie: masterCookie, 'X-CSRF-Token': verified.csrfToken };
  const recoveryCodes = [...(verified.recoveryCodes || [])];
  let extraStep = 0;
  const nextStepUp = () => {
    const code = recoveryCodes.shift();
    if (code) return { password: SYNTH_PASSWORD, code };
    extraStep += 1;
    return { password: SYNTH_PASSWORD, code: generateTotp(setup.manualSecret, baseStep + extraStep) };
  };

  async function createActiveMember({ username, displayName, email, officeRoleId = 'office_manager', skipMfa = false }) {
    const regRes = await postJson(`${server.baseUrl}/api/auth/register`, {
      username,
      displayName,
      email,
      password: SYNTH_PASSWORD,
      officeRoleId
    }, masterHeaders);
    assert.equal(regRes.status, 200, `register ${username}: ${await regRes.clone().text()}`);
    const reg = await regRes.json();
    const nowStep = Math.floor(Date.now() / 30000);
    const verPayload = skipMfa
      ? { setupToken: reg.setupToken, skipMfa: true }
      : { setupToken: reg.setupToken, code: generateTotp(reg.manualSecret, nowStep) };
    const verRes = await postJson(`${server.baseUrl}/api/auth/register/verify`, verPayload);
    assert.equal(verRes.status, 200, `verify ${username}: ${await verRes.clone().text()}`);
    const verBody = await verRes.json();
    const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: masterCookie } });
    const userObj = (await usersRes.json()).users.find(u => u.username === username);
    assert.ok(userObj, `usuário ${username} não encontrado`);

    const manageRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: userObj.id,
      status: 'active',
      role: officeRoleId === 'office_manager' ? 'admin' : 'collaborator',
      ...nextStepUp()
    }, masterHeaders);
    assert.equal(manageRes.status, 200, `approve ${username}: ${await manageRes.clone().text()}`);

    const loginCode = skipMfa ? undefined : (verBody.recoveryCodes?.[0] || generateTotp(reg.manualSecret, baseStep));
    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username,
      password: SYNTH_PASSWORD,
      ...(loginCode ? { code: loginCode } : {})
    });
    assert.equal(loginRes.status, 200, `login ${username}: ${await loginRes.clone().text()}`);
    const loginBody = await loginRes.json();
    const cookie = extractCookie(loginRes, 'keller_session');
    return {
      id: userObj.id,
      username,
      password: SYNTH_PASSWORD,
      secret: reg.manualSecret || null,
      recoveryCodes: (verBody.recoveryCodes || []).slice(1),
      cookie,
      csrfToken: loginBody.csrfToken,
      headers: { Cookie: cookie, 'X-CSRF-Token': loginBody.csrfToken }
    };
  }

  return { server, masterCookie, masterHeaders, masterSecret: setup.manualSecret, nextStepUp, createActiveMember };
}

test('R17B-P1-01: revogação imediata de streams SSE ao desativar, excluir, rebaixar, sair ou trocar senha', async t => {
  const { server, masterHeaders, nextStepUp, createActiveMember } = await setupWorkspace(t);

  // Cria plano supervisionado no workspace pertencente ao master_admin
  const planRes = await postJson(`${server.baseUrl}/api/legal-intelligence/plans`, {
    message: 'Elaborar contestação sintética sobre contrato de prestação de serviços.'
  }, masterHeaders);
  assert.equal(planRes.status, 200);
  const planId = (await planRes.json()).plan.id;

  const memberDeact = await createActiveMember({
    username: 'sse.deact',
    displayName: 'Gestora SSE Desativar',
    email: 'sse-deact@example.test',
    officeRoleId: 'office_manager'
  });
  const memberDel = await createActiveMember({
    username: 'sse.del',
    displayName: 'Gestora SSE Excluir',
    email: 'sse-del@example.test',
    officeRoleId: 'office_manager'
  });
  const memberDemote = await createActiveMember({
    username: 'sse.demote',
    displayName: 'Gestora SSE Rebaixar',
    email: 'sse-demote@example.test',
    officeRoleId: 'office_manager'
  });
  const memberLogout = await createActiveMember({
    username: 'sse.logout',
    displayName: 'Gestora SSE Logout',
    email: 'sse-logout@example.test',
    officeRoleId: 'office_manager'
  });
  const memberPwChange = await createActiveMember({
    username: 'sse.pwchange',
    displayName: 'Gestora SSE Senha',
    email: 'sse-pwchange@example.test',
    officeRoleId: 'office_manager'
  });

  const streamDeact = await openSseStream(server.baseUrl, `/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`, memberDeact.cookie);
  const streamDel = await openSseStream(server.baseUrl, `/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`, memberDel.cookie);
  const streamDemote = await openSseStream(server.baseUrl, `/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`, memberDemote.cookie);
  const streamLogout = await openSseStream(server.baseUrl, `/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`, memberLogout.cookie);
  const streamPwChange = await openSseStream(server.baseUrl, `/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`, memberPwChange.cookie);
  t.after(() => {
    streamDeact.close();
    streamDel.close();
    streamDemote.close();
    streamLogout.close();
    streamPwChange.close();
  });

  // Aguarda snapshot inicial chegar em todos os streams
  await new Promise(r => setTimeout(r, 100));
  const initialCounts = {
    deact: streamDeact.events.length,
    del: streamDel.events.length,
    demote: streamDemote.events.length,
    logout: streamLogout.events.length,
    pwchange: streamPwChange.events.length
  };
  assert.ok(initialCounts.deact >= 1 && initialCounts.del >= 1 && initialCounts.demote >= 1);

  // 1. Desativação via PATCH /api/office/members/:id
  const deactRes = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(memberDeact.id)}`, {
    method: 'PATCH',
    headers: { ...masterHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'inactive', ...nextStepUp() })
  });
  assert.equal(deactRes.status, 200);
  assert.equal(await streamDeact.waitForClosed(1500), true, 'SSE deve fechar imediatamente ao desativar membro');

  // 2. Exclusão via POST /api/auth/users/delete
  const delRes = await postJson(`${server.baseUrl}/api/auth/users/delete`, {
    userId: memberDel.id,
    ...nextStepUp()
  }, masterHeaders);
  assert.equal(delRes.status, 200);
  assert.equal(await streamDel.waitForClosed(1500), true, 'SSE deve fechar imediatamente ao excluir membro');

  // 3. Rebaixamento via PATCH /api/office/members/:id
  const demoteRes = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(memberDemote.id)}`, {
    method: 'PATCH',
    headers: { ...masterHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ officeRoleId: 'associate', ...nextStepUp() })
  });
  assert.equal(demoteRes.status, 200);
  assert.equal(await streamDemote.waitForClosed(1500), true, 'SSE deve fechar imediatamente ao rebaixar membro');

  // 4. Logout do próprio usuário
  const logoutRes = await postJson(`${server.baseUrl}/api/auth/logout`, {}, memberLogout.headers);
  assert.equal(logoutRes.status, 200);
  assert.equal(await streamLogout.waitForClosed(1500), true, 'SSE deve fechar imediatamente no logout');

  // 5. Troca de senha do próprio usuário
  const pwRes = await postJson(`${server.baseUrl}/api/auth/password/change`, {
    currentPassword: memberPwChange.password,
    newPassword: SYNTH_NEW_PASSWORD,
    recoveryCode: memberPwChange.recoveryCodes.shift()
  }, memberPwChange.headers);
  assert.equal(pwRes.status, 200);
  assert.equal(await streamPwChange.waitForClosed(1500), true, 'SSE deve fechar imediatamente na troca de senha');

  // Emite evento no plano e garante 0 frames entregues aos streams revogados
  const recoverRes = await postJson(`${server.baseUrl}/api/legal-intelligence/plans/${encodeURIComponent(planId)}/recover`, {}, masterHeaders);
  assert.equal(recoverRes.status, 200);
  await new Promise(r => setTimeout(r, 150));

  assert.equal(streamDeact.events.length, initialCounts.deact, '0 frames após desativação');
  assert.equal(streamDel.events.length, initialCounts.del, '0 frames após exclusão');
  assert.equal(streamDemote.events.length, initialCounts.demote, '0 frames após rebaixamento');
  assert.equal(streamLogout.events.length, initialCounts.logout, '0 frames após logout');
  assert.equal(streamPwChange.events.length, initialCounts.pwchange, '0 frames após troca de senha');
});

test('REV17C-OBS-02: excluir a própria conta fecha o stream SSE na hora', async t => {
  const { server, masterHeaders, createActiveMember } = await setupWorkspace(t);
  const planRes = await postJson(`${server.baseUrl}/api/legal-intelligence/plans`, {
    message: 'Elaborar manifestação sintética sobre contrato de honorários.'
  }, masterHeaders);
  assert.equal(planRes.status, 200);
  const planId = (await planRes.json()).plan.id;
  const eventsPath = `/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`;

  const member = await createActiveMember({
    username: 'sse.selfdelete',
    displayName: 'Gestora SSE Autoexclusão',
    email: 'sse-selfdelete@example.test'
  });
  const memberStream = await openSseStream(server.baseUrl, eventsPath, member.cookie);
  const masterStream = await openSseStream(server.baseUrl, eventsPath, masterHeaders.Cookie);
  t.after(() => { memberStream.close(); masterStream.close(); });

  const deleteRes = await postJson(`${server.baseUrl}/api/auth/profile/delete`, {
    password: member.password,
    code: member.recoveryCodes.shift()
  }, member.headers);
  assert.equal(deleteRes.status, 200, await deleteRes.clone().text());
  assert.equal(await memberStream.waitForClosed(1500), true, 'SSE deve fechar imediatamente ao excluir a própria conta');
  assert.equal(masterStream.isClosed(), false, 'SSE de outro membro continua aberto');
});

test('REV17C-OBS-02: bloqueio, redefinição, titularidade e exclusão do último usuário revogam streams SSE', async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r17-sse-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const security = new SecurityManager({
    dataDirectory,
    sessionSecret: randomBytes(48).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64')
  });
  await security.init();
  const mainWorkspace = security.state.defaultWorkspaceId;
  const otherWorkspace = 'ws-r17-sintetico';
  security.state.workspaces = [
    ...(security.state.workspaces || []).filter(item => item.id !== otherWorkspace),
    { id: otherWorkspace, name: 'Escritório Sintético B', status: 'active' }
  ];
  const account = (username, workspaceId, role) => ({
    id: `usr-${username}`,
    username,
    displayName: `Advogada ${username}`,
    email: `${username}@example.test`,
    workspaceId,
    role,
    officeRoleId: role === 'master_admin' ? 'office_principal' : 'office_manager',
    isPrincipal: role === 'master_admin',
    memberKind: 'lawyer',
    oab: '000000',
    oabUf: 'RS',
    status: 'active'
  });
  security.state.users = [
    account('titular.a', mainWorkspace, 'master_admin'),
    account('gestora.a', mainWorkspace, 'admin'),
    account('titular.b', otherWorkspace, 'master_admin')
  ];
  security.state.configured = true;

  const plan = {
    id: 'plan-r17-sse',
    ownerUserId: 'usr-inexistente',
    ownerUsername: 'inexistente',
    status: 'awaiting_approval',
    steps: [{ id: 's1', status: 'pending' }]
  };
  const handler = createLegalIntelligenceHttpHandler({
    service: {},
    security,
    assertAuthenticated: req => {
      const session = security.authenticate(req);
      if (!session) throw Object.assign(new Error('Sessão inválida.'), { statusCode: 401 });
      return session;
    },
    readJson: async () => ({}),
    json: (res, status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
      return true;
    },
    planStore: { read: async () => ({ plans: [plan] }), write: async () => {} }
  });
  const httpServer = http.createServer((req, res) => {
    handler(req, res, new URL(req.url, 'http://127.0.0.1')).catch(error => {
      res.writeHead(error.statusCode || 500);
      res.end(error.message);
    });
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    httpServer.closeAllConnections();
    httpServer.close(resolve);
  }));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const connect = async username => {
    const user = security.state.users.find(item => item.username === username);
    const { token } = security.createSession(user.username, user.displayName, user.role, user.email, '', '', '', '', false, user.workspaceId);
    const cookie = `keller_session=${token}`;
    const stream = await openSseStream(baseUrl, `/api/legal-intelligence/plans/${plan.id}/events`, cookie);
    t.after(() => stream.close());
    return { cookie, stream };
  };
  const closed = (connection, message) => connection.stream.waitForClosed(1500).then(value => assert.equal(value, true, message));

  // 1. Bloqueio do escritório: só os streams dele fecham.
  const mainBefore = await connect('titular.a');
  const blocked = await connect('titular.b');
  await security.setWorkspaceStatus(otherWorkspace, 'suspended');
  await closed(blocked, 'SSE deve fechar imediatamente ao bloquear o escritório');
  assert.equal(mainBefore.stream.isClosed(), false, 'SSE de outro escritório continua aberto');
  await security.setWorkspaceStatus(otherWorkspace, 'active');
  assert.equal(mainBefore.stream.isClosed(), false, 'reativar escritório não derruba streams');

  // 2. Transferência de titularidade: os dois envolvidos reautenticam.
  const managerBefore = await connect('gestora.a');
  await security.transferOfficePrincipal('gestora.a', 'titular.a', mainWorkspace);
  await closed(mainBefore, 'SSE do antigo titular deve fechar na transferência');
  await closed(managerBefore, 'SSE do novo titular deve fechar na transferência');

  // 3. Redefinição do escritório: a sessão que conduz a operação é preservada.
  const conductor = await connect('gestora.a');
  const bystander = await connect('titular.a');
  const snapshot = await security.snapshotFactoryResetIdentity({ workspaceId: mainWorkspace });
  await security.preserveWorkspaceMasterIdentity({
    workspaceId: mainWorkspace,
    username: 'gestora.a',
    req: { headers: { cookie: conductor.cookie } }
  });
  await closed(bystander, 'SSE dos demais membros deve fechar na redefinição');
  assert.equal(conductor.stream.isClosed(), false, 'SSE de quem conduz a redefinição continua aberto');
  await security.restoreFactoryResetIdentity({ workspaceId: mainWorkspace, snapshot });
  await closed(conductor, 'SSE do escritório deve fechar ao restaurar a identidade');

  // 4. Titular que se exclui e passa a titularidade para outro administrador.
  const leaving = await connect('gestora.a');
  const heir = await connect('titular.a');
  const handover = await security.deleteCurrentUserAccount('gestora.a');
  assert.equal(handover.transferredTo, 'Advogada titular.a');
  await closed(leaving, 'SSE deve fechar imediatamente quando o titular exclui a própria conta');
  assert.equal(heir.stream.isClosed(), false, 'SSE de quem recebe a titularidade continua aberto');

  // 5. Último usuário: conta raiz legada, sem papel de titular. A instalação volta ao início.
  security.state.workspaces = security.state.workspaces.filter(item => item.id === mainWorkspace);
  security.state.users = security.state.users.filter(item => item.username === 'titular.a');
  Object.assign(security.state.users[0], { role: 'admin', officeRoleId: 'office_manager', isPrincipal: false });
  const last = await connect('titular.a');
  const result = await security.deleteCurrentUserAccount('titular.a');
  assert.equal(result.systemReset, true);
  await closed(last, 'SSE deve fechar imediatamente ao excluir o último usuário');
  assert.equal(security.sessions.size, 0);
});

test('R17B-P1-02, P2-01, P2-02, P2-05, P3-03: trustedDevices, MFA disable, inactive pré-MFA e cookie legado', async t => {
  const { server, masterHeaders, nextStepUp, createActiveMember } = await setupWorkspace(t);

  const victim = await createActiveMember({
    username: 'trusted.victim',
    displayName: 'Advogada Vitima',
    email: 'victim-r17@example.test',
    officeRoleId: 'associate'
  });
  const evictor = await createActiveMember({
    username: 'trusted.evictor',
    displayName: 'Advogado Evictor',
    email: 'evictor-r17@example.test',
    officeRoleId: 'associate'
  });

  // Victim cria 2 dispositivos confiáveis (LaptopA e LaptopB)
  const victimLoginA = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: victim.username,
    password: victim.password,
    code: victim.recoveryCodes.shift(),
    trustBrowser: true
  }, { 'User-Agent': 'VictimLaptopA/1.0' });
  assert.equal(victimLoginA.status, 200);
  const victimSessionA = extractCookie(victimLoginA, 'keller_session');
  const victimTrustedA = extractCookie(victimLoginA, 'keller_trusted');
  const victimCsrfA = (await victimLoginA.json()).csrfToken;
  assert.ok(victimTrustedA);

  const victimLoginB = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: victim.username,
    password: victim.password,
    code: victim.recoveryCodes.shift(),
    trustBrowser: true
  }, { 'User-Agent': 'VictimLaptopB/2.0' });
  assert.equal(victimLoginB.status, 200);
  const victimTrustedB = extractCookie(victimLoginB, 'keller_trusted');
  assert.ok(victimTrustedB);

  // R17B-P1-02: keller_trusted isolado NÃO auto-autentica GET /api/state nem GET /api/auth/status
  const stateTrustedOnly = await fetch(`${server.baseUrl}/api/state`, {
    headers: { Cookie: victimTrustedA, 'User-Agent': 'VictimLaptopA/1.0' }
  });
  assert.equal(stateTrustedOnly.status, 401, 'keller_trusted sozinho não pode autenticar GET /api/state');

  const statusTrustedOnly = await (await fetch(`${server.baseUrl}/api/auth/status`, {
    headers: { Cookie: victimTrustedA, 'User-Agent': 'VictimLaptopA/1.0' }
  })).json();
  assert.equal(statusTrustedOnly.authenticated, false);
  assert.equal(statusTrustedOnly.trustedDevice, true);

  // keller_trusted dispensa apenas o 2º fator no POST /api/auth/login após senha correta
  const bypassMfaLogin = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: victim.username,
    password: victim.password
  }, { Cookie: victimTrustedA, 'User-Agent': 'VictimLaptopA/1.0' });
  assert.equal(bypassMfaLogin.status, 200);
  assert.equal((await bypassMfaLogin.json()).trustedDevice, true);

  // R17B-P2-01: Evictor faz 10 logins com trustBrowser: true — NÃO pode evictar dispositivos de victim!
  let evictorSession = evictor.cookie;
  let evictorCsrf = evictor.csrfToken;
  let evictorLatestTrusted = '';
  let evictorLatestUa = '';
  for (let i = 0; i < 10; i += 1) {
    const code = evictor.recoveryCodes.shift();
    const ua = code ? `EvictorUA/${i}` : evictorLatestUa;
    const res = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: evictor.username,
      password: evictor.password,
      ...(code ? { code } : {}),
      trustBrowser: true
    }, {
      ...(!code && evictorLatestTrusted ? { Cookie: evictorLatestTrusted } : {}),
      'User-Agent': ua
    });
    assert.equal(res.status, 200, `evictor login #${i}: ${await res.clone().text()}`);
    const body = await res.json();
    evictorSession = extractCookie(res, 'keller_session');
    evictorCsrf = body.csrfToken;
    evictorLatestTrusted = extractCookie(res, 'keller_trusted');
    evictorLatestUa = ua;
  }

  // Lista dispositivos do evictor: teto por conta = 5, sem expor tokenHash
  const evictorListRes = await fetch(`${server.baseUrl}/api/auth/trusted-devices`, {
    headers: { Cookie: `${evictorSession}; ${evictorLatestTrusted}`, 'User-Agent': evictorLatestUa }
  });
  assert.equal(evictorListRes.status, 200);
  const evictorList = await evictorListRes.json();
  assert.equal(evictorList.devices.length, 5, 'Teto por conta deve limitar evictor a 5 dispositivos');
  for (const dev of evictorList.devices) {
    assert.equal(Object.hasOwn(dev, 'tokenHash'), false, 'tokenHash nunca deve ser exposto');
    assert.equal(Object.hasOwn(dev, 'userAgentHash'), false, 'userAgentHash nunca deve ser exposto');
  }

  // Dispositivos de victim permaneceram intactos!
  const victimListRes = await fetch(`${server.baseUrl}/api/auth/trusted-devices`, {
    headers: { Cookie: `${victimSessionA}; ${victimTrustedA}`, 'User-Agent': 'VictimLaptopA/1.0' }
  });
  assert.equal(victimListRes.status, 200);
  const victimList = await victimListRes.json();
  assert.equal(victimList.devices.length, 2, 'Evictor não pode evictar dispositivos de victim');
  assert.equal(victimList.devices.some(d => d.current === true), true);

  // Evictor não consegue revogar dispositivo de victim (404)
  const crossRevoke = await fetch(`${server.baseUrl}/api/auth/trusted-devices/${encodeURIComponent(victimList.devices[0].id)}`, {
    method: 'DELETE',
    headers: { Cookie: evictorSession, 'X-CSRF-Token': evictorCsrf }
  });
  assert.equal(crossRevoke.status, 404);

  // Victim revoga remotamente LaptopB via DELETE /api/auth/trusted-devices/:id
  const laptopB = victimList.devices.find(d => !d.current);
  assert.ok(laptopB);
  const revokeB = await fetch(`${server.baseUrl}/api/auth/trusted-devices/${encodeURIComponent(laptopB.id)}`, {
    method: 'DELETE',
    headers: { Cookie: victimSessionA, 'X-CSRF-Token': victimCsrfA }
  });
  assert.equal(revokeB.status, 200);
  const loginBRevoked = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: victim.username,
    password: victim.password
  }, { Cookie: victimTrustedB, 'User-Agent': 'VictimLaptopB/2.0' });
  assert.equal(loginBRevoked.status, 401, 'LaptopB revogado não pode mais dispensar MFA');

  // R17B-P1-02: Troca de e-mail com cookie keller_trusted=forged-dummy-value DEVE revogar LaptopA!
  const emailChangeRes = await postJson(`${server.baseUrl}/api/auth/profile`, {
    displayName: 'Advogada Vitima',
    email: 'victim-r17-updated@example.test',
    currentPassword: victim.password,
    mfaCode: victim.recoveryCodes.shift()
  }, {
    Cookie: `${victimSessionA}; keller_trusted=forged-dummy-value`,
    'X-CSRF-Token': victimCsrfA,
    'User-Agent': 'AttackerUA/9.9'
  });
  assert.equal(emailChangeRes.status, 200);

  const loginAAfterForgedEmailChange = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: victim.username,
    password: victim.password
  }, { Cookie: victimTrustedA, 'User-Agent': 'VictimLaptopA/1.0' });
  assert.equal(loginAAfterForgedEmailChange.status, 401, 'Cookie forjado não pode impedir revogação de trustedDevices na troca de e-mail');

  // Evictor revoga todos os seus dispositivos via DELETE /api/auth/trusted-devices
  const revokeAllEvictor = await fetch(`${server.baseUrl}/api/auth/trusted-devices`, {
    method: 'DELETE',
    headers: { Cookie: evictorSession, 'X-CSRF-Token': evictorCsrf }
  });
  assert.equal(revokeAllEvictor.status, 200);
  assert.equal((await revokeAllEvictor.json()).revokedCount, 5);

  // R17B-P2-02: POST /api/auth/mfa/disable renova sessão + csrfToken e limpa atrium_session/keller_trusted
  const mfaUser = await createActiveMember({
    username: 'mfa.disable.usr',
    displayName: 'Advogada MFA Disable',
    email: 'mfa-disable-r17@example.test',
    officeRoleId: 'associate'
  });
  const disableRes = await postJson(`${server.baseUrl}/api/auth/mfa/disable`, {
    password: mfaUser.password,
    recoveryCode: mfaUser.recoveryCodes.shift()
  }, mfaUser.headers);
  assert.equal(disableRes.status, 200);
  const disableBody = await disableRes.json();
  assert.equal(disableBody.mfaEnabled, false);
  assert.ok(disableBody.csrfToken, 'mfa/disable deve retornar novo csrfToken');
  const disableSetCookies = getSetCookies(disableRes);
  const newMfaSession = extractCookie(disableRes, 'keller_session');
  assert.ok(newMfaSession && newMfaSession !== mfaUser.cookie, 'mfa/disable deve emitir nova sessão');
  assert.ok(disableSetCookies.some(c => c.startsWith('atrium_session=;') && c.includes('Max-Age=0')), 'mfa/disable deve limpar atrium_session legado');
  assert.ok(disableSetCookies.some(c => c.startsWith('keller_trusted=;') && c.includes('Max-Age=0')), 'mfa/disable deve limpar keller_trusted');

  // Chamada imediata a GET /api/auth/mfa/status com a nova sessão retorna 200 (não 401!)
  const mfaStatusNew = await fetch(`${server.baseUrl}/api/auth/mfa/status`, {
    headers: { Cookie: newMfaSession }
  });
  assert.equal(mfaStatusNew.status, 200);
  assert.equal((await mfaStatusNew.json()).mfaEnabled, false);

  // Sessão antiga foi revogada (401)
  const mfaStatusOld = await fetch(`${server.baseUrl}/api/auth/mfa/status`, {
    headers: { Cookie: mfaUser.cookie }
  });
  assert.equal(mfaStatusOld.status, 401);

  // R17B-P3-03: POST /api/auth/password/change limpa atrium_session legado
  const pwChangeRes = await postJson(`${server.baseUrl}/api/auth/password/change`, {
    currentPassword: mfaUser.password,
    newPassword: SYNTH_NEW_PASSWORD
  }, { Cookie: newMfaSession, 'X-CSRF-Token': disableBody.csrfToken });
  assert.equal(pwChangeRes.status, 200);
  const pwChangeCookies = getSetCookies(pwChangeRes);
  assert.ok(pwChangeCookies.some(c => c.startsWith('atrium_session=;') && c.includes('Max-Age=0')), '/password/change deve limpar atrium_session legado');

  // R17B-P2-05: conta inactive com MFA não revela status 403 antes de validar TOTP
  const inactiveUser = await createActiveMember({
    username: 'inactive.mfa.r17',
    displayName: 'Advogada Inativa R17',
    email: 'inactive-mfa-r17@example.test',
    officeRoleId: 'associate'
  });
  const deactInactive = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
    userId: inactiveUser.id,
    status: 'inactive',
    ...nextStepUp()
  }, masterHeaders);
  assert.equal(deactInactive.status, 200);

  const inactiveNoTotp = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: inactiveUser.username,
    password: inactiveUser.password
  });
  assert.equal(inactiveNoTotp.status, 401, 'Conta inactive com MFA sem TOTP deve retornar 401 genérico');
  assert.equal((await inactiveNoTotp.json()).message, 'Usuário ou senha inválido.');

  const inactiveWithTotp = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: inactiveUser.username,
    password: inactiveUser.password,
    code: generateTotp(inactiveUser.secret)
  });
  assert.equal(inactiveWithTotp.status, 403, 'Conta inactive com MFA + TOTP válido preserva 403');
});

test('R17B-P2-03: scripts/state-doctor.mjs e scripts/dedupe-contacts.mjs preservam 0600/0700 sem backup em /tmp', async t => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'senda-r17-scripts-'));
  t.after(async () => { await rm(tmpRoot, { recursive: true, force: true }); });

  const encKey = randomBytes(32).toString('base64');
  const sessSecret = randomBytes(48).toString('base64url');
  const doctorDataDir = path.join(tmpRoot, 'doctor-data');
  await mkdir(doctorDataDir, { recursive: true, mode: 0o700 });

  const sec = new SecurityManager({
    dataDirectory: doctorDataDir,
    sessionSecret: sessSecret,
    encryptionKey: encKey,
    secureCookies: false
  });
  await sec.init();
  const legacyState = {
    schemaVersion: 1,
    version: 1,
    terms: [],
    sources: [],
    intimations: [],
    tasks: [],
    processes: [],
    agenda: [],
    audit: [],
    contacts: [],
    settings: {}
  };
  const envelope = {
    version: 1,
    schemaVersion: 1,
    algorithm: 'aes-256-gcm',
    revision: 'rev-legacy-1',
    encrypted: sec.encrypt(JSON.stringify(legacyState)),
    updatedAt: new Date().toISOString()
  };
  const statePath = path.join(doctorDataDir, 'app-state.json');
  await writeFile(statePath, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 });

  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'state-doctor.mjs'), 'migrate'], {
    env: {
      ...process.env,
      ATRIUM_DATA_DIR: doctorDataDir,
      AUTH_ENCRYPTION_KEY: encKey,
      AUTH_SESSION_SECRET: sessSecret
    },
    stdio: 'pipe'
  });

  if (process.platform !== 'win32') {
    const stateMode = (await stat(statePath)).mode & 0o777;
    assert.equal(stateMode, 0o600, `app-state.json após state-doctor migrate deve ser 0600 (obtido ${stateMode.toString(8)})`);
    const migDir = path.join(doctorDataDir, 'migrations', 'pre-migration');
    const migDirMode = (await stat(migDir)).mode & 0o777;
    assert.equal(migDirMode, 0o700, `migrations/pre-migration deve ser 0700 (obtido ${migDirMode.toString(8)})`);
  }

  // Agora valida scripts/dedupe-contacts.mjs --execute em diretório sintético com 2 contatos duplicados
  const dedupeDataDir = path.join(tmpRoot, 'dedupe-data');
  await mkdir(dedupeDataDir, { recursive: true, mode: 0o700 });
  const tenantManager = new TenantManager({
    dataDirectory: dedupeDataDir,
    sessionSecret: sessSecret,
    encryptionKey: encKey
  });
  await tenantManager.init();
  const createdTenant = await tenantManager.createTenant({
    slug: 'escritorio-sintetico-r17',
    name: 'Escritório Sintético R17',
    ownerName: 'Advogada Teste R17',
    ownerEmail: 'owner-r17@example.test',
    password: SYNTH_PASSWORD
  });
  const tenantDir = tenantManager.getTenantDataDir(createdTenant.tenant.id);
  await mkdir(tenantDir, { recursive: true, mode: 0o700 });
  const sec2 = new SecurityManager({
    dataDirectory: tenantDir,
    sessionSecret: sessSecret,
    encryptionKey: encKey,
    secureCookies: false
  });
  await sec2.init();
  const dedupeState = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    version: CURRENT_SCHEMA_VERSION,
    terms: [],
    sources: [],
    intimations: [],
    tasks: [],
    processes: [],
    agenda: [],
    audit: [],
    contacts: [
      { id: 'c1', name: 'Cliente Teste Sintético', document: '000.000.000-00', email: 'cliente@example.test' },
      { id: 'c2', name: 'Cliente Teste Sintético', document: '000.000.000-00', email: 'cliente@example.test' }
    ],
    settings: {}
  };
  const dedupeStatePath = path.join(tenantDir, 'app-state.json');
  await writeFile(dedupeStatePath, JSON.stringify({
    version: CURRENT_SCHEMA_VERSION,
    revision: 'rev-dedupe-1',
    encrypted: sec2.encrypt(JSON.stringify(dedupeState)),
    updatedAt: new Date().toISOString()
  }, null, 2), { encoding: 'utf8', mode: 0o600 });

  const dedupeOut = execFileSync(process.execPath, [
    path.join(ROOT, 'scripts', 'dedupe-contacts.mjs'),
    '--data-dir', dedupeDataDir,
    '--execute',
    '--json'
  ], {
    env: {
      ...process.env,
      AUTH_ENCRYPTION_KEY: encKey,
      AUTH_SESSION_SECRET: sessSecret
    },
    encoding: 'utf8'
  });
  const dedupeReport = JSON.parse(dedupeOut);
  const tenantReport = dedupeReport.tenants[0];
  assert.ok(tenantReport.backup, 'dedupe-contacts deve gerar backup');
  assert.ok(tenantReport.backup.startsWith(path.join(dedupeDataDir, 'backups', 'dedupe-')), 'Backup de dedupe-contacts deve ficar sob <dataDir>/backups/, nunca em /tmp');
  if (process.platform !== 'win32') {
    const fileMode = (await stat(dedupeStatePath)).mode & 0o777;
    assert.equal(fileMode, 0o600, `app-state.json após dedupe-contacts deve ser 0600 (obtido ${fileMode.toString(8)})`);
    const backupDirMode = (await stat(path.dirname(tenantReport.backup))).mode & 0o777;
    assert.equal(backupDirMode, 0o700, `diretório de backup de dedupe-contacts deve ser 0700 (obtido ${backupDirMode.toString(8)})`);
  }
});

test('R17B-P1-04, P2-04, P3-01, P3-02, P3-04 e R16C P3: contratos estáticos e unitários', async () => {
  // 1. iniciar-coletor.bat sem BOM UTF-8 e propagando ERRORLEVEL
  const batBuf = await readFile(path.join(ROOT, 'scripts', 'windows', 'iniciar-coletor.bat'));
  assert.equal(batBuf[0] === 0xEF && batBuf[1] === 0xBB && batBuf[2] === 0xBF, false, 'iniciar-coletor.bat não pode ter BOM UTF-8');
  const batText = batBuf.toString('utf8');
  assert.match(batText, /set COLLECTOR_EXIT=%ERRORLEVEL%/);
  assert.match(batText, /exit \/b %COLLECTOR_EXIT%/);

  // 2. packaging/arch/PKGBUILD com licença MIT
  const pkgbuild = await readFile(path.join(ROOT, 'packaging', 'arch', 'PKGBUILD'), 'utf8');
  assert.match(pkgbuild, /license=\('MIT'\)/);
  assert.equal(pkgbuild.includes('FSL-1.1'), false);

  // 3. packaging/linux/install.sh válido em bash -n, valida --version e fail-closed em SHA256SUMS.txt
  execFileSync('bash', ['-n', path.join(ROOT, 'packaging', 'linux', 'install.sh')], { stdio: 'pipe' });
  const installSh = await readFile(path.join(ROOT, 'packaging', 'linux', 'install.sh'), 'utf8');
  assert.match(installSh, /\^v\?\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
  assert.match(installSh, /if \[ -z "\$SUMS_URL" \]; then[\s\S]*?exit 1/);
  assert.match(installSh, /if \[ -z "\$EXPECTED" \]; then[\s\S]*?exit 1/);

  assert.match(installSh, /tr -d '\\r' < "\$TMP_DIR\/SHA256SUMS\.download"/);

  // 4. install.ps1 na versão do pacote e com Get-FileHash SHA256 + SHA256SUMS.txt
  const installPs1 = await readFile(path.join(ROOT, 'install.ps1'), 'utf8');
  const { version } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(installPs1.includes(`$ReleaseTag = 'v${version}'`), 'install.ps1 acompanha a versão do pacote');
  assert.match(installPs1, /SHA256SUMS\.txt/);
  assert.match(installPs1, /Get-FileHash[\s\S]*-Algorithm\s+SHA256/);

  // 4b. O pacote do install.ps1 é um ativo da release e entra em SHA256SUMS.txt
  const releaseWorkflow = await readFile(path.join(ROOT, '.github', 'workflows', 'desktop-release.yml'), 'utf8');
  assert.match(installPs1, /\$archiveName = "Atrium-Senda-\$\(\$ReleaseTag\.Substring\(1\)\)\.zip"/);
  assert.match(installPs1, /releases\/download\/\$ReleaseTag\/\$archiveName/);
  assert.equal(installPs1.includes('/archive/refs/tags/'), false);
  assert.match(releaseWorkflow, /--output "dist\/Atrium-Senda-\$\{VERSION\}\.zip"/);
  assert.match(releaseWorkflow, /files: \|\s+dist\/Atrium-Senda-\*\.zip/);
  assert.ok(
    releaseWorkflow.indexOf('gh release download') > releaseWorkflow.indexOf('softprops/action-gh-release'),
    'as somas são calculadas depois de publicar todos os ativos'
  );
  assert.match(releaseWorkflow, /sha256sum -- \*\) > dist\/SHA256SUMS\.txt/);

  // 4c. Shell desktop: segredos fail-closed, navegação restrita e atualização só com aviso
  const shell = await readFile(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
  const navigation = await readFile(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'navigation.rs'), 'utf8');
  assert.equal(shell.includes('fallback_entropy'), false);
  assert.match(shell, /fn generate_secret\(\) -> Result<String, String>/);
  assert.match(shell, /options\.mode\(0o600\)/);
  assert.match(shell, /builder\.mode\(0o700\)/);
  assert.match(shell, /\.plugin\(navigation_guard\(/);
  assert.match(shell, /\.on_navigation\(/);
  assert.match(navigation, /active_port != 0 && port == Some\(active_port\)/);
  assert.equal(/download_and_install|\.restart\(\)/.test(shell), false);
  assert.match(shell, /"atrium:update-available"/);
  assert.match(shell, /\.env\("ATRIUM_DATA_DIR", data_dir\(\)\?\)/);
  assert.match(shell, /\.env_remove\("JURISFLOW_DATA_DIR"\)/);

  // 5. desktop/scripts/build-desktop-resources.mjs sem trava basename e com verificação SHASUMS256.txt
  const buildDesktop = await readFile(path.join(ROOT, 'desktop', 'scripts', 'build-desktop-resources.mjs'), 'utf8');
  assert.equal(buildDesktop.includes("path.basename(root) !== 'Atrium-Senda'"), false);
  assert.match(buildDesktop, /rootPkg\?\.name !== 'atrium-senda'/);
  assert.match(buildDesktop, /SHASUMS256\.txt/);
  assert.match(buildDesktop, /createHash\('sha256'\)/);

  // 6. css/views/ui-v2/processes.css: #processTable thead oculto com display: none (sem left: -9999px)
  const processesCss = await readFile(path.join(ROOT, 'css', 'views', 'ui-v2', 'processes.css'), 'utf8');
  assert.match(processesCss, /#processTable thead\s*\{\s*display:\s*none;\s*\}/);
  assert.equal(processesCss.includes('left: -9999px'), false);

  // 7. R16C P3 (REV16C-OBS-01): rpvAmount em PROCESS_FINANCE_FIELDS e SECRETARY_REDACTED_PROCESS_FIELDS
  assert.equal(PROCESS_FINANCE_FIELDS.includes('rpvAmount'), true);
  assert.equal(SECRETARY_REDACTED_PROCESS_FIELDS.includes('rpvAmount'), true);

  // 8. R16C P3 (REV16C-OBS-03): simetria de null em validateAppState + status 'paga'
  const baseValid = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    terms: [],
    sources: [],
    intimations: [],
    tasks: [],
    processes: [],
    agenda: [],
    audit: [],
    contacts: [],
    financialEntries: [
      { id: 'fe-1', description: null, amount: 100, status: 'paga' }
    ],
    leads: [
      { id: 'lead-1', client: 'Cliente Teste', name: null, origin: null, notes: null, status: null, estimatedFee: null, registeredAt: null }
    ],
    settings: {}
  };
  assert.doesNotThrow(() => validateAppState(baseValid, CURRENT_SCHEMA_VERSION));
  assert.throws(() => validateAppState({
    ...baseValid,
    leads: [{ id: 'lead-bad', client: null, status: 'novo' }]
  }, CURRENT_SCHEMA_VERSION));
});
