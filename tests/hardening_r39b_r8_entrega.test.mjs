/**
 * Rodada 39B-R8 — REV39B-R7-OBS-03: a espera da terceira planilha tem teto, e ele é maior do que os 90 segundos que se
 * declaravam. Quem recebe devagar, mas sem parar, só é interrompido pelo prazo total da entrega. O teto declarado em
 * `specs/import-policy.md` é a soma dos dois prazos totais com o prazo da fila.
 *
 * Prazos reduzidos. 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e de tamanho moderado.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { DELIVERY_LIMITS, spreadsheetReader } from '../lib/http/spreadsheet-reader.mjs';
import { SPREADSHEET_PROCESS_LIMITS, readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));

test('OBS-03: duas entregas lentas e ativas seguram a terceira planilha até o prazo total de cada uma, e não além', async () => {
  // O prazo total dividido por 250: 5 minutos viram 1.200 ms. O da fila não é reduzido na mesma medida, porque ele
  // também corre enquanto o processo de leitura inicia, e isso leva o mesmo tempo de sempre.
  const totalMs = DELIVERY_LIMITS.totalMs / 250;
  const waitMs = 5_000;
  const body = Buffer.alloc(24 * 1024 * 1024, 'a');
  const read = [];
  const server = http.createServer(async (request, response) => {
    // O prazo de parada fica de fora: aqui, a pessoa recebe devagar, mas sem parar.
    const { user, office, signal, delivered } = spreadsheetReader({ id: 'eu', workspaceId: 'escritorio' }, response, { stalledMs: 60_000, totalMs });
    try {
      await readImportedSpreadsheet({ behavior: 'wait', ms: 10 }, { childFile, user, office, signal, delivered, waitMs });
      read.push(performance.now());
      response.end(body);
    } catch (error) {
      read.push(error.code);
      response.writeHead(error.statusCode).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const received = [0, 0, 0];
  const sockets = received.map((_, index) => {
    const socket = net.connect(server.address().port, '127.0.0.1');
    socket.on('error', () => {});
    // Recebe um pouco e descansa: cerca de 3 MB por segundo.
    socket.on('data', chunk => {
      received[index] += chunk.length;
      socket.pause();
      setTimeout(() => socket.resume(), 20).unref();
    });
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    return socket;
  });
  try {
    const startedAt = performance.now();
    while (read.length < 3 && performance.now() - startedAt < 15_000) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(read.every(Number.isFinite), `alguma planilha foi recusada: ${read}`);
    const waited = read[2] - read[0];
    assert.ok(waited > 1.9 * totalMs, `a terceira esperou só ${Math.round(waited)} ms: as entregas foram interrompidas antes do prazo total`);
    // Folga para iniciar os processos em uma máquina ocupada.
    assert.ok(waited < 2 * totalMs + 1_500, `a terceira esperou ${Math.round(waited)} ms`);
    assert.ok(received.slice(0, 2).every(bytes => bytes > 0 && bytes < body.length), `recebidos: ${received}`);
  } finally {
    sockets.forEach(socket => socket.destroy());
    server.close();
  }
  await once(server, 'close');
  assert.equal(spreadsheetReadings().waiting, 0);
});

test('OBS-03: a especificação declara o teto que os prazos do código produzem', async () => {
  const minutes = (2 * DELIVERY_LIMITS.totalMs + SPREADSHEET_PROCESS_LIMITS.waitMs) / 60_000;
  // Uma resposta em entrega e duas planilhas à espera, no máximo: a última tem duas entregas na frente.
  assert.equal(SPREADSHEET_PROCESS_LIMITS.waitingPerUser, 2);
  const policy = await readFile(new URL('../specs/import-policy.md', import.meta.url), 'utf8');
  assert.ok(policy.includes(`até ${minutes} minutos`), `a especificação precisa dizer “até ${minutes} minutos”`);
});
