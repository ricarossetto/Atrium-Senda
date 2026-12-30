import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateTotp, SecurityManager } from '../lib/security.mjs';
import {
  buildRelevantOfficeContext,
  buildSelectedAssistantContextMessage,
  hasPrivateOfficeContext,
  isSecretOrRestrictedRecord
} from '../lib/ai-context.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { NotificationService, EVENT_TYPES, CADENCES } from '../lib/notifications/notification-service.mjs';
import { dispatchScheduledBulletins } from '../lib/notifications/helpers-bulletin-cadence.mjs';
import { assertPdpjResponse } from '../lib/judicial-intelligence/providers/pdpj/client.mjs';
import { JI_ERROR_CODES } from '../lib/judicial-intelligence/core/errors.mjs';
import { collectDatajud } from '../collector/adapters/datajud.mjs';
import { buildJevProviderRequest, callJev } from '../lib/jev-beta/client.mjs';
import { isSafeLegalMcpBaseUrl } from '../lib/legal-intelligence/providers/provider-registry.mjs';
import { createLegalMcpProvider } from '../lib/legal-intelligence/providers/legal-mcp-provider.mjs';
import { createLegalIntelligenceService } from '../lib/legal-intelligence/index.mjs';
import { documentsFromSelectedContext } from '../lib/legal-intelligence/pipeline.mjs';
import { createPinnedHttpsFetch, pruneRateLimitWindows } from '../lib/security/network-guard.mjs';
import { EventEmitter } from 'node:events';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

const ADMIN_PASS = 'Senha-R26B-Admin-2026!';
const MEMBER_PASS = 'Senha-R26B-Member-2026!';

const GEMINI_PRELOAD = `
import { appendFileSync } from 'node:fs';
const capturePath = process.env.ATRIUM_TEST_R26_CAPTURE;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (/generativelanguage\\.googleapis\\.com/.test(url)) {
    const headers = init?.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : (init?.headers && typeof init.headers === 'object' ? init.headers : {});
    if (capturePath) {
      try {
        appendFileSync(capturePath, JSON.stringify({
          url,
          headers,
          body: init?.body ? String(init.body) : ''
        }) + '\\n');
      } catch {}
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Resposta sintética R26B.' }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return originalFetch(input, init);
};
`;

async function setupMaster(baseUrl, { username = 'admin_r26', email = 'admin.r26@example.test', password = ADMIN_PASS, workspaceName = 'Escritório R26' } = {}) {
  let res = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Administradora Teste',
    email,
    password,
    workspaceName
  });
  const setup = await res.json();
  assert.equal(res.status, 200, JSON.stringify(setup));
  res = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return {
    id: verified.user.id,
    workspaceId: verified.user.workspaceId,
    username,
    password,
    manualSecret: setup.manualSecret,
    cookie,
    csrf: verified.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }
  };
}

async function registerWorkspace(baseUrl, { username = 'admin_b_r26', email = 'admin.b.r26@example.test', password = ADMIN_PASS, workspaceName = 'Escritório B R26' } = {}) {
  let res = await postJson(`${baseUrl}/api/auth/workspaces/register`, {
    username,
    displayName: 'Administradora Teste B',
    email,
    password,
    workspaceName
  });
  const setup = await res.json();
  assert.equal(res.status, 200, JSON.stringify(setup));
  res = await postJson(`${baseUrl}/api/auth/workspaces/register/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return {
    id: verified.user.id,
    workspaceId: verified.user.workspaceId,
    username,
    password,
    manualSecret: setup.manualSecret,
    cookie,
    csrf: verified.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }
  };
}

async function createMember(baseUrl, master, { username, email, officeRoleId, password = MEMBER_PASS }) {
  let res = await postJson(`${baseUrl}/api/auth/register`, {
    username,
    displayName: `Membro ${officeRoleId}`,
    email,
    password,
    officeRoleId
  }, master.headers);
  const reg = await res.json();
  assert.equal(res.status, 200, JSON.stringify(reg));
  res = await postJson(`${baseUrl}/api/auth/register/verify`, {
    setupToken: reg.setupToken,
    skipMfa: true
  });
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  res = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } });
  const member = (await res.json()).users.find(u => u.username === username);
  assert.ok(member?.id, `membro ${username} deve existir`);
  res = await postJson(`${baseUrl}/api/auth/users/manage`, {
    userId: member.id,
    status: 'active',
    password: master.password,
    code: await freshTotp(master.manualSecret)
  }, master.headers);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  res = await postJson(`${baseUrl}/api/auth/login`, { username, password });
  const logged = await res.json();
  assert.equal(res.status, 200, JSON.stringify(logged));
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return {
    id: logged.user.id,
    username,
    cookie,
    csrf: logged.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': logged.csrfToken }
  };
}

test('R26A-P1-01, P2-01, P2-05, P3-01, P3-03 (unitários): sigilo IA, PDPJ 429, DataJud 401/UA, DNS rebinding e poda de rate limit', async () => {
  // R26A-P1-01 + REV26B-BLK-01: predicado unificado de sigilo (booleanos + strings + níveis falsos) e CNJ sem máscara
  assert.equal(isSecretOrRestrictedRecord({ segredoJustica: true }), true);
  assert.equal(isSecretOrRestrictedRecord({ segredoJustica: 'true' }), true);
  assert.equal(isSecretOrRestrictedRecord({ segredoJustica: ' 1 ' }), true);
  assert.equal(isSecretOrRestrictedRecord({ segredoJustica: 'SIM' }), true);
  assert.equal(isSecretOrRestrictedRecord({ secrecy: true }), true);
  assert.equal(isSecretOrRestrictedRecord({ secrecy: 'true' }), true);
  assert.equal(isSecretOrRestrictedRecord({ isSecret: true }), true);
  assert.equal(isSecretOrRestrictedRecord({ isSecret: 'true' }), true);
  assert.equal(isSecretOrRestrictedRecord({ secrecyLevel: 2 }), true);
  assert.equal(isSecretOrRestrictedRecord({ secrecyLevel: 'Segredo de Justiça (Nível 1)' }), true);
  assert.equal(isSecretOrRestrictedRecord({ restricted: true }), true);
  assert.equal(isSecretOrRestrictedRecord({ restricted: 'true' }), true);
  assert.equal(isSecretOrRestrictedRecord({ domicilioMeta: { segredoJustica: true } }), true);
  assert.equal(isSecretOrRestrictedRecord({ domicilioMeta: { segredoJustica: 'true' } }), true);
  assert.equal(isSecretOrRestrictedRecord({ secrecyLevel: 0, secrecy: false }), false);
  for (const falsyLevel of ['false', '0', 'nao', 'não', 'no', 'off', 'none', 'publico', 'público', '']) {
    assert.equal(isSecretOrRestrictedRecord({ secrecyLevel: falsyLevel }), false, `secrecyLevel=${JSON.stringify(falsyLevel)} deve retornar false`);
    assert.equal(isSecretOrRestrictedRecord({ nivelSigilo: falsyLevel }), false, `nivelSigilo=${JSON.stringify(falsyLevel)} deve retornar false`);
  }
  assert.equal(isSecretOrRestrictedRecord({ segredoJustica: 'false', restricted: '0' }), false);

  // documentsFromSelectedContext filtra registros sigilosos
  assert.deepEqual(
    documentsFromSelectedContext({
      intimation: { id: 'int-sec-pipe', process: '5000999-99.2026.8.21.0001', originalText: 'TEOR-SECRETO', segredoJustica: 'true' }
    }),
    []
  );

  const secretState = {
    processes: [
      { id: 'proc-sec', number: '5000999-99.2026.8.21.0001', client: 'Cliente Sigiloso Teste', segredoJustica: 'true', secrecyLevel: 2 },
      { id: 'proc-pub', number: '5000111-11.2026.8.21.0001', client: 'Cliente Publico Teste', secrecy: false }
    ],
    intimations: [
      { id: 'int-sec', process: '5000999-99.2026.8.21.0001', processId: 'proc-sec', text: 'TEOR-SIGILOSO-SECRETO', domicilioMeta: { segredoJustica: 'true' } },
      { id: 'int-sec-unmasked', process: '50009999920268210001', text: 'TEOR-CNJ-SEM-MASCARA-SIGILOSO' }
    ]
  };
  assert.equal(hasPrivateOfficeContext(secretState, {}, 'Analise 5000999-99.2026.8.21.0001', {}), true);
  assert.equal(hasPrivateOfficeContext(secretState, {}, 'Analise', { intimation: { id: 'int-sec-unmasked', process: '50009999920268210001' } }), true);
  const built = buildRelevantOfficeContext(secretState, {}, 'Analise os processos 5000999-99.2026.8.21.0001 e 5000111-11.2026.8.21.0001 e int-sec-unmasked', {});
  assert.ok(built.includes('Cliente Publico Teste'), 'processo público deve constar no contexto');
  assert.ok(!built.includes('Cliente Sigiloso Teste'), 'cliente sigiloso não pode vazar para o prompt');
  assert.ok(!built.includes('TEOR-SIGILOSO-SECRETO'), 'intimação sigilosa não pode vazar para o prompt');
  assert.ok(!built.includes('TEOR-CNJ-SEM-MASCARA-SIGILOSO'), 'intimação com CNJ sem máscara vinculada a processo sigiloso não pode vazar');
  assert.equal(buildSelectedAssistantContextMessage({ process: { id: 'proc-sec', number: '5000999-99.2026.8.21.0001', segredoJustica: 'true' } }), '');

  // R26A-P2-01: PDPJ 429 -> RATE_LIMITED
  assert.throws(
    () => assertPdpjResponse({ ok: false, status: 429, body: Buffer.from('') }, { provider: 'pdpj', operation: 'communications' }),
    err => err?.code === JI_ERROR_CODES.RATE_LIMITED && err?.status === 429
  );

  // R26A-P2-01 + R26A-P3-03: DataJud 401 diagnóstico claro + User-Agent ATRIUM-Senda/3.6
  let capturedUserAgent = '';
  const djResult = await collectDatajud(
    { allowKeyRefresh: false, requestSpacingMs: 0, maxAttempts: 1 },
    {},
    { processes: [{ number: '5000111-11.2026.8.21.0001' }] },
    {
      fetchImpl: async (_url, init) => {
        capturedUserAgent = String(init?.headers?.['User-Agent'] || '');
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      },
      sleep: async () => {}
    }
  );
  assert.match(capturedUserAgent, /^ATRIUM-Senda\/3\.6\b/, 'User-Agent deve usar branding oficial ATRIUM-Senda/3.6');
  assert.doesNotMatch(capturedUserAgent, /Keller/i, 'User-Agent não pode conter branding legado');
  assert.equal(djResult.authRejected, true);
  assert.match(String(djResult.authDiagnostic || ''), /401/);
  assert.match(String(djResult.authDiagnostic || ''), /DATAJUD_API_KEY/);

  // R26A-P2-05: DNS rebinding em buildJevProviderRequest (assertJevUrl), isSafeLegalMcpBaseUrl, callJev e createLegalMcpProvider
  for (const host of ['127.0.0.1.nip.io', '10.0.0.1.xip.io', '127.0.0.1.sslip.io', 'sub.lvh.me', 'app.localtest.me', 'intranet.local', 'svc.internal']) {
    assert.throws(
      () => buildJevProviderRequest({ schemaId: 'publication_triage', state: 'Publicação de teste.', apiUrl: `https://${host}/v1/systemone` }),
      err => err?.code === 'BLOCKED_HOST',
      `assertJevUrl deve bloquear ${host}`
    );
    assert.equal(isSafeLegalMcpBaseUrl(`https://${host}/api/legal`), false, `isSafeLegalMcpBaseUrl deve bloquear ${host}`);
  }
  await assert.rejects(
    () => callJev({
      request: { url: 'https://rebinding.example.test/v1/systemone', headers: {}, body: { model: 'm', state: 's', questions: {} } },
      apiKey: 'synthetic-jev-key-1234567890',
      fetchImpl: async () => { throw new Error('não deveria chamar fetch quando DNS resolve IP privado'); },
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }]
    }),
    err => err?.code === 'BLOCKED_HOST'
  );
  const mcp = createLegalMcpProvider({
    baseUrl: 'https://rebinding.example.test/api/legal',
    enabled: true,
    fetchImpl: async () => { throw new Error('não deveria chamar fetch quando DNS resolve IP privado'); },
    lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }]
  });
  const mcpRes = await mcp.callTool('jurisprudencia_buscar', { termo: 'prescricao' });
  assert.equal(mcpRes.ok, false);
  assert.equal(mcpRes.error?.code, 'PROVIDER_BLOCKED_HOST');

  // REV26B-BLK-04: createLegalMcpProvider exige https: e rejeita IP literal privado mesmo com fetchImpl customizado
  let customFetchCalled = false;
  for (const badBase of ['http://127.0.0.1:8080/api/legal', 'http://api.example.test/api/legal', 'https://10.0.0.5/api/legal', 'https://[::ffff:127.0.0.1]/api/legal']) {
    const unsafeMcp = createLegalMcpProvider({
      baseUrl: badBase,
      enabled: true,
      fetchImpl: async () => {
        customFetchCalled = true;
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' };
      }
    });
    const blocked = await unsafeMcp.callTool('jurisprudencia_buscar', { termo: 'prescricao' });
    assert.equal(blocked.ok, false, `createLegalMcpProvider deve bloquear ${badBase}`);
    assert.equal(blocked.error?.code, 'PROVIDER_BLOCKED_HOST');
  }
  assert.equal(customFetchCalled, false, 'fetchImpl customizado não deve ser invocado para URL insegura');

  // REV26B-BLK-04: createPinnedHttpsFetch fixa IP, servername, Host e bloqueia 3xx
  let capturedReqOpts = null;
  const fakeHttpsRequest = (opts, onResponse) => {
    capturedReqOpts = opts;
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = err => req.emit('error', err);
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      res.destroy = () => {};
      onResponse(res);
      res.emit('data', Buffer.from(JSON.stringify({ ok: true })));
      res.emit('end');
    };
    return req;
  };
  const pinnedFetch = createPinnedHttpsFetch('93.184.216.34', { requestImpl: fakeHttpsRequest, context: 'test-pin' });
  const pinnedResp = await pinnedFetch('https://api.example.test/v1/systemone', { method: 'POST', body: '{}' });
  assert.equal(pinnedResp.ok, true);
  assert.equal(capturedReqOpts.hostname, '93.184.216.34');
  assert.equal(capturedReqOpts.servername, 'api.example.test');
  assert.equal(capturedReqOpts.headers.Host, 'api.example.test');
  const lookedUp = await new Promise((resolve, reject) => {
    capturedReqOpts.lookup('api.example.test', {}, (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })));
  });
  assert.deepEqual(lookedUp, { addr: '93.184.216.34', fam: 4 });

  // createPinnedHttpsFetch rejeita redirecionamento 302
  const redirectReq = (_opts, onResponse) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = err => req.emit('error', err);
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 302;
      res.headers = { location: 'http://127.0.0.1/' };
      res.destroy = () => {};
      onResponse(res);
    };
    return req;
  };
  const pinnedRedirectFetch = createPinnedHttpsFetch('93.184.216.34', { requestImpl: redirectReq, context: 'test-redirect' });
  await assert.rejects(
    () => pinnedRedirectFetch('https://api.example.test/v1/systemone', { method: 'POST', body: '{}' }),
    err => err?.code === 'REDIRECT_BLOCKED'
  );

  // REV26B-BLK-04: createLegalIntelligenceService valida isSafeLegalMcpBaseUrl e repassa fetchImpl
  const liUnsafe = await createLegalIntelligenceService({
    rootDir: process.cwd(),
    env: { ATRIUM_LEGAL_MCP_ENABLED: 'true', ATRIUM_LEGAL_MCP_BASE_URL: 'http://127.0.0.1:8080/legal' },
    fetchImpl: async () => { throw new Error('não deveria ser chamado'); }
  });
  assert.equal(liUnsafe.provider.isConfigured(), false, 'createLegalIntelligenceService deve desabilitar baseUrl insegura');
  let liFetchHit = false;
  const liSafe = await createLegalIntelligenceService({
    rootDir: process.cwd(),
    env: { ATRIUM_LEGAL_MCP_ENABLED: 'true', ATRIUM_LEGAL_MCP_BASE_URL: 'https://api.example.test/legal' },
    fetchImpl: async () => {
      liFetchHit = true;
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ result: [] }) };
    }
  });
  const liCall = await liSafe.provider.callTool('jurisprudencia_buscar', { termo: 'prescricao' });
  assert.equal(liCall.ok, true);
  assert.equal(liFetchHit, true, 'createLegalIntelligenceService deve repassar fetchImpl para createLegalMcpProvider');

  // R26A-P3-01: pruneRateLimitWindows limpa entradas expiradas e impõe teto
  const windows = new Map();
  const now = Date.now();
  for (let i = 0; i < 1005; i += 1) {
    windows.set(`ip-${i}`, { startedAt: i < 800 ? now - 120_000 : now, count: 1 });
  }
  const removed = pruneRateLimitWindows(windows, now, 60_000, 1000);
  assert.equal(removed, 800);
  assert.equal(windows.size, 205);
});

test('R26A-P1-02 (unitário): secretary não recebe boletins de PUBLICATION_NEW no modo open', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'senda-r26b-notif-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new NotificationDatabase({ dbPath: path.join(dir, 'notifications.sqlite') });
  t.after(() => db.close());
  const wsId = 'ws-r26';
  db.bindWorkspace(wsId);
  db.setWorkspaceEnabled(true);
  const secretaryUser = {
    id: 'usr-sec-1',
    username: 'secretaria_r26',
    displayName: 'Secretária Teste',
    email: 'secretaria.r26@example.test',
    role: 'collaborator',
    officeRoleId: 'secretary',
    status: 'active',
    workspaceId: wsId
  };
  const service = new NotificationService({
    db,
    provider: { send: async () => ({ ok: true, id: 'msg-1' }) },
    securityManager: {
      listUsers: () => [secretaryUser],
      listTeams: () => [],
      officeProfile: () => ({ accessMode: 'open' })
    },
    routingSecret: 'synthetic-routing-secret-r26b-0000'
  });

  const pref = await service.resolveUserPreference(wsId, secretaryUser.id, EVENT_TYPES.PUBLICATION_NEW, secretaryUser.role, [secretaryUser.username], secretaryUser);
  assert.deepEqual(pref, { cadence: CADENCES.DISABLED, enabled: false });

  const nowIso = '2026-12-22T15:00:00.000Z'; // 12:00 BRT (slot 8 ativo)
  db.recordEvent({
    workspaceId: wsId,
    eventType: EVENT_TYPES.PUBLICATION_NEW,
    fingerprint: 'fp-pub-sec-r26',
    payload: {
      id: 'pub-sec-r26',
      process: '5000222-22.2026.8.21.0001',
      text: 'Íntegra confidencial da publicação.'
    },
    createdAt: '2026-12-22T14:30:00.000Z'
  });

  const dispatch = await dispatchScheduledBulletins(service, wsId, [secretaryUser], {
    processes: [{ id: 'p-1', number: '5000222-22.2026.8.21.0001', client: 'Cliente Teste' }],
    intimations: [{ id: 'pub-sec-r26', process: '5000222-22.2026.8.21.0001', text: 'Íntegra confidencial da publicação.' }]
  }, { now: nowIso, accessMode: 'open' });
  assert.equal(dispatch.enqueued, 0, 'secretary não pode receber boletim de PUBLICATION_NEW no modo open');
});

test('R26A HTTP integrado: P1-01..06, P2-02, P2-03, P2-04 e P3-01', async (t) => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'senda-r26b-http-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const capturePath = path.join(scratch, 'gemini-capture.jsonl');
  const preloadPath = path.join(scratch, 'gemini-preload.mjs');
  await writeFile(preloadPath, GEMINI_PRELOAD, 'utf8');

  const server = await startTestServer({
    dataDirectory: path.join(scratch, 'data'),
    env: {
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${pathToFileURL(preloadPath).href}`].filter(Boolean).join(' '),
      ATRIUM_TEST_R26_CAPTURE: capturePath,
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      ATRIUM_PUBLIC_SIGNUP: 'true',
      JEV_API_KEY: 'synthetic-host-jev-env-key-000000000000'
    }
  });
  t.after(() => server.stop());

  const master = await setupMaster(server.baseUrl, { username: 'admin_a_r26', email: 'admin.a.r26@example.test', workspaceName: 'Escritório A R26' });
  const intern = await createMember(server.baseUrl, master, { username: 'intern_r26', email: 'intern.r26@example.test', officeRoleId: 'intern' });
  const secretary = await createMember(server.baseUrl, master, { username: 'secretary_r26', email: 'secretary.r26@example.test', officeRoleId: 'secretary' });
  const finance = await createMember(server.baseUrl, master, { username: 'finance_r26', email: 'finance.r26@example.test', officeRoleId: 'finance' });
  const associate = await createMember(server.baseUrl, master, { username: 'associate_r26', email: 'associate.r26@example.test', officeRoleId: 'associate' });

  // Configurar Gemini (capturado pelo preload)
  let res = await postJson(`${server.baseUrl}/api/ai/configure`, {
    provider: 'gemini',
    apiKey: 'AIzaSySyntheticTestKeyR26B000000000',
    model: 'gemini-3.5-flash-lite'
  }, master.headers);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));

  // Semear processo público, processo sigiloso, publicação sigilosa, processo privado órfão e documento privado órfão
  const env0 = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  res = await postJson(`${server.baseUrl}/api/state`, {
    revision: env0.revision,
    state: {
      ...(env0.state || {}),
      processes: [
        { id: 'proc-pub-1', number: '5000100-00.2026.8.21.0001', client: 'Cliente Publico R26', scope: 'office' },
        {
          id: 'proc-sec-1',
          number: '5000900-00.2026.8.21.0001',
          client: 'Cliente Sigiloso R26',
          scope: 'office',
          segredoJustica: true,
          secrecyLevel: 2,
          lastMovement: 'TEOR-SEGREDO-MOVIMENTO-PROC-R26',
          expenses: [
            { id: 'exp-sec-proc-1', description: 'Custas sigilosas processo TEOR-FIN-SEC-PROC', amount: 150, status: 'pendente' }
          ]
        },
        { id: 'proc-orphan-priv', number: '5000800-00.2026.8.21.0001', client: 'Cliente Orfao Privado', scope: 'private' }
      ],
      officeExpenses: [
        { id: 'exp-sec-office-1', description: 'Despesa ligada a CNJ sigiloso TEOR-FIN-SEC-OFFICE', process: '50009000020268210001', amount: 80, status: 'pendente' },
        { id: 'exp-sec-flag-1', description: 'Despesa com flag sigilosa direta TEOR-FIN-SEC-FLAG', segredoJustica: 'true', amount: 95, status: 'pendente' }
      ],
      intimations: [
        {
          id: 'pub-sigilo-1',
          process: '5000900-00.2026.8.21.0001',
          processId: 'proc-sec-1',
          client: 'Cliente Sigiloso R26',
          title: 'Intimação Sigilosa',
          date: '2026-12-20',
          text: 'TEOR-SIGILOSO-DECISAO-SECRETA-R26',
          segredoJustica: true,
          restricted: true
        },
        {
          id: 'pub-unmasked-linked-1',
          process: '50009000020268210001',
          client: 'Cliente Sigiloso R26',
          title: 'Intimação CNJ Sem Máscara',
          date: '2026-12-20',
          text: 'TEOR-UNMASKED-SIGILOSO-R26'
        },
        {
          id: 'pub-office-linked-orphan-priv',
          process: '5000800-00.2026.8.21.0001',
          processId: 'proc-orphan-priv',
          client: 'Cliente Orfao Privado',
          title: 'Intimação Office Ligada a Processo Privado Órfão',
          date: '2026-12-20',
          text: 'Texto de publicação office vinculada a processo privado órfão',
          scope: 'office'
        }
      ],
      tasks: [
        {
          id: 'task-pub-sec-1',
          title: 'Tarefa de publicação sigilosa TEOR-TASK-SIGILOSO',
          process: '5000100-00.2026.8.21.0001',
          intimationId: 'pub-sigilo-1',
          status: 'concluida'
        },
        {
          id: 'task-sec-open-1',
          title: 'Manifestar sobre decisão sigilosa TEOR-TASK-SEC-OPEN-1',
          process: '5000900-00.2026.8.21.0001',
          processId: 'proc-sec-1',
          intimationId: 'pub-sigilo-1',
          deadline: '2026-12-28',
          status: 'pendente'
        },
        {
          id: 'task-sec-open-2',
          title: 'Manifestar sobre decisão sigilosa TEOR-TASK-SEC-OPEN-2',
          process: '5000900-00.2026.8.21.0001',
          processId: 'proc-sec-1',
          intimationId: 'pub-sigilo-1',
          deadline: '2026-12-28',
          status: 'pendente'
        }
      ],
      documents: [
        {
          id: 'doc-linked-orphan-priv',
          name: 'doc-ligado-a-orfao.txt',
          originalName: 'doc-ligado-a-orfao.txt',
          ownerType: 'process',
          ownerId: 'proc-orphan-priv',
          scope: 'office',
          mimeType: 'text/plain',
          size: 10
        }
      ]
    }
  }, master.headers);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));

  // R26A-P1-01 + R26A-P2-02 + REV26B-BLK-01: chat, draft e plan/run com contexto sigiloso (direto ou CNJ sem máscara) -> 403 fail-closed
  res = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Resuma esta publicação.',
    context: { intimation: { id: 'pub-sigilo-1' } },
    history: []
  }, master.headers);
  assert.equal(res.status, 403, 'chat com contexto sigiloso explícito deve falhar fechado (403)');

  res = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Resuma esta publicação com CNJ sem máscara.',
    context: { intimation: { id: 'pub-unmasked-linked-1' } },
    history: []
  }, master.headers);
  assert.equal(res.status, 403, 'chat com intimação de CNJ sem máscara vinculada a processo sigiloso deve retornar 403');

  res = await postJson(`${server.baseUrl}/api/ai/draft`, {
    message: 'Redija embargos de declaração sobre esta publicação.',
    context: { intimation: { id: 'pub-sigilo-1' } },
    history: []
  }, master.headers);
  assert.equal(res.status, 403, 'POST /api/ai/draft com contexto sigiloso deve falhar fechado (403)');

  res = await postJson(`${server.baseUrl}/api/ai/draft`, {
    message: 'Redija petição sobre esta publicação.',
    context: { intimation: { id: 'pub-unmasked-linked-1' } },
    history: []
  }, master.headers);
  assert.equal(res.status, 403, 'POST /api/ai/draft com CNJ sem máscara vinculado a processo sigiloso deve retornar 403');

  // Plano agêntico com contexto sigiloso bloqueado com 403 no /run
  const planCreateRes = await postJson(`${server.baseUrl}/api/legal-intelligence/plans`, {
    message: 'Elaborar contestação com base na publicação.',
    context: { intimation: { id: 'pub-sigilo-1' } }
  }, master.headers);
  const planCreated = await planCreateRes.json();
  assert.equal(planCreateRes.status, 200, JSON.stringify(planCreated));
  const planRunRes = await postJson(`${server.baseUrl}/api/legal-intelligence/plans/${encodeURIComponent(planCreated.plan.id)}/run`, {
    context: { intimation: { id: 'pub-sigilo-1' } }
  }, master.headers);
  assert.equal(planRunRes.status, 403, 'POST /api/legal-intelligence/plans/:id/run com contexto sigiloso deve retornar 403');

  // Chat normal -> 200, não vaza processo/intimação sigilosa e envia chave Gemini em header x-goog-api-key
  res = await postJson(`${server.baseUrl}/api/ai/chat`, {
    message: 'Analise os processos 5000100-00.2026.8.21.0001 e 5000900-00.2026.8.21.0001.',
    context: {},
    history: []
  }, master.headers);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  assert.equal(existsSync(capturePath), true);
  const capturedLines = (await readFile(capturePath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const lastCall = capturedLines.at(-1);
  assert.ok(!lastCall.url.includes('?key='), 'Gemini API key não pode ir na query string (?key=)');
  assert.equal(lastCall.headers['x-goog-api-key'], 'AIzaSySyntheticTestKeyR26B000000000', 'Gemini API key deve ir no header x-goog-api-key');
  assert.ok(lastCall.body.includes('Cliente Publico R26'), 'processo público deve constar no prompt');
  assert.ok(!lastCall.body.includes('Cliente Sigiloso R26'), 'processo sigiloso não pode vazar para o Gemini');
  assert.ok(!lastCall.body.includes('TEOR-SIGILOSO-DECISAO-SECRETA-R26'), 'teor sigiloso não pode vazar para o Gemini');

  // R26A-P1-01: POST /api/ai-classifier/correct sobre publicação sigilosa não grava trecho na calibração
  const envCls = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  res = await fetch(`${server.baseUrl}/api/ai-classifier/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...master.headers },
    body: JSON.stringify({ enabled: true, revision: envCls.revision })
  });
  assert.equal(res.status, 200);
  res = await postJson(`${server.baseUrl}/api/ai-classifier/correct`, {
    schemaId: 'publication_triage',
    questionKey: 'area',
    targetId: 'pub-sigilo-1',
    label: 'civil'
  }, master.headers);
  const corrBody = await res.json();
  assert.equal(res.status, 200, JSON.stringify(corrBody));
  assert.equal(corrBody.example, null, 'correção de registro sigiloso não pode gravar trecho na calibração');

  // REV26B-BLK-01 (vetor 4): correção sobre tarefa vinculada a publicação sigilosa não grava trecho na calibração
  res = await postJson(`${server.baseUrl}/api/ai-classifier/correct`, {
    schemaId: 'task_triage',
    questionKey: 'urgency',
    targetId: 'task-pub-sec-1',
    label: 'alta'
  }, master.headers);
  const corrTaskBody = await res.json();
  assert.equal(res.status, 200, JSON.stringify(corrTaskBody));
  assert.equal(corrTaskBody.example, null, 'correção de tarefa ligada a publicação sigilosa não pode gravar trecho na calibração');

  // REV26B-BLK-01 (vetor 4): suggest e suggest-publication-action bloqueiam 403 em publicação sigilosa / CNJ sem máscara
  for (const secretPubId of ['pub-sigilo-1', 'pub-unmasked-linked-1']) {
    res = await postJson(`${server.baseUrl}/api/ai-classifier/suggest`, { intimationId: secretPubId }, master.headers);
    assert.equal(res.status, 403, `suggest deve bloquear publicação sigilosa (${secretPubId}) com 403`);
    res = await postJson(`${server.baseUrl}/api/ai-classifier/suggest-publication-action`, { intimationId: secretPubId }, master.headers);
    assert.equal(res.status, 403, `suggest-publication-action deve bloquear publicação sigilosa (${secretPubId}) com 403`);
  }

  // REV26B-R2-BLK-01: todos os 7 pipelines de triagem em lote/pós-sync ignoram registros sigilosos ou vinculados a sigilo (0 chamadas externas, pending consistente)
  const capturedCountBeforeTriage = existsSync(capturePath)
    ? (await readFile(capturePath, 'utf8')).split('\n').filter(Boolean).length
    : 0;
  for (const triagePath of [
    '/api/ai-classifier/triage-backlog',
    '/api/ai-classifier/triage-processes',
    '/api/ai-classifier/triage-tasks',
    '/api/ai-classifier/triage-task-risks',
    '/api/ai-classifier/duplicate-check',
    '/api/ai-classifier/triage-task-duplicates',
    '/api/ai-classifier/triage-financial'
  ]) {
    res = await postJson(`${server.baseUrl}${triagePath}`, {}, master.headers);
    const body = await res.json();
    assert.equal(res.status, 200, `${triagePath} deve responder 200: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true, `${triagePath} deve retornar ok=true`);
    assert.equal(body.classified, 0, `${triagePath} não deve classificar registros sigilosos`);
    assert.equal(body.failed, 0, `${triagePath} não deve falhar tentando classificar registros sigilosos`);
    assert.equal(body.pending, 0, `${triagePath} deve calcular pending apenas sobre registros não sigilosos`);
    assert.deepEqual(body.results, [], `${triagePath} não deve retornar resultados para registros sigilosos`);
  }
  const capturedCountAfterTriage = existsSync(capturePath)
    ? (await readFile(capturePath, 'utf8')).split('\n').filter(Boolean).length
    : 0;
  assert.equal(capturedCountAfterTriage, capturedCountBeforeTriage, 'nenhum dos 7 pipelines de triagem pode disparar chamada externa ao provedor de IA para registros sigilosos');

  // R26A-P1-02: PUT /api/user/notification-preferences como secretary -> 403
  res = await fetch(`${server.baseUrl}/api/user/notification-preferences`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...secretary.headers },
    body: JSON.stringify({ eventType: 'PUBLICATION_NEW', cadence: 'BULLETINS', enabled: true })
  });
  assert.equal(res.status, 403, 'secretary não pode assinar PUBLICATION_NEW');

  // R26A-P1-03: fail-closed para scope: 'private' sem dono explícito em /api/events, /api/documents e upload
  const rtManager = new SecurityManager({
    dataDirectory: server.dataDirectory,
    encryptionKey: server.encryptionKey,
    sessionSecret: server.sessionSecret
  });
  await writeFile(path.join(server.dataDirectory, 'runtime.json'), JSON.stringify({
    version: 1,
    algorithm: 'aes-256-gcm',
    updatedAt: new Date().toISOString(),
    encrypted: rtManager.encrypt(JSON.stringify({
      events: [],
      tasks: [],
      contacts: [],
      sources: [],
      updatedAt: new Date().toISOString(),
      processes: [{ id: 'rt-orphan-priv', number: '5000700-00.2026.8.21.0001', client: 'Orfao Runtime', scope: 'private' }],
      intimations: [
        { id: 'int-orphan-priv', process: '5000700-00.2026.8.21.0001', text: 'Segredo orfao runtime', scope: 'private' },
        { id: 'int-office-linked-orphan-priv', process: '5000700-00.2026.8.21.0001', text: 'Segredo ligado a orfao', scope: 'office' }
      ]
    }))
  }), { mode: 0o600 });

  const eventsRes = await fetch(`${server.baseUrl}/api/events`, { headers: { Cookie: intern.cookie } });
  const eventsBody = await eventsRes.json();
  assert.equal(eventsRes.status, 200);
  assert.ok(!(eventsBody.processes || []).some(p => p.id === 'rt-orphan-priv'), '/api/events não pode expor processo privado órfão');
  assert.ok(!(eventsBody.intimations || []).some(i => i.id === 'int-orphan-priv'), '/api/events não pode expor intimação privada órfã');
  assert.ok(!(eventsBody.intimations || []).some(i => i.id === 'int-office-linked-orphan-priv'), 'REV26B-BLK-03: /api/events não pode expor intimação office ligada a processo privado órfão');

  // REV26B-BLK-03: documento scope: 'office' vinculado a processo privado órfão retorna 404
  const linkedOrphanDocRes = await fetch(`${server.baseUrl}/api/documents/doc-linked-orphan-priv`, { headers: { Cookie: intern.cookie } });
  assert.equal(linkedOrphanDocRes.status, 404, 'documento office vinculado a processo privado órfão deve retornar 404');
  const linkedOrphanDocMasterRes = await fetch(`${server.baseUrl}/api/documents/doc-linked-orphan-priv`, { headers: { Cookie: master.cookie } });
  assert.equal(linkedOrphanDocMasterRes.status, 404, 'documento office vinculado a processo privado órfão deve falhar fechado (404) mesmo para admin');

  // REV26B-R2-OBS-01: isRecordAllowedForSession falha fechado para publicação scope: 'office' ligada a processo privado órfão em rota de mutação
  const envOrphanWork = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  for (const actor of [associate, master]) {
    const workOrphanRes = await postJson(`${server.baseUrl}/api/publications/pub-office-linked-orphan-priv/work-actions`, {
      revision: envOrphanWork.revision,
      action: { type: 'mark_treated' }
    }, actor.headers);
    assert.equal(workOrphanRes.status, 404, `REV26B-R2-OBS-01: POST /api/publications/:id/work-actions deve falhar fechado (404) para ${actor.username} em publicação office ligada a processo privado órfão`);
  }

  const envUpload = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  const base64Doc = Buffer.from('Conteudo sintetico do documento R26').toString('base64');
  // Upload em processo privado órfão deve ser negado com 403
  res = await postJson(`${server.baseUrl}/api/documents`, {
    ownerType: 'process',
    ownerId: 'proc-orphan-priv',
    originalName: 'orfao.txt',
    contentBase64: base64Doc,
    revision: envUpload.revision
  }, intern.headers);
  assert.equal(res.status, 403, 'upload em processo privado órfão deve retornar 403');

  // Upload legítimo em processo público
  res = await postJson(`${server.baseUrl}/api/documents`, {
    ownerType: 'process',
    ownerId: 'proc-pub-1',
    originalName: 'contrato-r26.txt',
    contentBase64: base64Doc,
    revision: envUpload.revision
  }, master.headers);
  const uploaded = await res.json();
  assert.equal(res.status, 201, JSON.stringify(uploaded));
  const docId = uploaded.document.id;

  // R26A-P1-06 + REV26B-BLK-02: matriz completa de exclusão/restauração/purga de documentos (fail-closed)
  for (const actor of [intern, secretary, finance, associate]) {
    res = await postJson(`${server.baseUrl}/api/documents/${docId}/delete`, { revision: uploaded.revision }, actor.headers);
    assert.equal(res.status, 403, `${actor.username} não pode mover documento do escritório para a lixeira`);
  }

  // Master move para lixeira
  res = await postJson(`${server.baseUrl}/api/documents/${docId}/delete`, { revision: uploaded.revision }, master.headers);
  const trashed = await res.json();
  assert.equal(res.status, 200, JSON.stringify(trashed));

  // Nenhum perfil sem permissão pode restaurar ou executar purga permanente
  for (const actor of [intern, secretary, finance, associate]) {
    res = await postJson(`${server.baseUrl}/api/documents/${docId}/restore`, { revision: trashed.revision }, actor.headers);
    assert.equal(res.status, 403, `${actor.username} não pode restaurar documento do escritório`);
    res = await fetch(`${server.baseUrl}/api/documents/${docId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...actor.headers },
      body: JSON.stringify({ confirm: true, revision: trashed.revision })
    });
    assert.equal(res.status, 403, `${actor.username} não pode excluir documento permanentemente`);
  }

  // Master executa purga permanente
  res = await fetch(`${server.baseUrl}/api/documents/${docId}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', ...master.headers },
    body: JSON.stringify({ confirm: true, revision: trashed.revision })
  });
  assert.equal(res.status, 200);

  // R26A-P1-05: intern e secretary bloqueados com 403 em GET /api/ai/providers e nos 9 GET de /api/ai-classifier/*
  const blockedGetPaths = [
    '/api/ai/providers',
    '/api/ai-classifier/suggestions',
    '/api/ai-classifier/task-suggestions',
    '/api/ai-classifier/duplicate-candidates',
    '/api/ai-classifier/task-duplicate-candidates',
    '/api/ai-classifier/task-risks',
    '/api/ai-classifier/publication-playbook?publicationId=pub-sigilo-1',
    '/api/ai-classifier/task-insights',
    '/api/ai-classifier/process-suggestions',
    '/api/ai-classifier/financial-suggestions'
  ];
  for (const actor of [intern, secretary]) {
    for (const routePath of blockedGetPaths) {
      const r = await fetch(`${server.baseUrl}${routePath}`, { headers: { Cookie: actor.cookie } });
      assert.equal(r.status, 403, `${actor.username} deve receber 403 em GET ${routePath} (recebeu ${r.status})`);
    }
  }

  // R26A-P2-03: 413 em /api/legal-intelligence/citations/review e /reviews para draft > 60k chars
  const hugeDraft = 'A'.repeat(65_000);
  res = await postJson(`${server.baseUrl}/api/legal-intelligence/citations/review`, { draft: hugeDraft }, master.headers);
  assert.equal(res.status, 413, 'citations/review deve retornar 413 para draft > 60k');
  res = await postJson(`${server.baseUrl}/api/legal-intelligence/reviews`, { draft: hugeDraft }, master.headers);
  assert.equal(res.status, 413, 'reviews deve retornar 413 para draft > 60k');

  // R26A-P1-04: isolamento multi-tenant de JEV_API_KEY e aiSecretsIssue
  const masterB = await registerWorkspace(server.baseUrl, { username: 'admin_b_r26', email: 'admin.b.r26@example.test', workspaceName: 'Escritório B R26' });
  const jevA = await (await fetch(`${server.baseUrl}/api/ai/jev`, { headers: { Cookie: master.cookie } })).json();
  const jevB = await (await fetch(`${server.baseUrl}/api/ai/jev`, { headers: { Cookie: masterB.cookie } })).json();
  assert.equal(jevA.configured, true, 'workspace padrão deve herdar JEV_API_KEY do ambiente');
  assert.equal(jevA.source, 'env');
  assert.equal(jevB.configured, false, 'workspace secundário não pode herdar JEV_API_KEY do ambiente');
  assert.equal(jevB.source, 'none');

  // Corromper ai-secrets.json apenas do Workspace A e checar que issue não vaza para Workspace B
  await writeFile(path.join(server.dataDirectory, 'ai-secrets.json'), '{corrupted-json', 'utf8');
  const statusA = await (await fetch(`${server.baseUrl}/api/ai/status`, { headers: { Cookie: master.cookie } })).json();
  const statusB = await (await fetch(`${server.baseUrl}/api/ai/status`, { headers: { Cookie: masterB.cookie } })).json();
  assert.equal(statusA.issue, 'SECRETS_UNREADABLE');
  assert.equal(statusB.issue, undefined, 'issue de ai-secrets.json de A não pode vazar para Workspace B');

  // R26A-P2-04: cota SSE por workspace presente em legal-intelligence-routes.mjs
  const liRoutesSrc = await readFile(path.join(process.cwd(), 'lib/http/legal-intelligence-routes.mjs'), 'utf8');
  assert.match(liRoutesSrc, /const MAX_SSE_PER_WORKSPACE\s*=\s*15;/, 'MAX_SSE_PER_WORKSPACE deve estar definido');
  assert.match(liRoutesSrc, /workspaceCount\s*>=\s*MAX_SSE_PER_WORKSPACE/, 'cota SSE por workspace deve ser aplicada no endpoint /events');

  // R26A-P3-01 + REV26B-OBS-01: inbox revalida acesso atual (secretary não vê tarefa vinculada a publicação nem notificação de publicação cuja tarefa foi excluída)
  const notifDbPath = path.join(server.dataDirectory, 'notifications.sqlite');
  const inboxDb = new NotificationDatabase({ dbPath: notifDbPath });
  try {
    inboxDb.recordEvent({
      workspaceId: master.workspaceId,
      eventType: 'TASK_COMPLETED',
      fingerprint: 'fp-inbox-sec-r26',
      payload: {
        taskId: 'task-pub-sec-1',
        title: 'Tarefa de publicação sigilosa',
        process: '5000100-00.2026.8.21.0001',
        audienceUserIds: [secretary.id],
        audienceUsernames: [secretary.username]
      }
    });
    inboxDb.recordEvent({
      workspaceId: master.workspaceId,
      eventType: 'TASK_COMPLETED',
      fingerprint: 'fp-inbox-sec-deleted-task-pub-r26',
      payload: {
        taskId: 'task-deleted-pub-999',
        publicationId: 'pub-sigilo-1',
        title: 'Tarefa excluída originada de publicação',
        process: '5000100-00.2026.8.21.0001',
        audienceUserIds: [secretary.id],
        audienceUsernames: [secretary.username]
      }
    });
  } finally {
    inboxDb.close();
  }
  const secInboxRes = await fetch(`${server.baseUrl}/api/notifications/inbox`, { headers: { Cookie: secretary.cookie } });
  const secInbox = await secInboxRes.json();
  assert.equal(secInboxRes.status, 200);
  assert.ok(!(secInbox.notifications || []).some(n => n.taskId === 'task-pub-sec-1'), 'inbox deve filtrar tarefa vinculada a publicação para secretary');
  assert.ok(!(secInbox.notifications || []).some(n => n.taskId === 'task-deleted-pub-999'), 'REV26B-OBS-01: inbox deve filtrar notificação de publicação cuja tarefa foi excluída para secretary');
});
