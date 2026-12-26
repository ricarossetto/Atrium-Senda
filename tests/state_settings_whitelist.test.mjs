import assert from 'node:assert/strict';
import { generateTotp } from '../lib/security.mjs';
import { startTestServer, postJson } from './helpers.mjs';

// Contrato (fail-closed): em saveClientAppStateUnlocked, usuário não-admin só pode
// gravar chaves de preferência pessoal de interface listadas na whitelist explícita. A lista de
// processos excluídos tem regra própria, por dono (lib/office/process-suppressions.mjs).
// Qualquer chave administrativa ou desconhecida é restaurada de current.state.settings.
const server = await startTestServer();
try {
  let res = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'admin_wl',
    displayName: 'Admin Whitelist',
    email: 'wl-admin@example.test',
    password: 'Senha-Admin-2026!'
  });
  const setup = await res.json();
  res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret)
  });
  const adminAuth = { Cookie: res.headers.get('set-cookie').split(';')[0] };
  const adminCsrf = (await res.json()).csrfToken;

  res = await postJson(`${server.baseUrl}/api/auth/register`, {
    username: 'membro_wl',
    displayName: 'Membro Whitelist',
    email: 'wl-membro@example.test',
    password: 'Senha-Membro-2026!'
  }, { ...adminAuth, 'X-CSRF-Token': adminCsrf });
  const registration = await res.json();
  await postJson(`${server.baseUrl}/api/auth/register/verify`, {
    setupToken: registration.setupToken,
    skipMfa: true
  });
  res = await fetch(`${server.baseUrl}/api/auth/users`, { headers: adminAuth });
  const member = (await res.json()).users.find(user => user.username === 'membro_wl');
  await postJson(`${server.baseUrl}/api/auth/users/manage`, {
    userId: member.id,
    status: 'active',
    password: 'Senha-Admin-2026!',
    code: generateTotp(setup.manualSecret, Math.floor(Date.now() / 30_000) + 1)
  }, { ...adminAuth, 'X-CSRF-Token': adminCsrf });

  res = await postJson(`${server.baseUrl}/api/auth/login`, {
    username: 'membro_wl',
    password: 'Senha-Membro-2026!'
  });
  const memberAuth = { Cookie: res.headers.get('set-cookie').split(';')[0] };
  const memberCsrf = (await res.json()).csrfToken;

  // Admin configura settings administrativos oficiais.
  const initialAdminState = await (await fetch(`${server.baseUrl}/api/state`, { headers: adminAuth })).json();
  const adminSettings = {
    ...(initialAdminState.state?.settings || {}),
    officeName: 'Escritório Oficial Teste',
    calendarUrl: 'https://calendar.example.test/oficial.ics',
    externalCalendarUrl: 'https://calendar.example.test/ext.ics',
    calendarConfigured: true,
    documentLetterhead: 'Timbre Oficial',
    suspensions: [{ id: 'susp-1', label: 'Recesso Forense', start: '2026-12-20', end: '2027-01-20' }],
    deadlineMode: 'manual',
    lawyerName: 'Advogada Teste',
    lawyerOab: 'OAB/RS 000000',
    lawyerAddress: 'Rua Oficial, 100',
    demoMode: false
  };
  res = await postJson(`${server.baseUrl}/api/state`, {
    revision: initialAdminState.revision,
    state: {
      ...(initialAdminState.state || {}),
      settings: adminSettings
    }
  }, { ...adminAuth, 'X-CSRF-Token': adminCsrf });
  assert.equal(res.status, 200, 'admin deve gravar settings oficiais');

  // Não-admin tenta salvar preferências pessoais de UI E sobrescrever chaves administrativas.
  const memberView = await (await fetch(`${server.baseUrl}/api/state`, { headers: memberAuth })).json();
  const kanbanColumns = [
    { id: 'todo', title: 'A fazer', color: '#64748b' },
    { id: 'doing', title: 'Em andamento', color: '#2563eb' },
    { id: 'done', title: 'Concluído', color: '#16a34a' }
  ];
  const dashboardWidgets = { enabled: true, hidden: ['insights'] };
  const activityInboxAcknowledged = { 'item-1': 'sig-1' };
  const processDiscoverySuppressions = [{ cnj: '0000001-00.2026.8.21.0001', at: '2026-12-08T00:00:00.000Z' }];

  res = await postJson(`${server.baseUrl}/api/state`, {
    revision: memberView.revision,
    state: {
      ...(memberView.state || {}),
      settings: {
        ...(memberView.state?.settings || {}),
        // Preferências pessoais permitidas pela whitelist:
        kanbanColumns,
        guidedTourSeen: true,
        a1Choice: 'later',
        dismissedBanner: true,
        dashboardWidgets,
        activityInboxAcknowledged,
        processDiscoverySuppressions,
        // Chaves administrativas bloqueadas (fail-closed):
        officeName: 'Escritório Adulterado',
        calendarUrl: 'https://evil.example.test/cal.ics',
        externalCalendarUrl: 'https://evil.example.test/ext.ics',
        calendarConfigured: false,
        documentLetterhead: 'Timbre Adulterado',
        suspensions: [],
        deadlineMode: 'auto',
        lawyerName: 'Adulterado',
        lawyerOab: 'OAB/SP 999999',
        lawyerAddress: 'Rua Invasora, 666',
        demoMode: true,
        futureAdminSetting: 'nao-deve-persistir'
      }
    }
  }, { ...memberAuth, 'X-CSRF-Token': memberCsrf });
  const saveBody = await res.text();
  assert.equal(res.status, 200, `não-admin deve conseguir salvar suas preferências de UI: ${saveBody}`);

  const persisted = (await (await fetch(`${server.baseUrl}/api/state`, { headers: adminAuth })).json()).state.settings;

  // Preferências pessoais de UI devem ter sido gravadas.
  assert.deepEqual(persisted.kanbanColumns, kanbanColumns, 'kanbanColumns deve ser gravado por não-admin');
  assert.equal(persisted.guidedTourSeen, true, 'guidedTourSeen deve ser gravado por não-admin');
  assert.equal(persisted.a1Choice, 'later', 'a1Choice deve ser gravado por não-admin');
  assert.equal(persisted.dismissedBanner, true, 'dismissedBanner deve ser gravado por não-admin');
  assert.deepEqual(persisted.dashboardWidgets, dashboardWidgets, 'dashboardWidgets deve ser gravado por não-admin');
  assert.deepEqual(persisted.activityInboxAcknowledged, activityInboxAcknowledged, 'activityInboxAcknowledged deve ser gravado por não-admin');
  // Sem processo do escritório retirado, a exclusão pedida por não-admin fica só para quem pediu (REV40C-OBS-01).
  assert.deepEqual(persisted.processDiscoverySuppressions, [], 'não-admin não impede a descoberta para o escritório');
  const own = (await (await fetch(`${server.baseUrl}/api/state`, { headers: memberAuth })).json()).state.settings.processDiscoverySuppressions;
  assert.deepEqual(own.map(item => [item.cnj, item.scope, item.privateOwnerUserId]), [['00000010020268210001', 'private', member.id]], 'o pedido é gravado como particular de quem o fez');

  // Chaves administrativas e desconhecidas NÃO podem ter sido alteradas.
  // calendarUrl / externalCalendarUrl são somente-leitura via POST /api/state (R20A-P1-02):
  // apenas POST /api/calendar/configure altera a agenda externa oficial.
  assert.equal(persisted.officeName, 'Escritório Oficial Teste', 'officeName não pode ser alterado por não-admin');
  assert.equal(persisted.calendarUrl, '', 'calendarUrl permanece somente-leitura via POST /api/state');
  assert.equal(persisted.externalCalendarUrl, '', 'externalCalendarUrl permanece somente-leitura via POST /api/state');
  assert.equal(persisted.calendarConfigured, false, 'calendarConfigured acompanha o valor oficial do servidor');
  assert.equal(persisted.documentLetterhead, 'Timbre Oficial', 'documentLetterhead não pode ser alterado por não-admin');
  assert.deepEqual(persisted.suspensions, adminSettings.suspensions, 'suspensions não pode ser alterado por não-admin');
  assert.equal(persisted.deadlineMode, 'manual', 'deadlineMode não pode ser alterado por não-admin');
  assert.equal(persisted.lawyerName, 'Advogada Teste', 'lawyerName não pode ser alterado por não-admin');
  assert.equal(persisted.lawyerOab, 'OAB/RS 000000', 'lawyerOab não pode ser alterado por não-admin');
  assert.equal(persisted.lawyerAddress, 'Rua Oficial, 100', 'lawyerAddress não pode ser alterado por não-admin');
  assert.equal(persisted.demoMode, false, 'demoMode não pode ser alterado por não-admin');
  assert.equal(persisted.futureAdminSetting, undefined, 'chave administrativa desconhecida não pode ser gravada por não-admin');

  console.log('state_settings_whitelist: PASS');
} finally {
  await server.stop();
}
process.exit(0);
