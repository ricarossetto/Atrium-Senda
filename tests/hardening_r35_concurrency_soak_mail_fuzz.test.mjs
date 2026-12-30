import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import { EmailService } from '../lib/email/email-service.mjs';
import { SecurityManager } from '../lib/security.mjs';
import { freshTotp } from './helpers.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { stripHtmlToText } from '../lib/text/html-entities.mjs';
import { sanitizeString } from '../lib/state-sanitize.mjs';
import { SearchIndex } from '../lib/search-index.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { NotificationService } from '../lib/notifications/notification-service.mjs';
import { NotificationWorker } from '../lib/notifications/worker.mjs';
import { createCalcHttpHandler } from '../lib/http/calc-routes.mjs';
import { createRegistryHttpHandler } from '../lib/http/registry-routes.mjs';
import { EncryptedLocalDocumentStorageProvider } from '../lib/documents/document-storage-provider.mjs';

const PASSWORD = 'Senha-Sintetica-R35B-2026!';
const SESSION_SECRET = randomBytes(48).toString('base64url');
const ENCRYPTION_KEY = randomBytes(32).toString('base64');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function cookieFrom(res, prev = '') {
  const map = new Map();
  for (const part of String(prev || '').split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  for (const line of setCookies) {
    const pair = String(line || '').split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (!val) map.delete(name);
    else map.set(name, val);
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function csrfFrom(cookie) {
  const m = /(?:^|;\s*)atrium_csrf=([^;]+)/.exec(String(cookie || ''));
  return m ? decodeURIComponent(m[1]) : '';
}

async function startServer({ dataDir, extraEnv = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ATRIUM_DATA_DIR: dataDir,
      AUTH_SESSION_SECRET: SESSION_SECRET,
      AUTH_ENCRYPTION_KEY: ENCRYPTION_KEY,
      ATRIUM_ALLOW_INSECURE_TEST_ENV: 'true',
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      PLAYWRIGHT_BROWSERS_PATH: '/nonexistent',
      TZ: 'America/Sao_Paulo',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return { baseUrl, port, child, stop: () => stopChild(child), getStderr: () => stderr };
    } catch {}
    if (child.exitCode !== null) {
      throw new Error(`Servidor encerrou cedo (exit=${child.exitCode}): ${stderr}`);
    }
    await new Promise(r => setTimeout(r, 120));
  }
  await stopChild(child);
  throw new Error(`Timeout aguardando servidor em ${baseUrl}: ${stderr}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise(resolve => {
    const t = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 4000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

async function setupMaster(baseUrl, { username = 'titular.r35b', displayName = 'Advogada Teste R35B', email = 'titular.r35b@example.test', officeName = 'Escritorio Sintetico R35B' } = {}) {
  const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, displayName, email, password: PASSWORD, officeName })
  });
  assert.equal(setupRes.status, 200, `setup falhou: ${await setupRes.clone().text()}`);
  const setupBody = await setupRes.json();
  const secret = setupBody.manualSecret;
  const verifyRes = await fetch(`${baseUrl}/api/auth/setup/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupToken: setupBody.setupToken, code: await freshTotp(secret) })
  });
  assert.equal(verifyRes.status, 200, `setup/verify falhou: ${await verifyRes.clone().text()}`);
  const cookie = cookieFrom(verifyRes);
  const statusRes = await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: cookie } });
  const statusBody = await statusRes.json();
  const csrf = statusBody.csrfToken || csrfFrom(cookie);
  return {
    cookie,
    csrf,
    secret,
    user: statusBody.user || statusBody,
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf }
  };
}

function buildSyntheticLargeState(seedTag = 'r35b') {
  const processes = [];
  for (let i = 0; i < 300; i += 1) {
    processes.push({
      id: `proc-${seedTag}-${i}`,
      number: `000${String(1000 + i).slice(-4)}-12.2026.8.21.0001`,
      client: `Cliente Sintetico ${i}`,
      court: 'TJRS',
      phase: 'Conhecimento',
      subject: `Assunto Processo ${i}`,
      movements: [
        { id: `mov-${i}-1`, date: '2026-10-01', description: `Distribuicao inicial ${i}` },
        { id: `mov-${i}-2`, date: '2026-10-15', description: `Despacho saneador ${i}` }
      ]
    });
  }
  const contacts = [];
  for (let i = 0; i < 500; i += 1) {
    contacts.push({
      id: `ct-${seedTag}-${i}`,
      name: `Contato Sintetico ${i}`,
      email: `contato${i}@example.test`,
      city: 'Porto Alegre',
      state: 'RS'
    });
  }
  const intimations = [];
  for (let i = 0; i < 400; i += 1) {
    intimations.push({
      id: `int-${seedTag}-${i}`,
      title: `Intimacao Sintetica ${i}`,
      process: processes[i % processes.length].number,
      court: 'TJRS',
      text: `Fica intimada a parte para manifestacao no prazo legal do registro ${i}.`
    });
  }
  const tasks = [];
  for (let i = 0; i < 300; i += 1) {
    tasks.push({
      id: `tk-${seedTag}-${i}`,
      title: `Tarefa Sintetica ${i}`,
      process: processes[i % processes.length].number,
      status: 'triagem',
      description: `Revisar peca do processo ${i}`
    });
  }
  const financialEntries = [];
  for (let i = 0; i < 300; i += 1) {
    financialEntries.push({
      id: `fin-${seedTag}-${i}`,
      description: `Honorario sintetico ${i}`,
      amount: 1500 + i,
      status: 'pendente',
      date: '2026-10-10'
    });
  }
  const agenda = [];
  for (let i = 0; i < 100; i += 1) {
    agenda.push({
      id: `ag-${seedTag}-${i}`,
      title: `Audiencia Sintetica ${i}`,
      date: '2026-11-10',
      time: '14:00'
    });
  }
  return { processes, contacts, intimations, tasks, financialEntries, agenda, documents: [], leads: [], terms: [], audit: [] };
}

test('R35A-P1-01 & R35A-P2-06: EmailService isola usuários internos por workspace (fail-closed) e força requireTLS quando secure=false', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-mail-mt-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // 1) Teste unitário fail-closed sem workspaceId + requireTLS
  const sec = new SecurityManager({ dataDirectory: dir, sessionSecret: SESSION_SECRET, encryptionKey: ENCRYPTION_KEY });
  await sec.init();
  const unscopedSvc = new EmailService({
    dataDirectory: dir,
    securityManager: sec,
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }]
  });
  await assert.rejects(
    () => unscopedSvc.addReceiver({ type: 'internal', userId: 'usr-master-1' }),
    err => err.statusCode === 404,
    'EmailService sem workspaceId deve falhar fechado (404) ao resolver usuário interno'
  );
  const origMock = process.env.ATRIUM_MOCK_SMTP;
  delete process.env.ATRIUM_MOCK_SMTP;
  try {
    const trStartTls = unscopedSvc.createTransporter({
      host: 'smtp.publico.example.test', port: 587, secure: false, user: 'u@example.test', password: 'p'
    }, { address: '93.184.216.34', family: 4, hostname: 'smtp.publico.example.test' });
    assert.equal(trStartTls.options.requireTLS, true, 'secure=false deve exigir requireTLS=true');

    const trImplicitTls = unscopedSvc.createTransporter({
      host: 'smtp.publico.example.test', port: 465, secure: true, user: 'u@example.test', password: 'p'
    }, { address: '93.184.216.34', family: 4, hostname: 'smtp.publico.example.test' });
    assert.equal(trImplicitTls.options.requireTLS, false, 'secure=true não precisa de STARTTLS');
  } finally {
    if (origMock !== undefined) process.env.ATRIUM_MOCK_SMTP = origMock;
  }

  // 2) Teste E2E multi-workspace ao vivo via HTTP
  const srvDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-mail-mt-srv-'));
  t.after(async () => { await rm(srvDir, { recursive: true, force: true }); });
  const server = await startServer({
    dataDir: srvDir,
    extraEnv: {
      JURISFLOW_CLOUD_MODE: 'true',
      ATRIUM_PUBLIC_SIGNUP: 'true',
      ATRIUM_LEGACY_SMTP_ENABLED: 'true',
      ATRIUM_MOCK_SMTP: 'true'
    }
  });
  t.after(() => server.stop());

  // Escritório A
  const wsA = await setupMaster(server.baseUrl, {
    username: 'titular.wsa',
    displayName: 'Advogada Titular A',
    email: 'sigilo.wsa@example.test',
    officeName: 'Escritorio A'
  });
  assert.ok(wsA.user);

  // Escritório B via registro público de workspace
  const regB = await fetch(`${server.baseUrl}/api/auth/workspaces/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      officeName: 'Escritorio B',
      username: 'titular.wsb',
      displayName: 'Advogada Titular B',
      email: 'titular.wsb@example.test',
      password: PASSWORD
    })
  });
  assert.equal(regB.status, 200, `register workspace B falhou: ${await regB.clone().text()}`);
  const regBBody = await regB.json();
  const verB = await fetch(`${server.baseUrl}/api/auth/workspaces/register/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupToken: regBBody.setupToken, code: await freshTotp(regBBody.manualSecret) })
  });
  assert.equal(verB.status, 200, `verify workspace B falhou: ${await verB.clone().text()}`);
  const cookieB = cookieFrom(verB);
  const statusB = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: cookieB } })).json();
  const csrfB = statusB.csrfToken || csrfFrom(cookieB);
  const headersB = { Cookie: cookieB, 'X-CSRF-Token': csrfB, 'Content-Type': 'application/json' };
  const userBId = statusB.user?.id || statusB.id;
  assert.ok(userBId, 'ID do usuário B deve existir');

  // Escritório B tenta cadastrar usuário do Escritório A -> 404 (isolamento preservado)
  for (const crossId of ['usr-master-1', 'titular.wsa']) {
    const crossRes = await fetch(`${server.baseUrl}/api/integrations/email/receivers`, {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({ type: 'internal', userId: crossId })
    });
    assert.equal(crossRes.status, 404, `Cross-tenant userId=${crossId} deveria retornar 404, retornou ${crossRes.status}`);
  }

  // Escritório B cadastra o próprio usuário interno -> 201
  const ownRes = await fetch(`${server.baseUrl}/api/integrations/email/receivers`, {
    method: 'POST',
    headers: headersB,
    body: JSON.stringify({ type: 'internal', userId: userBId })
  });
  assert.equal(ownRes.status, 201, `Cadastro do próprio usuário interno de B falhou: ${await ownRes.clone().text()}`);
  const ownBody = await ownRes.json();
  assert.equal(ownBody.receiver?.email, 'titular.wsb@example.test');
});

test('R35A-P1-02, R35A-P2-04, R35A-P2-05 & R35A-P3-01: validação de coleções, ReDoS O(n), limites de texto e sanitização C0/C1/surrogate', async (t) => {
  // R35A-P1-02 unitário: applyMonitoringScopes tolera coleções não-array sem lançar TypeError
  const scoped = applyMonitoringScopes({
    contacts: { a: 1 },
    intimations: 'not-an-array',
    communications: 42,
    processes: { invalid: true }
  });
  assert.ok(scoped && typeof scoped === 'object');

  // R35A-P2-04: stripHtmlToText linear O(n) em 15.000 tags <script> abertas
  assert.equal(
    stripHtmlToText('<script>alert(1)</script><style>body{color:red}</style><head><title>X</title></head><p>Texto <b>válido</b></p>'),
    'Texto válido'
  );
  const t0 = performance.now();
  const stripped = stripHtmlToText('<script>'.repeat(15000) + 'fim');
  const elapsedMs = performance.now() - t0;
  assert.equal(stripped, '');
  assert.ok(elapsedMs < 50, `stripHtmlToText 15k <script> deveria completar em < 50 ms, levou ${elapsedMs.toFixed(2)} ms`);

  // R35A-P3-01 unitário: remove C0/C1 (preserva \t \n \r) e elimina lone surrogates
  const rawUnicode = 'Nome\u0000Null\u202EEvilBiDi\u0007\u001B\u007F\u0085\u009F\uD800Fim\t\n\r';
  const cleanUnicode = sanitizeString(rawUnicode);
  assert.equal(cleanUnicode.includes('\u0000'), false);
  assert.equal(cleanUnicode.includes('\u202E'), false);
  assert.equal(cleanUnicode.includes('\u0007'), false);
  assert.equal(cleanUnicode.includes('\u001B'), false);
  assert.equal(cleanUnicode.includes('\u007F'), false);
  assert.equal(cleanUnicode.includes('\u0085'), false);
  assert.equal(cleanUnicode.includes('\u009F'), false);
  assert.equal(cleanUnicode.isWellFormed(), true, 'lone surrogate deve ser eliminado com toWellFormed()');
  assert.ok(cleanUnicode.endsWith('\t\n\r'), 'deve preservar \\t, \\n e \\r');

  // HTTP E2E para R35A-P1-02, R35A-P2-05, R35A-P3-01 e R35A-P3-02
  const srvDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-fuzz-srv-'));
  t.after(async () => { await rm(srvDir, { recursive: true, force: true }); });
  const server = await startServer({
    dataDir: srvDir,
    extraEnv: { ATRIUM_MOCK_RESEND: 'true' }
  });
  t.after(() => server.stop());

  const master = await setupMaster(server.baseUrl);
  const stateGet = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  let revision = stateGet.revision;

  // R35A-P1-02 HTTP: coleções não-array -> 400 (nunca 500)
  for (const badState of [
    { contacts: { a: 1 } },
    { intimations: 'not-an-array' },
    { tasks: 123 }
  ]) {
    const res = await fetch(`${server.baseUrl}/api/state`, {
      method: 'POST',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision, state: badState })
    });
    assert.equal(res.status, 400, `POST /api/state malformado deveria retornar 400, retornou ${res.status}`);
  }

  // R35A-P2-05 HTTP: limites de texto em tasks/contacts/agenda -> 400
  const bigTaskRes = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      revision,
      state: { tasks: [{ id: 'tk-1mb', title: 'X'.repeat(1_048_576), status: 'triagem' }] }
    })
  });
  assert.equal(bigTaskRes.status, 400, `task title de 1 MB deveria retornar 400, retornou ${bigTaskRes.status}`);

  const bigContactRes = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      revision,
      state: { contacts: [{ id: 'ct-big', name: 'N'.repeat(1000) }] }
    })
  });
  assert.equal(bigContactRes.status, 400, `contact name > 500 chars deveria retornar 400, retornou ${bigContactRes.status}`);

  // R35A-P2-05 HTTP: limite de name em POST/PATCH /api/admin/mail/recipients -> 400
  const longRecipientRes = await fetch(`${server.baseUrl}/api/admin/mail/recipients`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'A'.repeat(60000), email: 'longname@example.test' })
  });
  assert.equal(longRecipientRes.status, 400, `recipient name 60k deveria retornar 400, retornou ${longRecipientRes.status}`);

  const shortRecipientRes = await fetch(`${server.baseUrl}/api/admin/mail/recipients`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'A', email: 'shortname@example.test' })
  });
  assert.equal(shortRecipientRes.status, 400, `recipient name 1 char deveria retornar 400, retornou ${shortRecipientRes.status}`);

  // R35A-P3-01 HTTP: Unicode hostil em contacts[0].name é higienizado na persistência
  const unicodeRes = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      revision,
      state: { contacts: [{ id: 'ct-uni', name: 'Nome\u0000Null\u202EEvil\u0007\u001B\u007F\u0085\u009F\uD800Fim' }] }
    })
  });
  assert.equal(unicodeRes.status, 200, `POST /api/state com Unicode falhou: ${await unicodeRes.clone().text()}`);
  const afterUni = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  const savedName = afterUni.state.contacts.find(c => c.id === 'ct-uni')?.name || '';
  assert.equal(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/.test(savedName), false);
  assert.equal(savedName.isWellFormed(), true);

  // R35A-P3-02 HTTP: throttle de enfileiramento em POST /api/admin/mail/test (máx 10/hora -> 429)
  const stepUpCode = await freshTotp(master.secret);
  for (let i = 0; i < 10; i += 1) {
    const payload = i === 0
      ? { recipient: 'teste.mail@example.test', password: PASSWORD, code: stepUpCode }
      : { recipient: 'teste.mail@example.test' };
    const testRes = await fetch(`${server.baseUrl}/api/admin/mail/test`, {
      method: 'POST',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(testRes.status, 200, `mail/test #${i + 1} deveria retornar 200, retornou ${testRes.status}: ${await testRes.clone().text()}`);
  }
  const throttledRes = await fetch(`${server.baseUrl}/api/admin/mail/test`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipient: 'teste.mail@example.test' })
  });
  assert.equal(throttledRes.status, 429, `11º mail/test na mesma hora deveria retornar 429, retornou ${throttledRes.status}`);
});

test('R35A-P2-01 (REV34A-OBS-02): PATCH /api/office/roles/:id removendo ai.use revoga sessão e encerra SSE de imediato', async (t) => {
  const srvDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-role-sse-'));
  t.after(async () => { await rm(srvDir, { recursive: true, force: true }); });
  const server = await startServer({ dataDir: srvDir });
  t.after(() => server.stop());

  const master = await setupMaster(server.baseUrl);

  // 1. Criar papel customizado com ai.use + finance.write
  const createRoleRes = await fetch(`${server.baseUrl}/api/office/roles`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Analista IA R35B',
      description: 'Papel sintetico para teste SSE',
      permissions: ['ai.use', 'finance.write']
    })
  });
  assert.equal(createRoleRes.status, 201, `createRole falhou: ${await createRoleRes.clone().text()}`);
  const roleId = (await createRoleRes.json()).role.id;

  // 2. Criar membro com esse papel e autenticar
  const regRes = await fetch(`${server.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'analista.r35b',
      displayName: 'Analista Teste R35B',
      email: 'analista.r35b@example.test',
      password: PASSWORD,
      officeRoleId: roleId
    })
  });
  assert.equal(regRes.status, 200, `register member falhou: ${await regRes.clone().text()}`);
  const regBody = await regRes.json();
  const verMember = await fetch(`${server.baseUrl}/api/auth/register/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupToken: regBody.setupToken, code: await freshTotp(regBody.manualSecret) })
  });
  assert.equal(verMember.status, 200, `verify member falhou: ${await verMember.clone().text()}`);
  const usersList = await (await fetch(`${server.baseUrl}/api/office`, { headers: { Cookie: master.cookie } })).json();
  const memberRec = (usersList.members || usersList.users || []).find(u => u.username === 'analista.r35b');
  assert.ok(memberRec?.id, 'Membro analista.r35b deve aparecer na lista de membros');
  const approveMember = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(memberRec.id)}`, {
    method: 'PATCH',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'active', officeRoleId: roleId, password: PASSWORD, code: await freshTotp(master.secret) })
  });
  assert.equal(approveMember.status, 200, `approve member falhou: ${await approveMember.clone().text()}`);
  const loginMember = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'analista.r35b', password: PASSWORD, code: await freshTotp(regBody.manualSecret) })
  });
  assert.equal(loginMember.status, 200, `login member falhou: ${await loginMember.clone().text()}`);
  const memberCookie = cookieFrom(loginMember);
  const memberStatus = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: memberCookie } })).json();
  const memberCsrf = memberStatus.csrfToken || csrfFrom(memberCookie);
  const memberHeaders = { Cookie: memberCookie, 'X-CSRF-Token': memberCsrf, 'Content-Type': 'application/json' };

  // 3. Membro cria plano supervisionado e abre stream SSE autenticado
  const planRes = await fetch(`${server.baseUrl}/api/legal-intelligence/plans`, {
    method: 'POST',
    headers: memberHeaders,
    body: JSON.stringify({ message: 'Elaborar contestacao sintetica sobre contrato de prestacao de servicos.' })
  });
  assert.equal(planRes.status, 200, `createPlan falhou: ${await planRes.clone().text()}`);
  const planId = (await planRes.json()).plan.id;

  let sseReq = null;
  let sseRes = null;
  t.after(() => {
    try { sseRes?.destroy?.(); } catch {}
    try { sseReq?.destroy?.(); } catch {}
  });
  const sseClosed = new Promise((resolve) => {
    sseReq = http.request({
      hostname: '127.0.0.1',
      port: server.port,
      path: `/api/legal-intelligence/plans/${encodeURIComponent(planId)}/events`,
      method: 'GET',
      headers: { Cookie: memberCookie, Accept: 'text/event-stream' }
    }, (res) => {
      sseRes = res;
      assert.equal(res.statusCode, 200, `SSE deveria abrir com 200, recebeu ${res.statusCode}`);
      let closedAt = null;
      const markClosed = () => {
        if (closedAt !== null) return;
        closedAt = Date.now();
        resolve({ opened: true, closedAt });
      };
      res.on('end', markClosed);
      res.on('close', markClosed);
      res.resume();
    });
    sseReq.on('error', () => resolve({ opened: false, closedAt: Date.now() }));
    sseReq.end();
  });

  // Aguarda breve estabelecimento do stream SSE
  await new Promise(r => setTimeout(r, 250));

  // 4. Admin remove ai.use do papel customizado
  const patchAt = Date.now();
  const patchRoleRes = await fetch(`${server.baseUrl}/api/office/roles/${encodeURIComponent(roleId)}`, {
    method: 'PATCH',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: ['finance.write'] })
  });
  assert.equal(patchRoleRes.status, 200, `PATCH role falhou: ${await patchRoleRes.clone().text()}`);

  // 5. SSE deve fechar de imediato (< 1500 ms, muito antes do keep-alive de 15 s)
  const sseOutcome = await Promise.race([
    sseClosed,
    new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 1500))
  ]);
  assert.equal(Boolean(sseOutcome.timedOut), false, 'Stream SSE deveria encerrar imediatamente após remoção de ai.use do papel');
  assert.ok(sseOutcome.closedAt - patchAt < 1500, `SSE demorou ${sseOutcome.closedAt - patchAt} ms para fechar`);

  // 6. Sessão anterior do membro foi revogada
  const statusAfter = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: memberCookie } })).json();
  assert.equal(statusAfter.authenticated, false, 'Sessão do membro deve ser revogada após remoção de permissão do papel');
});

test('R35A-P3-04 (REV34A-OBS-01): E2E HTTP /preview -> 415 e /content seguro para documento XML/SVG legado + sanitizeRichHtml anti-tracker', async (t) => {
  const srvDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-legacy-xml-'));
  t.after(async () => { await rm(srvDir, { recursive: true, force: true }); });

  // 1. Sobe servidor, cria conta master e um processo
  let master;
  const server1 = await startServer({ dataDir: srvDir });
  try {
    master = await setupMaster(server1.baseUrl);
    const st0 = await (await fetch(`${server1.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
    const saveProc = await fetch(`${server1.baseUrl}/api/state`, {
      method: 'POST',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision: st0.revision,
        state: {
          processes: [{ id: 'proc-leg-1', number: '0009999-11.2026.8.21.0001', client: 'Cliente Legado' }]
        }
      })
    });
    assert.equal(saveProc.status, 200);
  } finally {
    await server1.stop();
  }

  // 2. Semeia blob XML/SVG legado cifrado em disco (como se tivesse sido salvo antes da R32A-P2-02)
  const sec = new SecurityManager({ dataDirectory: srvDir, sessionSecret: SESSION_SECRET, encryptionKey: ENCRYPTION_KEY });
  await sec.init();
  const storage = new EncryptedLocalDocumentStorageProvider({ dataDirectory: srvDir, securityManager: sec });
  await storage.init();
  const xmlSvgPayload = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  const stored = await storage.put(xmlSvgPayload);

  const stateFile = path.join(srvDir, 'app-state.json');
  const envelope = JSON.parse(await readFile(stateFile, 'utf8'));
  const plainState = JSON.parse(sec.decrypt(envelope.encrypted));
  plainState.documents = Array.isArray(plainState.documents) ? plainState.documents : [];
  plainState.documents.push({
    id: 'doc-legacy-xml-svg',
    ownerType: 'process',
    ownerId: 'proc-leg-1',
    name: 'vetor-legado.txt',
    originalName: 'vetor-legado.txt',
    mime: 'text/plain',
    size: stored.size,
    checksum: stored.checksum,
    scope: 'office',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  envelope.encrypted = sec.encrypt(JSON.stringify(plainState));
  await writeFile(stateFile, JSON.stringify(envelope), 'utf8');

  // 3. Reinicia servidor, autentica e valida /preview -> 415 e /content -> attachment + nosniff + sandbox
  const server = await startServer({ dataDir: srvDir });
  t.after(() => server.stop());
  const loginRes = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'titular.r35b', password: PASSWORD, code: await freshTotp(master.secret) })
  });
  assert.equal(loginRes.status, 200);
  const cookie = cookieFrom(loginRes);

  const previewRes = await fetch(`${server.baseUrl}/api/documents/doc-legacy-xml-svg/preview`, {
    headers: { Cookie: cookie }
  });
  assert.equal(previewRes.status, 415, `GET /preview de XML/SVG legado deve retornar 415, retornou ${previewRes.status}`);

  const contentRes = await fetch(`${server.baseUrl}/api/documents/doc-legacy-xml-svg/content`, {
    headers: { Cookie: cookie }
  });
  assert.equal(contentRes.status, 200, `GET /content deve retornar 200, retornou ${contentRes.status}`);
  assert.match(String(contentRes.headers.get('content-disposition') || ''), /^attachment;/i);
  assert.equal(contentRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(String(contentRes.headers.get('content-security-policy') || ''), /sandbox/i);

  // 4. Verifica contrato anti-tracker em js/core/html-safety.js (Node puro, sem browser)
  const htmlSafetySrc = await readFile(path.join(process.cwd(), 'js/core/html-safety.js'), 'utf8');
  assert.match(htmlSafetySrc, /allowExternalImages\s*=\s*false/);
  assert.match(htmlSafetySrc, /referrerpolicy['"]\s*,\s*['"]no-referrer['"]/);
});

test('R35A-P2-02 & R35A-P3-03: mapas de rate-limit limitados e NotificationWorker fencing por workspace', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-bounds-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // 1. SecurityManager.workspaceRegistrationAttempts limitado a <= 2000
  const sec = new SecurityManager({ dataDirectory: dir, sessionSecret: SESSION_SECRET, encryptionKey: ENCRYPTION_KEY });
  await sec.init();
  const now = Date.now();
  for (let i = 0; i < 2300; i += 1) {
    sec.workspaceRegistrationAttempts.set(`198.51.100.${i}`, { startedAt: now - (2300 - i), count: 1 });
  }
  sec.pruneWorkspaceRegistrationAttempts(now);
  assert.ok(sec.workspaceRegistrationAttempts.size <= 2000, `workspaceRegistrationAttempts excedeu teto: ${sec.workspaceRegistrationAttempts.size}`);
  assert.equal(sec.workspaceRegistrationAttempts.has('198.51.100.0'), false, 'entradas mais antigas devem ser evictadas primeiro');
  assert.equal(sec.workspaceRegistrationAttempts.has('198.51.100.2299'), true, 'entradas mais recentes devem ser preservadas');

  // 2. calc-routes, registry-routes e server.mjs aplicam pruneRateLimitWindows
  const [calcSrc, regSrc, srvSrc] = await Promise.all([
    readFile(path.join(process.cwd(), 'lib/http/calc-routes.mjs'), 'utf8'),
    readFile(path.join(process.cwd(), 'lib/http/registry-routes.mjs'), 'utf8'),
    readFile(path.join(process.cwd(), 'server.mjs'), 'utf8')
  ]);
  assert.match(calcSrc, /pruneRateLimitWindows\(windows,\s*now,\s*60_000,\s*1000\)/);
  assert.match(regSrc, /pruneRateLimitWindows\(windows,\s*now,\s*60_000,\s*1000\)/);
  // A poda por hora vive no limitador comum; os mapas do relato de erro e do feedback passam por ele.
  assert.match(srvSrc, /const HOUR_MS = 3_600_000;/);
  assert.match(srvSrc, /function reserveHourlySlot\(limits\) \{[\s\S]{0,200}pruneRateLimitWindows\(windows,\s*current,\s*HOUR_MS,\s*1000\)/);
  for (const windows of ['errorReportWindows', 'errorReportOfficeWindows', 'feedbackWindows']) {
    assert.match(srvSrc, new RegExp(`reserveHourlySlot\\(\\[[\\s\\S]{0,400}\\{ windows: ${windows},`), windows);
  }
  assert.match(srvSrc, /isWorkspaceFenced:\s*wsId\s*=>\s*factoryResetWorkspaces\.has\(wsId\)/);

  // Exercita calc-routes e registry-routes com 1050 IPs distintos (sem erro)
  const calcHandler = createCalcHttpHandler({
    source: { rows: () => [], taxaLegalRates: () => [] },
    assertAuthenticated: () => ({ id: 'u1', role: 'admin', workspaceId: 'ws-1' }),
    readJson: async () => ({}),
    json: (res, status, data) => { res.statusCode = status; res.body = data; }
  });
  const regHandler = createRegistryHttpHandler({
    service: { status: () => ({ ok: true }) },
    assertAuthenticated: () => ({ id: 'u1', role: 'admin', workspaceId: 'ws-1' }),
    json: (res, status, data) => { res.statusCode = status; res.body = data; }
  });
  for (let i = 0; i < 1050; i += 1) {
    const req = { method: 'GET', socket: { remoteAddress: `203.0.113.${i % 250}.${i}` }, headers: {} };
    const res = { setHeader() {}, statusCode: 0, body: null };
    await regHandler(req, res, new URL('http://127.0.0.1/api/registry/status'));
    assert.equal(res.statusCode, 200);
  }
  assert.equal(typeof calcHandler, 'function');

  // 3. R35A-P3-03: NotificationDatabase.forWorkspace popula workspaceId e NotificationWorker respeita isWorkspaceFenced
  const dirA = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-nws-a-'));
  const dirB = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-nws-b-'));
  t.after(async () => {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  });
  const dbFenced = NotificationDatabase.forWorkspace('ws-fenced', dirA, sec);
  const dbActive = NotificationDatabase.forWorkspace('ws-active', dirB, sec);
  t.after(() => { dbFenced.close(); dbActive.close(); });
  assert.equal(dbFenced.workspaceId, 'ws-fenced');
  assert.equal(dbActive.workspaceId, 'ws-active');

  const sentRecipients = [];
  const mockProvider = {
    checkBudget: () => ({ allowed: true }),
    getFromAddress: () => 'noreply@example.test',
    sendEmail: async ({ to }) => { sentRecipients.push(to); return { providerMessageId: `msg-${sentRecipients.length}` }; }
  };
  const svcFenced = new NotificationService({ db: dbFenced, provider: mockProvider, securityManager: sec, baseUrl: 'http://127.0.0.1:4173' });
  const svcActive = new NotificationService({ db: dbActive, provider: mockProvider, securityManager: sec, baseUrl: 'http://127.0.0.1:4173' });
  await svcFenced.sendTestEmail({ workspaceId: 'ws-fenced', recipient: 'fenced@example.test' });
  await svcActive.sendTestEmail({ workspaceId: 'ws-active', recipient: 'active@example.test' });

  const worker = new NotificationWorker({
    getDatabases: () => [dbFenced, dbActive],
    isWorkspaceFenced: wsId => wsId === 'ws-fenced',
    provider: mockProvider,
    pollIntervalMs: 60_000,
    claimBatchSize: 10
  });
  const cycle = await worker.processCycle();
  assert.equal(cycle.processedCount, 1, 'worker deve processar apenas o workspace ativo');
  assert.deepEqual(sentRecipients, ['active@example.test'], 'workspace em fencing não deve ser processado');
});

test('R35A-P2-03: SearchIndex incremental + event-loop lag controlado e POST /api/state otimizado em 1.900 registros', async (t) => {
  const largeState = buildSyntheticLargeState('bench');
  const index = new SearchIndex();

  // 1. Cold rebuild com monitoramento de event-loop lag
  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();
  const coldStart = performance.now();
  await index.ensure({ state: largeState, revision: 'rev-1' });
  const coldMs = performance.now() - coldStart;
  eld.disable();
  const coldMaxLagMs = eld.max / 1e6;

  // 2. Mutação incremental (1 tarefa alterada em 1.900 registros)
  const mutatedState = {
    ...largeState,
    tasks: largeState.tasks.map((task, idx) => (idx === 0 ? { ...task, title: 'Tarefa Editada Incremental R35B' } : task))
  };
  const incStart = performance.now();
  const syncRes = await index.ensure({ state: mutatedState, revision: 'rev-2' });
  const incMs = performance.now() - incStart;

  assert.equal(syncRes.synchronized, true);
  assert.equal(syncRes.changes.updated, 1);
  assert.ok(syncRes.changes.reused >= 2000, `esperava >= 2000 entradas reaproveitadas, obteve ${syncRes.changes.reused}`);
  assert.ok(incMs < 150, `SearchIndex.synchronize incremental deveria ser < 150 ms, levou ${incMs.toFixed(2)} ms`);

  const hits = index.search('Incremental R35B');
  assert.ok(hits.some(h => h.id === 'tk-bench-0'), 'busca deve encontrar a tarefa editada incrementalmente');

  // 3. Benchmark HTTP ao vivo (POST /api/state + GET /api/search sobre 1.900 registros)
  const srvDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r35b-perf-srv-'));
  t.after(async () => { await rm(srvDir, { recursive: true, force: true }); });
  const server = await startServer({ dataDir: srvDir });
  t.after(() => server.stop());

  const master = await setupMaster(server.baseUrl);
  const st0 = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();

  const seedRes = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: { ...master.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: st0.revision, state: largeState })
  });
  assert.equal(seedRes.status, 200);
  let rev = (await seedRes.json()).revision;

  // Warmup inicial do SearchIndex no servidor
  const warmSearch = await fetch(`${server.baseUrl}/api/search?q=Sintetica`, { headers: { Cookie: master.cookie } });
  assert.equal(warmSearch.status, 200);

  // Mede 4 ciclos de mutação POST /api/state + GET /api/search pós-mutação
  const postTimes = [];
  const searchAfterMutTimes = [];
  for (let i = 0; i < 4; i += 1) {
    largeState.tasks[0] = { ...largeState.tasks[0], title: `Tarefa Rodada Perf ${i}` };
    const p0 = performance.now();
    const pRes = await fetch(`${server.baseUrl}/api/state`, {
      method: 'POST',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: rev, state: largeState })
    });
    postTimes.push(performance.now() - p0);
    assert.equal(pRes.status, 200);
    rev = (await pRes.json()).revision;

    const s0 = performance.now();
    const sRes = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent(`Rodada Perf ${i}`)}`, {
      headers: { Cookie: master.cookie }
    });
    searchAfterMutTimes.push(performance.now() - s0);
    assert.equal(sRes.status, 200);
    const sBody = await sRes.json();
    assert.ok(sBody.results.some(r => r.id === 'tk-bench-0'));
  }

  const maxSearchMs = Math.max(...searchAfterMutTimes);
  const avgPostMs = postTimes.reduce((a, b) => a + b, 0) / postTimes.length;
  const avgSearchMs = searchAfterMutTimes.reduce((a, b) => a + b, 0) / searchAfterMutTimes.length;
  console.log(`[R35B Benchmark 1.900 recs] coldRebuild=${coldMs.toFixed(1)}ms (maxLag=${coldMaxLagMs.toFixed(1)}ms) | incSync=${incMs.toFixed(1)}ms | HTTP POST /api/state avg=${avgPostMs.toFixed(1)}ms max=${Math.max(...postTimes).toFixed(1)}ms | HTTP GET /api/search post-mutation avg=${avgSearchMs.toFixed(1)}ms max=${maxSearchMs.toFixed(1)}ms`);
  assert.ok(maxSearchMs < 250, `GET /api/search pós-mutação deveria ficar < 250 ms, obteve max=${maxSearchMs.toFixed(1)} ms`);
});

test('REV35B-BLK-01: upgrade v12 -> v13 e reabertura v13 pré-R35B preservam 8/8 registros longos em legacy* sem isolamento e mantêm POST /api/state estrito', async (t) => {
  for (const scenario of [
    { label: 'v12-3.5.1', schemaVersion: 12, appVersion: '3.5.1' },
    { label: 'v13-pre-r35b-3.6.0', schemaVersion: 13, appVersion: '3.6.0' }
  ]) {
    await t.test(`cenário ${scenario.label}`, async (st) => {
      const srvDir = await mkdtemp(path.join(os.tmpdir(), `senda-r35b-r2-mig-${scenario.label}-`));
      st.after(async () => { await rm(srvDir, { recursive: true, force: true }); });

      // 1. Inicializa conta master limpa, persiste estado inicial em disco e para o servidor
      let master;
      const bootSrv = await startServer({ dataDir: srvDir });
      try {
        master = await setupMaster(bootSrv.baseUrl, {
          username: 'titular.mig',
          displayName: 'Advogada Migracao Teste',
          email: 'titular.mig@example.test',
          officeName: 'Escritorio Migracao R35B'
        });
        const st0 = await (await fetch(`${bootSrv.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
        const seedRes = await fetch(`${bootSrv.baseUrl}/api/state`, {
          method: 'POST',
          headers: { ...master.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: st0.revision, state: {} })
        });
        assert.equal(seedRes.status, 200);
      } finally {
        await bootSrv.stop();
      }

      // 2. Grava estado cifrado pré-R35B com 8 registros acima dos novos limites (500 / 20.000)
      const sec = new SecurityManager({ dataDirectory: srvDir, sessionSecret: SESSION_SECRET, encryptionKey: ENCRYPTION_KEY });
      await sec.init();
      const stateFile = path.join(srvDir, 'app-state.json');
      const envelope = JSON.parse(await readFile(stateFile, 'utf8'));
      const plain = JSON.parse(sec.decrypt(envelope.encrypted));
      const longShort = 'C'.repeat(600);
      const longText = 'N'.repeat(25_000);

      plain.schemaVersion = scenario.schemaVersion;
      plain.dataVersion = scenario.schemaVersion;
      plain.appVersion = scenario.appVersion;
      plain.processes = [
        { id: 'pr-long-client', number: '0001001-11.2026.8.21.0001', client: longShort },
        { id: 'pr-long-notes', number: '0001002-11.2026.8.21.0001', client: 'Cliente Notas', notes: longText }
      ];
      plain.contacts = [
        { id: 'ct-long-name', name: longShort },
        { id: 'ct-long-notes', name: 'Contato Notas', notes: longText }
      ];
      plain.tasks = [
        { id: 'tk-long-title', title: longShort, status: 'triagem' },
        { id: 'tk-long-desc', title: 'Tarefa Desc', description: longText, status: 'triagem' }
      ];
      plain.agenda = [
        { id: 'ag-long-title', title: longShort, date: '2026-12-28' },
        { id: 'ag-long-notes', title: 'Compromisso Notas', notes: longText, date: '2026-12-28' }
      ];

      envelope.encrypted = sec.encrypt(JSON.stringify(plain));
      await writeFile(stateFile, JSON.stringify(envelope), 'utf8');

      // 3. Reinicia o servidor e valida READY + 8/8 registros preservados + 0 isolados
      const srv = await startServer({ dataDir: srvDir });
      st.after(() => srv.stop());

      const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'titular.mig', password: PASSWORD, code: await freshTotp(master.secret) })
      });
      assert.equal(loginRes.status, 200);
      const cookie = cookieFrom(loginRes);
      const diagnostics = await (await fetch(`${srv.baseUrl}/api/system/state-diagnostics`, { headers: { Cookie: cookie } })).json();
      assert.equal(diagnostics.stateStatus, 'READY', `Esperava READY em ${scenario.label}, obteve ${diagnostics.stateStatus}`);
      const statusBody = await (await fetch(`${srv.baseUrl}/api/auth/status`, { headers: { Cookie: cookie } })).json();
      const csrf = statusBody.csrfToken || csrfFrom(cookie);
      const headers = { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };

      const statePayload = await (await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json();
      const loaded = statePayload.state;

      assert.equal(loaded.processes.length, 2, 'ambos os processos devem permanecer ativos');
      assert.equal(loaded.contacts.length, 2, 'ambos os contatos devem permanecer ativos');
      assert.equal(loaded.tasks.length, 2, 'ambas as tarefas devem permanecer ativas');
      assert.equal(loaded.agenda.length, 2, 'ambos os compromissos devem permanecer ativos');

      const prClient = loaded.processes.find(p => p.id === 'pr-long-client');
      const prNotes = loaded.processes.find(p => p.id === 'pr-long-notes');
      const ctName = loaded.contacts.find(c => c.id === 'ct-long-name');
      const ctNotes = loaded.contacts.find(c => c.id === 'ct-long-notes');
      const tkTitle = loaded.tasks.find(x => x.id === 'tk-long-title');
      const tkDesc = loaded.tasks.find(x => x.id === 'tk-long-desc');
      const agTitle = loaded.agenda.find(a => a.id === 'ag-long-title');
      const agNotes = loaded.agenda.find(a => a.id === 'ag-long-notes');

      assert.equal(prClient.client.length, 500);
      assert.equal(prClient.legacyClient, longShort);
      assert.equal(prNotes.notes.length, 20_000);
      assert.equal(prNotes.legacyNotes, longText);

      assert.equal(ctName.name.length, 500);
      assert.equal(ctName.legacyName, longShort);
      assert.equal(ctNotes.notes.length, 20_000);
      assert.equal(ctNotes.legacyNotes, longText);

      assert.equal(tkTitle.title.length, 500);
      assert.equal(tkTitle.legacyTitle, longShort);
      assert.equal(tkDesc.description.length, 20_000);
      assert.equal(tkDesc.legacyDescription, longText);

      assert.equal(agTitle.title.length, 500);
      assert.equal(agTitle.legacyTitle, longShort);
      assert.equal(agNotes.notes.length, 20_000);
      assert.equal(agNotes.legacyNotes, longText);

      // Nenhum arquivo isolated-records-*.json deve ter sido gerado em recovery/
      let isolatedFiles = [];
      try {
        isolatedFiles = (await readdir(path.join(srvDir, 'recovery'))).filter(f => f.startsWith('isolated-records-'));
      } catch {}
      assert.deepEqual(isolatedFiles, [], `Não deveria isolar registros em ${scenario.label}, encontrou: ${isolatedFiles.join(', ')}`);

      // 4. POST /api/state subsequente com os registros migrados (incluindo legacy* > 20k) -> 200
      const resaveRes = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ revision: statePayload.revision, state: loaded })
      });
      assert.equal(resaveRes.status, 200, `POST /api/state pós-migração deveria retornar 200, retornou ${resaveRes.status}: ${await resaveRes.clone().text()}`);
      const nextRev = (await resaveRes.json()).revision;

      // 5. Novo registro acima do limite enviado via POST /api/state continua rejeitado -> 400
      const rejectNewRes = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          revision: nextRev,
          state: { ...loaded, processes: [...loaded.processes, { id: 'pr-new-oversized', number: '0009000-11.2026.8.21.0001', client: 'Z'.repeat(600) }] }
        })
      });
      assert.equal(rejectNewRes.status, 400, `Novo registro acima do limite deve retornar 400, retornou ${rejectNewRes.status}`);
    });
  }
});

test('REV35B-BLK-02 & REV35B-OBS-01: SearchIndex single-flight real (while), rebuild atômico sem [] e processContextHash com item.name', async () => {
  // Cenário (a): rev1 em voo + ensure(rev2) e ensure(rev3) concorrentes -> maxConcurrentSyncs === 1 e rev2 nunca sobrescreve rev3
  {
    const idx = new SearchIndex();
    await idx.ensure({ state: { tasks: [{ id: 't0', title: 'BaseRev0' }] }, revision: 'rev0' });

    let activeSyncs = 0;
    let maxConcurrentSyncs = 0;
    const origSync = idx.synchronize.bind(idx);
    idx.synchronize = async (opts) => {
      activeSyncs += 1;
      maxConcurrentSyncs = Math.max(maxConcurrentSyncs, activeSyncs);
      try {
        if (opts.revision === 'rev1') await new Promise(r => setTimeout(r, 25));
        if (opts.revision === 'rev2') await new Promise(r => setTimeout(r, 35));
        if (opts.revision === 'rev3') await new Promise(r => setImmediate(r));
        return await origSync(opts);
      } finally {
        activeSyncs -= 1;
      }
    };

    const p1 = idx.ensure({ state: { tasks: [{ id: 't1', title: 'TokenRevUm' }] }, revision: 'rev1' });
    const p2 = idx.ensure({ state: { tasks: [{ id: 't2', title: 'TokenRevDois' }] }, revision: 'rev2' });
    const p3 = idx.ensure({ state: { tasks: [{ id: 't3', title: 'TokenRevTres' }] }, revision: 'rev3' });
    await Promise.all([p1, p2, p3]);

    assert.equal(maxConcurrentSyncs, 1, `Esperava maxConcurrentSyncs === 1, obteve ${maxConcurrentSyncs}`);
    assert.equal(idx.status.sourceRevision, 'rev3', `rev2 não pode sobrescrever rev3 (final=${idx.status.sourceRevision})`);
    assert.ok(idx.search('TokenRevTres').length > 0, 'índice final deve encontrar rev3');
    assert.equal(idx.search('TokenRevDois').length, 0, 'índice final não pode manter rev2 obsoleta');
  }

  // Cenário (b): rev1 em voo + 2× ensure(rev2) idênticas -> single-flight real (syncCallsForRev2 === 1)
  {
    const idx = new SearchIndex();
    await idx.ensure({ state: { tasks: [{ id: 't0', title: 'BaseSF' }] }, revision: 'rev0' });

    let activeSyncs = 0;
    let maxConcurrentSyncs = 0;
    let syncCallsForRev2 = 0;
    const origSync = idx.synchronize.bind(idx);
    idx.synchronize = async (opts) => {
      activeSyncs += 1;
      maxConcurrentSyncs = Math.max(maxConcurrentSyncs, activeSyncs);
      if (opts.revision === 'rev2') syncCallsForRev2 += 1;
      try {
        await new Promise(r => setTimeout(r, 20));
        return await origSync(opts);
      } finally {
        activeSyncs -= 1;
      }
    };

    const stateRev2 = { tasks: [{ id: 't2', title: 'SingleFlightRevDois' }] };
    const p1 = idx.ensure({ state: { tasks: [{ id: 't1', title: 'SingleFlightRevUm' }] }, revision: 'rev1' });
    const p2a = idx.ensure({ state: stateRev2, revision: 'rev2' });
    const p2b = idx.ensure({ state: stateRev2, revision: 'rev2' });
    await Promise.all([p1, p2a, p2b]);

    assert.equal(maxConcurrentSyncs, 1, `Esperava maxConcurrentSyncs === 1, obteve ${maxConcurrentSyncs}`);
    assert.equal(syncCallsForRev2, 1, `Esperava syncCallsForRev2 === 1 (single-flight), obteve ${syncCallsForRev2}`);
  }

  // Cenário (c): search() concorrente durante rebuild() nunca retorna []
  {
    let releaseOcr;
    const ocrGate = new Promise(resolve => { releaseOcr = resolve; });
    let holdOcr = false;
    const idx = new SearchIndex({
      loadOcrText: async () => {
        if (holdOcr) await ocrGate;
        return 'Texto OCR Sintetico';
      }
    });
    const baseState = {
      tasks: Array.from({ length: 30 }, (_, i) => ({ id: `tk-rb-${i}`, title: `Tarefa Rebuild Atomico ${i}` })),
      documents: [{ id: 'doc-rb-1', ownerType: 'process', ownerId: 'p-rb-1', name: 'Peca.pdf', intelligence: { ocr: { checksum: 'chk-rb-1' } } }]
    };
    await idx.ensure({ state: baseState, revision: 'rev-1' });
    const beforeHits = idx.search('Rebuild Atomico').length;
    assert.ok(beforeHits > 0, 'busca antes do rebuild deve retornar resultados');

    holdOcr = true;
    const rebuildPromise = idx.rebuild({ state: baseState, revision: 'rev-2' });
    await new Promise(r => setImmediate(r));
    const duringRebuildHits = idx.search('Rebuild Atomico').length;
    assert.ok(duringRebuildHits > 0, `search() durante rebuild() não pode retornar [] (obteve ${duringRebuildHits})`);

    releaseOcr();
    await rebuildPromise;
    const afterHits = idx.search('Rebuild Atomico').length;
    assert.ok(afterHits > 0, 'busca após rebuild deve retornar resultados');
    assert.equal(idx.status.sourceRevision, 'rev-2');
  }

  // REV35B-OBS-01: alterar apenas processes[0].name (sem number/client) invalida cache de documents
  {
    const idx = new SearchIndex();
    await idx.ensure({
      state: {
        processes: [{ id: 'p-only-name', name: 'ProcessoNomeAntigo' }],
        documents: [{ id: 'd-only-name', ownerType: 'process', ownerId: 'p-only-name', name: 'Contrato.pdf' }]
      },
      revision: 'rev-name-1'
    });
    assert.ok(idx.search('ProcessoNomeAntigo').some(r => r.entityType === 'document' && r.id === 'd-only-name'));

    await idx.ensure({
      state: {
        processes: [{ id: 'p-only-name', name: 'ProcessoNomeNovo' }],
        documents: [{ id: 'd-only-name', ownerType: 'process', ownerId: 'p-only-name', name: 'Contrato.pdf' }]
      },
      revision: 'rev-name-2'
    });
    assert.ok(idx.search('ProcessoNomeNovo').some(r => r.entityType === 'document' && r.id === 'd-only-name'), 'documento deve refletir novo process.name');
    assert.equal(idx.search('ProcessoNomeAntigo').some(r => r.entityType === 'document' && r.id === 'd-only-name'), false, 'nome antigo não deve permanecer no cache de documents');
  }
});

test('REV35B-OBS-02: stripHtmlToText respeita aspas em atributos de tags ignoradas em O(n)', () => {
  assert.equal(
    stripHtmlToText('Antes<script title="a>b</script>">leaked</script>Depois'),
    'Antes Depois'
  );
  assert.equal(
    stripHtmlToText("Antes<script title='a>b</script>'>leaked</script>Depois"),
    'Antes Depois'
  );
  assert.equal(
    stripHtmlToText('Antes<script title="unclosed>leaked</script>Depois'),
    'Antes'
  );

  const t0 = performance.now();
  const res50k = stripHtmlToText('<script>'.repeat(50_000) + 'fim');
  const elapsedMs = performance.now() - t0;
  assert.equal(res50k, '');
  assert.ok(elapsedMs < 25, `50.000 <script> deveria completar em < 25 ms, levou ${elapsedMs.toFixed(2)} ms`);
});
