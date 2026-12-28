import assert from 'node:assert/strict';
import { postJson, startTestServer } from './helpers.mjs';

// R55B-02: assertAdmin padrão deve usar mensagem genérica de permissão administrativa,
// não a mensagem específica da integração de e-mail. Rotas de e-mail continuam com a
// mensagem própria passada explicitamente. Fixtures 100% sintéticas.

const PASSWORD = 'Senha-Sintetica-R55C-2026!';
const COLLAB_PASSWORD = 'Senha-Colab-R55C-2026!';

console.log('\n=== R55B-02: mensagem padrão de assertAdmin ===\n');

const server = await startTestServer();
try {
  const authHeaders = (cookie, csrf) => ({ Cookie: cookie, 'X-CSRF-Token': csrf });
  const cookieOf = response => response.headers.get('set-cookie').split(';')[0];

  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'admin_r55c',
    displayName: 'Advogada Teste',
    email: 'admin.r55c@example.test',
    password: PASSWORD
  });
  let payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));

  response = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: payload.setupToken,
    skipMfa: true
  });
  payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  const admin = { cookie: cookieOf(response), csrf: payload.csrfToken };
  assert.ok(admin.cookie && admin.csrf, 'Sessão administrativa sintética incompleta.');

  response = await postJson(`${server.baseUrl}/api/auth/register`, {
    username: 'colab_r55c',
    displayName: 'Colaborador Teste',
    email: 'colab.r55c@example.test',
    password: COLLAB_PASSWORD,
    officeRoleId: 'associate'
  }, authHeaders(admin.cookie, admin.csrf));
  payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));

  response = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
    setupToken: payload.setupToken,
    skipMfa: true
  });
  payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));

  const users = await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: admin.cookie } })).json();
  const collaborator = users.users.find(user => user.username === 'colab_r55c');
  assert.ok(collaborator?.id, 'Colaborador sintético deve constar na listagem.');

  response = await postJson(`${server.baseUrl}/api/admin/users/role`, {
    userId: collaborator.id,
    status: 'active',
    password: PASSWORD
  }, authHeaders(admin.cookie, admin.csrf));
  payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));

  response = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: 'colab_r55c',
    password: COLLAB_PASSWORD
  });
  payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  const collaboratorSession = { cookie: cookieOf(response), csrf: payload.csrfToken };
  assert.ok(collaboratorSession.cookie && collaboratorSession.csrf, 'Sessão do colaborador incompleta.');

  // Registro de integrante por colaborador: 403 com message administrativa genérica.
  response = await postJson(`${server.baseUrl}/api/auth/register`, {
    username: 'outro_r55c',
    displayName: 'Outro Teste',
    email: 'outro.r55c@example.test',
    password: 'Senha-Outro-R55C-2026!',
    officeRoleId: 'associate'
  }, authHeaders(collaboratorSession.cookie, collaboratorSession.csrf));
  payload = await response.json();
  assert.equal(response.status, 403, JSON.stringify(payload));
  assert.equal(payload.message, 'Apenas administradores podem cadastrar integrantes.');
  assert.doesNotMatch(payload.message, /e-mail/i, 'Registro de integrante não pode citar integração de e-mail.');

  // Rota de e-mail mantém sua mensagem própria de contrato.
  response = await postJson(`${server.baseUrl}/api/integrations/email/configure`, {
    host: 'smtp.example.test',
    port: 465,
    user: 'teste@example.test',
    password: 'Senha-Smtp-Sintetica-2026!',
    fromAddress: 'teste@example.test'
  }, authHeaders(collaboratorSession.cookie, collaboratorSession.csrf));
  payload = await response.json();
  assert.equal(response.status, 403, JSON.stringify(payload));
  assert.equal(payload.message, 'Você não possui permissão para administrar a integração de e-mail.');

  console.log('[PASS] Mensagem padrão administrativa genérica e contrato de e-mail preservado.\n');
} finally {
  await server.stop();
}
