// Regressão de layout/acessibilidade da barra de situação, do diálogo de conflito e do
// bloqueio de ações da toolbar em estado não pronto. Dados 100% sintéticos.
import assert from 'node:assert/strict';
import { prepareUiV2Page, startUiV2Session } from './ui_v2_helpers.mjs';

const CONFLICT_DETAIL = 'Não foi possível salvar: o mesmo dado mudou em outro lugar. Suas alterações continuam nesta tela.';

function rectsOverlap(a, b) {
  return a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y;
}

async function dismissFirstSteps(page) {
  await page.locator('[data-first-steps-hide]').click({ timeout: 700 }).catch(() => {});
}

async function dispatchConflict(page) {
  await page.evaluate(message => {
    window.dispatchEvent(new CustomEvent('atrium:store-persistence-conflict', { detail: { message } }));
  }, CONFLICT_DETAIL);
}

async function measureStatusAction(page) {
  return page.evaluate(() => {
    const bar = document.getElementById('systemStatusBar');
    const action = document.getElementById('systemStatusAction');
    const detail = document.getElementById('systemStatusDetail');
    const r = action.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    const dr = detail.getBoundingClientRect();
    return {
      text: action.textContent.trim(),
      action: { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom, scrollWidth: action.scrollWidth, clientWidth: action.clientWidth },
      bar: { x: br.x, y: br.y, width: br.width, height: br.height, right: br.right, bottom: br.bottom },
      detail: { x: dr.x, y: dr.y, width: dr.width, height: dr.height, right: dr.right, bottom: dr.bottom },
      overflowX: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth
    };
  });
}

function assertActionGeometry(measured, viewportWidth, expectedText) {
  assert.equal(measured.text, expectedText);
  const touch = viewportWidth <= 860;
  assert.ok(measured.action.width >= 90, `${viewportWidth}px: botão da barra estreito (${measured.action.width}px).`);
  assert.ok(measured.action.width <= measured.bar.width * 0.6, `${viewportWidth}px: botão da barra esticado (${measured.action.width}px de ${measured.bar.width}px).`);
  assert.ok(Math.round(measured.action.height) >= (touch ? 44 : 30), `${viewportWidth}px: alvo do botão abaixo do mínimo (${measured.action.height}px).`);
  assert.ok(measured.action.x >= measured.bar.x - 1 && measured.action.right <= measured.bar.right + 1, `${viewportWidth}px: botão fora da barra horizontalmente.`);
  assert.ok(measured.action.y >= measured.bar.y - 1 && measured.action.bottom <= measured.bar.bottom + 1, `${viewportWidth}px: botão fora da barra verticalmente.`);
  assert.ok(measured.action.scrollWidth <= measured.action.clientWidth + 1, `${viewportWidth}px: texto vaza do botão (${measured.action.scrollWidth} > ${measured.action.clientWidth}).`);
  assert.equal(rectsOverlap(measured.action, measured.detail), false, `${viewportWidth}px: botão sobrepõe o texto da barra.`);
  assert.ok(measured.overflowX <= 1, `${viewportWidth}px: overflow horizontal global (${measured.overflowX}px).`);
}

const session = await startUiV2Session();
try {
  // 1. Geometria e interação do botão da barra em claro/escuro, desktop 1280 e mobile 390.
  for (const theme of ['light', 'dark']) {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const context = await session.createContext({ viewport });
      try {
        const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme });
        await dismissFirstSteps(page);
        await dispatchConflict(page);
        await page.locator('#systemStatusAction').waitFor({ state: 'visible' });
        const measured = await measureStatusAction(page);
        assertActionGeometry(measured, viewport.width, 'Resolver conflito');

        // Abre pelo botão, foco inicial no diálogo e fechamento devolve foco ao gatilho.
        await page.locator('#systemStatusAction').click();
        await page.locator('#conflictResolutionModalBackdrop .v2-conflict-dialog').waitFor();
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'btnConflictKeepLocal');
        await page.locator('#btnConflictClose').click();
        await page.locator('#conflictResolutionModalBackdrop').waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'systemStatusAction');
        assert.equal(await page.evaluate(() => document.getElementById('appShell').hasAttribute('inert')), false);
        assert.deepEqual(pageErrors, [], `${theme} ${viewport.width}px: pageerror (${pageErrors.join(' | ')})`);
      } finally {
        await context.close();
      }
    }
  }

  // 2. LOAD_FAILED em 390px: botão "Tentar novamente" respeita geometria, #syncButton fica
  //    desabilitado/inerte, syncAll() não sobrescreve a barra e retry bem-sucedido restaura tudo.
  {
    const context = await session.createContext({ viewport: { width: 390, height: 844 } });
    let failState = true;
    await context.route('**/api/state', route => (failState ? route.abort() : route.continue()));
    try {
      const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
      await page.locator('#view-dashboard .v2-view-loading-shell.is-error').waitFor();
      await page.locator('#systemStatusAction').waitFor({ state: 'visible' });
      assertActionGeometry(await measureStatusAction(page), 390, 'Tentar novamente');

      const blockedSync = await page.evaluate(async () => {
        const syncBtn = document.getElementById('syncButton');
        const agendaSyncBtn = document.getElementById('agendaSyncButton');
        const labelBefore = document.getElementById('systemStatusLabel')?.textContent?.trim() || '';
        const syncResult = await window.Atrium.App.syncAll();
        const detailAfter = document.getElementById('systemStatusDetail')?.textContent?.trim() || '';
        const actionBtn = document.getElementById('systemStatusAction');
        return {
          labelBefore,
          syncDisabled: syncBtn?.disabled === true,
          syncInert: syncBtn?.hasAttribute('inert') === true,
          agendaSyncDisabled: agendaSyncBtn ? agendaSyncBtn.disabled === true : true,
          agendaSyncInert: agendaSyncBtn ? agendaSyncBtn.hasAttribute('inert') === true : true,
          syncResult,
          detailAfter,
          actionHidden: actionBtn?.hidden === true,
          actionText: actionBtn?.textContent?.trim() || ''
        };
      });
      assert.equal(blockedSync.labelBefore, 'Falha ao carregar os dados', 'LOAD_FAILED não pode exibir "Alterações não salvas".');
      assert.equal(blockedSync.syncDisabled, true, '#syncButton deve ficar desabilitado em LOAD_FAILED.');
      assert.equal(blockedSync.syncInert, true, '#syncButton deve ficar inert em LOAD_FAILED.');
      assert.equal(blockedSync.agendaSyncDisabled, true, '#agendaSyncButton deve ficar desabilitado em LOAD_FAILED.');
      assert.equal(blockedSync.agendaSyncInert, true, '#agendaSyncButton deve ficar inert em LOAD_FAILED.');
      assert.equal(blockedSync.syncResult, false, 'App.syncAll() deve abortar em estado bloqueado.');
      assert.notEqual(blockedSync.detailAfter, 'Pronto', 'App.syncAll() não pode sobrescrever a barra para "Pronto" em LOAD_FAILED.');
      assert.equal(blockedSync.actionHidden, false, 'App.syncAll() não pode ocultar #systemStatusAction em LOAD_FAILED.');
      assert.equal(blockedSync.actionText, 'Tentar novamente');

      // Libera /api/state e aciona retry via #systemStatusAction: restaura syncButton, quick-add e toolbar-actions.
      failState = false;
      await page.locator('#systemStatusAction').click();
      await page.locator('#view-dashboard .v2-view-loading-shell.is-error').waitFor({ state: 'detached', timeout: 10_000 });
      const restored = await page.evaluate(() => {
        const syncBtn = document.getElementById('syncButton');
        const agendaSyncBtn = document.getElementById('agendaSyncButton');
        const quick = document.querySelector('.quick-add');
        const actions = document.querySelector('#view-dashboard .section-toolbar .toolbar-actions');
        return {
          stateStatus: window.Atrium.Store.stateStatus,
          shellPending: document.getElementById('appShell')?.getAttribute('data-state-pending'),
          syncDisabled: syncBtn?.disabled === true,
          syncInert: syncBtn?.hasAttribute('inert') === true,
          agendaSyncDisabled: agendaSyncBtn ? agendaSyncBtn.disabled === true : false,
          agendaSyncInert: agendaSyncBtn ? agendaSyncBtn.hasAttribute('inert') === true : false,
          quickInert: quick?.hasAttribute('inert') === true,
          actionsInert: actions?.hasAttribute('inert') === true
        };
      });
      assert.ok(['READY', 'NEW_INSTALL'].includes(restored.stateStatus), `Retry deve restaurar estado pronto (recebido ${restored.stateStatus}).`);
      assert.equal(restored.shellPending, null);
      assert.equal(restored.syncDisabled, false, '#syncButton deve ser reabilitado após retry bem-sucedido.');
      assert.equal(restored.syncInert, false, '#syncButton não pode permanecer inert após retry.');
      assert.equal(restored.agendaSyncDisabled, false, '#agendaSyncButton deve ser reabilitado após retry.');
      assert.equal(restored.agendaSyncInert, false, '#agendaSyncButton não pode permanecer inert após retry.');
      assert.equal(restored.quickInert, false, '.quick-add deve ser restaurado após retry.');
      assert.equal(restored.actionsInert, false, '.toolbar-actions deve ser restaurado após retry.');
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  }

  // 3. Ferramenta bloqueada, fundo inerte, scroll travado, foco contido em busy e sucesso
  //    com gatilho oculto devolvendo foco para a aplicação.
  {
    const context = await session.createContext({ viewport: { width: 1280, height: 900 } });
    try {
      const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
      await dismissFirstSteps(page);
      await dispatchConflict(page);
      await page.locator('#systemStatusAction').click();
      await page.locator('#conflictResolutionModalBackdrop .v2-conflict-dialog').waitFor();

      const opened = await page.evaluate(() => ({
        inert: document.getElementById('appShell').hasAttribute('inert'),
        bodyOverflow: document.body.style.overflow,
        dialogBusy: document.querySelector('.v2-conflict-dialog').getAttribute('aria-busy'),
        active: document.activeElement?.id
      }));
      assert.equal(opened.inert, true, 'Fundo precisa ficar inerte com o diálogo aberto.');
      assert.equal(opened.bodyOverflow, 'hidden', 'Scroll do body precisa ficar travado com o diálogo aberto.');
      assert.equal(opened.dialogBusy, null);
      assert.equal(opened.active, 'btnConflictKeepLocal');

      // Tab e Shift+Tab não escapam do modal.
      for (let index = 0; index < 6; index++) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.querySelector('.v2-conflict-dialog').contains(document.activeElement)), true, `Tab ${index + 1} escapou do modal.`);
      }
      for (let index = 0; index < 4; index++) {
        await page.keyboard.press('Shift+Tab');
        assert.equal(await page.evaluate(() => document.querySelector('.v2-conflict-dialog').contains(document.activeElement)), true, `Shift+Tab ${index + 1} escapou do modal.`);
      }

      // Busy prolongado: botões desabilitados, aria-busy e foco permanece no diálogo.
      await page.evaluate(() => {
        window.Atrium.Store.rebaseOnServerState = async () => {
          await new Promise(resolve => setTimeout(resolve, 450));
          window.Atrium.Store.lastRebaseFailure = 'network';
          return false;
        };
      });
      await page.locator('#btnConflictKeepLocal').click();
      await page.waitForFunction(() => document.querySelector('.v2-conflict-dialog')?.getAttribute('aria-busy') === 'true');
      const busy = await page.evaluate(() => ({
        allDisabled: [...document.querySelectorAll('.v2-conflict-dialog button')].every(button => button.disabled),
        inside: document.querySelector('.v2-conflict-dialog').contains(document.activeElement),
        activeTag: document.activeElement?.tagName,
        activeClass: document.activeElement?.className || ''
      }));
      assert.equal(busy.allDisabled, true);
      assert.equal(busy.inside, true, 'Foco não pode cair no body durante o busy.');
      assert.match(busy.activeClass, /v2-conflict-dialog/);
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('.v2-conflict-dialog').contains(document.activeElement)), true, 'Tab durante busy não pode escapar.');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.querySelector('.v2-conflict-dialog').contains(document.activeElement)), true, 'Shift+Tab durante busy não pode escapar.');

      // Resultado de rede: modal permanece aberto com mensagem e controles reabilitados.
      await page.waitForFunction(() => document.querySelector('.v2-conflict-dialog')?.getAttribute('aria-busy') !== 'true');
      const failed = await page.evaluate(() => ({
        open: Boolean(document.querySelector('.v2-conflict-dialog')),
        status: document.getElementById('conflictResolutionStatus')?.textContent || '',
        anyDisabled: [...document.querySelectorAll('.v2-conflict-dialog button')].some(button => button.disabled)
      }));
      assert.equal(failed.open, true);
      assert.match(failed.status, /Não foi possível falar com o servidor/);
      assert.equal(failed.anyDisabled, false);

      // Escape fecha e devolve o foco ao gatilho ainda visível.
      await page.keyboard.press('Escape');
      await page.locator('#conflictResolutionModalBackdrop').waitFor({ state: 'detached' });
      const afterEscape = await page.evaluate(() => ({
        active: document.activeElement?.id,
        inert: document.getElementById('appShell').hasAttribute('inert'),
        bodyOverflow: document.body.style.overflow
      }));
      assert.equal(afterEscape.active, 'systemStatusAction');
      assert.equal(afterEscape.inert, false);
      assert.equal(afterEscape.bodyOverflow, '');

      // Sucesso via "Recarregar versão do servidor": a barra oculta o gatilho; o foco vai
      // para um destino visível (#appMain), não para o body.
      await page.locator('#systemStatusAction').click();
      await page.locator('#conflictResolutionModalBackdrop .v2-conflict-dialog').waitFor();
      await page.locator('#btnConflictUseServer').click();
      await page.locator('#conflictResolutionModalBackdrop').waitFor({ state: 'detached', timeout: 10000 });
      const afterSuccess = await page.evaluate(() => ({
        activeId: document.activeElement?.id,
        activeTag: document.activeElement?.tagName,
        inert: document.getElementById('appShell').hasAttribute('inert'),
        bodyOverflow: document.body.style.overflow,
        actionHidden: document.getElementById('systemStatusAction')?.hidden === true
      }));
      assert.equal(afterSuccess.inert, false, 'Inert precisa ser removido após o sucesso.');
      assert.equal(afterSuccess.bodyOverflow, '', 'Scroll do body precisa ser restaurado após o sucesso.');
      assert.notEqual(afterSuccess.activeTag, 'BODY', 'Foco não pode ficar no body após o sucesso.');
      assert.equal(afterSuccess.activeId, 'appMain', 'Sem gatilho visível, o foco volta para o conteúdo principal.');
      assert.equal(afterSuccess.actionHidden, true);
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  }

  // 4. Estado bloqueado: toolbar e "Novo" não oferecem ação; título/contexto permanecem.
  {
    const context = await session.createContext({ viewport: { width: 1280, height: 900 } });
    await context.route('**/api/state', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ stateStatus: 'RECOVERY_REQUIRED' })
    }));
    try {
      const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
      await page.locator('#view-dashboard .v2-view-loading-shell.is-error').waitFor();
      const locked = await page.evaluate(() => {
        const section = document.getElementById('view-dashboard');
        const actions = section.querySelector('.section-toolbar .toolbar-actions');
        const button = document.getElementById('btnDashboardNewTask');
        const quick = document.querySelector('.quick-add');
        const toolbar = section.querySelector('.section-toolbar');
        return {
          stateStatus: window.Atrium.Store.stateStatus,
          pending: section.getAttribute('data-state-pending'),
          shellPending: document.getElementById('appShell').getAttribute('data-state-pending'),
          actionsInert: actions?.hasAttribute('inert') === true,
          buttonVisibility: button ? getComputedStyle(button).visibility : null,
          buttonPointer: button ? getComputedStyle(button).pointerEvents : null,
          quickInert: quick?.hasAttribute('inert') === true,
          quickVisibility: quick ? getComputedStyle(quick).visibility : null,
          toolbarText: toolbar?.textContent.trim() || '',
          blockedScreen: section.querySelector('.v2-view-loading-shell.is-error')?.textContent || ''
        };
      });
      assert.equal(locked.stateStatus, 'RECOVERY_REQUIRED');
      assert.equal(locked.pending, '1');
      assert.equal(locked.shellPending, '1');
      assert.equal(locked.actionsInert, true);
      assert.equal(locked.buttonVisibility, 'hidden');
      assert.equal(locked.buttonPointer, 'none');
      assert.equal(locked.quickInert, true);
      assert.equal(locked.quickVisibility, 'hidden');
      assert.match(locked.toolbarText, /Hoje|Hoje,/, 'O contexto/título da toolbar continua legível.');
      assert.match(locked.blockedScreen, /precisam de recuperação/);
      await page.evaluate(() => document.getElementById('btnDashboardNewTask')?.focus());
      assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'btnDashboardNewTask', 'Ação da toolbar não pode receber foco em estado bloqueado.');
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  }

  // 5. Conflito 409 ao salvar no #modalBackdrop: fecha #modalBackdrop sem cobrir
  //    "Resolver conflito", abre o diálogo de conflito e preserva o valor editado no Store.
  {
    const context = await session.createContext({ viewport: { width: 1280, height: 900 } });
    let forceConflict = false;
    let serverContactName = 'Contato Conflito Servidor';
    let serverRevision = 'rev-modal-409-server';
    await context.route('**/api/state', async route => {
      const request = route.request();
      if (!forceConflict) return route.continue();
      if (request.method() === 'POST' || request.method() === 'PUT') {
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Conflict', currentRevision: serverRevision })
        });
      }
      if (request.method() === 'GET') {
        const upstream = await route.fetch();
        const payload = await upstream.json();
        const contacts = Array.isArray(payload.state?.contacts) ? payload.state.contacts : [];
        const existing = contacts.find(item => item.id === 'contact-modal-409');
        if (existing) existing.name = serverContactName;
        else contacts.unshift({ id: 'contact-modal-409', name: serverContactName, role: 'cliente', type: 'cliente', email: 'conflito@example.test', updatedAt: '2026-12-20T12:00:00.000Z' });
        payload.state = { ...(payload.state || {}), contacts };
        payload.revision = serverRevision;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(payload)
        });
      }
      return route.continue();
    });
    try {
      const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
      await dismissFirstSteps(page);
      await page.evaluate(async () => {
        window.Atrium.Store.upsert('contacts', {
          id: 'contact-modal-409',
          name: 'Contato Base 409',
          role: 'cliente',
          type: 'cliente',
          email: 'conflito@example.test',
          updatedAt: '2026-12-20T11:00:00.000Z'
        });
        window.Atrium.Store.save();
        await window.Atrium.Store.flush();
      });

      forceConflict = true;
      await page.evaluate(() => {
        const contact = window.Atrium.Store.state.contacts.find(item => item.id === 'contact-modal-409');
        window.Atrium.App.openContactModal(contact);
      });
      await page.locator('#modalBackdrop:not(.hidden)').waitFor();
      await page.locator('#modalForm [name="name"]').fill('Contato Editado Contra 409');
      await page.locator('#modalForm button[type="submit"]').click();

      await page.locator('#modalBackdrop.hidden').waitFor({ state: 'attached', timeout: 10_000 });
      await page.locator('#conflictResolutionModalBackdrop .v2-conflict-dialog').waitFor({ state: 'visible', timeout: 10_000 });
      const duringConflict = await page.evaluate(() => ({
        modalHidden: document.getElementById('modalBackdrop')?.classList.contains('hidden') === true,
        storedName: window.Atrium.Store.state.contacts.find(item => item.id === 'contact-modal-409')?.name || null
      }));
      assert.equal(duringConflict.modalHidden, true, '#modalBackdrop deve fechar no 409 sem cobrir a resolução de conflito.');
      assert.equal(duringConflict.storedName, 'Contato Editado Contra 409', 'A alteração digitada no modal deve permanecer preservada no Store.');

      // Fechando o diálogo de conflito com Escape, o botão "Resolver conflito" na barra de status fica desobstruído.
      await page.keyboard.press('Escape');
      await page.locator('#conflictResolutionModalBackdrop').waitFor({ state: 'detached' });
      await page.locator('#systemStatusAction').waitFor({ state: 'visible' });
      const unobstructed = await page.evaluate(() => {
        const action = document.getElementById('systemStatusAction');
        const rect = action.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2));
        return {
          text: action.textContent.trim(),
          clickable: Boolean(hit && (hit === action || action.contains(hit))),
          storedName: window.Atrium.Store.state.contacts.find(item => item.id === 'contact-modal-409')?.name || null
        };
      });
      assert.equal(unobstructed.text, 'Resolver conflito');
      assert.equal(unobstructed.clickable, true, '"Resolver conflito" precisa ficar totalmente desobstruído.');
      assert.equal(unobstructed.storedName, 'Contato Editado Contra 409', 'Fechar o diálogo com Escape preserva o draft local.');
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  }
} finally {
  await session.stop();
}

console.log('ui_v2_state_screens_browser.mjs: PASS');
