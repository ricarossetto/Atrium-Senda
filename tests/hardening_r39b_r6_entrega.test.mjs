/**
 * Rodada 39B-R6 — REV39B-R5-OBS-04: quem recebe a resposta devagar, mas sem parar, recebe tudo; quem não recebe
 * nada continua sendo desconectado, a tempo de a próxima planilha da mesma pessoa ser lida.
 *
 * Os prazos e as velocidades reais são divididos por 20, então 8 MB a 1 Mbps viram 8 MB a 20 Mbps.
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e de tamanho moderado.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';

import { DELIVERY_LIMITS, spreadsheetReader } from '../lib/http/spreadsheet-reader.mjs';
import { SPREADSHEET_PROCESS_LIMITS } from '../lib/spreadsheet-process.mjs';

const MB = 1024 * 1024;
const FASTER = 20;
const LIMITS = { stalledMs: DELIVERY_LIMITS.stalledMs / FASTER, totalMs: DELIVERY_LIMITS.totalMs / FASTER };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Entrega `size` bytes a um cliente que recebe no ritmo de `kbps`, em porções de `portion` bytes. Com zero, ele só
 * envia o pedido. A porção grande imita o que o servidor vê: um avanço de alguns megabytes de cada vez.
 */
async function deliver({ size, kbps, portion = 64 * 1024, limits = LIMITS }) {
  const body = Buffer.alloc(size, 'a');
  let finish;
  const outcome = new Promise(resolve => { finish = resolve; });
  const server = http.createServer((request, response) => {
    const reader = spreadsheetReader({ id: 'a' }, response, limits);
    const startedAt = performance.now();
    reader.delivered().then(() => finish({ ms: performance.now() - startedAt, isComplete: response.writableFinished, isAborted: reader.signal.aborted }));
    response.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = net.connect(server.address().port, '127.0.0.1');
  let received = 0;
  let allowed = 0;
  let isOver = false;
  socket.on('error', () => {});
  socket.on('close', () => { isOver = true; });
  socket.on('data', chunk => {
    received += chunk.length;
    if (received >= allowed) socket.pause();
  });
  socket.pause();
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  const startedAt = performance.now();
  const bytesPerMs = kbps * FASTER / 8;
  const reading = (async () => {
    while (kbps && !isOver) {
      allowed = Math.floor((performance.now() - startedAt) * bytesPerMs / portion) * portion;
      if (received < allowed) socket.resume();
      await pause(5);
    }
  })();
  const result = await outcome;
  await reading;
  socket.destroy();
  server.close();
  return { ...result, isReceived: received > size };
}

const COMPLETE = { isComplete: true, isAborted: false, isReceived: true };
const outcomeOf = ({ isComplete, isAborted, isReceived }) => ({ isComplete, isAborted, isReceived });

test('OBS-04: 8 MB a 1 Mbps e a 512 kbps, e 16 MB a 2 Mbps, chegam inteiros', async () => {
  const cases = [{ size: 8 * MB, kbps: 1_000 }, { size: 8 * MB, kbps: 512 }, { size: 16 * MB, kbps: 2_000 }];
  const results = await Promise.all(cases.map(deliver));
  for (const [index, result] of results.entries()) assert.deepEqual(outcomeOf(result), COMPLETE, JSON.stringify({ ...cases[index], ...result }));
});

test('OBS-04: um avanço a cada 24 segundos, o de 3 MB por vez a 1 Mbps, não é parada', async () => {
  const result = await deliver({ size: 16 * MB, kbps: 1_000, portion: 3 * MB });
  assert.deepEqual(outcomeOf(result), COMPLETE, JSON.stringify(result));
});

test('OBS-04: quem não recebe nada é desconectado logo depois do prazo, e não no dobro dele', async () => {
  const { ms, isComplete, isAborted } = await deliver({ size: 24 * MB, kbps: 0 });
  assert.deepEqual({ isComplete, isAborted }, { isComplete: false, isAborted: true });
  assert.ok(ms >= LIMITS.stalledMs * 0.8 && ms < LIMITS.stalledMs * 1.6, `encerrada em ${Math.round(ms)} ms`);
});

test('OBS-04: o prazo total continua valendo para quem recebe devagar demais', async () => {
  const { ms, isComplete } = await deliver({ size: 24 * MB, kbps: 512, limits: { ...LIMITS, totalMs: 1_500 } });
  assert.equal(isComplete, false);
  assert.ok(ms >= 1_400 && ms < 4_000, `encerrada em ${Math.round(ms)} ms`);
});

test('OBS-04: a resposta abandonada é descartada dentro da espera da fila', () => {
  assert.ok(DELIVERY_LIMITS.stalledMs * 1.25 <= SPREADSHEET_PROCESS_LIMITS.waitMs - 10_000);
  assert.equal(DELIVERY_LIMITS.totalMs, 300_000);
});
