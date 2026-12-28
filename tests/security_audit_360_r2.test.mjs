import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { sanitizeDocumentForClient, sanitizeDocumentsForClient } from '../lib/documents/document-metadata.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// O bloco 2 valida GET /api/documents (Documentos é recurso Pro). A execução direta
// fora de tests/run-all.mjs não herda NODE_ENV=test/ATRIUM_TEST_MODE=1; sem o
// desbloqueio explícito o servidor sobe a edição Basic e responde 402 nesse gate.
const PRO_DEV_ENV = { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' };

console.log('\n=== AUDITORIA SEGURANCA 360 RODADA 2: withReauth OFFBOARD + localPath ===\n');

// ---------------------------------------------------------------------------
// 1. Unitario e estatico: sanitizeDocumentForClient + eproc-a1-downloader.mjs
// ---------------------------------------------------------------------------
{
  const legacyDoc = {
    id: 'doc-legado-1',
    name: 'peticao.pdf',
    checksum: 'sha256-integridade-123',
    metadata: {
      origin: 'eproc TJRS (Certificado A1)',
      localPath: '/home/ubuntu/atrium/data/eproc/autos/peticao.pdf',
      summary: 'Peticao inicial',
      tags: ['eproc']
    }
  };
  const sanitized = sanitizeDocumentForClient(legacyDoc);
  assert.equal('localPath' in sanitized.metadata, false, 'sanitizeDocumentForClient deve remover metadata.localPath.');
  assert.equal(sanitized.checksum, 'sha256-integridade-123', 'checksum de storage deve ser preservado.');
  assert.equal(sanitized.metadata.summary, 'Peticao inicial');
  assert.equal(legacyDoc.metadata.localPath, '/home/ubuntu/atrium/data/eproc/autos/peticao.pdf', 'Nao deve mutar o objeto original em memoria.');

  const list = sanitizeDocumentsForClient([legacyDoc, { id: 'doc-2', metadata: { summary: 'Limpo' } }]);
  assert.equal(list.length, 2);
  assert.equal('localPath' in list[0].metadata, false);
  assert.equal(list[1].metadata.summary, 'Limpo');

  const downloaderSource = await readFile(new URL('../lib/judicial/eproc-a1-downloader.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(downloaderSource, /\blocalPath\s*:(?![ \t]*_legacyLocalPath\b)/, 'eproc-a1-downloader.mjs nao deve mais gravar localPath em metadata.');
  console.log('[OK] 1. Sanitizacao unitaria e remocao de escrita localPath em eproc-a1-downloader.mjs.');
}

// ---------------------------------------------------------------------------
// 2. Servidor HTTP real: documento legado com metadata.localPath no disco nao vaza
//    em GET /api/state nem em GET /api/documents
// ---------------------------------------------------------------------------
{
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'atrium-sec-r2-localpath-'));
  const sharedEnv = {
    ...PRO_DEV_ENV,
    AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    AUTH_SESSION_SECRET: randomBytes(48).toString('base64url')
  };
  const username = 'titular.localpath';
  const password = 'Senha-LocalPath-2026!';
  let manualSecret = '';

  const server1 = await startTestServer({ dataDirectory: dataDir, preserveDataDirectory: true, env: sharedEnv });
  try {
    const setupRes = await postJson(`${server1.baseUrl}/api/auth/setup`, {
      username,
      workspaceName: 'Escritorio LocalPath Teste',
      displayName: 'Dra. Titular LocalPath',
      email: 'titular.localpath@example.test',
      password
    });
    assert.equal(setupRes.status, 200);
    const setup = await setupRes.json();
    manualSecret = setup.manualSecret;
    const verifyRes = await postJson(`${server1.baseUrl}/api/auth/setup/verify`, {
      setupToken: setup.setupToken,
      code: await freshTotp(manualSecret)
    });
    assert.equal(verifyRes.status, 200);
    const cookie = verifyRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const verified = await verifyRes.json();

    // Cria estado inicial
    const saveRes = await fetch(`${server1.baseUrl}/api/state`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision: null,
        state: {
          processes: [{ id: 'proc-lp-1', number: '5000123-40.2026.8.21.0001', client: 'Cliente Teste' }],
          terms: [],
          intimations: [],
          tasks: [],
          sources: []
        }
      })
    });
    assert.equal(saveRes.status, 200);
  } finally {
    await server1.stop();
  }

  // Injeta documento legado com metadata.localPath diretamente no app-state.json cifrado no disco
  const statePath = path.join(dataDir, 'app-state.json');
  const envelope = JSON.parse(await readFile(statePath, 'utf8'));
  const sec = new SecurityManager({ dataDirectory: dataDir, sessionSecret: sharedEnv.AUTH_SESSION_SECRET, encryptionKey: sharedEnv.AUTH_ENCRYPTION_KEY });
  await sec.init();
  const decrypted = JSON.parse(sec.decrypt(envelope.encrypted));
  decrypted.documents = [{
    id: 'doc-legado-vps',
    name: 'autos-integrais.pdf',
    originalName: 'autos-integrais.pdf',
    mime: 'application/pdf',
    size: 2048,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ownerType: 'process',
    ownerId: 'proc-lp-1',
    documentType: 'Peça Processual (eproc A1)',
    checksum: 'abc123storagechecksum',
    deletedAt: null,
    metadata: {
      origin: 'eproc TJRS (Certificado A1)',
      localPath: '/home/ubuntu/atrium/data/tmp/autos/autos-integrais.pdf',
      summary: 'Autos integrais legados'
    }
  }];
  envelope.encrypted = sec.encrypt(JSON.stringify(decrypted));
  await writeFile(statePath, JSON.stringify(envelope, null, 2), 'utf8');

  const server2 = await startTestServer({ dataDirectory: dataDir, preserveDataDirectory: true, env: sharedEnv });
  try {
    const loginRes = await postJson(`${server2.baseUrl}/api/auth/login`, {
      username,
      password,
      code: await freshTotp(manualSecret)
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

    const stateRes = await fetch(`${server2.baseUrl}/api/state`, { headers: { Cookie: cookie } });
    assert.equal(stateRes.status, 200);
    const stateText = await stateRes.text();
    assert.doesNotMatch(stateText, /localPath|\/home\/ubuntu/i, 'GET /api/state nao pode vazar metadata.localPath nem caminhos da VPS.');
    const stateJson = JSON.parse(stateText);
    const docInState = stateJson.state?.documents?.find(d => d.id === 'doc-legado-vps');
    assert.ok(docInState, 'Documento legado deve continuar visivel em GET /api/state.');
    assert.equal(docInState.checksum, 'abc123storagechecksum', 'checksum de storage deve continuar intacto.');
    assert.equal(docInState.metadata?.summary, 'Autos integrais legados');

    // Caminho cru com `..` (que o roteador normalizaria para /api/documents) e recusado
    // antes do roteamento e da isencao de paywall do /api/calc/.
    const rawStatus = await new Promise((resolve, reject) => {
      const parsed = new URL(server2.baseUrl);
      const req = http.request({ hostname: parsed.hostname, port: parsed.port, path: '/api/calc/../documents', method: 'GET', headers: { Cookie: cookie } }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawStatus, 400, 'Caminho /api cru com `..` deve ser recusado com 400.');

    const docsRes = await fetch(`${server2.baseUrl}/api/documents`, { headers: { Cookie: cookie } });
    assert.equal(docsRes.status, 200);
    const docsText = await docsRes.text();
    assert.doesNotMatch(docsText, /localPath|\/home\/ubuntu/i, 'GET /api/documents nao pode vazar metadata.localPath nem caminhos da VPS.');
    const docsJson = JSON.parse(docsText);
    assert.equal(docsJson.documents?.[0]?.checksum, 'abc123storagechecksum');
    console.log('[OK] 2. Documento legado com metadata.localPath no disco filtrado em GET /api/state e GET /api/documents.');
  } finally {
    await server2.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 3. Fluxo real pelo botao de desligar membro na UI (Playwright + servidor real):
//    sessao valida sem step-up -> 403 -> abre withReauth -> cancelar nao muda nada
//    -> reautenticar com senha + TOTP conclui desligamento com sucesso
// ---------------------------------------------------------------------------
{
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'atrium-sec-r2-offboard-ui-'));
  const server = await startTestServer({ dataDirectory: dataDir, env: PRO_DEV_ENV });
  const browser = await chromium.launch({ headless: true });
  const principalPassword = 'Senha-Titular-UI-2026!';
  const associatePassword = 'Senha-Associada-UI-2026!';

  try {
    // Setup do titular com TOTP conhecido
    const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
      username: 'titular_ui_offboard',
      workspaceName: 'Escritorio Offboard UI',
      displayName: 'Dra. Titular UI',
      email: 'titular.ui@example.test',
      password: principalPassword
    });
    assert.equal(setupRes.status, 200);
    const setup = await setupRes.json();
    const principalSecret = setup.manualSecret;
    const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
      setupToken: setup.setupToken,
      code: await freshTotp(principalSecret)
    });
    assert.equal(verifyRes.status, 200);
    const principalCookie = verifyRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const verified = await verifyRes.json();
    const principalHeaders = { Cookie: principalCookie, 'X-CSRF-Token': verified.csrfToken, Accept: 'application/json' };

    // Salva estado base para ter revisao valida
    const initStateRes = await postJson(`${server.baseUrl}/api/state`, {
      revision: null,
      state: { schemaVersion: 3, processes: [], tasks: [], intimations: [], contacts: [], terms: [], sources: [] }
    }, principalHeaders);
    assert.equal(initStateRes.status, 200);

    // Cadastra e ativa um segundo membro para ser desligado pela UI
    const memberUsername = 'membro_desligar_ui';
    let memberRes = await postJson(`${server.baseUrl}/api/auth/register`, {
      username: memberUsername,
      displayName: 'Dr. Membro Desligar UI',
      email: 'membro.desligar.ui@example.test',
      password: associatePassword,
      officeRoleId: 'associate'
    }, principalHeaders);
    const registeredMember = await memberRes.json();
    assert.equal(memberRes.status, 200, JSON.stringify(registeredMember));
    memberRes = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
      setupToken: registeredMember.setupToken,
      code: generateTotp(registeredMember.manualSecret)
    });
    assert.equal(memberRes.status, 200, JSON.stringify(await memberRes.json()));
    const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: principalCookie } });
    const pendingMember = (await usersRes.json()).users.find(user => user.username === memberUsername);
    assert.ok(pendingMember, 'Membro cadastrado deve aparecer na lista de usuários.');
    memberRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: pendingMember.id,
      status: 'active',
      password: principalPassword,
      code: await freshTotp(principalSecret)
    }, principalHeaders);
    assert.equal(memberRes.status, 200, JSON.stringify(await memberRes.json()));

    const officeBefore = await (await fetch(`${server.baseUrl}/api/office`, { headers: principalHeaders })).json();
    const targetMember = officeBefore.members.find(m => m.username === 'membro_desligar_ui');
    assert.ok(targetMember && targetMember.status === 'active');

    // Sessao nova do titular para o navegador: a sessao usada na aprovacao acima ja
    // carrega step-up recente e mascararia o 403 de reautenticacao do desligamento.
    const uiLoginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'titular_ui_offboard',
      password: principalPassword,
      code: await freshTotp(principalSecret)
    });
    assert.equal(uiLoginRes.status, 200, 'Login novo do titular para a UI falhou.');
    const uiCookie = uiLoginRes.headers.get('set-cookie').split(';')[0];

    // Abre o portal no Playwright com o cookie autenticado do titular
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'pt-BR' });
    const parsedUrl = new URL(server.baseUrl);
    const [cookieName, ...cookieValParts] = uiCookie.split('=');
    await context.addCookies([{
      name: cookieName,
      value: cookieValParts.join('='),
      domain: parsedUrl.hostname,
      path: '/'
    }]);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('dialog', dialog => dialog.accept());

    let offboardCalls = 0;
    let firstOffboardStatus = null;
    let lastOffboardStatus = null;
    page.on('response', res => {
      if (res.url().includes(`/api/office/members/${encodeURIComponent(targetMember.id)}/offboard`)) {
        offboardCalls += 1;
        if (firstOffboardStatus === null) firstOffboardStatus = res.status();
        lastOffboardStatus = res.status();
      }
    });

    await page.goto(`${server.baseUrl}/`, { waitUntil: 'networkidle' });
    await page.locator('#appShell').waitFor({ state: 'visible' });
    await page.waitForTimeout(650);
    await page.evaluate(() => {
      localStorage.setItem('jurisflow_tour_seen', 'true');
      localStorage.setItem('atrium_tour_seen', 'true');
      window.KellerCentral?.App?.closeGuidedTour?.();
      const backdrop = document.getElementById('guidedTourBackdrop');
      if (backdrop) backdrop.classList.add('hidden');
      if (window.Atrium?.App?.switchView) window.Atrium.App.switchView('configuration');
    });
    await page.locator('#view-configuration.active').waitFor();
    const tourSkip = page.locator('[data-tour-skip]');
    if (await tourSkip.isVisible().catch(() => false)) await tourSkip.click().catch(() => {});
    await page.evaluate(() => document.getElementById('productTour')?.remove());
    await page.locator('[data-config-section="office"]').click();

    const offboardBtn = page.locator(`[data-office-member-offboard="${targetMember.id}"]`);
    await offboardBtn.waitFor({ state: 'visible' });

    // 3A. Clicar no botao com sessao valida (sem step-up) -> 403 -> abre modal de reautenticacao -> cancelar
    await offboardBtn.click();
    await page.locator('#modalBackdrop:not(.hidden)').waitFor({ state: 'visible' });
    assert.match(await page.locator('#modalBackdrop').innerText(), /Confirme sua identidade/i, 'Botao desligar deve abrir o dialogo withReauth.');
    assert.equal(firstOffboardStatus, 403, 'Primeira chamada sem credenciais deve receber 403 do servidor.');

    // Fecha/cancela o dialogo de reautenticacao
    await page.locator('#modalClose').click();
    await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
    await page.waitForTimeout(250);
    assert.equal(offboardCalls, 1, 'Cancelar a reautenticacao nao pode reenviar o POST de desligamento.');
    assert.match(await page.locator('#toastRegion').innerText(), /Desligamento cancelado\. Nada mudou\./i);

    const officeAfterCancel = await (await fetch(`${server.baseUrl}/api/office`, { headers: principalHeaders })).json();
    assert.equal(officeAfterCancel.members.find(m => m.id === targetMember.id)?.status, 'active', 'Apos cancelar, membro deve continuar ativo.');
    console.log('[OK] 3A. Botao desligar abre withReauth e cancelamento fecha sem erro fantasma nem alteracao.');

    // 3B. Clicar novamente -> preencher senha + TOTP -> conclui desligamento com 200 OK
    await offboardBtn.click();
    await page.locator('#modalBackdrop:not(.hidden)').waitFor({ state: 'visible' });
    await page.locator('#field-password').fill(principalPassword);
    await page.locator('#field-code').fill(await freshTotp(principalSecret));
    await page.locator('#modalForm footer .button.gold').click();
    await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
    await page.locator('#toastRegion').getByText('Membro desligado com segurança.').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(lastOffboardStatus, 200, 'Reenvio apos withReauth deve concluir com HTTP 200.');

    const officeAfterSuccess = await (await fetch(`${server.baseUrl}/api/office`, { headers: principalHeaders })).json();
    assert.equal(officeAfterSuccess.members.find(m => m.id === targetMember.id)?.status, 'inactive', 'Membro deve estar desligado (inactive) no servidor.');
    assert.deepEqual(pageErrors, []);
    await context.close();
    console.log('[OK] 3B. Botao desligar conclui desligamento com sucesso apos reautenticacao via withReauth.');
  } finally {
    await browser.close();
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
}

console.log('\n[PASS] Rodada 2 de seguranca (withReauth offboard UI + filtro metadata.localPath) validada.\n');
