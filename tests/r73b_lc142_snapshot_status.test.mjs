/**
 * Rodada 73B — contrato de falha fechada do snapshot LC 142.
 *
 * Sem FC_API_KEY o handler deve declarar FABRICA_NOT_CONFIGURED com HTTP 409,
 * igual às rotas da Fábrica em calc-routes. Falha real da fonte continua 502
 * FABRICA_UNAVAILABLE. Dados e credenciais sintéticos.
 */
import assert from 'node:assert/strict';
import { createLc142HttpHandler } from '../lib/http/calc-lc142-routes.mjs';
import { createFabricaClient, FabricaError } from '../lib/calc/fabrica.mjs';
import { generateTotp } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';

function montarHandler(fabricaClient) {
  return createLc142HttpHandler({
    assertAuthenticated: () => ({ workspaceId: 'ws-r73b', role: 'master_admin' }),
    readJson: async () => ({ through: '2020-03', limites: [] }),
    json: (res, status, payload) => { res.statusCode = status; res.payload = payload; },
    fabricaClient
  });
}

async function executarSnapshot(handler) {
  const req = { method: 'POST', headers: {}, socket: { remoteAddress: '203.0.113.10' } };
  const res = { setHeader() {}, statusCode: 0, payload: null };
  let erro = null;
  try {
    await handler(req, res, new URL('http://local/api/calc/previdenciario/lc142/snapshot'));
  } catch (error) {
    erro = error;
  }
  return { res, erro };
}

// 1. Cliente real sem chave: falha fechada com 409/FABRICA_NOT_CONFIGURED.
{
  const { erro, res } = await executarSnapshot(montarHandler(createFabricaClient({ apiKey: '' })));
  assert.ok(erro, 'Sem FC_API_KEY o snapshot deve falhar, nunca gerar snapshot sintético.');
  assert.equal(erro.statusCode, 409, `Sem chave o status deve ser 409 (recebido ${erro.statusCode}).`);
  assert.equal(erro.code, 'FABRICA_NOT_CONFIGURED', `Sem chave o código deve ser FABRICA_NOT_CONFIGURED (recebido ${erro.code}).`);
  assert.match(erro.message, /FC_API_KEY/);
  assert.equal(res.statusCode, 0, 'Falha fechada não pode responder sucesso HTTP.');
}

// 2. Falha real da fonte continua 502/FABRICA_UNAVAILABLE.
{
  const fabrica = {
    configured: true,
    indices: async () => { throw new FabricaError('Falha sintética da fonte oficial.', { statusCode: 502, code: 'FABRICA_UPSTREAM' }); }
  };
  const { erro } = await executarSnapshot(montarHandler(fabrica));
  assert.ok(erro);
  assert.equal(erro.statusCode, 502, `Falha da fonte deve permanecer 502 (recebido ${erro.statusCode}).`);
  assert.equal(erro.code, 'FABRICA_UNAVAILABLE', `Falha da fonte deve manter FABRICA_UNAVAILABLE (recebido ${erro.code}).`);
  assert.match(erro.message, /Falha sintética da fonte oficial/);
}

// 3. Rota real do servidor sem FC_API_KEY: 409 e mensagem declarando a chave ausente.
{
  const server = await startTestServer({ env: { FC_API_KEY: '' } });
  try {
    const password = 'Senha-LC142-R73B!2026';
    let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
      username: 'admin_lc142_r73b',
      displayName: 'Advogada Teste LC 142 R73B',
      password
    });
    assert.equal(response.status, 200, await response.clone().text());
    const setup = await response.json();
    response = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
      setupToken: setup.setupToken,
      code: generateTotp(setup.manualSecret)
    });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const csrf = (await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { cookie } })).json()).csrfToken;
    assert.ok(csrf, 'Sessão sintética precisa de token CSRF.');

    response = await postJson(`${server.baseUrl}/api/calc/previdenciario/lc142/snapshot`, {
      through: '2020-03',
      limites: []
    }, { cookie, 'x-csrf-token': csrf });
    const body = await response.json();
    assert.equal(response.status, 409, `HTTP sem FC_API_KEY deve ser 409 (recebido ${response.status}: ${JSON.stringify(body)}).`);
    assert.match(body.message, /FC_API_KEY/);
    assert.equal(JSON.stringify(body).includes('FABRICA_UNAVAILABLE'), false, 'Chave ausente não pode ser reportada como indisponibilidade da fonte.');
  } finally {
    await server.stop();
  }
}

console.log('OK  R73A-P4-04: snapshot LC 142 sem FC_API_KEY responde 409/FABRICA_NOT_CONFIGURED; falha real da fonte segue 502/FABRICA_UNAVAILABLE.');
