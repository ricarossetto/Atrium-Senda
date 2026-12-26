/**
 * Rodada 40C — recriação dos dados derivados e acervo danificado com o servidor no ar.
 * REV40B-OBS-04 (contagem real), REV40B-OBS-06 (erro controlado) e REV40B-OBS-08 (registro retirado).
 */
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { rebuildRuntime, removedFromAcervo, withoutRemoved } from '../lib/runtime-rebuild.mjs';
import { postJson } from './helpers.mjs';
import { office } from './r39-office.mjs';
import { offlineEnv } from './r40b-office.mjs';

const TOKEN = 'token-coletor-sintetico-r40c';
const cnj = index => `${5000000 + index}-02.2026.8.21.0001`;
const process = index => ({ id: `proc-${index}`, number: cnj(index), client: 'Cliente Teste', source: 'DATAJUD' });
const contact = index => ({ id: `contato-${index}`, name: `Contato Teste ${index}`, type: 'pf' });
const contactIds = records => records.map(item => item.id).filter(id => id !== 'contato-base').sort();

/** Acervo e dados derivados em memória; `during(tentativa)` roda entre a leitura e a recriação. */
function memory({ acervo = {}, runtime = {}, during = () => {}, failAt = 0 } = {}) {
  const store = { acervo: { processes: [], intimations: [], contacts: [], ...acervo }, runtime: { processes: [], intimations: [], contacts: [], ...runtime }, attempts: 0 };
  const merge = (current, incoming) => [...current, ...incoming.filter(item => !current.some(known => known.id === item.id))];
  store.run = () => rebuildRuntime({
    readEnvelope: async () => ({ state: structuredClone(store.acervo) }),
    readRuntime: async () => structuredClone(store.runtime),
    consolidate: async collections => {
      store.attempts += 1;
      if (store.attempts === failAt) throw new Error('disco cheio');
      for (const kind of ['processes', 'intimations', 'contacts']) store.acervo[kind] = merge(store.acervo[kind], collections[kind]);
      during(store, store.attempts);
    },
    mutateRuntime: async mutator => { store.runtime = await mutator(store.runtime); },
    withoutSuppressed: records => records
  });
  return store;
}

test('REV40B-OBS-04: a contagem soma o que cada tentativa guardou, sem repetir nem contar o que outra pessoa gravou', async () => {
  const arriving = memory({
    acervo: { processes: [process(1)] }, runtime: { processes: [process(1), process(2)], contacts: [contact(1), contact(2)] },
    during: (store, attempt) => {
      if (attempt === 1) store.runtime.contacts = [...store.runtime.contacts, contact(3)];
      // Alteração manual feita durante a recriação não é coleta guardada.
      store.acervo.contacts = [...store.acervo.contacts, { id: `manual-${attempt}`, name: 'Contato manual' }];
    }
  });
  assert.deepEqual(await arriving.run(), { consolidated: 4, kept: 0 });
  assert.equal(arriving.attempts, 2);
  assert.deepEqual(arriving.acervo.contacts.filter(item => item.id.startsWith('contato')).length, 3);
  assert.deepEqual(await arriving.run(), { consolidated: 0, kept: 0 }, 'de novo, não há o que guardar');

  // Processo já conhecido pelo número não é novo, mesmo com outro id.
  const sameNumber = memory({ acervo: { processes: [{ id: 'outro', number: cnj(1) }] }, runtime: { processes: [process(1)] } });
  assert.equal((await sameNumber.run()).consolidated, 0);
});

test('REV40B-OBS-04: recriação interrompida informa o que já foi guardado, e só diz que nada mudou quando nada mudou', async () => {
  const busy = memory({ runtime: { contacts: [contact(1)] }, during: (store, attempt) => { store.runtime.contacts = [...store.runtime.contacts, contact(attempt + 1)]; } });
  await assert.rejects(busy.run(), error => error.statusCode === 409 && error.consolidated === 3
    && /Os dados derivados não mudaram; 3 registros coletados já foram guardados no acervo\.$/.test(error.message));
  assert.equal(busy.acervo.contacts.length, 3);
  assert.equal(busy.runtime.contacts.length, 4, 'a coleta nova continua nos dados derivados');

  const known = memory({ acervo: { contacts: [contact(1)] }, runtime: { contacts: [contact(1)] }, during: (store, attempt) => { store.runtime.events = [attempt]; store.runtime.contacts = [{ ...contact(1), notes: String(attempt) }]; } });
  await assert.rejects(known.run(), error => error.statusCode === 409 && error.consolidated === 0 && /Nada foi alterado\.$/.test(error.message));

  const failing = memory({ runtime: { contacts: [contact(1)] }, failAt: 2, during: store => { store.runtime.contacts = [...store.runtime.contacts, contact(2)]; } });
  await assert.rejects(failing.run(), error => error.message === 'disco cheio' && error.consolidated === 1);
});

test('REV40B-OBS-04: com coleta chegando pela rota durante a recriação, resposta, auditoria e acervo têm o mesmo número', async () => {
  const context = await office({ env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  const ingest = contacts => postJson(context.url('/api/ingest'), { contacts }, { Authorization: `Bearer ${TOKEN}` });
  try {
    assert.equal((await ingest(Array.from({ length: 40 }, (_, index) => contact(index)))).status, 200);
    const [answer] = await Promise.all([
      context.post('/api/system/rebuild-runtime', {}),
      (async () => { for (let index = 40; index < 46; index += 1) assert.equal((await ingest([contact(index)])).status, 200); })()
    ]);
    const body = await answer.json();
    assert.ok([200, 409].includes(answer.status), JSON.stringify(body));
    const { state } = await context.state();
    const stored = contactIds(state.contacts).length;
    const informed = Number(/(\d+) registros? coletados?/.exec(body.message)[1]);
    assert.equal(informed, stored, body.message);
    const event = state.audit.find(entry => /^Dados derivados recriados/.test(entry.action));
    assert.match(event.detail, new RegExp(`\\b${stored} registros coletados`), 'a auditoria tem o mesmo número');
    const last = await (await context.post('/api/system/rebuild-runtime', {})).json();
    assert.equal(last.consolidated, 46 - stored);
    assert.equal(contactIds((await context.state()).state.contacts).length, 46, 'nenhuma coleta se perdeu');
  } finally {
    await context.end();
  }
});

test('REV40B-OBS-06: acervo danificado com o servidor no ar responde 503 com o motivo e não muda nenhum arquivo', async () => {
  const context = await office({ env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  try {
    await context.save(state => ({ ...state, contacts: [...state.contacts, { id: 'sentinela', name: 'SENTINELA-DADO', type: 'pf' }] }));
    assert.equal((await postJson(context.url('/api/ingest'), { contacts: [contact(1)] }, { Authorization: `Bearer ${TOKEN}` })).status, 200);
    const healthy = await readFile(context.stateFile, 'utf8');
    const runtimeFile = path.join(context.dataDirectory, 'runtime.json');
    const runtime = await readFile(runtimeFile, 'utf8');
    const envelope = JSON.parse(healthy);
    const damaged = {
      cortado: healthy.slice(0, Math.floor(healthy.length / 2)),
      vazio: '',
      'conteúdo trocado': JSON.stringify({ ...envelope, encrypted: typeof envelope.encrypted === 'string' ? 'AAAA' : { ...envelope.encrypted, data: 'AAAA', ciphertext: 'AAAA', tag: 'AAAA' } })
    };
    for (const [kind, content] of Object.entries(damaged)) {
      await writeFile(context.stateFile, content);
      const before = await readdir(context.dataDirectory, { recursive: true });
      for (const [method, route] of [['GET', '/api/admin/diagnostic'], ['GET', '/api/audit/export'], ['POST', '/api/system/rebuild-runtime'], ['POST', '/api/admin/actions/rebuild-runtime']]) {
        const res = method === 'GET' ? await context.get(route) : await context.post(route, {});
        const text = await res.text();
        assert.equal(res.status, 503, `${kind} ${route}: ${text}`);
        const body = JSON.parse(text);
        assert.match(body.message, /^O acervo não pôde ser lido agora\. .*restaure uma cópia de segurança\./, `${kind} ${route}`);
        if (method === 'POST') assert.match(body.message, /Nada foi alterado\.$/);
        assert.deepEqual(body, { message: body.message, code: 'STATE_UNREADABLE' });
        assert.ok(!text.includes(context.dataDirectory) && !/SENTINELA|\.mjs|at \w+|Unexpected|JSON|encrypted/.test(text), text);
      }
      const { diagnostic } = await (await context.get('/api/system/diagnostic')).json();
      assert.equal(diagnostic.storage.status, 'UNREADABLE');
      assert.equal(await readFile(context.stateFile, 'utf8'), content, `${kind}: o arquivo danificado fica como está`);
      assert.equal(await readFile(runtimeFile, 'utf8'), runtime, `${kind}: os dados derivados não mudam`);
      assert.deepEqual(await readdir(context.dataDirectory, { recursive: true }), before);
    }
    await writeFile(context.stateFile, healthy);
    assert.equal((await context.get('/api/admin/diagnostic')).status, 200, 'com o arquivo de volta, a rota volta');
    const { consolidated } = await (await context.post('/api/system/rebuild-runtime', {})).json();
    assert.equal(consolidated, 1);
    assert.ok((await context.state()).state.contacts.some(item => item.id === 'sentinela'));
  } finally {
    await context.end();
  }
});

test('REV40B-OBS-08: contato e processo retirados do acervo não voltam na recriação; o que nunca chegou a ele é guardado', async () => {
  const context = await office({ env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  const ingest = batch => postJson(context.url('/api/ingest'), batch, { Authorization: `Bearer ${TOKEN}` });
  const rebuild = async () => (await context.post('/api/system/rebuild-runtime', {})).json();
  const held = async () => {
    const { state } = await context.state();
    const runtime = await (await context.get('/api/events')).json();
    return [state, runtime].map(source => [...contactIds(source.contacts), ...source.processes.map(item => item.id).sort()]);
  };
  try {
    assert.equal((await ingest({ contacts: [contact(1), contact(2)], processes: [process(1), process(2)] })).status, 200);
    assert.equal((await rebuild()).consolidated, 4);
    await context.save(state => ({ ...state, contacts: state.contacts.filter(item => item.id !== 'contato-1'), processes: state.processes.filter(item => item.id !== 'proc-1') }));
    assert.equal((await ingest({ contacts: [contact(3)] })).status, 200);
    assert.equal((await rebuild()).consolidated, 1);
    assert.deepEqual(await held(), [['contato-2', 'contato-3', 'proc-2'], ['contato-2', 'contato-3', 'proc-2']]);

    // Limite declarado: não há registro de remoção. Se a fonte entregar de novo, a coleta nova entra no acervo.
    assert.equal((await ingest({ contacts: [contact(1)] })).status, 200);
    assert.equal((await rebuild()).consolidated, 1);
    assert.ok((await held())[0].includes('contato-1'));
  } finally {
    await context.end();
  }
});

test('REV40B-OBS-08: só sai da cópia derivada o que deixou mesmo o acervo', () => {
  const previous = { processes: [process(1), { id: 'duplicado', number: cnj(2) }], contacts: [contact(1), contact(2), { name: 'sem id' }] };
  assert.equal(removedFromAcervo(previous, previous).size, 0);
  assert.equal(removedFromAcervo(null, previous).size, 0);
  const removed = removedFromAcervo(previous, { processes: [process(1), process(2)], contacts: [contact(2)] });
  assert.deepEqual([...removed.keys()], ['contacts'], 'o processo unido a outro com o mesmo número não foi retirado');
  const runtime = { processes: [process(1)], contacts: [contact(1), contact(2), contact(3)], events: [{ id: 'e' }] };
  assert.deepEqual(withoutRemoved(runtime, removed), { ...runtime, contacts: [contact(2), contact(3)] });
});
