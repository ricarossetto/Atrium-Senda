/**
 * Rodada 39B-R6 — REV39B-R5-OBS-06: com a fila cheia, só cede o lugar quem ainda tem outro envio na frente, e a
 * conta é refeita quando um envio termina ou é cancelado.
 *
 * Desde a REV39B-R6-OBS-02, quem chega de escritório sem nenhum envio toma a vez do envio mais recente do maior
 * escritório, em vez de ser recusado. Três expectativas daqui acompanham essa regra.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { SPREADSHEET_PROCESS_LIMITS, readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));
const IDLE = { processes: 0, active: 0, waiting: 0 };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Envia uma planilha que leva `ms` para ser lida. `result` é "atendido", "recusado" ou "cancelado"; `state`, o resultado até agora. */
function send(user, { ms = 60, office = 'escritorio', ...options } = {}) {
  const controller = new AbortController();
  const sent = { user, state: 'à espera', cancel: () => controller.abort() };
  sent.result = readImportedSpreadsheet({ behavior: 'wait', ms }, { childFile, user, office, signal: controller.signal, ...options }).then(() => 'atendido', error => {
    if (error.code === 'SPREADSHEET_CANCELED') return 'cancelado';
    assert.deepEqual([error.statusCode, error.code, error.retryAfter], [429, 'SPREADSHEET_BUSY', 15]);
    return 'recusado';
  }).then(state => { sent.state = state; return state; });
  return sent;
}
const results = sent => Promise.all(sent.map(({ result }) => result));
const isFull = () => assert.equal(spreadsheetReadings().waiting, SPREADSHEET_PROCESS_LIMITS.waiting);
const people = (prefix, count, options) => Array.from({ length: count }, (_, index) => send(`${prefix}${index}`, options));

test('OBS-06: quem tem um só envio fica, mesmo sendo do escritório com mais envios; o repetido é que cede', async () => {
  const large = [...people('g', 9, { office: 'grande' }), send('g0', { office: 'grande' })];
  isFull();
  const small = send('p', { office: 'pequeno' });
  isFull();
  assert.equal(await large.at(-1).result, 'recusado');
  assert.equal(await small.result, 'atendido');
  assert.deepEqual(await results(large.slice(0, -1)), Array(9).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-06: entre envios repetidos, cede primeiro quem tem mais na frente e, no empate, o escritório com mais envios', async () => {
  // Dois em leitura; à espera: o segundo de "a", o segundo de "b", cinco pessoas com um envio e o terceiro de "a".
  const first = [send('a', { ms: 300, office: 'x' }), send('b', { ms: 300, office: 'y' })];
  const second = [send('a', { office: 'x' }), send('b', { office: 'y' })];
  const single = people('s', 5, { office: 'y' });
  const third = send('a', { office: 'x' });
  isFull();
  single.push(send('n0', { office: 'z' }));
  assert.equal(await third.result, 'recusado');
  single.push(send('n1', { office: 'z' }));
  await pause(0);
  assert.deepEqual(second.map(({ state }) => state), ['à espera', 'recusado']);
  single.push(send('n2', { office: 'z' }));
  await pause(0);
  assert.deepEqual(second.map(({ state }) => state), ['recusado', 'recusado']);
  // Só restam envios únicos: quem chega de escritório que já tem envio é recusado; o de escritório sem nenhum toma a
  // vez do mais recente do maior escritório, o "y".
  assert.equal(await send('n3', { office: 'z' }).result, 'recusado');
  const [replaced] = single.splice(4, 1);
  single.push(send('n4', { office: 'w' }));
  assert.equal(await replaced.result, 'recusado');
  assert.deepEqual(await results([...first, ...single]), Array(10).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-06: quem cancela os primeiros envios não fica marcado como repetido', async () => {
  const busy = people('o', 2, { ms: 400 });
  const mine = [send('eu'), send('eu'), send('eu')];
  const others = people('s', 5);
  isFull();
  mine[0].cancel();
  mine[1].cancel();
  assert.deepEqual(await results(mine.slice(0, 2)), ['cancelado', 'cancelado']);
  assert.equal(spreadsheetReadings().waiting, 6);
  others.push(...people('t', 2));
  isFull();
  const replaced = others.pop();
  others.push(send('atrasada', { office: 'outro' }));
  assert.equal(await replaced.result, 'recusado');
  assert.equal(mine[2].state, 'à espera');
  assert.deepEqual(await results([mine[2], ...busy, ...others]), Array(10).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-06: quem cancela também recupera a vez, em leitura ou à espera', async () => {
  const order = [];
  const track = sent => { sent.result.then(state => { if (state === 'atendido') order.push(sent.user); }); return sent; };
  const mine = [send('eu', { ms: 5_000 }), send('eu')];
  const other = send('o', { ms: 250 });
  const last = track(send('eu', { ms: 100 }));
  const next = track(send('depois', { ms: 100 }));
  mine[1].cancel();
  mine[0].cancel();
  assert.deepEqual(await results([...mine, other, last, next]), ['cancelado', 'cancelado', 'atendido', 'atendido', 'atendido']);
  assert.deepEqual(order, ['eu', 'depois']);
});

test('OBS-06: terminada a primeira leitura, o segundo envio vira o único e não cede o lugar', async () => {
  const mine = [send('eu', { ms: 50 }), send('eu', { ms: 50 })];
  const blocking = people('b', 2, { ms: 900 });
  assert.equal(await mine[0].result, 'atendido');
  assert.equal(spreadsheetReadings().active, 2);
  const others = people('s', SPREADSHEET_PROCESS_LIMITS.waiting - spreadsheetReadings().waiting);
  isFull();
  const replaced = others.pop();
  others.push(send('atrasada', { office: 'outro' }));
  assert.equal(await replaced.result, 'recusado');
  assert.equal(mine[1].state, 'à espera');
  assert.deepEqual(await results([mine[1], ...blocking, ...others]), Array(3 + others.length).fill('atendido'));
});

test('OBS-06: o envio que espera a entrega da resposta anterior ainda é repetido', async () => {
  let receive;
  const first = send('eu', { ms: 20, delivered: () => new Promise(resolve => { receive = resolve; }) });
  assert.equal(await first.result, 'atendido');
  const second = send('eu');
  const busy = people('b', 2, { ms: 400 });
  const others = people('s', SPREADSHEET_PROCESS_LIMITS.waiting - 1);
  isFull();
  const newcomer = send('n');
  assert.equal(await second.result, 'recusado');
  receive();
  assert.deepEqual(await results([newcomer, ...busy, ...others]), Array(3 + others.length).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-06: enviar e cancelar em série não fura o limite por pessoa nem deixa vaga presa', async () => {
  const kept = [send('eu', { ms: 200 }), send('eu', { ms: 20 }), send('eu', { ms: 20 })];
  for (let round = 0; round < 20; round += 1) {
    assert.equal(await send('eu').result, 'recusado');
    const other = send(`o${round % 3}`, { ms: 20 });
    if (round % 2) other.cancel();
    assert.equal(await other.result, round % 2 ? 'cancelado' : 'atendido');
    if (kept.some(({ state }) => state !== 'à espera')) break;
  }
  assert.deepEqual(await results(kept), Array(3).fill('atendido'));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});
