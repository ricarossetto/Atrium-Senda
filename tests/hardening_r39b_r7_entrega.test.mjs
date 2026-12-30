/**
 * Rodada 39B-R7 — REV39B-R6-OBS-05: o tempo em que a pessoa ainda recebe a resposta anterior não conta no prazo de
 * espera da próxima planilha dela. Duas respostas abandonadas em sequência não derrubam mais o terceiro envio.
 *
 * Prazos reduzidos. 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e de tamanho moderado.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { DELIVERY_LIMITS, spreadsheetReader } from '../lib/http/spreadsheet-reader.mjs';
import { SPREADSHEET_PROCESS_LIMITS, readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));
const IDLE = { processes: 0, active: 0, waiting: 0 };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Envia uma planilha cuja resposta só termina de ser entregue quando `receive()` é chamado. */
function send(user, { ms = 20, isHeld = false, ...options } = {}) {
  let receive;
  const delivery = new Promise(resolve => { receive = resolve; });
  const startedAt = performance.now();
  const sent = { receive, state: 'à espera' };
  sent.result = readImportedSpreadsheet({ behavior: 'wait', ms }, { childFile, user, office: 'escritorio', delivered: () => (isHeld ? delivery : Promise.resolve()), ...options }).then(() => 'atendido', error => {
    assert.deepEqual([error.statusCode, error.code, error.retryAfter], [429, 'SPREADSHEET_BUSY', 15]);
    return 'recusado';
  }).then(state => { Object.assign(sent, { state, elapsed: performance.now() - startedAt }); return state; });
  return sent;
}

test('OBS-05: a espera pela entrega das respostas anteriores não gasta o prazo da fila', async () => {
  const waitMs = 1_000;
  const [first, second, third] = [send('eu', { isHeld: true, waitMs }), send('eu', { isHeld: true, waitMs }), send('eu', { waitMs })];
  assert.equal(await first.result, 'atendido');
  await pause(1_200);
  first.receive();
  assert.equal(await second.result, 'atendido');
  await pause(1_200);
  assert.equal(third.state, 'à espera');
  second.receive();
  assert.equal(await third.result, 'atendido');
  assert.ok(third.elapsed > 2 * waitMs, `o terceiro envio esperou só ${Math.round(third.elapsed)} ms`);
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-05: o prazo continua de onde parou, e a leitura em andamento ainda conta', async () => {
  const first = send('eu', { ms: 700, isHeld: true });
  // O segundo espera 700 ms pela leitura, fica parado durante a entrega e, depois dela, volta a esperar por vaga.
  const second = send('eu', { waitMs: 1_500 });
  assert.equal(await first.result, 'atendido');
  const busy = [send('b0', { ms: 3_000 }), send('b1', { ms: 3_000 })];
  await pause(1_500);
  assert.equal(second.state, 'à espera');
  const releasedAt = performance.now();
  first.receive();
  assert.equal(await second.result, 'recusado');
  const left = performance.now() - releasedAt;
  assert.ok(left > 200 && left < 1_300, `depois da entrega, esperou mais ${Math.round(left)} ms`);
  assert.deepEqual(await Promise.all(busy.map(({ result }) => result)), ['atendido', 'atendido']);
});

test('OBS-05: quem espera a própria entrega não segura lugar na fila cheia nem vaga de leitura', async () => {
  const held = send('eu', { isHeld: true });
  assert.equal(await held.result, 'atendido');
  const mine = [send('eu'), send('eu')];
  const others = Array.from({ length: SPREADSHEET_PROCESS_LIMITS.running + SPREADSHEET_PROCESS_LIMITS.waiting }, (_, index) => send(`p${index}`));
  assert.equal(spreadsheetReadings().active, SPREADSHEET_PROCESS_LIMITS.running);
  assert.deepEqual(await Promise.all(mine.map(({ result }) => result)), ['recusado', 'recusado']);
  assert.deepEqual(await Promise.all(others.map(({ result }) => result)), Array(others.length).fill('atendido'));
  held.receive();
  await pause(0);
  assert.deepEqual(spreadsheetReadings(), IDLE);
  assert.equal(await send('eu').result, 'atendido');
});

test('OBS-05: a entrega de uma pessoa não para o prazo de outra, e cancelar enquanto espera libera a fila', async () => {
  const held = send('eu', { isHeld: true });
  assert.equal(await held.result, 'atendido');
  const busy = [send('b0', { ms: 900 }), send('b1', { ms: 900 })];
  assert.equal(await send('outra', { waitMs: 200 }).result, 'recusado');
  const controller = new AbortController();
  const waiting = readImportedSpreadsheet({ behavior: 'wait', ms: 20 }, { childFile, user: 'eu', office: 'escritorio', signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { code: 'SPREADSHEET_CANCELED' });
  assert.equal(spreadsheetReadings().waiting, 0);
  held.receive();
  await Promise.all(busy.map(({ result }) => result));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

/** Servidor que lê e entrega 24 MB com os prazos reais divididos por 100. Quem conecta não lê nada da resposta. */
async function withServer(run) {
  const limits = { stalledMs: DELIVERY_LIMITS.stalledMs / 100, totalMs: DELIVERY_LIMITS.totalMs / 100 };
  const body = Buffer.alloc(24 * 1024 * 1024, 'a');
  const statuses = [];
  const server = http.createServer(async (request, response) => {
    const { user, office, signal, delivered } = spreadsheetReader({ id: 'eu', workspaceId: 'escritorio' }, response, limits);
    try {
      await readImportedSpreadsheet({ behavior: 'wait', ms: 20 }, { childFile, user, office, signal, delivered, waitMs: SPREADSHEET_PROCESS_LIMITS.waitMs / 100 });
      statuses.push(200);
      response.end(body);
    } catch (error) {
      statuses.push(error.statusCode);
      response.writeHead(error.statusCode).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sockets = [];
  const connect = () => {
    const socket = net.connect(server.address().port, '127.0.0.1');
    socket.on('error', () => {});
    socket.pause();
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    sockets.push(socket);
    return socket;
  };
  try {
    await run({ connect, statuses });
  } finally {
    sockets.forEach(socket => socket.destroy());
    server.close();
  }
}

/** Espera a condição, até 10 segundos, e devolve quanto levou. */
async function until(condition, message) {
  const startedAt = performance.now();
  while (!condition()) {
    assert.ok(performance.now() - startedAt < 10_000, message);
    await pause(5);
  }
  return performance.now() - startedAt;
}

test('OBS-05: com duas respostas paradas de verdade, a terceira planilha é lida depois do corte das duas', async () => {
  await withServer(async ({ connect, statuses }) => {
    connect();
    await until(() => statuses.length === 1, 'a primeira não foi lida');
    connect();
    connect();
    const ms = await until(() => statuses.length === 3, 'a terceira não foi lida');
    assert.deepEqual(statuses, [200, 200, 200]);
    assert.ok(ms > SPREADSHEET_PROCESS_LIMITS.waitMs / 100, `a terceira foi lida em ${Math.round(ms)} ms, sem esperar os cortes`);
  });
});

test('OBS-05: fechar a aba que recebia libera a próxima planilha na hora', async () => {
  await withServer(async ({ connect, statuses }) => {
    const first = connect();
    await until(() => statuses.length === 1, 'a primeira não foi lida');
    connect();
    await pause(50);
    assert.equal(statuses.length, 1);
    first.destroy();
    const ms = await until(() => statuses.length === 2, 'a segunda não foi lida');
    assert.deepEqual(statuses, [200, 200]);
    assert.ok(ms < 300, `levou ${Math.round(ms)} ms para liberar`);
  });
});
