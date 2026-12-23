import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';
import { SecurityManager } from '../lib/security.mjs';
import { parseCalendar, calendarPayload, unescapeIcs } from '../lib/core/ics-parser.mjs';
import { conferenceDeadline, DEADLINE_CONFERENCE_MAX_STEPS } from '../lib/core/deadline-conference.mjs';
import { detectDocumentContent } from '../lib/documents/document-intelligence.mjs';

const TEST_PASSWORD = 'Senha-R20-Hardening-2026!';

async function setupMaster(baseUrl, { username = 'admin.r20', workspaceName = 'Escritório Alfa R20' } = {}) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Advogada Teste R20',
    email: `${username}@example.test`,
    oab: '000000',
    oabUf: 'RS',
    password: TEST_PASSWORD,
    workspaceName
  });
  assert.equal(setupRes.status, 200, `Setup de ${username} deve responder 200.`);
  const setup = await setupRes.json();

  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  assert.equal(verifyRes.status, 200, `Verificação MFA de ${username} deve responder 200.`);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  let workspaceId = verified.workspace?.id || verified.user?.workspaceId || '';
  if (!workspaceId) {
    const sessRes = await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: cookie } });
    if (sessRes.ok) {
      const sess = await sessRes.json();
      workspaceId = sess.workspace?.id || sess.user?.workspaceId || sess.workspaceId || '';
    }
  }
  let steppedUp = false;
  return {
    cookie,
    csrf: verified.csrfToken,
    secret: setup.manualSecret,
    workspaceId,
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': verified.csrfToken },
    stepUp: async () => {
      if (steppedUp) return {};
      steppedUp = true;
      return { password: TEST_PASSWORD, code: await freshTotp(setup.manualSecret) };
    }
  };
}

async function registerWorkspaceMaster(baseUrl, { username = 'admin.beta.r20', workspaceName = 'Escritório Beta R20' } = {}) {
  const regRes = await postJson(`${baseUrl}/api/auth/workspaces/register`, {
    username,
    displayName: 'Advogado Teste Beta R20',
    email: `${username}@example.test`,
    workspaceName,
    password: TEST_PASSWORD
  });
  assert.equal(regRes.status, 200, `Registro de workspace ${workspaceName} deve responder 200.`);
  const reg = await regRes.json();

  const verifyRes = await postJson(`${baseUrl}/api/auth/workspaces/register/verify`, {
    setupToken: reg.setupToken,
    code: await freshTotp(reg.manualSecret)
  });
  assert.equal(verifyRes.status, 200, `Verificação MFA do workspace ${workspaceName} deve responder 200.`);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  let workspaceId = verified.workspace?.id || verified.user?.workspaceId || '';
  if (!workspaceId) {
    const sessRes = await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: cookie } });
    if (sessRes.ok) {
      const sess = await sessRes.json();
      workspaceId = sess.workspace?.id || sess.user?.workspaceId || sess.workspaceId || '';
    }
  }
  let steppedUp = false;
  return {
    cookie,
    csrf: verified.csrfToken,
    secret: reg.manualSecret,
    workspaceId,
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': verified.csrfToken },
    stepUp: async () => {
      if (steppedUp) return {};
      steppedUp = true;
      return { password: TEST_PASSWORD, code: await freshTotp(reg.manualSecret) };
    }
  };
}

async function createOfficeMember(baseUrl, master, { username, displayName, officeRoleId = 'associate' }) {
  const regRes = await postJson(`${baseUrl}/api/auth/register`, {
    username,
    displayName,
    email: `${username}@example.test`,
    password: TEST_PASSWORD
  }, master.headers);
  assert.equal(regRes.status, 200, `Cadastro do membro ${username} deve responder 200.`);
  const reg = await regRes.json();

  const verifyRes = await postJson(`${baseUrl}/api/auth/register/verify`, {
    setupToken: reg.setupToken,
    code: await freshTotp(reg.manualSecret)
  });
  assert.equal(verifyRes.status, 200, `Verificação MFA do membro ${username} deve responder 200.`);

  const usersRes = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } });
  assert.equal(usersRes.status, 200);
  const { users } = await usersRes.json();
  const member = users.find(item => item.username === username);
  assert.ok(member, `Membro ${username} deve existir na lista.`);

  const approveRes = await postJson(`${baseUrl}/api/auth/users/manage`, {
    userId: member.id,
    status: 'active',
    ...(await master.stepUp())
  }, master.headers);
  assert.equal(approveRes.status, 200, `Ativação do membro ${username} deve responder 200.`);

  if (officeRoleId) {
    const roleRes = await fetch(`${baseUrl}/api/office/members/${encodeURIComponent(member.id)}`, {
      method: 'PATCH',
      headers: master.headers,
      body: JSON.stringify({ officeRoleId, ...(await master.stepUp()) })
    });
    assert.equal(roleRes.status, 200, `Atribuição do papel ${officeRoleId} para ${username} deve responder 200.`);
  }

  const loginRes = await postJson(`${baseUrl}/api/auth/login`, {
    username,
    password: TEST_PASSWORD,
    code: await freshTotp(reg.manualSecret)
  });
  assert.equal(loginRes.status, 200, `Login do membro ${username} deve responder 200.`);
  const login = await loginRes.json();
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  return {
    cookie,
    csrf: login.csrfToken,
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': login.csrfToken }
  };
}

function rawHttpRequest(baseUrl, { method = 'GET', path: reqPath = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: reqPath,
        method,
        headers: {
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
          ...headers
        }
      },
      res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: raw }));
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('R20A-P2-01, P2-02, P2-03 e P3-02: parser ICS (VALARM, TZID entre aspas/Windows, unescape passagem única, CR/NL e DTEND)', () => {
  // P2-03: unescapeIcs em passagem única não corrompe \\n
  const unescaped = unescapeIcs('Pasta C:\\\\novo\\\\arquivo\\,teste\\;fim\\nSegunda linha');
  assert.equal(unescaped, 'Pasta C:\\novo\\arquivo,teste;fim\nSegunda linha');
  assert.equal(unescaped.includes('C:\\\novo'), false, 'Sequência \\\\n não deve virar contrabarra + quebra de linha.');

  // P2-01 + P2-02 + P2-03 + P3-02 em um conjunto ICS sintético
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:uid-valarm-1\\ninjected\rFAKE:LINE',
    'DTSTART;TZID="America/Sao_Paulo":20260610T103000',
    'DTEND;TZID="America/Sao_Paulo":20260610T114500',
    'SUMMARY:Audiência Instrução 5001234-56.2025.8.21.0001\\nSala 2\rEXTRA',
    'DESCRIPTION:Processo 5001234-56.2025.8.21.0001\\nPasta C:\\\\novo',
    'LOCATION:Fórum Central\\n3º Andar\rBLOCO',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'SUMMARY:Alarm notification',
    'DESCRIPTION:This is an event reminder',
    'TRIGGER:-PT15M',
    'END:VALARM',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:uid-windows-tz',
    'DTSTART;TZID=E. South America Standard Time:20260611T140000',
    'DTEND;TZID=E. South America Standard Time:20260611T150000',
    'SUMMARY:Reunião Outlook Brasil',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:uid-manaus-tz',
    'DTSTART;TZID="SA Western Standard Time":20260612T100000',
    'SUMMARY:Audiência Manaus',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:uid-unknown-tz',
    'DTSTART;TZID="Mars/Olympus_Mons":20260613T100000',
    'SUMMARY:Evento Fuso Inválido',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const records = parseCalendar(ics);
  assert.equal(records.length, 4, 'Todos os 4 VEVENTs devem ser lidos.');
  assert.equal(records[0].DTSTARTParams?.TZID, 'America/Sao_Paulo', 'Aspas em TZID devem ser removidas.');

  const payload = calendarPayload(records);
  assert.equal(payload.events.length, 3, 'Os 3 eventos com fuso válido devem ser importados.');
  assert.equal(payload.skippedUnknownTimeZone, 1, 'Evento com fuso desconhecido deve ser contabilizado.');

  const ev1 = payload.events[0];
  assert.equal(ev1.date, '2026-06-10');
  assert.equal(ev1.time, '10:30');
  assert.equal(ev1.endDate, '2026-06-10', 'DTEND deve preencher endDate.');
  assert.equal(ev1.endTime, '11:45', 'DTEND deve preencher endTime.');
  assert.equal(ev1.process, '5001234-56.2025.8.21.0001', 'VALARM não pode sobrescrever SUMMARY/DESCRIPTION nem impedir extração CNJ.');
  assert.doesNotMatch(ev1.title, /Alarm notification/, 'SUMMARY de VALARM deve ser ignorado.');
  assert.doesNotMatch(ev1.description, /This is an event reminder/, 'DESCRIPTION de VALARM deve ser ignorada.');
  assert.equal(/[\r\n]/.test(ev1.externalId), false, 'externalId não pode conter CR/LF.');
  assert.equal(/[\r\n]/.test(ev1.title), false, 'title não pode conter CR/LF.');
  assert.equal(/[\r\n]/.test(ev1.client), false, 'client/location não pode conter CR/LF.');
  assert.match(ev1.description, /C:\\novo/, 'Contrabarra literal seguida de n deve sobreviver em DESCRIPTION.');

  const ev2 = payload.events[1];
  assert.equal(ev2.date, '2026-06-11');
  assert.equal(ev2.time, '14:00');
  assert.equal(ev2.endDate, '2026-06-11');
  assert.equal(ev2.endTime, '15:00');

  const ev3 = payload.events[2];
  assert.equal(ev3.date, '2026-06-12');
  assert.equal(ev3.time, '11:00', '10:00 em Manaus (UTC-4) equivale a 11:00 em Brasília (UTC-3).');
});

test('R20A-P2-04 e P3-01: conferenceDeadline (calendar vs suspensionsApplied + steps com proposedDate e stepsTruncated)', () => {
  const calendarWithRecess = conferenceDeadline({
    startDate: '2026-12-18',
    days: 15,
    counting: 'calendar',
    direction: 'after',
    suspensions: [{ from: '2026-12-20', to: '2027-01-20' }]
  });
  assert.equal(calendarWithRecess.ok, true);
  assert.equal(calendarWithRecess.rawDate, '2027-01-02');
  assert.equal(calendarWithRecess.proposedDate, '2027-01-21', 'Vencimento em sábado/recesso prorroga para o primeiro dia útil seguinte (CPC art. 224 §1º).');
  assert.equal(calendarWithRecess.prorrogated, true);
  assert.equal(calendarWithRecess.suspensionsApplied, 0, 'Modo calendar não aplica suspensões na contagem e deve reportar 0.');
  assert.match(String(calendarWithRecess.warning || ''), /dias corridos/i, 'Deve informar aviso claro quando suspensões forem enviadas em dias corridos.');
  assert.equal(calendarWithRecess.stepsTruncated, false);

  const businessWithRecess = conferenceDeadline({
    startDate: '2026-12-18',
    days: 15,
    counting: 'business',
    direction: 'after',
    suspensions: [{ from: '2026-12-20', to: '2027-01-20' }]
  });
  assert.equal(businessWithRecess.ok, true);
  assert.equal(businessWithRecess.suspensionsApplied, 32);
  assert.equal(businessWithRecess.warning, undefined);

  // P3-01: days > 90 retorna os últimos 90 passos incluindo proposedDate
  const longDeadline = conferenceDeadline({
    startDate: '2026-01-05',
    days: 120,
    counting: 'business',
    direction: 'after'
  });
  assert.equal(longDeadline.ok, true);
  assert.equal(longDeadline.steps.length, DEADLINE_CONFERENCE_MAX_STEPS);
  assert.equal(longDeadline.steps.at(-1), longDeadline.proposedDate, 'Último passo retornado deve ser exatamente proposedDate.');
  assert.equal(longDeadline.stepsTruncated, true);
});

test('R20A-P3-04: looksLikeActiveText inspeciona além de 65.536 bytes em texto UTF-8', () => {
  const paddedPayload = Buffer.from(`${' '.repeat(70_000)}<svg onload="alert(1)"></svg>`, 'utf8');
  assert.throws(
    () => detectDocumentContent(paddedPayload, { mime: 'text/plain', name: 'padded.txt' }),
    err => err?.statusCode === 415,
    'Arquivo .txt com payload SVG após 66 KB de padding deve ser rejeitado com HTTP 415.'
  );

  const safePlainText = Buffer.from(`${'Texto jurídico sintético seguro.\n'.repeat(3000)}`, 'utf8');
  const detected = detectDocumentContent(safePlainText, { mime: 'text/plain', name: 'seguro.txt' });
  assert.equal(detected.kind, 'text');
});

test('R20A-P1-01, P1-02, P2-05, P2-06 e P3-03: hardening HTTP multi-tenant, backup AAD, calendarUrl, officeLogo, Google redirect_uri e limpeza de agenda', async () => {
  const server = await startTestServer({
    env: {
      ATRIUM_MOCK_SMTP: 'true',
      GOOGLE_CALENDAR_CLIENT_ID: 'client-id-sintetico-r20',
      GOOGLE_CALENDAR_CLIENT_SECRET: 'client-secret-sintetico-r20',
      GOOGLE_CALENDAR_REDIRECT_URI: '',
      ATRIUM_BASE_URL: '',
      ATRIUM_APP_URL: '',
      ATRIUM_ALLOW_INSECURE_TEST_ENV: 'false'
    }
  });

  try {
    const adminA = await setupMaster(server.baseUrl, { username: 'admin.alfa.r20', workspaceName: 'Escritório Alfa R20' });
    const adminB = await registerWorkspaceMaster(server.baseUrl, { username: 'admin.beta.r20', workspaceName: 'Escritório Beta R20' });
    const associateA = await createOfficeMember(server.baseUrl, adminA, {
      username: 'assoc.alfa.r20',
      displayName: 'Advogada Associada R20',
      officeRoleId: 'associate'
    });
    const secretaryA = await createOfficeMember(server.baseUrl, adminA, {
      username: 'sec.alfa.r20',
      displayName: 'Secretaria Teste R20',
      officeRoleId: 'secretary'
    });

    // --- R20A-P1-01: Backup cross-tenant com AAD + __backupWorkspaceId ---
    const stateARes = await fetch(`${server.baseUrl}/api/state`, { headers: adminA.headers });
    const stateAEnv = await stateARes.json();
    const nextStateA = structuredClone(stateAEnv.state || {
      settings: {},
      contacts: [],
      processes: [],
      tasks: [],
      intimations: [],
      agenda: [],
      audit: [],
      terms: [],
      sources: [],
      leads: [],
      financial: [],
      customPrompts: [],
      customLinks: [],
      configuration: {}
    });
    nextStateA.settings = { ...nextStateA.settings, officeName: 'Escritório Alfa Confidencial R20' };
    nextStateA.contacts = [{ id: 'ct-alfa-1', name: 'Cliente Alfa Confidencial', notes: 'ALFA_SECRET_777' }];
    const saveARes = await postJson(`${server.baseUrl}/api/state`, { state: nextStateA, revision: stateAEnv.revision }, adminA.headers);
    assert.equal(saveARes.status, 200);

    const backupARes = await postJson(`${server.baseUrl}/api/system/backup/create`, await adminA.stepUp(), adminA.headers);
    assert.equal(backupARes.status, 200);
    const { backupData: backupA } = await backupARes.json();
    assert.equal(backupA.workspaceId, adminA.workspaceId);

    // Tentativa direta em officeB -> 400
    const directBRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
      backupData: backupA,
      ...(await adminB.stepUp())
    }, adminB.headers);
    assert.equal(directBRes.status, 400, 'Restore direto de backup de officeA em officeB deve falhar com 400.');

    // Tentativa com workspaceId externo adulterado para officeB -> 400 (AAD GCM impede descriptografia)
    const tamperedBackup = { ...backupA, workspaceId: adminB.workspaceId };
    const tamperedBRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
      backupData: tamperedBackup,
      ...(await adminB.stepUp())
    }, adminB.headers);
    assert.equal(tamperedBRes.status, 400, 'Backup com workspaceId adulterado deve ser rejeitado com HTTP 400.');

    // Tentativa com AAD de officeB mas __backupWorkspaceId interno divergente (officeA) -> 400
    const cryptoManager = new SecurityManager({
      dataDirectory: server.dataDirectory,
      sessionSecret: server.sessionSecret,
      encryptionKey: server.encryptionKey,
      secureCookies: false
    });
    await cryptoManager.init();
    const forgedPlain = JSON.stringify({ ...nextStateA, __backupWorkspaceId: adminA.workspaceId });
    const forgedBackup = {
      ...backupA,
      workspaceId: adminB.workspaceId,
      encryptedState: cryptoManager.encrypt(forgedPlain, { aad: Buffer.from(`atrium-backup-v2:${adminB.workspaceId}`, 'utf8') }),
      checksum: createHash('sha256').update(forgedPlain).digest('hex')
    };
    const forgedBRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
      backupData: forgedBackup,
      ...(await adminB.stepUp())
    }, adminB.headers);
    assert.equal(forgedBRes.status, 400, 'Backup com __backupWorkspaceId divergente deve ser rejeitado com HTTP 400.');

    // Confirmar que officeB continua intacto e não contém dados de officeA
    const stateBCheck = await (await fetch(`${server.baseUrl}/api/state`, { headers: adminB.headers })).json();
    assert.equal(JSON.stringify(stateBCheck).includes('ALFA_SECRET_777'), false, 'officeB não pode ler segredos de officeA.');

    // Restaurar backup autêntico no próprio officeA continua funcionando (HTTP 200)
    const legitRestoreARes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
      backupData: backupA,
      ...(await adminA.stepUp())
    }, adminA.headers);
    assert.equal(legitRestoreARes.status, 200, 'Restore legítimo no mesmo workspace deve continuar funcionando.');

    // --- R20A-P1-02: Bypass de calendarUrl via POST /api/state e vazamento em GET /api/state ---
    const currentAEnv = await (await fetch(`${server.baseUrl}/api/state`, { headers: adminA.headers })).json();
    const bypassState = structuredClone(currentAEnv.state);
    bypassState.settings = {
      ...bypassState.settings,
      calendarUrl: 'http://127.0.0.1:9999/internal',
      externalCalendarUrl: 'javascript:alert(1)'
    };
    const bypassRes = await postJson(`${server.baseUrl}/api/state`, { state: bypassState, revision: currentAEnv.revision }, adminA.headers);
    assert.equal(bypassRes.status, 200);
    const afterBypassA = await (await fetch(`${server.baseUrl}/api/state`, { headers: adminA.headers })).json();
    assert.equal(afterBypassA.state.settings.calendarUrl || '', '', 'POST /api/state não pode persistir calendarUrl arbitrária.');
    assert.equal(afterBypassA.state.settings.externalCalendarUrl || '', '', 'POST /api/state não pode persistir externalCalendarUrl arbitrária.');

    // Restaurar estado oficial com uma calendarUrl secreta para validar projeção RBAC em GET /api/state
    const secretCalUrl = 'https://calendar.example.test/ical/office/private-SECRET_ICAL_TOKEN_999/basic.ics';
    const stateWithSecretCal = structuredClone(afterBypassA.state);
    stateWithSecretCal.settings = {
      ...stateWithSecretCal.settings,
      calendarUrl: secretCalUrl,
      externalCalendarUrl: secretCalUrl,
      calendarConfigured: true
    };
    const calPlain = JSON.stringify({ ...stateWithSecretCal, __backupWorkspaceId: adminA.workspaceId });
    const calBackup = {
      format: 'atrium-encrypted-backup-v1',
      createdAt: new Date().toISOString(),
      createdBy: 'test-r20',
      appVersion: '3.6.0',
      workspaceId: adminA.workspaceId,
      encryptedState: cryptoManager.encrypt(calPlain, { aad: Buffer.from(`atrium-backup-v1:${adminA.workspaceId}`, 'utf8') }),
      checksum: createHash('sha256').update(calPlain).digest('hex')
    };
    const restoreCalRes = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
      backupData: calBackup,
      ...(await adminA.stepUp())
    }, adminA.headers);
    assert.equal(restoreCalRes.status, 200);

    const adminView = await (await fetch(`${server.baseUrl}/api/state`, { headers: adminA.headers })).json();
    assert.equal(adminView.state.settings.calendarUrl, secretCalUrl, 'Admin continua vendo calendarUrl.');
    assert.equal(adminView.state.settings.calendarConfigured, true);

    const assocView = await (await fetch(`${server.baseUrl}/api/state`, { headers: associateA.headers })).json();
    assert.equal(assocView.state.settings.calendarUrl, undefined, 'Associado não pode receber calendarUrl secreta em GET /api/state.');
    assert.equal(assocView.state.settings.externalCalendarUrl, undefined, 'Associado não pode receber externalCalendarUrl secreta.');
    assert.equal(assocView.state.settings.calendarConfigured, true, 'Associado recebe apenas o indicador booleano calendarConfigured.');

    const secView = await (await fetch(`${server.baseUrl}/api/state`, { headers: secretaryA.headers })).json();
    assert.equal(secView.state.settings.calendarUrl, undefined, 'Secretaria não pode receber calendarUrl secreta em GET /api/state.');
    assert.equal(secView.state.settings.externalCalendarUrl, undefined, 'Secretaria não pode receber externalCalendarUrl secreta.');
    assert.equal(secView.state.settings.calendarConfigured, true);

    // --- R20A-P2-05: Validação backend de settings.officeLogo ---
    const logoStateEnv = await (await fetch(`${server.baseUrl}/api/state`, { headers: adminA.headers })).json();
    const invalidLogos = [
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIj48L3N2Zz4=',
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      `data:image/png;base64,${'A'.repeat(1_500_000)}`
    ];
    for (const badLogo of invalidLogos) {
      const candidate = structuredClone(logoStateEnv.state);
      candidate.settings = { ...candidate.settings, officeLogo: badLogo };
      const badRes = await postJson(`${server.baseUrl}/api/state`, { state: candidate, revision: logoStateEnv.revision }, adminA.headers);
      assert.equal(badRes.status, 400, `officeLogo inválido (${badLogo.slice(0, 32)}) deve ser rejeitado com HTTP 400.`);
    }

    const validLogoState = structuredClone(logoStateEnv.state);
    validLogoState.settings = { ...validLogoState.settings, officeLogo: 'data:image/png;base64,iVBORw0KGgo=' };
    const goodLogoRes = await postJson(`${server.baseUrl}/api/state`, { state: validLogoState, revision: logoStateEnv.revision }, adminA.headers);
    assert.equal(goodLogoRes.status, 200, 'officeLogo PNG base64 válido deve ser aceito.');

    // --- R20A-P2-06: redirect_uri do Google Agenda não confia em Host arbitrário ---
    // O Host externo é barrado antes da rota (R30B). O nome `localhost` é aceito e, ainda
    // assim, não pode aparecer no redirect_uri, que vem só do endereço de bind.
    const connectWithHost = Host => rawHttpRequest(server.baseUrl, {
      method: 'POST',
      path: '/api/google-calendar/connect',
      headers: {
        Host,
        Cookie: adminA.cookie,
        'Content-Type': 'application/json',
        'X-CSRF-Token': adminA.csrf
      },
      body: '{}'
    });
    assert.equal((await connectWithHost('attacker.example.test')).status, 403, 'Host externo deve ser recusado.');
    const gcalRaw = await connectWithHost('localhost:1');
    assert.equal(gcalRaw.status, 200, `POST /api/google-calendar/connect deve responder 200 (recebido ${gcalRaw.status}: ${gcalRaw.body}).`);
    const gcalPayload = JSON.parse(gcalRaw.body);
    assert.equal(String(gcalPayload.authorizationUrl || '').includes('localhost'), false, 'redirect_uri não pode usar Host arbitrário.');
    const authUrl = new URL(gcalPayload.authorizationUrl);
    const redirectUri = authUrl.searchParams.get('redirect_uri') || '';
    assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/api\/google-calendar\/callback$/, 'redirect_uri deve usar o endereço real de bind do servidor.');

    // --- R20A-P3-03: POST /api/calendar/configure com calendarUrl === '' remove external-calendar:* do runtime ---
    const runtimeFile = path.join(server.dataDirectory, 'runtime.json');
    const seededRuntime = {
      events: [
        { id: 'external-calendar:evt-1', externalId: 'external-calendar:evt-1', title: 'Evento Externo Antigo', date: '2026-06-10', source: 'Agenda externa' },
        { id: 'internal-evt-1', title: 'Evento Interno Preservado', date: '2026-06-11', source: 'Interna' }
      ],
      tasks: [],
      intimations: [],
      processes: [],
      contacts: [],
      sources: [
        { id: 'external-calendar', name: 'Agenda Externa', status: 'ok' },
        { id: 'djen', name: 'DJEN', status: 'ok' }
      ],
      updatedAt: new Date().toISOString()
    };
    await writeFile(runtimeFile, JSON.stringify({
      version: 1,
      algorithm: 'aes-256-gcm',
      updatedAt: seededRuntime.updatedAt,
      encrypted: cryptoManager.encrypt(JSON.stringify(seededRuntime))
    }), 'utf8');

    const eventsBefore = await (await fetch(`${server.baseUrl}/api/events`, { headers: adminA.headers })).json();
    assert.equal((eventsBefore.events || []).some(ev => ev.id === 'external-calendar:evt-1'), true, 'Fixture external-calendar:evt-1 deve estar visível antes da limpeza.');
    assert.equal((eventsBefore.events || []).some(ev => ev.id === 'internal-evt-1'), true, 'Fixture internal-evt-1 deve estar visível antes da limpeza.');

    const clearCalRes = await postJson(`${server.baseUrl}/api/calendar/configure`, { calendarUrl: '' }, adminA.headers);
    assert.equal(clearCalRes.status, 200, 'Limpar calendarUrl deve responder 200.');
    const clearCalBody = await clearCalRes.json();
    assert.equal(clearCalBody.calendarConfigured, false);

    const eventsAfterRes = await fetch(`${server.baseUrl}/api/events`, { headers: adminA.headers });
    assert.equal(eventsAfterRes.status, 200);
    const eventsAfter = await eventsAfterRes.json();
    assert.equal((eventsAfter.events || []).some(ev => String(ev.id || '').startsWith('external-calendar:')), false, 'GET /api/events não pode retornar external-calendar:* após limpeza.');
    assert.equal((eventsAfter.events || []).some(ev => ev.id === 'internal-evt-1'), true, 'Eventos internos devem ser preservados.');
    assert.equal((eventsAfter.sources || []).some(src => src.id === 'external-calendar'), false, 'Fonte external-calendar deve ser removida ao limpar agenda.');
  } finally {
    await server.stop();
  }
});

test('R20A-P1-03: gate Senda Basic bloqueia rotas GET Pro (financeiro, documents, ai, ai-classifier, legal-intelligence) e declara planIncluded: false', async () => {
  const server = await startTestServer({
    env: {
      NODE_ENV: '',
      ATRIUM_TEST_MODE: '',
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '',
      ATRIUM_MOCK_SMTP: 'true'
    }
  });

  try {
    const master = await setupMaster(server.baseUrl, { username: 'titular.basic.r20', workspaceName: 'Escritório Senda Basic R20' });

    // Rotas GET Pro devem retornar 402
    const blockedGetPaths = [
      '/api/office/finance/portfolio',
      '/api/documents',
      '/api/ai/providers',
      '/api/ai-classifier/suggestions',
      '/api/ai-classifier/financial-suggestions',
      '/api/legal-intelligence/plans'
    ];
    for (const reqPath of blockedGetPaths) {
      const res = await fetch(`${server.baseUrl}${reqPath}`, { headers: { Cookie: master.cookie } });
      assert.equal(res.status, 402, `GET ${reqPath} deve retornar HTTP 402 no Senda Basic (recebido ${res.status}).`);
    }

    // Endpoints de status liberados para a UI renderizar estado bloqueado com planIncluded: false
    const classifierStatusRes = await fetch(`${server.baseUrl}/api/ai-classifier/status`, { headers: { Cookie: master.cookie } });
    assert.equal(classifierStatusRes.status, 200);
    const classifierStatus = await classifierStatusRes.json();
    assert.equal(classifierStatus.planIncluded, false, 'GET /api/ai-classifier/status deve retornar planIncluded: false no Senda Basic.');
    assert.equal(classifierStatus.available, false);

    const aiStatusRes = await fetch(`${server.baseUrl}/api/ai/status`, { headers: { Cookie: master.cookie } });
    assert.equal(aiStatusRes.status, 200);
    const aiStatus = await aiStatusRes.json();
    assert.equal(aiStatus.planIncluded, false, 'GET /api/ai/status deve retornar planIncluded: false no Senda Basic.');

    // Rotas essenciais do Senda Basic permanecem funcionando normalmente
    const healthRes = await fetch(`${server.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const stateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } });
    assert.equal(stateRes.status, 200);
    const eventsRes = await fetch(`${server.baseUrl}/api/events`, { headers: { Cookie: master.cookie } });
    assert.equal(eventsRes.status, 200);

    // Conferência de prazo HTTP no Senda Basic (cálculo liberado + R20A-P2-04/P3-01 via HTTP)
    const confRes = await postJson(`${server.baseUrl}/api/calc/deadline/conference`, {
      startDate: '2026-12-18',
      days: 15,
      counting: 'calendar',
      direction: 'after',
      suspensions: [{ from: '2026-12-20', to: '2027-01-20' }]
    }, master.headers);
    assert.equal(confRes.status, 200);
    const confBody = await confRes.json();
    assert.equal(confBody.conference.suspensionsApplied, 0);
    assert.match(String(confBody.conference.warning || ''), /dias corridos/i);
  } finally {
    await server.stop();
  }
});
