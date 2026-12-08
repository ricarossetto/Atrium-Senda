import assert from 'node:assert/strict';
import { createTasksFeature } from '../js/features/tasks.js';
import { prepareUiV2Page, startUiV2Session, switchUiV2View } from './ui_v2_helpers.mjs';

const STORAGE_KEY = 'atrium:tasks:view';
const failures = [];

function createStubElement(id, { dataset = {}, hidden = false } = {}) {
  const attrs = new Map();
  const classes = new Set(hidden ? ['hidden'] : []);
  return {
    id,
    dataset: { ...dataset },
    innerHTML: '',
    addEventListener() {},
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) { classes.delete(name); return false; }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      }
    }
  };
}

function runUnitCase(label, storage, expectedMode, { throwOnStorageAccess = false, afterInit } = {}) {
  try {
    const viewKanban = createStubElement('view-kanban');
    const taskViewSwitch = createStubElement('taskViewSwitch');
    const taskListPanel = createStubElement('taskListPanel');
    const kanbanBoard = createStubElement('kanbanBoard');
    const taskBoardInstructions = createStubElement('taskBoardInstructions');
    const listButton = createStubElement('taskListViewButton', { dataset: { taskViewMode: 'list' } });
    const kanbanButton = createStubElement('taskKanbanViewButton', { dataset: { taskViewMode: 'kanban' } });
    const elements = new Map([
      ['view-kanban', viewKanban],
      ['taskViewSwitch', taskViewSwitch],
      ['taskListPanel', taskListPanel],
      ['kanbanBoard', kanbanBoard],
      ['taskBoardInstructions', taskBoardInstructions],
      ['taskListViewButton', listButton],
      ['taskKanbanViewButton', kanbanButton]
    ]);
    const documentRef = {
      documentElement: { dataset: { ui: 'v2' } },
      getElementById: id => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: selector => (selector === '[data-task-view-mode]' ? [listButton, kanbanButton] : [])
    };
    const windowRef = {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1
    };
    if (throwOnStorageAccess) {
      Object.defineProperty(windowRef, 'localStorage', {
        get() {
          throw new DOMException('Storage blocked', 'SecurityError');
        }
      });
    } else {
      windowRef.localStorage = storage;
    }
    const store = {
      state: { tasks: [], processes: [], contacts: [], intimations: [], configuration: { taskDefinitions: [] }, audit: [] },
      save() {},
      audit() {},
      async flush() { return true; }
    };
    const feature = createTasksFeature({
      store,
      documentRef,
      windowRef,
      navigatorRef: { clipboard: { writeText: async () => {} } },
      escapeHtml: String,
      formatDate: String,
      formatMinutes: minutes => `${minutes}m`,
      totalTimeMinutes: () => 0,
      daysUntil: () => 0,
      decodeHtmlEntities: String,
      initials: () => 'AT',
      isTerminalStatus: status => status === 'concluida',
      getCurrentUserName: () => 'Advogada Teste'
    });
    feature.refreshTaskTriageSuggestions = async () => true;
    feature.renderKanban = () => {};

    assert.equal(feature.init(), true, 'init() deve inicializar a feature uma vez.');
    assert.equal(viewKanban.getAttribute('data-task-view'), expectedMode, `data-task-view esperado: ${expectedMode}`);
    assert.equal(taskViewSwitch.getAttribute('data-active-mode'), expectedMode, `data-active-mode esperado: ${expectedMode}`);
    assert.equal(listButton.getAttribute('aria-pressed'), String(expectedMode === 'list'), 'aria-pressed do botão Lista');
    assert.equal(kanbanButton.getAttribute('aria-pressed'), String(expectedMode === 'kanban'), 'aria-pressed do botão Kanban');
    assert.equal(taskListPanel.classList.contains('hidden'), expectedMode !== 'list', 'visibilidade de #taskListPanel');
    assert.equal(kanbanBoard.classList.contains('hidden'), expectedMode === 'list', 'visibilidade de #kanbanBoard');
    afterInit?.();
    console.log(`[PASS] Unitário — ${label}`);
  } catch (error) {
    failures.push(`Unitário — ${label}: ${error.message}`);
    console.error(`[FAIL] Unitário — ${label}: ${error.message}`);
  }
}

async function assertBrowserViewMode(page, expectedMode, label) {
  const state = await page.evaluate(() => ({
    taskView: document.getElementById('view-kanban')?.getAttribute('data-task-view'),
    activeMode: document.getElementById('taskViewSwitch')?.getAttribute('data-active-mode'),
    listPressed: document.getElementById('taskListViewButton')?.getAttribute('aria-pressed'),
    kanbanPressed: document.getElementById('taskKanbanViewButton')?.getAttribute('aria-pressed'),
    listHidden: document.getElementById('taskListPanel')?.classList.contains('hidden'),
    boardHidden: document.getElementById('kanbanBoard')?.classList.contains('hidden')
  }));
  assert.deepEqual(state, {
    taskView: expectedMode,
    activeMode: expectedMode,
    listPressed: String(expectedMode === 'list'),
    kanbanPressed: String(expectedMode === 'kanban'),
    listHidden: expectedMode !== 'list',
    boardHidden: expectedMode === 'list'
  }, `Estado visual divergente em "${label}"`);
}

async function runBrowserCase(label, fn) {
  try {
    await fn();
    console.log(`[PASS] Navegador — ${label}`);
  } catch (error) {
    failures.push(`Navegador — ${label}: ${error.message}`);
    console.error(`[FAIL] Navegador — ${label}: ${error.message}`);
  }
}

console.log('--- Testes focados: persistência da preferência Lista/Kanban em Tarefas ---');

// 1. Cobertura unitária dos 5 casos
runUnitCase(
  '(a) Kanban salvo ("kanban")',
  { getItem: key => (key === STORAGE_KEY ? 'kanban' : null) },
  'kanban'
);
runUnitCase(
  '(b) Lista salva ("list")',
  { getItem: key => (key === STORAGE_KEY ? 'list' : null) },
  'list'
);
runUnitCase(
  '(c) Nada salvo (null)',
  { getItem: () => null },
  'list'
);
for (const invalidValue of ['grade-invalida', 'KANBAN', '', ' kanban ', '__proto__']) {
  runUnitCase(
    `(d) Valor inválido (${JSON.stringify(invalidValue)})`,
    { getItem: key => (key === STORAGE_KEY ? invalidValue : null) },
    'list'
  );
}
const blockedKeys = new Set();
runUnitCase(
  '(e) Erro ao ler qualquer chave no localStorage (atrium:tasks:view e atrium:ui:mode)',
  {
    getItem(key) {
      blockedKeys.add(key);
      throw new DOMException('Storage blocked', 'SecurityError');
    }
  },
  'list',
  {
    afterInit() {
      assert.equal(blockedKeys.has(STORAGE_KEY), true, 'deve tentar ler atrium:tasks:view');
      assert.equal(blockedKeys.has('atrium:ui:mode'), true, 'deve exercitar o try/catch de isV2() ao ler atrium:ui:mode');
    }
  }
);
runUnitCase(
  '(e) Erro ao acessar window.localStorage bloqueado (getter lança SecurityError)',
  null,
  'list',
  { throwOnStorageAccess: true }
);

// 2. Cobertura real no navegador (UI V2 + reload + dados sintéticos)
const session = await startUiV2Session();
try {
  const context = await session.createContext({ viewport: { width: 1280, height: 800 } });
  try {
    const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
    await page.evaluate(async () => {
      const { App, Store } = window.Atrium;
      Store.state.tasks = [
        {
          id: 'pref-task-1',
          title: 'Conferir preferência visual sintética',
          description: 'Registro sintético para validar persistência Lista/Kanban.',
          source: 'Interna',
          client: 'Cliente Teste',
          process: '5000000-00.2026.8.21.0001',
          responsible: 'Advogada Teste',
          status: 'triagem',
          priority: 'normal',
          points: 10,
          deadline: '',
          timeLogs: [],
          history: []
        }
      ];
      App.renderAll();
      Store.save();
      if (!await Store.flush()) throw new Error('Falha ao salvar fixture sintética.');
    });

    await runBrowserCase('(a) Kanban salvo ("kanban") sobrevive ao reload', async () => {
      await switchUiV2View(page, 'kanban');
      await page.locator('#taskKanbanViewButton').click();
      assert.equal(await page.evaluate(key => localStorage.getItem(key), STORAGE_KEY), 'kanban');
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#appShell:not(.hidden)').waitFor();
      await switchUiV2View(page, 'kanban');
      await assertBrowserViewMode(page, 'kanban', 'Kanban após reload');
      assert.equal(await page.locator('#kanbanBoard').isVisible(), true, '#kanbanBoard deve ficar visível');
      assert.equal(await page.locator('#taskListPanel').isHidden(), true, '#taskListPanel deve ficar oculto');
    });

    await runBrowserCase('(b) Lista salva ("list") sobrevive ao reload', async () => {
      await switchUiV2View(page, 'kanban');
      await page.locator('#taskListViewButton').click();
      assert.equal(await page.evaluate(key => localStorage.getItem(key), STORAGE_KEY), 'list');
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#appShell:not(.hidden)').waitFor();
      await switchUiV2View(page, 'kanban');
      await assertBrowserViewMode(page, 'list', 'Lista após reload');
      assert.equal(await page.locator('#taskListPanel').isVisible(), true, '#taskListPanel deve ficar visível');
      assert.equal(await page.locator('#kanbanBoard').isHidden(), true, '#kanbanBoard deve ficar oculto');
    });

    await runBrowserCase('(c) Nada salvo abre em Lista ("list")', async () => {
      await page.evaluate(key => localStorage.removeItem(key), STORAGE_KEY);
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#appShell:not(.hidden)').waitFor();
      await switchUiV2View(page, 'kanban');
      await assertBrowserViewMode(page, 'list', 'Nada salvo');
      assert.equal(await page.locator('#taskListPanel').isVisible(), true, '#taskListPanel deve ficar visível');
      assert.equal(await page.locator('#kanbanBoard').isHidden(), true, '#kanbanBoard deve ficar oculto');
    });

    await runBrowserCase('(d) Valor inválido abre em Lista ("list")', async () => {
      await page.evaluate(key => localStorage.setItem(key, 'grade-invalida'), STORAGE_KEY);
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#appShell:not(.hidden)').waitFor();
      await switchUiV2View(page, 'kanban');
      await assertBrowserViewMode(page, 'list', 'Valor inválido');
      assert.equal(await page.locator('#taskListPanel').isVisible(), true, '#taskListPanel deve ficar visível');
      assert.equal(await page.locator('#kanbanBoard').isHidden(), true, '#kanbanBoard deve ficar oculto');
    });

    assert.deepEqual(pageErrors, [], `Erros inesperados na página: ${pageErrors.join(' | ')}`);
  } finally {
    await context.close();
  }

  const blockedContext = await session.createContext({ viewport: { width: 1280, height: 800 } });
  try {
    await blockedContext.addInitScript(blockedKey => {
      const originalGetItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === blockedKey) throw new DOMException('Storage blocked', 'SecurityError');
        return originalGetItem.call(this, key);
      };
    }, STORAGE_KEY);
    const { page, pageErrors } = await prepareUiV2Page(blockedContext, session.server.baseUrl, { theme: 'light' });
    await runBrowserCase('(e) Erro ao ler localStorage abre em Lista ("list") sem quebrar', async () => {
      await switchUiV2View(page, 'kanban');
      await assertBrowserViewMode(page, 'list', 'Erro ao ler localStorage');
      assert.equal(await page.locator('#taskListPanel').isVisible(), true, '#taskListPanel deve ficar visível');
      assert.equal(await page.locator('#kanbanBoard').isHidden(), true, '#kanbanBoard deve ficar oculto');
      assert.deepEqual(pageErrors, [], `Erros inesperados com localStorage bloqueado: ${pageErrors.join(' | ')}`);
    });
  } finally {
    await blockedContext.close();
  }
} finally {
  await session.stop();
}

if (failures.length > 0) {
  console.error(`\n[FAIL] ${failures.length} falha(s) encontrada(s):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}

console.log('\n[PASS] Todos os 5 casos de preferência Lista/Kanban validados (unitário e navegador).');
