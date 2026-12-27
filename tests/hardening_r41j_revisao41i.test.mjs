/**
 * Rodada 41J — correções da conferência 41I no navegador: R41I-F-04 e F-06 a F-12.
 *
 * Servidor, Store, importador e formulários reais. O leiaute é conferido pelo CSS que a página carrega
 * (`css-cascade.mjs`); isso não substitui a conferência visual. Dados sintéticos, sem navegador e sem rede externa.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

import { CONNECTION_FAILURE_MESSAGE } from '../js/core/api.js';
import { REFUSED_FINANCE_MESSAGE, refusalNotice } from '../js/core/client-reconciliation.js';
import { PROCESS_FINANCE_FORM_FIELDS, financeBlockReason, financeEntryRefusal, financeWriteBlock, hasProcessFinance, processFinanceWasRefused } from '../js/core/plan-access.js';
import { createImporterFeature } from '../js/features/importer.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { fetchSeries } from '../lib/calc/indices.mjs';
import { PROCESS_FINANCE_FIELDS } from '../lib/office/office-insights.mjs';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { renderReportsWorkspace } from '../js/views/ui-v2/reports-presenter.js';
import { styleOf } from './css-cascade.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
const CASE = '5001111-04.2099.8.21.0001';
const FEES = { feeType: 'exito', feePercentage: '30', feeAmount: '', feeMonthly: '', feeStatus: 'pendente', feeNotes: 'Trinta por cento no êxito', requisitionType: 'rpv', requisitionAmount: '1000', requisitionBank: 'Banco Teste', requisitionStatus: '' };

// ============================================================================
// R41I-F-04 — honorários e requisições
// ============================================================================

test('R41I-F-04: a tela conhece os mesmos campos financeiros que o servidor protege', () => {
  assert.deepEqual(PROCESS_FINANCE_FORM_FIELDS.filter(field => !PROCESS_FINANCE_FIELDS.includes(field)), []);
  // Os que o servidor protege e o formulário não pede são lançamentos feitos no próprio Financeiro.
  assert.deepEqual(PROCESS_FINANCE_FIELDS.filter(field => !PROCESS_FINANCE_FORM_FIELDS.includes(field)).sort(), ['expenses', 'feeInstallments', 'receipts', 'rpvAmount']);
});

test('R41I-F-04: o bloqueio vem da edição em execução ou da permissão da pessoa', () => {
  const as = (currentWorkspace, currentUser = {}) => ({ AtriumAuth: { currentWorkspace, currentUser } });
  assert.equal(financeWriteBlock(as({ plan: 'pro', financeIncluded: false })), 'plan', 'plano antigo anotado no cadastro não vence a edição');
  assert.equal(financeWriteBlock(as({ plan: 'basic' })), 'plan');
  assert.equal(financeWriteBlock(as({ plan: 'pro', financeIncluded: true })), '');
  assert.equal(financeWriteBlock(as({ financeIncluded: true }, { permissions: ['processes.read'] })), 'permission');
  for (const permission of ['finance.write', 'office.manage']) assert.equal(financeWriteBlock(as({ financeIncluded: true }, { permissions: [permission] })), '');
  assert.equal(financeWriteBlock(undefined), '');
  for (const text of [financeBlockReason(as({ financeIncluded: false })), financeBlockReason(as({ financeIncluded: true }, { permissions: [] })), financeEntryRefusal('gravar', as({ financeIncluded: false })), financeEntryRefusal('excluir', as({}, { permissions: [] }))]) {
    assert.ok(text.length > 40);
    assert.doesNotMatch(text, /finance\.write|\bpro\b|basic|backend/i);
  }
  assert.equal(hasProcessFinance({ feeStatus: 'em_dia', requisitionStatus: 'pago' }), false, 'situação sozinha não é honorário');
  assert.equal(hasProcessFinance({ feePercentage: 0 }), true);
  assert.equal(processFinanceWasRefused({}, { feeStatus: 'em_dia' }), false);
  assert.equal(processFinanceWasRefused({ feePercentage: 30 }, { feePercentage: '30' }), false);
});

const formOf = (tab, auth) => {
  const opened = [];
  const feature = createProcessesFeature({
    store: tab.store, windowRef: { AtriumAuth: auth }, documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'v2' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders: () => {}, openModal: (...args) => opened.push(args), showToast: () => {}, secureFetch: async () => ({ ok: true, json: async () => ({}) }),
    getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false, exportJson: () => {}
  });
  feature.render = () => [];
  return { feature, open(defaults) { feature.openProcessModal(defaults); const [mode, , , fields, values] = opened.at(-1); assert.equal(mode, 'process'); return { fields, defaults: values }; } };
};

for (const pro of [false, true]) {
  test(`R41I-F-04: ${pro ? 'com o Financeiro, os honorários são pedidos e gravados' : 'sem o Financeiro, nada é pedido para depois sumir'}`, async () => {
    await scenario(async ({ context, people, read: stored, write }) => {
      await write({ processes: [{ id: 'p-antigo', number: '', client: 'Bia Teste', scope: 'office', assignmentStatus: 'assigned', feeType: 'fixo', feeAmount: 500 }] });
      const status = await (await fetch(context.url('/api/auth/status'), { headers: people.titular.headers })).json();
      assert.equal(status.workspace.financeIncluded, pro);
      const auth = { currentWorkspace: status.workspace, currentUser: status.user };
      const tab = await openTab(people.titular, context.url);
      const form = formOf(tab, auth);
      const financeOf = fields => fields.filter(({ name }) => PROCESS_FINANCE_FORM_FIELDS.includes(name));

      const fresh = form.open();
      const notice = fresh.fields.find(({ type }) => type === 'notice');
      assert.equal(financeOf(fresh.fields).length, pro ? PROCESS_FINANCE_FORM_FIELDS.length : 0);
      assert.equal(notice?.label, pro ? undefined : financeBlockReason({ AtriumAuth: auth }));
      const saved = form.feature.saveProcess({ number: CASE, client: 'Ana Teste', stage: 'Inicial', ...(pro ? FEES : {}) }, fresh.defaults);
      assert.deepEqual(await tab.flush(), [], 'o servidor aceita tudo o que a tela enviou');
      assert.equal(refusalNotice(tab.store, 'processes', saved), null);
      let record = (await stored()).processes.find(item => item.id === saved.id);
      assert.equal(record.stage, 'Inicial');
      assert.equal(String(record.feePercentage ?? ''), pro ? '30' : '');
      assert.equal(record.requisitionBank || '', pro ? 'Banco Teste' : '');

      // Valor já gravado continua à vista, só para consulta, e a edição dos demais campos não mexe nele.
      const old = form.open(tab.store.state.processes.find(item => item.id === 'p-antigo'));
      assert.deepEqual([...new Set(financeOf(old.fields).map(({ disabled }) => Boolean(disabled)))], [!pro]);
      if (!pro) assert.match(old.fields.find(({ type }) => type === 'notice').label, /só para consulta/);
      const edited = form.feature.saveProcess({ number: '', client: 'Bia Teste', stage: 'Recursal', ...(pro ? { feeType: 'fixo', feeAmount: '700' } : {}) }, old.defaults);
      assert.deepEqual(await tab.flush(), []);
      record = (await stored()).processes.find(item => item.id === edited.id);
      assert.deepEqual([record.stage, record.feeType, Number(record.feeAmount)], ['Recursal', 'fixo', pro ? 700 : 500]);

      // Outra tela, aberta antes da troca de plano, ainda pede: a recusa é dita, e não vira sucesso.
      const late = formOf(tab, { currentWorkspace: { financeIncluded: true }, currentUser: status.user });
      const sent = { ...late.feature.saveProcess({ number: '5002222-23.2099.8.21.0001', client: 'Caio Teste', ...FEES }, late.open().defaults) };
      assert.deepEqual(await tab.flush(), pro ? [] : ['processes']);
      assert.deepEqual(refusalNotice(tab.store, 'processes', sent), pro ? null : { saved: true, message: REFUSED_FINANCE_MESSAGE });
    }, [], { env: pro ? { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } : {} });
  });
}

// ============================================================================
// R41I-F-09 e detalhes da importação
// ============================================================================

const element = () => {
  const names = new Set(['hidden']);
  return { innerHTML: '', textContent: '', value: '', disabled: false, isConnected: true, classList: { add: name => names.add(name), remove: name => names.delete(name), contains: name => names.has(name), toggle: (name, on) => { if (on) names.add(name); else names.delete(name); } } };
};

function importer({ store = {}, ...options } = {}) {
  const elements = Object.fromEntries(['importerPreviewCard', 'importerFileList', 'importerNotices', 'importerFileInput', 'importerCommitButton'].map(id => [id, element()]));
  const [toasts, audits] = [[], []];
  const state = { processes: [], contacts: [], tasks: [] };
  const feature = createImporterFeature({
    store: { state, save() {}, flush: async () => true, audit: (...entry) => audits.push(entry), ...store },
    documentRef: { getElementById: id => elements[id] || null }, showToast: (message, type) => toasts.push([type || '', message]),
    secureFetch: async (_, { body }) => ({ ok: true, json: async () => parseUploadedSpreadsheet(JSON.parse(body)) }), ...options
  });
  return { feature, elements, toasts, audits, state, upload: content => feature.handleUpload({ name: 'planilha.csv', arrayBuffer: async () => new TextEncoder().encode(content).buffer }) };
}

test('R41I-F-09: planilha sem registro não oferece confirmação nem anuncia conclusão', async () => {
  const screen = importer({ upsertContact: record => { screen.state.contacts.push({ ...record, id: 'c1' }); return { id: 'c1' }; } });
  await screen.upload('Foo;Bar\n1;2');
  assert.match(screen.elements.importerNotices.innerHTML, /Nenhuma linha pôde ser importada/);
  assert.equal(screen.elements.importerCommitButton.disabled, true);
  screen.toasts.length = 0;
  assert.equal(await screen.feature.commit(), false);
  assert.deepEqual([screen.toasts, screen.audits, screen.elements.importerCommitButton.disabled], [[], [], true]);
  await screen.upload('Nome;CPF\nAna Teste;1');
  assert.equal(screen.elements.importerCommitButton.disabled, false);
  assert.equal(await screen.feature.commit(), true);
  assert.match(screen.toasts.at(-1).join(' '), /^success Importação concluída: 0 processos, 1 contato/);
});

test('R41I-F-09: se nenhum registro é aproveitado, a revisão continua aberta com o motivo', async () => {
  const screen = importer({ upsertProcess: () => null, upsertContact: () => null });
  await screen.upload(`Número do Processo;Cliente\n${CASE};`);
  assert.equal(screen.elements.importerCommitButton.disabled, false);
  assert.equal(await screen.feature.commit(), false);
  assert.deepEqual(screen.toasts.at(-1), ['error', 'Nada foi importado. Confira o motivo na revisão.']);
  assert.match(screen.elements.importerNotices.innerHTML, /nenhum registro da planilha pôde ser aproveitado/);
  assert.equal(screen.elements.importerPreviewCard.classList.contains('hidden'), false);
  assert.deepEqual(screen.audits, []);
});

test('R41I-F-04: honorários da planilha que não serão gravados são ditos antes de confirmar', async () => {
  const sheet = `Número do Processo;Cliente;Honorários;Percentual\n${CASE};Ana Teste;Êxito;30`;
  const blocked = importer({ financeNotice: count => `${count} processo com honorários` });
  await blocked.upload(sheet);
  assert.match(blocked.elements.importerNotices.innerHTML, /1 processo com honorários/);
  await blocked.upload(`Número do Processo;Cliente\n${CASE};Ana Teste`);
  assert.doesNotMatch(blocked.elements.importerNotices.innerHTML, /honorários/);
  const free = importer();
  await free.upload(sheet);
  assert.equal(free.elements.importerNotices.innerHTML, '');
  assert.match(await read('js/portal.js'), /financeNotice: count => \{\s*const reason = financeBlockReason\(\);/);
});

test('R41I-F-12: a coluna do banco aparece em um aviso só', async () => {
  const sheet = 'Cliente;Celular;Banco;Telefone;E-mail\nAna Teste;5190001;Banco Teste;5190002;contato@example.test';
  const result = await parseUploadedSpreadsheet({ filename: 'planilha.csv', content: sheet });
  assert.ok(result.withheldColumns.includes('E-mail') && result.unusedColumns.includes('E-mail'), JSON.stringify(result.notices));
  const { elements, upload } = importer();
  await upload(sheet);
  const html = elements.importerNotices.innerHTML;
  assert.equal(html.split('“E-mail”').length - 1, 1, html);
  assert.match(html, /ponha essas colunas logo depois do nome/);
  assert.match(html, /2 colunas têm dados que não serão importados: “Banco”, “Telefone”/);
});

test('R41I-F-12: o que não foi gravado lista só o que existe', async () => {
  const sheet = `Processo;Tarefa;Cliente\n${CASE};Uma;Ana Teste`;
  const cases = [[['tasks'], '1 tarefa'], [['processes', 'tasks'], '1 processo e 1 tarefa']];
  for (const [refused, text] of cases) {
    let store;
    const add = collection => record => { store.state[collection].push(record); return record; };
    const screen = importer({
      store: { flush: async () => { store.lastFlush = { restoredRecords: refused.flatMap(collection => store.state[collection].map(({ id }) => ({ collection, id }))) }; return true; }, set lastFlush(value) { this.last = value; }, get lastFlush() { return this.last; } },
      upsertProcess: record => add('processes')({ ...record, id: 'p1' }), upsertContact: record => add('contacts')({ ...record, id: 'c1' }), upsertTask: record => add('tasks')({ ...record, id: 't1' })
    });
    store = { state: screen.state };
    await screen.upload(sheet);
    const feature = createImporterFeature({ store: Object.assign(store, { save() {}, audit() {}, flush: async () => { store.lastFlush = { restoredRecords: refused.flatMap(collection => store.state[collection].map(({ id }) => ({ collection, id }))) }; return true; } }),
      documentRef: { getElementById: id => screen.elements[id] || null }, upsertProcess: record => add('processes')({ ...record, id: 'p1' }), upsertContact: record => add('contacts')({ ...record, id: 'c1' }), upsertTask: record => add('tasks')({ ...record, id: 't1' }) });
    feature.data = await parseUploadedSpreadsheet({ filename: 'planilha.csv', content: sheet });
    assert.equal(await feature.commit(), true);
    assert.match(screen.elements.importerNotices.innerHTML, new RegExp(`Não foram gravados: ${text}, porque`));
  }
});

// ============================================================================
// R41I-F-07 — sem conexão
// ============================================================================

test('R41I-F-07: toda tela que usa a sessão recebe a falha de conexão em português', async () => {
  const source = await read('js/auth.js');
  assert.ok(source.includes(`'${CONNECTION_FAILURE_MESSAGE}'`), 'o texto é o mesmo de js/core/api.js');
  const start = source.indexOf('  async function reach(');
  const body = source.slice(start, source.indexOf('\n  }\n', start) + 4);
  const failures = [];
  const context = vm.createContext({ TypeError, CONNECTION_FAILURE_MESSAGE, resolveApiUrl: String, fetch: async () => { throw failures.at(-1); } });
  const reach = vm.runInContext(`${body}\nreach`, context);
  failures.push(new TypeError('Failed to fetch'));
  await assert.rejects(reach('/api/x'), error => error instanceof TypeError && error.message === CONNECTION_FAILURE_MESSAGE && error.cause === failures.at(-1));
  failures.push(Object.assign(new Error('abortado'), { name: 'AbortError' }));
  await assert.rejects(reach('/api/x'), error => error === failures.at(-1), 'cancelamento não é falta de conexão');
  assert.equal(source.match(/[^\w]fetch\(/g).length, 2, 'só `reach` e a leitura da sessão entre abas falam com o servidor');
  assert.match(source, /reach\(url,/);
});

test('R41I-F-07: Banco Central fora do alcance é explicado em português', async () => {
  const offline = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(fetchSeries(433, { start: '2099-01-01', end: '2099-02-01', from: '2099-01-01', to: '2099-02-01', fetchImpl: offline }), error => {
    assert.match(error.message, /^Não foi possível consultar os índices do Banco Central \(série 433\)/);
    assert.doesNotMatch(error.message, /fetch|failed/i);
    return error.name === 'IndicesError' && error.cause instanceof TypeError;
  });
});

// ============================================================================
// Leiaute: R41I-F-06, F-08, F-10, F-11 e F-12
// ============================================================================

const px = value => Number(/([\d.]+)px/.exec(value)[1]);

test('R41I-F-06: Diagnóstico e Cópias decidem as colunas pela largura do painel', () => {
  const panel = 'section#view-configuration section.configuration-system-panel';
  for (const viewport of [390, 861, 901, 1050, 1250, 1440]) {
    for (const [grid, least] of [['div.diagnostic-v2-grid', 260], ['div.backup-v2-grid', 260], ['section.diagnostic-v2-actions div.diagnostic-v2-action-grid', 180]]) {
      const columns = styleOf(`${panel} ${grid}`, viewport)['grid-template-columns'];
      assert.match(columns, /^repeat\(auto-fit, minmax\(min\(100%, \d+px\), 1fr\)\)$/, `${grid} em ${viewport} px`);
      assert.ok(px(columns) >= least);
    }
    assert.equal(styleOf(`${panel} article.diagnostic-v2-card div.diagnostic-v2-card-heading`, viewport)['flex-wrap'], 'wrap');
    assert.equal(styleOf(`${panel} dl.diagnostic-v2-list div`, viewport)['flex-wrap'], 'wrap');
    assert.equal(styleOf(`${panel} article.backup-v2-card button.button.gold`, viewport)['white-space'], 'normal');
  }
});

test('R41I-F-08: em Atendimentos, com o menu aberto, os títulos cabem nas colunas', () => {
  const [heading, item] = ['section#view-leads div.leads-v2-shell div.lead-v2-column-headings', 'section#view-leads div.leads-v2-shell div.lead-pipeline-item'];
  for (const viewport of [861, 901]) {
    const shell = viewport - 240 - 64;
    const inside = { 'lead-shell': shell };
    assert.equal(styleOf(item, viewport, inside)['flex-direction'], 'column', 'o número fica abaixo do nome da etapa');
    const style = styleOf(heading, viewport, inside);
    const fixed = [96, 88, 100, 12].reduce((sum, width) => sum + width, 0) + 5 * 8 + 2 * px(style['padding-inline']);
    assert.ok(shell - fixed >= 190, `${viewport} px: sobram ${shell - fixed}px para interessado e origem`);
  }
  assert.equal(styleOf(item, 1250, { 'lead-shell': 946 })['flex-direction'], undefined);
});

test('R41I-F-10: os seletores de papel acompanham a largura do cartão', () => {
  const controls = 'section#view-configuration div.office-member-controls';
  for (const viewport of [390, 760, 861, 1250]) {
    assert.match(styleOf(controls, viewport)['grid-template-columns'], /^repeat\(auto-fit, minmax\(min\(100%, 190px\), 1fr\)\)$/);
    assert.equal(styleOf(`${controls} label.office-inline-field`, viewport)['min-width'], '0');
    const select = styleOf(`${controls} label.office-inline-field select`, viewport);
    assert.deepEqual([select.width, select['min-width']], ['100%', '0']);
    if (viewport <= 760) assert.ok(px(select['font-size']) >= 16);
  }
});

test('R41J: formulários e cartões de Escritório cabem no painel em toda largura', () => {
  const form = 'section#view-configuration article.office-card form.office-form';
  for (const viewport of [390, 861, 901, 1050, 1250]) {
    assert.equal(styleOf('section#view-configuration article.office-card', viewport)['grid-template-columns'], 'minmax(0, 1fr)');
    for (const field of ['label input', 'label input[type="password"]', 'label select']) {
      const style = styleOf(`${form} ${field}`, viewport);
      assert.deepEqual([style.width, style['min-width']], ['100%', '0'], `${field} em ${viewport} px`);
      assert.ok(px(style['min-height']) >= (viewport <= 760 ? 44 : 40));
      if (viewport <= 760) assert.ok(px(style['font-size'] || style.font) >= 16, `${field} em ${viewport} px`);
    }
    assert.equal(styleOf('section#view-configuration div.office-access-mode', viewport)['flex-wrap'], 'wrap');
    // Em coluna, a base da flexão vira altura: no celular ela não pode reservar espaço vazio.
    if (viewport <= 760) assert.equal(styleOf('section#view-configuration div.office-access-mode div', viewport).flex, '0 0 auto');
    assert.equal(styleOf('section#view-configuration div.office-access-mode button.button', viewport)['white-space'], 'normal');
  }
});

test('R41J: "Concluir" cabe na coluna da tarefa e o selo de duas linhas respira', () => {
  for (const viewport of [861, 1024, 1050, 1250, 1440]) {
    const row = styleOf('div#view-kanban article.task-list-row', viewport)['grid-template-columns'];
    assert.ok(px(row) >= 46, `${viewport} px: ${row}`);
  }
  assert.equal(styleOf('section#view-leads span.lead-v2-status', 861)['padding-block'], '3px');
});

test('R41J: a lista nativa do formulário fica presa ao campo, e o cartão não rola por dentro', async () => {
  const css = await read('css/views/ui-v2/field-suggest.css');
  assert.match(css, /\.modal \.field:has\(select\.field-select-native\) \{ position: relative; \}/);
});

test('R41I-F-11: as etiquetas de prazo e audiência têm contraste de 4,5:1 nos dois temas', async () => {
  const tokens = await read('css/views/ui-v2/tokens.css');
  const hex = color => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16));
  const all = name => [...tokens.matchAll(new RegExp(`--v2-color-${name}: (#[0-9A-Fa-f]{6});`, 'g'))].map(match => hex(match[1]));
  const mix = (a, b, share) => a.map((value, at) => value * share + b[at] * (1 - share));
  const luminance = color => color.map(value => value / 255).map(value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)).reduce((sum, value, at) => sum + value * [0.2126, 0.7152, 0.0722][at], 0);
  const ratio = (a, b) => { const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (high + 0.05) / (low + 0.05); };
  for (const kind of ['prazo', 'audiencia']) {
    const style = styleOf(`div.task-list-tags-line span.task-tag.type-tag.${kind}`, 1250);
    const [, accent, share] = /^color-mix\(in srgb, (#\w{6}) (\d+)%, var\(--v2-color-foreground\)\)$/.exec(style.color);
    const [, r, g, b, alpha] = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(style.background).map(Number);
    const [foregrounds, surfaces] = [all('foreground'), all('surface')];
    assert.ok(foregrounds.length >= 2 && surfaces.length === foregrounds.length);
    foregrounds.forEach((foreground, theme) => {
      const contrast = ratio(mix(hex(accent), foreground, share / 100), mix([r, g, b], surfaces[theme], alpha));
      assert.ok(contrast >= 4.5, `${kind}, tema ${theme}: ${contrast.toFixed(2)}`);
    });
  }
});

test('R41I-F-12: alinhamentos, foco e rodapé do compromisso', async () => {
  for (const viewport of [768, 861, 901]) assert.equal(styleOf('section#view-importer ol.importer-steps', viewport)['grid-template-columns'], 'repeat(2, minmax(0, 1fr))');
  for (const part of ['strong', 'small']) assert.notEqual(styleOf(`section#view-importer ol.importer-steps li ${part}`, 1050)['white-space'], 'nowrap');
  assert.equal(styleOf('section#view-reports table.reports-table th button.reports-sort', 1250)['min-height'], '0');
  const css = await read('css/views/ui-v2/shell.css');
  assert.match(css, /\.global-search:has\(input:focus-visible\) \{ outline: 2px solid/);
  assert.match(css, /\.global-search input:focus-visible \{ outline: 0 !important; \}/);
  assert.match(await read('css/views/ui-v2/processes.css'), /\.process-cell-monitoring::before \{ text-align: left; \}/);
  const agenda = await read('css/views/ui-v2/agenda.css');
  assert.match(agenda, /\[data-modal-mode="agenda"\] #modalFields \{ flex: 1; min-height: 0;[^}]*overflow-y: auto; \}/);
  assert.match(agenda, /\[data-modal-mode="agenda"\] #modalForm \{[^}]*overflow: hidden; \}/);
  assert.match(await read('css/views/ui-v2/configuration.css'), /:not\(\[data-recovery-access\]\):has\(> \.v2-view-loading-shell\.is-error\) > \.configuration-toolbar \{ display: none; \}/);
});

test('R41I-F-12: textos da tela', async () => {
  const row = { responsible: 'Ana Teste', completed: 1, points: 1.5, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 };
  const completion = { responsible: 'Ana Teste', completedBy: '', title: 'Tarefa', type: 'Tarefa', client: '', process: '', completedAt: '2099-01-02', durationMinutes: null, delayDays: null, points: 1.5 };
  const html = renderReportsWorkspace({ report: { totals: { completed: 1, points: 1.5, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 }, rows: [row], completions: [completion], byType: [], filters: { period: '30d' }, filterOptions: { responsibles: [], taskTypes: [] }, range: { start: '2099-01-01', end: '2099-01-31', label: '' } } });
  assert.equal(html.match(/>1,5</g).length, 3);
  assert.doesNotMatch(html, />1\.5</);
  const [documents, configuration, modal, portal] = await Promise.all(['js/features/documents.js', 'js/features/configuration.js', 'js/components/modal.js', 'js/portal.js'].map(read));
  assert.doesNotMatch(documents, />Preview<|Preview seguro|preview seguro/);
  assert.match(documents, /document\.documentDate \? formatDate\(document\.documentDate\)/);
  assert.doesNotMatch(configuration, /v2\.0/);
  assert.match(modal, /mode === 'reauth' \? 'Confirmar'/);
  assert.match(portal, /'#btnExportAuditLog, #view-audit :is\(\.audit-export-note, \.audit-export-hint\)'\)\.forEach\(el => el\.classList\.toggle\('hidden', !exportsAudit\)\)/);
});
