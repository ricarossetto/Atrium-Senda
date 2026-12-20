import assert from 'node:assert/strict';
import { createUiV2Shell } from '../js/views/ui-v2/shell.js';

function createFixture() {
  const listeners = new Map();
  const classes = () => {
    const values = new Set();
    return {
      contains: value => values.has(value),
      add: value => values.add(value),
      remove: value => values.delete(value),
      toggle: (value, enabled) => enabled ? values.add(value) : values.delete(value)
    };
  };
  const element = () => ({
    classList: classes(),
    inert: false,
    addEventListener(type, listener) { listeners.set(`${this.id || 'body'}:${type}`, listener); },
    removeAttribute(name) { if (name === 'inert') this.inert = false; }
  });
  const root = {
    dataset: { ui: 'v2' },
    scrollHeight: 2000,
    scrollTop: 0,
    classList: classes(),
    removeAttribute(name) { if (name === 'data-v2-mobile-chrome') delete this.dataset.v2MobileChrome; }
  };
  const nav = Object.assign(element(), { id: 'v2MobileNav' });
  const actions = Object.assign(element(), { id: 'topbarActions' });
  const appShell = Object.assign(element(), { id: 'appShell' });
  const notificationPanel = Object.assign(element(), { id: 'notificationPanel' });
  notificationPanel.classList.add('hidden');
  const body = Object.assign(element(), { id: 'body', scrollTop: 0 });
  const documentRef = {
    documentElement: root,
    body,
    activeElement: null,
    getElementById(id) { return { v2MobileNav: nav, appShell, notificationPanel }[id] || null; },
    querySelector(selector) { return selector === '.topbar-actions' ? actions : null; },
    querySelectorAll() { return []; },
    addEventListener(type, listener) { listeners.set(`document:${type}`, listener); }
  };
  let nextId = 1;
  let frames = [];
  const windowRef = {
    innerWidth: 390,
    innerHeight: 844,
    scrollY: 0,
    requestAnimationFrame(callback) { const id = nextId++; frames.push({ id, callback }); return id; },
    cancelAnimationFrame(id) { frames = frames.filter(frame => frame.id !== id); },
    addEventListener(type, listener) {
      const key = `window:${type}`;
      const previous = listeners.get(key);
      listeners.set(key, previous ? (...args) => { previous(...args); listener(...args); } : listener);
    }
  };
  const shell = createUiV2Shell({ documentRef, windowRef });
  shell.init('v2');
  const frame = () => {
    const current = frames;
    frames = [];
    current.forEach(({ callback }) => callback());
  };
  const scrollTo = y => {
    windowRef.scrollY = y;
    listeners.get('window:scroll')();
    frame();
  };
  const hidden = () => nav.classList.contains('is-hidden') && nav.inert === true && actions.inert === true;
  return { root, nav, actions, notificationPanel, windowRef, listeners, scrollTo, frame, hidden, get pendingFrames() { return frames.length; } };
}

// 1. Scroll para baixo recolhe a barra móvel (reading) sem acumular frames
{
  const f = createFixture();
  assert.equal(f.root.dataset.v2MobileChrome, 'expanded');
  assert.equal(f.hidden(), false);
  f.scrollTo(150);
  assert.equal(f.root.dataset.v2MobileChrome, 'reading');
  assert.equal(f.hidden(), true, 'modo reading deve ocultar e tornar inert a barra móvel');
  assert.equal(f.pendingFrames, 0, 'nenhum frame pendente após update');
}

// 2. Scroll para cima >= 24px restaura expanded
{
  const f = createFixture();
  f.scrollTo(180);
  assert.equal(f.hidden(), true);
  f.scrollTo(150);
  assert.equal(f.root.dataset.v2MobileChrome, 'expanded');
  assert.equal(f.hidden(), false, 'subida >= 24px deve reexibir a navegação');
}

// 3. Retorno ao topo (y <= 24) restaura expanded
{
  const f = createFixture();
  f.scrollTo(150);
  assert.equal(f.hidden(), true);
  f.scrollTo(10);
  assert.equal(f.root.dataset.v2MobileChrome, 'expanded');
  assert.equal(f.hidden(), false);
}

// 4. Variação de innerHeight no iOS Safari (largura estável) mantém modo reading sem piscar
{
  const f = createFixture();
  f.scrollTo(200);
  assert.equal(f.root.dataset.v2MobileChrome, 'reading');
  f.windowRef.innerHeight = 900;
  f.scrollTo(200);
  assert.equal(f.root.dataset.v2MobileChrome, 'reading', 'recolhimento da pílula iOS não deve reabrir a barra por 1 frame');
}

// 5. Resize de largura restaura expanded
{
  const f = createFixture();
  f.scrollTo(200);
  assert.equal(f.hidden(), true);
  f.windowRef.innerWidth = 414;
  f.listeners.get('window:resize')();
  f.frame();
  assert.equal(f.root.dataset.v2MobileChrome, 'expanded', 'resize deve restaurar estado expanded');
  assert.equal(f.hidden(), false);
}

// 6. Teclado (Tab / setas) restaura expanded e ignora eventos sintéticos sem key
{
  const f = createFixture();
  f.scrollTo(200);
  assert.equal(f.hidden(), true);
  f.listeners.get('document:keydown')({});
  assert.equal(f.hidden(), true, 'evento sem key não deve lançar nem alterar estado');
  f.listeners.get('document:keydown')({ key: 'Tab' });
  assert.equal(f.root.dataset.v2MobileChrome, 'expanded');
  assert.equal(f.hidden(), false, 'navegação por Tab deve restaurar a barra móvel');
}

// 7. Painel de notificações aberto bloqueia recolhimento e restaura expanded
{
  const f = createFixture();
  f.scrollTo(200);
  assert.equal(f.hidden(), true);
  f.notificationPanel.classList.remove('hidden');
  f.listeners.get('document:focusin')();
  assert.equal(f.root.dataset.v2MobileChrome, 'expanded');
  assert.equal(f.hidden(), false);
}

console.log('Mobile shell timing: scroll, iOS height re-anchor, resize and keyboard invariants passed.');
