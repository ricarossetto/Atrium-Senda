/**
 * Rodada 39B-R9 — REV39B-R8-OBS-03: a alternância entre escritórios é por quantidade de planilhas. O escritório de
 * planilha rápida espera a planilha lenta do outro a cada volta, mas nunca fica sem a vez. É o efeito declarado em
 * `specs/import-policy.md`: se a regra passar a contar tempo de leitura, a especificação muda junto.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { readImportedSpreadsheet, spreadsheetReadings } from '../lib/spreadsheet-process.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));

test('OBS-03: planilha rápida e planilha lenta se alternam uma a uma, e ninguém fica sem leitura', async () => {
  const order = [];
  /** Reenvia assim que a leitura anterior termina. */
  const repeat = async (user, office, ms, times) => {
    for (let round = 0; round < times; round += 1) {
      await readImportedSpreadsheet({ behavior: 'wait', ms }, { childFile, user, office, running: 1 });
      order.push(user);
    }
  };
  await Promise.all([repeat('rapido', 'a', 5, 4), repeat('lento-1', 'b', 150, 2), repeat('lento-2', 'b', 150, 2)]);
  assert.deepEqual(order, ['rapido', 'lento-1', 'rapido', 'lento-2', 'rapido', 'lento-1', 'rapido', 'lento-2']);
  assert.deepEqual(spreadsheetReadings(), { processes: 0, active: 0, waiting: 0 });
});

test('OBS-03: a especificação declara o efeito da alternância por quantidade', async () => {
  const spec = await readFile(new URL('../specs/import-policy.md', import.meta.url), 'utf8');
  assert.match(spec, /A alternância é por quantidade de planilhas, e não por tempo de leitura: [^\n]*planilha rápida/);
});
