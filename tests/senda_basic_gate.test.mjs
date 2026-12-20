import assert from 'node:assert/strict';
import http from 'node:http';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// Cobertura dedicada do gate HTTP 402 do ATRIUM Senda Basic (assertSendaBasicAllows).
// Garante que mutações em recursos fora do escopo Basic (/api/documents, /api/ai,
// /api/ai-classifier, /api/legal-intelligence) retornem HTTP 402 sem desbloqueio
// de teste/dev, que travessias de caminho (/api/calc/../documents) não escapem
// da proteção e que /api/calc/* permaneça isento (HTTP 200).
// Fixtures estritamente sintéticas.

const server = await startTestServer({
  env: {
    NODE_ENV: '',
    ATRIUM_TEST_MODE: '',
    ATRIUM_SENDA_UNLOCK_PRO_DEV: ''
  }
});

function rawRequest(baseUrl, { method, path: reqPath, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: reqPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...headers
        }
      },
      res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: raw }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

try {
  const password = 'Senha-Senda-Gate-2026!';
  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'titular.senda.gate',
    displayName: 'Advogada Teste Gate',
    email: 'gate.senda@example.test',
    oab: '000000',
    oabUf: 'RS',
    password,
    workspaceName: 'Escritório Teste Gate Senda'
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();

  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken };

  // 1. Rotas fora do escopo Basic devem responder HTTP 402.
  const blockedRoutes = [
    { path: '/api/documents', body: { name: 'teste.pdf', mime: 'application/pdf', base64: 'JVBERi0xLjQ=' } },
    { path: '/api/ai/chat', body: { prompt: 'Resumo sintético' } },
    { path: '/api/ai-classifier/suggest-publication-action', body: { publicationId: 'pub-sintetica-1' } },
    { path: '/api/legal-intelligence/research', body: { query: 'prescrição intercorrente' } }
  ];

  for (const route of blockedRoutes) {
    const res = await postJson(`${server.baseUrl}${route.path}`, route.body, headers);
    const payload = await res.json().catch(() => ({}));
    assert.equal(res.status, 402, `POST ${route.path} deve retornar HTTP 402 no Senda Basic (recebido ${res.status}: ${JSON.stringify(payload)}).`);
    assert.match(String(payload.message || ''), /ATRIUM Senda|ATRIUM Pro/i);
  }

  // 2. Tentativa de path traversal via /api/calc/../documents não pode escapar do gate.
  const normalizedTraversalRes = await postJson(`${server.baseUrl}/api/calc/../documents`, { name: 'escape.pdf' }, headers);
  assert.equal(normalizedTraversalRes.status, 402, 'POST /api/calc/../documents normalizado deve retornar HTTP 402.');

  const rawTraversalRes = await rawRequest(server.baseUrl, {
    method: 'POST',
    path: '/api/calc/../documents',
    headers,
    body: JSON.stringify({ name: 'escape-raw.pdf' })
  });
  assert.ok(
    rawTraversalRes.status === 400 || rawTraversalRes.status === 402,
    `POST cru /api/calc/../documents deve ser bloqueado com 400 ou 402 (recebido ${rawTraversalRes.status}).`
  );

  // 3. /api/calc/* permanece isento do bloqueio Senda Basic e responde HTTP 200.
  const calcRes = await postJson(`${server.baseUrl}/api/calc/trabalhista/preview`, {
    salario: '3000.00',
    admissao: '2024-03-10',
    desligamento: '2026-04-15',
    tipoDesligamento: 'sem_justa_causa',
    diasTrabalhados: 15,
    aviso: 'indenizado',
    feriasVencidas: 1,
    saldoFgts: '10000.00'
  }, headers);
  const calcBody = await calcRes.json();
  assert.equal(calcRes.status, 200, `POST /api/calc/trabalhista/preview deve permanecer liberado no Senda Basic (recebido ${calcRes.status}: ${JSON.stringify(calcBody)}).`);
  assert.equal(calcBody.calculo?.resumo?.liquido, '15016.67');

  // 4. Novo escritório criado via /api/auth/workspaces/register em modo Senda Basic
  // deve nascer com plan === 'basic', mesmo que o payload tente autodeclarar 'pro'.
  const registerRes = await postJson(`${server.baseUrl}/api/auth/workspaces/register`, {
    username: 'titular.senda.basic.reg',
    displayName: 'Advogada Teste Registro Basic',
    email: 'registro.basic@example.test',
    workspaceName: 'Escritório Teste Registro Basic',
    password,
    plan: 'pro'
  });
  assert.equal(registerRes.status, 200, 'POST /api/auth/workspaces/register deve aceitar cadastro sintético.');
  const registerPayload = await registerRes.json();
  const registerVerifyRes = await postJson(`${server.baseUrl}/api/auth/workspaces/register/verify`, {
    setupToken: registerPayload.setupToken,
    code: await freshTotp(registerPayload.manualSecret)
  });
  assert.equal(registerVerifyRes.status, 200, 'POST /api/auth/workspaces/register/verify deve concluir cadastro sintético.');
  const registeredWorkspace = await registerVerifyRes.json();
  assert.equal(
    registeredWorkspace.workspace?.plan,
    'basic',
    `Workspace criado via /api/auth/workspaces/register em modo Senda Basic deve nascer com plan === 'basic' (recebido ${registeredWorkspace.workspace?.plan}).`
  );

  console.log('✓ Gate Senda Basic HTTP 402 e plano Basic no registro validados (documents, ai, ai-classifier, legal-intelligence, traversal, isenção /api/calc/* e workspaces/register).');
} finally {
  await server.stop();
}
