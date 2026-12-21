import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

const PASSWORD = 'Hardening-Api-Sintetico-2026!';

async function bootstrapAdmin(server) {
  const username = `admin-hardening-${randomBytes(3).toString('hex')}`;
  let res = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Advogada Teste',
    email: 'admin-hardening@example.test',
    password: PASSWORD
  });
  const setup = await res.json();
  assert.equal(res.status, 200, `setup falhou: ${JSON.stringify(setup)}`);

  res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  const verified = await res.json();
  assert.equal(res.status, 200, `setup/verify falhou: ${JSON.stringify(verified)}`);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const csrf = verified.csrfToken;
  const headers = {
    Cookie: cookie,
    'Content-Type': 'application/json',
    'X-CSRF-Token': csrf
  };

  // Reautenticação step-up para rotas administrativas sensíveis (ATRIUM Mail)
  res = await postJson(`${server.baseUrl}/api/admin/mail/toggle`, {
    enabled: true,
    password: PASSWORD,
    code: await freshTotp(setup.manualSecret)
  }, headers);
  assert.equal(res.status, 200, `step-up via mail/toggle falhou: ${res.status}`);

  return { headers, secret: setup.manualSecret };
}

async function rawRequest(baseUrl, method, pathname, rawBody, headers) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: rawBody
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('Hardening HTTP: corpo JSON não-objeto, validação ATRIUM Mail/SQLite, auditoria NaN e LC 142', async () => {
  const server = await startTestServer({
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      ATRIUM_MOCK_RESEND: '1',
      ATRIUM_MOCK_SMTP: 'true',
      JEV_CMD_BIN: process.execPath
    }
  });

  try {
    const { headers } = await bootstrapAdmin(server);

    // 1. Corpo JSON raiz não-objeto (null, array, string, número, booleano) → 400 (nunca 500)
    const nonObjectBodies = ['null', '[]', '"texto"', '123', 'true'];
    const routesToProbe = [
      ['PATCH', '/api/office'],
      ['PATCH', '/api/office/monitoring'],
      ['PATCH', '/api/me/private-monitoring'],
      ['POST', '/api/office/teams'],
      ['POST', '/api/office/roles'],
      ['POST', '/api/office/principal/transfer'],
      ['PATCH', '/api/processes/proc-inexistente/assignment'],
      ['POST', '/api/processes/proc-inexistente/access-grants'],
      ['DELETE', '/api/processes/proc-inexistente/access-grants/usr-inexistente'],
      ['POST', '/api/tasks/from-publication'],
      ['POST', '/api/tasks/from-publication/undo'],
      ['POST', '/api/admin/users/role'],
      ['POST', '/api/admin/workspace/factory-reset'],
      ['POST', '/api/admin/mail/toggle'],
      ['POST', '/api/admin/mail/test'],
      ['POST', '/api/admin/mail/recipients'],
      ['PATCH', '/api/admin/mail/recipients/rcp-inexistente'],
      ['POST', '/api/admin/mail/recipients/delete'],
      ['POST', '/api/integrations/inpi/custom-monitors/delete'],
      ['DELETE', '/api/integrations/inpi/custom-monitors?id=inexistente'],
      ['POST', '/api/integrations/inpi/scan']
    ];

    for (const [method, pathname] of routesToProbe) {
      const res = await rawRequest(server.baseUrl, method, pathname, 'null', headers);
      assert.equal(res.status, 400, `${method} ${pathname} com body null deve responder 400 (recebido ${res.status})`);
      assert.match(res.body.message || '', /objeto/i);
    }

    for (const rawBody of nonObjectBodies) {
      const res = await rawRequest(server.baseUrl, 'PATCH', '/api/office', rawBody, headers);
      assert.equal(res.status, 400, `PATCH /api/office com ${rawBody} deve responder 400 (recebido ${res.status})`);
    }

    // 2. /api/admin/mail/test — recipient não-string → 400
    for (const badRecipient of [12345, { email: 'a@example.test' }, ['a@example.test'], true]) {
      const res = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/admin/mail/test',
        JSON.stringify({ recipient: badRecipient }),
        headers
      );
      assert.equal(res.status, 400, `mail/test com recipient=${JSON.stringify(badRecipient)} deve responder 400 (recebido ${res.status})`);
    }

    // 3. /api/admin/mail/recipients — tipos inválidos, cadence objeto e UNIQUE (409)
    for (const badPayload of [
      { name: 123, email: 'valido@example.test' },
      { name: 'Cliente Teste', email: 999 },
      { name: { a: 1 }, email: 'valido2@example.test' },
      { name: 'Cliente Teste', email: ['a@example.test'] },
      { name: 'Cliente Teste', email: 'sem-arroba' },
      {
        name: 'Cliente Teste',
        email: 'cadence-obj@example.test',
        preferences: [{ eventType: 'PUBLICATION_NEW', cadence: { bad: true }, enabled: true }]
      },
      {
        name: 'Cliente Teste',
        email: 'event-invalido@example.test',
        preferences: [{ eventType: 'EVENTO_DESCONHECIDO', cadence: 'BULLETINS', enabled: true }]
      }
    ]) {
      const res = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/admin/mail/recipients',
        JSON.stringify(badPayload),
        headers
      );
      assert.equal(res.status, 400, `POST recipients inválido (${JSON.stringify(badPayload)}) deve responder 400 (recebido ${res.status})`);
    }

    // Cadastro válido + duplicado (409)
    const created1 = await rawRequest(
      server.baseUrl,
      'POST',
      '/api/admin/mail/recipients',
      JSON.stringify({ name: 'Destinatário Um', email: 'dup1@example.test' }),
      headers
    );
    assert.equal(created1.status, 201, `POST recipient 1 falhou: ${JSON.stringify(created1)}`);

    const dupCreate = await rawRequest(
      server.baseUrl,
      'POST',
      '/api/admin/mail/recipients',
      JSON.stringify({ name: 'Destinatário Repetido', email: 'DUP1@example.test' }),
      headers
    );
    assert.equal(dupCreate.status, 409, `POST recipient duplicado deve responder 409 (recebido ${dupCreate.status})`);

    const created2 = await rawRequest(
      server.baseUrl,
      'POST',
      '/api/admin/mail/recipients',
      JSON.stringify({ name: 'Destinatário Dois', email: 'dup2@example.test' }),
      headers
    );
    assert.equal(created2.status, 201);
    const id2 = created2.body.recipient.id;

    // PATCH recipient — tipos inválidos, cadence objeto e UNIQUE (409)
    for (const badPatch of [
      { name: 42 },
      { email: 42 },
      { email: 'invalido' },
      { preferences: [{ eventType: 'PUBLICATION_NEW', cadence: { nested: 1 }, enabled: true }] },
      { preferences: [{ eventType: { bad: 1 }, cadence: 'BULLETINS', enabled: true }] }
    ]) {
      const res = await rawRequest(
        server.baseUrl,
        'PATCH',
        `/api/admin/mail/recipients/${id2}`,
        JSON.stringify(badPatch),
        headers
      );
      assert.equal(res.status, 400, `PATCH recipient inválido (${JSON.stringify(badPatch)}) deve responder 400 (recebido ${res.status})`);
    }

    const dupPatch = await rawRequest(
      server.baseUrl,
      'PATCH',
      `/api/admin/mail/recipients/${id2}`,
      JSON.stringify({ email: 'dup1@example.test' }),
      headers
    );
    assert.equal(dupPatch.status, 409, `PATCH recipient para e-mail duplicado deve responder 409 (recebido ${dupPatch.status})`);

    // 4. GET /api/admin/audit com limit/offset não numéricos → padrões 50 e 0
    const auditRes = await fetch(`${server.baseUrl}/api/admin/audit?limit=abc&offset=xyz`, {
      headers: { Cookie: headers.Cookie }
    });
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.json();
    assert.equal(auditBody.ok, true);
    assert.equal(auditBody.limit, 50, 'limit=abc deve cair no padrão 50');
    assert.equal(auditBody.offset, 0, 'offset=xyz deve cair no padrão 0');
    assert.ok(Array.isArray(auditBody.events));

    // 5. POST /api/calc/previdenciario/lc142/snapshot com competência inválida (2026-99, 2026-00) → 422
    for (const badThrough of ['2026-99', '2026-00', '2026-13']) {
      const snapRes = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/calc/previdenciario/lc142/snapshot',
        JSON.stringify({ through: badThrough }),
        headers
      );
      assert.equal(snapRes.status, 422, `lc142/snapshot com through=${badThrough} deve responder 422 (recebido ${snapRes.status})`);
    }

    // 6. POST /api/calc/previdenciario/lc142/validar-hipotese com politica inválida ou credencial → 422
    const badPolicyRes = await rawRequest(
      server.baseUrl,
      'POST',
      '/api/calc/previdenciario/lc142/validar-hipotese',
      JSON.stringify({ calculation: { sexo: 'feminino' }, politica: 'invalida' }),
      headers
    );
    assert.equal(badPolicyRes.status, 422, `validar-hipotese com politica string deve responder 422 (recebido ${badPolicyRes.status})`);

    const secretPolicyRes = await rawRequest(
      server.baseUrl,
      'POST',
      '/api/calc/previdenciario/lc142/validar-hipotese',
      JSON.stringify({ calculation: { sexo: 'feminino' }, politica: { FC_API_KEY: 'segredo-proibido' } }),
      headers
    );
    assert.equal(secretPolicyRes.status, 422, `validar-hipotese com credencial na politica deve responder 422 (recebido ${secretPolicyRes.status})`);

    // 7. POST /api/state com state não-objeto (número, array, string, null) → 400 (nunca 500)
    for (const badState of [12345, [], 'texto', null, true]) {
      const res = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/state',
        JSON.stringify({ state: badState }),
        headers
      );
      assert.equal(res.status, 400, `POST /api/state com state=${JSON.stringify(badState)} deve responder 400 (recebido ${res.status})`);
    }

    // 8. POST /api/integrations/judicial/totp/sandbox com portalId/secret não-string → 400
    for (const badTotpSandbox of [
      { portalId: 123 },
      { portalId: { id: 'tjrs-eproc-1g' } },
      { portalId: '' },
      { secret: 12345 },
      { secret: { raw: 'ABC' } }
    ]) {
      const res = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/integrations/judicial/totp/sandbox',
        JSON.stringify(badTotpSandbox),
        headers
      );
      assert.equal(res.status, 400, `totp/sandbox com ${JSON.stringify(badTotpSandbox)} deve responder 400 (recebido ${res.status})`);
    }

    // 9. POST /api/integrations/judicial/totp/parse com qrData inválido ou não-string → 400
    for (const badTotpParse of [
      { qrData: 123 },
      { qrData: { raw: 'otpauth://totp/x' } },
      { qrData: 'texto-invalido-nao-base32!' },
      { qrData: 'otpauth://totp/sem-segredo' }
    ]) {
      const res = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/integrations/judicial/totp/parse',
        JSON.stringify(badTotpParse),
        headers
      );
      assert.equal(res.status, 400, `totp/parse com ${JSON.stringify(badTotpParse)} deve responder 400 (recebido ${res.status})`);
    }

    // 10. POST /api/integrations/judicial/certificate com .pfx sintético corrompido → 400 (nunca 500)
    const badCertRes = await rawRequest(
      server.baseUrl,
      'POST',
      '/api/integrations/judicial/certificate',
      JSON.stringify({
        fileName: 'certificado-sintetico-invalido.pfx',
        pfxBase64: Buffer.from('conteudo-sintetico-nao-asn1').toString('base64'),
        passphrase: 'senha-sintetica-invalida'
      }),
      headers
    );
    assert.equal(badCertRes.status, 400, `certificate com .pfx inválido deve responder 400 (recebido ${badCertRes.status}: ${JSON.stringify(badCertRes.body)})`);

    // 11. POST /api/ai-classifier/correct com schemaId desconhecido, chave de protótipo ou não-string → 400 (nunca 500)
    for (const badCorrect of [
      { schemaId: 'schema_inexistente_teste', questionKey: 'area', label: 'civel' },
      { schemaId: 'constructor', questionKey: 'area', label: 'civel' },
      { schemaId: 'toString', questionKey: 'area', label: 'civel' },
      { schemaId: '__proto__', questionKey: 'area', label: 'civel' },
      { schemaId: { bad: true }, questionKey: 'area', label: 'civel' },
      { schemaId: 999, questionKey: 'area', label: 'civel' }
    ]) {
      const res = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/ai-classifier/correct',
        JSON.stringify(badCorrect),
        headers
      );
      assert.equal(res.status, 400, `ai-classifier/correct com ${JSON.stringify(badCorrect)} deve responder 400 (recebido ${res.status})`);
    }

    // 12. POST /api/ai/attachments com name não-string → 400 (evita "[object Object]")
    for (const badName of [{ label: 'doc.txt' }, 12345, ['doc.txt']]) {
      const res = await rawRequest(
        server.baseUrl,
        'POST',
        '/api/ai/attachments',
        JSON.stringify({
          name: badName,
          contentBase64: Buffer.from('Texto sintético de teste').toString('base64')
        }),
        headers
      );
      assert.equal(res.status, 400, `ai/attachments com name=${JSON.stringify(badName)} deve responder 400 (recebido ${res.status})`);
    }

    // 13. Rotas que antes engoliam erro de readJson com .catch(() => ({})) agora rejeitam JSON malformado/null com 400
    for (const [method, pathname] of [
      ['POST', '/api/integrations/eproc/sync'],
      ['POST', '/api/integrations/judicial/pje/sync'],
      ['POST', '/api/integrations/tjrs-sidecar/processes/access-key/status'],
      ['POST', '/api/ai-classifier/triage-backlog'],
      ['POST', '/api/ai-classifier/triage-tasks']
    ]) {
      const nullRes = await rawRequest(server.baseUrl, method, pathname, 'null', headers);
      assert.equal(nullRes.status, 400, `${method} ${pathname} com body null deve responder 400 (recebido ${nullRes.status})`);
      const malformedRes = await rawRequest(server.baseUrl, method, pathname, '{malformed', headers);
      assert.equal(malformedRes.status, 400, `${method} ${pathname} com JSON malformado deve responder 400 (recebido ${malformedRes.status})`);
    }
  } finally {
    await server.stop();
  }
});

test('Hardening HTTP: POST /api/state/import-legacy rejeita legacyState array com 400 em NEW_INSTALL', async () => {
  const server = await startTestServer({
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      ATRIUM_MOCK_RESEND: '1',
      ATRIUM_MOCK_SMTP: 'true',
      JEV_CMD_BIN: process.execPath
    }
  });
  try {
    const { headers } = await bootstrapAdmin(server);
    const res = await rawRequest(
      server.baseUrl,
      'POST',
      '/api/state/import-legacy',
      JSON.stringify({ legacyState: [{ id: 'proc-1' }] }),
      headers
    );
    assert.equal(res.status, 400, `import-legacy com array deve responder 400 (recebido ${res.status}: ${JSON.stringify(res.body)})`);
  } finally {
    await server.stop();
  }
});
