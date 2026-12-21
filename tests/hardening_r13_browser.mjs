import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { generateTotp } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const SENTINEL = 'SENTINELA_SIGILOSA_R13C';
const SYNTH_USER = 'master.r13c';
const SYNTH_PASS = 'Synthetic-R13C-Password-2026!';

async function setupWorkspaceAndSeed(baseUrl) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username: SYNTH_USER,
    displayName: 'Advogada Teste R13C',
    email: 'master-r13c@example.test',
    workspaceName: 'Escritório Sintético R13C',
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
      settings: {
        productTourCompleted: true,
        productTourDismissed: true,
        onboardingCompleted: true
      }
    };
  const nowIso = new Date().toISOString();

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

console.log('--- Rodada 13C: Suíte de Regressão Browser (R13B-P1-02..P2-06) ---');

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
  // 1. Logout multi-aba passivo (R13B-P1-02) + limpeza DOM (R13B-P1-03) + relogin
  // =========================================================================
  await pageA.goto(`${server.baseUrl}/`);
  await loginInPage(pageA, server.baseUrl, generateTotp(secret, baseStep));
  await pageA.evaluate(() => window.Atrium.App.switchView('processes'));
  await pageA.waitForFunction(s => document.getElementById('appShell')?.innerHTML.includes(s), SENTINEL, { timeout: 10_000 });

  await pageB.goto(`${server.baseUrl}/`);
  await pageB.waitForSelector('#appShell:not(.hidden)', { timeout: 15_000 });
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
    const scrub = await page.evaluate(sentinel => {
      const shell = document.getElementById('appShell');
      const storeJson = JSON.stringify(window.Atrium?.Store?.state || {});
      return {
        shellHidden: Boolean(shell?.classList.contains('hidden')),
        sentinelInDom: Boolean(shell?.innerHTML.includes(sentinel)),
        sentinelInStore: storeJson.includes(sentinel)
      };
    }, SENTINEL);
    assert.equal(scrub.shellHidden, true, `${label}: #appShell deve estar oculto após logout`);
    assert.equal(scrub.sentinelInDom, false, `${label}: innerHTML de #appShell não pode reter sentinela após logout`);
    assert.equal(scrub.sentinelInStore, false, `${label}: Store.state não pode reter sentinela após logout`);
  }

  // Relogin limpo na mesma aba (sem reload!) usando código de recuperação para evitar colisão TOTP
  assert.ok(recoveryCodes.length > 0, 'recovery code necessário para relogin limpo');
  await loginInPage(pageA, server.baseUrl, recoveryCodes[0]);
  await pageA.evaluate(() => window.Atrium.App.switchView('processes'));
  await pageA.waitForFunction(s => document.getElementById('appShell')?.innerHTML.includes(s), SENTINEL, { timeout: 10_000 });
  await pageB.close();
  console.log(`PASS [1/5] Multi-tab logout passivo (${passiveSyncMs} ms), limpeza total do DOM e relogin limpo.`);

  // =========================================================================
  // 2. Focus trap (Shift+Tab) e #appShell[inert] em #profileSettingsBackdrop (R13B-P2-01)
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

  await pageA.keyboard.press('Escape');
  await pageA.waitForSelector('#profileSettingsBackdrop.hidden', { timeout: 5_000 });
  const afterProfileClose = await pageA.evaluate(() => ({
    inertRemoved: !document.getElementById('appShell')?.hasAttribute('inert'),
    activeId: document.activeElement?.id || ''
  }));
  assert.equal(afterProfileClose.inertRemoved, true, '#appShell deve perder inert ao fechar #profileSettingsBackdrop');
  assert.equal(afterProfileClose.activeId, 'profileButton', 'foco deve retornar a #profileButton');
  console.log('PASS [2/5] Focus trap (Shift+Tab) e #appShell[inert] em #profileSettingsBackdrop.');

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
  await pageA.waitForSelector('#officeSetupBackdrop.hidden', { timeout: 5_000 });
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
  await pageA.waitForSelector('#officeSetupBackdrop.hidden', { timeout: 5_000 });

  // Paleta de busca global: 1º Escape fecha paleta mantendo foco em #globalSearch; 2º Escape restaura trigger
  await pageA.focus('#syncButton');
  await pageA.keyboard.press('Control+k');
  await pageA.waitForFunction(() => document.activeElement?.id === 'globalSearch', null, { timeout: 5_000 });
  await pageA.fill('#globalSearch', SENTINEL);
  await pageA.waitForSelector('#globalSearchPalette:not(.hidden)', { timeout: 5_000 });

  await pageA.keyboard.press('Escape');
  await pageA.waitForSelector('#globalSearchPalette.hidden', { timeout: 5_000 });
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
  await pageA.waitForSelector('#officeSetupBackdrop.hidden', { timeout: 5_000 });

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
  await pageA.waitForSelector('#profileSettingsBackdrop.hidden', { timeout: 5_000 });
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
