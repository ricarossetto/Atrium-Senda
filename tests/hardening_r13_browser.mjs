import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { generateTotp } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const SENTINEL = 'SENTINELA_SIGILOSA_R13C';
const DOC_SENTINEL = 'SENTINELA_DOC_R13C';
const AGENDA_SENTINEL = 'SENTINELA_AGENDA_R13C';
const PROFILE_DISPLAY_NAME = 'Advogada Teste R13C';
const OFFICE_DISPLAY_NAME = 'Escritório Sintético R13C';
const SYNTH_USER = 'master.r13c';
const SYNTH_PASS = 'Synthetic-R13C-Password-2026!';

async function waitHidden(page, selector, timeout = 5_000) {
  await page.waitForSelector(selector, { state: 'hidden', timeout });
  const hasHiddenClass = await page.evaluate(sel => Boolean(document.querySelector(sel)?.classList.contains('hidden')), selector);
  assert.equal(hasHiddenClass, true, `${selector} deve possuir classe .hidden após fechar`);
}

function localTomorrowIso() {
  const date = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

async function setupWorkspaceAndSeed(baseUrl) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username: SYNTH_USER,
    displayName: PROFILE_DISPLAY_NAME,
    email: 'master-r13c@example.test',
    workspaceName: OFFICE_DISPLAY_NAME,
    password: SYNTH_PASS
  });
  assert.equal(setupRes.status, 200, 'setup inicial deve responder 200');
  const setup = await setupRes.json();

  const baseStep = Math.floor(Date.now() / 30000);
  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret, baseStep - 1)
  });
  assert.equal(verifyRes.status, 200, 'setup/verify deve responder 200');
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken };

  const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  assert.equal(stateRes.status, 200);
  const statePayload = await stateRes.json();
  const state = statePayload.state && typeof statePayload.state === 'object'
    ? statePayload.state
    : {
      contacts: [],
      processes: [],
      tasks: [],
      intimations: [],
      agenda: [],
      leads: [],
      financial: [],
      documents: [],
      terms: [],
      sources: [],
      audit: [],
      settings: {}
    };
  const nowIso = new Date().toISOString();
  const tomorrowIso = localTomorrowIso();

  state.settings = {
    ...(state.settings || {}),
    officeName: OFFICE_DISPLAY_NAME,
    officeSlogan: 'Sociedade Sintética de Teste',
    productTourCompleted: true,
    productTourDismissed: true,
    onboardingCompleted: true
  };

  state.contacts = [
    ...(Array.isArray(state.contacts) ? state.contacts : []),
    {
      id: 'ct-r13c-sentinel',
      name: `Cliente ${SENTINEL}`,
      type: 'Cliente',
      email: 'sentinela-r13c@example.test',
      phone: '(51) 90000-0013',
      document: '000.000.000-00',
      createdAt: nowIso
    },
    {
      id: 'ct-r13c-doc',
      name: `Cliente ${DOC_SENTINEL}`,
      type: 'Cliente',
      email: 'doc-r13c@example.test',
      phone: '(51) 90000-0014',
      document: '000.000.000-01',
      createdAt: nowIso
    }
  ];
  state.processes = [
    ...(Array.isArray(state.processes) ? state.processes : []),
    {
      id: 'proc-r13c-sentinel',
      number: '0009913-22.2026.8.21.0001',
      client: `Cliente ${SENTINEL}`,
      court: 'TJRS',
      status: 'Ativo',
      subject: `Ação ${SENTINEL}`,
      createdAt: nowIso
    }
  ];
  state.tasks = [
    ...(Array.isArray(state.tasks) ? state.tasks : []),
    {
      id: 'task-r13c-sentinel',
      title: `Revisar autos ${SENTINEL}`,
      status: 'pendente',
      priority: 'alta',
      process: '0009913-22.2026.8.21.0001',
      client: `Cliente ${SENTINEL}`,
      createdAt: nowIso
    }
  ];
  state.agenda = [
    ...(Array.isArray(state.agenda) ? state.agenda : []),
    {
      id: 'ag-r13c-sentinel',
      title: `Audiência ${AGENDA_SENTINEL}`,
      type: 'Audiência',
      date: tomorrowIso,
      time: '14:30',
      process: '0009913-22.2026.8.21.0001',
      client: `Cliente ${SENTINEL}`,
      status: 'agendado',
      createdAt: nowIso
    }
  ];

  const saveRes = await postJson(`${baseUrl}/api/state`, {
    state,
    expectedRevision: statePayload.revision
  }, headers);
  assert.equal(saveRes.status, 200, 'seed sintético via /api/state deve responder 200');

  return {
    secret: setup.manualSecret,
    recoveryCodes: verified.recoveryCodes || [],
    cookie,
    baseStep
  };
}

async function loginInPage(page, baseUrl, code) {
  await page.waitForSelector('#authLoginForm.active', { timeout: 15_000 });
  await page.fill('#authLoginForm input[name="username"]', SYNTH_USER);
  await page.fill('#authLoginForm input[name="password"]', SYNTH_PASS);
  await page.fill('#authLoginForm input[name="code"]', code);
  await page.click('#authLoginForm button[type="submit"]');
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 20_000 });
  await page.waitForFunction(() => Boolean(window.Atrium?.Store?.state?.processes?.length >= 1), null, { timeout: 15_000 });
  await page.evaluate(() => {
    const tour = document.getElementById('productTour');
    if (tour && !tour.classList.contains('hidden')) {
      tour.querySelector('button[data-action="skip"], button[data-action="close"], .tour-close, .button.ghost')?.click();
      tour.classList.add('hidden');
      tour.remove();
    }
  });
}

console.log('--- Rodada 13C-R2: Suíte de Regressão Browser (R13B-P1-02..P2-06 + R13C-REV-P1/P2) ---');

const server = await startTestServer({
  env: {
    ATRIUM_MOCK_SMTP: 'true',
    ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
    TZ: 'America/Sao_Paulo'
  }
});

let browser;
let serverStopped = false;
try {
  const { secret, recoveryCodes, baseStep } = await setupWorkspaceAndSeed(server.baseUrl);
  assert.ok(recoveryCodes.length >= 2, 'ao menos 2 recovery codes necessários para relogins na mesma aba');

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    try { localStorage.setItem('atrium_product_tour_off', 'true'); } catch {}
  });
  const pageA = await context.newPage();
  const pageB = await context.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  for (const [label, page] of [['A', pageA], ['B', pageB]]) {
    page.on('pageerror', err => pageErrors.push(`[${label}] ${err.message}`));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(`[${label}] ${msg.text()}`);
    });
  }

  // =========================================================================
  // 1. Logout multi-aba passivo (R13B-P1-02) + scrub completo sem destruir DOM estático (R13C-REV-P1-01, P1-02)
  // =========================================================================
  await pageA.goto(`${server.baseUrl}/`);
  await loginInPage(pageA, server.baseUrl, generateTotp(secret, baseStep));

  // Visita dashboard, documents, agenda, inbox e processes antes do logout para popular todos os containers
  await pageA.evaluate(() => window.Atrium.App.switchView('dashboard'));
  await pageA.waitForFunction(s => document.getElementById('v2AttentionAgendaDetail')?.textContent?.includes(s), AGENDA_SENTINEL, { timeout: 10_000 });

  await pageA.evaluate(() => window.Atrium.App.switchView('documents'));
  await pageA.waitForFunction(s => document.getElementById('documentOwnerId')?.innerHTML.includes(s), DOC_SENTINEL, { timeout: 10_000 });
  await pageA.selectOption('#documentOwnerType', 'process');
  await pageA.selectOption('#documentOwnerId', 'proc-r13c-sentinel');
  await pageA.waitForFunction(() => document.getElementById('documentArchiveStatus')?.textContent?.includes('0009913-22.2026.8.21.0001'), null, { timeout: 10_000 });
  await pageA.fill('#documentNamingTemplate', '{processo} - {tipo}');

  await pageA.evaluate(() => window.Atrium.App.switchView('agenda'));
  await pageA.waitForFunction(() => (document.getElementById('miniCalendar')?.children?.length || 0) > 0, null, { timeout: 10_000 });

  await pageA.evaluate(() => window.Atrium.App.switchView('inbox'));
  const preLogoutStructure = await pageA.evaluate(() => ({
    pubMetricCards: document.querySelectorAll('#publicationsMetrics .pub-metric-card').length,
    eprocSteps: document.querySelectorAll('#eprocSyncStepsList .eproc-sync-step-item').length
  }));
  assert.equal(preLogoutStructure.pubMetricCards, 4, 'antes do logout: #publicationsMetrics deve ter 4 cartões');
  assert.equal(preLogoutStructure.eprocSteps, 5, 'antes do logout: #eprocSyncStepsList deve ter 5 passos');

  await pageA.evaluate(() => window.Atrium.App.switchView('monitoring'));
  await pageA.waitForSelector('#primaryTermCard', { timeout: 10_000 });
  const preLogoutPrimaryAria = await pageA.evaluate(() => document.getElementById('primaryTermCard')?.getAttribute('aria-label') || '');
  assert.equal(preLogoutPrimaryAria.includes('OAB/UF 000000'), false, 'antes do logout: #primaryTermCard[aria-label] não deve expor placeholder OAB/UF 000000');

  await pageA.evaluate(() => window.Atrium.App.switchView('processes'));
  await pageA.waitForFunction(s => document.getElementById('appShell')?.innerHTML.includes(s), SENTINEL, { timeout: 10_000 });

  await pageB.goto(`${server.baseUrl}/`);
  await pageB.waitForSelector('#appShell:not(.hidden)', { timeout: 15_000 });
  await pageB.evaluate(() => window.Atrium.App.switchView('dashboard'));
  await pageB.waitForFunction(s => document.getElementById('v2AttentionAgendaDetail')?.textContent?.includes(s), AGENDA_SENTINEL, { timeout: 10_000 });
  await pageB.evaluate(() => window.Atrium.App.switchView('contacts'));
  await pageB.waitForFunction(s => document.getElementById('appShell')?.innerHTML.includes(s), SENTINEL, { timeout: 10_000 });

  const logoutStartedAt = Date.now();
  await pageA.click('#logoutButton');
  await pageA.waitForSelector('#authLoginForm.active', { timeout: 5_000 });

  // Aba B deve encerrar passivamente em < 1500 ms SEM nenhuma interação!
  await pageB.waitForSelector('#authLoginForm.active', { timeout: 1_500 });
  const passiveSyncMs = Date.now() - logoutStartedAt;
  assert.ok(passiveSyncMs < 1_500, `sync passivo multi-aba demorou ${passiveSyncMs} ms (limite 1500 ms)`);

  for (const [label, page] of [['Aba A', pageA], ['Aba B', pageB]]) {
    const scrub = await page.evaluate(({ sentinel, docSentinel, agendaSentinel, profileName, officeName }) => {
      const shell = document.getElementById('appShell');
      const html = shell?.innerHTML || '';
      const storeJson = JSON.stringify(window.Atrium?.Store?.state || {});
      return {
        shellHidden: Boolean(shell?.classList.contains('hidden')),
        shellInert: Boolean(shell?.hasAttribute('inert')),
        sentinelInDom: html.includes(sentinel),
        docSentinelInDom: html.includes(docSentinel),
        agendaSentinelInDom: html.includes(agendaSentinel),
        profileNameInDom: html.includes(profileName) || Boolean(shell?.querySelector('.profile-copy strong')?.textContent?.trim()),
        officeNameInDom: html.includes(officeName) || Boolean(document.getElementById('sidebarOfficeName')?.getAttribute('title')),
        profileButtonHasTitle: Boolean(document.getElementById('profileButton')?.hasAttribute('title')),
        documentOwnerOptions: document.getElementById('documentOwnerId')?.options?.length ?? -1,
        documentArchiveStatusText: document.getElementById('documentArchiveStatus')?.textContent?.trim() || '',
        documentArchiveStatusChildren: document.getElementById('documentArchiveStatus')?.children?.length ?? -1,
        documentNamingPreviewText: document.getElementById('documentNamingPreview')?.textContent?.trim() || '',
        documentNamingTemplateValue: document.getElementById('documentNamingTemplate')?.value || '',
        miniCalendarChildren: document.getElementById('miniCalendar')?.children?.length ?? -1,
        v2AttentionAgendaDetail: document.getElementById('v2AttentionAgendaDetail')?.textContent?.trim() || '',
        primaryTermAria: document.getElementById('primaryTermCard')?.getAttribute('aria-label') || '',
        sentinelInStore: storeJson.includes(sentinel) || storeJson.includes(docSentinel) || storeJson.includes(agendaSentinel)
      };
    }, {
      sentinel: SENTINEL,
      docSentinel: DOC_SENTINEL,
      agendaSentinel: AGENDA_SENTINEL,
      profileName: PROFILE_DISPLAY_NAME,
      officeName: OFFICE_DISPLAY_NAME
    });
    assert.equal(scrub.shellHidden, true, `${label}: #appShell deve estar oculto após logout`);
    assert.equal(scrub.shellInert, false, `${label}: #appShell não deve manter inert após logout`);
    assert.equal(scrub.sentinelInDom, false, `${label}: innerHTML de #appShell não pode reter sentinela de cliente/processo`);
    assert.equal(scrub.docSentinelInDom, false, `${label}: innerHTML de #appShell não pode reter sentinela de documento`);
    assert.equal(scrub.agendaSentinelInDom, false, `${label}: innerHTML de #appShell não pode reter sentinela de agenda`);
    assert.equal(scrub.profileNameInDom, false, `${label}: identidade do perfil não pode permanecer em #appShell`);
    assert.equal(scrub.officeNameInDom, false, `${label}: nome/title do escritório não pode permanecer em #appShell`);
    assert.equal(scrub.profileButtonHasTitle, false, `${label}: #profileButton não deve manter atributo title após logout`);
    assert.equal(scrub.documentOwnerOptions, 1, `${label}: #documentOwnerId deve conter apenas a opção placeholder`);
    assert.equal(scrub.documentArchiveStatusText, '', `${label}: #documentArchiveStatus deve ser limpo no logout (sem CNJ residual)`);
    assert.equal(scrub.documentArchiveStatusChildren, 0, `${label}: #documentArchiveStatus não pode reter filhos/botões após logout`);
    assert.equal(scrub.documentNamingPreviewText, '', `${label}: #documentNamingPreview deve ser limpo no logout`);
    assert.equal(scrub.documentNamingTemplateValue, '', `${label}: #documentNamingTemplate deve ser limpo no logout`);
    assert.equal(scrub.miniCalendarChildren, 0, `${label}: #miniCalendar deve ser esvaziado no logout`);
    assert.equal(scrub.v2AttentionAgendaDetail, 'Nenhum compromisso imediato.', `${label}: #v2AttentionAgendaDetail deve voltar ao padrão neutro`);
    assert.equal(scrub.primaryTermAria.includes(PROFILE_DISPLAY_NAME), false, `${label}: #primaryTermCard[aria-label] não pode vazar nome do perfil após logout`);
    assert.equal(scrub.primaryTermAria.includes('OAB/UF 000000'), false, `${label}: #primaryTermCard[aria-label] não pode expor OAB/UF 000000 após logout`);
    assert.equal(scrub.sentinelInStore, false, `${label}: Store.state não pode reter sentinelas após logout`);
  }

  // Relogin limpo na mesma aba (sem reload!) e verificação de integridade estrutural e repovoamento
  await loginInPage(pageA, server.baseUrl, recoveryCodes[0]);
  await pageA.evaluate(() => window.Atrium.App.switchView('inbox'));
  await pageA.evaluate(() => window.Atrium.App.switchView('dashboard'));
  await pageA.waitForFunction(s => document.getElementById('v2AttentionAgendaDetail')?.textContent?.includes(s), AGENDA_SENTINEL, { timeout: 10_000 });
  await pageA.evaluate(() => window.Atrium.App.switchView('documents'));
  await pageA.waitForFunction(s => document.getElementById('documentOwnerId')?.innerHTML.includes(s), DOC_SENTINEL, { timeout: 10_000 });
  await pageA.selectOption('#documentOwnerType', 'process');
  await pageA.selectOption('#documentOwnerId', 'proc-r13c-sentinel');
  await pageA.waitForFunction(() => document.getElementById('documentArchiveStatus')?.textContent?.includes('0009913-22.2026.8.21.0001'), null, { timeout: 10_000 });
  await pageA.fill('#documentNamingTemplate', '{processo} - {tipo}');
  await pageA.evaluate(() => window.Atrium.App.switchView('processes'));
  await pageA.waitForFunction(s => document.getElementById('appShell')?.innerHTML.includes(s), SENTINEL, { timeout: 10_000 });

  const postRelogin = await pageA.evaluate(() => ({
    pubMetricCards: document.querySelectorAll('#publicationsMetrics .pub-metric-card').length,
    eprocSteps: document.querySelectorAll('#eprocSyncStepsList .eproc-sync-step-item').length,
    profileFirstName: document.querySelector('.profile-copy strong')?.textContent?.trim() || '',
    officeName: document.getElementById('sidebarOfficeName')?.textContent?.trim() || '',
    shellInert: Boolean(document.getElementById('appShell')?.hasAttribute('inert'))
  }));
  assert.equal(postRelogin.pubMetricCards, 4, 'após relogin sem reload: #publicationsMetrics deve preservar 4 .pub-metric-card');
  assert.equal(postRelogin.eprocSteps, 5, 'após relogin sem reload: #eprocSyncStepsList deve preservar 5 .eproc-sync-step-item');
  assert.equal(postRelogin.profileFirstName, 'Advogada', 'após relogin: nome do perfil deve ser repovoado');
  assert.equal(postRelogin.officeName, OFFICE_DISPLAY_NAME, 'após relogin: nome do escritório deve ser repovoado');
  assert.equal(postRelogin.shellInert, false, 'após relogin: #appShell não pode ficar inert');

  await pageB.close();
  console.log(`PASS [1/5] Multi-tab logout passivo (${passiveSyncMs} ms), scrub total (0 vazamentos), relogin preservando 4 pub-metric-cards e 5 eproc-steps.`);

  // =========================================================================
  // 2. Focus trap (Shift+Tab), empilhamento factory-reset e encerramento 401 com modal aberto (R13B-P2-01, R13C-REV-P2-01, P2-02)
  // =========================================================================
  await pageA.click('#profileButton');
  await pageA.waitForSelector('#profileSettingsBackdrop:not(.hidden)', { timeout: 5_000 });
  await pageA.waitForFunction(() => document.activeElement?.id === 'profileDisplayName', null, { timeout: 5_000 });

  const inertWhileProfileOpen = await pageA.evaluate(() => document.getElementById('appShell')?.hasAttribute('inert'));
  assert.equal(inertWhileProfileOpen, true, '#appShell deve receber inert ao abrir #profileSettingsBackdrop');

  // Foca o primeiro elemento focável do modal e pressiona Shift+Tab -> deve ficar dentro do modal!
  await pageA.evaluate(() => {
    const modal = document.querySelector('#profileSettingsBackdrop .profile-settings-modal');
    const first = [...modal.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')]
      .find(el => el.getClientRects().length > 0);
    first?.focus();
  });
  await pageA.keyboard.press('Shift+Tab');
  const afterShiftTab = await pageA.evaluate(() => {
    const backdrop = document.getElementById('profileSettingsBackdrop');
    return {
      insideModal: Boolean(backdrop?.contains(document.activeElement)),
      activeTag: document.activeElement?.tagName,
      activeId: document.activeElement?.id || ''
    };
  });
  assert.equal(afterShiftTab.insideModal, true, `Shift+Tab escapou de #profileSettingsBackdrop para ${afterShiftTab.activeTag}#${afterShiftTab.activeId}`);

  // Empilhamento: #profileSettingsBackdrop -> #workspaceFactoryResetBackdrop mantém #appShell[inert] e remove ao fechar
  await pageA.click('#btnWorkspaceFactoryReset');
  await waitHidden(pageA, '#profileSettingsBackdrop');
  await pageA.waitForSelector('#workspaceFactoryResetBackdrop:not(.hidden)', { timeout: 5_000 });
  const inertWhileFactoryResetOpen = await pageA.evaluate(() => document.getElementById('appShell')?.hasAttribute('inert'));
  assert.equal(inertWhileFactoryResetOpen, true, '#appShell deve permanecer inert durante #workspaceFactoryResetBackdrop');

  await pageA.click('#workspaceFactoryResetClose');
  await waitHidden(pageA, '#workspaceFactoryResetBackdrop');
  const inertAfterFactoryResetClose = await pageA.evaluate(() => document.getElementById('appShell')?.hasAttribute('inert'));
  assert.equal(inertAfterFactoryResetClose, false, '#appShell deve perder inert ao fechar #workspaceFactoryResetBackdrop');

  // Reabre perfil, fecha via Escape e valida retorno de foco a #profileButton
  await pageA.click('#profileButton');
  await pageA.waitForSelector('#profileSettingsBackdrop:not(.hidden)', { timeout: 5_000 });
  await pageA.keyboard.press('Escape');
  await waitHidden(pageA, '#profileSettingsBackdrop');
  const afterProfileClose = await pageA.evaluate(() => ({
    inertRemoved: !document.getElementById('appShell')?.hasAttribute('inert'),
    activeId: document.activeElement?.id || ''
  }));
  assert.equal(afterProfileClose.inertRemoved, true, '#appShell deve perder inert ao fechar #profileSettingsBackdrop');
  assert.equal(afterProfileClose.activeId, 'profileButton', 'foco deve retornar a #profileButton');

  // Sessão expirada (401) com #profileSettingsBackdrop aberto fecha o modal e remove #appShell[inert]
  await pageA.click('#profileButton');
  await pageA.waitForSelector('#profileSettingsBackdrop:not(.hidden)', { timeout: 5_000 });
  assert.equal(await pageA.evaluate(() => document.getElementById('appShell')?.hasAttribute('inert')), true);

  await pageA.route('**/api/state', route => route.fulfill({
    status: 401,
    contentType: 'application/json',
    body: JSON.stringify({ message: 'Sessão expirada (simulação R13C-R2).' })
  }), { times: 1 });
  await pageA.evaluate(() => window.AtriumAuth.secureFetch('/api/state'));
  await pageA.waitForSelector('#authLoginForm.active', { timeout: 5_000 });
  await waitHidden(pageA, '#profileSettingsBackdrop');
  const after401State = await pageA.evaluate(() => ({
    shellInert: Boolean(document.getElementById('appShell')?.hasAttribute('inert')),
    shellHidden: Boolean(document.getElementById('appShell')?.classList.contains('hidden'))
  }));
  assert.equal(after401State.shellHidden, true, '401 deve ocultar #appShell');
  assert.equal(after401State.shellInert, false, '401 com modal aberto deve remover #appShell[inert]');

  // Relogin após 401 para seguir com os próximos cenários
  await loginInPage(pageA, server.baseUrl, recoveryCodes[1]);
  console.log('PASS [2/5] Focus trap, empilhamento factory-reset e encerramento 401 com reconciliação de #appShell[inert].');

  // =========================================================================
  // 3. #officeSetupBackdrop (foco + requestClose no Escape) & #globalSearchPalette (R13B-P2-02, R13B-P2-03)
  // =========================================================================
  const officeAttrs = await pageA.evaluate(() => {
    const el = document.querySelector('.sidebar-office');
    return { role: el?.getAttribute('role'), tabIndex: el?.getAttribute('tabindex') };
  });
  assert.equal(officeAttrs.role, 'button', '.sidebar-office deve ter role="button"');
  assert.equal(officeAttrs.tabIndex, '0', '.sidebar-office deve ter tabindex="0"');

  await pageA.locator('.sidebar-office').click();
  await pageA.waitForSelector('#officeSetupBackdrop:not(.hidden)', { timeout: 5_000 });
  await pageA.waitForFunction(() => document.activeElement?.id === 'officeInputName', null, { timeout: 5_000 });

  // Sem edição, Escape fecha imediatamente e devolve foco para .sidebar-office (não body)
  await pageA.keyboard.press('Escape');
  await waitHidden(pageA, '#officeSetupBackdrop');
  const officeDesktopFocus = await pageA.evaluate(() => ({
    isBody: document.activeElement === document.body,
    isSidebarOffice: Boolean(document.activeElement?.classList?.contains('sidebar-office'))
  }));
  assert.equal(officeDesktopFocus.isBody, false, 'foco não pode cair em document.body ao fechar #officeSetupBackdrop');
  assert.equal(officeDesktopFocus.isSidebarOffice, true, 'foco desktop deve retornar a .sidebar-office');

  // Com alteração não salva, Escape deve invocar requestClose (confirmação)!
  await pageA.locator('.sidebar-office').click();
  await pageA.waitForSelector('#officeSetupBackdrop:not(.hidden)', { timeout: 5_000 });
  await pageA.fill('#officeInputName', 'Escritório Editado Sem Salvar R13C');
  let confirmTriggered = false;
  pageA.once('dialog', async dialog => {
    confirmTriggered = true;
    await dialog.dismiss();
  });
  await pageA.keyboard.press('Escape');
  await pageA.waitForTimeout(150);
  assert.equal(confirmTriggered, true, 'Escape em #officeSetupBackdrop com edição pendente deve pedir confirmação');
  const stillOpen = await pageA.evaluate(() => !document.getElementById('officeSetupBackdrop')?.classList.contains('hidden'));
  assert.equal(stillOpen, true, 'cancelar confirmação deve manter #officeSetupBackdrop aberto');

  pageA.once('dialog', async dialog => { await dialog.accept(); });
  await pageA.keyboard.press('Escape');
  await waitHidden(pageA, '#officeSetupBackdrop');

  // Paleta de busca global: 1º Escape fecha paleta mantendo foco em #globalSearch; 2º Escape restaura trigger
  await pageA.focus('#syncButton');
  await pageA.keyboard.press('Control+k');
  await pageA.waitForFunction(() => document.activeElement?.id === 'globalSearch', null, { timeout: 5_000 });
  await pageA.fill('#globalSearch', SENTINEL);
  await pageA.waitForSelector('#globalSearchPalette:not(.hidden)', { timeout: 5_000 });

  await pageA.keyboard.press('Escape');
  await waitHidden(pageA, '#globalSearchPalette');
  const afterFirstEsc = await pageA.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
  assert.equal(afterFirstEsc, 'globalSearch', '1º Escape deve fechar paleta mantendo foco em #globalSearch');

  await pageA.keyboard.press('Escape');
  const afterSecondEsc = await pageA.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
  assert.equal(afterSecondEsc, 'syncButton', '2º Escape deve restaurar foco ao trigger anterior (#syncButton)');
  console.log('PASS [3/5] Foco/Escape/requestClose em #officeSetupBackdrop e WAI-ARIA Combobox em #globalSearchPalette.');

  // =========================================================================
  // 4. Mobile 360x800: touch targets >= 40 px, foco #officeSetupBackdrop e 0 px overflow (R13B-P2-02, R13B-P2-04)
  // =========================================================================
  await pageA.setViewportSize({ width: 360, height: 800 });
  await pageA.waitForTimeout(200);

  await pageA.click('#menuToggle');
  await pageA.waitForTimeout(250);
  await pageA.locator('.sidebar-office').click();
  await pageA.waitForSelector('#officeSetupBackdrop:not(.hidden)', { timeout: 5_000 });
  await pageA.keyboard.press('Escape');
  await waitHidden(pageA, '#officeSetupBackdrop');

  const mobileOfficeResult = await pageA.evaluate(() => ({
    isBody: document.activeElement === document.body,
    activeId: document.activeElement?.id || '',
    overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
  }));
  assert.equal(mobileOfficeResult.isBody, false, 'mobile 360x800: foco não pode cair em document.body após fechar #officeSetupBackdrop');
  assert.equal(mobileOfficeResult.activeId, 'menuToggle', 'mobile 360x800: foco deve retornar a #menuToggle');
  assert.equal(mobileOfficeResult.overflowPx, 0, 'mobile 360x800: overflow horizontal deve ser 0 px');

  // Abre Configurações -> Meu Perfil em 360x800 e audita touch targets >= 40 px
  await pageA.evaluate(() => window.Atrium.App.switchView('configuration'));
  await pageA.waitForSelector('#btnConfigMyProfile', { timeout: 10_000 });
  await pageA.click('#btnConfigMyProfile');
  await pageA.waitForSelector('#profileSettingsBackdrop:not(.hidden)', { timeout: 5_000 });
  await pageA.waitForTimeout(250);

  const mobileTargets = await pageA.evaluate(() => {
    const closeRect = document.getElementById('profileSettingsClose')?.getBoundingClientRect();
    const toggles = [...document.querySelectorAll('#profileSettingsBackdrop .password-toggle')]
      .map(el => el.getBoundingClientRect())
      .filter(r => r.width > 0 && r.height > 0)
      .map(r => ({ width: r.width, height: r.height }));
    return {
      closeWidth: closeRect?.width || 0,
      closeHeight: closeRect?.height || 0,
      toggles,
      overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
    };
  });
  assert.ok(mobileTargets.closeWidth >= 40 && mobileTargets.closeHeight >= 40, `#profileSettingsClose deve medir >= 40x40 (obtido ${mobileTargets.closeWidth}x${mobileTargets.closeHeight})`);
  assert.ok(mobileTargets.toggles.length >= 1, 'deve haver toggles de senha visíveis no perfil');
  for (const rect of mobileTargets.toggles) {
    assert.ok(rect.width >= 40 && rect.height >= 40, `toggle de senha deve medir >= 40x40 (obtido ${rect.width}x${rect.height})`);
  }
  assert.equal(mobileTargets.overflowPx, 0, 'mobile 360x800 com modal de perfil: overflow deve ser 0 px');

  await pageA.keyboard.press('Escape');
  await waitHidden(pageA, '#profileSettingsBackdrop');
  console.log(`PASS [4/5] Mobile 360x800: #profileSettingsClose (${Math.round(mobileTargets.closeWidth)}x${Math.round(mobileTargets.closeHeight)}), ${mobileTargets.toggles.length} toggles >= 40px, 0px overflow.`);

  // =========================================================================
  // 5. Status bar 'offline' e toast único em falha de rede (R13B-P2-05, R13B-P2-06)
  // =========================================================================
  await pageA.setViewportSize({ width: 1440, height: 900 });
  await pageA.evaluate(() => window.Atrium.App.switchView('contacts'));
  await pageA.waitForSelector('#newContactButton', { timeout: 10_000 });

  await server.stop();
  serverStopped = true;

  await pageA.click('#syncButton');
  await pageA.waitForFunction(() => document.getElementById('systemStatusBar')?.dataset?.status === 'offline', null, { timeout: 10_000 });

  // Limpa toasts anteriores e testa save offline -> deve emitir EXATAMENTE 1 toast de erro
  await pageA.evaluate(() => {
    document.querySelectorAll('#toastRegion .toast, .toast-region .toast').forEach(el => el.remove());
  });
  await pageA.click('#newContactButton');
  await pageA.waitForSelector('#modalBackdrop:not(.hidden)', { timeout: 5_000 });
  await pageA.fill('#field-name', 'Contato Offline R13C');
  await pageA.click('#modalForm button[type="submit"]');

  // Aguarda o botão voltar a ficar habilitado (sinal de que handleModalSubmit concluiu o finally)
  await pageA.waitForFunction(() => {
    const btn = document.querySelector('#modalForm button[type="submit"]');
    return Boolean(btn && !btn.disabled && btn.textContent?.trim() === 'Salvar');
  }, null, { timeout: 10_000 });
  await pageA.waitForTimeout(250);

  const offlineToasts = await pageA.evaluate(() => (
    [...document.querySelectorAll('#toastRegion .toast, .toast-region .toast')].map(el => el.textContent?.trim() || '')
  ));
  assert.equal(offlineToasts.length, 1, `save offline deve emitir exatamente 1 toast de erro, mas emitiu ${offlineToasts.length}: ${JSON.stringify(offlineToasts)}`);
  console.log(`PASS [5/5] Status bar offline e toast único em falha de rede ("${offlineToasts[0]}").`);

  // Ignora erros de rede esperados no console após server.stop(), mas exige zero pageerror em toda a suíte
  assert.deepEqual(pageErrors, [], `pageerrors inesperados: ${pageErrors.join(' | ')}`);
  console.log('ALL PASS: hardening_r13_browser.mjs (5/5 cenários verdes).');
} finally {
  if (browser) await browser.close();
  if (!serverStopped) await server.stop();
}
