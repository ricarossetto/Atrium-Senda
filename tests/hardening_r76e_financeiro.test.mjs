import assert from 'node:assert/strict';
import test from 'node:test';
import { CURRENT_SCHEMA_VERSION, runStateMigrations, validateAppState } from '../lib/state-migrations.mjs';
import { applyJsonImport } from '../js/core/json-import.js';

// R76E-AUD-02 e R76E-AUD-03: regras puras da rodada 76E.

const CNJ = '5030000-00.2026.8.21.0001';

test('R76E-AUD-02: duplicatas geradas pela normalização de ID são deduplicadas e isoladas na abertura', () => {
  const duplicateExpenses = runStateMigrations({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    officeExpenses: [
      { description: 'Igual', amount: 10, status: 'pendente', date: '2026-12-01' },
      { description: 'Igual', amount: 10, status: 'pendente', date: '2026-12-01' }
    ]
  }, 'teste-r76e');
  assert.equal(duplicateExpenses.state.officeExpenses.length, 1);
  assert.match(duplicateExpenses.state.officeExpenses[0].id, /^expense-legacy-/);
  assert.equal(duplicateExpenses.state.officeExpenses[0].description, 'Igual');
  assert.equal(duplicateExpenses.state.officeExpenses[0].amount, 10);
  assert.ok(duplicateExpenses.isolatedRecords.some(item => item.collection === 'officeExpenses' && /repetido/.test(item.reason)));
  assert.doesNotThrow(() => validateAppState(duplicateExpenses.state, CURRENT_SCHEMA_VERSION));
  const again = runStateMigrations(structuredClone(duplicateExpenses.state), 'teste-r76e');
  assert.equal(again.isolatedRecords.filter(item => /repetido/.test(item.reason)).length, 0, 'migração idempotente');

  const numericAndString = runStateMigrations({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    officeExpenses: [
      { id: 1, description: 'Numérica', amount: 20, status: 'pago', date: '2026-12-02' },
      { id: '1', description: 'String', amount: 30, status: 'pago', date: '2026-12-03' }
    ]
  }, 'teste-r76e');
  assert.equal(numericAndString.state.officeExpenses.length, 1);
  assert.equal(numericAndString.state.officeExpenses[0].id, '1');
  assert.equal(numericAndString.state.officeExpenses[0].description, 'String');
  assert.ok(numericAndString.isolatedRecords.some(item => item.collection === 'officeExpenses' && item.record.description === 'Numérica' && item.record.legacyId === 1));
  assert.doesNotThrow(() => validateAppState(numericAndString.state, CURRENT_SCHEMA_VERSION));

  const nested = runStateMigrations({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    processes: [{
      id: 'p-r76e-dup',
      number: CNJ,
      client: 'Cliente Teste',
      expenses: [
        { id: 3, description: 'Aninhada numérica', amount: 10, status: 'pendente' },
        { id: '3', description: 'Aninhada string', amount: 15, status: 'pendente' }
      ],
      receipts: [
        { id: 2, amount: 10, status: 'recebido' },
        { id: '2', amount: 20, status: 'recebido' }
      ]
    }],
    contacts: [{
      id: 'c-r76e-dup',
      name: 'Contato Teste',
      feeInstallments: [
        { id: 4, description: 'Parcela numérica', amount: 30, status: 'pendente' },
        { id: '4', description: 'Parcela string', amount: 40, status: 'pendente' }
      ]
    }]
  }, 'teste-r76e');
  const proc = nested.state.processes[0];
  assert.equal(proc.expenses.length, 1);
  assert.equal(proc.expenses[0].id, '3');
  assert.equal(proc.expenses[0].description, 'Aninhada string');
  assert.equal(proc.expenses[0].amount, 15);
  assert.equal(proc.receipts.length, 1);
  assert.equal(proc.receipts[0].id, '2');
  assert.equal(proc.receipts[0].amount, 20);
  assert.ok(nested.isolatedRecords.some(item => item.collection === 'processes.expenses' && item.record.legacyId === 3));
  assert.ok(nested.isolatedRecords.some(item => item.collection === 'processes.receipts' && item.record.legacyId === 2));
  const contact = nested.state.contacts[0];
  assert.equal(contact.feeInstallments.length, 1);
  assert.equal(contact.feeInstallments[0].id, '4');
  assert.equal(contact.feeInstallments[0].amount, 40);
  assert.ok(nested.isolatedRecords.some(item => item.collection === 'contacts.feeInstallments' && item.record.legacyId === 4));
  assert.doesNotThrow(() => validateAppState(nested.state, CURRENT_SCHEMA_VERSION));
});

const importStore = () => ({ state: { processes: [], tasks: [], agenda: [], intimations: [] }, save() {} });

test('R76E-AUD-03: importação JSON normaliza status aninhados legados preservando legacyStatus', () => {
  const store = importStore();
  const payload = {
    processes: [{
      id: 'p-import-r76e',
      number: CNJ,
      client: 'Cliente Teste',
      expenses: [
        { id: 'e-paga', description: 'Legado', amount: 10, status: 'paga' },
        { id: 'e-quitado', description: 'Legado', amount: 10, status: 'quitado' },
        { id: 'e-estornado', description: 'Cruzado', amount: 10, status: 'estornado' },
        { id: 'e-cancelado', description: 'Cruzado', amount: 10, status: 'cancelado' },
        { id: 'e-reembolsado', description: 'Válido', amount: 10, status: 'reembolsado' }
      ],
      receipts: [
        { id: 'r-repassado', amount: 20, status: 'repassado' },
        { id: 'r-estorno', amount: 20, status: 'estorno' },
        { id: 'r-reembolsado', amount: 20, status: 'reembolsado' },
        { id: 'r-paga', amount: 20, status: 'paga' },
        { id: 'r-estornado', amount: 20, status: 'estornado' }
      ],
      feeInstallments: [
        { id: 'f-paga', amount: 30, status: 'paga' },
        { id: 'f-quitado', amount: 30, status: 'quitado' },
        { id: 'f-repassado', amount: 30, status: 'repassado' },
        { id: 'f-recebido', amount: 30, status: 'recebido' },
        { id: 'f-estornado', amount: 30, status: 'estornado' },
        { id: 'f-pendente', amount: 30, status: 'pendente' }
      ]
    }]
  };
  const { requested } = applyJsonImport(store, payload, { upsertTask: record => record });
  assert.deepEqual(requested, [{ collection: 'processes', id: 'p-import-r76e' }]);
  const proc = store.state.processes[0];
  const byId = (rows, id) => rows.find(row => row.id === id);

  assert.deepEqual([byId(proc.expenses, 'e-paga').status, byId(proc.expenses, 'e-paga').legacyStatus], ['pago', 'paga']);
  assert.deepEqual([byId(proc.expenses, 'e-quitado').status, byId(proc.expenses, 'e-quitado').legacyStatus], ['pago', 'quitado']);
  assert.deepEqual([byId(proc.expenses, 'e-estornado').status, byId(proc.expenses, 'e-estornado').legacyStatus], ['pendente', 'estornado']);
  assert.deepEqual([byId(proc.expenses, 'e-cancelado').status, byId(proc.expenses, 'e-cancelado').legacyStatus], ['pendente', 'cancelado']);
  assert.equal(byId(proc.expenses, 'e-reembolsado').status, 'reembolsado');
  assert.equal(byId(proc.expenses, 'e-reembolsado').legacyStatus, undefined);

  for (const [id, original] of [['r-repassado', 'repassado'], ['r-estorno', 'estorno'], ['r-reembolsado', 'reembolsado'], ['r-paga', 'paga']]) {
    assert.equal(byId(proc.receipts, id).status, id === 'r-estorno' ? 'estornado' : 'recebido', id);
    assert.equal(byId(proc.receipts, id).legacyStatus, original, id);
  }
  assert.equal(byId(proc.receipts, 'r-estornado').status, 'estornado');
  assert.equal(byId(proc.receipts, 'r-estornado').legacyStatus, undefined);

  for (const [id, original] of [['f-paga', 'paga'], ['f-quitado', 'quitado'], ['f-repassado', 'repassado'], ['f-recebido', 'recebido']]) {
    assert.equal(byId(proc.feeInstallments, id).status, 'pago', id);
    assert.equal(byId(proc.feeInstallments, id).legacyStatus, original, id);
  }
  assert.deepEqual([byId(proc.feeInstallments, 'f-estornado').status, byId(proc.feeInstallments, 'f-estornado').legacyStatus], ['pendente', 'estornado']);
  assert.equal(byId(proc.feeInstallments, 'f-pendente').status, 'pendente');
  assert.equal(byId(proc.feeInstallments, 'f-pendente').legacyStatus, undefined);

  assert.doesNotThrow(() => validateAppState({ schemaVersion: CURRENT_SCHEMA_VERSION, ...store.state }, CURRENT_SCHEMA_VERSION));
  assert.equal(payload.processes[0].expenses[0].status, 'paga', 'payload de origem não é alterado');
});

test('R76E-AUD-03: status desconhecido na importação segue intacto e é recusado pela validação estrita', () => {
  const store = importStore();
  applyJsonImport(store, {
    processes: [{
      id: 'p-import-invalido',
      number: CNJ,
      client: 'Cliente Teste',
      expenses: [{ id: 'e-invalido', description: 'Arbitrário', amount: 10, status: 'status-arbitrario' }],
      receipts: [{ id: 'r-invalido', amount: 20, status: 'inventado' }]
    }]
  }, { upsertTask: record => record });
  const proc = store.state.processes[0];
  assert.equal(proc.expenses[0].status, 'status-arbitrario');
  assert.equal(proc.expenses[0].legacyStatus, undefined);
  assert.equal(proc.receipts[0].status, 'inventado');
  assert.throws(
    () => validateAppState({ schemaVersion: CURRENT_SCHEMA_VERSION, ...store.state }, CURRENT_SCHEMA_VERSION),
    error => /Lançamento financeiro vinculado ao processo é inválido/.test(error.message) && /p-import-invalido/.test(error.message)
  );
});
