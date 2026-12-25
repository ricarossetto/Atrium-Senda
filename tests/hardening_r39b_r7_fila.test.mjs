/**
 * Rodada 39B-R7 — REV39B-R6-OBS-02: contas de um só escritório, por mais que insistam, não impedem outro de importar
 * planilhas. Entre escritórios que já têm envio, o único envio de uma pessoa continua sem ceder o lugar.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { SPREADSHEET_PROCESS_LIMITS, readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));
const { running, waiting } = SPREADSHEET_PROCESS_LIMITS;
const IDLE = { processes: 0, active: 0, waiting: 0 };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Envia uma planilha que leva `ms` para ser lida. `result` é "atendido", "recusado" ou "cancelado". */
function send(user, office, { ms = 60, ...options } = {}) {
  const controller = new AbortController();
  const result = readImportedSpreadsheet({ behavior: 'wait', ms }, { childFile, user, office, signal: controller.signal, ...options }).then(() => 'atendido', error => {
    if (error.code === 'SPREADSHEET_CANCELED') return 'cancelado';
    assert.deepEqual([error.statusCode, error.code, error.retryAfter], [429, 'SPREADSHEET_BUSY', 15]);
    return 'recusado';
  });
  return { result, cancel: () => controller.abort() };
}
const results = sent => Promise.all(sent.map(({ result }) => result));
const people = (prefix, office, count, options) => Array.from({ length: count }, (_, index) => send(`${prefix}${index}`, office, options));
const isFull = () => assert.equal(spreadsheetReadings().waiting, waiting);

/** Contas que reenviam sem parar até `isOver()`. Devolve quantas vezes cada uma foi atendida. */
async function insist(count, office, isOver) {
  return Promise.all(Array.from({ length: count }, async (_, index) => {
    let served = 0;
    while (!isOver()) {
      if (await send(`insistente${index}`, office, { ms: 80 }).result === 'atendido') served += 1;
      else await pause(10);
    }
    return served;
  }));
}

test('OBS-02: com dez contas de um escritório reenviando sem parar, a pessoa de outro é atendida em toda tentativa', async () => {
  let isOver = false;
  const large = insist(running + waiting, 'grande', () => isOver);
  await pause(300);
  isFull();
  const outcomes = [];
  let slowest = 0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const startedAt = performance.now();
    outcomes.push(await send('p', 'pequeno').result);
    slowest = Math.max(slowest, performance.now() - startedAt);
  }
  isOver = true;
  const served = await large;
  assert.deepEqual(outcomes, Array(6).fill('atendido'));
  assert.ok(slowest < 3_000, `a mais demorada levou ${Math.round(slowest)} ms`);
  assert.ok(served.reduce((sum, count) => sum + count) >= 6, `o escritório grande parou de ser atendido: ${served}`);
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: entre dois escritórios já representados, o envio único fica, e quem chega recebe 429', async () => {
  const large = people('g', 'grande', running + waiting - 1);
  const small = send('p0', 'pequeno');
  isFull();
  assert.equal(await send('p1', 'pequeno').result, 'recusado');
  assert.equal(await send('g99', 'grande').result, 'recusado');
  assert.deepEqual(await results([...large, small]), Array(running + waiting).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: cede só o envio mais recente do maior escritório, e só um por escritório que chega', async () => {
  const large = people('g', 'grande', 6, { ms: 150 });
  const middle = people('m', 'médio', 4);
  isFull();
  const arrived = [send('a', 'a'), send('b', 'b'), send('a2', 'a')];
  isFull();
  assert.equal(await arrived[2].result, 'recusado');
  assert.deepEqual(await results(large), [...Array(4).fill('atendido'), 'recusado', 'recusado']);
  assert.deepEqual(await results([...middle, ...arrived.slice(0, 2)]), Array(6).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: com um envio por escritório, ninguém cede, e quem chega é recusado', async () => {
  const offices = Array.from({ length: running + waiting }, (_, index) => send(`titular ${index}`, `escritório ${index}`));
  isFull();
  assert.equal(await send('titular x', 'mais um').result, 'recusado');
  assert.deepEqual(await results(offices), Array(running + waiting).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: o envio repetido continua cedendo antes do único, e sem escritório informado não há preferência', async () => {
  const large = [...people('g', 'grande', running + waiting - 1), send('g0', 'grande')];
  isFull();
  const small = send('p', 'pequeno');
  assert.equal(await large.at(-1).result, 'recusado');
  assert.equal(await send('sem-escritório', '').result, 'recusado');
  assert.deepEqual(await results([...large.slice(0, -1), small]), Array(running + waiting).fill('atendido'));
});

test('OBS-02: cancelar ou terminar refaz a conta de quem está representado, sem vaga presa', async () => {
  const large = people('g', 'grande', running + waiting, { ms: 300 });
  const first = send('p0', 'pequeno');
  assert.equal(await large.at(-1).result, 'recusado');
  isFull();
  assert.equal(await send('p1', 'pequeno').result, 'recusado');
  first.cancel();
  assert.equal(await first.result, 'cancelado');
  assert.equal(spreadsheetReadings().waiting, waiting - 1);
  const refill = send('g-nova', 'grande');
  isFull();
  // Cancelado o envio do escritório pequeno, ele volta a não ter nenhum.
  const second = send('p1', 'pequeno');
  assert.equal(await refill.result, 'recusado');
  assert.deepEqual(await results([...large.slice(0, -1), second]), Array(running + waiting).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});
