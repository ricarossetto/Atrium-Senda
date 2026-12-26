// Contrato da fatia UI V2: telas de estado bloqueado do Store, resolução de conflito de
// versão e barra de situação com ação explícita. Dados sintéticos; nenhum servidor real.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createSystemStatusBar } from '../js/views/ui-v2/system-status.js';
import {
  createConflictResolutionController,
  resolveStoreConflictKeepLocal,
  resolveStoreConflictUseServer
} from '../js/views/ui-v2/conflict-resolution.js';
import { blockedStateScreen, isStateReadyForRender, renderBlockedStateScreen, retryStateLoad } from '../js/views/ui-v2/state-screens.js';
import { rebaseClientState } from '../js/core/state-rebase.js';
import { Store } from '../js/core/store.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const portalSource = fs.readFileSync(path.join(ROOT, 'js/portal.js'), 'utf8');
const conflictSource = fs.readFileSync(path.join(ROOT, 'js/views/ui-v2/conflict-resolution.js'), 'utf8');

// 1. Só READY/NEW_INSTALL renderizam o painel; estados bloqueados têm tela própria com retry.
assert.match(portalSource, /isStateReadyForRender\(status = Store\.stateStatus\)\s*\{\s*return isStateReadyForRender\(status\);\s*\}/);
for (const status of [null, undefined, 'LOADING', 'LOAD_FAILED', 'RECOVERY_REQUIRED', 'FUTURE_SCHEMA_ERROR', 'IMPORT_CONFIRMATION_PENDING']) {
  assert.equal(isStateReadyForRender(status), false, `${status} não pode renderizar o painel com estado incompleto`);
}
assert.equal(isStateReadyForRender('READY'), true);
assert.equal(isStateReadyForRender('NEW_INSTALL'), true);
assert.equal(blockedStateScreen('LOADING'), null, 'LOADING continua no skeleton');
const expectedScreens = {
  LOAD_FAILED: /Não foi possível carregar os dados desta tela/,
  RECOVERY_REQUIRED: /precisam de recuperação/,
  FUTURE_SCHEMA_ERROR: /versão mais nova do ATRIUM/,
  IMPORT_CONFIRMATION_PENDING: /importação dos dados deste navegador ainda não foi confirmada/
};
for (const [status, pattern] of Object.entries(expectedScreens)) {
  const html = renderBlockedStateScreen(status);
  assert.match(html, pattern, `${status} precisa de tela própria`);
  assert.doesNotMatch(html, /Carregando dados do escritório/, `${status} não pode ficar no skeleton`);
  assert.match(html, /data-retry-state-load/);
}
assert.match(portalSource, /const blockedScreen = blockedStateScreen\(Store\.stateStatus\);[\s\S]{0,400}renderBlockedStateScreen\(Store\.stateStatus[,)]/);
assert.match(portalSource, /renderAll\(\)\s*\{\s*if \(!this\.isStateReadyForRender\(\)\)\s*\{\s*this\.syncViewLoadingState\(this\.currentView\);\s*return;\s*\}/);
assert.match(portalSource, /showSkeleton\(shell,\s*\{\s*label:\s*'Carregando dados do escritório…'/);

// 2. Conflito: modal com duas saídas explícitas, sem "copie e recarregue" como única via.
assert.match(conflictSource, /export async function resolveStoreConflictUseServer/);
assert.match(conflictSource, /export async function resolveStoreConflictKeepLocal/);
assert.match(portalSource, /actionLabel:\s*'Resolver conflito'/);
assert.match(conflictSource, /Recarregar versão do servidor \(descarta as alterações deste aparelho\)/);
assert.match(conflictSource, /Manter minhas alterações e salvar novamente/);
assert.doesNotMatch(conflictSource, /atualização estrutural|reconcili/i);
// Modal: fundo inerte, scroll travado, aria-busy e retorno de foco para alvo visível.
assert.match(conflictSource, /appShellInertApplied[\s\S]{0,120}setAttribute\?\.\('inert'/);
assert.match(conflictSource, /documentRef\.body\.style\.overflow = 'hidden'/);
assert.match(conflictSource, /setAttribute\?\.\('aria-busy', 'true'\)/);
assert.match(conflictSource, /getElementById\?\.\('appMain'\)/);
// Estado não pronto: toolbar/Novo bloqueados por atributo + inert.
assert.match(portalSource, /data-state-pending/);
assert.match(portalSource, /syncShellActionLock\(/);
assert.match(portalSource, /toolbar-actions[\s\S]{0,160}setAttribute\('inert'/);

// 3. Retry decide pelo stateStatus; exceção em load() nunca vira sucesso.
assert.match(portalSource, /const outcome = await retryStateLoad\(Store,/);
for (const [status, loadReturn, expected] of [
  ['READY', true, 'ready'],
  ['NEW_INSTALL', true, 'ready'],
  ['RECOVERY_REQUIRED', undefined, 'blocked'],
  ['FUTURE_SCHEMA_ERROR', undefined, 'blocked'],
  ['IMPORT_CONFIRMATION_PENDING', undefined, 'blocked'],
  ['LOAD_FAILED', false, 'failed']
]) {
  const calls = [];
  const fakeStore = { stateStatus: 'LOADING', async load() { this.stateStatus = status; return loadReturn; } };
  const outcome = await retryStateLoad(fakeStore, {
    onReady: () => calls.push('ready'),
    onBlocked: (_s, screen) => calls.push(`blocked:${screen.title}`),
    onFailed: () => calls.push('failed')
  });
  assert.equal(outcome, expected, `${status} deve resultar em ${expected}`);
  assert.equal(calls.length, 1, `${status} chama exatamente um retorno`);
  if (expected === 'blocked') assert.equal(calls[0], `blocked:${blockedStateScreen(status).title}`, `${status} mostra o motivo, não o toast de falha`);
  else assert.equal(calls[0], expected);
}
const throwingStore = { stateStatus: 'LOADING', async load() { this.stateStatus = 'LOAD_FAILED'; throw new Error('rede'); } };
assert.equal(await retryStateLoad(throwingStore, {}), 'failed');
{
  const throwCalls = [];
  const throwWithoutStatus = { stateStatus: 'READY', async load() { throw new Error('rede'); } };
  assert.equal(await retryStateLoad(throwWithoutStatus, {
    onReady: () => throwCalls.push('ready'),
    onBlocked: () => throwCalls.push('blocked'),
    onFailed: () => throwCalls.push('failed')
  }), 'failed');
  assert.deepEqual(throwCalls, ['failed'], 'exceção em load() não pode anunciar painel pronto');
}

// 4. Guarda de reentrada do retry e bloqueio de boot em estado não pronto.
assert.match(portalSource, /if \(this\._retryingStateLoad\) return false;/);
assert.match(portalSource, /this\._retryingStateLoad = true;[\s\S]{0,160}triggerEl\.disabled = true;/);
assert.match(portalSource, /finally \{\s*this\._retryingStateLoad = false;\s*if \(triggerEl\?\.isConnected\) triggerEl\.disabled = false;/);
assert.match(portalSource, /onBlocked: \(status, screen\) => \{[\s\S]{0,240}this\.toast\(screen\.title, 'warning'\);/);
assert.match(portalSource, /async checkServerStatus\(\) \{\s*if \(Store\.stateStatus === 'LOAD_FAILED' \|\| !this\.isStateReadyForRender\(\)\) return;/);
for (const fn of ['checkFirstAccessTour', 'checkA1Onboarding', 'checkSetupWizard']) {
  assert.match(portalSource, new RegExp(`${fn}\\(\\) \\{\\s*if \\(\\!this\\.isStateReadyForRender\\(\\)\\) return;`), `${fn} precisa sair cedo em estado bloqueado`);
}

// Fake DOM minimalista para system-status e conflict-resolution sem dependências externas.
function createFakeElement(tagName = 'div', id = '') {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  const children = [];
  let _innerHTML = '';
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    textContent: '',
    isConnected: true,
    children,
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
      },
      contains: name => classes.has(name)
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: k => attrs.delete(k),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    click() {
      const event = { target: el, preventDefault() {} };
      for (const fn of listeners.get('click') || []) fn(event);
    },
    focus() {},
    appendChild(child) {
      children.push(child);
      return child;
    },
    remove() {
      el.isConnected = false;
    },
    querySelector(selector) {
      if (selector.startsWith('#')) {
        const targetId = selector.slice(1);
        return el._byId?.get(targetId) || null;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'button') return Array.from(el._byId?.values() || []).filter(n => n.tagName === 'BUTTON');
      return [];
    },
    get firstElementChild() { return children[0] || null; },
    get innerHTML() { return _innerHTML; },
    set innerHTML(html) {
      _innerHTML = String(html);
      children.length = 0;
      el._byId = new Map();
      for (const bid of ['btnConflictClose', 'btnConflictUseServer', 'btnConflictKeepLocal']) {
        if (_innerHTML.includes(`id="${bid}"`)) {
          const btn = createFakeElement('button', bid);
          if (bid === 'btnConflictUseServer') btn.textContent = 'Recarregar versão do servidor (descarta as alterações deste aparelho)';
          if (bid === 'btnConflictKeepLocal') btn.textContent = 'Manter minhas alterações e salvar novamente';
          el._byId.set(bid, btn);
        }
      }
      if (_innerHTML.includes('id="conflictResolutionStatus"')) {
        el._byId.set('conflictResolutionStatus', createFakeElement('p', 'conflictResolutionStatus'));
      }
    }
  };
  return el;
}

const byId = new Map([
  ['systemStatusBar', createFakeElement('div', 'systemStatusBar')],
  ['systemStatusIcon', createFakeElement('span', 'systemStatusIcon')],
  ['systemStatusLabel', createFakeElement('strong', 'systemStatusLabel')],
  ['systemStatusPercent', createFakeElement('span', 'systemStatusPercent')],
  ['systemStatusDetail', createFakeElement('span', 'systemStatusDetail')],
  ['systemStatusAction', createFakeElement('button', 'systemStatusAction')],
  ['systemStatusProgressTrack', createFakeElement('div', 'systemStatusProgressTrack')],
  ['systemStatusProgressFill', createFakeElement('div', 'systemStatusProgressFill')]
]);
const body = createFakeElement('body');
const fakeDocument = {
  body,
  getElementById: id => byId.get(id) || null,
  createElement: tag => createFakeElement(tag),
  addEventListener: () => {},
  removeEventListener: () => {}
};
const fakeWindow = {
  addEventListener: () => {},
  setTimeout: (fn) => setTimeout(fn, 0),
  clearTimeout: (id) => clearTimeout(id),
  navigator: { onLine: true }
};

// 5. Barra de situação: botão de ação próprio, sem role=button aninhado; modal abre e resolve.
let useServerCalls = 0;
let keepLocalCalls = 0;
let openedBackdrop = null;
const toasts = [];
const conflictController = createConflictResolutionController({
  documentRef: fakeDocument,
  onUseServer: async () => { useServerCalls += 1; return { ok: true }; },
  onKeepLocal: async () => { keepLocalCalls += 1; return { ok: true }; },
  onToast: (msg, type) => toasts.push({ msg, type })
});

const statusBar = createSystemStatusBar({ documentRef: fakeDocument, windowRef: fakeWindow });
statusBar.init({ stateStatus: 'READY' });
statusBar.setState('conflict', 'Conflito detectado em teste.', null, {
  owner: 'conflict',
  actionLabel: 'Resolver conflito',
  ariaLabel: 'Resolver conflito de versão',
  onActivate: () => { openedBackdrop = conflictController.open({ message: 'Conflito detectado em teste.' }); }
});

const statusBarEl = byId.get('systemStatusBar');
const actionBtn = byId.get('systemStatusAction');
assert.equal(actionBtn.textContent, 'Resolver conflito');
assert.equal(actionBtn.hidden, false);
assert.equal(statusBarEl.getAttribute('role'), 'status');
assert.equal(statusBarEl.getAttribute('tabindex'), null);

actionBtn.click();
assert.equal(conflictController.isOpen, true);
assert.equal(openedBackdrop.querySelector('#btnConflictUseServer').textContent, 'Recarregar versão do servidor (descarta as alterações deste aparelho)');
assert.equal(openedBackdrop.querySelector('#btnConflictKeepLocal').textContent, 'Manter minhas alterações e salvar novamente');

openedBackdrop.querySelector('#btnConflictUseServer').click();
await new Promise(resolve => setTimeout(resolve, 10));
assert.equal(useServerCalls, 1);
assert.equal(conflictController.isOpen, false);
assert.equal(toasts[0]?.type, 'success');

openedBackdrop = conflictController.open({ message: 'Segundo conflito.' });
openedBackdrop.querySelector('#btnConflictKeepLocal').click();
await new Promise(resolve => setTimeout(resolve, 10));
assert.equal(keepLocalCalls, 1);
assert.equal(conflictController.isOpen, false);
assert.equal(toasts[1]?.type, 'success');

// 6. Estados bloqueados da barra de situação mostram motivo real (não "Pronto").
for (const [status, pattern] of [
  ['RECOVERY_REQUIRED', /precisam de recuperação/],
  ['FUTURE_SCHEMA_ERROR', /versão mais nova do ATRIUM/],
  ['IMPORT_CONFIRMATION_PENDING', /importação/]
]) {
  const docById = new Map(byId);
  const bar = createSystemStatusBar({ documentRef: { getElementById: id => docById.get(id) || null }, windowRef: fakeWindow });
  bar.init({ stateStatus: status });
  assert.equal(bar.currentState, 'blocked', `${status} usa estado bloqueado`);
  assert.match(docById.get('systemStatusDetail').textContent, pattern);
}

// 7. Rebase real no Store: colega cria t2; alteração local em t1 não apaga t2.
const originalFetch = globalThis.fetch;
try {
  let serverRevision = 'rev-1';
  let serverState = {
    tasks: [{ id: 't1', title: 'Tarefa original', status: 'todo' }],
    processes: [],
    intimations: [],
    agenda: [],
    audit: [],
    contacts: [],
    leads: [],
    officeExpenses: [],
    financialEntries: [],
    officeRecurringExpenses: [],
    calculations: [],
    settings: { demoMode: false }
  };

  globalThis.fetch = async (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    if (String(url).includes('/api/state') && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          stateStatus: 'READY',
          revision: serverRevision,
          state: structuredClone(serverState)
        })
      };
    }
    if (String(url).includes('/api/state') && (method === 'POST' || method === 'PUT')) {
      const body = JSON.parse(options.body);
      if ((body.revision ?? body.expectedRevision) !== serverRevision) {
        return { ok: false, status: 409, json: async () => ({ error: 'Conflict', currentRevision: serverRevision }) };
      }
      serverRevision = `rev-${Number(serverRevision.split('-')[1]) + 1}`;
      serverState = structuredClone(body.state);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, stateStatus: 'READY', revision: serverRevision, state: structuredClone(serverState) })
      };
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  if (!globalThis.localStorage) {
    const memory = new Map();
    globalThis.localStorage = {
      getItem: key => (memory.has(key) ? memory.get(key) : null),
      setItem: (key, value) => { memory.set(key, String(value)); },
      removeItem: key => { memory.delete(key); }
    };
  }
  globalThis.KellerAuth = { secureFetch: (url, options) => globalThis.fetch(url, options) };
  Store.clearSession();
  const loaded = await Store.load();
  assert.equal(loaded, true);
  assert.equal(Store.revision, 'rev-1');

  serverRevision = 'rev-2';
  serverState.tasks.push({ id: 't2', title: 'Tarefa criada pelo colega', status: 'todo' });
  Store.state.tasks[0].title = 'Tarefa t1 editada localmente';

  const keepRes = await resolveStoreConflictKeepLocal(Store);
  assert.equal(keepRes.ok, true, 'Rebase automático sem conflito no mesmo registro deve salvar');
  assert.equal(serverState.tasks.some(t => t.id === 't2'), true, 'Tarefa t2 criada pelo colega NÃO pode desaparecer');
  assert.equal(serverState.tasks.find(t => t.id === 't1')?.title, 'Tarefa t1 editada localmente');

  // 7b. Rebase de campos distintos no mesmo registro com updatedAt divergente: merge automático sem falso conflito.
  {
    const base = {
      contacts: [{ id: 'c1', name: 'Contato Base', profession: 'Advogada', updatedAt: '2026-12-20T10:00:00.000Z' }]
    };
    const theirs = {
      contacts: [{ id: 'c1', name: 'Contato Base', profession: 'Engenheira', updatedAt: '2026-12-20T10:01:00.000Z' }]
    };
    const mine = {
      contacts: [{ id: 'c1', name: 'Contato Renomeado', profession: 'Advogada', updatedAt: '2026-12-20T10:02:00.000Z' }]
    };
    const merged = rebaseClientState({ base, mine, theirs });
    assert.deepEqual(merged.conflicts, [], 'updatedAt em registro de coleção não pode causar falso conflito quando campos distintos mudam.');
    assert.equal(merged.state.contacts[0].name, 'Contato Renomeado');
    assert.equal(merged.state.contacts[0].profession, 'Engenheira');
    assert.equal(merged.state.contacts[0].updatedAt, '2026-12-20T10:02:00.000Z');

    // Quando o mesmo campo de dado muda em ambas as abas, o conflito real permanece bloqueado.
    const sameField = rebaseClientState({
      base,
      mine,
      theirs: {
        contacts: [{ id: 'c1', name: 'Contato Alterado no Servidor', profession: 'Advogada', updatedAt: '2026-12-20T10:01:00.000Z' }]
      }
    });
    assert.deepEqual(sameField.conflicts, ['/contacts/c1/name'], 'Alteração concorrente no mesmo campo de dado deve continuar gerando conflito.');
  }

  // Conflito real no mesmo registro: nunca sobrescreve o servidor nem apaga t3.
  serverRevision = 'rev-4';
  serverState.tasks.find(t => t.id === 't1').title = 'Tarefa t1 editada pelo colega';
  serverState.tasks.push({ id: 't3', title: 'Outra tarefa do colega', status: 'todo' });
  Store.state.tasks.find(t => t.id === 't1').title = 'Tarefa t1 editada de novo localmente';

  const conflictRes = await resolveStoreConflictKeepLocal(Store);
  assert.equal(conflictRes.ok, false, 'Conflito real no mesmo registro não deve forçar flush cego');
  assert.equal(conflictRes.requiresServerReload, true);
  assert.equal(serverRevision, 'rev-4', 'Revisão do servidor não pode ser sobrescrita');
  assert.equal(serverState.tasks.some(t => t.id === 't3'), true, 'Tarefa t3 do colega deve permanecer intacta no servidor');
  assert.match(conflictRes.message, /outra pessoa alterou o mesmo registro/);
  assert.doesNotMatch(conflictRes.message, /sucesso/);
  assert.notEqual(Store.persistedFingerprint, null, 'Falha no rebase não pode zerar persistedFingerprint');
  assert.equal(Store.lastRebaseFailure, 'conflict');

  // Modal permanece aberto quando não foi possível salvar e não anuncia sucesso.
  const failToasts = [];
  const failController = createConflictResolutionController({
    documentRef: fakeDocument,
    onUseServer: async () => ({ ok: true }),
    onKeepLocal: async () => conflictRes,
    onToast: (text, type) => failToasts.push({ text, type })
  });
  const failBackdrop = failController.open({ message: 'Conflito no mesmo registro.' });
  failBackdrop.querySelector('#btnConflictKeepLocal').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(failController.isOpen, true, 'Modal permanece aberto quando não foi possível salvar');
  assert.match(failBackdrop.querySelector('#conflictResolutionStatus').textContent, /outra pessoa alterou o mesmo registro/);
  assert.equal(failToasts.some(t => /sucesso/.test(t.text)), false);
  failController.close?.();

  // canonicalRefreshPending só zera após sucesso e nunca permite flush cego.
  Store.canonicalRefreshPending = true;
  Store.canonicalRefreshSourceRevision = 'rev-4';
  const blockedByCanonical = await resolveStoreConflictKeepLocal(Store);
  assert.equal(blockedByCanonical.ok, false);
  assert.equal(Store.canonicalRefreshPending, true);

  const useServerFailStore = {
    saveTimer: null,
    canonicalRefreshPending: true,
    canonicalRefreshSourceRevision: 'rev-4',
    stateStatus: 'LOAD_FAILED',
    async load() { return false; }
  };
  const failUseServer = await resolveStoreConflictUseServer(useServerFailStore);
  assert.equal(failUseServer.ok, false);
  assert.equal(useServerFailStore.canonicalRefreshPending, true, 'canonicalRefreshPending deve ser preservado se load() falhar');

  const okUseServer = await resolveStoreConflictUseServer(Store);
  assert.equal(okUseServer.ok, true);
  assert.equal(Store.canonicalRefreshPending, false, 'canonicalRefreshPending deve zerar após sucesso de load()');

  // Falha de rede não é apresentada como conflito e não grava nada.
  let flushed = false;
  const netStore = {
    saveTimer: null,
    canonicalRefreshPending: false,
    lastRebaseFailure: null,
    async rebaseOnServerState() { this.lastRebaseFailure = 'network'; return false; },
    async flush() { flushed = true; return true; }
  };
  const netRes = await resolveStoreConflictKeepLocal(netStore);
  assert.equal(netRes.ok, false);
  assert.equal(netRes.network, true);
  assert.equal(netRes.conflict, undefined);
  assert.equal(netRes.requiresServerReload, undefined, 'rede não pode empurrar o usuário a descartar as alterações locais');
  assert.match(netRes.message, /Não foi possível falar com o servidor/);
  assert.equal(flushed, false);
} finally {
  globalThis.fetch = originalFetch;
  delete globalThis.KellerAuth;
  Store.clearSession();
}

console.log('ui_v2_state_screens_conflict.mjs: PASS');
