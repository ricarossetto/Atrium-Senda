/** Rodada 39B-R2 — cópia anterior à captura inicial do DJEN: REV39B-OBS-01. */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { nextDjenMarker, resolveDjenCaptureWindow, rewindDjenMarker } from '../lib/judicial/djen-window.mjs';
import { office } from './r39-office.mjs';

const DAY_MS = 86_400_000;
const now = new Date('2026-12-25T15:00:00.000Z');
const lookback = marker => resolveDjenCaptureWindow(marker, {}, now).lookbackDays;

test('REV39B-OBS-01: cópia anterior à captura inicial reabre os 60 dias até a leitura completa', () => {
  const marker = { initialCaptureCompletedAt: '2026-12-25T10:00:00.000Z', lastSuccessfulSyncAt: '2026-12-25T10:00:00.000Z' };
  const rewound = rewindDjenMarker(marker, { backupCreatedAt: '2026-12-24T12:00:00.000Z', now });
  assert.equal(lookback(rewound), 60, 'a cópia da véspera não tem os 60 dias que a captura inicial trouxe');
  const partial = nextDjenMarker(rewound, { completedAt: now.toISOString(), initialCaptureCompleted: false });
  assert.equal(lookback(partial), 60);
  assert.equal(lookback(nextDjenMarker(partial, { completedAt: now.toISOString() })), 2);

  // Restaurar em seguida uma cópia mais nova não encurta a busca que ficou pendente.
  assert.equal(lookback(rewindDjenMarker(rewound, { backupCreatedAt: '2026-12-25T14:00:00.000Z', now })), 60);
  for (const [initial, backup, days] of [
    ['2026-12-20T10:00:00.000Z', '2026-12-19T12:00:00.000Z', 60],
    ['2026-12-20T10:00:00.000Z', '2026-12-21T12:00:00.000Z', 6],
    ['2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z', 7],
    ['data inválida', '2026-12-21T12:00:00.000Z', 6]
  ]) assert.equal(lookback(rewindDjenMarker({ initialCaptureCompletedAt: initial }, { backupCreatedAt: backup, now })), days, `${initial} × ${backup}`);
});

test('REV39B-OBS-01: a restauração informa os 60 dias e grava a busca nos dois marcadores', async () => {
  const context = await office();
  try {
    const { backupData } = await context.backup();
    const files = ['djen-sync.json', 'djen-sync-private.json'].map(name => path.join(context.dataDirectory, name));
    const done = new Date().toISOString();
    for (const file of files) await writeFile(file, JSON.stringify({ initialCaptureCompletedAt: done, lastSuccessfulSyncAt: done }));
    const body = await (await context.restore({ ...backupData, createdAt: new Date(Date.now() - DAY_MS).toISOString() })).json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.deepEqual(body.djen, { lookbackDays: 60, beyondLimit: false });
    assert.match(body.message, /publicações dos últimos 60 dias/);
    for (const file of files) assert.equal(resolveDjenCaptureWindow(JSON.parse(await readFile(file, 'utf8'))).lookbackDays, 60);
  } finally {
    await context.end();
  }
});
