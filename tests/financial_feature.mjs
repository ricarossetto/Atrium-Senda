import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { generateTotp } from '../lib/security.mjs';
import { createFinancialFeature } from '../js/features/financial.js';
import { postJson, startTestServer } from './helpers.mjs';

console.log('\n===============================================================');
console.log('  ATRIUM — CARACTERIZAÇÃO DA FEATURE FINANCEIRO / RPV');
console.log('===============================================================\n');

const visualArtifactsDir = fileURLToPath(new URL('../artifacts/financial-feature/', import.meta.url));
fs.mkdirSync(visualArtifactsDir, { recursive: true });

const financialSource = fs.readFileSync(new URL('../js/features/financial.js', import.meta.url), 'utf8');
const documentsSource = fs.readFileSync(new URL('../js/features/documents.js', import.meta.url), 'utf8');
const portalSource = fs.readFileSync(new URL('../js/portal.js', import.meta.url), 'utf8');
const processesSource = fs.readFileSync(new URL('../js/features/processes.js', import.meta.url), 'utf8');

for (const forbiddenImport of [
  'portal.js', 'processes.js', 'documents.js', 'agenda.js', 'publications.js',
  'tasks.js', 'contacts.js', 'leads.js'
]) {
  assert.equal(financialSource.includes(forbiddenImport), false, 'Financeiro não pode importar ' + forbiddenImport + '.');
}
for (const forbiddenSideEffect of ['XMLHttpRequest', 'WebSocket', 'localStorage', 'sessionStorage']) {
  assert.equal(financialSource.includes(forbiddenSideEffect), false, 'Financeiro não pode introduzir ' + forbiddenSideEffect + '.');
}
// O financeiro só pode falar HTTP com o classificador assistido (leitura do derivado e lote de
// sugestões, ambos sem escrita financeira). Qualquer outro destino é transporte paralelo.
const fetchTargets = [...financialSource.matchAll(/fetchImpl\('([^']+)'/g)].map(match => match[1]);
assert.ok(fetchTargets.length > 0, 'Financeiro consulta o derivado de sugestões por HTTP.');
for (const target of fetchTargets) {
  assert.match(target, /^\/api\/ai-classifier\//, 'Financeiro só pode chamar rotas do classificador, achei ' + target + '.');
}
assert.equal(financialSource.includes("fetch('/api/financial"), false, 'Financeiro não pode ter endpoint financeiro próprio.');
for (const forbiddenCollection of [
  'state.financial', 'state.financialEntries', 'state.payments', 'state.ledger',
  "upsert('financial", "upsert('payments", "upsert('ledger"
]) {
  assert.equal(financialSource.includes(forbiddenCollection), false, 'Financeiro não pode criar coleção: ' + forbiddenCollection + '.');
}
assert.match(financialSource, /^import \{ Store \} from '\.\.\/core\/store\.js(\?v=[^']*)?';/);
assert.equal((financialSource.match(/^import /gm) || []).length, 5, 'Financeiro importa Store oficial, combobox compartilhado, a regra do plano, a transição de página e o gráfico — sem transporte paralelo.');
assert.match(financialSource, /import \{ installModalComboboxes \} from '\.\.\/components\/modal\.js(?:\?v=[^']*)?';/);
assert.match(portalSource, /import \{ createFinancialFeature \} from '\.\/features\/financial\.js(\?v=[^']*)?';/);
assert.equal((portalSource.match(/createFinancialFeature\(/g) || []).length, 1, 'Portal deve instanciar Financeiro uma única vez.');
assert.equal(portalSource.includes('this.financialFilter'), false, 'Portal não pode manter shadow state do filtro financeiro.');
assert.equal(portalSource.includes("Store.upsert('processes', process)"), false, 'Mutation financeira concreta não pode permanecer no portal.');
assert.equal((portalSource.match(/Lançamento financeiro registrado/g) || []).length, 0, 'Audit financeiro concreto não pode permanecer no portal.');
assert.match(portalSource, /renderFinancial\(query = ''\) \{\s*return getFinancialFeature\(\)\.render\(query\);\s*\}/);
assert.match(portalSource, /openFinancialEntryModal\(\) \{\s*return getFinancialFeature\(\)\.openEntryModal\(\);\s*\}/);
assert.match(portalSource, /closeFinancialEntryModal\(\) \{\s*return getFinancialFeature\(\)\.closeEntryModal\(\);\s*\}/);
assert.match(portalSource, /updateFinancialModalSummary\(\) \{\s*return getFinancialFeature\(\)\.updateModalSummary\(\);\s*\}/);
assert.match(portalSource, /handleFinancialEntrySubmit\(event\) \{\s*return getFinancialFeature\(\)\.handleEntrySubmit\(event\);\s*\}/);
assert.equal((documentsSource.match(/btnGenDocPrestacao'\)\?\.addEventListener/g) || []).length, 1, 'Bridge de prestação de contas deve permanecer único em Documents.');
assert.match(documentsSource, /btnGenDocPrestacao'\)\?\.addEventListener\('click', \(\) => open\(\{ type: 'prestacao_contas_rpv' \}\)\)/);
assert.equal(financialSource.includes('generatePrestacaoContasRpvText'), false);
assert.equal(financialSource.includes('prestacao de contas'), false);
assert.match(processesSource, /store\.upsert\('processes', record\)/, 'Processos deve conservar seu CRUD oficial.');
assert.match(processesSource, /item\.feeAmount/, 'Processos deve conservar a exibição financeira histórica.');

const listeners = {};
const addListener = id => (type, listener) => {
  listeners[id] ||= [];
  listeners[id].push({ type, listener });
};
const makeClassList = initial => {
  const values = new Set(initial || []);
  return {
    add: value => values.add(value),
    remove: value => values.delete(value),
    contains: value => values.has(value),
    toggle(value, force) {
      if (force === undefined ? !values.has(value) : force) values.add(value);
      else values.delete(value);
    }
  };
};
const filterButtons = ['all', 'rpv', 'honorarios', 'recebimentos'].map((value, index) => ({
  dataset: { finFilter: value },
  classList: makeClassList(index === 0 ? ['active'] : [])
}));
const unitElements = {
  financialFilters: {
    addEventListener: addListener('financialFilters'),
    querySelectorAll: () => filterButtons
  },
  financialSearch: { value: '', addEventListener: addListener('financialSearch') },
  newFinancialEntryButton: { addEventListener: addListener('newFinancialEntryButton') },
  financialEntryClose: { addEventListener: addListener('financialEntryClose') },
  financialEntryCancel: { addEventListener: addListener('financialEntryCancel') },
  financialEntryBackdrop: { classList: makeClassList(['hidden']), addEventListener: addListener('financialEntryBackdrop') },
  financialEntryForm: { addEventListener: addListener('financialEntryForm'), reset() {} },
  finGrossInput: { value: '', addEventListener: addListener('finGrossInput') },
  finFeePctInput: { value: '30', addEventListener: addListener('finFeePctInput') },
  finTypeSelect: { addEventListener: addListener('finTypeSelect') },
  financialTableBody: { innerHTML: '' },
  finMetricHonorarios: { textContent: '' },
  finMetricRpvCount: { textContent: '' }
};
const unitStore = {
  state: {
    processes: [
      { id: 'zero', number: 'RPV-ZERO', client: 'Cliente Zero Sintético', requisitionStatus: 'requisitado', requisitionAmount: 0, rpvAmount: 999, economicValue: 888, feePercentage: 0 },
      { id: 'rpv', number: 'RPV-FALLBACK', client: 'Cliente RPV Sintético', requisitionStatus: 'aguardando_deposito', rpvAmount: 1000, feePercentage: 20 },
      { id: 'economic', number: 'RPV-ECONOMIC', client: 'Cliente Econômico Sintético', requisitionStatus: 'disponivel_saque', economicValue: 2000, feePercentage: 25, feeAmount: 600 },
      { id: 'repassado', number: 'RPV-REPASSADO', client: 'Cliente Repassado Sintético', requisitionStatus: 'repassado', requisitionAmount: 300, feePercentage: 10 },
      { id: 'pago', number: 'RPV-PAGO', client: 'Cliente Pago Sintético', requisitionStatus: 'pago', requisitionAmount: 400, feePercentage: 10 },
      { id: 'quitado', number: 'RPV-QUITADO', client: 'Cliente Quitado Sintético', requisitionStatus: 'quitado', requisitionAmount: 500, feePercentage: 10 },
      { id: 'unknown', number: 'RPV-UNKNOWN', client: 'Cliente Desconhecido Sintético', requisitionStatus: 'status_sintetico', requisitionAmount: 100, feePercentage: 200 },
      { id: 'fee', number: 'HON-FIXO', client: 'Cliente Fixo Sintético', feeType: 'fixo', feeAmount: 400 },
      { id: 'monthly', number: 'HON-MENSAL', client: 'Cliente Mensal Sintético', feeType: 'mensalidade sintética', feeMonthly: 200 },
      { id: 'paid-fee', number: 'HON-PAGO', client: 'Cliente Honorário Pago', feeType: 'fixo', feeAmount: 500, feeStatus: 'pago' }
    ]
  }
};
const unitDocument = {
  body: { style: { overflow: '' } },
  getElementById: id => unitElements[id] || null
};
const unitFeature = createFinancialFeature({
  store: unitStore,
  documentRef: unitDocument,
  normalizeText: value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(),
  escapeHtml: value => String(value ?? ''),
  formatCurrency: value => 'BRL ' + Number(value).toFixed(2)
});

let renderCalls = 0;
const realRender = unitFeature.render.bind(unitFeature);
unitFeature.render = (...args) => {
  renderCalls++;
  return realRender(...args);
};
assert.equal(unitFeature.filter, 'all');
assert.equal(unitFeature.init(), true);
assert.equal(unitFeature.init(), false);
for (const id of [
  'financialFilters', 'financialSearch', 'newFinancialEntryButton', 'financialEntryClose',
  'financialEntryCancel', 'financialEntryBackdrop', 'financialEntryForm', 'finGrossInput',
  'finFeePctInput', 'finTypeSelect'
]) {
  assert.equal(listeners[id].length, 1, id + ' deve ter exatamente um listener após dois init().');
}

for (const button of filterButtons) {
  const before = renderCalls;
  listeners.financialFilters[0].listener({ target: { closest: () => button } });
  assert.equal(unitFeature.filter, button.dataset.finFilter);
  assert.equal(renderCalls, before + 1, 'Filtro deve disparar um único render.');
  assert.equal(filterButtons.filter(item => item.classList.contains('active')).length, 1);
  assert.equal(button.classList.contains('active'), true);
}
listeners.financialFilters[0].listener({ target: { closest: () => filterButtons[0] } });
unitFeature.render();
assert.equal(unitElements.finMetricHonorarios.textContent, 'BRL 1600.00');
assert.equal(unitElements.finMetricRpvCount.textContent, '7 requisições');
const allHtml = unitElements.financialTableBody.innerHTML;
for (const expected of [
  'Requisitado / Expedido', 'status-chip muted',
  'Aguardando Depósito', 'status-chip warning',
  'Disponível para Saque', 'status-chip info',
  'Repassado e Quitado', 'status-chip connected',
  'Status sintetico', 'BRL 0.00', 'BRL 1000.00', 'BRL 2000.00',
  'BRL 600.00', 'BRL 1400.00', 'BRL 200.00'
]) {
  assert.ok(allHtml.includes(expected), 'Render histórico deve preservar: ' + expected);
}
assert.match(allHtml, /RPV-ZERO[\s\S]*RPV \/ Alvará \(0%\)[\s\S]*BRL 0\.00[\s\S]*BRL 0\.00[\s\S]*BRL 0\.00/);
assert.match(allHtml, /RPV-FALLBACK[\s\S]*RPV \/ Alvará \(20%\)[\s\S]*BRL 1000\.00[\s\S]*BRL 200\.00[\s\S]*BRL 800\.00/);
// Valem os R$ 600 informados, que não são 25% de R$ 2.000: a linha não mostra o percentual.
assert.match(allHtml, /RPV-ECONOMIC(?:(?!<\/tr>)[\s\S])*>RPV \/ Alvará<(?:(?!<\/tr>)[\s\S])*BRL 2000\.00[\s\S]*BRL 600\.00[\s\S]*BRL 1400\.00/);
assert.match(allHtml, /RPV-UNKNOWN[\s\S]*BRL 100\.00[\s\S]*BRL 200\.00[\s\S]*BRL 0\.00/);

listeners.financialFilters[0].listener({ target: { closest: () => filterButtons[1] } });
assert.ok(unitElements.financialTableBody.innerHTML.includes('RPV-FALLBACK'));
assert.equal(unitElements.financialTableBody.innerHTML.includes('HON-FIXO'), false);
listeners.financialSearch[0].listener({ target: { value: 'cliente economico sintetico' } });
assert.ok(unitElements.financialTableBody.innerHTML.includes('RPV-ECONOMIC'));
assert.equal(unitElements.financialTableBody.innerHTML.includes('RPV-FALLBACK'), false);
listeners.financialFilters[0].listener({ target: { closest: () => filterButtons[2] } });
listeners.financialSearch[0].listener({ target: { value: 'mensalidade sintetica' } });
assert.ok(unitElements.financialTableBody.innerHTML.includes('HON-MENSAL'));
assert.equal(unitElements.financialTableBody.innerHTML.includes('HON-FIXO'), false);
listeners.financialSearch[0].listener({ target: { value: 'busca sem resultado' } });
assert.match(unitElements.financialTableBody.innerHTML, /Nenhum lançamento financeiro ou requisição RPV localizada/);

const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
const browser = await chromium.launch({ headless: true });

try {
  const moduleResponse = await fetch(server.baseUrl + '/js/features/financial.js');
  assert.equal(moduleResponse.status, 200, 'Módulo Financeiro deve ser servido com HTTP 200.');
  assert.match(moduleResponse.headers.get('content-type') || '', /javascript/);

  const password = 'Senha-Teste-Financeiro-2026!';
  let response = await postJson(server.baseUrl + '/api/auth/setup', {
    username: 'admin_financeiro',
    displayName: 'Advogada Financeira',
    email: 'financeiro@example.test',
    password
  });
  const setup = await response.json();
  response = await postJson(server.baseUrl + '/api/auth/setup/verify', {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret)
  });
  assert.equal(response.status, 200);
  const cookiePair = response.headers.get('set-cookie').split(';')[0];
  const separator = cookiePair.indexOf('=');

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'pt-BR' });
  await context.addCookies([{
    name: cookiePair.slice(0, separator),
    value: cookiePair.slice(separator + 1),
    url: server.baseUrl
  }]);
  const page = await context.newPage();
  const pageErrors = [];
  const observedRequests = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith('/api/')) observedRequests.push({ url: request.url(), method: request.method() });
  });
  await page.addInitScript(() => {
    localStorage.setItem('jurisflow_tour_completed', 'true');
    localStorage.setItem('jurisflow_tour_seen', 'true');
    localStorage.setItem('atrium_tour_seen', 'true');
    localStorage.setItem('atrium:ui:mode', 'classic');
  });
  await page.goto(server.baseUrl, { waitUntil: 'networkidle' });
  await page.locator('#appShell:not(.hidden)').waitFor();

  const processIds = ['target-rpv', 'target-exito', 'target-fixo', 'target-mensal', 'target-custas'];
  await page.evaluate(ids => {
    // Exercita a compatibilidade interna legada; o bootstrap público continua exclusivamente V2.
    document.documentElement.dataset.ui = 'classic';
    const store = window.Atrium.Store;
    store.state.settings.demoMode = false;
    store.state.tasks = [];
    store.state.leads = [];
    store.state.audit = [];
    store.state.processes = [
      {
        id: 'dashboard-divergence', number: 'RPV-DASH-SINTETICO', client: 'Cliente Dashboard Sintético',
        court: 'Tribunal Sintético', feeType: 'exito', feePercentage: 30, feeAmount: 2500,
        requisitionAmount: 10000, requisitionStatus: 'requisitado', customField: 'preservar-dashboard'
      },
      {
        id: 'honor-pending', number: 'HON-SINTETICO', client: 'Cliente Honorário Sintético',
        court: 'Tribunal Honorário Sintético', feeType: 'fixo', feeAmount: 400,
        customField: 'preservar-honorario'
      },
      ...ids.map((id, index) => ({
        id,
        number: 'PROC-FIN-' + (index + 1),
        client: 'Cliente Lançamento ' + (index + 1),
        court: 'Tribunal Sintético ' + (index + 1),
        customField: 'campo-intacto-' + (index + 1),
        monitoring: 'active'
      }))
    ];
    window.portalApp.renderAll();
    return store.flush();
  }, processIds);

  await page.evaluate(() => window.Atrium.App.switchView('dashboard'));
  assert.equal(await page.locator('#widgetHonorariosPending').textContent(), 'R$\u00a03.400,00', 'Êxito de 30% sobre a requisição de 10.000 mais 400 de honorário fixo.');

  await page.evaluate(() => window.Atrium.App.switchView('financial'));
  await page.locator('#view-financial.active').waitFor();
  assert.deepEqual(await page.locator('#financialFilters button').evaluateAll(buttons => buttons.map(button => [button.dataset.finFilter, button.textContent.trim()])), [
    ['all', 'Todos'], ['rpv', 'RPVs / Alvarás'], ['honorarios', 'Honorários'], ['recebimentos', 'Recebimentos'], ['despesas', 'Despesas'], ['sugestao', 'Com sugestão']
  ]);
  assert.equal(await page.locator('#finMetricHonorarios').textContent(), 'R$\u00a03.400,00', 'O Financeiro mostra o mesmo total da área de trabalho: antes mostrava 2.900.');
  assert.equal(await page.locator('#finMetricRpvCount').textContent(), '1 requisição');
  assert.equal(await page.locator('#financialTableBody tr').count(), 2);
  const initialText = await page.locator('#financialTableBody').textContent();
  for (const expected of ['RPV-DASH-SINTETICO', 'Cliente Dashboard Sintético', 'RPV / Alvará (30%)', '10.000,00', '3.000,00', '7.000,00', 'Requisitado / Expedido', 'HON-SINTETICO', 'A Faturar']) {
    assert.ok(initialText.includes(expected), 'Tabela financeira deve preservar: ' + expected);
  }

  const requestsBeforeReadOnly = observedRequests.length;
  await page.locator('#financialFilters [data-fin-filter="rpv"]').click();
  assert.equal(await page.locator('#financialTableBody tr').count(), 1);
  assert.equal(await page.locator('#financialFilters button.active').count(), 1);
  await page.locator('#financialFilters [data-fin-filter="honorarios"]').click();
  assert.equal(await page.locator('#financialTableBody tr').count(), 1);
  await page.locator('#financialSearch').fill('cliente honorario sintetico');
  assert.ok((await page.locator('#financialTableBody').textContent()).includes('HON-SINTETICO'));
  // Recarregar os dados e voltar à tela mantêm o texto do campo, e a lista continua a que ele pede.
  await page.locator('#financialFilters [data-fin-filter="all"]').click();
  const searched = await page.locator('#financialTableBody tr').count();
  for (const redraw of [() => window.portalApp.renderAll(), () => { window.portalApp.switchView('dashboard'); window.portalApp.switchView('financial'); }]) {
    await page.evaluate(redraw);
    assert.deepEqual([await page.locator('#financialSearch').inputValue(), await page.locator('#financialTableBody tr').count()], ['cliente honorario sintetico', searched]);
  }
  await page.locator('#financialSearch').fill('busca financeira inexistente');
  assert.match(await page.locator('#financialTableBody').textContent(), /Nenhum lançamento financeiro ou requisição RPV localizada/);
  await page.locator('#financialSearch').fill('');
  await page.locator('#financialFilters [data-fin-filter="all"]').click();

  await page.click('#themeToggleButton');
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(visualArtifactsDir, 'financial-desktop-dark.png'), fullPage: true });
  await page.click('#themeToggleButton');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await page.screenshot({ path: path.join(visualArtifactsDir, 'financial-desktop-light.png'), fullPage: true });
  await page.click('#themeToggleButton');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await page.waitForFunction(() => document.querySelectorAll('#toastRegion .toast').length === 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('#financialFilters').isVisible(), true);
  assert.equal(await page.locator('#financialSearch').isVisible(), true);
  assert.equal(await page.locator('#financialTable').isVisible(), true);
  await page.screenshot({ path: path.join(visualArtifactsDir, 'financial-mobile-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.click('#newFinancialEntryButton');
  await page.locator('#financialEntryBackdrop:not(.hidden)').waitFor();
  assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden');
  assert.deepEqual(await page.locator('#finProcessSelect option').evaluateAll(options => options.map(option => option.value)), ['', 'dashboard-divergence', 'honor-pending', ...processIds]);
  assert.equal(await page.locator('#finProcessSelect').inputValue(), '');
  assert.equal(await page.locator('#finTypeSelect').inputValue(), 'rpv');
  assert.equal(await page.locator('#finStatusSelect').inputValue(), 'requisitado');
  assert.equal(await page.locator('#finFeePctInput').inputValue(), '', 'O percentual abre em branco: 30% não pode ser suposto.');
  assert.match(await page.locator('#finFeePctHint').textContent(), /em branco/);
  assert.deepEqual(await page.locator('#finSumGross, #finSumFee, #finSumNet').allTextContents(), ['R$\u00a00,00', 'R$\u00a00,00', 'R$\u00a00,00']);
  await page.fill('#finGrossInput', '0');
  await page.fill('#finFeePctInput', '0');
  assert.deepEqual(await page.locator('#finSumGross, #finSumFee, #finSumNet').allTextContents(), ['R$\u00a00,00', 'R$\u00a00,00', 'R$\u00a00,00']);
  await page.fill('#finGrossInput', '1234.56');
  await page.fill('#finFeePctInput', '12.5');
  assert.deepEqual(await page.locator('#finSumGross, #finSumFee, #finSumNet').allTextContents(), ['R$\u00a01.234,56', 'R$\u00a0154,32', 'R$\u00a01.080,24']);
  await page.selectOption('#finTypeSelect', 'exito');
  assert.deepEqual(await page.locator('#finSumGross, #finSumFee, #finSumNet').allTextContents(), ['R$\u00a01.234,56', 'R$\u00a0154,32', 'R$\u00a01.080,24']);
  await page.screenshot({ path: path.join(visualArtifactsDir, 'financial-modal-dark.png'), fullPage: true });
  await page.locator('#finModalTitle').click();
  assert.equal(await page.locator('#financialEntryBackdrop').evaluate(element => element.classList.contains('hidden')), false, 'Click interno não deve fechar o modal.');
  await page.click('#financialEntryClose');
  await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.body.style.overflow), '');
  await page.click('#newFinancialEntryButton');
  await page.click('#financialEntryCancel');
  await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
  await page.click('#newFinancialEntryButton');
  await page.locator('#financialEntryBackdrop', { has: page.locator('.financial-entry-modal') }).click({ position: { x: 3, y: 3 } });
  await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
  assert.equal(observedRequests.length, requestsBeforeReadOnly, 'Render, filtros, busca e modal não devem criar requests de negócio.');

  await page.click('#newFinancialEntryButton');
  await page.evaluate(() => {
    const option = document.createElement('option');
    option.value = 'processo-inexistente';
    option.textContent = 'Processo sintético inexistente';
    document.getElementById('finProcessSelect').appendChild(option);
    const store = window.Atrium.Store;
    window.__financialOriginalMethods = { upsert: store.upsert, audit: store.audit, save: store.save };
    window.__financialInvalidCounts = { upsert: 0, audit: 0, save: 0 };
    store.upsert = function (...args) { window.__financialInvalidCounts.upsert++; return window.__financialOriginalMethods.upsert.apply(this, args); };
    store.audit = function (...args) { window.__financialInvalidCounts.audit++; return window.__financialOriginalMethods.audit.apply(this, args); };
    store.save = function (...args) { window.__financialInvalidCounts.save++; return window.__financialOriginalMethods.save.apply(this, args); };
  });
  await page.selectOption('#finProcessSelect', 'processo-inexistente');
  await page.fill('#finGrossInput', '500');
  await page.fill('#finFeePctInput', '10');
  await page.click('#financialEntryForm button[type="submit"]');
  assert.deepEqual(await page.evaluate(() => window.__financialInvalidCounts), { upsert: 0, audit: 0, save: 0 });
  assert.equal(await page.locator('#financialEntryBackdrop').evaluate(element => element.classList.contains('hidden')), false);
  assert.equal(await page.locator('#toastRegion .toast.error').last().textContent(), 'Selecione um processo válido para vincular o lançamento.');
  await page.evaluate(() => {
    const store = window.Atrium.Store;
    Object.assign(store, window.__financialOriginalMethods);
    delete window.__financialOriginalMethods;
    delete window.__financialInvalidCounts;
  });
  await page.click('#financialEntryCancel');

  const initialTargets = await page.evaluate(ids => Object.fromEntries(ids.map(id => {
    const process = window.Atrium.Store.state.processes.find(item => item.id === id);
    return [id, JSON.parse(JSON.stringify(process))];
  })), processIds);
  const submitCases = [
    { id: 'target-rpv', type: 'rpv', gross: '1000', percentage: '10', status: 'requisitado' },
    { id: 'target-exito', type: 'exito', gross: '2000', percentage: '20', status: 'aguardando_exito' },
    { id: 'target-fixo', type: 'fixo', gross: '3000', status: 'pendente' },
    { id: 'target-mensal', type: 'mensal', gross: '4000', status: 'em_dia' }
  ];
  const requestsBeforeSaves = observedRequests.length;
  for (const item of submitCases) {
    await page.click('#newFinancialEntryButton');
    await page.selectOption('#finProcessSelect', item.id);
    await page.selectOption('#finTypeSelect', item.type);
    await page.selectOption('#finStatusSelect', item.status);
    await page.fill('#finGrossInput', item.gross);
    if (['rpv', 'exito'].includes(item.type)) await page.fill('#finFeePctInput', item.percentage);
    else assert.deepEqual([await page.locator('#finFeePctInput').isDisabled(), await page.locator('#finFeePctInput').inputValue()], [true, ''], 'Fixo e mensal não têm percentual: ' + item.type);
    await page.click('#financialEntryForm button[type="submit"]');
    await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
  }
  await page.click('#newFinancialEntryButton');
  await page.selectOption('#finProcessSelect', 'target-custas');
  await page.selectOption('#finTypeSelect', 'despesa');
  await page.selectOption('#finStatusSelect', 'pendente');
  await page.fill('#finDescriptionInput', 'Preparo recursal');
  await page.fill('#finGrossInput', '5000');
  assert.equal(await page.locator('#finFeePctInput').isDisabled(), true, 'O percentual não se aplica a este lançamento.');
  await page.click('#financialEntryForm button[type="submit"]');
  await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.Atrium.Store.flush());

  const submittedState = await page.evaluate(ids => ({
    processes: Object.fromEntries(ids.map(id => {
      const process = window.Atrium.Store.state.processes.find(item => item.id === id);
      return [id, JSON.parse(JSON.stringify(process))];
    })),
    audits: window.Atrium.Store.state.audit.filter(item => item.action === 'Lançamento financeiro registrado')
  }), processIds);
  assert.equal(submittedState.audits.length, 5, 'Cinco lançamentos oficiais devem produzir cinco audits, incluindo a despesa processual.');
  for (const item of submitCases) {
    const before = initialTargets[item.id];
    const after = submittedState.processes[item.id];
    assert.ok(Date.parse(after.updatedAt));
    assert.equal(after.number, before.number);
    assert.equal(after.client, before.client);
    assert.equal(after.court, before.court);
    assert.equal(after.customField, before.customField);
    assert.equal(after.monitoring, before.monitoring);
  }
  assert.equal(submittedState.processes['target-rpv'].requisitionAmount, 1000);
  assert.equal(submittedState.processes['target-rpv'].requisitionStatus, 'requisitado');
  assert.equal(submittedState.processes['target-rpv'].feePercentage, 10, 'O percentual confirmado no lançamento é gravado: antes a lista supunha 30%.');
  assert.equal(submittedState.processes['target-rpv'].feeType, undefined, 'RPV não pode sobrescrever contrato de honorários.');
  assert.equal(submittedState.processes['target-exito'].feeType, 'exito');
  assert.equal(submittedState.processes['target-exito'].feePercentage, 20);
  assert.equal(submittedState.processes['target-exito'].feeAmount, 400);
  assert.equal(submittedState.processes['target-exito'].feeStatus, 'aguardando_exito');
  assert.equal(submittedState.processes['target-fixo'].feeType, 'fixo');
  assert.equal(submittedState.processes['target-fixo'].feePercentage, undefined, 'Honorário fixo não pode fabricar percentual padrão.');
  assert.equal(submittedState.processes['target-fixo'].feeAmount, 3000);
  assert.equal(submittedState.processes['target-fixo'].feeStatus, 'pendente');
  assert.equal(submittedState.processes['target-mensal'].feeType, 'mensal');
  assert.equal(submittedState.processes['target-mensal'].feeMonthly, 4000);
  assert.equal(submittedState.processes['target-mensal'].feeStatus, 'em_dia');
  assert.equal(submittedState.processes['target-custas'].expenses.length, 1);
  assert.equal(submittedState.processes['target-custas'].expenses[0].description, 'Preparo recursal');
  assert.equal(submittedState.processes['target-custas'].expenses[0].amount, 5000);
  assert.equal(submittedState.processes['target-custas'].expenses[0].status, 'pendente');
  assert.deepEqual(submittedState.audits.map(item => item.detail), [
    'PROC-FIN-5: R$\u00a05.000,00 (pendente)',
    'PROC-FIN-4: R$\u00a04.000,00 (em_dia)',
    'PROC-FIN-3: R$\u00a03.000,00 (pendente)',
    'PROC-FIN-2: R$\u00a02.000,00 (aguardando_exito)',
    'PROC-FIN-1: R$\u00a01.000,00 (requisitado)'
  ]);
  assert.equal(JSON.stringify(submittedState.audits).includes('Tribunal Sintético'), false, 'Audit não deve incluir dado pessoal extra.');
  const saveRequests = observedRequests.slice(requestsBeforeSaves);
  assert.ok(saveRequests.length >= 1, 'Save deve usar a persistência normal do Store.');
  assert.equal(saveRequests.every(request => new URL(request.url).pathname === '/api/state'), true, 'Save financeiro só pode usar /api/state.');
  assert.equal(await page.locator('#finMetricHonorarios').textContent(), 'R$\u00a010.900,00');
  assert.equal(await page.locator('#finMetricRpvCount').textContent(), '2 requisições');
  assert.equal(await page.locator('#finMetricExpenses').textContent(), 'R$\u00a05.000,00');
  assert.equal(await page.locator('#widgetHonorariosPending').textContent(), 'R$\u00a010.900,00', 'Dashboard deve ler os campos oficiais sem rótulos de UI persistidos.');
  assert.equal(await page.locator('#toastRegion .toast.success').last().textContent(), 'Lançamento financeiro salvo com sucesso!');

  await page.evaluate(() => window.Atrium.App.switchView('processes'));
  await page.locator('#view-processes.active').waitFor();
  const processRowText = await page.locator('#processTableBody [data-process-id="target-fixo"]').textContent();
  assert.ok(processRowText.includes('PROC-FIN-3'));
  assert.ok(processRowText.includes('3.000'));

  await page.evaluate(() => window.Atrium.App.switchView('financial'));
  const documentBridge = await page.evaluate(() => {
    const app = window.portalApp;
    const original = app.openDocumentGenerator;
    const calls = [];
    app.openDocumentGenerator = function (options) {
      calls.push(options);
      return original.call(this, options);
    };
    document.getElementById('btnGenDocPrestacao').click();
    app.openDocumentGenerator = original;
    return calls;
  });
  assert.deepEqual(documentBridge, [{ type: 'prestacao_contas_rpv' }]);
  assert.equal(await page.locator('#docGeneratorBackdrop').evaluate(element => element.classList.contains('hidden')), false);
  await page.evaluate(() => window.portalApp.closeDocumentGenerator());

  const auditsBeforeSecondAuth = await page.evaluate(() => window.Atrium.Store.state.audit.filter(item => item.action === 'Lançamento financeiro registrado').length);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('keller:authenticated')));
  await page.click('#newFinancialEntryButton');
  await page.selectOption('#finProcessSelect', 'target-custas');
  await page.selectOption('#finTypeSelect', 'fixo');
  await page.selectOption('#finStatusSelect', 'pendente');
  await page.fill('#finGrossInput', '5000');
  assert.equal(await page.locator('#finFeePctInput').isDisabled(), true, 'O percentual não se aplica a este lançamento.');
  await page.click('#financialEntryForm button[type="submit"]');
  await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.Atrium.Store.state.audit.filter(item => item.action === 'Lançamento financeiro registrado').length), auditsBeforeSecondAuth + 1, 'Segundo auth não pode duplicar submit/audit.');

  await page.evaluate(() => window.Atrium.Store.flush());
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('#appShell:not(.hidden)').waitFor();
  const persisted = await page.evaluate(() => {
    const process = window.Atrium.Store.state.processes.find(item => item.id === 'target-fixo');
    return {
      requisitionAmount: process.requisitionAmount,
      feePercentage: process.feePercentage,
      feeAmount: process.feeAmount,
      requisitionStatus: process.requisitionStatus,
      feeType: process.feeType,
      customField: process.customField
    };
  });
  assert.deepEqual(persisted, {
    requisitionAmount: undefined,
    feePercentage: undefined,
    feeAmount: 3000,
    requisitionStatus: undefined,
    feeType: 'fixo',
    customField: 'campo-intacto-3'
  });
  assert.deepEqual(pageErrors, [], 'Erros de página: ' + pageErrors.join(' | '));

  await context.close();
} finally {
  await browser.close();
  await server.stop();
}

console.log('✓ Caracterização aprovada: arquitetura, fórmulas, modal, submit, isolamento, Dashboard, Processos, Documentos e reload.');
