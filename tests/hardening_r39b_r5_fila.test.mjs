/**
 * Rodada 39B-R5 — REV39B-R4-OBS-06: poucas contas com vários envios não impedem outra pessoa de importar.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { SPREADSHEET_PROCESS_LIMITS, readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));
const read = (user, ms, office = 'escritorio') => readImportedSpreadsheet({ behavior: 'wait', ms }, { childFile, user, office });
const outcome = promise => promise.then(() => 'atendido', error => {
  assert.deepEqual([error.statusCode, error.code, error.retryAfter], [429, 'SPREADSHEET_BUSY', 15]);
  return 'recusado';
});
const isFull = () => assert.equal(spreadsheetReadings().waiting, SPREADSHEET_PROCESS_LIMITS.waiting);

test('OBS-06: com a fila tomada por quatro contas, a quinta pessoa é atendida no lugar de um terceiro envio', async () => {
  // Quatro contas com três envios cada: dois em leitura, oito à espera e dois recusados.
  const sent = [];
  for (let round = 1; round <= 3; round += 1) for (const user of ['a', 'b', 'c', 'd']) sent.push({ user, round, result: outcome(read(user, 60)) });
  isFull();
  const fifth = outcome(read('e', 60, 'outro-escritorio'));
  isFull();
  assert.equal(await fifth, 'atendido');
  const results = await Promise.all(sent.map(async ({ user, round, result }) => ({ user, round, result: await result })));
  const refused = results.filter(({ result }) => result === 'recusado');
  assert.deepEqual(refused.map(({ round }) => round), [3, 3, 3], JSON.stringify(refused));
  for (const user of ['a', 'b', 'c', 'd']) assert.ok(results.some(entry => entry.user === user && entry.result === 'atendido'), user);
  assert.deepEqual(spreadsheetReadings(), { processes: 0, active: 0, waiting: 0 });
});

test('OBS-06: com um envio por pessoa, a fila cheia recusa quem chega e respeita a ordem', async () => {
  const people = Array.from({ length: SPREADSHEET_PROCESS_LIMITS.running + SPREADSHEET_PROCESS_LIMITS.waiting }, (_, index) => outcome(read(`p${index}`, 60)));
  isFull();
  assert.equal(await outcome(read('atrasada', 60)), 'recusado');
  // Outro envio de quem já está na fila também não tira o lugar de ninguém.
  assert.equal(await outcome(read('p9', 60)), 'recusado');
  assert.deepEqual(await Promise.all(people), Array(people.length).fill('atendido'));
});

// Até a rodada 39B-R5, um dos envios únicos do escritório grande cedia o lugar. A REV39B-R5-OBS-06 mudou a regra.
test('OBS-06: o único envio de uma pessoa não cede o lugar a outro escritório', async () => {
  const large = Array.from({ length: SPREADSHEET_PROCESS_LIMITS.running + SPREADSHEET_PROCESS_LIMITS.waiting }, (_, index) => outcome(read(`g${index}`, 60, 'grande')));
  isFull();
  assert.equal(await outcome(read('h', 60, 'pequeno')), 'recusado');
  assert.deepEqual(await Promise.all(large), Array(large.length).fill('atendido'));
  assert.equal(await outcome(read('h', 60, 'pequeno')), 'atendido');
});
