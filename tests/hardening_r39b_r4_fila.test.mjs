/**
 * Rodada 39B-R4 — REV39B-R3-OBS-02 e OBS-03: ninguém fica com todas as vagas de leitura, e nenhum
 * processo sobra depois de falha, cancelamento ou queda do servidor.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e de tamanho moderado.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { SPREADSHEET_PROCESS_LIMITS, readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';
import { CNIS, CONTACTS, workbookBuffer } from './spreadsheet-fixtures.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));
const read = (user, ms, options = {}) => readImportedSpreadsheet({ behavior: 'wait', ms }, { childFile, user, office: 'escritorio', ...options });
const upload = (rows, filename = 'c.xlsx') => ({ filename, base64: workbookBuffer(rows, 'xlsx', { bookSST: true }).toString('base64') });
const IDLE = { processes: 0, active: 0, waiting: 0 };

test('OBS-02: cada pessoa tem uma leitura por vez, e quem chega depois não espera a fila inteira de outra', async () => {
  const order = [];
  const track = (label, user, ms) => read(user, ms).then(() => order.push(label));
  const all = [track('a1', 'a', 400), track('a2', 'a', 50), track('a3', 'a', 50)];
  const { active, waiting } = spreadsheetReadings();
  assert.deepEqual({ active, waiting }, { active: 1, waiting: 2 });
  await assert.rejects(read('a', 50), { statusCode: 429, code: 'SPREADSHEET_BUSY', retryAfter: 15, message: /Você já tem outras planilhas em leitura/ });
  all.push(track('b1', 'b', 700), track('c1', 'c', 50));
  assert.equal(spreadsheetReadings().active, 2);
  await Promise.all(all);
  assert.deepEqual(order.filter(label => /1$/.test(label)).length, 3);
  // Quem chegou por último, com um só envio, lê antes do segundo envio de quem já foi atendido.
  assert.ok(order.indexOf('c1') < order.indexOf('a2'), order.join(' '));
  assert.ok(order.indexOf('a2') < order.indexOf('a3'), order.join(' '));
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: com o mesmo número de envios, o escritório com menos envios vem primeiro', async () => {
  const order = [];
  const track = (label, user, office, ms = 50) => read(user, ms, { office }).then(() => order.push(label));
  await Promise.all([track('x1', 'x1', 'x', 500), track('x2', 'x2', 'x', 900), track('x3', 'x3', 'x'), track('y1', 'y1', 'y')]);
  assert.ok(order.indexOf('y1') < order.indexOf('x3'), order.join(' '));
});

test('OBS-02: cancelar libera a vaga e a fila, e a espera tem prazo máximo', async () => {
  const controller = new AbortController();
  const options = { signal: controller.signal, timeoutMs: 20_000 };
  const canceled = [1, 2, 3].map(() => assert.rejects(read('a', 15_000, options), { code: 'SPREADSHEET_CANCELED' }));
  const other = read('b', 1_000);
  await assert.rejects(read('c', 50, { waitMs: 100 }), { statusCode: 429, code: 'SPREADSHEET_BUSY', retryAfter: 15, message: /O servidor já está lendo outras planilhas/ });
  controller.abort();
  await Promise.all(canceled);
  assert.equal(spreadsheetReadings().waiting, 0);
  assert.equal(await read('a', 50), 50);
  await assert.rejects(read('a', 50, options), { code: 'SPREADSHEET_CANCELED' });
  await other;
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: nas rotas, o titular é atendido com o estágio enviando em série, e cancelar libera a vaga', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const importUrl = `${server.baseUrl}/api/import/spreadsheet`;
    const cnisUrl = `${server.baseUrl}/api/calc/cnis/importar`;

    // Leitura demorada e legítima: 4.000 linhas com 50 colunas.
    const slow = upload([['Competência', 'Remuneração', ...Array.from({ length: 48 }, (_, index) => `Extra ${index}`)], ...Array.from({ length: 4_000 }, (_, index) => ['01/2024', '1.500,00', ...Array.from({ length: 48 }, (_, column) => index * column)])]);
    const controller = new AbortController();
    const send = signal => fetch(cnisUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...intern }, body: JSON.stringify(slow), signal });
    const pending = Array.from({ length: 3 }, () => send(controller.signal).catch(error => error.name));
    await new Promise(resolve => setTimeout(resolve, 300));
    const refused = await send();
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('retry-after'), '15');
    assert.match((await refused.json()).message, /Você já tem outras planilhas em leitura/);
    // O titular é atendido enquanto o estágio ainda tem envios em andamento.
    let internDone = false;
    Promise.all(pending).then(() => { internDone = true; });
    const imported = await postJson(importUrl, upload(CONTACTS), owner);
    assert.equal(imported.status, 200);
    assert.equal(internDone, false, 'a importação do titular esperou os envios do estágio');
    // Cancelados os três, o estágio volta a ter vaga: antes disso o quarto envio recebia 429.
    controller.abort();
    assert.deepEqual(await Promise.all(pending), Array(3).fill('AbortError'));
    await new Promise(resolve => setTimeout(resolve, 100));
    const retried = await postJson(cnisUrl, upload(CNIS), intern);
    assert.equal(retried.status, 200, 'cancelar os envios não liberou a vaga');
    assert.equal((await retried.json()).resumo.competencias, 2);
  } finally {
    await server.stop();
  }
});

test('OBS-03: processo que não chega a iniciar vira 503 e não deixa registro nem vaga ocupada', async () => {
  for (const execPath of ['/caminho/inexistente/node', childFile]) {
    for (let attempt = 0; attempt < SPREADSHEET_PROCESS_LIMITS.running + 1; attempt += 1) {
      await assert.rejects(read('a', 50, { execPath }), { statusCode: 503, code: 'SPREADSHEET_UNAVAILABLE' });
    }
  }
  assert.deepEqual(spreadsheetReadings(), IDLE);
  assert.equal(await read('a', 50), 50);
});

const isRunning = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test('OBS-03: se o servidor é encerrado à força, a leitura em andamento também termina', async () => {
  // O papel do servidor é feito por um processo que inicia uma leitura sem fim e informa quem a executa.
  const server = spawn(process.execPath, ['--input-type=module', '-e', `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const { fork } = childProcess;
    childProcess.fork = (...args) => { const child = fork(...args); child.on('message', () => console.log(child.pid)); return child; };
    syncBuiltinESMExports();
    const { readImportedSpreadsheet } = await import(${JSON.stringify(new URL('../lib/spreadsheet-process.mjs', import.meta.url).href)});
    await readImportedSpreadsheet({ behavior: 'loop' }, { childFile: ${JSON.stringify(childFile)}, timeoutMs: 30_000 });
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [output] = await once(server.stdout, 'data');
  const reader = Number(output);
  assert.ok(isRunning(reader));
  server.kill('SIGKILL');
  await once(server, 'exit');
  const deadline = Date.now() + 5_000;
  while (isRunning(reader) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  const survived = isRunning(reader);
  if (survived) process.kill(reader, 'SIGKILL');
  assert.equal(survived, false, 'a leitura continuou sem o servidor');
});
