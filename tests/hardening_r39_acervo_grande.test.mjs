/**
 * Rodada 39B — R39A-P1-04: acervo acima do limite de envio da tela.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { applyChangedIntimations } from '../lib/http/state-routes.mjs';
import { assertRestorableSize, stateSizeReport } from '../lib/state-backup.mjs';
import { baseState, office } from './r39-office.mjs';

const syntheticPublication = (index, size = 5400) => ({
  id: `pub-${index}`, externalId: `djen:${900000 + index}`, source: 'DJEN', title: `Publicação sintética ${index}`,
  process: '', publishedAt: '2026-12-01', status: 'nova', unread: true, treatmentStatus: 'untreated',
  text: `Conteúdo sintético ${index}. `.padEnd(size, 'texto sintético ')
});

test('R39A-P1-04: acervo de 21 MB gera cópia que restaura e a tela salva sem reenviar as publicações', async () => {
  const context = await office();
  const previous = { KellerAuth: globalThis.KellerAuth, localStorage: globalThis.localStorage };
  try {
    await context.stop();
    const large = baseState({ intimations: Array.from({ length: 3800 }, (_, index) => syntheticPublication(index)) });
    assert.ok(Buffer.byteLength(JSON.stringify(large)) > 20_500_000);
    await context.writeState(large);
    await context.start();
    await context.login();

    const { backupData, sizeWarning } = await context.backup();
    assert.equal(sizeWarning, undefined, '21 MB está longe do limite');
    const restored = await context.restore(backupData);
    assert.equal(restored.status, 200, (await restored.clone().text()).slice(0, 300));
    await restored.text();

    // A tela de verdade: Store e api.js falando com o servidor.
    const requests = [];
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.KellerAuth = {
      secureFetch: (route, options = {}) => {
        if (options.method === 'POST') requests.push(options.body);
        return fetch(context.url(route), { ...options, headers: { ...context.headers, ...options.headers } });
      }
    };
    const { Store } = await import('../js/core/store.js');
    await Store.load();
    assert.equal(Store.state.intimations.length, 3800);
    Store.state.tasks.unshift({ id: 'tarefa-nova', title: 'Tarefa sintética', status: 'pendente', priority: 'normal' });
    assert.equal(await Store.flush(), true, 'a gravação que respondia 413 agora é aceita');
    assert.ok(requests.at(-1).length < 1_000_000, `corpo enviado: ${requests.at(-1).length}`);
    assert.deepEqual(JSON.parse(requests.at(-1)).changedIntimations, []);

    // Publicação criada na tela continua sendo gravada, mesmo que a revisão seja adotada antes do envio.
    Store.state.intimations.unshift({ ...syntheticPublication(9999, 200), id: 'pub-manual', externalId: '', source: 'Manual' });
    Store.adoptServerRevision(Store.revision);
    Store.state.tasks[0].title = 'Tarefa sintética revista';
    assert.equal(await Store.flush(), true);
    assert.deepEqual(JSON.parse(requests.at(-1)).changedIntimations.map(item => item.id), ['pub-manual']);
    clearTimeout(Store.saveTimer);

    const { state } = await context.state();
    assert.equal(state.intimations.length, 3801, 'nenhuma publicação se perde');
    assert.equal(state.intimations[0].id, 'pub-manual');
    assert.equal(state.intimations.find(item => item.id === 'pub-7').text, large.intimations[7].text);
    assert.equal(state.tasks.find(item => item.id === 'tarefa-nova').title, 'Tarefa sintética revista');

    // As duas formas juntas são ambíguas; lista em formato errado também é recusada.
    const { revision } = await context.state();
    const { intimations: _list, ...rest } = state;
    for (const body of [{ state: { ...rest, intimations: [] }, changedIntimations: [], revision }, { state: rest, changedIntimations: {}, revision }]) {
      assert.equal((await context.post('/api/state', body)).status, 400);
    }
    const diagnostic = (await (await context.get('/api/system/diagnostic')).json()).diagnostic.storage;
    assert.ok(diagnostic.stateBytes > 20_000_000);
    assert.equal(diagnostic.nearLimit, false);
  } finally {
    Object.assign(globalThis, previous);
    await context.end();
  }
});

test('R39A-P1-04: a cópia avisa a partir de 80% do limite e é recusada quando não poderia ser restaurada', () => {
  assert.equal(stateSizeReport(79, 100).sizeWarning, undefined);
  assert.match(stateSizeReport(52_000_000, 64_000_000).sizeWarning, /52 MB dos 64 MB/);
  assert.doesNotThrow(() => assertRestorableSize(stateSizeReport(64_000_000, 64_000_000)));
  assert.throws(() => assertRestorableSize(stateSizeReport(70_500_000, 64_000_000)), error => error.statusCode === 413
    && /não foi gerada.*70,5 MB.*pasta de dados inteira/.test(error.message));
});

test('R39A-P1-04: só as publicações alteradas substituem as do servidor, e ausência não apaga', () => {
  const stored = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  const merged = applyChangedIntimations(stored, [{ id: 'b', title: 'B2' }, { id: 'c', title: 'C' }, null, { title: 'sem id' }]);
  assert.deepEqual(merged, [{ id: 'c', title: 'C' }, { id: 'a', title: 'A' }, { id: 'b', title: 'B2' }]);
  merged[1].title = 'alterado';
  assert.equal(stored[0].title, 'A', 'o acervo atual não é modificado');
  assert.deepEqual(applyChangedIntimations(undefined, []), []);
});
