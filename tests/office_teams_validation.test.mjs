/**
 * Rodada 65B — P4-R65A-01: validação de tipos em POST/PATCH /api/office/teams.
 * 100% Node puro, sem navegador; dados e credenciais sintéticos.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { postJson, startTestServer } from './helpers.mjs';

const PASSWORD = 'Senha-Teams-R65B-2026!';
const TEAM_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

function authHeaders(session) {
  return { Cookie: session.cookie, 'X-CSRF-Token': session.csrf, ...TEAM_HEADERS };
}

async function createPrimary(baseUrl) {
  let res = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'titular_r65b', displayName: 'Advogada Teste Titular', email: 'titular.r65b@example.test',
    oab: 'OAB/RS 000000', oabUf: 'RS', password: PASSWORD, workspaceName: 'Escritório Teste R65B'
  });
  const pending = await res.json();
  assert.equal(res.status, 200, JSON.stringify(pending));
  res = await postJson(`${baseUrl}/api/auth/setup/verify`, { setupToken: pending.setupToken, skipMfa: true });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  return {
    cookie: res.headers.get('set-cookie').split(';')[0],
    csrf: verified.csrfToken,
    id: verified.user?.id
  };
}

async function request(baseUrl, method, pathname, body, session) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: session ? authHeaders(session) : TEAM_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('P4-R65A-01: POST/PATCH /api/office/teams recusam tipos inválidos sem coerção', async () => {
  const server = await startTestServer({ env: { BETA_DISABLE_AUTOMATIONS: 'true' } });
  try {
    const principal = await createPrimary(server.baseUrl);
    const listTeams = async () => (await request(server.baseUrl, 'GET', '/api/office/teams', undefined, principal)).body.teams || [];

    // POST: tipos inválidos em name, description e memberIds → 400 e nada persistido.
    const badPosts = [
      { name: {}, description: [], memberIds: 'x' },
      { name: { toString: () => 'Equipe Coerção' } },
      { name: ['Equipe Lista'] },
      { name: 123 },
      { name: true },
      { name: null },
      { name: '   ' },
      { name: 'Equipe Tipos', description: {} },
      { name: 'Equipe Tipos', description: [] },
      { name: 'Equipe Tipos', description: 123 },
      { name: 'Equipe Tipos', description: true },
      { name: 'Equipe Tipos', description: null },
      { name: 'Equipe Tipos', memberIds: 'x' },
      { name: 'Equipe Tipos', memberIds: 'usr-invalido' },
      { name: 'Equipe Tipos', memberIds: {} },
      { name: 'Equipe Tipos', memberIds: 123 },
      { name: 'Equipe Tipos', memberIds: true },
      { name: 'Equipe Tipos', memberIds: null },
      { name: 'Equipe Tipos', memberIds: [123] },
      { name: 'Equipe Tipos', memberIds: [{}] },
      { name: 'Equipe Tipos', memberIds: [null] },
      { name: 'Equipe Tipos', memberIds: ['usr-invalido'] }
    ];
    for (const payload of badPosts) {
      const res = await request(server.baseUrl, 'POST', '/api/office/teams', payload, principal);
      assert.equal(res.status, 400, `POST ${JSON.stringify(payload)} deve responder 400 (recebido ${res.status}: ${JSON.stringify(res.body)})`);
      assert.ok(res.body.message, 'mensagem de erro deve explicar o tipo inválido');
    }
    assert.deepEqual(await listTeams(), [], 'POST inválido não pode persistir equipe');

    // POST legítimo com tipos corretos e membro ativo.
    const created = await request(server.baseUrl, 'POST', '/api/office/teams', {
      name: '  Equipe Válida R65B  ', description: '  Descrição sintética  ', memberIds: [principal.id]
    }, principal);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.team.name, 'Equipe Válida R65B');
    assert.equal(created.body.team.description, 'Descrição sintética');
    assert.deepEqual(created.body.team.memberIds, [principal.id]);
    const teamId = created.body.team.id;

    // Duplicidade e tamanho continuam valendo.
    const duplicate = await request(server.baseUrl, 'POST', '/api/office/teams', { name: 'equipe válida r65b' }, principal);
    assert.equal(duplicate.status, 409);
    const tooShort = await request(server.baseUrl, 'POST', '/api/office/teams', { name: 'X' }, principal);
    assert.equal(tooShort.status, 400);

    // PATCH: tipos inválidos → 400 e equipe preservada sem coerção.
    const patchPath = `/api/office/teams/${encodeURIComponent(teamId)}`;
    const badPatches = [
      { memberIds: 'usr-invalido' },
      { memberIds: 'x' },
      { memberIds: {} },
      { memberIds: 123 },
      { memberIds: true },
      { memberIds: null },
      { memberIds: [123] },
      { memberIds: [{}] },
      { memberIds: ['usr-invalido'] },
      { name: {} },
      { name: ['Equipe'] },
      { name: 123 },
      { name: true },
      { name: null },
      { name: '   ' },
      { name: 'Equipe Nova', description: [] },
      { description: {} },
      { description: 123 },
      { description: true },
      { description: null }
    ];
    for (const payload of badPatches) {
      const res = await request(server.baseUrl, 'PATCH', patchPath, payload, principal);
      assert.equal(res.status, 400, `PATCH ${JSON.stringify(payload)} deve responder 400 (recebido ${res.status}: ${JSON.stringify(res.body)})`);
      assert.ok(res.body.message, 'mensagem de erro deve explicar o tipo inválido');
    }
    const [preserved] = await listTeams();
    assert.equal(preserved.name, 'Equipe Válida R65B');
    assert.equal(preserved.description, 'Descrição sintética');
    assert.deepEqual(preserved.memberIds, [principal.id], 'PATCH inválido não pode alterar memberIds');

    // PATCH legítimo (campos opcionais) e duplicidade.
    const patched = await request(server.baseUrl, 'PATCH', patchPath, {
      name: 'Equipe Editada R65B', description: 'Editada', memberIds: []
    }, principal);
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.team.name, 'Equipe Editada R65B');
    assert.equal(patched.body.team.description, 'Editada');
    assert.deepEqual(patched.body.team.memberIds, []);
    const other = await request(server.baseUrl, 'POST', '/api/office/teams', { name: 'Outra Equipe R65B' }, principal);
    assert.equal(other.status, 201);
    const dupPatch = await request(server.baseUrl, 'PATCH', patchPath, { name: 'outra equipe r65b' }, principal);
    assert.equal(dupPatch.status, 409);
    // Sem membros/descrição continua válido no PATCH.
    const onlyName = await request(server.baseUrl, 'PATCH', patchPath, { name: 'Equipe Só Nome R65B' }, principal);
    assert.equal(onlyName.status, 200, JSON.stringify(onlyName.body));
    assert.equal(onlyName.body.team.name, 'Equipe Só Nome R65B');

    // RBAC/CSRF preservados: sem sessão → 401; sem CSRF → 403.
    const anonymous = await request(server.baseUrl, 'POST', '/api/office/teams', { name: 'Equipe Anônima' });
    assert.equal(anonymous.status, 401);
    const noCsrf = await request(server.baseUrl, 'POST', '/api/office/teams', { name: 'Equipe Sem CSRF' }, { cookie: principal.cookie });
    assert.equal(noCsrf.status, 403);
  } finally {
    await server.stop();
  }
});
