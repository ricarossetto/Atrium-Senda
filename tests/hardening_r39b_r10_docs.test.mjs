/**
 * Rodada 39B-R10 — REV39B-R9-OBS-04: a lista das suítes que medem tempo está completa, e o limite da fila cheia diz em
 * que cenário cada número foi medido.
 *
 * R11 (REV39B-R10-OBS-04): a conferência reconhece a duração por qualquer nome (`worst`, `slowest`, `longest`, `waited`) e
 * vale para todas as suítes `hardening`, e não só as da 39B.
 *
 * 100% Node puro, zero Chromium/Playwright.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

/**
 * A suíte mede o relógio e reprova quando uma variável passa de um limite: `assert.ok(worst < 300`, `result.elapsedMs < 50`,
 * `performance.now() - startedAt < 100`. O nome da variável não importa. Tamanho e posição (`x.length`, `x.indexOf(y)`)
 * não são variáveis soltas e ficam de fora.
 */
const CLOCK = /\bperformance\s*\.\s*now\s*\(|\bDate\s*\.\s*now\s*\(|\bhrtime\b/;
const TIME_LIMIT = /\bassert(?:\s*\.\s*ok)?\s*\((?:[^\n;`'"]*?[^\w$.`'"])?(?:[\w$]+(?:\.[\w$]*(?:[mM]s|[eE]lapsed\w*|[dD]uration\w*))?|Math\.max\([^()\n]*\))\s*<(?!=)/;
const measuresTime = source => CLOCK.test(source) && TIME_LIMIT.test(source);
/** Nome inteiro da suíte: `hardening_r1` não pode passar por `hardening_r10`. */
const isListed = (listed, file) => new RegExp(`(?<![\\w-])${file.replace(/\.test\.mjs$/, '')}(?![\\w-])`).test(listed);

test('OBS-04: toda suíte que reprova por tempo de execução está na lista de BETA_READINESS', async () => {
  const listed = (await read('docs/development/BETA_READINESS.md')).split('\n').find(line => line.includes('medem tempo e podem reprovar com a máquina ocupada'));
  assert.ok(listed, 'a lista não foi encontrada');
  const missing = [];
  const measured = [];
  for (const file of (await readdir(new URL('.', import.meta.url))).filter(name => /hardening.*\.test\.mjs$/.test(name))) {
    // Só a suíte que compara com um limite a duração que ela mesma mediu.
    if (!measuresTime(await read(`tests/${file}`))) continue;
    measured.push(file);
    if (!isListed(listed, file)) missing.push(file);
  }
  assert.deepEqual(missing, []);
  // As que a revisão da R10 apontou, e as que ela não citou, são reconhecidas pelo código, e não pelo nome.
  for (const name of [
    'hardening_r39b_r3_isolamento', 'hardening_r39b_r7_fila', 'hardening_r39b_r8_fila', 'hardening_r12', 'hardening_r39_planilhas', 'resilience_hardening_r7',
    'hardening_r21_collectors_vault', 'hardening_r39b_r4_resposta', 'hardening_r39b_r8_entrega', 'hardening_r39b_r11_busca_tempo'
  ]) assert.ok(measured.includes(`${name}.test.mjs`), name);
  assert.ok(measured.length >= 30, `${measured.length} suítes reconhecidas`);
  // Se uma sair da lista, a conferência acusa.
  for (const file of measured) assert.equal(isListed(listed.replaceAll(file.replace('.test.mjs', ''), 'outra'), file), false, file);
});

test('OBS-04 (R11): a duração é reconhecida por qualquer nome, e tamanho, posição e quantidade não contam', () => {
  const clock = 'const startedAt = performance.now();\n';
  for (const line of [
    'assert.ok(worst < MAX_BLOCK_MS, message);', 'assert.ok(slowest < 3_000);', 'assert.ok(longest < 200, `esperou ${longest} ms`);', 'assert.ok(ms >= 250 && ms < 5_000);', 'assert.ok(demora < 50);',
    'assert.ok(performance.now() - startedAt < 100);', 'assert.ok(result.elapsedMs < 50);', 'assert.ok(Math.max(...waits) < 300);', 'assert(took < 10);'
  ]) assert.ok(measuresTime(clock + line), line);
  for (const line of [
    'assert.ok(body.length < 1_000);', "assert.ok(order.indexOf('a') < order.indexOf('b'));", 'assert.ok(active <= limit);', 'assert.ok(ratio >= 4.5);', 'assert.ok(ms > 100);', "assert.ok(ready, 'a < b');", 'assert.ok(response.status < 500);'
  ]) assert.ok(!measuresTime(clock + line), line);
  assert.ok(!measuresTime('assert.ok(total < 10);'), 'sem relógio não há medição');
  assert.ok(!isListed('`tests/hardening_r10.test.mjs`', 'hardening_r1.test.mjs') && isListed('`hardening_r19_calc` (um caso)', 'hardening_r19_calc.test.mjs'));
});

test('OBS-04: o limite da fila cheia traz o número de escritórios de cada medição', async () => {
  assert.match(await read('specs/import-policy.md'), /3 das 10 contas do escritório grande com três outros escritórios na fila, 6 com seis e 8 com nove/);
});
