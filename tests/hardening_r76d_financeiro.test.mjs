import assert from 'node:assert/strict';
import test from 'node:test';
import { CURRENT_SCHEMA_VERSION, runStateMigrations, validateAppState } from '../lib/state-migrations.mjs';
import { validNestedFinanceItem } from '../lib/state-record-rules.mjs';
import { financePortfolio } from '../lib/office/office-insights.mjs';

// R76C-AUD-01, R76C-AUD-02 e R76C-AUD-03: regras puras da rodada 76C.

const legacyProcess = {
  id: 'p-r76d-status',
  number: '5000000-00.2026.8.21.0001',
  client: 'Cliente Teste',
  expenses: [
    { id: 'e-paga', description: 'Despesa sintética', amount: 10, status: 'paga' },
    { id: 'e-quitado', description: 'Despesa sintética', amount: 10, status: 'quitado' },
    { id: 'e-estornado', description: 'Despesa sintética', amount: 10, status: 'estornado' },
    { id: 'e-cancelado', description: 'Despesa sintética', amount: 10, status: 'cancelado' },
    { id: 'e-parcial', description: 'Despesa sintética', amount: 10, status: 'parcial' },
    { id: 'e-vencido', description: 'Despesa sintética', amount: 10, status: 'vencido' }
  ],
  receipts: [
    { id: 'r-pendente', amount: 10, status: 'pendente' },
    { id: 'r-reembolsado', amount: 10, status: 'reembolsado' },
    { id: 'r-estorno', amount: 10, status: 'estorno' },
    { id: 'r-quitado', amount: 10, status: 'quitado' },
    { id: 'r-paga', amount: 10, status: 'paga' },
    { id: 'r-repassado', amount: 10, status: 'repassado' }
  ],
  feeInstallments: [
    { id: 'f-paga', amount: 10, status: 'paga' },
    { id: 'f-recebido', amount: 10, status: 'recebido' },
    { id: 'f-quitado', amount: 10, status: 'quitado' },
    { id: 'f-repassado', amount: 10, status: 'repassado' },
    { id: 'f-estornado', amount: 10, status: 'estornado' }
  ]
};

test('R76C-AUD-01: validação aninhada usa o conjunto próprio de cada campo', () => {
  assert.equal(validNestedFinanceItem({ description: 'Despesa', amount: 10, status: 'pendente' }, 'expenses'), true);
  assert.equal(validNestedFinanceItem({ description: 'Despesa', amount: 10, status: 'pago' }, 'expenses'), true);
  assert.equal(validNestedFinanceItem({ description: 'Despesa', amount: 10, status: 'reembolsado' }, 'expenses'), true);
  assert.equal(validNestedFinanceItem({ description: 'Despesa', amount: 10, status: 'estornado' }, 'expenses'), false);
  assert.equal(validNestedFinanceItem({ description: 'Despesa', amount: 10, status: 'paga' }, 'expenses'), false);

  assert.equal(validNestedFinanceItem({ description: 'Recibo', amount: 10, status: 'recebido' }, 'receipts'), true);
  assert.equal(validNestedFinanceItem({ description: 'Recibo', amount: 10, status: 'estornado' }, 'receipts'), true);
  assert.equal(validNestedFinanceItem({ description: 'Recibo', amount: 10, status: 'pendente' }, 'receipts'), false);
  assert.equal(validNestedFinanceItem({ description: 'Recibo', amount: 10, status: 'reembolsado' }, 'receipts'), false);

  assert.equal(validNestedFinanceItem({ description: 'Parcela', amount: 10, status: 'pendente' }, 'feeInstallments'), true);
  assert.equal(validNestedFinanceItem({ description: 'Parcela', amount: 10, status: 'pago' }, 'feeInstallments'), true);
  assert.equal(validNestedFinanceItem({ description: 'Parcela', amount: 10, status: 'paga' }, 'feeInstallments'), false);
  assert.equal(validNestedFinanceItem({ description: 'Parcela', amount: 10, status: 'recebido' }, 'feeInstallments'), false);
  assert.equal(validNestedFinanceItem({ description: 'Parcela', amount: 10, status: 'quitado' }, 'feeInstallments'), false);
  assert.equal(validNestedFinanceItem({ description: 'Sem situação', amount: 10 }, 'expenses'), true);
});

test('R76C-AUD-01: normalização legada converte aliases e status cruzados por campo preservando legacyStatus', () => {
  const source = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    processes: [structuredClone(legacyProcess)],
    contacts: [{
      id: 'c-r76d-status',
      name: 'Contato Teste',
      expenses: [{ id: 'ce-cross', description: 'Despesa', amount: 10, status: 'estornado' }],
      receipts: [{ id: 'cr-cross', amount: 10, status: 'reembolsado' }],
      feeInstallments: [{ id: 'cf-cross', amount: 10, status: 'recebido' }]
    }]
  };
  const result = runStateMigrations(source, 'teste-r76d');
  const proc = result.state.processes[0];
  const byId = (rows, id) => rows.find(row => row.id === id);

  assert.equal(byId(proc.expenses, 'e-paga').status, 'pago');
  assert.equal(byId(proc.expenses, 'e-paga').legacyStatus, 'paga');
  assert.equal(byId(proc.expenses, 'e-quitado').status, 'pago');
  assert.equal(byId(proc.expenses, 'e-quitado').legacyStatus, 'quitado');
  for (const [id, original] of [['e-estornado', 'estornado'], ['e-cancelado', 'cancelado'], ['e-parcial', 'parcial'], ['e-vencido', 'vencido']]) {
    assert.equal(byId(proc.expenses, id).status, 'pendente', `${id} normaliza para pendente`);
    assert.equal(byId(proc.expenses, id).legacyStatus, original);
  }

  for (const [id, original] of [['r-pendente', 'pendente'], ['r-reembolsado', 'reembolsado'], ['r-quitado', 'quitado'], ['r-paga', 'paga'], ['r-repassado', 'repassado']]) {
    assert.equal(byId(proc.receipts, id).status, 'recebido', `${id} normaliza para recebido`);
    assert.equal(byId(proc.receipts, id).legacyStatus, original);
  }
  assert.equal(byId(proc.receipts, 'r-estorno').status, 'estornado');
  assert.equal(byId(proc.receipts, 'r-estorno').legacyStatus, 'estorno');

  for (const [id, original] of [['f-paga', 'paga'], ['f-recebido', 'recebido'], ['f-quitado', 'quitado'], ['f-repassado', 'repassado']]) {
    assert.equal(byId(proc.feeInstallments, id).status, 'pago', `${id} normaliza para pago`);
    assert.equal(byId(proc.feeInstallments, id).legacyStatus, original);
  }
  assert.equal(byId(proc.feeInstallments, 'f-estornado').status, 'pendente');
  assert.equal(byId(proc.feeInstallments, 'f-estornado').legacyStatus, 'estornado');

  const contact = result.state.contacts[0];
  assert.equal(contact.expenses[0].status, 'pendente');
  assert.equal(contact.expenses[0].legacyStatus, 'estornado');
  assert.equal(contact.receipts[0].status, 'recebido');
  assert.equal(contact.receipts[0].legacyStatus, 'reembolsado');
  assert.equal(contact.feeInstallments[0].status, 'pago');
  assert.equal(contact.feeInstallments[0].legacyStatus, 'recebido');
  assert.doesNotThrow(() => validateAppState(result.state, CURRENT_SCHEMA_VERSION));
});

test('R76C-AUD-02: carteira prioriza responsibleUserIds e usa texto legado só quando a lista está ausente', () => {
  const members = [
    { id: 'u-a', username: 'advogada.a', displayName: 'Advogada Teste A' }
  ];
  const portfolio = financePortfolio({
    processes: [
      { id: 'p-reassign', responsible: 'Advogada Legado', responsibleUserIds: ['u-a'], feeType: 'fixo', feeAmount: 100, requisitionAmount: 10 },
      { id: 'p-unassign', responsible: 'Advogada Legado', responsibleUserIds: [], feeType: 'fixo', feeAmount: 200, requisitionAmount: 20 },
      { id: 'p-legacy', responsible: 'Advogada Legado, Outra Teste', feeType: 'fixo', feeAmount: 300, requisitionAmount: 30 },
      { id: 'p-orphan', responsible: 'Advogada Legado', responsibleUserIds: ['u-orfao'], feeType: 'fixo', feeAmount: 400, requisitionAmount: 40 }
    ]
  }, { members });

  const row = name => portfolio.rows.find(item => item.responsible === name);
  assert.equal(row('Advogada Teste A')?.fees, 100, 'reatribuição usa o vínculo oficial');
  assert.equal(row('Sem responsável')?.fees, 200, 'lista oficial vazia vira Sem responsável');
  assert.equal(row('Advogada Legado')?.fees, 300, 'texto legado só quando responsibleUserIds está ausente');
  assert.equal(row('u-orfao')?.fees, 400, 'id órfão continua determinístico');
  assert.deepEqual(portfolio.totals, { processes: 4, fees: 1000, requisitions: 100 });
});

test('R76C-AUD-03: validação recusa ID repetido em todas as coleções financeiras e aninhados', () => {
  const base = { schemaVersion: CURRENT_SCHEMA_VERSION };
  const cases = [
    ['officeExpenses', 'oe-dup', {
      officeExpenses: [
        { id: 'oe-dup', description: 'Primeira', amount: 100, status: 'pendente', date: '2026-12-01' },
        { id: 'oe-dup', description: 'Última', amount: 200, status: 'pago', date: '2026-12-02' }
      ]
    }],
    ['financialEntries', 'fe-dup', {
      financialEntries: [
        { id: 'fe-dup', description: 'Primeira', amount: 100, status: 'pendente' },
        { id: 'fe-dup', description: 'Última', amount: 200, status: 'pago' }
      ]
    }],
    ['officeRecurringExpenses', 'rec-dup', {
      officeRecurringExpenses: [
        { id: 'rec-dup', description: 'Aluguel', amount: 100, dayOfMonth: 5, startMonth: '2026-01', active: true },
        { id: 'rec-dup', description: 'Aluguel', amount: 200, dayOfMonth: 5, startMonth: '2026-01', active: true }
      ]
    }],
    ['officeImportRules', 'rule-dup', {
      officeImportRules: [
        { id: 'rule-dup', pattern: 'pix', direction: 'any', linkId: 'office' },
        { id: 'rule-dup', pattern: 'ted', direction: 'any', linkId: 'office' }
      ]
    }],
    ['processes[p-dup].expenses', 'exp-dup', {
      processes: [{ id: 'p-dup', expenses: [{ id: 'exp-dup', amount: 10, status: 'pendente' }, { id: 'exp-dup', amount: 20, status: 'pendente' }] }]
    }],
    ['processes[p-dup].receipts', 'rec-dup-nested', {
      processes: [{ id: 'p-dup', receipts: [{ id: 'rec-dup-nested', amount: 10, status: 'recebido' }, { id: 'rec-dup-nested', amount: 20, status: 'recebido' }] }]
    }],
    ['processes[p-dup].feeInstallments', 'fi-dup', {
      processes: [{ id: 'p-dup', feeInstallments: [{ id: 'fi-dup', amount: 10, status: 'pendente' }, { id: 'fi-dup', amount: 20, status: 'pago' }] }]
    }],
    ['contacts[c-dup].expenses', 'ce-dup', {
      contacts: [{ id: 'c-dup', expenses: [{ id: 'ce-dup', amount: 10, status: 'pendente' }, { id: 'ce-dup', amount: 20, status: 'pago' }] }]
    }],
    ['contacts[c-dup].receipts', 'cr-dup', {
      contacts: [{ id: 'c-dup', receipts: [{ id: 'cr-dup', amount: 10, status: 'recebido' }, { id: 'cr-dup', amount: 20, status: 'recebido' }] }]
    }],
    ['contacts[c-dup].feeInstallments', 'cf-dup', {
      contacts: [{ id: 'c-dup', feeInstallments: [{ id: 'cf-dup', amount: 10, status: 'pendente' }, { id: 'cf-dup', amount: 20, status: 'pago' }] }]
    }]
  ];
  for (const [collection, id, extension] of cases) {
    assert.throws(
      () => validateAppState({ ...base, ...extension }, CURRENT_SCHEMA_VERSION),
      error => error.message.includes(collection) && error.message.includes(id),
      `${collection} deveria recusar duplicata de ${id}`
    );
  }
});

test('R76C-AUD-03: migração deduplica legados preservando descartados e não colide __unkeyed com ID real', () => {
  const source = {
    schemaVersion: 12,
    officeExpenses: [
      { id: 'oe-dup', description: 'Primeira descrição', amount: 1000, status: 'pendente', date: '2026-12-01' },
      { id: 'oe-dup', description: 'Última descrição', amount: 1234, status: 'pago', date: '2026-12-02' }
    ],
    financialEntries: [
      { id: 'fe-dup', description: 'Primeiro', amount: 100, status: 'pendente' },
      { id: 'fe-dup', description: 'Último', amount: 200, status: 'pago' }
    ],
    officeRecurringExpenses: [
      { id: 'rec-legado', description: 'Aluguel', amount: 100, dayOfMonth: 5, startMonth: '2026-01', active: true },
      { id: 'rec-legado', description: 'Aluguel', amount: 200, dayOfMonth: 5, startMonth: '2026-01', active: true }
    ],
    officeImportRules: [
      { id: 'rule-legado', pattern: 'pix', direction: 'any', linkId: 'office' },
      { id: 'rule-legado', pattern: 'ted', direction: 'any', linkId: 'office' }
    ],
    processes: [{
      id: 'p-legado-dup',
      number: '5000000-00.2026.8.21.0001',
      client: 'Cliente Teste',
      expenses: [
        { id: '__unkeyed-1', description: 'Legítimo com ID', amount: 100 },
        { description: 'Sem ID', amount: 50 }
      ],
      receipts: [
        { id: 'rec-legado', amount: 100, status: 'recebido' },
        { id: 'rec-legado', amount: 250, status: 'recebido' }
      ]
    }],
    contacts: [{
      id: 'c-legado-dup',
      name: 'Contato Teste',
      expenses: [
        { id: 'exp-legado', amount: 10, status: 'pendente' },
        { id: 'exp-legado', amount: 20, status: 'pendente' }
      ]
    }]
  };
  const result = runStateMigrations(source, 'teste-r76d');
  const state = result.state;

  assert.equal(state.officeExpenses.length, 1);
  assert.equal(state.officeExpenses[0].description, 'Última descrição');
  assert.equal(state.officeExpenses[0].amount, 1234);
  assert.equal(state.financialEntries.length, 1);
  assert.equal(state.financialEntries[0].amount, 200);
  assert.equal(state.officeRecurringExpenses.length, 1);
  assert.equal(state.officeRecurringExpenses[0].amount, 200);
  assert.equal(state.officeImportRules.length, 1);
  assert.equal(state.officeImportRules[0].pattern, 'ted');

  const proc = state.processes[0];
  assert.equal(proc.receipts.length, 1);
  assert.equal(proc.receipts[0].amount, 250);
  assert.equal(proc.expenses.length, 2, 'ID __unkeyed-1 e item sem ID coexistem');
  assert.equal(proc.expenses.find(item => item.id === '__unkeyed-1')?.description, 'Legítimo com ID');
  assert.equal(proc.expenses.find(item => !item.id)?.description, 'Sem ID');
  assert.equal(state.contacts[0].expenses.length, 1);
  assert.equal(state.contacts[0].expenses[0].amount, 20);

  const isolated = result.isolatedRecords;
  assert.ok(isolated.some(item => item.collection === 'officeExpenses' && item.id === 'oe-dup' && item.record.description === 'Primeira descrição'));
  assert.ok(isolated.some(item => item.collection === 'financialEntries' && item.id === 'fe-dup'));
  assert.ok(isolated.some(item => item.collection === 'processes.receipts' && item.id === 'rec-legado'));
  assert.ok(isolated.some(item => item.collection === 'contacts.expenses' && item.id === 'exp-legado'));
  assert.doesNotThrow(() => validateAppState(state, CURRENT_SCHEMA_VERSION));

  const again = runStateMigrations(structuredClone(state), 'teste-r76d');
  assert.equal(again.isolatedRecords.filter(item => /repetido/.test(item.reason)).length, 0, 'migração é idempotente');
});
