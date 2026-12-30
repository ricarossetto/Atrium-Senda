/**
 * Rodada 39B — R39A-P2-01: a importação de dados anteriores guarda o que não coube no acervo.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { CURRENT_SCHEMA_VERSION } from '../lib/state-migrations.mjs';
import { office } from './r39-office.mjs';

const legacy = extra => ({
  version: 1, terms: [], sources: [], intimations: [], processes: [], agenda: [], audit: [], leads: [], tasks: [],
  contacts: [{ id: 'contato-ok', name: 'Cliente Teste', type: 'pf' }], customPrompts: [], customLinks: [], settings: { officeName: 'Escritório Teste' }, ...extra
});

test('R39A-P2-01: registros malformados vão para recovery/, com quantidade e arquivo na resposta', async () => {
  const context = await office({ withState: false });
  try {
    const malformed = [42, ['x'], 'registro solto'];
    const res = await context.post('/api/state/import-legacy', { legacyState: legacy({ tasks: [...malformed, { id: 'tarefa-ok', title: 'Tarefa sintética', status: 'pendente' }] }) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.isolatedRecords, 3);
    assert.match(body.isolatedFile, /^recovery\/isolated-records-.*\.json$/);
    assert.match(body.message, /3 registros estavam em formato inválido.*foram guardados em recovery\//);

    const raw = await readFile(path.join(context.dataDirectory, body.isolatedFile), 'utf8');
    assert.doesNotMatch(raw, /registro solto/, 'o arquivo é cifrado');
    const envelope = JSON.parse(raw);
    assert.equal(envelope.count, 3);
    const manager = await context.crypto();
    const kept = JSON.parse(manager.decrypt(envelope.encrypted));
    assert.deepEqual(kept.map(item => item.record), malformed, 'nada se perde');

    const { state } = await context.state();
    assert.equal(state.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.deepEqual(state.tasks.map(item => item.id), ['tarefa-ok']);
    assert.ok(state.audit.some(entry => entry.action === 'Dados anteriores importados' && entry.detail.includes(body.isolatedFile)));
  } finally {
    await context.end();
  }
});

test('R39A-P2-01: importação sem registro malformado não cria arquivo nem aviso', async () => {
  const context = await office({ withState: false });
  try {
    const res = await context.post('/api/state/import-legacy', { legacyState: legacy({}) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.isolatedRecords, undefined);
    const files = await readdir(path.join(context.dataDirectory, 'recovery')).catch(() => []);
    assert.deepEqual(files.filter(name => name.startsWith('isolated-records-')), []);
  } finally {
    await context.end();
  }
});
