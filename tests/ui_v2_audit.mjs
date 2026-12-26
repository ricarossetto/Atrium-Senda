import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  prepareUiV2AuditFixture,
  prepareUiV2Page,
  startUiV2Session,
  UI_V2_AUDIT_FIXTURE
} from './ui_v2_helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [featureSource, presenterSource, portalSource, storeSource, indexSource] = await Promise.all([
  readFile(path.join(ROOT, 'js/features/audit.js'), 'utf8'),
  readFile(path.join(ROOT, 'js/views/ui-v2/audit-presenter.js'), 'utf8'),
  readFile(path.join(ROOT, 'js/portal.js'), 'utf8'),
  readFile(path.join(ROOT, 'js/core/store.js'), 'utf8'),
  readFile(path.join(ROOT, 'index.html'), 'utf8')
]);

console.log('\n===============================================================');
console.log('  ATRIUM — UI V2 AUDIT ACCOUNTABILITY LEDGER');
console.log('===============================================================\n');

assert.equal((portalSource.match(/createAuditFeature\s*\(/g) || []).length, 1, 'A feature de Auditoria deve ter uma única instância.');
assert.equal((portalSource.match(/createAuditPresenter\s*\(/g) || []).length, 1, 'O presenter de Auditoria deve ter uma única instância.');
/* O import carrega o sufixo de cache-busting (`?v=x.y.z`), exigido pelo AGENTS §36.
 * A regex anterior era ancorada em `...store.js';` e passou a falhar quando o
 * módulo recebeu `?v=`, deixando `pnpm test:ui-v2` vermelho na `main`. Aceita a
 * query versionada e mantém a exigência de import estático do Store oficial. */
assert.match(featureSource, /^import \{ Store, isoDate \} from '\.\.\/core\/store\.js(?:\?v=[^']*)?';/m);
assert.match(portalSource, /renderAudit\(filter = 'all', query = ''\) \{ return getAuditFeature\(\)\.render\(filter, query\); \}/);
assert.doesNotMatch(featureSource, /\b(?:fetch|secureFetch)\s*\(|localStorage|sessionStorage|setInterval|setTimeout/);
assert.doesNotMatch(featureSource, /store\.audit\s*\(|\.splice\s*\(|\.sort\s*\(|\.reverse\s*\(/);
const auditPresenterImports = presenterSource.match(/^\s*import\s.*$/gm) || [];
assert.equal(auditPresenterImports.length, 2, 'Audit presenter só importa o formatador de auditoria de acessos e a máscara de CPF/CNPJ.');
assert.match(auditPresenterImports.join('\n'), /core\/office-audit-format\.js[\s\S]*core\/tax-id-mask\.js|core\/tax-id-mask\.js[\s\S]*core\/office-audit-format\.js/);
assert.doesNotMatch(presenterSource, /\bStore\b|store\.state|secureFetch|\bfetch\s*\(|\.save\s*\(|\.flush\s*\(|\baudit\s*\(|localStorage|sessionStorage|setInterval|setTimeout/);
assert.doesNotMatch(presenterSource, /\.sort\s*\(|\.reverse\s*\(|innerHTML|insertAdjacentHTML/);
assert.match(storeSource, /audit\(action, detail, target = null, actor = 'Advogado'\)[\s\S]{0,1000}\.unshift\(entry\)[\s\S]{0,400}\.slice\(0,\s*AUDIT_RETENTION\)[\s\S]{0,400}this\.save\(\)/);

for (const id of ['view-audit', 'auditFilters', 'auditSearch', 'btnExportAuditLog', 'btnClearAuditLog', 'auditCountBadge', 'auditList']) {
  assert.equal((indexSource.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `${id} deve permanecer único.`);
}

const session = await startUiV2Session();
try {
  const context = await session.createContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light', probe: true });
  const fixture = await prepareUiV2AuditFixture(page);
  const initialIntervals = await page.evaluate(() => window.__uiV2RuntimeProbe.intervals);
  const initialMutationRequests = await page.evaluate(() => structuredClone(window.__uiV2RuntimeProbe.mutationRequests));
  const initialState = await page.evaluate(() => JSON.stringify(window.Atrium.Store.state));

  assert.equal(await page.locator('.audit-v2-header h2').textContent(), 'Auditoria');
  assert.equal(await page.locator('#auditList tbody tr').count(), fixture.length);
  assert.equal(await page.locator('#auditCountBadge').textContent(), `${fixture.length} eventos`);
  assert.deepEqual(await page.locator('#auditList tbody tr .audit-action-label').allTextContents(), fixture.map(item => item.action), 'A ordem do Store deve ser preservada.');
  assert.equal(await page.locator('#auditList script').count(), 0);
  assert.equal(await page.locator('#auditList img').count(), 0);
  assert.match(await page.locator('#auditList').textContent(), /<script>não executar<\/script>/);

  const expectedFilters = [
    ['all', fixture.length],
    ['security', 1],
    ['sync', 2],
    ['task', 1],
    ['process', 1]
  ];
  for (const [filter, count] of expectedFilters) {
    await page.locator(`#auditFilters button[data-audit-filter="${filter}"]`).click();
    await page.waitForFunction(expected => document.querySelectorAll('#auditList tbody tr').length === expected, count);
    assert.equal(await page.locator('#auditCountBadge').textContent(), `${count} evento${count === 1 ? '' : 's'}`);
    assert.equal(await page.locator(`#auditFilters button[data-audit-filter="${filter}"]`).getAttribute('aria-pressed'), 'true');
  }

  await page.locator('#auditFilters button[data-audit-filter="all"]').click();
  await page.locator('#auditSearch').fill('  ADVOGADA TESTE  ');
  await page.waitForFunction(() => document.querySelectorAll('#auditList tbody tr').length === 1);
  assert.deepEqual(await page.locator('.audit-action-label').allTextContents(), ['Tarefa criada']);

  await page.locator('#auditSearch').fill('consulta oficial sob demanda');
  await page.waitForFunction(() => document.querySelectorAll('#auditList tbody tr').length === 1);
  assert.deepEqual(await page.locator('.audit-action-label').allTextContents(), ['Sincronização DJEN concluída']);

  await page.locator('#auditSearch').fill('conteúdo inexistente');
  await page.locator('.audit-empty-state').waitFor();
  assert.equal(await page.locator('#auditCountBadge').textContent(), '0 eventos');
  assert.match(await page.locator('.audit-empty-state').textContent(), /Nenhum evento encontrado/);

  await page.locator('#btnClearAuditLog').click();
  await page.waitForFunction(expected => document.querySelectorAll('#auditList tbody tr').length === expected, fixture.length);
  assert.equal(await page.locator('#auditSearch').inputValue(), '');
  assert.equal(await page.locator('#auditFilters button[data-audit-filter="all"]').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await page.evaluate(() => window.__uiV2AuditToasts.at(-1)), { message: 'Filtros de auditoria redefinidos.', type: 'info' });

  await page.locator('#auditFilters button[data-audit-filter="security"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#auditList tbody tr').length === 1);

  /* A exportação grava o que está pendente e baixa o registro do servidor. Sem gravação confirmada ou sem
   * resposta íntegra, não há arquivo e a tela avisa. */
  const exportRequests = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if ((pathname === '/api/state' && request.method() === 'POST') || pathname === '/api/audit/export') exportRequests.push(`${request.method()} ${pathname}`);
  });
  async function clickExport() {
    exportRequests.length = 0;
    const toasts = await page.evaluate(() => window.__uiV2AuditToasts.length);
    await page.locator('#btnExportAuditLog').click();
    await page.waitForFunction(from => window.__uiV2AuditToasts.slice(from).some(item => /auditoria/i.test(item.message)), toasts);
    return page.evaluate(from => ({
      files: window.__uiV2AuditExports.length,
      toast: window.__uiV2AuditToasts.slice(from).find(item => /auditoria/i.test(item.message))
    }), toasts);
  }
  const failures = [
    ['/api/state', 'POST', { status: 503, body: { message: 'Falha sintética ao gravar.' } }, /ainda não foram salvas no servidor/, ['POST /api/state']],
    ['/api/audit/export', 'GET', { status: 500, body: { message: 'Falha sintética ao gerar o arquivo.' } }, /Falha sintética ao gerar o arquivo\./, ['POST /api/state', 'GET /api/audit/export']],
    ['/api/audit/export', 'GET', { status: 200, body: { total: fixture.length, events: [fixture[0]] } }, /O arquivo chegou incompleto/, ['GET /api/audit/export']]
  ];
  for (const [pathname, method, answer, message, requests] of failures) {
    const fail = route => (route.request().method() === method
      ? route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) })
      : route.fallback());
    await page.route(`**${pathname}`, fail);
    const { files, toast } = await clickExport();
    await page.unroute(`**${pathname}`, fail);
    assert.equal(files, 0, `Falha em ${pathname} não pode gerar arquivo.`);
    assert.equal(toast.type, 'error');
    assert.match(toast.message, /^Não foi possível exportar a auditoria\. /);
    assert.match(toast.message, message);
    assert.deepEqual(exportRequests, requests, `Pedidos inesperados na falha de ${pathname}.`);
  }

  const { files, toast } = await clickExport();
  assert.equal(files, 1, 'Cada exportação concluída gera um único arquivo.');
  assert.deepEqual(toast, { message: `Auditoria exportada: ${fixture.length} eventos.`, type: 'success' });
  assert.deepEqual(exportRequests, ['GET /api/audit/export'], 'Sem alteração pendente, a exportação só lê o servidor.');
  const exported = await page.evaluate(() => window.__uiV2AuditExports.at(-1));
  const ledger = await page.evaluate(async () => (await window.AtriumAuth.secureFetch('/api/audit/export')).json());
  assert.deepEqual({ ...exported.data, exportedAt: null }, { ...ledger, exportedAt: null }, 'O arquivo deve ser o registro que o servidor devolve.');
  assert.ok(Date.parse(exported.data.exportedAt));
  // Comparar só com a resposta do servidor não acusaria o autor que faltasse nos dois lados.
  const signedIn = await page.evaluate(() => window.AtriumAuth.currentUser.displayName || window.AtriumAuth.currentUser.username);
  assert.deepEqual([...new Set(exported.data.events.map(event => event.actor))], [signedIn], 'Todo evento sai com o autor autenticado.');
  assert.equal(exported.data.total, UI_V2_AUDIT_FIXTURE.length, 'Exportação deve usar o registro completo, não o filtro visual.');
  const eventContent = events => events.map(({ id, action, detail }) => ({ id, action, detail })).sort((left, right) => left.id.localeCompare(right.id));
  assert.deepEqual(eventContent(exported.data.events), eventContent(UI_V2_AUDIT_FIXTURE), 'Todos os eventos devem sair com ação e detalhe íntegros.');
  const eventTimes = exported.data.events.map(event => Date.parse(event.at));
  assert.deepEqual(exported.data.period, { from: new Date(Math.min(...eventTimes)).toISOString(), to: new Date(Math.max(...eventTimes)).toISOString() }, 'O período deve cobrir do primeiro ao último evento.');
  assert.match(exported.filename, /^atrium-auditoria-\d{4}-\d{2}-\d{2}\.json$/);

  await page.evaluate(() => {
    document.documentElement.dataset.ui = 'classic';
    window.Atrium.App.renderAudit('all', '');
  });
  assert.equal(await page.locator('#auditList .responsive-table tbody tr').count(), fixture.length);
  await page.evaluate(() => {
    document.documentElement.dataset.ui = 'v2';
    window.Atrium.App.renderAudit('all', '');
  });
  await page.waitForFunction(expected => document.querySelectorAll('#auditList .audit-ledger-table tbody tr').length === expected, fixture.length);

  const evidence = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(element => element.id);
    return {
      state: JSON.stringify(window.Atrium.Store.state),
      audit: structuredClone(window.Atrium.Store.state.audit),
      ops: structuredClone(window.__uiV2AuditOps),
      mutationRequests: structuredClone(window.__uiV2RuntimeProbe.mutationRequests),
      intervals: window.__uiV2RuntimeProbe.intervals,
      duplicateIds: ids.filter((id, index) => ids.indexOf(id) !== index)
    };
  });
  assert.equal(evidence.state, initialState, 'Render, busca, filtros, reset, export e troca de modo não podem mutar o Store.');
  assert.deepEqual(evidence.audit, UI_V2_AUDIT_FIXTURE);
  assert.deepEqual(evidence.ops, Array(4).fill({ type: 'flush' }), 'Audit V2 só pode pedir a gravação pendente ao exportar, uma vez por clique; nunca save ou Store.audit.');
  assert.deepEqual(evidence.mutationRequests.slice(0, initialMutationRequests.length), initialMutationRequests);
  assert.deepEqual(
    evidence.mutationRequests.slice(initialMutationRequests.length).map(({ method, url }) => `${method} ${url}`),
    ['POST /api/state', 'POST /api/state'],
    'Audit V2 só pode gravar o que estava pendente: a tentativa recusada e a confirmada.'
  );
  assert.equal(evidence.intervals, initialIntervals, 'Audit V2 não pode criar timers.');
  assert.deepEqual(evidence.duplicateIds, []);
  assert.deepEqual(pageErrors, []);
  await context.close();
} finally {
  await session.stop();
}

console.log('✓ UI V2 Auditoria: fonte única, ordem fixa, filtros, busca, exportação completa do servidor, falhas sem arquivo e imutabilidade PASS.');
