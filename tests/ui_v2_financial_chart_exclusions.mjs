import assert from 'node:assert/strict';
import { prepareUiV2Page, startUiV2Session } from './ui_v2_helpers.mjs';

// R76A-AUD-01: o donut segue os mesmos recortes dos cartões — recebimento estornado
// e despesa reembolsada ficam fora, inclusive nos filtros do Financeiro.
const session = await startUiV2Session({ headless: true });
let pageErrors;

try {
  const context = await session.createContext({ viewport: { width: 1440, height: 900 } });
  const prepared = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light', probe: true });
  pageErrors = prepared.pageErrors;
  const page = prepared.page;
  await page.evaluate(() => {
    const Store = window.Atrium.Store;
    Store.state.processes = [{
      id: 'fin-exclusao-sintetica',
      number: '5000000-00.2026.8.21.0001',
      client: 'Cliente Sintético',
      expenses: [
        { id: 'exp-reemb', amount: 75, date: '2026-12-03', status: 'reembolsado', description: 'Despesa reembolsada' },
        { id: 'exp-pend', amount: 100, date: '2026-12-04', status: 'pendente', description: 'Despesa pendente' }
      ],
      receipts: [
        { id: 'rec-ok', amount: 300, date: '2026-12-01', status: 'recebido', description: 'Recebimento recebido' },
        { id: 'rec-est', amount: 999, date: '2026-12-02', status: 'estornado', description: 'Recebimento estornado' }
      ]
    }];
    Store.state.contacts = [{
      id: 'contato-sintetico',
      name: 'Contato Sintético',
      receipts: [{ id: 'rec-contato', amount: 60, date: '2026-12-05', status: 'recebido', description: 'Recebimento do contato' }]
    }];
    Store.state.officeExpenses = [];
    Store.state.financialEntries = [];
    window.Atrium.App.switchView('financial');
    window.Atrium.App.renderFinancial();
  });
  await page.locator('#financialChart .financial-chart-surface').waitFor();

  const read = () => page.evaluate(() => {
    const donut = JSON.parse(document.querySelector('[data-financial-donut]')?.dataset.financialDonut || '[]');
    const money = id => (document.getElementById(id)?.textContent || '').replace(/\u00a0/g, ' ').trim();
    return {
      donut: Object.fromEntries(donut.map(item => [item.key, item.amount])),
      receiptsCard: money('finMetricReceipts'),
      expensesCard: money('finMetricExpenses'),
      chartText: (document.getElementById('financialChart')?.innerText || '').replace(/\u00a0/g, ' ')
    };
  });

  const all = await read();
  assert.match(all.receiptsCard, /360,00/, 'Cartão de recebimentos soma só o recebido (300 + 60).');
  assert.match(all.expensesCard, /100,00/, 'Cartão de despesas mostra só a pendente.');
  assert.equal(all.donut.recebimento, 360, 'Donut exclui o recebimento estornado de 999.');
  assert.equal(all.donut.despesa, 100, 'Donut exclui a despesa reembolsada de 75.');
  assert.doesNotMatch(all.chartText, /1\.359,00|999,00|1\.580,50/);

  await page.locator('#financialFilters [data-fin-filter="recebimentos"]').click();
  await page.waitForFunction(() => document.querySelector('#financialFilters [data-fin-filter="recebimentos"]')?.getAttribute('aria-pressed') === 'true');
  const receipts = await read();
  assert.deepEqual(receipts.donut, { recebimento: 360 }, 'Filtro Recebimentos mantém só o recebido no donut.');
  assert.match(receipts.receiptsCard, /360,00/);
  assert.doesNotMatch(receipts.chartText, /999,00|1\.359,00/);

  await page.locator('#financialFilters [data-fin-filter="despesas"]').click();
  await page.waitForFunction(() => document.querySelector('#financialFilters [data-fin-filter="despesas"]')?.getAttribute('aria-pressed') === 'true');
  const expenses = await read();
  assert.deepEqual(expenses.donut, { despesa: 100 }, 'Filtro Despesas mantém só a pendente no donut.');
  assert.doesNotMatch(expenses.chartText, /75,00|175,00/);

  assert.deepEqual(pageErrors, []);
  await context.close();
  console.log('✓ Donut financeiro exclui estornados e reembolsados e acompanha os cartões nos filtros.');
} finally {
  await session.stop();
}
