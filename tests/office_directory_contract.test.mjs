import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// Contrato atual do diretório de membros (R51B-P4-03): GET /api/office e
// GET /api/auth/users devolvem o diretório completo de publicUser para membro
// autenticado do mesmo workspace, sem campos de segredo e sem mutação.
// A minimização para perfis sem members.manage é decisão de produto pendente
// documentada em specs/office-teams-access.md; este teste protege o contrato
// atual para que nenhuma mudança isolada quebre a UI ou os consumidores.
// Fixtures 100% sintéticas.

const PASSWORD = 'Senha-Diretorio-Contrato-2026!';
const MEMBER_PASSWORD = 'Senha-Membro-Diretorio-2026!';
const EXPECTED_MEMBER_FIELDS = [
  'id', 'username', 'displayName', 'email', 'phone', 'avatar', 'oab', 'oabUf',
  'judicialMonitoringEnabled', 'role', 'officeRoleId', 'memberKind', 'permissions',
  'permissionOverrides', 'teamIds', 'isPrincipal', 'status', 'mfaEnabled', 'createdAt'
];
const FORBIDDEN_MEMBER_FIELDS = [
  'passwordHash', 'salt', 'encryptedTotp', 'recoveryHashes', 'sessionToken', 'csrfToken'
];

console.log('\n=== Contrato do diretório de membros (R51B-P4-03) ===\n');

const dataDirectory = await mkdtemp(path.join(tmpdir(), 'atrium-office-directory-'));
const server = await startTestServer({ dataDirectory });
try {
  const anonymousOffice = await fetch(`${server.baseUrl}/api/office`);
  assert.equal(anonymousOffice.status, 401, 'GET /api/office sem sessão deve responder 401.');
  const anonymousUsers = await fetch(`${server.baseUrl}/api/auth/users`);
  assert.equal(anonymousUsers.status, 401, 'GET /api/auth/users sem sessão deve responder 401.');

  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'titular_diretorio',
    displayName: 'Advogada Teste',
    email: 'titular.diretorio@example.test',
    oab: 'OAB/RS 000000',
    oabUf: 'RS',
    workspaceName: 'Escritório Diretório Teste',
    password: PASSWORD
  });
  const setup = await response.json();
  assert.equal(response.status, 200, JSON.stringify(setup));
  response = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  const verified = await response.json();
  assert.equal(response.status, 200, JSON.stringify(verified));
  const principalCookie = response.headers.get('set-cookie').split(';')[0];
  const principalHeaders = { Cookie: principalCookie, 'X-CSRF-Token': verified.csrfToken };

  // Segundo membro com papel de fábrica sem members.manage.
  response = await postJson(`${server.baseUrl}/api/auth/register`, {
    username: 'membro_diretorio',
    displayName: 'Membro Diretório Teste',
    email: 'membro.diretorio@example.test',
    password: MEMBER_PASSWORD,
    officeRoleId: 'associate'
  }, principalHeaders);
  const registered = await response.json();
  assert.equal(response.status, 200, JSON.stringify(registered));
  response = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
    setupToken: registered.setupToken,
    code: await freshTotp(registered.manualSecret)
  });
  assert.equal(response.status, 200, JSON.stringify(await response.json()));
  const usersResponse = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: principalCookie } });
  const memberUser = (await usersResponse.json()).users.find(user => user.username === 'membro_diretorio');
  assert.ok(memberUser, 'Membro cadastrado deve aparecer no diretório.');
  response = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
    userId: memberUser.id,
    status: 'active',
    password: PASSWORD,
    code: await freshTotp(setup.manualSecret)
  }, principalHeaders);
  assert.equal(response.status, 200, JSON.stringify(await response.json()));

  response = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: 'membro_diretorio',
    password: MEMBER_PASSWORD,
    code: await freshTotp(registered.manualSecret)
  });
  const memberLogin = await response.json();
  assert.equal(response.status, 200, JSON.stringify(memberLogin));
  const memberCookie = response.headers.get('set-cookie').split(';')[0];
  const memberHeaders = { Cookie: memberCookie, 'X-CSRF-Token': memberLogin.csrfToken };
  assert.ok(!memberLogin.user?.permissions?.includes('members.manage'), 'Associado não deve ter members.manage por padrão.');

  for (const [label, url] of [['office', '/api/office'], ['auth/users', '/api/auth/users']]) {
    const res = await fetch(`${server.baseUrl}${url}`, { headers: { Cookie: memberCookie, Accept: 'application/json' } });
    assert.equal(res.status, 200, `GET ${url} pelo associado deve responder 200.`);
    const payload = await res.json();
    const members = label === 'office' ? payload.members : payload.users;
    assert.ok(Array.isArray(members) && members.length >= 2, `${label}: diretório deve listar os membros do workspace.`);
    const self = members.find(member => member.username === 'membro_diretorio');
    assert.ok(self, `${label}: associado deve constar no diretório.`);
    for (const field of EXPECTED_MEMBER_FIELDS) {
      assert.ok(Object.hasOwn(self, field), `${label}: campo documentado ausente no diretório: ${field}.`);
    }
    assert.equal(typeof self.email, 'string');
    assert.equal(typeof self.phone, 'string');
    assert.equal(typeof self.status, 'string');
    assert.equal(typeof self.mfaEnabled, 'boolean');
    assert.equal(typeof self.judicialMonitoringEnabled, 'boolean');
    for (const forbidden of FORBIDDEN_MEMBER_FIELDS) {
      assert.equal(Object.hasOwn(self, forbidden), false, `${label}: campo de segredo não pode vazar: ${forbidden}.`);
    }
  }

  // Campos somente leitura: associado não altera a política do escritório.
  response = await fetch(`${server.baseUrl}/api/office`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...memberHeaders },
    body: JSON.stringify({ accessMode: 'enforced' })
  });
  assert.equal(response.status, 403, 'Associado não pode mutar GET/PATCH /api/office.');
  console.log('[OK] 1. Diretório completo documentado em GET /api/office e GET /api/auth/users, sem segredos.');
  console.log('[OK] 2. Sem sessão responde 401 e mutação do escritório continua negada a perfil sem members.manage.');
} finally {
  await server.stop();
  await rm(dataDirectory, { recursive: true, force: true });
}

console.log('\n[PASS] Contrato atual do diretório de membros validado.\n');
