import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerOfficeRoles, resolveOfficePermissions } from '../lib/office/role-catalog.mjs';
import { generateTotp, SecurityManager } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';

console.log('\n===============================================================');
console.log('  ATRIUM — PROTEÇÃO DE office.principal E AUDITORIA OVERRIDES  ');
console.log('===============================================================\n');

// -----------------------------------------------------------------
// 1. Defesa em profundidade em role-catalog (resolveOfficePermissions / registerOfficeRoles)
// -----------------------------------------------------------------
console.log('[1] Defesa em profundidade em resolveOfficePermissions e registerOfficeRoles...');
{
  const principalPerms = resolveOfficePermissions('office_principal', []);
  assert.ok(principalPerms.includes('office.principal'), 'Titular real (office_principal) deve manter office.principal.');

  const associateWithOverride = resolveOfficePermissions('associate', ['office.principal', 'finance.read']);
  assert.equal(associateWithOverride.includes('office.principal'), false, 'Associado nunca pode receber office.principal por override.');
  assert.equal(associateWithOverride.includes('finance.read'), true, 'Demais overrides válidos do associado devem ser preservados.');

  const managerWithOverride = resolveOfficePermissions('office_manager', ['office.principal']);
  assert.equal(managerWithOverride.includes('office.principal'), false, 'Gestor nunca pode receber office.principal por override.');

  const testWs = 'ws-sintetico-principal-defense';
  registerOfficeRoles([{
    id: 'role-corrompido-sintetico',
    workspaceId: testWs,
    name: 'Papel Corrompido Sintético',
    description: 'Fixture sintética simulando permissão indevida em disco.',
    memberKinds: ['lawyer', 'staff'],
    defaultPermissions: ['office.principal', 'ai.use'],
    active: true
  }], { workspaceId: testWs });
  try {
    const customResolved = resolveOfficePermissions('role-corrompido-sintetico', ['office.principal'], testWs);
    assert.equal(customResolved.includes('office.principal'), false, 'Papel custom nunca pode resolver office.principal, mesmo com registro legado/corrompido.');
    assert.equal(customResolved.includes('ai.use'), true, 'Permissões comuns do papel custom devem continuar resolvidas.');
  } finally {
    registerOfficeRoles([], { workspaceId: testWs });
  }
}
console.log('  ✓ resolveOfficePermissions e registerOfficeRoles bloqueiam office.principal fora de office_principal.');

// -----------------------------------------------------------------
// 2. Autoridade direta em SecurityManager (updateOfficeMember, registerUser, createOfficeRole, updateOfficeRole)
// -----------------------------------------------------------------
console.log('[2] Autoridade direta no SecurityManager (409 PRINCIPAL_TRANSFER_REQUIRED)...');
const secDir = await mkdtemp(path.join(tmpdir(), 'tmp-office-principal-sec-'));
try {
  const sec = new SecurityManager({
    dataDirectory: secDir,
    sessionSecret: randomBytes(32).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64')
  });
  await sec.init();
  const setup = await sec.beginSetup({
    username: 'titular_unit',
    displayName: 'Titular Sintético',
    email: 'titular.unit@example.test',
    oab: 'OAB/RS 000000',
    oabUf: 'RS',
    password: 'Senha-Titular-Unit-2026!'
  });
  await sec.finishSetup({ setupToken: setup.setupToken, code: generateTotp(setup.manualSecret) });

  const regAssoc = await sec.registerUser({
    username: 'assoc_unit',
    displayName: 'Associado Sintético',
    email: 'assoc.unit@example.test',
    password: 'Senha-Assoc-Unit-2026!',
    memberKind: 'lawyer',
    officeRoleId: 'associate'
  });
  await sec.verifyRegisteredUser({ setupToken: regAssoc.setupToken, skipMfa: true });
  const assocUser = sec.listUsers().find(u => u.username === 'assoc_unit');
  assert.ok(assocUser, 'Associado sintético deve existir.');

  await assert.rejects(
    () => sec.registerUser({
      username: 'override_principal_reg',
      displayName: 'Cadastro Indevido',
      email: 'override.reg@example.test',
      password: 'Senha-Override-Reg-2026!',
      memberKind: 'lawyer',
      officeRoleId: 'associate',
      permissionOverrides: ['office.principal']
    }),
    err => err?.statusCode === 409 && err?.code === 'PRINCIPAL_TRANSFER_REQUIRED',
    'registerUser deve recusar office.principal em permissionOverrides com 409 PRINCIPAL_TRANSFER_REQUIRED.'
  );

  await assert.rejects(
    () => sec.updateOfficeMember(assocUser.id, { permissionOverrides: ['office.principal'] }),
    err => err?.statusCode === 409 && err?.code === 'PRINCIPAL_TRANSFER_REQUIRED',
    'updateOfficeMember deve recusar office.principal em permissionOverrides com 409 PRINCIPAL_TRANSFER_REQUIRED.'
  );

  await assert.rejects(
    () => sec.createOfficeRole({ name: 'Papel Titular Direto', permissions: ['office.principal'] }),
    err => err?.statusCode === 409 && err?.code === 'PRINCIPAL_TRANSFER_REQUIRED',
    'createOfficeRole deve recusar office.principal em permissions com 409 PRINCIPAL_TRANSFER_REQUIRED.'
  );

  const validRole = await sec.createOfficeRole({ name: 'Papel Comum Direto', permissions: ['ai.use'] });
  await assert.rejects(
    () => sec.updateOfficeRole(validRole.id, { permissions: ['ai.use', 'office.principal'] }),
    err => err?.statusCode === 409 && err?.code === 'PRINCIPAL_TRANSFER_REQUIRED',
    'updateOfficeRole deve recusar office.principal em permissions com 409 PRINCIPAL_TRANSFER_REQUIRED.'
  );
} finally {
  await rm(secDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log('  ✓ SecurityManager recusa office.principal em todos os caminhos diretos.');

// -----------------------------------------------------------------
// 3. Fluxos HTTP (members PATCH, roles POST/PATCH, auditoria antes/depois e principal/transfer)
// -----------------------------------------------------------------
console.log('[3] Fluxos HTTP em /api/office/members, /api/office/roles, auditoria e /api/office/principal/transfer...');
const dataDirectory = await mkdtemp(path.join(tmpdir(), 'tmp-office-principal-http-'));
const server = await startTestServer({ dataDirectory });
const auth = (cookie, csrf) => ({ Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json', Accept: 'application/json' });

try {
  const principalPassword = 'Senha-Titular-Http-2026!';
  let res = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'titular_http',
    displayName: 'Dra. Titular Teste',
    email: 'titular.http@example.test',
    oab: 'OAB/RS 000000',
    oabUf: 'RS',
    password: principalPassword
  });
  const setup = await res.json();
  assert.equal(res.status, 200, JSON.stringify(setup));

  const principalBaseStep = Math.floor(Date.now() / 30_000);
  res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret, principalBaseStep - 1)
  });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  const principal = {
    id: verified.user.id,
    cookie: res.headers.get('set-cookie').split(';')[0],
    csrf: verified.csrfToken,
    manualSecret: setup.manualSecret,
    password: principalPassword
  };
  const pHeaders = auth(principal.cookie, principal.csrf);

  // Sessao auxiliar do titular para cadastrar/aprovar membros: users/manage concede
  // step-up a esta sessao, e a sessao principal precisa continuar sem step-up para
  // validar o 403 REAUTH_REQUIRED da secao 3E.
  const setupLoginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: 'titular_http',
    password: principalPassword,
    code: generateTotp(setup.manualSecret)
  });
  assert.equal(setupLoginRes.status, 200, 'Login auxiliar do titular falhou.');
  const setupLogin = await setupLoginRes.json();
  const setupHeaders = auth(setupLoginRes.headers.get('set-cookie').split(';')[0], setupLogin.csrfToken);

  // Cria membro associado e membro gestor
  async function createAndJoin(username, displayName, email, password, officeRoleId) {
    let res = await postJson(`${server.baseUrl}/api/auth/register`, {
      username,
      displayName,
      email,
      password,
      officeRoleId
    }, setupHeaders);
    const registered = await res.json();
    assert.equal(res.status, 200, JSON.stringify(registered));

    res = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
      setupToken: registered.setupToken,
      code: generateTotp(registered.manualSecret)
    });
    assert.equal(res.status, 200, JSON.stringify(await res.json()));

    const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: setupHeaders.Cookie } });
    const pending = (await usersRes.json()).users.find(user => user.username === username);
    assert.ok(pending, 'Membro cadastrado deve aparecer na lista de usuários.');

    res = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: pending.id,
      status: 'active',
      password: principalPassword,
      code: generateTotp(setup.manualSecret)
    }, setupHeaders);
    assert.equal(res.status, 200, JSON.stringify(await res.json()));

    const logRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username,
      password,
      code: generateTotp(registered.manualSecret)
    });
    const logged = await logRes.json();
    assert.equal(logRes.status, 200, JSON.stringify(logged));
    return {
      id: logged.user.id,
      username,
      password,
      manualSecret: registered.manualSecret,
      cookie: logRes.headers.get('set-cookie').split(';')[0],
      csrf: logged.csrfToken
    };
  }

  const associate = await createAndJoin('assoc_http', 'Dr. Associado Teste', 'assoc.http@example.test', 'Senha-Assoc-Http-2026!', 'associate');
  const manager = await createAndJoin('gestor_http', 'Dra. Gestora Teste', 'gestor.http@example.test', 'Senha-Gestor-Http-2026!', 'office_manager');

  // 3A. PATCH /api/office/members/:id com permissionOverrides: ['office.principal'] -> 409 PRINCIPAL_TRANSFER_REQUIRED
  res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
    method: 'PATCH',
    headers: pHeaders,
    body: JSON.stringify({ permissionOverrides: ['office.principal'] })
  });
  let body = await res.json();
  assert.equal(res.status, 409, JSON.stringify(body));
  assert.equal(body.code, 'PRINCIPAL_TRANSFER_REQUIRED');
  assert.match(body.message, /titular|transferência/i);

  // Gestor também recebe 409 PRINCIPAL_TRANSFER_REQUIRED ao tentar conceder office.principal via override
  res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
    method: 'PATCH',
    headers: auth(manager.cookie, manager.csrf),
    body: JSON.stringify({ permissionOverrides: ['office.principal'] })
  });
  body = await res.json();
  assert.equal(res.status, 409, JSON.stringify(body));
  assert.equal(body.code, 'PRINCIPAL_TRANSFER_REQUIRED');

  // 3B. POST /api/office/roles com permissions: ['office.principal'] pelo titular -> 409 PRINCIPAL_TRANSFER_REQUIRED
  res = await postJson(`${server.baseUrl}/api/office/roles`, {
    name: 'Papel Titular Clone',
    permissions: ['office.principal', 'ai.use']
  }, pHeaders);
  body = await res.json();
  assert.equal(res.status, 409, JSON.stringify(body));
  assert.equal(body.code, 'PRINCIPAL_TRANSFER_REQUIRED');

  // 3C. PATCH /api/office/roles/:id adicionando 'office.principal' pelo titular -> 409 PRINCIPAL_TRANSFER_REQUIRED
  res = await postJson(`${server.baseUrl}/api/office/roles`, {
    name: 'Papel Auditado Teste',
    permissions: ['ai.use']
  }, pHeaders);
  const createdRole = await res.json();
  assert.equal(res.status, 201, JSON.stringify(createdRole));

  res = await fetch(`${server.baseUrl}/api/office/roles/${encodeURIComponent(createdRole.role.id)}`, {
    method: 'PATCH',
    headers: pHeaders,
    body: JSON.stringify({ permissions: ['ai.use', 'office.principal'] })
  });
  body = await res.json();
  assert.equal(res.status, 409, JSON.stringify(body));
  assert.equal(body.code, 'PRINCIPAL_TRANSFER_REQUIRED');

  // 3D. Trilha de auditoria antes/depois para permissionOverrides (concessão, alteração e revogação)
  const initStateRes = await postJson(`${server.baseUrl}/api/state`, {
    state: { processes: [], tasks: [], intimations: [], contacts: [], audit: [], settings: {} },
    revision: null
  }, pHeaders);
  assert.equal(initStateRes.status, 200, 'Inicialização do estado para auditoria falhou.');

  res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
    method: 'PATCH',
    headers: pHeaders,
    body: JSON.stringify({ permissionOverrides: ['finance.read', 'audit.read'] })
  });
  const granted = await res.json();
  assert.equal(res.status, 200, JSON.stringify(granted));
  assert.ok(granted.member.permissions.includes('finance.read') && granted.member.permissions.includes('audit.read'));

  res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
    method: 'PATCH',
    headers: pHeaders,
    body: JSON.stringify({ permissionOverrides: ['audit.read', 'reports.read_all'] })
  });
  const updatedOverrides = await res.json();
  assert.equal(res.status, 200, JSON.stringify(updatedOverrides));

  res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
    method: 'PATCH',
    headers: pHeaders,
    body: JSON.stringify({ permissionOverrides: [] })
  });
  const revoked = await res.json();
  assert.equal(res.status, 200, JSON.stringify(revoked));
  assert.equal(revoked.member.permissions.includes('finance.read'), false);
  assert.equal(revoked.member.permissions.includes('audit.read'), false);

  const stateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: principal.cookie } });
  const statePayload = await stateRes.json();
  const memberAuditEntries = (statePayload.state?.audit || [])
    .filter(entry => entry.action === 'Membro do escritório atualizado');
  assert.ok(memberAuditEntries.length >= 3, `Esperava ao menos 3 registros de auditoria de membro, recebi ${memberAuditEntries.length}.`);
  const details = memberAuditEntries.map(entry => String(entry.detail || ''));
  assert.ok(
    details.some(d => d.includes('nenhuma') && d.includes('audit.read') && d.includes('finance.read') && d.includes('+audit.read, finance.read')),
    `Auditoria de concessão deve trazer antes -> depois e adições: ${JSON.stringify(details)}`
  );
  assert.ok(
    details.some(d => d.includes('audit.read, finance.read') && d.includes('audit.read, reports.read_all') && d.includes('+reports.read_all') && d.includes('-finance.read')),
    `Auditoria de alteração mista deve trazer antes -> depois, + e -: ${JSON.stringify(details)}`
  );
  assert.ok(
    details.some(d => d.includes('audit.read, reports.read_all') && d.includes('-> nenhuma') && d.includes('-audit.read, reports.read_all')),
    `Auditoria de revogação deve trazer antes -> depois e remoções: ${JSON.stringify(details)}`
  );
  // Nenhuma linha de auditoria deve vazar e-mail/senha/segredo
  for (const d of details) {
    assert.equal(d.includes('@example.test'), false, `Auditoria não deve vazar e-mail/PII extra: ${d}`);
    assert.equal(d.includes(principalPassword), false, 'Auditoria nunca pode conter senha.');
  }

  // 3E. Reautenticação obrigatória ao conceder permissão sensível (office.manage / roles.manage / settings.manage)
  for (const sensitivePerm of ['settings.manage', 'roles.manage', 'office.manage']) {
    res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
      method: 'PATCH',
      headers: pHeaders,
      body: JSON.stringify({ permissionOverrides: [sensitivePerm] })
    });
    const reauthRequired = await res.json();
    assert.equal(res.status, 403, `Conceder ${sensitivePerm} sem reautenticação deve retornar 403 (recebido ${res.status}: ${JSON.stringify(reauthRequired)})`);
    assert.equal(reauthRequired.code, 'REAUTH_REQUIRED', `Conceder ${sensitivePerm} deve exigir REAUTH_REQUIRED.`);
    assert.equal(res.headers.get('x-atrium-reauth'), 'required', `Cabeçalho X-Atrium-Reauth deve vir required para ${sensitivePerm}.`);
  }

  // Com reautenticação válida (senha + TOTP), a concessão sensível passa e é auditada
  res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
    method: 'PATCH',
    headers: pHeaders,
    body: JSON.stringify({
      permissionOverrides: ['settings.manage'],
      password: principal.password,
      code: generateTotp(principal.manualSecret)
    })
  });
  const sensitiveGranted = await res.json();
  assert.equal(res.status, 200, JSON.stringify(sensitiveGranted));
  assert.ok(sensitiveGranted.member.permissions.includes('settings.manage'), 'Com reautenticação válida, settings.manage deve ser concedida.');

  // Revogar a permissão sensível não exige nova reautenticação
  res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
    method: 'PATCH',
    headers: pHeaders,
    body: JSON.stringify({ permissionOverrides: [] })
  });
  assert.equal(res.status, 200, 'Revogar permissão sensível deve passar sem reautenticação.');

  // 3F. Transferência oficial de titularidade (POST /api/office/principal/transfer) continua funcionando
  res = await postJson(`${server.baseUrl}/api/office/principal/transfer`, {
    toUserId: manager.id,
    password: principal.password,
    code: generateTotp(principal.manualSecret)
  }, pHeaders);
  const transferred = await res.json();
  assert.equal(res.status, 200, JSON.stringify(transferred));
  assert.equal(transferred.member?.id, manager.id);
  assert.equal(transferred.member?.officeRoleId, 'office_principal');
  assert.equal(transferred.member?.isPrincipal, true);

  // Novo titular faz login e comprova office.principal exclusivo (ex-titular perdeu)
  const newPrincipalLogin = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: manager.username,
    password: manager.password,
    code: generateTotp(manager.manualSecret, Math.floor(Date.now() / 30_000) + 1)
  });
  const newPrincipalBody = await newPrincipalLogin.json();
  assert.equal(newPrincipalLogin.status, 200, JSON.stringify(newPrincipalBody));
  assert.ok(newPrincipalBody.user.permissions.includes('office.principal'), 'Novo titular deve possuir office.principal.');

  const newPrincipalCookie = newPrincipalLogin.headers.get('set-cookie').split(';')[0];
  const officeRes = await fetch(`${server.baseUrl}/api/office`, { headers: { Cookie: newPrincipalCookie } });
  const officePayload = await officeRes.json();
  const formerPrincipal = officePayload.members.find(m => m.id === principal.id);
  assert.equal(formerPrincipal?.officeRoleId, 'office_manager');
  assert.equal(formerPrincipal?.permissions?.includes('office.principal'), false, 'Ex-titular não pode reter office.principal após transferência.');

  console.log('  ✓ HTTP 409 PRINCIPAL_TRANSFER_REQUIRED, auditoria antes/depois e transferência oficial validados.');
  console.log('\n[PASS] Proteção de office.principal e auditoria de permissionOverrides aprovadas.\n');
} finally {
  await server.stop();
  await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
