import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { generateTotp } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const SYNTH_USER = 'master.r22a';
const SYNTH_PASS = 'Synthetic-R22A-Password-2026!';
const SYNTH_PROCESS_CNJ = '5000001-22.2026.8.21.0001';
const SYNTH_PROCESS_ID = 'proc-r22a-01';
const SYNTH_TASK_IMPORTANT_ID = 'task-r22a-imp';
const SYNTH_TASK_MOVE_ID = 'task-r22a-move';

function isoDaysFromNow(days) {
  const date = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function assertSecurityHeaders(response, label) {
  assert.ok(response.headers.get('content-security-policy'), `${label}: CSP ausente`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff', `${label}: nosniff ausente`);
  assert.equal(response.headers.get('x-frame-options'), 'DENY', `${label}: X-Frame-Options ausente`);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer', `${label}: Referrer-Policy ausente`);
}

async function setupWorkspaceAndSeed(baseUrl) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username: SYNTH_USER,
    displayName: 'Advogada Teste R22A',
    email: 'master-r22a@example.test',
    workspaceName: 'Escritório Sintético R22A',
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
  const state = statePayload.state && typeof statePayload.state === 'object' ? statePayload.state : {};
  const nowIso = new Date().toISOString();

  state.settings = {
    ...(state.settings || {}),
    officeName: 'Escritório Sintético R22A',
    officeSlogan: 'Sociedade Sintética de Teste',
    productTourCompleted: true,
    productTourDismissed: true,
    onboardingCompleted: true
  };
  state.contacts = [
    {
      id: 'ct-r22a-01',
      name: 'Cliente Teste R22A',
      type: 'Cliente',
      email: 'cliente-r22a@example.test',
      phone: '(51) 90000-0022',
      document: '000.000.000-00',
      createdAt: nowIso
    }
  ];
  state.processes = [
    {
      id: SYNTH_PROCESS_ID,
      number: SYNTH_PROCESS_CNJ,
      client: 'Cliente Teste R22A',
      court: 'TJRS',
      actionType: 'Ação Sintética Ordinária',
      status: 'Ativo',
      responsible: 'Advogada Teste R22A',
      createdAt: nowIso,
      updatedAt: nowIso
    }
  ];
  state.tasks = [
    {
      id: SYNTH_TASK_IMPORTANT_ID,
      title: 'Revisar petição importante R22A',
      description: 'Tarefa sintética com prioridade importante e processo vinculado',
      status: 'triagem',
      priority: 'importante',
      type: 'prazo',
      client: 'Cliente Teste R22A',
      process: SYNTH_PROCESS_CNJ,
      processId: SYNTH_PROCESS_ID,
      actionType: 'Ação Sintética Ordinária',
      responsible: 'Advogada Teste R22A',
      deadline: isoDaysFromNow(2),
      timeEntries: [],
      createdAt: nowIso,
      updatedAt: '2026-12-20T10:00:00.000Z'
    },
    {
      id: SYNTH_TASK_MOVE_ID,
      title: 'Conferir movimentação offline R22A',
      description: 'Tarefa sintética para rollback de moveTask',
      status: 'triagem',
      priority: 'normal',
      type: 'tarefa',
      client: 'Cliente Teste R22A',
      process: SYNTH_PROCESS_CNJ,
      processId: SYNTH_PROCESS_ID,
      responsible: 'Advogada Teste R22A',
      deadline: isoDaysFromNow(4),
      timeEntries: [],
      createdAt: nowIso,
      updatedAt: '2026-12-20T11:30:00.000Z'
    }
  ];
  state.agenda = [
    {
      id: 'ag-r22a-01',
      title: 'Audiência sintética R22A',
      date: isoDaysFromNow(1),
      time: '14:00',
      type: 'audiencia',
      client: 'Cliente Teste R22A',
      process: SYNTH_PROCESS_CNJ,
      createdAt: nowIso
    },
    {
      id: 'ag-r22a-02',
      title: 'Reunião sintética R22A',
      date: isoDaysFromNow(2),
      time: '10:30',
      type: 'reuniao',
      client: 'Cliente Teste R22A',
      createdAt: nowIso
    }
  ];

  const putRes = await postJson(`${baseUrl}/api/state`, {
    state,
    expectedRevision: statePayload.revision
  }, headers);
  assert.equal(putRes.status, 200, 'POST /api/state seed deve responder 200');
  return { cookie, headers, manualSecret: setup.manualSecret, baseStep };
}

async function loginInBrowser(page, baseUrl, manualSecret, baseStep) {
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#authLoginForm.active', { timeout: 15_000 });
  await page.fill('#authLoginForm input[name="username"]', SYNTH_USER);
  await page.fill('#authLoginForm input[name="password"]', SYNTH_PASS);
  await page.fill('#authLoginForm input[name="code"]', generateTotp(manualSecret, baseStep));
  await page.click('#authLoginForm button[type="submit"]');
  await page.waitForSelector('#appShell:not(.hidden)', { timeout: 20_000 });
  await page.waitForFunction(() => window.Atrium?.Store?.stateStatus === 'READY', { timeout: 15_000 });
  await page.evaluate(() => {
    window.Atrium?.App?.markProductTourDone?.();
    const tour = document.getElementById('productTour');
    if (tour) {
      tour.querySelector('button[data-tour-skip], button[data-action="skip"], button[data-action="close"], .tour-close, .button.ghost')?.click();
      tour.remove();
    }
    document.getElementById('appShell')?.removeAttribute('inert');
  });
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    const tour = document.getElementById('productTour');
    if (tour) {
      tour.querySelector('button[data-tour-skip], button[data-action="skip"], button[data-action="close"], .tour-close, .button.ghost')?.click();
      tour.remove();
    }
    document.getElementById('appShell')?.removeAttribute('inert');
  });
}

async function measureContrast(page, selector) {
  return page.evaluate(sel => {
    function parseRgba(str) {
      const m = String(str || '').match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i);
      if (!m) return null;
      return {
        r: Number(m[1]),
        g: Number(m[2]),
        b: Number(m[3]),
        a: m[4] !== undefined ? Number(m[4]) : 1
      };
    }
    function composite(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1
      };
    }
    function effectiveBg(el) {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const c = parseRgba(getComputedStyle(cur).backgroundColor);
        if (c && c.a > 0) layers.push(c);
        if (c && c.a >= 0.999) break;
        cur = cur.parentElement;
      }
      let bg = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        bg = composite(layers[i], bg);
      }
      return bg;
    }
    function lum({ r, g, b }) {
      const ch = [r, g, b].map(v => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    }
    const el = document.querySelector(sel);
    if (!el) return { found: false, selector: sel };
    const style = getComputedStyle(el);
    const fgRaw = parseRgba(style.color);
    const bg = effectiveBg(el);
    const fg = fgRaw && fgRaw.a < 1 ? composite(fgRaw, bg) : fgRaw;
    const [l1, l2] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    const ratio = (l1 + 0.05) / (l2 + 0.05);
    return {
      found: true,
      selector: sel,
      text: el.textContent.trim().slice(0, 40),
      color: style.color,
      bg: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
      ratio: Number(ratio.toFixed(2))
    };
  }, selector);
}

test('Rodada 22A — Regressão integral dos 10 achados da Rodada 19B', { timeout: 120_000 }, async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r22a-test-'));
  let server = null;
  let browser = null;

  try {
    server = await startTestServer({
      dataDirectory: tmpDir,
      env: { ATRIUM_MOCK_SMTP: 'true', TZ: 'America/Sao_Paulo' }
    });
    const { cookie, manualSecret, baseStep } = await setupWorkspaceAndSeed(server.baseUrl);

    await t.test('R19B-P2-02 (HTTP): Cache-Control seguro no sprite SVG e ativos versionados, no-store em HTML e /api/*', async () => {
      const versionedSprite = await fetch(`${server.baseUrl}/assets/icons/atrium-ui-icons.svg?v=3.5.0`);
      assert.equal(versionedSprite.status, 200);
      assert.equal(versionedSprite.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assertSecurityHeaders(versionedSprite, 'sprite versionado');

      const unversionedSprite = await fetch(`${server.baseUrl}/assets/icons/atrium-ui-icons.svg`);
      assert.equal(unversionedSprite.status, 200);
      assert.equal(unversionedSprite.headers.get('cache-control'), 'public, max-age=86400');
      assertSecurityHeaders(unversionedSprite, 'sprite sem ?v=');

      const versionedCss = await fetch(`${server.baseUrl}/css/views/ui-v2/tasks.css?v=3.6.1-r22a.1`);
      assert.equal(versionedCss.status, 200);
      assert.equal(versionedCss.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assertSecurityHeaders(versionedCss, 'css versionado');

      const unversionedCss = await fetch(`${server.baseUrl}/css/views/ui-v2/tasks.css`);
      assert.equal(unversionedCss.status, 200);
      assert.equal(unversionedCss.headers.get('cache-control'), 'no-store, private');

      const htmlRes = await fetch(`${server.baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get('cache-control'), 'no-store, private');
      assertSecurityHeaders(htmlRes, 'index.html');

      const apiRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } });
      assert.equal(apiRes.status, 200);
      const apiCacheControl = String(apiRes.headers.get('cache-control') || '').toLowerCase();
      assert.ok(apiCacheControl.includes('private') && (apiCacheControl.includes('no-store') || apiCacheControl.includes('no-cache')), `/api/state Cache-Control inválido: ${apiCacheControl}`);
      assertSecurityHeaders(apiRes, '/api/state');
    });

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    const failedSpriteRequests = [];
    page.on('requestfailed', req => {
      if (req.url().includes('atrium-ui-icons.svg')) {
        failedSpriteRequests.push({ url: req.url(), failure: req.failure()?.errorText || 'unknown' });
      }
    });

    await loginInBrowser(page, server.baseUrl, manualSecret, baseStep);

    await t.test('R19B-P1-01 e R19B-P1-02: Teclado nos lembretes do Dashboard e badges de processo em Dashboard e Tarefas', async () => {
      await page.evaluate(() => window.Atrium.App.switchView('dashboard'));
      await page.waitForSelector('#dashboardRemindersList .dashboard-reminder-item', { timeout: 5_000 });

      const reminderInfo = await page.evaluate(() => {
        const el = document.querySelector('#dashboardRemindersList .dashboard-reminder-item');
        return el ? { tagName: el.tagName, type: el.getAttribute('type'), count: document.querySelectorAll('#dashboardRemindersList .dashboard-reminder-item').length } : null;
      });
      assert.equal(reminderInfo?.tagName, 'BUTTON', 'Lembrete do Dashboard deve ser <button>');
      assert.equal(reminderInfo?.type, 'button', 'Lembrete do Dashboard deve ter type="button"');
      assert.ok(reminderInfo.count >= 1);

      const firstReminder = page.locator('#dashboardRemindersList .dashboard-reminder-item').first();
      await firstReminder.scrollIntoViewIfNeeded();
      await firstReminder.focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('#modalBackdrop:not(.hidden)', { state: 'attached', timeout: 5_000 });
      await page.click('#modalClose');
      await page.waitForSelector('#modalBackdrop.hidden', { state: 'attached', timeout: 5_000 });

      await firstReminder.focus();
      await page.keyboard.press('Space');
      await page.waitForSelector('#modalBackdrop:not(.hidden)', { state: 'attached', timeout: 5_000 });
      await page.click('#modalClose');
      await page.waitForSelector('#modalBackdrop.hidden', { state: 'attached', timeout: 5_000 });

      // Dashboard process badge
      const dashBadgeInfo = await page.evaluate(() => {
        const el = document.querySelector('#view-dashboard [data-dashboard-process-open]');
        return el ? { tagName: el.tagName, type: el.getAttribute('type'), ariaLabel: el.getAttribute('aria-label') } : null;
      });
      assert.equal(dashBadgeInfo?.tagName, 'BUTTON', 'Badge de processo no Dashboard deve ser <button>');
      assert.equal(dashBadgeInfo?.type, 'button');
      assert.match(dashBadgeInfo?.ariaLabel || '', /Abrir processo/i);

      await page.locator('#view-dashboard [data-dashboard-process-open]').first().focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('#processInspectorBackdrop:not(.hidden)', { timeout: 5_000 });
      const taskModalOpenedFromDash = await page.evaluate(() => !document.getElementById('modalBackdrop')?.classList.contains('hidden'));
      assert.equal(taskModalOpenedFromDash, false, 'Abrir processo pela badge no Dashboard não deve abrir modal de tarefa');
      await page.waitForTimeout(100);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#processInspectorBackdrop.hidden', { state: 'attached', timeout: 5_000 });

      // Tasks view process badge (click + keyboard)
      await page.evaluate(() => {
        window.Atrium.App.switchView('kanban');
        document.getElementById('taskListViewButton')?.click();
      });
      await page.waitForSelector('#taskList .task-context-badge.process[data-dashboard-process-open]', { timeout: 5_000 });

      const taskBadgeInfo = await page.evaluate(() => {
        const el = document.querySelector('#taskList .task-context-badge.process[data-dashboard-process-open]');
        return el ? { tagName: el.tagName, type: el.getAttribute('type'), ariaLabel: el.getAttribute('aria-label') } : null;
      });
      assert.equal(taskBadgeInfo?.tagName, 'BUTTON', 'Badge de processo em Tarefas deve ser <button>');
      assert.equal(taskBadgeInfo?.type, 'button');
      assert.match(taskBadgeInfo?.ariaLabel || '', /Abrir processo/i);

      const taskProcessBadge = page.locator('#taskList .task-context-badge.process[data-dashboard-process-open]').first();
      await taskProcessBadge.click();
      await page.waitForSelector('#processInspectorBackdrop:not(.hidden)', { timeout: 5_000 });
      const taskModalOpenedByClick = await page.evaluate(() => !document.getElementById('modalBackdrop')?.classList.contains('hidden'));
      assert.equal(taskModalOpenedByClick, false, 'Clique na badge de processo em Tarefas não deve abrir modal de tarefa');
      const inspectorText = await page.locator('#processInspector').textContent();
      assert.ok(inspectorText.includes(SYNTH_PROCESS_CNJ), 'Inspetor deve exibir o processo vinculado');
      await page.waitForTimeout(100);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#processInspectorBackdrop.hidden', { state: 'attached', timeout: 5_000 });

      // Keyboard Space on Tasks process badge
      await page.evaluate(() => window.Atrium.App.switchView('kanban'));
      await page.waitForSelector('#taskList .task-context-badge.process[data-dashboard-process-open]', { timeout: 5_000 });
      await taskProcessBadge.focus();
      await page.keyboard.press('Space');
      await page.waitForSelector('#processInspectorBackdrop:not(.hidden)', { timeout: 5_000 });
      await page.waitForTimeout(100);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#processInspectorBackdrop.hidden', { state: 'attached', timeout: 5_000 });
    });

    await t.test('R19B-P2-04, R19B-P2-05, R19B-P3-01: Contraste WCAG AA >= 4,5:1 em Light e Dark', async () => {
      const results = {};
      for (const theme of ['light', 'dark']) {
        await page.evaluate(tName => {
          document.documentElement.dataset.theme = tName;
        }, theme);
        await page.waitForTimeout(150);

        await page.evaluate(() => {
          window.Atrium.App.switchView('kanban');
          document.getElementById('taskListViewButton')?.click();
        });
        await page.waitForSelector('.task-tag.priority-tag.priority-importante', { timeout: 5_000 });
        const importante = await measureContrast(page, '.task-tag.priority-tag.priority-importante');
        assert.equal(importante.found, true);
        assert.ok(importante.ratio >= 4.5, `[${theme}] badge Importante contraste ${importante.ratio}:1 < 4.5:1 (${importante.color} sobre ${importante.bg})`);

        await page.evaluate(() => document.getElementById('taskKanbanViewButton')?.click());
        await page.waitForSelector('.task-timelog.is-empty', { timeout: 5_000 });
        const timelog = await measureContrast(page, '.task-timelog.is-empty');
        assert.equal(timelog.found, true);
        assert.ok(timelog.ratio >= 4.5, `[${theme}] .task-timelog.is-empty contraste ${timelog.ratio}:1 < 4.5:1 (${timelog.color} sobre ${timelog.bg})`);

        await page.evaluate(() => {
          window.Atrium.App.switchView('configuration');
          document.getElementById('btnConfigMyProfile')?.click();
        });
        await page.waitForSelector('#profileSettingsBackdrop:not(.hidden)', { timeout: 5_000 });
        await page.waitForTimeout(250);
        const btnDelete = await measureContrast(page, '#btnProfileDelete');
        assert.equal(btnDelete.found, true);
        assert.ok(btnDelete.ratio >= 4.5, `[${theme}] #btnProfileDelete contraste ${btnDelete.ratio}:1 < 4.5:1 (${btnDelete.color} sobre ${btnDelete.bg})`);

        const bulletinsChip = await measureContrast(page, '#profileSettingsBackdrop .profile-bulletins-chip');
        assert.equal(bulletinsChip.found, true);
        assert.ok(bulletinsChip.ratio >= 4.5, `[${theme}] badge Boletins contraste ${bulletinsChip.ratio}:1 < 4.5:1 (${bulletinsChip.color} sobre ${bulletinsChip.bg})`);

        await page.locator('#profileSettingsClose').click();
        await page.waitForSelector('#profileSettingsBackdrop.hidden', { state: 'attached', timeout: 5_000 });
        results[theme] = { importante, timelog, btnDelete, bulletinsChip };
      }
      console.log('[R22A-WCAG]', JSON.stringify(results));
    });

    await t.test('R19B-P3-02: Desmontagem inativa de #view-prompts reduz nós DOM e preserva filtros com 0 vazamento de listeners', async () => {
      const getListeners = async () => {
        await cdp.send('HeapProfiler.collectGarbage');
        await cdp.send('HeapProfiler.collectGarbage');
        const { metrics } = await cdp.send('Performance.getMetrics');
        return metrics.find(m => m.name === 'JSEventListeners')?.value ?? 0;
      };

      await page.evaluate(() => window.Atrium.App.switchView('prompts'));
      await page.waitForSelector('#promptsGrid .prompt-library-card, #promptsGrid .prompt-card', { timeout: 5_000 });

      const inPrompts = await page.evaluate(() => ({
        gridChildren: document.getElementById('promptsGrid')?.childElementCount || 0,
        connectedNodes: document.querySelectorAll('*').length
      }));
      assert.ok(inPrompts.gridChildren > 10, `Esperava múltiplos cartões em #promptsGrid (atual=${inPrompts.gridChildren})`);

      await page.fill('#promptsSearchInput', 'peti');
      await page.waitForTimeout(100);
      const filteredBeforeLeave = await page.evaluate(() => document.getElementById('promptsCountDisplay')?.textContent || '');

      const baselineListeners = await getListeners();

      await page.evaluate(() => window.Atrium.App.switchView('dashboard'));
      await page.waitForTimeout(100);
      const afterLeave = await page.evaluate(() => ({
        gridChildren: document.getElementById('promptsGrid')?.childElementCount || 0,
        connectedNodes: document.querySelectorAll('*').length
      }));
      assert.equal(afterLeave.gridChildren, 0, '#promptsGrid deve ser esvaziado ao sair de #view-prompts');
      assert.ok(inPrompts.connectedNodes - afterLeave.connectedNodes >= 500, `Queda de nós DOM insuficiente: ${inPrompts.connectedNodes} -> ${afterLeave.connectedNodes}`);

      await page.evaluate(() => window.Atrium.App.switchView('prompts'));
      await page.waitForSelector('#promptsGrid .prompt-library-card, #promptsGrid .prompt-card', { timeout: 5_000 });
      const afterReturn = await page.evaluate(() => ({
        searchValue: document.getElementById('promptsSearchInput')?.value || '',
        countText: document.getElementById('promptsCountDisplay')?.textContent || '',
        gridChildren: document.getElementById('promptsGrid')?.childElementCount || 0
      }));
      assert.equal(afterReturn.searchValue, 'peti', 'Filtro de busca deve ser preservado ao retornar');
      assert.equal(afterReturn.countText, filteredBeforeLeave, 'Contagem filtrada deve ser preservada ao retornar');
      assert.ok(afterReturn.gridChildren > 0, 'Cartões devem ser re-renderizados ao retornar');

      // 5 alternâncias após estabilização para validar deltaListeners === 0
      const stableBaselineListeners = await getListeners();
      for (let i = 0; i < 5; i += 1) {
        await page.evaluate(() => window.Atrium.App.switchView('dashboard'));
        await page.evaluate(() => window.Atrium.App.switchView('prompts'));
      }
      const finalListeners = await getListeners();
      assert.equal(finalListeners - stableBaselineListeners, 0, `Vazamento de listeners detectado: ${stableBaselineListeners} -> ${finalListeners}`);

      await page.fill('#promptsSearchInput', '');
      await page.evaluate(() => window.Atrium.App.switchView('dashboard'));
      console.log('[R22A-PROMPTS-DOM]', JSON.stringify({
        inPromptsNodes: inPrompts.connectedNodes,
        afterLeaveNodes: afterLeave.connectedNodes,
        releasedNodes: inPrompts.connectedNodes - afterLeave.connectedNodes,
        baselineListeners: stableBaselineListeners,
        finalListeners
      }));
    });

    await t.test('R19B-P2-01, R19B-P2-02 (offline), R19B-P2-03, R19B-P3-03: Offline estável >8,5s, rollback limpo de moveTask, 0 falhas de sprite e auto-flush online', async () => {
      await page.evaluate(() => {
        window.Atrium.App.switchView('kanban');
        document.getElementById('taskListViewButton')?.click();
      });
      await page.waitForSelector(`select[data-task-list-move="${SYNTH_TASK_MOVE_ID}"]`, { timeout: 5_000 });

      const beforeMove = await page.evaluate(taskId => {
        const task = window.Atrium.Store.state.tasks.find(t => t.id === taskId);
        return {
          status: task?.status,
          updatedAt: task?.updatedAt,
          dirty: window.Atrium.Store.persistenceFingerprint() !== window.Atrium.Store.persistedFingerprint
        };
      }, SYNTH_TASK_MOVE_ID);
      assert.equal(beforeMove.dirty, false, 'Estado deve começar limpo antes do teste offline');

      failedSpriteRequests.length = 0;
      await context.setOffline(true);
      await page.waitForFunction(() => document.getElementById('systemStatusBar')?.dataset?.status === 'offline', { timeout: 5_000 });

      // Navega entre views offline para validar cache do sprite SVG
      await page.evaluate(() => {
        window.Atrium.App.switchView('dashboard');
        window.Atrium.App.switchView('processes');
        window.Atrium.App.switchView('kanban');
      });
      await page.waitForTimeout(300);
      assert.equal(failedSpriteRequests.length, 0, `Sprite SVG não deve falhar offline: ${JSON.stringify(failedSpriteRequests)}`);

      // Limpa toasts pré-existentes e dispara moveTask offline
      await page.evaluate(() => {
        document.querySelectorAll('.toast, #toastContainer > *').forEach(el => el.remove());
      });
      await page.selectOption(`select[data-task-list-move="${SYNTH_TASK_MOVE_ID}"]`, 'andamento');
      await page.waitForFunction(taskId => {
        const sel = document.querySelector(`select[data-task-list-move="${taskId}"]`);
        return sel && !sel.disabled && sel.value === 'triagem';
      }, SYNTH_TASK_MOVE_ID, { timeout: 8_000 });

      const afterRollback = await page.evaluate(taskId => {
        const task = window.Atrium.Store.state.tasks.find(t => t.id === taskId);
        const bar = document.getElementById('systemStatusBar');
        const toasts = [...document.querySelectorAll('.toast')].map(el => el.textContent.trim());
        return {
          status: task?.status,
          updatedAt: task?.updatedAt,
          dirty: window.Atrium.Store.persistenceFingerprint() !== window.Atrium.Store.persistedFingerprint,
          barStatus: bar?.dataset?.status,
          barHidden: bar?.classList.contains('is-transient-hidden'),
          toastCount: toasts.length,
          toasts
        };
      }, SYNTH_TASK_MOVE_ID);

      assert.equal(afterRollback.status, beforeMove.status, 'Status da tarefa deve voltar ao anterior');
      assert.equal(afterRollback.updatedAt, beforeMove.updatedAt, 'updatedAt deve ser restaurado no rollback de moveTask');
      assert.equal(afterRollback.dirty, false, 'Store não deve ficar sujo após rollback de moveTask');
      assert.ok(afterRollback.toastCount <= 1, `Não deve emitir toast duplicado (atual=${afterRollback.toastCount}: ${JSON.stringify(afterRollback.toasts)})`);
      assert.equal(afterRollback.barStatus, 'offline', '#systemStatusBar deve permanecer em offline após erro de persistência offline');
      assert.equal(afterRollback.barHidden, false, '#systemStatusBar deve permanecer visível offline');

      // Aguarda > 8,5s offline para confirmar que o timer de erro não oculta nem volta para ready
      await page.waitForTimeout(8_600);
      const afterWait = await page.evaluate(() => {
        const bar = document.getElementById('systemStatusBar');
        return {
          onLine: navigator.onLine,
          barStatus: bar?.dataset?.status,
          barHidden: bar?.classList.contains('is-transient-hidden'),
          ariaHidden: bar?.getAttribute('aria-hidden')
        };
      });
      assert.equal(afterWait.onLine, false);
      assert.equal(afterWait.barStatus, 'offline', 'Após 8,6s offline, barra deve continuar em data-status="offline"');
      assert.equal(afterWait.barHidden, false, 'Após 8,6s offline, barra não pode se auto-ocultar');
      assert.equal(afterWait.ariaHidden, null, 'Após 8,6s offline, barra não pode ter aria-hidden="true"');

      // Cria pendência legítima em memória offline e reconecta para validar auto-flush online
      await page.evaluate(taskId => {
        const task = window.Atrium.Store.state.tasks.find(t => t.id === taskId);
        task.notes = 'pendencia-auto-flush-r22a';
      }, SYNTH_TASK_MOVE_ID);

      const dirtyBeforeOnline = await page.evaluate(() => window.Atrium.Store.persistenceFingerprint() !== window.Atrium.Store.persistedFingerprint);
      assert.equal(dirtyBeforeOnline, true, 'Deve existir alteração pendente em memória antes de reconectar');

      await context.setOffline(false);
      await page.waitForFunction(() => window.Atrium.Store.persistenceFingerprint() === window.Atrium.Store.persistedFingerprint, { timeout: 10_000 });

      const verifyServerRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } });
      assert.equal(verifyServerRes.status, 200);
      const serverState = await verifyServerRes.json();
      const persistedTask = (serverState.state?.tasks || []).find(t => t.id === SYNTH_TASK_MOVE_ID);
      assert.equal(persistedTask?.notes, 'pendencia-auto-flush-r22a', 'Auto-flush ao reconectar online deve persistir pendência no servidor');
    });
  } finally {
    await browser?.close().catch(() => {});
    await server?.stop().catch(() => {});
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
