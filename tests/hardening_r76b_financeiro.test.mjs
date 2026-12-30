import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { normalizeLegacyState, createNormalizationReport } from '../lib/legacy-state-normalizer.mjs';
import { validNestedFinanceItem } from '../lib/state-record-rules.mjs';
import { financePortfolio } from '../lib/office/office-insights.mjs';

test('R76A-AUD-02: status de lançamento aninhado segue o conjunto próprio de cada campo', () => {
  assert.equal(validNestedFinanceItem({ description: 'Recibo sintético', amount: 10, status: 'status-arbitrario' }, 'receipts'), false);
  assert.equal(validNestedFinanceItem({ description: 'Recibo sintético', amount: 10, status: 'recebido' }, 'receipts'), true);
  assert.equal(validNestedFinanceItem({ description: 'Recibo sintético', amount: 10, status: 'reembolsado' }, 'receipts'), false);
  assert.equal(validNestedFinanceItem({ description: 'Parcela sintética', amount: 10, status: 'pago' }, 'feeInstallments'), true);
  assert.equal(validNestedFinanceItem({ description: 'Parcela sintética', amount: 10, status: 'recebido' }, 'feeInstallments'), false);
  assert.equal(validNestedFinanceItem({ description: 'Despesa sintética', amount: 10, status: 'reembolsado' }, 'expenses'), true);
  assert.equal(validNestedFinanceItem({ description: 'Despesa sintética', amount: 10, status: 'estornado' }, 'expenses'), false);
  assert.equal(validNestedFinanceItem({ description: 'Sem situação', amount: 10 }, 'expenses'), true);

  const legacy = {
    schemaVersion: 10,
    processes: [{
      id: 'p-legado',
      number: '5000000-00.2026.8.21.0001',
      client: 'Cliente Teste',
      receipts: [{ id: 'r-legado', amount: 50, status: 'recebido' }, { id: 'r-antigo', amount: 20, status: 'antigo' }]
    }],
    contacts: [{ id: 'c-legado', name: 'Contato Teste', feeInstallments: [{ id: 'f-legado', amount: 30, status: 'pago' }] }]
  };
  const report = createNormalizationReport();
  normalizeLegacyState(legacy, report);
  const receipt = legacy.processes[0].receipts.find(item => item.id === 'r-antigo');
  assert.equal(receipt.status, 'recebido', 'situação legada fora do conjunto vira o padrão do campo recebimento');
  assert.equal(receipt.legacyStatus, 'antigo', 'valor original fica preservado');
  assert.equal(legacy.processes[0].receipts.find(item => item.id === 'r-legado').status, 'recebido', 'situação legada válida não muda');
  assert.equal(legacy.contacts[0].feeInstallments[0].status, 'pago', 'parcela legada válida não muda');
});

test('R76A-AUD-04: spec de paginação acompanha o código e o teste (25/100/500/1000)', async () => {
  const root = new URL('../', import.meta.url);
  const [spec, feature, paginationTest] = await Promise.all([
    readFile(new URL('specs/financial-entries.md', root), 'utf8'),
    readFile(new URL('js/features/financial.js', root), 'utf8'),
    readFile(new URL('tests/ui_v2_financial_pagination.mjs', root), 'utf8')
  ]);
  assert.match(feature, /FINANCIAL_PAGE_SIZES = Object\.freeze\(\[25, 100, 500, 1000]\)/);
  assert.match(feature, /FINANCIAL_DEFAULT_PAGE_SIZE = 25/);
  assert.match(paginationTest, /data-fin-page-size="25"/);
  assert.match(spec, /padrão 25 por página; opções 25, 100, 500 ou 1000/);
  assert.doesNotMatch(spec, /padrão 100 por página; opções 100, 500 ou 1000/);
});

test('R76A-AUD-05: carteira usa responsibleUserIds quando não há texto legado, preservando totais', () => {
  const members = [
    { id: 'u-assoc', username: 'associada', displayName: 'Advogada Teste Associada' },
    { id: 'u-sem-nome', username: 'financeiro' }
  ];
  const portfolio = financePortfolio({
    processes: [
      { id: 'p-owned', responsibleUserIds: ['u-assoc'], feeType: 'fixo', feeAmount: 500, requisitionAmount: 1000 },
      { id: 'p-username', responsibleUserIds: ['u-sem-nome'], feeType: 'fixo', feeAmount: 100 },
      { id: 'p-legado', responsible: 'Advogada Legado, Outro Teste', feeType: 'mensal', feeMonthly: 200 },
      { id: 'p-removido', responsibleUserIds: ['u-removido'], feeType: 'fixo', feeAmount: 50 },
      { id: 'p-sem-dono', feeType: 'fixo', feeAmount: 25 }
    ]
  }, { members });

  const row = name => portfolio.rows.find(item => item.responsible === name);
  assert.deepEqual(row('Advogada Teste Associada'), { responsible: 'Advogada Teste Associada', processes: 1, fees: 500, requisitions: 1000 });
  assert.equal(row('financeiro')?.fees, 100, 'fallback usa o username quando não há displayName');
  assert.equal(row('Advogada Legado')?.fees, 200, 'texto legado é usado quando não há lista oficial de responsáveis');
  assert.equal(row('u-removido')?.fees, 50, 'id sem membro atual continua atribuído de forma determinística');
  assert.equal(row('Sem responsável')?.fees, 25);
  assert.deepEqual(portfolio.totals, { processes: 5, fees: 875, requisitions: 1000 });
});
