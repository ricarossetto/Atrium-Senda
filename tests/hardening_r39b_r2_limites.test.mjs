/** Rodada 39B-R2 — os limites de tamanho são os que a documentação informa: REV39B-OBS-02. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { baseState, office } from './r39-office.mjs';

test('REV39B-OBS-02: 17 MB sem contar publicações passam na cópia e na restauração, mas não na gravação pela tela', async () => {
  const context = await office();
  try {
    const processes = Array.from({ length: 1700 }, (_, index) => ({ id: `proc-${index}`, number: '', title: `Processo sintético ${index}`, client: 'Cliente Teste', notes: 'x'.repeat(10_000) }));
    const large = baseState({ processes });
    assert.ok(Buffer.byteLength(JSON.stringify(large)) > 17_000_000);
    await context.stop();
    await context.writeState(large);
    await context.start();
    await context.login();
    const { state, revision } = await context.state();
    assert.equal(state.processes.length, processes.length);

    const refused = await context.post('/api/state', { state, revision });
    assert.equal(refused.status, 413, 'a tela grava no máximo 16 MB por vez');
    const restored = await context.restore((await context.backup()).backupData);
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal((await context.state()).state.processes.length, processes.length);
  } finally {
    await context.end();
  }
});

test('REV39B-OBS-02: notas e especificação informam os dois limites do servidor', async () => {
  const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  const [server, changelog, spec] = await Promise.all(['server.mjs', 'docs/CHANGELOG.md', 'specs/store-persistence.md'].map(read));
  assert.match(server, /MAX_CLIENT_STATE_BYTES = 16_000_000;/);
  assert.match(server, /MAX_STORED_STATE_BYTES = 64_000_000;/);
  const line = changelog.split('\n').find(item => item.includes('**Acervo grande**'));
  assert.match(line, /copiar e restaurar aceitam até 64 MB/i);
  assert.match(line, /Salvar pela tela[^.]*16 MB[^.]*sem contar as publicações/);
  assert.match(spec, /`POST \/api\/state` aceita 16 MB por envio/);
  assert.match(spec, /acervo de até 64 MB/);
});
