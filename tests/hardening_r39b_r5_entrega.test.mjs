/**
 * Rodada 39B-R5 — REV39B-R4-OBS-05: a resposta que ninguém recebe não fica na memória do servidor. A conexão
 * parada é encerrada, e a pessoa só tem outra planilha lida depois de receber a anterior.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e de tamanho moderado.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { DELIVERY_LIMITS, spreadsheetReader } from '../lib/http/spreadsheet-reader.mjs';
import { readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';
import { CNIS, CONTACTS, workbookBuffer } from './spreadsheet-fixtures.mjs';

const MB = 1024 * 1024;
const RESPONSE = Buffer.alloc(24 * MB, 'a');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Envia 24 MB com os prazos informados. `receive` decide como o cliente recebe. Devolve o fim da entrega. */
async function deliver(limits, receive) {
  let finish;
  const outcome = new Promise(resolve => { finish = resolve; });
  const server = http.createServer((request, response) => {
    const reader = spreadsheetReader({ id: 'a' }, response, limits);
    const startedAt = performance.now();
    reader.delivered().then(() => finish({ ms: performance.now() - startedAt, isComplete: response.writableFinished, isAborted: reader.signal.aborted }));
    response.end(RESPONSE);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = net.connect(server.address().port, '127.0.0.1');
  socket.on('error', () => {});
  let received = 0;
  socket.on('data', chunk => { received += chunk.length; });
  socket.pause();
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  const reading = receive(socket, () => received);
  const result = await outcome;
  await reading;
  socket.destroy();
  server.close();
  return { ...result, received };
}

test('OBS-05: conexão que não recebe nada é encerrada no prazo', async () => {
  const { ms, isComplete, isAborted } = await deliver({ stalledMs: 300, totalMs: 20_000 }, async () => {});
  assert.deepEqual({ isComplete, isAborted }, { isComplete: false, isAborted: true });
  assert.ok(ms >= 250 && ms < 5_000, `encerrada em ${Math.round(ms)} ms`);
});

test('OBS-05: quem recebe devagar, sem parar, recebe tudo', async () => {
  const receive = async (socket, received) => {
    for (let goal = 2 * MB; !socket.readableEnded && !socket.destroyed; goal += 2 * MB) {
      socket.resume();
      while (received() < goal && !socket.readableEnded && !socket.destroyed) await pause(5);
      socket.pause();
      await pause(100);
    }
  };
  const { isComplete, isAborted, received } = await deliver({ stalledMs: 400, totalMs: 30_000 }, receive);
  assert.deepEqual({ isComplete, isAborted }, { isComplete: true, isAborted: false });
  assert.ok(received > RESPONSE.length, `recebeu ${received} bytes`);
});

test('OBS-05: receber aos poucos não estende a entrega para sempre', async () => {
  let isOver = false;
  const receive = async socket => {
    while (!isOver) {
      socket.resume();
      await pause(1);
      socket.pause();
      await pause(60);
      isOver ||= socket.destroyed;
    }
  };
  const { ms, isComplete } = await deliver({ stalledMs: 20_000, totalMs: 500 }, async socket => { receive(socket); }).finally(() => { isOver = true; });
  assert.equal(isComplete, false);
  assert.ok(ms >= 450 && ms < 5_000, `encerrada em ${Math.round(ms)} ms`);
});

test('OBS-05: a próxima planilha da mesma pessoa espera a entrega, e as outras pessoas não', async () => {
  const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));
  const read = (user, options = {}) => readImportedSpreadsheet({ behavior: 'wait', ms: 20 }, { childFile, user, office: 'escritorio', ...options });
  let receive;
  await read('a', { delivered: () => new Promise(resolve => { receive = resolve; }) });
  let isRead = false;
  const next = read('a').then(() => { isRead = true; });
  await read('b');
  await read('b');
  assert.equal(isRead, false, 'a segunda leitura começou antes da entrega da primeira');
  assert.deepEqual(spreadsheetReadings(), { processes: 0, active: 0, waiting: 1 });
  receive();
  await next;
  assert.deepEqual(spreadsheetReadings(), { processes: 0, active: 0, waiting: 0 });
});

test('OBS-05: na rota, a resposta não recebida é descartada no prazo e a pessoa volta a importar', async () => {
  const server = await startTestServer();
  const sockets = [];
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const importUrl = new URL(`${server.baseUrl}/api/import/spreadsheet`);
    const upload = (rows, filename = 'c.xlsx') => ({ filename, base64: workbookBuffer(rows, 'xlsx', { bookSST: true }).toString('base64') });
    // Arquivo pequeno com cerca de 20 MB de resposta.
    const large = JSON.stringify(upload([['Processo', 'Autor', 'Tarefa'], ...Array.from({ length: 12_000 }, (_, index) => [`500${String(index).padStart(7, '0')}`, `Cliente Teste ${index % 50} ${'x'.repeat(400)}`, `Tarefa Teste ${'y'.repeat(400)}`])]));
    const socket = net.connect(Number(importUrl.port), importUrl.hostname);
    sockets.push(socket);
    socket.on('error', () => {});
    const headers = { Host: importUrl.host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(large), ...owner };
    socket.write(`POST ${importUrl.pathname} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n${large}`);
    // Chegou o começo da resposta: daqui em diante, nada mais é recebido.
    await once(socket, 'readable');
    assert.match(String(socket.read(12)), /^HTTP\/1\.1 200/);

    const startedAt = performance.now();
    const next = postJson(importUrl.href, upload(CONTACTS), owner).then(async response => ({ status: response.status, body: await response.json(), ms: performance.now() - startedAt }));
    const other = await postJson(`${server.baseUrl}/api/calc/cnis/importar`, upload(CNIS), intern);
    assert.equal(other.status, 200, 'a entrega parada atrasou outra pessoa');
    assert.ok(performance.now() - startedAt < DELIVERY_LIMITS.stalledMs - 2_000);

    const { status, body, ms } = await next;
    assert.equal(status, 200, JSON.stringify(body).slice(0, 200));
    assert.equal(body.contacts.length, 1);
    assert.ok(ms > 3_000 && ms < DELIVERY_LIMITS.stalledMs * 2 + 10_000, `a espera foi de ${Math.round(ms)} ms`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await server.stop();
  }
});
