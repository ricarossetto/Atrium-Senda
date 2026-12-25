/**
 * Rodada 39B-R8 — REV39B-R7-OBS-02: os escritórios se alternam na leitura de planilhas. A conta usa o que está
 * acontecendo agora, e não o que havia na fila quando o envio chegou: três contas de outros escritórios, reenviando sem
 * parar, não deixam mais o escritório grande quase sem leitura.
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
function send(user, office, { ms = 20, ...options } = {}) {
  const controller = new AbortController();
  const result = readImportedSpreadsheet({ behavior: 'wait', ms }, { childFile, user, office, signal: controller.signal, ...options }).then(() => 'atendido', error => {
    if (error.code === 'SPREADSHEET_CANCELED') return 'cancelado';
    assert.deepEqual([error.statusCode, error.code, error.retryAfter], [429, 'SPREADSHEET_BUSY', 15]);
    return 'recusado';
  });
  return { result, cancel: () => controller.abort() };
}

/** Uma leitura por vez, para a ordem de atendimento ser exata. */
function ordered() {
  const order = [];
  const read = (user, office, options) => {
    const sent = send(user, office, { running: 1, ...options });
    sent.result = sent.result.then(state => { if (state === 'atendido') order.push(user); return state; });
    return sent;
  };
  /** Reenvia assim que a leitura anterior termina, `times` vezes. */
  const repeat = async (user, office, times) => { for (let round = 0; round < times; round += 1) assert.equal(await read(user, office).result, 'atendido'); };
  return { order, read, repeat };
}

test('OBS-02: dez contas de um escritório e três de outros, todas reenviando, recebem a mesma fatia por escritório', async () => {
  let isOver = false;
  const served = { grande: 0, a: 0, b: 0, c: 0 };
  const refused = { grande: 0, a: 0, b: 0, c: 0 };
  let slowest = 0;
  const insist = async (user, office) => {
    while (!isOver) {
      const startedAt = performance.now();
      if (await send(user, office, { ms: 60 }).result === 'atendido') {
        served[office] += 1;
        slowest = Math.max(slowest, performance.now() - startedAt);
      } else {
        refused[office] += 1;
        await pause(10);
      }
    }
  };
  const all = [...Array.from({ length: running + waiting }, (_, index) => insist(`g${index}`, 'grande')), insist('a', 'a'), insist('b', 'b'), insist('c', 'c')];
  let most = 0;
  for (const until = performance.now() + 5_000; performance.now() < until; await pause(20)) {
    const { active, waiting: queued } = spreadsheetReadings();
    assert.ok(active <= running && queued <= waiting, `${active} em leitura e ${queued} à espera`);
    most = Math.max(most, queued);
  }
  isOver = true;
  await Promise.all(all);
  assert.equal(most, waiting);
  assert.deepEqual([refused.a, refused.b, refused.c], [0, 0, 0], 'escritório pequeno recusado');
  const small = [served.a, served.b, served.c];
  assert.ok(Math.min(...small) >= 5, JSON.stringify(served));
  // Antes, o grande ficava com cerca de um terço do que cada um dos outros recebia.
  assert.ok(served.grande >= 0.75 * Math.max(...small), `o escritório grande ficou para trás: ${JSON.stringify(served)}`);
  assert.ok(served.grande <= 3 * Math.min(...small), `o escritório grande passou na frente: ${JSON.stringify(served)}`);
  assert.ok(slowest < 5_000, `a leitura mais demorada levou ${Math.round(slowest)} ms`);
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: os escritórios se alternam, mesmo que os pequenos reenviem sem parar', async () => {
  const { order, read, repeat } = ordered();
  const large = ['g0', 'g1', 'g2', 'g3'].map(user => read(user, 'grande'));
  await Promise.all([...large.map(({ result }) => result), repeat('a', 'a', 4), repeat('b', 'b', 4)]);
  assert.equal(order.join(' '), 'g0 a b g1 a b g2 a b g3 a b');
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: dentro do escritório, a vez alterna entre as pessoas, e quem tem dois envios não fica para trás', async () => {
  const { order, read, repeat } = ordered();
  const mine = [read('p', 'x'), read('p', 'x')];
  await Promise.all([...mine.map(({ result }) => result), repeat('q', 'x', 4), repeat('r', 'x', 4)]);
  assert.equal(order.join(' '), 'p q r p q r q r q r');
});

test('OBS-02: quem envia depois do fim de uma leitura não passa na frente de quem já esperava', async () => {
  const { order, read } = ordered();
  const first = read('g0', 'grande', { ms: 60 });
  const waitingFor = [read('g1', 'grande'), read('a', 'a')];
  await first.result;
  const late = [read('b', 'b'), read('c', 'c')];
  await Promise.all([...waitingFor, ...late].map(({ result }) => result));
  assert.equal(order.join(' '), 'g0 a g1 b c');
});

test('OBS-02: leitura cancelada não gasta a vez do escritório, e envio cancelado à espera não conta', async () => {
  const { order, read } = ordered();
  const canceled = [read('g0', 'grande', { ms: 5_000 }), read('g1', 'grande')];
  const kept = [read('g2', 'grande'), read('a', 'a'), read('g3', 'grande')];
  canceled[1].cancel();
  canceled[0].cancel();
  assert.deepEqual(await Promise.all(canceled.map(({ result }) => result)), ['cancelado', 'cancelado']);
  await Promise.all(kept.map(({ result }) => result));
  assert.equal(order.join(' '), 'g2 a g3');
  assert.deepEqual(spreadsheetReadings(), IDLE);
});

test('OBS-02: o escritório com leitura em andamento cede a outra vaga a quem não tem nenhuma', async () => {
  const order = [];
  const read = (user, office, ms) => send(user, office, { ms }).result.then(() => order.push(user));
  await Promise.all([read('g0', 'grande', 900), read('g1', 'grande', 100), read('g2', 'grande', 100), read('a', 'a', 100), read('b', 'b', 100)]);
  assert.deepEqual(order.slice(0, 4), ['g1', 'a', 'b', 'g2']);
});

test('OBS-02: sem escritório ou pessoa informados, vale a ordem de chegada', async () => {
  const { order, read } = ordered();
  const names = ['1', '2', '3', '4'];
  await Promise.all(names.map(name => read('', '').result.then(state => { assert.equal(state, 'atendido'); order.push(name); })));
  assert.deepEqual(order.filter(Boolean), names);
});

test('OBS-02: envios ao acaso, com cancelamento, prazo curto e entrega demorada, terminam todos e esvaziam a fila', async () => {
  // Sorteio com semente fixa: a falha se repete igual.
  let seed = 39;
  const random = limit => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(seed / 2_147_483_648 * limit); };
  const states = { atendido: 0, recusado: 0, cancelado: 0 };
  const all = [];
  for (let index = 0; index < 150; index += 1) {
    const office = `o${random(4)}`;
    const holdMs = random(4) ? 0 : 60;
    const sent = send(`${office}-${random(5)}`, office, {
      ms: random(40), waitMs: random(5) ? 10_000 : 80, delivered: () => pause(holdMs)
    });
    if (!random(4)) setTimeout(sent.cancel, random(150));
    all.push(sent.result.then(state => { states[state] += 1; }));
    const { active, waiting: queued } = spreadsheetReadings();
    assert.ok(active <= running && queued <= waiting, `${active} em leitura e ${queued} à espera`);
    await pause(random(45));
  }
  await Promise.all(all);
  assert.equal(states.atendido + states.recusado + states.cancelado, 150);
  assert.ok(states.atendido > 20 && states.recusado > 0 && states.cancelado > 0, JSON.stringify(states));
  await pause(80);
  assert.deepEqual(spreadsheetReadings(), IDLE);
  assert.equal(await send('depois', 'novo').result, 'atendido');
});
