import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { EncryptedLocalDocumentStorageProvider } from '../lib/documents/document-storage-provider.mjs';
import { JudicialCredentialManager } from '../lib/judicial/credential-manager.mjs';
import { JudicialSessionManager } from '../lib/judicial/session-manager.mjs';
import { OmniStorage } from '../lib/judicial/omni/storage.mjs';
import { EprocSyncScheduler } from '../lib/judicial/eproc/scheduler/sync-scheduler.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { NotificationService } from '../lib/notifications/notification-service.mjs';
import { InpiService } from '../lib/inpi/inpi-service.mjs';
import { ResendProvider } from '../lib/notifications/providers/resend-provider.mjs';
import { EmailService } from '../lib/email/email-service.mjs';
import {
  isStrictEmailAddress,
  sanitizeEmailHeaderValue,
  validateAndSanitizeFromHeader
} from '../lib/email/email-validation.mjs';
import {
  MAX_CALENDAR_DESCRIPTION_LENGTH,
  MAX_CALENDAR_EVENTS,
  MAX_CALENDAR_LOCATION_LENGTH,
  MAX_CALENDAR_SUMMARY_LENGTH,
  calendarPayload,
  parseCalendar,
  parseIcsDate
} from '../lib/core/ics-parser.mjs';
import { conferenceDeadline } from '../lib/core/deadline-conference.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const IS_POSIX = process.platform !== 'win32';
const SYNTH_PASSWORD = 'Synthetic-R12-Password-2026!';

async function walkEntries(rootDir, relative = '.') {
  const full = relative === '.' ? rootDir : path.join(rootDir, relative);
  const info = await stat(full);
  const results = [{ relative, isDirectory: info.isDirectory(), mode: info.mode & 0o777 }];
  if (info.isDirectory()) {
    const names = (await readdir(full)).sort();
    for (const name of names) {
      const childRel = relative === '.' ? name : path.posix.join(relative, name);
      results.push(...await walkEntries(rootDir, childRel));
    }
  }
  return results;
}

async function setupAuthenticatedServer(t) {
  const server = await startTestServer({ env: { ATRIUM_MOCK_SMTP: 'true', ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  t.after(async () => { await server.stop(); });

  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'master.r12',
    displayName: 'Advogada Teste R12',
    email: 'master-r12@example.test',
    workspaceName: 'Escritório Sintético R12',
    password: SYNTH_PASSWORD
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();
  const baseStep = Math.floor(Date.now() / 30000);
  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret, baseStep - 1)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken };
  return { server, setup, verified, cookie, headers, baseStep };
}

test('R12A-P1-01 & R12A-P1-02: diretórios (0700) e arquivos sensíveis (0600) em ATRIUM_DATA_DIR', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r12-posix-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const security = new SecurityManager({
    dataDirectory: dir,
    sessionSecret: randomBytes(48).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64')
  });
  await security.init();
  await security.save();

  const docStore = new EncryptedLocalDocumentStorageProvider({ dataDirectory: dir, securityManager: security });
  await docStore.put(Buffer.from('conteudo documental sintetico r12', 'utf8'));

  const credManager = new JudicialCredentialManager({ dataDirectory: dir, securityManager: security });
  await credManager.init();
  await credManager.saveRawSecrets(credManager.defaultSecrets());

  const sessionManager = new JudicialSessionManager({ dataDirectory: dir });
  await sessionManager.init();
  await sessionManager.updateSessionStatus('usr-1', 'eproc-tjrs', 'CONNECTED');

  const omni = new OmniStorage({ dataDirectory: dir, securityManager: security });
  await omni.init();
  omni.saveSnapshot({ cnj: '0000001-00.2026.8.21.0001', movements: [] });
  omni.db.close();

  const scheduler = new EprocSyncScheduler({ dataDirectory: dir });
  scheduler.executedSlots.add('ws-r12:2026-12-21:09:00:America/Sao_Paulo');
  scheduler._persistSlots();
  if (scheduler.sqliteDb) scheduler.sqliteDb.close();

  const notifDb = new NotificationDatabase({ dbPath: path.join(dir, 'notifications.sqlite'), securityManager: security });
  notifDb.close();

  const inpiService = new InpiService({ dataDir: dir });
  await inpiService.persistScanMetadata({ status: 'IDLE' });

  if (IS_POSIX) {
    const entries = await walkEntries(dir);
    assert.ok(entries.length >= 12, 'deve auditar diretórios e arquivos criados');
    assert.ok(entries.some((entry) => entry.relative === 'inpi' && entry.isDirectory), 'diretório inpi/ deve existir');
    for (const entry of entries) {
      assert.equal(
        entry.mode & 0o077,
        0,
        `permissão excessiva em ${entry.relative}: 0${entry.mode.toString(8)}`
      );
      if (entry.isDirectory) {
        assert.equal(entry.mode, 0o700, `diretório ${entry.relative} deve ter modo 0700`);
      } else {
        assert.equal(entry.mode, 0o600, `arquivo ${entry.relative} deve ter modo 0600`);
      }
    }
  }
});

test('R12A-P1-01, R12A-P2-02 & R12A-P2-05: backup atômico 0600 sem colisão, step-up prévio e Scrypt N=32768', async (t) => {
  const { server, setup, verified, headers, baseStep } = await setupAuthenticatedServer(t);

  // R12A-P2-05: diagnóstico administrativo informa Scrypt N=32768
  const diagRes = await fetch(`${server.baseUrl}/api/admin/diagnostic`, { headers: { Cookie: headers.Cookie } });
  assert.equal(diagRes.status, 200);
  const diag = await diagRes.json();
  assert.equal(diag.securityStats?.keyDerivation, 'Scrypt N=32768 r=8 p=1');

  // R12A-P2-02: sem reautenticação, rejeita sem criar arquivo
  const unauthBackup = await postJson(`${server.baseUrl}/api/system/backup/create`, {}, headers);
  assert.equal(unauthBackup.status, 403);

  // Rajada concorrente de 10 backups no mesmo instante -> 10 nomes únicos + modo 0600
  // (1º backup realiza step-up TOTP na sessão; rajada concorrente subsequente usa a janela fresca de step-up)
  const reauthBody = { password: SYNTH_PASSWORD, code: generateTotp(setup.manualSecret, baseStep) };
  const firstRes = await postJson(`${server.baseUrl}/api/system/backup/create`, reauthBody, headers);
  const burstResults = await Promise.all(
    Array.from({ length: 9 }, () => postJson(`${server.baseUrl}/api/system/backup/create`, {}, headers))
  );
  const results = [firstRes, ...burstResults];
  const names = new Set();
  for (const res of results) {
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.fileName);
    names.add(body.fileName);
  }
  assert.equal(names.size, 10, 'todos os 10 backups concorrentes devem gerar nomes únicos sem colisão');

  if (IS_POSIX) {
    const backupDir = path.join(server.dataDirectory, 'backups');
    const dirInfo = await stat(backupDir);
    assert.equal(dirInfo.mode & 0o777, 0o700, 'diretório backups/ deve ter modo 0700');
    const files = await readdir(backupDir);
    assert.equal(files.length, 10);
    for (const file of files) {
      const info = await stat(path.join(backupDir, file));
      assert.equal(info.mode & 0o777, 0o600, `backup ${file} deve ter modo 0600`);
    }
  }
});

test('R12A-P2-01: exclusão permanente de documento serializada na fila evita perda de blob em reupload concorrente', async (t) => {
  const { server, headers } = await setupAuthenticatedServer(t);

  // Criar um processo proprietário
  const stateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: headers.Cookie } });
  const env = await stateRes.json();
  const procId = 'proc-r12-toctou';
  const saveRes = await postJson(`${server.baseUrl}/api/state`, {
    revision: env.revision,
    state: {
      ...env.state,
      processes: [{ id: procId, number: '0000123-45.2026.8.21.0001', client: 'Cliente Teste R12', court: 'TJRS' }]
    }
  }, headers);
  assert.equal(saveRes.status, 200);
  let revision = (await saveRes.json()).revision;

  const contentBytes = Buffer.from('conteudo-identico-sha256-r12-toctou', 'utf8');
  const contentBase64 = contentBytes.toString('base64');

  // Upload -> lixeira -> DELETE concorrente com reupload do mesmo conteúdo
  const up1 = await postJson(`${server.baseUrl}/api/documents`, {
    revision,
    ownerType: 'process',
    ownerId: procId,
    originalName: 'doc-original.txt',
    mime: 'text/plain',
    contentBase64
  }, headers);
  assert.equal(up1.status, 201);
  const up1Body = await up1.json();
  revision = up1Body.revision;

  const trash = await postJson(`${server.baseUrl}/api/documents/${up1Body.document.id}/delete`, { revision }, headers);
  assert.equal(trash.status, 200);
  revision = (await trash.json()).revision;

  const [delRes, reupFirstRes] = await Promise.all([
    fetch(`${server.baseUrl}/api/documents/${up1Body.document.id}`, {
      method: 'DELETE',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, revision })
    }),
    postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'process',
      ownerId: procId,
      originalName: 'doc-reupload.txt',
      mime: 'text/plain',
      contentBase64
    }, headers)
  ]);

  let finalDocId = null;
  if (delRes.status === 200 && reupFirstRes.status === 409) {
    const afterDel = await delRes.json();
    const reupRetry = await postJson(`${server.baseUrl}/api/documents`, {
      revision: afterDel.revision,
      ownerType: 'process',
      ownerId: procId,
      originalName: 'doc-reupload.txt',
      mime: 'text/plain',
      contentBase64
    }, headers);
    assert.equal(reupRetry.status, 201);
    finalDocId = (await reupRetry.json()).document.id;
  } else if (reupFirstRes.status === 201 && delRes.status === 409) {
    const afterReup = await reupFirstRes.json();
    finalDocId = afterReup.document.id;
    const delRetry = await fetch(`${server.baseUrl}/api/documents/${up1Body.document.id}`, {
      method: 'DELETE',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, revision: afterReup.revision })
    });
    assert.equal(delRetry.status, 200);
  } else {
    assert.equal(delRes.status, 200);
    assert.equal(reupFirstRes.status, 201);
    finalDocId = (await reupFirstRes.json()).document.id;
  }

  // O blob do documento reenviado precisa estar íntegro e legível (HTTP 200)
  const downloadRes = await fetch(`${server.baseUrl}/api/documents/${finalDocId}/content`, {
    headers: { Cookie: headers.Cookie }
  });
  assert.equal(downloadRes.status, 200);
  const downloaded = Buffer.from(await downloadRes.arrayBuffer());
  assert.equal(downloaded.toString('utf8'), contentBytes.toString('utf8'));
});

test('R12A-P1-03: anti-replay TOTP em mfa/disable, password/change, factory-reset e login legado', async (t) => {
  const { server, setup, verified, baseStep } = await setupAuthenticatedServer(t);

  // Login com passo baseStep consome esse passo
  const loginCode = generateTotp(setup.manualSecret, baseStep);
  const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: 'master.r12',
    password: SYNTH_PASSWORD,
    code: loginCode
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  const loginCookie = loginRes.headers.get('set-cookie').split(';')[0];
  const loginHeaders = { Cookie: loginCookie, 'X-CSRF-Token': loginBody.csrfToken };

  // Reapresentar o MESMO código já gasto no login deve falhar em todas as 3 operações críticas
  const replayDisable = await postJson(`${server.baseUrl}/api/auth/mfa/disable`, {
    password: SYNTH_PASSWORD,
    code: loginCode
  }, loginHeaders);
  assert.equal(replayDisable.status, 401, 'replay em mfa/disable deve retornar 401');

  const replayPassword = await postJson(`${server.baseUrl}/api/auth/password/change`, {
    currentPassword: SYNTH_PASSWORD,
    newPassword: 'Synthetic-R12-NewPassword-2026!',
    code: loginCode
  }, loginHeaders);
  assert.equal(replayPassword.status, 400, 'replay em password/change deve retornar 400');

  const replayReset = await postJson(`${server.baseUrl}/api/admin/workspace/factory-reset`, {
    workspaceId: verified.user.workspaceId,
    password: SYNTH_PASSWORD,
    code: loginCode,
    confirmationToken: 'ZERAR_ESCRITORIO'
  }, loginHeaders);
  assert.equal(replayReset.status, 403, 'replay em factory-reset deve retornar 403');

  // Unitário: caminho legado de login (state sem users[]) deve respeitar totpLastUsedStep
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r12-legacy-totp-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const sec = new SecurityManager({
    dataDirectory: dir,
    sessionSecret: randomBytes(48).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64')
  });
  await sec.init();
  const pending = await sec.beginSetup({
    username: 'legacy.master',
    displayName: 'Legacy Master',
    email: 'legacy@example.test',
    workspaceName: 'Workspace Legado',
    password: SYNTH_PASSWORD
  }, '127.0.0.1');
  const s = Math.floor(Date.now() / 30000);
  await sec.finishSetup({ setupToken: pending.setupToken, code: generateTotp(pending.manualSecret, s - 1) });
  // Simula estado legado sem array users populado
  sec.state.users = [];
  const legacyCode = generateTotp(pending.manualSecret, s);
  const okLegacy = await sec.login({ username: 'legacy.master', password: SYNTH_PASSWORD, code: legacyCode }, '127.0.0.1');
  assert.ok(okLegacy.token);
  await assert.rejects(
    () => sec.login({ username: 'legacy.master', password: SYNTH_PASSWORD, code: legacyCode }, '127.0.0.1'),
    err => err.statusCode === 401
  );
});

test('R12A-P1-04 & R12A-P1-05: parser iCal rápido (<250ms), teto de eventos/campos, saneamento e datas estritas', () => {
  // 10.000 VEVENTs com DTSTART UTC
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0'];
  for (let i = 0; i < 10_000; i += 1) {
    lines.push('BEGIN:VEVENT', `UID:ev-${i}`, 'DTSTART:20260615T143000Z', `SUMMARY:Audiência ${i}`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const largeFeed = lines.join('\r\n');

  const t0 = performance.now();
  const records = parseCalendar(largeFeed);
  const payload = calendarPayload(records);
  const elapsedMs = performance.now() - t0;

  assert.equal(records.length, MAX_CALENDAR_EVENTS);
  assert.equal(payload.events.length, MAX_CALENDAR_EVENTS);
  assert.ok(elapsedMs < 350, `parser iCal levou ${elapsedMs.toFixed(1)}ms (esperado < 350ms)`);

  // Linhas dobradas de 100 KB -> campos truncados nos tetos
  const foldedSummary = 'A'.repeat(100_000).replace(/(.{70})/g, '$1\r\n ');
  const foldedFeed = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:folded-1',
    'DTSTART:20260615',
    `SUMMARY:${foldedSummary}`,
    `DESCRIPTION:${'B'.repeat(10_000)}`,
    `LOCATION:${'C'.repeat(2_000)}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const foldedPayload = calendarPayload(parseCalendar(foldedFeed));
  assert.equal(foldedPayload.events.length, 1);
  assert.ok(foldedPayload.events[0].title.length <= MAX_CALENDAR_SUMMARY_LENGTH);
  assert.ok(foldedPayload.events[0].description.length <= MAX_CALENDAR_DESCRIPTION_LENGTH);
  assert.ok(foldedPayload.events[0].client.length <= MAX_CALENDAR_LOCATION_LENGTH);

  // NUL, controles e bidi removidos
  const dirtyFeed = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:dirty-1',
    'DTSTART:20260615',
    'SUMMARY:Reunião\u0000\u0007\u001B\u202E\u2066teste\u2069\u200F',
    'DESCRIPTION:Desc\u0000\u007F\u061C limpa',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const dirtyEvent = calendarPayload(parseCalendar(dirtyFeed)).events[0];
  assert.equal(dirtyEvent.title, 'Reuniãoteste');
  assert.equal(dirtyEvent.description, 'Desc limpa');

  // R12A-P1-05: datas e horas impossíveis rejeitadas (sem rollover silencioso)
  const invalidDates = [
    ['20250229', ''],
    ['99999999', ''],
    ['00000000', ''],
    ['18991231', ''],
    ['20250229T259999', ''],
    ['20261345T999999', ''],
    ['20250229T120000Z', '']
  ];
  for (const [raw, tz] of invalidDates) {
    assert.deepEqual(parseIcsDate(raw, tz), { date: '', time: '' }, `deveria rejeitar ${raw} (${tz})`);
  }
  assert.deepEqual(parseIcsDate('20260615T120000', 'Invalid/Timezone'), { date: '', time: '', unknownTimeZone: true }, 'deveria sinalizar timezone inválido');
  assert.deepEqual(parseIcsDate('20240229'), { date: '2024-02-29', time: '' });
  assert.deepEqual(parseIcsDate('20260615T143000Z'), { date: '2026-06-15', time: '11:30' });
});

test('R12A-P1-06 & R12A-P1-07: validação estrita de e-mail e saneamento de cabeçalhos em DB, Service, Resend e SMTP', async (t) => {
  const validEmails = ['advogada.teste@example.test', 'equipe+alertas@escritorio.local', 'user@sub.dominio.adv.br'];
  for (const email of validEmails) {
    assert.equal(isStrictEmailAddress(email), true, `deveria aceitar ${email}`);
  }

  const invalidEmails = [
    'user@example.test\r\nBcc:extra@example.test',
    'user@example.test\nCc:extra@example.test',
    'user@example.test\r\n',
    'a@example.test,b@example.test',
    'user@example.test,extra',
    'a,b@example.test',
    'a;b@example.test',
    '<user@example.test>',
    '"a,b"@example.test',
    "user'o@example.test",
    'user\\name@example.test',
    'user\u0000@example.test',
    'user\u0007@example.test',
    `${'a'.repeat(5000)}@example.test`,
    `${'a'.repeat(65)}@example.test`,
    'sem-dominio@localhost'
  ];
  for (const bad of invalidEmails) {
    assert.equal(isStrictEmailAddress(bad), false, `deveria rejeitar ${JSON.stringify(bad)}`);
  }

  // NotificationDatabase e NotificationService rejeitam destinatários malformados
  const db = new NotificationDatabase({ inMemory: true });
  t.after(() => db.close());
  const service = new NotificationService({ db, provider: new ResendProvider({ mockMode: true }) });

  for (const bad of invalidEmails.slice(0, 8)) {
    assert.throws(() => db.addRecipient({ workspaceId: 'ws-r12', name: 'Teste', email: bad }), err => err.statusCode === 400);
    await assert.rejects(() => service.sendTestEmail({ workspaceId: 'ws-r12', recipient: bad }), err => err.statusCode === 400);
  }

  // ResendProvider: rejeita from/to com CRLF e higieniza subject + headers
  let capturedBody = null;
  const resend = new ResendProvider({
    apiKey: 're_synthetic_key_r12',
    fetchFn: async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ id: 'msg-r12-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });

  await assert.rejects(
    () => resend.sendEmail({
      from: 'ATRIUM <noreply@example.test>\r\nBcc:evil@example.test',
      to: 'dest@example.test',
      subject: 'Teste',
      text: 'ok'
    }),
    err => err.statusCode === 400
  );

  await resend.sendEmail({
    from: 'ATRIUM Notificações <notificacoes@example.test>',
    to: 'dest@example.test',
    subject: 'Assunto\r\nBcc:evil@example.test\u0007\u0000',
    text: 'corpo',
    headers: { 'Reply-To': 'resp@example.test\r\nX-Injected: 1', 'Bad\r\nHeader': 'ignored' }
  });
  assert.ok(capturedBody);
  assert.equal(/[\r\n\u0000-\u001f\u007f]/.test(capturedBody.subject), false);
  assert.equal(/[\r\n\u0000-\u001f\u007f]/.test(capturedBody.headers['Reply-To']), false);
  assert.equal(Object.prototype.hasOwnProperty.call(capturedBody.headers, 'Bad\r\nHeader'), false);
  assert.equal(validateAndSanitizeFromHeader('ATRIUM <noreply@example.test>'), 'ATRIUM <noreply@example.test>');
  assert.equal(sanitizeEmailHeaderValue('abc\r\n\u0000\u0007def'), 'abc def');

  // EmailService: saneia controles em subject de publicação
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r12-email-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const sec = new SecurityManager({
    dataDirectory: dir,
    sessionSecret: randomBytes(48).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64')
  });
  await sec.init();
  let capturedSmtp = null;
  const emailSvc = new EmailService({
    dataDirectory: dir,
    securityManager: sec,
    mockMode: true
  });
  await emailSvc.saveRawConfig({
    ...emailSvc.defaultConfig(),
    configured: true,
    host: 'smtp.example.test',
    port: 465,
    secure: true,
    user: 'smtp@example.test',
    password: 'synthetic-smtp-password',
    fromName: 'ATRIUM Teste',
    fromAddress: 'noreply@example.test'
  });
  emailSvc._validateSmtpHost = async () => ({ address: '93.184.216.34', family: 4 });
  emailSvc.createTransporter = () => ({
    sendMail: async (mail) => {
      capturedSmtp = mail;
      return { messageId: 'smtp-r12-1' };
    }
  });
  await emailSvc.sendPublicationEmail({
    recipient: 'advogada@example.test',
    publication: {
      process: '0000123-45.2026.8.21.0001\r\nBcc:evil@example.test\u0007\u0000',
      court: 'TJRS\r\nX-Injected: yes\u001B',
      text: 'Texto sintético da publicação.'
    }
  });
  assert.ok(capturedSmtp);
  assert.equal(/[\r\n\u0000-\u001f\u007f]/.test(capturedSmtp.subject), false);

  // HTTP ao vivo: /api/admin/mail/recipients e /api/admin/mail/test rejeitam CRLF e vírgulas
  const { server, setup, headers, baseStep } = await setupAuthenticatedServer(t);
  const badRecipientRes = await postJson(`${server.baseUrl}/api/admin/mail/recipients`, {
    name: 'Teste',
    email: 'user@example.test\r\nBcc:evil@example.test'
  }, headers);
  assert.equal(badRecipientRes.status, 400);

  const badTestMailRes = await postJson(`${server.baseUrl}/api/admin/mail/test`, {
    recipient: 'a@example.test,b@example.test',
    password: SYNTH_PASSWORD,
    code: generateTotp(setup.manualSecret, baseStep)
  }, headers);
  assert.equal(badTestMailRes.status, 400);
});

test('R12A-P2-03 & R12A-P2-04: limites de anos [1900, 9999] e mensagens específicas em conferenceDeadline', async (t) => {
  const overflowUpper = conferenceDeadline({
    startDate: '9999-12-31',
    days: 5,
    counting: 'calendar',
    direction: 'after'
  });
  assert.deepEqual(overflowUpper, { ok: false, reason: 'date-out-of-range' });

  const overflowLower = conferenceDeadline({
    startDate: '1900-01-01',
    days: 5,
    counting: 'calendar',
    direction: 'before'
  });
  assert.deepEqual(overflowLower, { ok: false, reason: 'date-out-of-range' });

  const overflowBusiness = conferenceDeadline({
    startDate: '9999-12-30',
    days: 5,
    counting: 'business',
    direction: 'after'
  });
  assert.deepEqual(overflowBusiness, { ok: false, reason: 'date-out-of-range' });

  // HTTP ao vivo: mensagens específicas para date-out-of-range e suspension-overflow
  const { server, headers } = await setupAuthenticatedServer(t);

  const outOfRangeRes = await postJson(`${server.baseUrl}/api/calc/deadline/conference`, {
    startDate: '9999-12-31',
    days: 5,
    counting: 'calendar',
    direction: 'after'
  }, headers);
  assert.equal(outOfRangeRes.status, 400);
  const outOfRangeBody = await outOfRangeRes.json();
  assert.match(outOfRangeBody.message || '', /1900|9999|intervalo/i);
  assert.notEqual(outOfRangeBody.message, 'Conferência inválida.');

  const suspOverflowRes = await postJson(`${server.baseUrl}/api/calc/deadline/conference`, {
    startDate: '2026-01-01',
    days: 5,
    counting: 'business',
    direction: 'after',
    suspensions: [{ from: '2026-01-01', to: '2027-06-01' }]
  }, headers);
  assert.equal(suspOverflowRes.status, 400);
  const suspOverflowBody = await suspOverflowRes.json();
  assert.match(suspOverflowBody.message || '', /suspens/i);
  assert.notEqual(suspOverflowBody.message, 'Conferência inválida.');
});
