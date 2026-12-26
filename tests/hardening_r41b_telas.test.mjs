/**
 * Rodada 41B — telas e mensagens: R40K-F-04 a F-10, R39F-F-08, R39F-F-12 a F-14, REV39B-R12-OBS-02/03/06,
 * R39G-F-01/02 e R38F-F-01/02.
 *
 * O leiaute é conferido pelo CSS que a página carrega (`css-cascade.mjs`). Isso não substitui a conferência visual.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';

import { Store } from '../js/core/store.js';
import { createBackupFilesPanel } from '../js/features/backup-files.js';
import { createConfigurationFeature, recoverySections } from '../js/features/configuration.js';
import { createErrorReportFeature } from '../js/features/error-report.js';
import { createReportsFeature } from '../js/features/reports.js';
import { createSystemAdminFeature } from '../js/features/system-admin.js';
import { computeProductivityReport } from '../js/core/task-performance.js';
import { renderReportsWorkspace } from '../js/views/ui-v2/reports-presenter.js';
import { renderBlockedStateScreen } from '../js/views/ui-v2/state-screens.js';
import { createSystemStatusBar } from '../js/views/ui-v2/system-status.js';
import { styleOf } from './css-cascade.mjs';
import { office, PASSWORD } from './r39-office.mjs';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
const master = { id: 'u1', role: 'master_admin' };

// ============================================================================
// R40K-F-05 — acervo que não abre
// ============================================================================

test('R40K-F-05: arquivo corrompido leva à recuperação antes e depois de reiniciar, e a cópia restaura', async () => {
  const context = await office();
  try {
    const { backupData } = await context.backup();
    const full = await readFile(context.stateFile, 'utf8');
    await writeFile(context.stateFile, full.slice(0, Math.floor(full.length / 2)));

    const open = async () => {
      globalThis.KellerAuth = { currentUser: master, secureFetch: (route, options = {}) => fetch(context.url(route), { ...options, headers: { ...options.headers, ...context.headers } }) };
      Store.clearSession();
      await Store.load();
      return Store.stateStatus;
    };
    const response = await context.get('/api/state');
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.code, 'STATE_UNREADABLE');
    assert.ok(!JSON.stringify(body).includes(context.dataDirectory));
    assert.equal(await open(), 'RECOVERY_REQUIRED', 'com o servidor no ar');

    await context.stop();
    await context.start();
    await context.login();
    assert.equal(await open(), 'RECOVERY_REQUIRED', 'depois de reiniciar');
    assert.equal((await context.get('/api/system/diagnostic')).status, 200);
    assert.equal((await context.get('/api/system/backup/files')).status, 200, 'a lista de cópias abre com o acervo bloqueado');

    const restored = await context.restore(backupData);
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal(await open(), 'READY');
    // R39F-F-14: a auditoria mostra a data para leitura, no horário de Brasília.
    const entry = Store.state.audit.find(item => item.action === 'Backup restaurado');
    assert.match(entry.detail, /^Backup de \d{2}\/\d{2}\/\d{4},? \d{2}:\d{2}/);
  } finally {
    Store.clearSession();
    delete globalThis.KellerAuth;
    await context.end();
  }
});

test('R40K-F-05: outra falha do servidor continua sendo falha de carga, e uma tela já aberta não é trocada', async () => {
  const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
  let next = reply(503, { ok: false, message: 'Manutenção.' });
  globalThis.KellerAuth = { currentUser: master, secureFetch: async () => next };
  try {
    Store.clearSession();
    await Store.load();
    assert.equal(Store.stateStatus, 'LOAD_FAILED');
    next = reply(200, { stateStatus: 'READY', revision: 'r1', state: { processes: [{ id: 'p' }], settings: {} } });
    Store.clearSession();
    await Store.load();
    assert.equal(Store.stateStatus, 'READY');
    next = reply(503, { ok: false, code: 'STATE_UNREADABLE' });
    await Store.load();
    assert.deepEqual([Store.stateStatus, Store.state.processes.length], ['READY', 1], 'o que está na tela não se perde');
  } finally {
    Store.clearSession();
    delete globalThis.KellerAuth;
  }
});

function configurationScreen(stateStatus, user) {
  const nodes = {};
  const node = id => (nodes[id] ??= {
    id, innerHTML: '', textContent: '', childElementCount: 0, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, closest: () => null, querySelector: () => null,
    querySelectorAll() { return [...this.innerHTML.matchAll(/data-config-section="(\w+)"/g)].map(([, key]) => ({ dataset: { configSection: key }, classList: { toggle() {} } })); }
  });
  const calls = [];
  const feature = createConfigurationFeature({
    store: { state: { configuration: {}, contacts: [], tasks: [], processes: [] }, stateStatus },
    documentRef: { getElementById: node, querySelector: () => null, querySelectorAll: () => [] },
    getCurrentUser: () => user, escapeHtml, onRenderDiagnostic: () => calls.push('diagnostic'), onRenderBackups: () => calls.push('backups'),
    presentation: { sync: options => calls.push(options.recovery) }
  });
  feature.render();
  return { feature, calls, sections: () => node('configurationTabs').querySelectorAll().map(button => button.dataset.configSection) };
}

test('R40K-F-05: com o acervo bloqueado, quem administra abre o diagnóstico e as cópias, e mais nada', () => {
  assert.deepEqual(recoverySections('RECOVERY_REQUIRED', master), ['diagnostic', 'backups']);
  assert.deepEqual(recoverySections('FUTURE_SCHEMA_ERROR', { role: 'admin' }), ['diagnostic']);
  assert.deepEqual(recoverySections('RECOVERY_REQUIRED', { role: 'collaborator', permissions: ['settings.manage'] }), ['diagnostic']);
  for (const user of [null, { role: 'collaborator' }, { role: 'collaborator', permissions: ['settings.manage'], officeRoleId: 'secretary' }]) assert.deepEqual(recoverySections('RECOVERY_REQUIRED', user), []);
  for (const status of ['READY', 'LOAD_FAILED', 'NEW_INSTALL', null]) assert.deepEqual(recoverySections(status, master), []);

  const blocked = configurationScreen('RECOVERY_REQUIRED', master);
  assert.deepEqual(blocked.sections(), ['diagnostic', 'backups']);
  assert.deepEqual(blocked.calls, ['backups', true], 'abre onde se restaura');
  blocked.feature.section = 'diagnostic';
  blocked.feature.render();
  assert.deepEqual(blocked.calls.slice(2), ['diagnostic', true]);
  assert.equal(configurationScreen('READY', master).sections().length, 15);
});

test('R40K-F-05: a tela bloqueada diz o que fazer a quem pode restaurar', () => {
  const own = renderBlockedStateScreen('RECOVERY_REQUIRED', { recovery: ['diagnostic', 'backups'] });
  assert.match(own, /Restaure uma cópia de segurança para continuar\./);
  assert.match(own, /data-view-link="configuration">Abrir Cópias de segurança</);
  assert.match(own, /data-retry-state-load/);
  assert.doesNotMatch(renderBlockedStateScreen('RECOVERY_REQUIRED', { recovery: ['backups'], inConfiguration: true }), /data-view-link/);
  assert.match(renderBlockedStateScreen('RECOVERY_REQUIRED', { recovery: ['diagnostic'] }), /Peça ao administrador.*Abrir Diagnóstico e Saúde/s);
  assert.doesNotMatch(renderBlockedStateScreen('RECOVERY_REQUIRED'), /data-view-link/);
});

test('R40K-F-05: a tela de abertura usa o acesso de recuperação, e todo nome vindo de outro módulo é importado', async () => {
  const portal = await read('js/portal.js');
  assert.match(portal, /recoveryAccess = view === 'configuration' && recovery\.length > 0/);
  assert.match(portal, /if \(recoveryAccess\) this\.renderConfiguration\(\);/);
  assert.match(await read('css/views/ui-v2/primitives.css'), /\[data-state-pending="1"\]:not\(\[data-recovery-access\]\) > \.section-toolbar/);
  // A conferência de sintaxe não acusa nome sem importação: a tela só quebraria ao ser aberta.
  const imported = new Set([...portal.matchAll(/^import \{([^}]*)\}/gm)].flatMap(([, names]) => names.split(',').map(name => name.trim().split(/\s+as\s+/).pop())));
  for (const name of ['reachServer', 'recoverySections', 'createBackupFilesPanel', 'blockedStateScreen', 'renderBlockedStateScreen']) assert.ok(imported.has(name), name);
});

// ============================================================================
// Cópias de segurança
// ============================================================================

function backupPanel({ files, orphans, status = 'READY', secureFetch }) {
  const region = { innerHTML: '', addEventListener() {}, querySelector: () => null };
  const live = { textContent: '' };
  const context = { toasts: [], flushed: 0, region, live };
  context.panel = createBackupFilesPanel({
    store: { state: {}, stateStatus: status, flush: async () => { context.flushed += 1; return false; }, load: async () => {} },
    byId: id => ({ backupFilesRegion: region, backupFilesStatus: live })[id] || null,
    windowRef: { confirm: () => true }, fetchFn: url => (url.endsWith('/files') ? files() : orphans()), secureFetch,
    withReauth: exec => exec({}), escapeHtml, iconSvg: () => '', showToast: (message, type) => context.toasts.push([type, message])
  });
  return context;
}
const ok = body => ({ ok: true, status: 200, json: async () => ({ ok: true, ...body }) });
const oneFile = () => ok({ files: [{ id: 'f1', kind: 'manual', size: 10, createdAt: '2026-12-20T13:00:00.000Z' }], totalBytes: 10, retention: { days: 0, keep: 3, options: [{ days: 0 }] } });
const offline = () => Promise.reject(new TypeError('Failed to fetch'));
const tick = () => new Promise(resolve => { setImmediate(resolve); });

test('REV39B-R12-OBS-02: cada leitura aparece quando chega, e o resultado sai na linha de aviso que já existia', async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const screen = backupPanel({ files: async () => oneFile(), orphans: async () => { await slow; return ok({ documents: [], totalBytes: 0 }); } });
  const loading = screen.panel.mount();
  assert.match(screen.region.innerHTML, /Carregando as cópias guardadas/);
  await tick();
  assert.match(screen.region.innerHTML, /1 arquivo · 10 B/, 'a lista não espera a outra leitura');
  assert.match(screen.region.innerHTML, /Conferindo os arquivos sem registro/);
  release();
  await loading;
  assert.doesNotMatch(screen.region.innerHTML, /Conferindo/);
  assert.equal(screen.live.textContent, '1 cópia guardada no servidor.');

  // Uma recusa aparece mesmo que a outra leitura nunca responda.
  const refused = { ok: false, status: 403, json: async () => ({ message: 'Só o administrador principal.' }) };
  const stuck = backupPanel({ files: async () => refused, orphans: () => new Promise(() => {}) });
  void stuck.panel.mount();
  await tick();
  assert.equal(stuck.region.innerHTML, '<p>Só o administrador principal.</p>');
});

test('REV39B-R12-OBS-03 e R40K-F-10: sem rede, a mensagem é a do ATRIUM, na leitura e na alteração', async () => {
  const down = backupPanel({ files: offline, orphans: offline });
  await down.panel.mount();
  assert.equal(down.region.innerHTML.match(/Sem conexão com o ATRIUM/g).length, 1, 'a mesma falha não se repete');
  const partial = backupPanel({ files: async () => oneFile(), orphans: offline, secureFetch: offline, status: 'RECOVERY_REQUIRED' });
  await partial.panel.mount();
  assert.match(partial.region.innerHTML, /1 arquivo · 10 B[\s\S]*Sem conexão com o ATRIUM[\s\S]*Tentar de novo/);
  await partial.panel.run('delete-file', { id: 'f1' });
  assert.deepEqual(partial.toasts, [['error', 'Sem conexão com o ATRIUM. Confira sua internet e tente de novo.']]);
  assert.equal(partial.flushed, 0, 'com o acervo bloqueado não há gravação a esperar');
});

function adminScreen(user, extra = {}) {
  const list = { innerHTML: '' };
  const toasts = [];
  const feature = createSystemAdminFeature({
    store: { state: {} }, documentRef: { getElementById: id => (id === 'configurationList' ? list : null), documentElement: { dataset: { ui: extra.ui || 'v2' } } },
    windowRef: { confirm: () => true, setTimeout() {} }, getCurrentUser: () => user, showToast: (message, type) => toasts.push([type, message]), secureFetch: async () => { throw new Error('não deveria pedir'); }
  });
  return { feature, list, toasts };
}

test('REV39B-R12-OBS-06: gerar e restaurar cópia aparecem só para o administrador principal, nas duas interfaces', () => {
  for (const ui of ['v2', 'classic']) {
    const allowed = adminScreen(master, { ui });
    allowed.feature.renderBackups();
    assert.match(allowed.list.innerHTML, /id="btnCreateBackupNow"[\s\S]*id="inputRestoreBackup"/);
    const other = adminScreen({ role: 'admin' }, { ui });
    other.feature.renderBackups();
    assert.doesNotMatch(other.list.innerHTML, /btnCreateBackupNow|inputRestoreBackup|backupFilesRegion/);
    assert.match(other.list.innerHTML, /Só o administrador principal do escritório gera, restaura e exclui cópias/);
  }
});

test('R39F-F-12: arquivo estragado recebe mensagem em português e não chega ao servidor', async () => {
  for (const text of ['{"format": "atrium', '', 'null', '42']) {
    const { feature, toasts } = adminScreen(master);
    assert.equal(await feature.restoreBackup({ name: 'copia.atrium-backup', text: async () => text }), false);
    assert.deepEqual(toasts, [['error', 'Erro na restauração: O arquivo está incompleto ou não é uma cópia do ATRIUM.']]);
  }
});

// ============================================================================
// Servidor: confirmação de senha e auditoria
// ============================================================================

/** Relógio do servidor em que cada leitura da hora avança 1 ms: dois eventos só têm o mesmo horário se ele for lido uma vez. */
const TICKING_CLOCK = `--import=data:text/javascript,${encodeURIComponent('const Real=Date;let last=0;const now=()=>(last=Math.max(Real.now(),last+1));globalThis.Date=class extends Real{constructor(...args){super(...(args.length?args:[now()]))}static now(){return now()}};')}`;

test('R39F-F-13 e R40K-F-09: senha errada é dita sem apontar qual dado, e os eventos de uma gravação têm o mesmo horário', async () => {
  const context = await office({ env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} ${TICKING_CLOCK}`.trim() } });
  try {
    const attempt = async body => (await context.post('/api/system/backup/create', body)).json();
    const [none, password, code] = [await attempt({}), await attempt({ password: 'Senha-Errada-2026!' }), await attempt({ password: PASSWORD, code: '000000' })];
    assert.equal(none.message, 'A ação exige reautenticação: informe a senha e o código de autenticação.');
    assert.equal(password.message, 'A senha ou o código de autenticação não conferem. Nada foi alterado.');
    assert.equal(password.code, 'REAUTH_REQUIRED');
    if (!code.ok) assert.equal(code.message, password.message, 'a resposta não diz qual dos dois está errado');

    await context.save(state => ({ ...state, audit: [
      { id: 'evento-3', action: 'Terceiro' }, { id: 'evento-2', action: 'Segundo' }, { id: 'evento-1', action: 'Primeiro' }, ...(state.audit || [])
    ] }));
    const events = (await context.state()).state.audit.filter(entry => /^evento-/.test(entry.id));
    assert.deepEqual(events.map(entry => entry.id), ['evento-3', 'evento-2', 'evento-1']);
    assert.equal(new Set(events.map(entry => entry.at)).size, 1);

    // REV40L-OBS-02: a exportação leva o autor da sessão, mesmo que a tela tenha mandado outro.
    await context.save(state => ({ ...state, audit: [{ id: 'evento-4', action: 'Quarto', actor: 'Outra Pessoa Sintética' }, ...(state.audit || [])] }));
    const session = await (await context.get('/api/auth/status')).json();
    const author = session.user.displayName || session.user.username;
    const exported = (await (await context.get('/api/audit/export')).json()).events.filter(entry => /^evento-/.test(entry.id));
    assert.deepEqual(exported.map(entry => entry.actor), [author, author, author, author]);
  } finally {
    await context.end();
  }
});

// ============================================================================
// R39F-F-14 — aviso de alterações não salvas
// ============================================================================

test('R39F-F-14: "Alterações não salvas" fica na tela enquanto houver o que gravar', () => {
  const elements = {};
  const element = id => (elements[id] ??= { id, dataset: {}, style: {}, attributes: {}, classes: new Set(), textContent: '', innerHTML: '', addEventListener() {},
    classList: { toggle: (name, on) => (on ? elements[id].classes.add(name) : elements[id].classes.delete(name)), add: name => elements[id].classes.add(name), remove: name => elements[id].classes.delete(name) },
    setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; }, getAttribute(name) { return this.attributes[name] ?? null; } });
  const timers = [];
  let pending = true;
  const bar = createSystemStatusBar({
    documentRef: { getElementById: element }, hasUnsavedChanges: () => pending,
    windowRef: { navigator: { onLine: true }, matchMedia: () => ({ matches: false }), addEventListener() {}, setTimeout: (run, ms) => { timers.push([run, ms]); return timers.length; }, clearTimeout() {} }
  });
  bar.setState('error', 'Não foi possível salvar.');
  for (let round = 0; round < 3; round += 1) {
    const [run, ms] = timers.pop();
    assert.equal(ms, 8000);
    run();
    assert.ok(!element('systemStatusBar').classes.has('is-transient-hidden'), 'ainda há alteração sem gravar');
  }
  pending = false;
  timers.pop()[0]();
  assert.ok(element('systemStatusBar').classes.has('is-transient-hidden'));
});

test('REV41B-OBS-10: com a gravação falhando, o acervo só é comparado de novo quando algo muda', async () => {
  let status = 503;
  const reply = (code, body) => ({ ok: code === 200, status: code, json: async () => body });
  const loaded = { stateStatus: 'READY', revision: 'r1', state: { processes: [{ id: 'p' }], settings: {} } };
  globalThis.KellerAuth = { currentUser: master, secureFetch: async (route, options = {}) => (options.method === 'POST' ? reply(status, { ok: status === 200, revision: 'r2' }) : reply(200, structuredClone(loaded))) };
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
  const original = Store.persistenceFingerprint;
  let comparisons = 0;
  try {
    Store.clearSession();
    assert.equal(Store.hasUnsavedChanges(), false, 'sem acervo aberto, nada espera gravação');
    await Store.load();
    await Store.flush();
    Store.persistenceFingerprint = function counted() { comparisons += 1; return original.call(this); };
    const ask = times => { comparisons = 0; return [...new Set(Array.from({ length: times }, () => Store.hasUnsavedChanges()))]; };
    Store.upsert('contacts', { id: 'c', name: 'Contato Teste' });
    assert.equal(await Store.flush(), false);
    assert.deepEqual([ask(20), comparisons], [[true], 1]);
    // Mudança nova: compara mais uma vez.
    Store.upsert('contacts', { id: 'c', name: 'Contato Alterado' });
    assert.deepEqual([ask(20), comparisons], [[true], 1]);
    // A tela desfez a alteração, trocando o estado pela cópia: não há mais o que gravar.
    const pending = Store.state;
    Store.state = JSON.parse(Store.persistedFingerprint);
    assert.deepEqual([ask(20), comparisons], [[false], 1]);
    // Gravou: a resposta muda sem esperar outra alteração.
    Store.state = pending;
    assert.deepEqual(ask(1), [true]);
    status = 200;
    assert.equal(await Store.flush(), true);
    assert.deepEqual(ask(5), [false]);
  } finally {
    Store.persistenceFingerprint = original;
    Store.clearSession();
    assert.equal(Store.unsavedCheck, null, 'a sessão encerrada não deixa o acervo na memória');
    delete globalThis.KellerAuth;
  }
  const portal = await readFile(new URL('../js/portal.js', import.meta.url), 'utf8');
  assert.match(portal, /hasUnsavedChanges: \(\) => Store\.hasUnsavedChanges\(\)/);
});

// ============================================================================
// R40K-F-08 — o cursor volta para o mesmo controle
// ============================================================================

test('R40K-F-08: ordenar, filtrar e exportar em Relatórios mantêm o cursor no controle usado', () => {
  const listeners = {};
  const documentRef = { activeElement: null };
  const container = {
    innerHTML: '', contains: item => Boolean(item?.inside), addEventListener: (type, run) => { listeners[type] = run; },
    querySelector: selector => ({ focus: () => { documentRef.activeElement = selector; } })
  };
  documentRef.getElementById = () => container;
  const feature = createReportsFeature({ store: { state: { tasks: [], configuration: {} } }, documentRef, windowRef: {}, escapeHtml, formatDate: String, formatMinutes: String, showToast() {} });
  feature.init();
  const press = (dataset, type = 'click') => {
    const control = { inside: true, dataset, value: 'all' };
    documentRef.activeElement = control;
    const key = Object.keys(dataset)[0];
    control.closest = selector => (selector === { reportSort: '[data-report-sort]', reportFilter: '[data-report-filter]' }[key] ? control : null);
    listeners[type]({ target: control });
    return documentRef.activeElement;
  };
  assert.equal(press({ reportSort: 'completed' }), '[data-report-sort="completed"]');
  assert.equal(press({ reportFilter: 'responsible' }, 'change'), '[data-report-filter="responsible"]');
  const outside = { inside: false };
  documentRef.activeElement = outside;
  feature.render();
  assert.equal(documentRef.activeElement, outside, 'quem está em outro lugar da página não é interrompido');
});

test('R40K-F-08: depois de enviar o relato, com sucesso ou falha, o cursor volta ao botão', async () => {
  for (const reply of [async () => ({ ok: true, json: async () => ({ message: 'Relato registrado.' }) }), async () => { throw new Error('Falha sintética.'); }]) {
    const body = { style: {} };
    const elements = {};
    const documentRef = { body, activeElement: body, documentElement: { style: {} }, querySelector: () => null, addEventListener() {} };
    documentRef.getElementById = id => (elements[id] ??= {
      id, dataset: {}, style: {}, textContent: '', value: '', hiddenClass: id === 'errorReportBackdrop', addEventListener() {}, setAttribute() {}, removeAttribute() {}, querySelectorAll: () => [],
      classList: { contains: () => elements[id].hiddenClass, add: () => { elements[id].hiddenClass = true; }, remove: () => { elements[id].hiddenClass = false; }, toggle() {} },
      set disabled(value) { this.off = value; if (value && documentRef.activeElement === this) documentRef.activeElement = body; }, get disabled() { return this.off; },
      focus() { documentRef.activeElement = this; }
    });
    const feature = createErrorReportFeature({ documentRef, windowRef: {}, secureFetch: reply, escapeHtml, showToast() {} });
    await feature.open({ message: 'Erro sintético', explicit: true });
    documentRef.getElementById('errorReportSend').focus();
    await feature.send();
    assert.equal(documentRef.activeElement?.id, 'errorReportSend');
  }
});

// ============================================================================
// Estilos
// ============================================================================

test('R40K-F-04: em Relatórios, o título de cada coluna numérica alinha com os números', () => {
  const report = computeProductivityReport([{ id: 't', title: 'Tarefa Teste', status: 'concluida', responsible: 'Advogada Teste', createdAt: '2026-12-01T12:00:00Z', completedAt: '2026-12-02T12:00:00Z', points: 5 }], { configuration: {}, now: new Date('2026-12-26T12:00:00Z'), period: 'current-month' });
  const html = renderReportsWorkspace({ report, sort: { key: 'points', dir: 'desc' }, escapeHtml, formatDate: String, formatMinutes: String });
  const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/g)].map(([table]) => table);
  assert.equal(tables.length, 2);
  for (const table of tables) {
    const numeric = (row, tag) => [...row.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, 'g'))].map(([, attributes]) => attributes.includes('reports-number'));
    const [head, body] = [/<thead>[\s\S]*?<\/thead>/, /<tbody>[\s\S]*?<\/tr>/].map(part => part.exec(table)[0]);
    const cells = numeric(body, '(?:td|th)');
    assert.ok(cells.includes(true));
    assert.deepEqual(numeric(head, 'th'), cells);
  }
  const table = 'section#view-reports table.reports-table';
  for (const viewport of [390, 861, 1280, 1920]) {
    const [head, cell] = [styleOf(`${table} thead tr th.reports-number`, viewport), styleOf(`${table} tbody tr td.reports-number`, viewport)];
    assert.deepEqual([head['text-align'], cell['text-align']], ['right', 'right']);
    const side = style => style['padding-inline'] || style.padding.split(' ')[1];
    assert.equal(side(head), side(cell), `${viewport} px`);
  }
});

test('R39F-F-08: de 861 a 1180 px a lista da busca abre à direita do menu lateral', () => {
  const topbar = 'main#appMain.main-content header.topbar';
  const search = `${topbar} div.topbar-actions div.global-search-container`;
  const number = value => Number.parseFloat(value) || 0;
  for (const viewport of [861, 901, 1050, 1180]) {
    assert.equal(styleOf(search, viewport).position, 'static', `${viewport} px`);
    assert.equal(styleOf(topbar, viewport).position, 'sticky', 'a lista se prende ao topo');
    const list = styleOf(`${search} div#globalSearchPalette.search-palette-dropdown`, viewport);
    const [, limit, gap] = /^min\((\d+)px, calc\(100% - 2 \* (\d+)px\)\)$/.exec(list.width);
    const available = viewport - 240; // menu lateral aberto
    const width = Math.min(number(limit), available - 2 * number(gap));
    const left = viewport - number(list.right) - width;
    assert.ok(left >= 240, `${viewport} px: a lista começa em ${left}`);
    assert.ok(width >= 500, `${viewport} px: largura de ${width}`);
  }
  assert.equal(styleOf(search, 1181).position, 'relative');
  assert.equal(styleOf(search, 860).position === 'static', false);
});

test('R40K-F-06, R40K-F-07, R40K-F-10 e R38F-F-01: textos longos quebram e os controles ficam dentro do cartão', () => {
  for (const viewport of [390, 760, 761, 861, 1250, 1920]) {
    const value = styleOf('section#view-configuration dl.diagnostic-v2-list div dd', viewport);
    assert.deepEqual([value['min-width'], value['overflow-wrap']], ['0', 'anywhere'], `${viewport} px`);
    for (const part of ['strong', 'span']) {
      const name = styleOf(`div#configurationList article.configuration-row span.config-row-info ${part}`, viewport);
      assert.equal(name['overflow-wrap'], 'anywhere', `${part} em ${viewport} px`);
      assert.notEqual(name['white-space'], 'nowrap', `${part} em ${viewport} px`);
      assert.notEqual(name.overflow, 'hidden', `${part} em ${viewport} px`);
    }
  }
  // Em 861 px o cartão tem cerca de 541 px por dentro; os dois botões e os espaços ocupam até 366 px.
  assert.match(styleOf('section#view-audit div.audit-toolbar div.audit-actions', 861)['grid-template-columns'], /^minmax\(140px, 1fr\) auto auto$/);
  const cell = 'table#processTable tbody tr td.process-cell-monitoring';
  assert.match(styleOf(cell, 390)['grid-template-columns'], /max-content\) minmax\(0, 1fr\)$/);
});

test('R39G-F-01 e R39G-F-02: ação de documento não encolhe, e ação destrutiva tem um estilo só', async () => {
  const action = 'section#view-documents article.document-record div.document-record-actions button.button.ghost';
  for (const viewport of [390, 760, 861, 1280]) assert.match(styleOf(action, viewport).flex, /^[01] 0 auto$/, `${viewport} px`);
  for (const place of [action.replace('ghost', 'danger'), 'dialog#financialDeleteConfirm footer button.button.danger', 'form#financialEntryForm footer button#financialEntryDelete.button.danger', 'form#discardPublicationForm footer button#discardPublicationSubmitBtn.button.danger']) {
    const style = styleOf(place, 1280);
    assert.deepEqual([style.color, style.background, style['border-color']], ['var(--v2-color-foreground)', 'var(--v2-color-danger-soft)', 'var(--v2-color-danger)'], place);
  }
  assert.doesNotMatch(await read('index.html'), /<button class="button danger[^>]*style=/);
});

test('R38F-F-02: a recusa ao salvar um papel é anunciada e usa a cor de erro; desistir da confirmação não', async () => {
  const source = await read('js/features/configuration.js');
  assert.match(source, /<p id="officeRoleFeedback" class="office-feedback" role="alert"><\/p>/);
  assert.match(source, /classList\?\.toggle\('is-error', type === 'error'\)/);
  assert.equal(styleOf('section#view-configuration p#officeRoleFeedback.office-feedback.is-error', 1280).color, 'var(--v2-color-danger)');
});
