/**
 * Rodada 39B-R10 — REV39B-R9-OBS-02: as expressões são montadas antes de o servidor aceitar conexões, e a primeira busca
 * não para tudo; vários registros longos não somam uma parada só. As regras novas da R10 custam na proporção do tamanho.
 *
 * Mede tempo: rode sozinha. 100% Node puro, zero Chromium/Playwright, dados sintéticos de até 40 mil caracteres por registro.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { SearchIndex } from '../lib/search-index.mjs';
import { hideSecrets, prepareSecretHiding } from '../lib/search-secrets.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

prepareSecretHiding();

/** Menor tempo entre as tentativas; para quando uma fica dentro do limite ou passa tanto dele que repetir não muda nada. */
function fastest(run, limit) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 4 && ms >= limit; attempt += 1) {
    const startedAt = performance.now();
    run();
    ms = Math.min(ms, performance.now() - startedAt);
    if (ms > limit * 3) break;
  }
  return ms;
}

test('BLK-01 e OBS-01: as regras novas custam na proporção do tamanho', () => {
  const labels = ['senhas:\na\n', 'senhas:\na\ngov.br: ', 'senhas:\na\n(51) 99999-8888', 'senha: 1. ', 'senha -> ', 'senha >> inss', 'senha >> conta ', 'senha - acesso de ', 'senha \u2192 código enviado por ', 'senhas do dia: ', 'lista de senhas: 1000-', 'senha bancária: 1234 atualizado até '];
  const units = [' ', '\t', 'a', '1', '(51) 99999-8888 ', '(51) 99999-8888 a1b2c\n', 'celular ', 'inss - ', '1. ', '1000-1500 ', 'de ', 'esta ', 'senha -> inss - ', 'senha: 1. ', 'inss - [oculto] ', 'receita '];
  for (const label of labels) {
    for (const unit of units) {
      for (const ending of [' b', ' - b', '\n[2] rubro']) {
        const text = label + unit.repeat(Math.ceil(20_000 / unit.length)) + ending;
        const ms = fastest(() => hideSecrets(text), 150);
        assert.ok(ms < 150, `${JSON.stringify(label + unit)}… ${JSON.stringify(ending)} levou ${Math.round(ms)} ms`);
      }
    }
  }
});

test('OBS-02: depois da preparação, a primeira ocultação em um processo novo leva poucos milissegundos', async () => {
  const script = `
    const { hideSecrets, prepareSecretHiding } = await import(${JSON.stringify(new URL('../lib/search-secrets.mjs', import.meta.url).href)});
    prepareSecretHiding();
    const startedAt = performance.now();
    for (const text of ['Senha INSS: Abc123', 'Senhas:\\npardal\\n- rubro', 'Senha é a seguinte \u2192 pardal', 'Falar com Osvaldo']) hideSecrets(text);
    console.log(performance.now() - startedAt);`;
  let ms = Infinity;
  for (let attempt = 0; attempt < 3 && ms >= 100; attempt += 1) {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script]);
    ms = Math.min(ms, Number(stdout));
  }
  assert.ok(ms < 100, `levou ${Math.round(ms)} ms`);
});

test('OBS-02: o servidor prepara as expressões antes de aceitar conexões', async () => {
  const source = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  const prepared = source.search(/^prepareSecretHiding\(\);$/m);
  assert.ok(prepared > 0 && prepared < source.search(/^server\.listen\(/m));
});

/** Quantas vezes outro trabalho pôde rodar enquanto o índice era montado. */
async function turnsDuring(run) {
  let isOver = false;
  let turns = 0;
  const count = () => { if (!isOver) { turns += 1; setImmediate(count); } };
  setImmediate(count);
  await run();
  isOver = true;
  return turns;
}

test('OBS-02: dez registros longos deixam o servidor atender entre um e outro', async () => {
  const text = 'senha do '.repeat(2_200);
  const records = Array.from({ length: 10 }, (_, index) => ({ id: `r${index}`, title: `Falar com Osvaldo ${index}`, name: `Laudo do Osvaldo ${index}`, ownerType: 'contact', notes: text, description: text, metadata: { summary: text, context: text } }));
  for (const collection of ['tasks', 'documents']) {
    const index = new SearchIndex({ defaultPrompts: [], now: () => '2026-12-25T12:00:00.000Z' });
    const turns = await turnsDuring(() => index.ensure({ revision: 'r1', state: { [collection]: records } }));
    assert.ok(turns >= 5, `${collection}: ${turns} pausas`);
    assert.equal(index.search('osvaldo').length, 10);
  }
});

test('OBS-02: a falha em um documento continua chegando a quem pediu a busca', async () => {
  // Etiquetas em formato inesperado: a leitura do primeiro documento falha antes de a pausa terminar.
  const documents = [{ id: 'd0', name: 'laudo.pdf', metadata: { tags: 'texto' } }, ...Array.from({ length: 400 }, (_, index) => ({ id: `d${index + 1}`, name: `peça ${index}.pdf` }))];
  await assert.rejects(new SearchIndex({ defaultPrompts: [] }).ensure({ revision: 'r1', state: { documents } }), TypeError);
});

test('OBS-02: pela rota real, a primeira busca depois de ligar o servidor não para as outras pessoas', async () => {
  let worst = Infinity;
  for (let attempt = 0; attempt < 3 && worst >= 300; attempt += 1) {
    const server = await startTestServer();
    try {
      const { owner } = await signInOwnerAndIntern(server);
      const { state, revision } = await (await fetch(`${server.baseUrl}/api/state`, { headers: owner })).json();
      const saved = await postJson(`${server.baseUrl}/api/state`, { state: { ...state, tasks: [{ id: 'comum', title: 'Falar com Osvaldo' }] }, revision }, owner);
      assert.equal(saved.status, 200, await saved.text());
      let isOver = false;
      const search = fetch(`${server.baseUrl}/api/search?q=osvaldo`, { headers: owner }).finally(() => { isOver = true; });
      let slowest = 0;
      while (!isOver) {
        const startedAt = performance.now();
        assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
        slowest = Math.max(slowest, performance.now() - startedAt);
        await pause(5);
      }
      assert.deepEqual((await (await search).json()).results.map(item => item.id), ['comum']);
      worst = Math.min(worst, slowest);
    } finally {
      await server.stop();
    }
  }
  assert.ok(worst < 300, `na primeira busca, /api/health esperou ${Math.round(worst)} ms`);
});
