import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTotp } from '../lib/security.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';
import { isForbiddenHost } from '../lib/judicial-intelligence/core/http.mjs';
import { isSafeLegalMcpBaseUrl } from '../lib/legal-intelligence/providers/provider-registry.mjs';
import { createLegalMcpProvider } from '../lib/legal-intelligence/providers/legal-mcp-provider.mjs';
import { buildJevDecideRequest } from '../lib/jev-beta/client.mjs';
import { ResendProvider } from '../lib/notifications/providers/resend-provider.mjs';
import { DocumentIntelligenceService } from '../lib/documents/document-intelligence.mjs';
import { auditLegacyHtmSheet } from '../lib/calc/civel-htm-import.mjs';
import { buildCivelCsv } from '../js/views/ui-v2/calculations-civel-suite.js';
import { buildProductivityCsv } from '../js/core/task-performance.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = 'Senha-Seguranca-R8B-2026!';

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
    code: generateTotp(setup.manualSecret)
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

async function createApprovedMember(baseUrl, master, { username, displayName, officeRoleId }) {
  let response = await postJson(`${baseUrl}/api/auth/register`, {
    username,
    displayName,
    email: `${username}@example.test`,
    password: PASSWORD,
    officeRoleId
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
    code: generateTotp(master.secret)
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

  assert.ok(civelCsv.includes("debito;'=1+1;"), 'Deve neutralizar =1+1');
  assert.ok(civelCsv.includes("debito;'+2+2;"), 'Deve neutralizar +2+2');
  assert.ok(civelCsv.includes("debito;'-3+3;"), 'Deve neutralizar -3+3');
  assert.ok(civelCsv.includes("debito;'@SUM(A1);"), 'Deve neutralizar @SUM(A1)');
  assert.ok(civelCsv.includes("debito;' =1+1;"), 'Deve neutralizar espaço + =1+1');
  assert.ok(civelCsv.includes("debito;'-SUM(A1);"), 'Deve neutralizar -SUM(A1)');
  assert.ok(civelCsv.includes(';-123,45;-1234,56;'), 'Deve preservar números negativos legítimos');

  const prodCsv = buildProductivityCsv({
    rows: [
      { responsible: ' =1+1', completed: 1, points: 2, goal: 5, reach: 0.4, avgDurationMinutes: 10, avgDelayDays: -2, timeLoggedMinutes: 10, pending: 0, late: 0 },
      { responsible: '-SUM(A1)', completed: 1, points: 2, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 }
    ],
    byType: [],
    completions: []
  });
  assert.ok(prodCsv.includes("' =1+1,"), 'buildProductivityCsv deve neutralizar espaço inicial + fórmula');
  assert.ok(prodCsv.includes("'-SUM(A1),"), 'buildProductivityCsv deve neutralizar fórmula com sinal negativo');
  assert.ok(prodCsv.includes(',-2,'), 'buildProductivityCsv deve preservar número negativo puro');
});

test('P2-6 (document-intelligence) e P2-7 (HTM): rejeição de XML+SVG ativo e higienização de repairedHtml', async () => {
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

  const htm = auditLegacyHtmSheet(
    '<html><head><title>Planilha</title><link rel="stylesheet" href="http://exemplo.test/a.css"></head>'
    + '<body onload="init()"><script>window.__flag = 1;</script>'
    + '<a href="javascript:void(0)" onclick="run()">Link</a>'
    + '<table><tr><td>10/01/2026</td><td>Parcela Única</td><td>R$ 1.250,00</td></tr></table></body></html>'
  );
  assert.equal(htm.extractedItems.length, 1);
  assert.equal(htm.extractedItems[0].valor, '1250.00');
  assert.ok(htm.repairedHtml.includes('https://exemplo.test/a.css'));
  assert.ok(!/<script\b/i.test(htm.repairedHtml), 'repairedHtml não pode conter <script>');
  assert.ok(!/\son(?:load|click)\s*=/i.test(htm.repairedHtml), 'repairedHtml não pode conter manipuladores inline');
  assert.ok(!/javascript:/i.test(htm.repairedHtml), 'repairedHtml não pode conter URL javascript:');
});

test('E2E HTTP: P1-1, P1-2, P1-3, P1-4, P2-3, P2-4, P2-5 e P2-6', async t => {
  const server = await startTestServer({
    env: {
      BETA_DISABLE_AUTOMATIONS: 'true',
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1'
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
  const nowIso = new Date().toISOString();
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
      date: nowIso.slice(0, 10),
      publishedAt: nowIso.slice(0, 10),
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
      date: nowIso.slice(0, 10),
      publishedAt: nowIso.slice(0, 10),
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
      date: nowIso.slice(0, 10),
      publishedAt: nowIso.slice(0, 10),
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

  // P1-4: /treatment e /merge exigem publications.treat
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
  }

  const assocTreat = await postJson(`${server.baseUrl}/api/publications/pub-shared-1/treatment`, {
    action: 'start_review',
    revision
  }, associate.headers);
  assert.equal(assocTreat.status, 200, 'associate com publications.treat deve conseguir tratar publicação');
  revision = (await assocTreat.json()).revision;

  // P2-3: rotas de IA exigem ai.use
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
  assert.equal(uploadXmlSvg.status, 201);
  const xmlSvgDoc = await uploadXmlSvg.json();
  revision = xmlSvgDoc.revision;

  const previewXmlSvg = await fetch(`${server.baseUrl}/api/documents/${encodeURIComponent(xmlSvgDoc.document.id)}/preview`, {
    headers: { Cookie: master.cookie }
  });
  assert.equal(previewXmlSvg.status, 415, 'Preview de XML+SVG disfarçado de texto deve retornar 415');

  // P2-4 parte 2: ativar modo enforced e validar projeção de escopo em GET /api/publications/funnel-weekly
  const enforceRes = await fetch(`${server.baseUrl}/api/office`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...master.headers
    },
    body: JSON.stringify({
      accessMode: 'enforced',
      password: PASSWORD,
      code: generateTotp(master.secret)
    })
  });
  assert.equal(enforceRes.status, 200, `Falha ao ativar modo enforced: ${await enforceRes.clone().text()}`);

  const funnelMaster = await (await fetch(`${server.baseUrl}/api/publications/funnel-weekly`, {
    headers: { Cookie: master.cookie }
  })).json();
  const funnelAssoc = await (await fetch(`${server.baseUrl}/api/publications/funnel-weekly`, {
    headers: { Cookie: associate.cookie }
  })).json();
  assert.equal(funnelMaster.current.received, 2, 'Titular vê as 2 publicações de escritório (privada fora do funil)');
  assert.equal(funnelAssoc.current.received, 1, 'Em enforced, associado vê apenas a publicação do processo ao qual tem acesso');
});
