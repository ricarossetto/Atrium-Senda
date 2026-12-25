/**
 * Rodada 39B-R10 — REV39B-R9-OBS-04: a lista das suítes que medem tempo está completa, e o limite da fila cheia diz em
 * que cenário cada número foi medido.
 *
 * 100% Node puro, zero Chromium/Playwright.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('OBS-04: toda suíte da 39B que reprova por tempo de execução está na lista de BETA_READINESS', async () => {
  const listed = (await read('docs/development/BETA_READINESS.md')).split('\n').find(line => line.includes('medem tempo e podem reprovar com a máquina ocupada'));
  assert.ok(listed, 'a lista não foi encontrada');
  const missing = [];
  for (const file of (await readdir(new URL('.', import.meta.url))).filter(name => /^hardening_r39b_r\d+_.*\.test\.mjs$/.test(name))) {
    // Só a suíte que compara com um limite a duração que ela mesma mediu.
    const source = await read(`tests/${file}`);
    if (/assert\.ok\([^\n;]*\b(?:ms|elapsed|duration|took)\w* < /.test(source) && /performance\.now\(\)|Date\.now\(\)/.test(source) && !listed.includes(file)) missing.push(file);
  }
  assert.deepEqual(missing, []);
});

test('OBS-04: o limite da fila cheia traz o número de escritórios de cada medição', async () => {
  assert.match(await read('specs/import-policy.md'), /3 das 10 contas do escritório grande com três outros escritórios na fila, 6 com seis e 8 com nove/);
});
