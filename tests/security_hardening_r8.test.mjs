import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTotp } from '../lib/security.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';
import { readLimitedResponseText } from '../lib/security/network-guard.mjs';
import { isForbiddenHost } from '../lib/judicial-intelligence/core/http.mjs';
import { isSafeLegalMcpBaseUrl } from '../lib/legal-intelligence/providers/provider-registry.mjs';
import { createLegalMcpProvider } from '../lib/legal-intelligence/providers/legal-mcp-provider.mjs';
import { buildJevDecideRequest } from '../lib/jev-beta/client.mjs';
import { ResendProvider } from '../lib/notifications/providers/resend-provider.mjs';
import { DocumentIntelligenceService } from '../lib/documents/document-intelligence.mjs';
import { auditLegacyHtmSheet } from '../lib/calc/civel-htm-import.mjs';
import { buildCivelCsv } from '../js/views/ui-v2/calculations-civel-suite.js';
import { buildProductivityCsv } from '../js/core/task-performance.js';
import { saoPauloDateOnly } from '../lib/publications/publication-funnel-weekly.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = 'Senha-Seguranca-R8B-2026!';
// Instante fixo (domingo 20/12/2026 23h30 em São Paulo; segunda 21/12/2026 02h30 UTC).
// Congelado no servidor via preload só para `new Date()` sem argumentos: o dia UTC já é
// segunda (semana seguinte), enquanto o dia civil de São Paulo ainda é domingo (W51).
// `Date.now()` continua real para TOTP/sessão do servidor de teste. Nuance registrada
// na revisão 47B: o preload separa as duas fontes de relógio (`new Date()` congelado ×
// `Date.now()` real); qualquer código futuro que misture ambas para expiração fica
// sensível a essa diferença, por isso TOTP/sessão continuam usando `Date.now()` real.
const FIXED_NOW = '2026-12-21T02:30:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW);
const FIXED_CLOCK_PRELOAD = `--import=data:text/javascript,${encodeURIComponent(
  `const Real=Date;const fixed=${FIXED_NOW_MS};globalThis.Date=class extends Real{constructor(...args){super(...(args.length?args:[fixed]))}static now(){return Real.now()}};`
)}`;

const SPECIAL_PRIVATE_IPV6 = [
  '64:ff9b::7f00:1',
  '2002:7f00:1::',
  '::ffff:0:7f00:1',
  '::7f00:1',
  'ff02::1',
  'fec0::1',
  '100::1',
  '2001:0::1'
];

function cookieHeader(response) {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  return cookies.map(entry => String(entry).split(';')[0]).filter(Boolean).join('; ');
}

async function setupMaster(baseUrl) {
  let response = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'titular.r8',
    displayName: 'Advogada Titular Teste',
    password: PASSWORD
  });
  assert.equal(response.status, 200);
  const setup = await response.json();
  response = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  assert.equal(response.status, 200);
  const verified = await response.json();
  const cookie = cookieHeader(response);
  return {
    id: verified.user.id,
    username: verified.user.username,
    secret: setup.manualSecret,
    cookie,
    csrfToken: verified.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }
  };
}

async function createApprovedMember(baseUrl, master, { username, displayName, officeRoleId, memberKind }) {
  let response = await postJson(`${baseUrl}/api/auth/register`, {
    username,
    displayName,
    email: `${username}@example.test`,
    password: PASSWORD,
    officeRoleId,
    ...(memberKind ? { memberKind } : {})
  }, master.headers);
  assert.equal(response.status, 200, `Falha ao registrar ${username}: ${await response.clone().text()}`);
  const registration = await response.json();

  response = await postJson(`${baseUrl}/api/auth/register/verify`, {
    setupToken: registration.setupToken,
    code: await freshTotp(registration.manualSecret)
  });
  assert.equal(response.status, 200, `Falha ao verificar MFA de ${username}: ${await response.clone().text()}`);

  const usersResponse = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } });
  const memberUser = (await usersResponse.json()).users.find(user => user.username === username);
  assert.ok(memberUser, `Membro ${username} não encontrado para aprovação`);

  response = await postJson(`${baseUrl}/api/auth/users/manage`, {
    userId: memberUser.id,
    status: 'active',
    password: PASSWORD,
    code: await freshTotp(master.secret)
  }, master.headers);
  assert.equal(response.status, 200, `Falha ao ativar ${username}: ${await response.clone().text()}`);

  const loginRes = await postJson(`${baseUrl}/api/auth/login`, {
    username,
    password: PASSWORD,
    code: await freshTotp(registration.manualSecret)
  });
  assert.equal(loginRes.status, 200, `Falha no login de ${username}: ${await loginRes.clone().text()}`);
  const logged = await loginRes.json();
  const cookie = cookieHeader(loginRes);
  return {
    id: logged.user.id,
    username: logged.user.username,
    cookie,
    csrfToken: logged.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': logged.csrfToken }
  };
}

test('P2-1: validadores auxiliares delegam ao network-guard e Legal MCP aplica redirect/limite', async () => {
  for (const addr of SPECIAL_PRIVATE_IPV6) {
    assert.equal(isForbiddenHost(addr), true, `isForbiddenHost deve bloquear ${addr}`);
    assert.equal(isForbiddenHost(`[${addr}]`), true, `isForbiddenHost deve bloquear [${addr}]`);
    assert.equal(isSafeLegalMcpBaseUrl(`https://[${addr}]/api`), false, `isSafeLegalMcpBaseUrl deve bloquear ${addr}`);
    assert.throws(
      () => buildJevDecideRequest({ schemaId: 'publication_triage', redactedText: 'Texto sintético de teste.', apiUrl: `https://[${addr}]/v1/decide` }),
      err => err?.code === 'BLOCKED_HOST',
      `assertJevUrl deve bloquear ${addr}`
    );
  }

  assert.equal(isForbiddenHost('sub.localhost'), true);
  assert.equal(isForbiddenHost('example.com'), false);
  assert.equal(isSafeLegalMcpBaseUrl('https://sub.localhost/api'), false);
  assert.equal(isSafeLegalMcpBaseUrl('https://api.example.test/legal'), true);

  for (const blocked of ['127.0.0.2', '100.64.0.1', '169.254.1.1', '[::ffff:127.0.0.1]', '[fc00::1]', '[fe80::1]', 'sub.localhost']) {
    assert.throws(
      () => buildJevDecideRequest({ schemaId: 'publication_triage', redactedText: 'Texto sintético de teste.', apiUrl: `https://${blocked}/v1/decide` }),
      err => err?.code === 'BLOCKED_HOST',
      `assertJevUrl deve bloquear ${blocked} sem allowLocal`
    );
  }

  const localAllowed = buildJevDecideRequest({
    schemaId: 'publication_triage',
    redactedText: 'Texto sintético de teste.',
    apiUrl: 'http://127.0.0.1:9099/v1/decide',
    allowLocal: true
  });
  assert.equal(localAllowed.url, 'http://127.0.0.1:9099/v1/decide');

  assert.throws(
    () => buildJevDecideRequest({
      schemaId: 'publication_triage',
      redactedText: 'Texto sintético de teste.',
      apiUrl: 'https://[64:ff9b::7f00:1]/v1/decide',
      allowLocal: true
    }),
    err => err?.code === 'BLOCKED_HOST',
    'allowLocal não deve liberar IPv6 NAT64'
  );

  let capturedOptions = null;
  const provider = createLegalMcpProvider({
    baseUrl: 'https://api.example.test/legal',
    enabled: true,
    maxResponseBytes: 64,
    fetchImpl: async (_url, options) => {
      capturedOptions = options;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ result: 'x'.repeat(256) })
      };
    }
  });
  const oversized = await provider.callTool('jurisprudencia_buscar', { termo: 'prescrição' });
  assert.equal(capturedOptions?.redirect, 'error');
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error?.code, 'PROVIDER_RESPONSE_TOO_LARGE');
});

test('P2-2: ResendProvider e callGeminiApi aplicam timeout, redirect error e limite de corpo', async () => {
  let capturedOptions = null;
  const okProvider = new ResendProvider({
    apiKey: 're_synthetic_000000000000',
    fromAddress: 'notificacoes@example.test',
    fetchFn: async (_url, options) => {
      capturedOptions = options;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ id: 'msg-r8-ok' })
      };
    }
  });
  const sent = await okProvider.sendEmail({
    to: 'teste@example.test',
    subject: 'Assunto sintético',
    html: '<p>Teste</p>',
    text: 'Teste'
  });
  assert.equal(sent.ok, true);
  assert.equal(capturedOptions?.redirect, 'error');
  assert.ok(capturedOptions?.signal instanceof AbortSignal, 'ResendProvider deve configurar AbortSignal');

  const bigProvider = new ResendProvider({
    apiKey: 're_synthetic_000000000000',
    fromAddress: 'notificacoes@example.test',
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: { get: name => (String(name).toLowerCase() === 'content-length' ? String(2 * 1024 * 1024) : null) },
      text: async () => '{}'
    })
  });
  await assert.rejects(
    () => bigProvider.sendEmail({
      to: 'teste@example.test',
      subject: 'Assunto sintético',
      html: '<p>Teste</p>',
      text: 'Teste'
    }),
    err => err?.statusCode === 502 && /limite seguro/i.test(err?.message || '')
  );

  const serverSource = await readFile(path.join(ROOT, 'server.mjs'), 'utf8');
  const geminiBlock = serverSource.slice(serverSource.indexOf('async function callGeminiApi'), serverSource.indexOf('async function callGeminiApi') + 1600);
  assert.match(geminiBlock, /redirect:\s*'error'/);
  assert.match(geminiBlock, /AbortSignal\.timeout\(GEMINI_TIMEOUT_MS\)/);
  assert.match(geminiBlock, /readLimitedResponseText\(response,\s*GEMINI_MAX_RESPONSE_BYTES\)/);
});

test('P1-5 e P2-7 (CSV): neutralização de fórmulas preservando números negativos legítimos', () => {
  const civelCsv = buildCivelCsv({
    modalidade: 'civel_judicial',
    itens: [
      { especie: 'debito', descricao: '=1+1', data: '2026-01-10', jurosDe: '2026-01-10', valorOriginal: 100, fatorCorrecao: '1.00', valorCorrigido: -123.45, juros: '-1234.56', jurosCompensatorios: 0, total: 100 },
      { especie: 'debito', descricao: '+2+2', data: '2026-01-10', jurosDe: '2026-01-10', valorOriginal: 100, fatorCorrecao: '1.00', valorCorrigido: 100, juros: 0, jurosCompensatorios: 0, total: 100 },
      { especie: 'debito', descricao: '-3+3', data: '2026-01-10', jurosDe: '2026-01-10', valorOriginal: 100, fatorCorrecao: '1.00', valorCorrigido: 100, juros: 0, jurosCompensatorios: 0, total: 100 },
      { especie: 'debito', descricao: '@SUM(A1)', data: '2026-01-10', jurosDe: '2026-01-10', valorOriginal: 100, fatorCorrecao: '1.00', valorCorrigido: 100, juros: 0, jurosCompensatorios: 0, total: 100 },
      { especie: 'debito', descricao: ' =1+1', data: '2026-01-10', jurosDe: '2026-01-10', valorOriginal: 100, fatorCorrecao: '1.00', valorCorrigido: 100, juros: 0, jurosCompensatorios: 0, total: 100 },
      { especie: 'debito', descricao: '-SUM(A1)', data: '2026-01-10', jurosDe: '2026-01-10', valorOriginal: 100, fatorCorrecao: '1.00', valorCorrigido: 100, juros: 0, jurosCompensatorios: 0, total: 100 }
    ]
  });

  assert.ok(civelCsv.includes(`"debito";"'=1+1";`), 'Deve neutralizar =1+1');
  assert.ok(civelCsv.includes(`"debito";"'+2+2";`), 'Deve neutralizar +2+2');
  assert.ok(civelCsv.includes(`"debito";"'-3+3";`), 'Deve neutralizar -3+3');
  assert.ok(civelCsv.includes(`"debito";"'@SUM(A1)";`), 'Deve neutralizar @SUM(A1)');
  assert.ok(civelCsv.includes(`"debito";"' =1+1";`), 'Deve neutralizar espaço + =1+1');
  assert.ok(civelCsv.includes(`"debito";"'-SUM(A1)";`), 'Deve neutralizar -SUM(A1)');
  assert.ok(civelCsv.includes(';-123,45;-1234,56;'), 'Deve preservar números negativos legítimos');

  const prodCsv = buildProductivityCsv({
    rows: [
      { responsible: ' =1+1', completed: 1, points: 2, goal: 5, reach: 0.4, avgDurationMinutes: 10, avgDelayDays: -2, timeLoggedMinutes: 10, pending: 0, late: 0 },
      { responsible: '-SUM(A1)', completed: 1, points: 2, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 }
    ],
    byType: [],
    completions: []
  });
  assert.ok(prodCsv.includes(`"' =1+1";`), 'buildProductivityCsv deve neutralizar espaço inicial + fórmula');
  assert.ok(prodCsv.includes(`"'-SUM(A1)";`), 'buildProductivityCsv deve neutralizar fórmula com sinal negativo');
  assert.ok(prodCsv.includes(';-2;'), 'buildProductivityCsv deve preservar número negativo puro');

  // P3: controle inicial (\t ou \r) antes de número negativo deve ser neutralizado com apóstrofo
  const civelCtrlCsv = buildCivelCsv({
    modalidade: 'planilha_judicial',
    itens: [
      { data: '10/01/2026', descricao: '\t-50', especie: 'debito', valorOriginal: '50.00', valorCorrigido: '50.00', juros: '0.00', subtotal: '50.00' },
      { data: '11/01/2026', descricao: '\r-50', especie: 'debito', valorOriginal: '50.00', valorCorrigido: '50.00', juros: '0.00', subtotal: '50.00' }
    ],
    resumo: { principalOriginal: '100.00', principalCorrigido: '100.00', juros: '0.00', subtotal: '100.00', multa: '0.00', honorarios: '0.00', totalGeral: '100.00' }
  });
  assert.ok(civelCtrlCsv.includes("'\t-50"), 'buildCivelCsv deve neutralizar tabulação inicial antes de negativo');
  assert.ok(civelCtrlCsv.includes("'\r-50"), 'buildCivelCsv deve neutralizar CR inicial antes de negativo');

  const prodCtrlCsv = buildProductivityCsv({
    rows: [
      { responsible: '\t-50', completed: 1, points: 1, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 },
      { responsible: '\r-50', completed: 1, points: 1, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 }
    ],
    byType: [],
    completions: []
  });
  assert.ok(prodCtrlCsv.includes("'\t-50"), 'buildProductivityCsv deve neutralizar tabulação inicial antes de negativo');
  assert.ok(prodCtrlCsv.includes("'\r-50"), 'buildProductivityCsv deve neutralizar CR inicial antes de negativo');
});

test('REV-P2-1: readLimitedResponseText cancela response.body e fecha conexão quando Content-Length > maxBytes', async t => {
  let closedOnServer = false;
  let resolveClosed;
  const closedPromise = new Promise(resolve => { resolveClosed = resolve; });
  let serverRes = null;

  const srv = http.createServer((_req, res) => {
    serverRes = res;
    res.writeHead(200, {
      'Content-Type': 'text/plain',
      'Content-Length': '10000'
    });
    res.write('A'.repeat(32));
    res.on('close', () => {
      closedOnServer = true;
      resolveClosed();
    });
  });

  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    try { serverRes?.destroy(); } catch {}
    await new Promise(resolve => srv.close(resolve));
  });

  const { port } = srv.address();
  const response = await fetch(`http://127.0.0.1:${port}/stream`);
  await assert.rejects(
    () => readLimitedResponseText(response, 64),
    err => err?.code === 'RESPONSE_TOO_LARGE'
  );

  await Promise.race([
    closedPromise,
    new Promise(resolve => setTimeout(resolve, 1000))
  ]);
  assert.equal(closedOnServer, true, 'Socket HTTP deve ser fechado após cancelamento de response.body');
});

test('P2-6 (document-intelligence) e P2-7 / REV-P2-2 (HTM): rejeição de XML/XHTML ativo e higienização endurecida de repairedHtml', async () => {
  const intel = new DocumentIntelligenceService();
  const xmlSvg = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  await assert.rejects(
    () => intel.createPreview(xmlSvg, { mime: 'text/plain', name: 'disfarcado.txt' }),
    err => err?.statusCode === 415
  );

  const xmlHtml = Buffer.from('<?xml version="1.0"?><html><body><p>Teste</p></body></html>', 'utf8');
  await assert.rejects(
    () => intel.createPreview(xmlHtml, { mime: 'text/plain', name: 'disfarcado-html.txt' }),
    err => err?.statusCode === 415
  );

  const xhtmlNs = Buffer.from('<?xml version="1.0"?><xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:body>Teste</xhtml:body></xhtml:html>', 'utf8');
  await assert.rejects(
    () => intel.createPreview(xhtmlNs, { mime: 'text/plain', name: 'disfarcado-xhtml.txt' }),
    err => err?.statusCode === 415
  );

  const xhtmlDirect = Buffer.from('<xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:body>Teste</xhtml:body></xhtml:html>', 'utf8');
  await assert.rejects(
    () => intel.createPreview(xhtmlDirect, { mime: 'text/plain', name: 'disfarcado-xhtml-direto.txt' }),
    err => err?.statusCode === 415
  );

  const htm = auditLegacyHtmSheet(
    '<html><head><title>Planilha</title>'
    + '<base href="https://externo.test/">'
    + '<meta http-equiv="refresh" content="0;url=https://externo.test/">'
    + '<link rel="stylesheet" href="http://exemplo.test/a.css"></head>'
    + '<body onload="init()"><script>window.__flag = 1;</script>'
    + '<a href="http://exemplo.test/ref">Ref</a>'
    + '<img/onerror=void(0) src="https://exemplo.test/logo.png">'
    + '<a title="x"onclick=void(0)>Texto</a>'
    + '<a href="javascript:void(0)" onclick="run()">Link1</a>'
    + '<a href="&#106;avascript:void(0)">Link2</a>'
    + '<a href="java&#x09;script:void(0)">Link3</a>'
    + '<a href="java\tscript:void(0)">Link4</a>'
    + '<a href="vbscript:void(0)">Link5</a>'
    + '<a href="data:text/html,conteudo">Link6</a>'
    + '<iframe srcdoc="&#x3c;script&#x3e;void(0)&#x3c;/script&#x3e;"></iframe>'
    + '<object data="data:text/html,objeto"></object>'
    + '<svg><a xlink:href="javascript:void(0)">Vetor</a></svg>'
    + '<table><tr><td>10/01/2026</td><td>Parcela Única</td><td>R$ 1.250,00</td></tr></table></body></html>'
  );
  assert.equal(htm.extractedItems.length, 1);
  assert.equal(htm.extractedItems[0].valor, '1250.00');
  assert.ok(htm.repairedHtml.includes('https://exemplo.test/ref'), 'repairedHtml deve promover links âncora http:// seguros para https://');
  assert.ok(!/<link\b/i.test(htm.repairedHtml), 'repairedHtml não pode preservar tags <link> externas');
  assert.ok(!/<(?:script|iframe|object|embed|svg|math|base)\b/i.test(htm.repairedHtml), 'repairedHtml não pode conter tags ativas');
  assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(htm.repairedHtml), 'repairedHtml não pode conter meta refresh');
  assert.ok(!/\bon(?:load|click|error)\s*=/i.test(htm.repairedHtml), 'repairedHtml não pode conter manipuladores inline (mesmo após / ou aspas)');
  assert.ok(!/srcdoc\s*=/i.test(htm.repairedHtml), 'repairedHtml não pode conter srcdoc');
  assert.ok(!/(?:javascript|vbscript|data):/i.test(htm.repairedHtml), 'repairedHtml não pode conter esquemas ativos');
  assert.ok(!/&#106;avascript|java&#x09;script|java\tscript/i.test(htm.repairedHtml), 'repairedHtml não pode preservar esquemas ofuscados por entidades ou tabulação');
});

test('E2E HTTP: P1-1, P1-2, P1-3, P1-4, P2-3, P2-4, P2-5 e P2-6', async t => {
  const server = await startTestServer({
    env: {
      BETA_DISABLE_AUTOMATIONS: 'true',
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      NODE_OPTIONS: [process.env.NODE_OPTIONS, FIXED_CLOCK_PRELOAD].filter(Boolean).join(' ')
    }
  });
  t.after(async () => {
    await server.stop();
  });

  const master = await setupMaster(server.baseUrl);
  const associate = await createApprovedMember(server.baseUrl, master, {
    username: 'associado.r8',
    displayName: 'Advogada Associada Teste',
    officeRoleId: 'associate',
    memberKind: 'lawyer'
  });
  const paralegal = await createApprovedMember(server.baseUrl, master, {
    username: 'paralegal.r8',
    displayName: 'Assistente Paralegal Teste',
    officeRoleId: 'paralegal',
    memberKind: 'staff'
  });
  const intern = await createApprovedMember(server.baseUrl, master, {
    username: 'estagiario.r8',
    displayName: 'Estagiário Teste',
    officeRoleId: 'intern',
    memberKind: 'staff'
  });
  const createSecretaryRoleRes = await postJson(`${server.baseUrl}/api/office/roles`, {
    id: 'secretary',
    name: 'secretary',
    description: 'Apoio administrativo sem acesso a publicações.',
    memberKinds: ['staff'],
    permissions: []
  }, master.headers);
  assert.equal(createSecretaryRoleRes.status, 201, `Falha ao criar papel secretary: ${await createSecretaryRoleRes.clone().text()}`);
  const secretaryRole = (await createSecretaryRoleRes.json()).role;
  const secretary = await createApprovedMember(server.baseUrl, master, {
    username: 'secretaria.r8',
    displayName: 'Secretária Teste',
    officeRoleId: secretaryRole.id,
    memberKind: 'staff'
  });

  // P1-1: POST /api/calendar/configure e POST /api/ai/configure rejeitam IPv6 especiais imediatamente com 400
  for (const addr of SPECIAL_PRIVATE_IPV6) {
    const calRes = await postJson(`${server.baseUrl}/api/calendar/configure`, {
      calendarUrl: `https://[${addr}]/agenda.ics`
    }, master.headers);
    assert.equal(calRes.status, 400, `calendar/configure deve rejeitar ${addr} com 400`);

    const aiRes = await postJson(`${server.baseUrl}/api/ai/configure`, {
      provider: 'openai',
      baseUrl: `https://[${addr}]/v1`,
      apiKey: 'sk-synthetic-000000000000'
    }, master.headers);
    assert.equal(aiRes.status, 400, `ai/configure deve rejeitar ${addr} com 400`);
  }

  const stateAfterCal = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  assert.equal(stateAfterCal.state?.settings?.calendarUrl || '', '', 'calendarUrl não pode ser salvo após rejeição');

  // Seed estado sintético com processos, publicações e regras financeiras
  const nowIso = FIXED_NOW;
  const todaySaoPaulo = saoPauloDateOnly(nowIso);
  assert.equal(todaySaoPaulo, '2026-12-20', 'o instante fixo ainda é domingo 20/12 em São Paulo');
  assert.equal(nowIso.slice(0, 10), '2026-12-21', 'o mesmo instante já é segunda 21/12 em UTC');
  assert.notEqual(todaySaoPaulo, nowIso.slice(0, 10), 'o teste prova a diferença entre dia civil de São Paulo e dia UTC');
  const baseState = structuredClone(stateAfterCal.state || {});
  baseState.processes = [
    {
      id: 'proc-office-titular',
      number: '5000001-11.2026.8.21.0001',
      title: 'Processo Escritório Titular',
      responsibleUserIds: [master.id]
    },
    {
      id: 'proc-shared-assoc',
      number: '5000002-22.2026.8.21.0001',
      title: 'Processo Compartilhado Associado',
      responsibleUserIds: [associate.id]
    },
    {
      id: 'proc-private-titular',
      number: '5000003-33.2026.8.21.0001',
      title: 'Processo Privado Titular',
      scope: 'private',
      privateOwnerUserId: master.id,
      responsibleUserIds: [master.id]
    }
  ];
  baseState.intimations = [
    {
      id: 'pub-office-1',
      externalId: 'djen:pub-office-1',
      processId: 'proc-office-titular',
      processNumber: '5000001-11.2026.8.21.0001',
      title: 'Intimação Escritório 1',
      text: 'Texto sintético 1.',
      date: todaySaoPaulo,
      publishedAt: todaySaoPaulo,
      createdAt: nowIso,
      treatmentStatus: 'untreated',
      unread: true
    },
    {
      id: 'pub-shared-1',
      externalId: 'djen:pub-shared-1',
      processId: 'proc-shared-assoc',
      processNumber: '5000002-22.2026.8.21.0001',
      title: 'Intimação Compartilhada 1',
      text: 'Texto sintético 2.',
      date: todaySaoPaulo,
      publishedAt: todaySaoPaulo,
      createdAt: nowIso,
      treatmentStatus: 'untreated',
      unread: true
    },
    {
      id: 'pub-private-1',
      externalId: 'djen:pub-private-1',
      processId: 'proc-private-titular',
      processNumber: '5000003-33.2026.8.21.0001',
      title: 'Intimação Privada Titular',
      text: 'Texto privado sintético.',
      scope: 'private',
      privateOwnerUserId: master.id,
      date: todaySaoPaulo,
      publishedAt: todaySaoPaulo,
      createdAt: nowIso,
      treatmentStatus: 'untreated',
      unread: true
    }
  ];
  baseState.officeRecurringExpenses = [{
    id: 'rec-oficial-1',
    description: 'Aluguel sintético',
    amount: 1000,
    dayOfMonth: 5,
    startMonth: '2026-01',
    active: true
  }];
  baseState.officeImportRules = [{
    id: 'rule-oficial-1',
    pattern: 'TARIFA',
    direction: 'out',
    linkId: 'office'
  }];

  const seedSave = await postJson(`${server.baseUrl}/api/state`, {
    state: baseState,
    revision: stateAfterCal.revision
  }, master.headers);
  assert.equal(seedSave.status, 200, `seedSave falhou: ${await seedSave.clone().text()}`);
  let revision = (await seedSave.json()).revision;

  // P1-2: em modo shadow, associado sem finance.write não consegue gravar officeRecurringExpenses nem officeImportRules
  const assocStateRes = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: associate.cookie } })).json();
  const tampered = structuredClone(assocStateRes.state);
  tampered.officeRecurringExpenses = [...(tampered.officeRecurringExpenses || []), {
    id: 'rec-plantada',
    description: 'Mutação não autorizada',
    amount: 9999,
    dayOfMonth: 10,
    startMonth: '2026-01',
    active: true
  }];
  tampered.officeImportRules = [...(tampered.officeImportRules || []), {
    id: 'rule-plantada',
    pattern: 'PLANTADA',
    direction: 'out',
    linkId: 'office'
  }];
  const assocSave = await postJson(`${server.baseUrl}/api/state`, {
    state: tampered,
    revision: assocStateRes.revision
  }, associate.headers);
  assert.equal(assocSave.status, 200);
  revision = (await assocSave.json()).revision;

  const verifyFinance = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  assert.equal(verifyFinance.state.officeRecurringExpenses.some(item => item.id === 'rec-plantada'), false, 'officeRecurringExpenses não pode ser alterado sem finance.write');
  assert.equal(verifyFinance.state.officeImportRules.some(item => item.id === 'rule-plantada'), false, 'officeImportRules não pode ser alterado sem finance.write');

  // P1-3: POST /api/integrations/judicial/sync exige admin
  for (const actor of [associate, paralegal, intern]) {
    const syncRes = await postJson(`${server.baseUrl}/api/integrations/judicial/sync`, {}, actor.headers);
    assert.equal(syncRes.status, 403, `${actor.username} deve receber 403 em /api/integrations/judicial/sync`);
  }

  // P1-4 e REV-P1-1: /treatment, /merge, /task, /task/undo e /work-actions exigem publications.treat
  for (const actor of [intern, paralegal]) {
    const treatDenied = await postJson(`${server.baseUrl}/api/publications/pub-shared-1/treatment`, {
      action: 'start_review',
      revision
    }, actor.headers);
    assert.equal(treatDenied.status, 403, `${actor.username} sem publications.treat deve receber 403 em /treatment`);

    const mergeDenied = await postJson(`${server.baseUrl}/api/publications/merge`, {
      publicationId: 'pub-shared-1',
      otherId: 'pub-office-1'
    }, actor.headers);
    assert.equal(mergeDenied.status, 403, `${actor.username} sem publications.treat deve receber 403 em /merge`);

    const taskDenied = await postJson(`${server.baseUrl}/api/publications/pub-shared-1/task`, {
      revision,
      task: { title: 'Tarefa não autorizada' }
    }, actor.headers);
    assert.equal(taskDenied.status, 403, `${actor.username} sem publications.treat deve receber 403 em /task`);

    const undoDenied = await postJson(`${server.baseUrl}/api/publications/pub-shared-1/task/undo`, {
      revision,
      taskId: 'tsk-inexistente'
    }, actor.headers);
    assert.equal(undoDenied.status, 403, `${actor.username} sem publications.treat deve receber 403 em /task/undo`);

    const workActionDenied = await postJson(`${server.baseUrl}/api/publications/pub-shared-1/work-actions`, {
      revision,
      action: { type: 'note', title: 'Nota não autorizada' }
    }, actor.headers);
    assert.equal(workActionDenied.status, 403, `${actor.username} sem publications.treat deve receber 403 em /work-actions`);
  }

  // REV-P1-1: associado cria tarefa vinculada (muda para in_review); intern conclui tarefa via POST /api/state
  // e a tarefa é concluída, mas pub-shared-1.treatmentStatus NÃO deve transicionar para 'treated'
  const assocTaskRes = await postJson(`${server.baseUrl}/api/publications/pub-shared-1/task`, {
    revision,
    task: { title: 'Conferir intimação compartilhada' }
  }, associate.headers);
  assert.equal(assocTaskRes.status, 201, `associate com publications.treat deve conseguir criar tarefa: ${await assocTaskRes.clone().text()}`);
  const assocTaskBody = await assocTaskRes.json();
  revision = assocTaskBody.revision;
  assert.equal(assocTaskBody.publication.treatmentStatus, 'in_review');

  const internStateSnapshot = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: intern.cookie } })).json();
  const internNextState = structuredClone(internStateSnapshot.state);
  const linkedTask = internNextState.tasks.find(item => item.id === assocTaskBody.task.id);
  assert.ok(linkedTask, 'Tarefa vinculada deve estar visível em shadow para intern');
  linkedTask.status = 'concluida';
  const internCompleteRes = await postJson(`${server.baseUrl}/api/state`, {
    state: internNextState,
    revision: internStateSnapshot.revision
  }, intern.headers);
  assert.equal(internCompleteRes.status, 200);
  revision = (await internCompleteRes.json()).revision;

  const afterInternComplete = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
  const completedTask = afterInternComplete.state.tasks.find(item => item.id === assocTaskBody.task.id);
  const sharedPubAfter = afterInternComplete.state.intimations.find(item => item.id === 'pub-shared-1');
  assert.equal(completedTask?.status, 'concluida', 'Conclusão da tarefa pelo intern deve ser salva');
  assert.equal(sharedPubAfter?.treatmentStatus, 'in_review', 'Intern sem publications.treat não pode transicionar publicação para treated ao concluir tarefa');

  const assocTreat = await postJson(`${server.baseUrl}/api/publications/pub-shared-1/treatment`, {
    action: 'mark_treated',
    revision
  }, associate.headers);
  assert.equal(assocTreat.status, 200, 'associate com publications.treat deve conseguir tratar publicação');
  revision = (await assocTreat.json()).revision;

  // P2-3 e REV-P2-3: rotas de IA e POSTs do ai-classifier exigem ai.use (GET /status permanece aberto)
  const enableAiClassifier = await fetch(`${server.baseUrl}/api/ai-classifier/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...master.headers },
    body: JSON.stringify({ enabled: true, revision })
  });
  assert.equal(enableAiClassifier.status, 200, `Falha ao ativar ai-classifier: ${await enableAiClassifier.clone().text()}`);
  revision = (await enableAiClassifier.json()).revision;

  const internClassifierStatus = await fetch(`${server.baseUrl}/api/ai-classifier/status`, {
    headers: { Cookie: intern.cookie }
  });
  assert.equal(internClassifierStatus.status, 200, 'GET /api/ai-classifier/status deve continuar acessível');

  for (const [endpoint, payload] of [
    ['/api/ai-classifier/suggest', { intimationId: 'pub-shared-1' }],
    ['/api/ai-classifier/triage-backlog', { limit: 1 }],
    ['/api/ai-classifier/triage-tasks', { limit: 1 }],
    ['/api/ai-classifier/triage-processes', { limit: 1 }],
    ['/api/ai-classifier/triage-financial', { limit: 1 }],
    ['/api/ai-classifier/duplicate-check', { limit: 1 }],
    ['/api/ai-classifier/triage-task-duplicates', { limit: 1 }],
    ['/api/ai-classifier/triage-task-risks', { limit: 1 }],
    ['/api/ai-classifier/suggest-publication-action', { intimationId: 'pub-shared-1' }],
    ['/api/ai-classifier/correct', { questionKey: 'area', label: 'civel', intimationId: 'pub-shared-1' }],
    ['/api/ai-classifier/duplicate-dismiss', { aId: 'pub-shared-1', bId: 'pub-office-1' }],
    ['/api/ai-classifier/task-duplicate-dismiss', { aId: 't1', bId: 't2' }]
  ]) {
    const denied = await postJson(`${server.baseUrl}${endpoint}`, payload, intern.headers);
    assert.equal(denied.status, 403, `intern sem ai.use deve receber 403 em POST ${endpoint}`);
  }
  const sampleAttachment = { name: 'nota.txt', contentBase64: Buffer.from('Conteúdo sintético de teste.', 'utf8').toString('base64') };
  const internAttach = await postJson(`${server.baseUrl}/api/ai/attachments`, sampleAttachment, intern.headers);
  assert.equal(internAttach.status, 403, 'intern sem ai.use deve receber 403 em /api/ai/attachments');

  const internChat = await postJson(`${server.baseUrl}/api/ai/chat`, { message: 'Resumo sintético' }, intern.headers);
  assert.equal(internChat.status, 403, 'intern sem ai.use deve receber 403 em /api/ai/chat');

  const internResearch = await postJson(`${server.baseUrl}/api/legal-intelligence/research`, { claim: 'prescrição' }, intern.headers);
  assert.equal(internResearch.status, 403, 'intern sem ai.use deve receber 403 em /api/legal-intelligence/research');

  const assocAttach = await postJson(`${server.baseUrl}/api/ai/attachments`, sampleAttachment, associate.headers);
  assert.equal(assocAttach.status, 200, 'associate com ai.use deve poder enviar anexo');

  const paralegalAttach = await postJson(`${server.baseUrl}/api/ai/attachments`, sampleAttachment, paralegal.headers);
  assert.equal(paralegalAttach.status, 200, 'paralegal com ai.use deve poder enviar anexo');

  // P2-4 parte 1: GET /api/system/state-diagnostics exige permissão administrativa
  for (const actor of [associate, paralegal, intern]) {
    const diagDenied = await fetch(`${server.baseUrl}/api/system/state-diagnostics`, { headers: { Cookie: actor.cookie } });
    assert.equal(diagDenied.status, 403, `${actor.username} deve receber 403 em /api/system/state-diagnostics`);
  }
  const diagMaster = await fetch(`${server.baseUrl}/api/system/state-diagnostics`, { headers: { Cookie: master.cookie } });
  assert.equal(diagMaster.status, 200, 'titular deve receber 200 em /api/system/state-diagnostics');

  // P2-5 e P2-6: upload privado, derivação PDF preserva escopo privado, /content traz CSP sandbox e /preview rejeita XML+SVG
  const uploadPrivate = await postJson(`${server.baseUrl}/api/documents`, {
    ownerType: 'process',
    ownerId: 'proc-private-titular',
    name: 'memorial-privado.txt',
    mime: 'text/plain',
    contentBase64: Buffer.from('Conteúdo privado sintético para derivação PDF.', 'utf8').toString('base64'),
    revision
  }, master.headers);
  assert.equal(uploadPrivate.status, 201);
  const uploadedPrivBody = await uploadPrivate.json();
  const privateDocId = uploadedPrivBody.document.id;
  revision = uploadedPrivBody.revision;

  const contentRes = await fetch(`${server.baseUrl}/api/documents/${encodeURIComponent(privateDocId)}/content`, {
    headers: { Cookie: master.cookie }
  });
  assert.equal(contentRes.status, 200);
  assert.equal(contentRes.headers.get('content-type'), 'application/octet-stream');
  assert.match(contentRes.headers.get('content-disposition') || '', /^attachment;/i);
  assert.equal(contentRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    contentRes.headers.get('content-security-policy'),
    "sandbox; default-src 'none'; script-src 'none'; object-src 'none'"
  );

  const derivePdf = await postJson(`${server.baseUrl}/api/documents/${encodeURIComponent(privateDocId)}/pdf`, {
    revision
  }, master.headers);
  assert.equal(derivePdf.status, 201, `Derivação de PDF falhou: ${await derivePdf.clone().text()}`);
  const derivedBody = await derivePdf.json();
  const derivedDocId = derivedBody.document.id;
  revision = derivedBody.revision;
  assert.equal(derivedBody.document.scope, 'private', 'PDF derivado de documento privado deve herdar scope private');
  assert.equal(derivedBody.document.privateOwnerUserId, master.id, 'PDF derivado deve herdar privateOwnerUserId do titular');

  for (const actor of [associate, intern]) {
    const derivedHidden = await fetch(`${server.baseUrl}/api/documents/${encodeURIComponent(derivedDocId)}/content`, {
      headers: { Cookie: actor.cookie }
    });
    assert.equal(derivedHidden.status, 404, `PDF derivado privado deve permanecer oculto para ${actor.username}`);
  }

  const uploadXmlSvg = await postJson(`${server.baseUrl}/api/documents`, {
    ownerType: 'process',
    ownerId: 'proc-office-titular',
    name: 'vetor-xml.txt',
    mime: 'text/plain',
    contentBase64: Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8').toString('base64'),
    revision
  }, master.headers);
  // R32A-P2-02 / REV32B-BLK-01: XML+SVG disfarçado de texto agora é bloqueado
  // já na entrada de POST /api/documents com HTTP 415 (além do bloqueio no preview).
  assert.equal(uploadXmlSvg.status, 415, 'Upload de XML+SVG disfarçado de texto deve retornar 415 na entrada');

  // P2-4 parte 2 e REV-P2-4: ativar modo enforced e validar projeção de escopo e histórico weeks em GET /api/publications/funnel-weekly
  await writeFile(
    path.join(server.dataDirectory, 'publication-funnel-weekly.json'),
    JSON.stringify({
      version: 1,
      weeks: [
        { week: '2026-W37', weekStart: '2026-09-07', weekEnd: '2026-09-13', received: 42, treated: 30, discarded: 2, pending: 10, at: '2026-09-13T12:00:00.000Z' }
      ]
    }, null, 2),
    'utf8'
  );

  const enforceRes = await fetch(`${server.baseUrl}/api/office`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...master.headers
    },
    body: JSON.stringify({
      accessMode: 'enforced',
      password: PASSWORD,
      code: await freshTotp(master.secret)
    })
  });
  assert.equal(enforceRes.status, 200, `Falha ao ativar modo enforced: ${await enforceRes.clone().text()}`);

  const funnelMaster = await (await fetch(`${server.baseUrl}/api/publications/funnel-weekly`, {
    headers: { Cookie: master.cookie }
  })).json();
  const funnelAssoc = await (await fetch(`${server.baseUrl}/api/publications/funnel-weekly`, {
    headers: { Cookie: associate.cookie }
  })).json();
  const funnelSecretary = await (await fetch(`${server.baseUrl}/api/publications/funnel-weekly`, {
    headers: { Cookie: secretary.cookie }
  })).json();

  assert.equal(funnelMaster.current.week, '2026-W51', 'a semana corrente é a de domingo 20/12 em São Paulo');
  assert.equal(funnelMaster.current.received, 2, 'Titular vê as 2 publicações de escritório (privada fora do funil)');
  assert.equal(funnelMaster.weeks.some(w => w.week === '2026-W37' && w.received === 42), true, 'Titular preserva histórico global de semanas');
  assert.equal(funnelAssoc.current.received, 1, 'Em enforced, associado vê apenas a publicação do processo ao qual tem acesso');
  assert.equal(funnelAssoc.weeks.length, 1, 'Em enforced, associado restrito não deve receber semanas globais anteriores');
  assert.equal(funnelAssoc.weeks.some(w => w.week === '2026-W37'), false, 'Associado restrito não pode ver totais globais de 2026-W37');
  assert.equal(funnelSecretary.current.received, 0, 'Papel administrativo restrito não vê publicações no funil');
  assert.equal(funnelSecretary.weeks.some(w => w.week === '2026-W37'), false, 'Papel administrativo restrito não pode receber histórico global');
  assert.ok(funnelSecretary.weeks.length <= 1, 'Papel administrativo restrito não recebe semanas anteriores globais');
});
