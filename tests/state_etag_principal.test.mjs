import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { generateTotp } from '../lib/security.mjs';
import { handleStateRoute } from '../lib/http/state-routes.mjs';
import { startTestServer, postJson } from './helpers.mjs';

// Contrato: /api/state é projetado por principal (escopo privado/papéis). O ETag
// precisa ser escopado à identidade e o 304 só pode reutilizar o corpo do MESMO
// principal — caso contrário um cache de navegador replaya o corpo filtrado de
// outro membro (mesma URL, sem Vary). Ver run-5 v16.
const server = await startTestServer();
try {
  let res = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'admin_etag', displayName: 'Admin Etag', email: 'etag-admin@example.test', password: 'Senha-Admin-2026!'
  });
  const setup = await res.json();
  res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken, code: generateTotp(setup.manualSecret)
  });
  const adminCookie = res.headers.get('set-cookie').split(';')[0];
  const adminCsrf = (await res.json()).csrfToken;
  const adminAuth = { Cookie: adminCookie };

  // Segundo membro no MESMO workspace (mesma revisão de estado).
  res = await postJson(`${server.baseUrl}/api/auth/register`, {
    username: 'membro_etag', displayName: 'Membro Etag', email: 'etag-membro@example.test', password: 'Senha-Membro-2026!'
  }, { ...adminAuth, 'X-CSRF-Token': adminCsrf });
  const registration = await res.json();
  res = await postJson(`${server.baseUrl}/api/auth/register/verify`, { setupToken: registration.setupToken, skipMfa: true });
  assert.equal(res.status, 200, 'verificação do membro deve concluir');

  // Aprovação administrativa (reautenticação exige senha + TOTP do admin).
  res = await fetch(`${server.baseUrl}/api/auth/users`, { headers: adminAuth });
  const member = (await res.json()).users.find(user => user.username === 'membro_etag');
  assert.ok(member?.id, 'membro pendente deve aparecer na lista de usuários');
  res = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
    userId: member.id, status: 'active', password: 'Senha-Admin-2026!', code: generateTotp(setup.manualSecret, Math.floor(Date.now() / 30_000) + 1)
  }, { ...adminAuth, 'X-CSRF-Token': adminCsrf });
  assert.equal(res.status, 200, 'admin deve aprovar o membro');

  res = await postJson(`${server.baseUrl}/api/auth/login`, { username: 'membro_etag', password: 'Senha-Membro-2026!' });
  assert.equal(res.status, 200, 'login do membro (sem MFA) deve funcionar');
  const memberAuth = { Cookie: res.headers.get('set-cookie').split(';')[0] };

  // Popula estado para existir revisão oficial (o ETag deriva da revisão).
  res = await postJson(`${server.baseUrl}/api/state`, { state: { tasks: [{ id: 't1', title: 'Tarefa ETag' }] } }, { ...adminAuth, 'X-CSRF-Token': adminCsrf });
  assert.equal(res.status, 200, 'estado inicial deve ser salvo');

  const adminState = await fetch(`${server.baseUrl}/api/state`, { headers: adminAuth });
  const memberState = await fetch(`${server.baseUrl}/api/state`, { headers: memberAuth });
  assert.equal(adminState.status, 200);
  assert.equal(memberState.status, 200);
  const etagAdmin = adminState.headers.get('etag');
  const etagMember = memberState.headers.get('etag');
  assert.ok(etagAdmin && etagMember, 'ETag deve estar presente');
  assert.notEqual(etagAdmin, etagMember, 'ETag deve ser escopado ao principal (mesma revisão)');
  assert.match(String(adminState.headers.get('vary') || ''), /cookie/i, 'Vary deve incluir Cookie');

  const revalid = await fetch(`${server.baseUrl}/api/state`, { headers: { ...adminAuth, 'If-None-Match': etagAdmin } });
  assert.equal(revalid.status, 304, 'mesmo principal deve continuar recebendo 304');

  const revalidWeak = await fetch(`${server.baseUrl}/api/state`, { headers: { ...adminAuth, 'If-None-Match': `W/${etagAdmin}` } });
  assert.equal(revalidWeak.status, 304, 'ETag fraco do mesmo principal deve receber 304');

  const cross = await fetch(`${server.baseUrl}/api/state`, { headers: { ...memberAuth, 'If-None-Match': etagAdmin } });
  assert.notEqual(cross.status, 304, 'ETag de outro principal não pode gerar 304 (replay de corpo)');

  // Mudança de equipe (teamIds) deve alterar ETag e nunca devolver 304 stale.
  const teamRes = await postJson(`${server.baseUrl}/api/office/teams`, { name: 'Equipe Cível' }, { ...adminAuth, 'X-CSRF-Token': adminCsrf });
  assert.equal(teamRes.status, 201, 'admin deve criar equipe');
  const teamId = (await teamRes.json()).team.id;
  const assignTeamRes = await fetch(`${server.baseUrl}/api/office/members/${member.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...adminAuth, 'X-CSRF-Token': adminCsrf },
    body: JSON.stringify({ teamIds: [teamId] })
  });
  assert.equal(assignTeamRes.status, 200, 'admin deve vincular membro à equipe');
  const memberAfterTeam = await fetch(`${server.baseUrl}/api/state`, { headers: { ...memberAuth, 'If-None-Match': etagMember } });
  assert.equal(memberAfterTeam.status, 200, 'mudança de equipe deve invalidar ETag e responder 200');
  const etagMemberAfterTeam = memberAfterTeam.headers.get('etag');
  assert.notEqual(etagMemberAfterTeam, etagMember, 'ETag deve mudar após alteração de teamIds');

  // Mudança de memberKind/papel revoga a sessão anterior (R33A-P1-03) e, após novo login,
  // deve alterar o ETag e nunca devolver 304 stale.
  const roleRes = await fetch(`${server.baseUrl}/api/office/members/${member.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...adminAuth, 'X-CSRF-Token': adminCsrf },
    body: JSON.stringify({ memberKind: 'staff', officeRoleId: 'paralegal' })
  });
  assert.equal(roleRes.status, 200, `admin deve alterar memberKind/papel do membro (${roleRes.status}: ${await roleRes.text()})`);
  const staleSessionRes = await fetch(`${server.baseUrl}/api/state`, { headers: { ...memberAuth, 'If-None-Match': etagMemberAfterTeam } });
  assert.equal(staleSessionRes.status, 401, 'mudança de papel deve revogar a sessão anterior do membro');
  const reloginRes = await postJson(`${server.baseUrl}/api/auth/login`, { username: 'membro_etag', password: 'Senha-Membro-2026!' });
  assert.equal(reloginRes.status, 200, 'membro deve conseguir autenticar novamente após mudança de papel');
  const memberAuthAfterRole = { Cookie: reloginRes.headers.get('set-cookie').split(';')[0] };
  const memberAfterKind = await fetch(`${server.baseUrl}/api/state`, { headers: { ...memberAuthAfterRole, 'If-None-Match': etagMemberAfterTeam } });
  assert.equal(memberAfterKind.status, 200, 'mudança de memberKind/papel deve invalidar ETag e responder 200');
  assert.notEqual(memberAfterKind.headers.get('etag'), etagMemberAfterTeam, 'ETag deve mudar após alteração de memberKind');

  // Mudança de revisão deve alterar ETag e nunca devolver 304 stale.
  const currentStateRes = await fetch(`${server.baseUrl}/api/state`, { headers: adminAuth });
  const currentStateBody = await currentStateRes.json();
  const etagBeforeRev = currentStateRes.headers.get('etag');
  const save2 = await postJson(
    `${server.baseUrl}/api/state`,
    { revision: currentStateBody.revision, state: { ...currentStateBody.state, tasks: [{ id: 't1', title: 'Tarefa ETag' }, { id: 't2', title: 'Nova Tarefa' }] } },
    { ...adminAuth, 'X-CSRF-Token': adminCsrf }
  );
  assert.equal(save2.status, 200);
  const adminAfterRev = await fetch(`${server.baseUrl}/api/state`, { headers: { ...adminAuth, 'If-None-Match': etagBeforeRev } });
  assert.equal(adminAfterRev.status, 200, 'mudança de revisão deve invalidar ETag e responder 200');
  assert.notEqual(adminAfterRev.headers.get('etag'), etagBeforeRev, 'ETag deve mudar após nova revisão');

  // Fast-path 304: não executa projeção pesada e invalida na virada de dia em America/Sao_Paulo.
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-20T23:59:50-03:00').getTime() });
  try {
    let projectionCalls = 0;
    const makeRes = () => {
      const headers = new Map();
      return {
        statusCode: 0,
        headers,
        setHeader(k, v) { headers.set(String(k).toLowerCase(), v); },
        getHeader(k) { return headers.get(String(k).toLowerCase()); },
        writeHead(status, extra = {}) {
          this.statusCode = status;
          for (const [k, v] of Object.entries(extra)) headers.set(String(k).toLowerCase(), v);
        },
        end() { return this; }
      };
    };
    const fakeSession = {
      workspaceId: 'ws-1',
      username: 'adv_fast',
      role: 'admin',
      officeRoleId: 'partner',
      memberKind: 'lawyer',
      isPrincipal: false,
      teamIds: ['t-b', 't-a'],
      permissions: ['processes.read']
    };
    const fakeCtx = {
      assertAuthenticated: () => fakeSession,
      readPublicAppStateEnvelope: async () => ({ stateStatus: 'READY', revision: 'rev-1', state: { processes: [], contacts: [], tasks: [] } }),
      security: {
        officeProfile: () => ({ accessMode: 'enforced' }),
        listTeams: () => { projectionCalls += 1; return []; }
      },
      applySecurityHeaders: () => {},
      buildProcessIndex: () => { projectionCalls += 1; return new Map(); },
      buildContactIndex: () => { projectionCalls += 1; return new Map(); },
      filterPrivateScopeState: s => { projectionCalls += 1; return s; },
      filterOfficeState: s => { projectionCalls += 1; return s; },
      filterSecretaryRestrictedState: s => { projectionCalls += 1; return s; },
      officeStats: () => { projectionCalls += 1; return { overdueTasks: 0 }; },
      json: (res, status, payload, extra = {}) => { res.writeHead(status, extra); res.body = payload; return res; }
    };

    const url = new URL('http://localhost/api/state');
    const res200 = makeRes();
    await handleStateRoute(fakeCtx, { method: 'GET', headers: {} }, res200, url);
    assert.equal(res200.statusCode, 200);
    const day1Etag = res200.getHeader('etag');
    assert.ok(day1Etag && projectionCalls > 0);

    // 304 no mesmo dia BRT não pode executar projeção
    projectionCalls = 0;
    const res304 = makeRes();
    await handleStateRoute(fakeCtx, { method: 'GET', headers: { 'if-none-match': day1Etag } }, res304, url);
    assert.equal(res304.statusCode, 304);
    assert.equal(projectionCalls, 0, 'fast-path 304 não deve executar projeção de acesso ou officeStats');

    // Virada de dia BRT (2026-10-21 00:00:10 -03:00) deve invalidar ETag e responder 200
    mock.timers.tick(20_000);
    const resNextDay = makeRes();
    await handleStateRoute(fakeCtx, { method: 'GET', headers: { 'if-none-match': day1Etag } }, resNextDay, url);
    assert.equal(resNextDay.statusCode, 200, 'virada de dia BRT deve invalidar ETag para atualizar overdueTasks');
    assert.notEqual(resNextDay.getHeader('etag'), day1Etag, 'ETag deve mudar na virada de dia BRT');
  } finally {
    mock.timers.reset();
  }

  console.log('state_etag_principal: PASS');
} finally {
  await server.stop();
}
process.exit(0);
