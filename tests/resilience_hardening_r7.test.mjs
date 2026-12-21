import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createLegalIntelligenceHttpHandler } from '../lib/http/legal-intelligence-routes.mjs';
import { generateTotp } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const MASTER_PASSWORD = 'Senha-Master-R7B-2026!';
const MEMBER_PASSWORD = 'Senha-Membro-R7B-2026!';
const totpStep = () => Math.floor(Date.now() / 30_000);

function extractSessionCookie(response) {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') || ''];
  const found = cookies.find(cookie => cookie.startsWith('keller_session='));
  return found ? found.split(';')[0] : '';
}

function authHeaders(cookie, csrfToken) {
  return {
    Cookie: cookie,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-CSRF-Token': csrfToken
  };
}

function assertSecurityHeaders(response, label) {
  assert.ok(response.headers.get('content-security-policy'), `${label}: CSP ausente`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff', `${label}: X-Content-Type-Options ausente`);
  assert.equal(response.headers.get('x-frame-options'), 'DENY', `${label}: X-Frame-Options ausente`);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer', `${label}: Referrer-Policy ausente`);
  const cacheControl = String(response.headers.get('cache-control') || '').toLowerCase();
  assert.ok(cacheControl.includes('no-store'), `${label}: Cache-Control sem no-store (${cacheControl})`);
  assert.ok(cacheControl.includes('private'), `${label}: Cache-Control sem private (${cacheControl})`);
}

async function setupMaster(server, username) {
  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Advogada Teste R7B',
    email: `${username}@example.test`,
    password: MASTER_PASSWORD
  });
  const setup = await response.json();
  assert.equal(response.status, 200, JSON.stringify(setup));
  response = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret)
  });
  const verified = await response.json();
  assert.equal(response.status, 200, JSON.stringify(verified));
  return {
    username,
    password: MASTER_PASSWORD,
    manualSecret: setup.manualSecret,
    cookie: extractSessionCookie(response),
    csrf: verified.csrfToken,
    headers: authHeaders(extractSessionCookie(response), verified.csrfToken)
  };
}

async function registerPendingMember(server, master, { username, email, officeRoleId = 'associate' }) {
  let response = await postJson(`${server.baseUrl}/api/auth/register`, {
    username,
    displayName: 'Colaboradora Teste R7B',
    email,
    password: MEMBER_PASSWORD,
    officeRoleId
  }, master.headers);
  const registered = await response.json();
  assert.equal(response.status, 200, JSON.stringify(registered));

  response = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
    setupToken: registered.setupToken,
    code: generateTotp(registered.manualSecret)
  });
  const verified = await response.json();
  assert.equal(response.status, 200, JSON.stringify(verified));
  assert.equal(verified.status, 'pending_approval');

  const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } });
  const usersBody = await usersRes.json();
  const user = (usersBody.users || []).find(item => item.username === username);
  assert.ok(user?.id, `usuário ${username} não localizado após registro`);
  return { id: user.id, username, password: MEMBER_PASSWORD, manualSecret: registered.manualSecret };
}

test('Rodada 7B — regressão integral dos 7 achados de resiliência e segurança (R7B-01 a R7B-07)', async t => {
  const server = await startTestServer({
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      ATRIUM_MOCK_SMTP: 'true'
    }
  });
  t.after(async () => {
    await server.stop();
  });

  const master = await setupMaster(server, `master_r7b_${randomBytes(3).toString('hex')}`);

  await t.test('R7B-01: ZIP truncado de 10 bytes no CNIS retorna 400 em < 500ms sem travar o event loop', async () => {
    const truncatedZipBase64 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]).toString('base64');
    for (const route of ['/api/calc/cnis/parse', '/api/calc/cnis/importar']) {
      const startedAt = Date.now();
      const response = await fetch(`${server.baseUrl}${route}`, {
        method: 'POST',
        headers: master.headers,
        body: JSON.stringify({ filename: 'cnis-truncado.xlsx', base64: truncatedZipBase64 }),
        signal: AbortSignal.timeout(2_000)
      });
      const elapsedMs = Date.now() - startedAt;
      const body = await response.json().catch(() => ({}));
      assert.equal(response.status, 400, `${route} deve responder 400: ${JSON.stringify(body)}`);
      assert.ok(elapsedMs < 500, `${route} demorou ${elapsedMs}ms (esperado < 500ms)`);
    }
    const health = await fetch(`${server.baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) });
    assert.equal(health.status, 200, '/api/health deve continuar responsivo após ZIP truncado');
  });

  await t.test('R7B-02: XLSX/ZIP corrompido no CNIS retorna 400 (zero HTTP 500)', async () => {
    const corruptedZipBase64 = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      randomBytes(128)
    ]).toString('base64');

    for (const route of ['/api/calc/cnis/parse', '/api/calc/cnis/importar']) {
      const response = await postJson(`${server.baseUrl}${route}`, {
        filename: 'cnis-corrompido.xlsx',
        base64: corruptedZipBase64
      }, master.headers);
      const body = await response.json().catch(() => ({}));
      assert.equal(response.status, 400, `${route} não pode retornar 500: status=${response.status} body=${JSON.stringify(body)}`);
      assert.ok(typeof body.message === 'string' && body.message.length > 0);
    }

    // R2: .xlsx sem assinatura PK (CSV disfarçado ou bytes aleatórios) deve falhar em assertSafeSpreadsheetBuffer (400) antes de XLSX.read
    const csvDisguisedBase64 = Buffer.from('Competencia;Remuneracao\n01/2020;2500,00\n02/2020;2600,00\n', 'utf8').toString('base64');
    const randomNonZipBase64 = Buffer.from('0123456789abcdef'.repeat(8), 'utf8').toString('base64');
    for (const route of ['/api/calc/cnis/parse', '/api/calc/cnis/importar']) {
      for (const payloadBase64 of [csvDisguisedBase64, randomNonZipBase64]) {
        const response = await postJson(`${server.baseUrl}${route}`, {
          filename: 'disfarce.xlsx',
          base64: payloadBase64
        }, master.headers);
        const body = await response.json().catch(() => ({}));
        assert.equal(response.status, 400, `${route} com disfarce.xlsx sem assinatura PK deve retornar 400: ${JSON.stringify(body)}`);
        assert.match(String(body.message || ''), /ZIP/i, `${route} deve rejeitar ausência de assinatura ZIP antes de XLSX.read: ${JSON.stringify(body)}`);
      }
    }
  });

  await t.test('R7B-07: /api/import/spreadsheet exige assinatura ZIP em .xlsx e sanitiza filename', async () => {
    const nonZipBytes = Buffer.from('0123456789abcdef'.repeat(8), 'utf8').toString('base64');
    const badXlsx = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
      filename: 'arquivo-sintetico.xlsx',
      base64: nonZipBytes
    }, master.headers);
    const badXlsxBody = await badXlsx.json().catch(() => ({}));
    assert.equal(badXlsx.status, 400, `binário sem ZIP com extensão .xlsx deve retornar 400: ${JSON.stringify(badXlsxBody)}`);
    assert.match(String(badXlsxBody.message || ''), /ZIP/i);

    const messyFilename = `../../dir/sub\u0000\u0007${'a'.repeat(300)}.csv`;
    const csvRes = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
      filename: messyFilename,
      content: 'Nome;Telefone\nCliente Teste;51999990000\n'
    }, master.headers);
    const csvBody = await csvRes.json().catch(() => ({}));
    assert.equal(csvRes.status, 200, JSON.stringify(csvBody));
    assert.ok(csvBody.filename.length <= 180, `filename deve ser limitado a 180 chars (atual=${csvBody.filename.length})`);
    assert.equal(/[/\\]|[\u0000-\u001f]|\.\./.test(csvBody.filename), false, `filename sanitizado não deve conter separadores ou controle: ${csvBody.filename}`);
  });

  await t.test('R7B-04: rotas de download/export e SSE aplicam cabeçalhos de segurança e Cache-Control', async () => {
    const unauthTemplate = await fetch(`${server.baseUrl}/api/import/template?type=processes`);
    assert.equal(unauthTemplate.status, 401, '/api/import/template deve exigir autenticação');

    for (const route of [
      '/api/import/template?type=processes',
      '/api/calc/cnis/template',
      '/api/system/diagnostic/export'
    ]) {
      const response = await fetch(`${server.baseUrl}${route}`, { headers: { Cookie: master.cookie } });
      assert.equal(response.status, 200, `${route} deve responder 200`);
      assertSecurityHeaders(response, route);
    }

    // Validação direta do SSE de legal-intelligence-routes com applySecurityHeaders
    let appliedSecurityHeaders = false;
    let writtenHead = null;
    const mockRes = {
      headers: new Map(),
      setHeader(name, value) { this.headers.set(name.toLowerCase(), value); },
      writeHead(status, headers) {
        writtenHead = { status, headers };
        for (const [key, value] of Object.entries(headers || {})) {
          this.headers.set(key.toLowerCase(), value);
        }
      },
      write() {},
      end() {}
    };
    const handler = createLegalIntelligenceHttpHandler({
      service: {},
      assertAuthenticated: () => ({ id: 'u1', username: 'adv', workspaceId: 'default' }),
      readJson: async () => ({}),
      json: () => {},
      applySecurityHeaders: res => {
        appliedSecurityHeaders = true;
        res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
      },
      planStore: {
        read: async () => ({
          plans: [{
            id: 'plan-r7b-headers-test',
            ownerUserId: 'u1',
            ownerUsername: 'adv',
            status: 'done',
            steps: [{ id: 's1', status: 'done' }]
          }]
        }),
        write: async () => {}
      }
    });
    const handled = await handler(
      { method: 'GET', headers: {}, on() {} },
      mockRes,
      new URL('http://127.0.0.1/api/legal-intelligence/plans/plan-r7b-headers-test/events')
    );
    assert.equal(handled, true);
    assert.equal(appliedSecurityHeaders, true, 'SSE deve invocar applySecurityHeaders');
    assert.equal(writtenHead?.status, 200);
    assert.match(String(mockRes.headers.get('content-type') || ''), /text\/event-stream/);
    assert.match(String(mockRes.headers.get('cache-control') || ''), /no-cache/);
    assert.equal(mockRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(mockRes.headers.get('referrer-policy'), 'no-referrer');
  });

  await t.test('R7B-06: upload de .pfx inválido retorna 400 sem vazar detalhes internos do OpenSSL', async () => {
    const response = await postJson(`${server.baseUrl}/api/integrations/judicial/certificate`, {
      fileName: 'certificado-invalido-sintetico.pfx',
      pfxBase64: randomBytes(128).toString('base64'),
      passphrase: 'senha-certificado-sintetico'
    }, master.headers);
    const body = await response.json().catch(() => ({}));
    assert.equal(response.status, 400, `esperado 400 para PFX inválido: ${JSON.stringify(body)}`);
    const message = String(body.message || '');
    assert.ok(message.length > 0);
    assert.equal(/\.\.\/|crypto\/|asn1|\.c:\d+|openssl/i.test(message), false, `erro interno vazou na resposta HTTP: ${message}`);
  });

  await t.test('R7B-05: login em conta pending_approval/inactive valida senha antes de 403 e aplica rate-limit', async () => {
    const pendingRate = await registerPendingMember(server, master, {
      username: 'pendente_rl_r7b',
      email: 'pendente.rl@example.test'
    });
    const statuses = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const res = await postJson(`${server.baseUrl}/api/auth/login`, {
        username: pendingRate.username,
        password: `Senha-Errada-${attempt}-2026!`,
        code: '123456'
      });
      statuses.push(res.status);
      if (attempt < 5) {
        const body = await res.json();
        assert.equal(body.message, 'Usuário ou senha inválido.');
      } else {
        assert.ok(res.headers.get('retry-after'), '429 deve retornar Retry-After');
      }
    }
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);

    // Como addressBucketKey usa o IP local, validamos o fluxo de senha correta (403)
    // em um servidor secundário para não depender do bucket do IP anterior.
    const server2 = await startTestServer({});
    try {
      const master2 = await setupMaster(server2, `master2_r7b_${randomBytes(3).toString('hex')}`);
      const pending2 = await registerPendingMember(server2, master2, {
        username: 'pendente_valid_r7b',
        email: 'pendente.valid@example.test'
      });
      const wrongPending = await postJson(`${server2.baseUrl}/api/auth/login`, {
        username: pending2.username,
        password: 'Senha-Incorreta-R7B!',
        code: '123456'
      });
      assert.equal(wrongPending.status, 401, 'senha errada em conta pending_approval deve retornar 401');

      const rightPending = await postJson(`${server2.baseUrl}/api/auth/login`, {
        username: pending2.username,
        password: pending2.password,
        code: generateTotp(pending2.manualSecret)
      });
      assert.equal(rightPending.status, 403, 'senha correta em conta pending_approval deve preservar 403');
      assert.match((await rightPending.json()).message || '', /aprovação/i);

      // Aprova e depois desativa (inactive)
      const approveRes = await postJson(`${server2.baseUrl}/api/auth/users/manage`, {
        userId: pending2.id,
        status: 'active',
        password: master2.password,
        code: generateTotp(master2.manualSecret, totpStep() + 1)
      }, master2.headers);
      assert.equal(approveRes.status, 200);

      const deactivateRes = await postJson(`${server2.baseUrl}/api/auth/users/manage`, {
        userId: pending2.id,
        status: 'inactive'
      }, master2.headers);
      assert.equal(deactivateRes.status, 200);

      const wrongInactive = await postJson(`${server2.baseUrl}/api/auth/login`, {
        username: pending2.username,
        password: 'Senha-Incorreta-Inactive!',
        code: '123456'
      });
      assert.equal(wrongInactive.status, 401, 'senha errada em conta inactive deve retornar 401');

      const rightInactive = await postJson(`${server2.baseUrl}/api/auth/login`, {
        username: pending2.username,
        password: pending2.password,
        code: generateTotp(pending2.manualSecret)
      });
      assert.equal(rightInactive.status, 403, 'senha correta em conta inactive deve preservar 403');
      assert.match((await rightInactive.json()).message || '', /suspensa|desativada/i);
    } finally {
      await server2.stop();
    }
  });

  await t.test('R7B-03: promoção para papel administrativo e papéis sensíveis exigem step-up MFA', async () => {
    const member = await registerPendingMember(server, master, {
      username: 'assoc_reauth_r7b',
      email: 'assoc.reauth@example.test',
      officeRoleId: 'associate'
    });

    // Sem step-up: promoção para office_manager deve ser bloqueada com 403 REAUTH_REQUIRED
    let res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(member.id)}`, {
      method: 'PATCH',
      headers: master.headers,
      body: JSON.stringify({ officeRoleId: 'office_manager' })
    });
    let body = await res.json();
    assert.equal(res.status, 403, `promoção sem step-up deve retornar 403: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'REAUTH_REQUIRED');
    assert.equal(res.headers.get('x-atrium-reauth'), 'required');

    // Sem step-up: criar papel com permissão sensível deve ser bloqueado com 403 REAUTH_REQUIRED
    res = await postJson(`${server.baseUrl}/api/office/roles`, {
      name: 'Papel Sensível R7B',
      permissions: ['settings.manage', 'ai.use']
    }, master.headers);
    body = await res.json();
    assert.equal(res.status, 403, `criação de papel sensível sem step-up deve retornar 403: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'REAUTH_REQUIRED');

    // Criar papel NÃO sensível continua permitido sem step-up
    res = await postJson(`${server.baseUrl}/api/office/roles`, {
      name: 'Papel Operacional R7B',
      permissions: ['ai.use']
    }, master.headers);
    const nonSensitiveRole = await res.json();
    assert.equal(res.status, 201, JSON.stringify(nonSensitiveRole));

    // Editar papel adicionando permissão sensível sem step-up -> 403 REAUTH_REQUIRED
    res = await fetch(`${server.baseUrl}/api/office/roles/${encodeURIComponent(nonSensitiveRole.role.id)}`, {
      method: 'PATCH',
      headers: master.headers,
      body: JSON.stringify({ permissions: ['ai.use', 'roles.manage'] })
    });
    body = await res.json();
    assert.equal(res.status, 403, `adição de permissão sensível em papel sem step-up deve retornar 403: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'REAUTH_REQUIRED');

    // Com step-up válido (senha + TOTP), a promoção para office_manager é autorizada
    res = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(member.id)}`, {
      method: 'PATCH',
      headers: master.headers,
      body: JSON.stringify({
        officeRoleId: 'office_manager',
        password: master.password,
        code: generateTotp(master.manualSecret, totpStep() + 1)
      })
    });
    const promoted = await res.json();
    assert.equal(res.status, 200, JSON.stringify(promoted));
    assert.equal(promoted.member?.officeRoleId, 'office_manager');

    // Dentro da janela de step-up, a criação de papel sensível também é autorizada
    res = await postJson(`${server.baseUrl}/api/office/roles`, {
      name: 'Papel Sensível Autorizado R7B',
      permissions: ['settings.manage', 'ai.use']
    }, master.headers);
    assert.equal(res.status, 201, JSON.stringify(await res.json()));
  });

  await t.test('R7B-03 (R2): transições de status, overrides sensíveis (members.manage e revogação) e DELETE de papel sensível exigem step-up MFA', async () => {
    const serverR2 = await startTestServer({
      env: {
        ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
        ATRIUM_MOCK_SMTP: 'true'
      }
    });
    try {
      const baseStep = totpStep();
      const username = `master_r7b_r2_${randomBytes(3).toString('hex')}`;
      let res = await postJson(`${serverR2.baseUrl}/api/auth/setup`, {
        username,
        displayName: 'Advogada Teste R7B R2',
        email: `${username}@example.test`,
        password: MASTER_PASSWORD
      });
      const setup = await res.json();
      assert.equal(res.status, 200, JSON.stringify(setup));

      res = await postJson(`${serverR2.baseUrl}/api/auth/setup/verify`, {
        setupToken: setup.setupToken,
        code: generateTotp(setup.manualSecret, baseStep - 1)
      });
      const verified = await res.json();
      assert.equal(res.status, 200, JSON.stringify(verified));
      const masterR2 = {
        username,
        password: MASTER_PASSWORD,
        manualSecret: setup.manualSecret,
        cookie: extractSessionCookie(res),
        csrf: verified.csrfToken,
        headers: authHeaders(extractSessionCookie(res), verified.csrfToken)
      };

      const pendingManager = await registerPendingMember(serverR2, masterR2, {
        username: 'gestor_pendente_r2',
        email: 'gestor.pendente.r2@example.test',
        officeRoleId: 'office_manager'
      });
      const associate = await registerPendingMember(serverR2, masterR2, {
        username: 'assoc_override_r2',
        email: 'assoc.override.r2@example.test',
        officeRoleId: 'associate'
      });

      // 1. Aprovação (pending_approval -> active) de office_manager sem step-up -> 403 REAUTH_REQUIRED
      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(pendingManager.id)}`, {
        method: 'PATCH',
        headers: masterR2.headers,
        body: JSON.stringify({ status: 'active' })
      });
      let body = await res.json();
      assert.equal(res.status, 403, `aprovação sem step-up deve retornar 403: ${JSON.stringify(body)}`);
      assert.equal(body.code, 'REAUTH_REQUIRED');
      assert.equal(res.headers.get('x-atrium-reauth'), 'required');

      // 2. Concessão de permissionOverrides: ['members.manage'] sem step-up -> 403 REAUTH_REQUIRED
      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
        method: 'PATCH',
        headers: masterR2.headers,
        body: JSON.stringify({ permissionOverrides: ['members.manage'] })
      });
      body = await res.json();
      assert.equal(res.status, 403, `concessão de members.manage sem step-up deve retornar 403: ${JSON.stringify(body)}`);
      assert.equal(body.code, 'REAUTH_REQUIRED');

      // Com step-up: aprovação de office_manager -> 200
      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(pendingManager.id)}`, {
        method: 'PATCH',
        headers: masterR2.headers,
        body: JSON.stringify({
          status: 'active',
          password: masterR2.password,
          code: generateTotp(masterR2.manualSecret, baseStep)
        })
      });
      body = await res.json();
      assert.equal(res.status, 200, `aprovação com step-up deve retornar 200: ${JSON.stringify(body)}`);
      assert.equal(body.member?.status, 'active');

      // Prepara cenário para sessão limpa: desativa gestor (active -> inactive), concede override sensível e cria papel sensível
      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(pendingManager.id)}`, {
        method: 'PATCH',
        headers: masterR2.headers,
        body: JSON.stringify({ status: 'inactive' })
      });
      assert.equal(res.status, 200, JSON.stringify(await res.json()));

      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
        method: 'PATCH',
        headers: masterR2.headers,
        body: JSON.stringify({ permissionOverrides: ['settings.manage'] })
      });
      assert.equal(res.status, 200, JSON.stringify(await res.json()));

      res = await postJson(`${serverR2.baseUrl}/api/office/roles`, {
        name: 'Papel Sensível Delete R2',
        permissions: ['settings.manage', 'ai.use']
      }, masterR2.headers);
      const sensitiveRole = await res.json();
      assert.equal(res.status, 201, JSON.stringify(sensitiveRole));
      const sensitiveRoleId = sensitiveRole.role.id;

      // Abre nova sessão do titular sem janela de step-up ativa
      res = await postJson(`${serverR2.baseUrl}/api/auth/login`, {
        username: masterR2.username,
        password: masterR2.password,
        code: generateTotp(masterR2.manualSecret, baseStep + 1)
      });
      const freshLogin = await res.json();
      assert.equal(res.status, 200, JSON.stringify(freshLogin));
      const freshHeaders = authHeaders(extractSessionCookie(res), freshLogin.csrfToken);

      // 3. Reativação (inactive -> active) sem step-up -> 403 REAUTH_REQUIRED
      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(pendingManager.id)}`, {
        method: 'PATCH',
        headers: freshHeaders,
        body: JSON.stringify({ status: 'active' })
      });
      body = await res.json();
      assert.equal(res.status, 403, `reativação sem step-up deve retornar 403: ${JSON.stringify(body)}`);
      assert.equal(body.code, 'REAUTH_REQUIRED');

      // 4. Revogação de override sensível (['settings.manage'] -> []) sem step-up -> 403 REAUTH_REQUIRED
      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
        method: 'PATCH',
        headers: freshHeaders,
        body: JSON.stringify({ permissionOverrides: [] })
      });
      body = await res.json();
      assert.equal(res.status, 403, `revogação de override sensível sem step-up deve retornar 403: ${JSON.stringify(body)}`);
      assert.equal(body.code, 'REAUTH_REQUIRED');

      // 5. DELETE /api/office/roles/:roleId em papel sensível sem step-up -> 403 REAUTH_REQUIRED
      res = await fetch(`${serverR2.baseUrl}/api/office/roles/${encodeURIComponent(sensitiveRoleId)}`, {
        method: 'DELETE',
        headers: {
          Cookie: freshHeaders.Cookie,
          Accept: 'application/json',
          'X-CSRF-Token': freshHeaders['X-CSRF-Token']
        }
      });
      body = await res.json();
      assert.equal(res.status, 403, `DELETE de papel sensível sem step-up deve retornar 403: ${JSON.stringify(body)}`);
      assert.equal(body.code, 'REAUTH_REQUIRED');
      assert.equal(res.headers.get('x-atrium-reauth'), 'required');

      // Com janela de step-up ativa (sessão masterR2): reativação, revogação e DELETE retornam 200
      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(pendingManager.id)}`, {
        method: 'PATCH',
        headers: masterR2.headers,
        body: JSON.stringify({ status: 'active' })
      });
      body = await res.json();
      assert.equal(res.status, 200, `reativação com step-up deve retornar 200: ${JSON.stringify(body)}`);
      assert.equal(body.member?.status, 'active');

      res = await fetch(`${serverR2.baseUrl}/api/office/members/${encodeURIComponent(associate.id)}`, {
        method: 'PATCH',
        headers: masterR2.headers,
        body: JSON.stringify({ permissionOverrides: [] })
      });
      body = await res.json();
      assert.equal(res.status, 200, `revogação com step-up deve retornar 200: ${JSON.stringify(body)}`);
      assert.deepEqual(body.member?.permissionOverrides || [], []);

      res = await fetch(`${serverR2.baseUrl}/api/office/roles/${encodeURIComponent(sensitiveRoleId)}`, {
        method: 'DELETE',
        headers: {
          Cookie: masterR2.cookie,
          Accept: 'application/json',
          'X-CSRF-Token': masterR2.csrf
        }
      });
      body = await res.json();
      assert.equal(res.status, 200, `DELETE de papel sensível com step-up deve retornar 200: ${JSON.stringify(body)}`);
      assert.equal(body.ok, true);
    } finally {
      await serverR2.stop();
    }
  });
});
