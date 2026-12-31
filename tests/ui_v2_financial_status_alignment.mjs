import assert from 'node:assert/strict';
import { prepareUiV2Page, startUiV2Session } from './ui_v2_helpers.mjs';

// R76C-AUD-01: status legados e cruzados exibem cartão, linha, gráfico e edição coerentes.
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
      id: 'fin-status-sintetico',
      number: '5000000-00.2026.8.21.0001',
      client: 'Cliente Status Sintético',
      expenses: [
        { id: 'exp-pend', amount: 100, date: '2026-12-01', status: 'pendente', description: 'Despesa pendente' },
        { id: 'exp-pago', amount: 40, date: '2026-12-02', status: 'pago', description: 'Despesa paga' },
        { id: 'exp-reemb', amount: 75, date: '2026-12-03', status: 'reembolsado', description: 'Despesa reembolsada' },
        { id: 'exp-paga', amount: 20, date: '2026-12-04', status: 'paga', description: 'Despesa paga legado' },
        { id: 'exp-est', amount: 11, date: '2026-11-05', status: 'estornado', description: 'Despesa estorno cruzado' }
      ],
      receipts: [
        { id: 'rec-ok', amount: 300, date: '2026-12-01', status: 'recebido', description: 'Recebimento ok' },
        { id: 'rec-est', amount: 999, date: '2026-12-02', status: 'estornado', description: 'Recebimento estornado' },
        { id: 'rec-reemb', amount: 55, date: '2026-12-03', status: 'reembolsado', description: 'Recebimento reembolsado cruzado' },
        { id: 'rec-pend', amount: 33, date: '2026-12-04', status: 'pendente', description: 'Recebimento pendente cruzado' }
      ],
      feeInstallments: [
        { id: 'fi-pend', amount: 70, dueDate: '2099-01-10', status: 'pendente', description: 'Parcela pendente' },
        { id: 'fi-pago', amount: 80, dueDate: '2026-12-05', status: 'pago', description: 'Parcela paga' },
        { id: 'fi-paga', amount: 90, dueDate: '2026-12-06', status: 'paga', description: 'Parcela paga legado' }
      ]
    }];
    Store.state.contacts = [{
      id: 'contato-status-sintetico',
      name: 'Contato Status Sintético',
      receipts: [{ id: 'rec-contato', amount: 60, date: '2026-12-05', status: 'recebido', description: 'Recebimento do contato' }]
    }];
    Store.state.officeExpenses = [
      { id: 'oe-pend', description: 'Escritório pendente', amount: 35, status: 'pendente', date: '2026-12-01' },
      { id: 'oe-pago', description: 'Escritório pago', amount: 25, status: 'pago', date: '2026-12-02' },
      { id: 'oe-reemb', description: 'Escritório reembolsado', amount: 45, status: 'reembolsado', date: '2026-12-03' }
    ];
    Store.state.financialEntries = [];
    window.Atrium.App.switchView('financial');
    window.Atrium.App.renderFinancial();
  });
  await page.locator('#financialChart .financial-chart-surface').waitFor();

  const snapshot = await page.evaluate(() => {
    const donut = JSON.parse(document.querySelector('[data-financial-donut]')?.dataset.financialDonut || '[]');
    const money = id => (document.getElementById(id)?.textContent || '').replace(/\u00a0/g, ' ').trim();
    const rows = Object.fromEntries([...document.querySelectorAll('[data-financial-record]')].filter(row => row.tagName === 'TR').map(row => [
      row.getAttribute('data-financial-record'),
      { label: row.querySelector('.financial-status')?.textContent.trim(), tone: row.querySelector('.financial-status')?.className }
    ]));
    return {
      donut: Object.fromEntries(donut.map(item => [item.key, item.amount])),
      receiptsCard: money('finMetricReceipts'),
      expensesCard: money('finMetricExpenses'),
      rows
    };
  });

  assert.match(snapshot.expensesCard, /146,00/, 'Cartão de pendentes acompanha pendentes + estorno legado normalizado para pendente.');
  assert.match(snapshot.receiptsCard, /448,00/, 'Cartão de recebimentos conta recebido e aliases cruzados normalizados, sem o estornado.');
  assert.deepEqual(snapshot.donut, { recebimento: 448, parcela: 240, despesa: 231 }, 'Donut acompanha os mesmos recortes por tipo.');
  assert.deepEqual(snapshot.rows['exp-paga'], { label: 'Paga', tone: 'financial-status is-connected' });
  assert.deepEqual(snapshot.rows['exp-pago'], { label: 'Paga', tone: 'financial-status is-connected' });
  assert.deepEqual(snapshot.rows['exp-reemb'], { label: 'Reembolsada', tone: 'financial-status is-connected' });
  assert.deepEqual(snapshot.rows['exp-est'], { label: 'Pendente', tone: 'financial-status is-warning' });
  assert.deepEqual(snapshot.rows['rec-reemb'], { label: 'Recebido', tone: 'financial-status is-connected' });
  assert.deepEqual(snapshot.rows['rec-pend'], { label: 'Recebido', tone: 'financial-status is-connected' });
  assert.deepEqual(snapshot.rows['rec-est'], { label: 'Estornado', tone: 'financial-status is-disconnected' });
  assert.deepEqual(snapshot.rows['fi-paga'], { label: 'Paga', tone: 'financial-status is-connected' });
  assert.deepEqual(snapshot.rows['fi-pago'], { label: 'Paga', tone: 'financial-status is-connected' });
  assert.deepEqual(snapshot.rows['fi-pend'], { label: 'Pendente', tone: 'financial-status is-warning' });
  assert.deepEqual(snapshot.rows['oe-reemb'], { label: 'Reembolsada', tone: 'financial-status is-connected' });

  const openEdit = async recordId => {
    await page.locator(`.financial-v2-table [data-financial-record="${recordId}"]`).click();
    await page.locator('#financialEntryBackdrop:not(.hidden)').waitFor();
    const value = await page.locator('#finStatusSelect').inputValue();
    const options = await page.locator('#finStatusSelect option').evaluateAll(items => items.map(item => item.value));
    await page.keyboard.press('Escape');
    await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
    return { value, options };
  };
  assert.deepEqual(await openEdit('fi-paga'), { value: 'pago', options: ['pendente', 'pago'] }, 'Parcela legada abre com situação válida no select.');
  assert.deepEqual(await openEdit('exp-paga'), { value: 'pago', options: ['pendente', 'pago', 'reembolsado'] }, 'Despesa legada abre com situação válida no select.');
  assert.deepEqual(await openEdit('rec-reemb'), { value: 'recebido', options: ['recebido', 'estornado'] }, 'Recebimento cruzado abre com situação válida no select.');

  assert.deepEqual(pageErrors, []);
  await context.close();
  console.log('✓ Situações legadas e cruzadas alinham cartão, linha, gráfico e edição.');
} finally {
  await session.stop();
}
