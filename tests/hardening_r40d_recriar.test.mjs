/**
 * Rodada 40D — recriação dos dados derivados.
 * REV40C-OBS-02: excluir o processo particular não retira o do escritório que ainda não chegou ao acervo.
 * REV40C-OBS-03: recriações simultâneas não contam o mesmo registro duas vezes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { removedFromAcervo, runtimeFromAcervo, withoutRemoved } from '../lib/runtime-rebuild.mjs';
import { postJson } from './helpers.mjs';
import { office } from './r39-office.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';

const TOKEN = 'token-coletor-sintetico-r40d';
const X = '5006666-12.2099.8.21.0001';
const Y = '5007777-13.2099.8.21.0001';
const env = offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN });
const ingestOf = context => batch => postJson(context.url('/api/ingest'), batch, { Authorization: `Bearer ${TOKEN}` });
const collected = [{ id: 'col-x', number: X, client: 'Cliente Teste X', source: 'EPROC' }, { id: 'col-y', number: Y, client: 'Cliente Teste Y', source: 'EPROC' }];
const own = owner => ({ id: 'proc-particular', number: X, client: 'Cliente Particular Teste', source: 'MANUAL', scope: 'private', privateOwnerUserId: owner });
const without = id => state => ({ ...state, processes: state.processes.filter(item => item.id !== id) });
const ids = list => list.map(item => item.id).sort();

test('REV40C-OBS-02: a associada exclui o processo particular e o do escritório, ainda só coletado, continua', async () => {
  const { context, people } = await officeWithMembers(['associada', 'gestor'], { env });
  const ingest = ingestOf(context);
  const derived = async person => ids((await person.json('/api/events')).processes);
  try {
    await people.associada.save(state => ({ ...state, processes: [...state.processes, own(people.associada.id)] }));
    assert.equal((await ingest({ processes: collected })).status, 200);
    assert.deepEqual(await derived(people.titular), ['col-x', 'col-y']);

    await people.associada.save(without('proc-particular'));
    assert.deepEqual(await derived(people.titular), ['col-x', 'col-y'], 'o do escritório continua nos dados derivados');

    // Cadastrado e excluído de novo, com uma recriação no meio: o do escritório entra no acervo e fica.
    await people.associada.save(state => ({ ...state, processes: [...state.processes, own(people.associada.id)] }));
    assert.equal((await (await context.post('/api/system/rebuild-runtime', {})).json()).consolidated, 2, 'o mesmo número em particular não esconde o que foi guardado');
    assert.deepEqual(ids((await people.associada.state()).state.processes), ['col-x', 'col-y', 'proc-particular']);
    assert.ok(!JSON.stringify([(await people.titular.state()).state, await people.titular.json('/api/events')]).includes('Cliente Particular Teste'));
    await people.associada.save(without('proc-particular'));
    assert.equal((await (await context.post('/api/system/rebuild-runtime', {})).json()).consolidated, 0);
    for (const name of ['titular', 'gestor', 'associada']) {
      assert.deepEqual(ids((await people[name].state()).state.processes), ['col-x', 'col-y'], name);
      assert.deepEqual(await derived(people[name]), ['col-x', 'col-y'], name);
    }

    // O que o escritório retira do próprio acervo não volta (REV40B-OBS-08).
    await people.titular.save(without('col-x'));
    assert.equal((await (await context.post('/api/system/rebuild-runtime', {})).json()).consolidated, 0);
    assert.deepEqual(ids((await people.titular.state()).state.processes), ['col-y']);
    assert.deepEqual(await derived(people.titular), ['col-y']);
  } finally {
    await context.end();
  }
});

test('REV40C-OBS-02: sai da cópia derivada só o que era do mesmo acervo e do mesmo dono', () => {
  const office = { id: 'proc:eproc:x', number: X, scope: 'office' };
  const ana = { id: 'proc:eproc:x', number: X, scope: 'private', privateOwnerUserId: 'ana' };
  const bia = { ...ana, privateOwnerUserId: 'bia' };
  const runtime = { processes: [office, ana, bia, { id: 'y', number: Y }], contacts: [] };
  const left = previous => { const removed = removedFromAcervo({ processes: [previous] }, { processes: [] }); return withoutRemoved(runtime, removed, { processes: [previous] }).processes; };
  // Mesmo identificador e mesmo número, como nos processos do eproc, com três donos.
  assert.deepEqual(left(ana), [office, bia, runtime.processes[3]]);
  assert.deepEqual(left(office), [ana, bia, runtime.processes[3]]);
  assert.deepEqual(left({ ...ana, id: 'outro-id' }), [office, bia, runtime.processes[3]], 'o número identifica dentro do mesmo acervo');

  // Cópia sem escopo: quem diz de quem ela é são as publicações, como na leitura do estado.
  const term = { id: 'termo-ana', type: 'oab', active: true, scope: 'private', privateOwnerUserId: 'ana' };
  const previous = { terms: [term], processes: [ana], intimations: [{ id: 'pub', process: X, monitoredTermIds: ['termo-ana'], scope: 'private', privateOwnerUserId: 'ana' }] };
  const unscoped = { id: 'proc-djen', number: X, source: 'DJEN' };
  assert.deepEqual(withoutRemoved({ processes: [unscoped] }, removedFromAcervo(previous, { ...previous, processes: [] }), previous).processes, []);

  // Processo que continua no acervo com outro id não foi retirado; o que ficou só no acervo de outro, sim.
  assert.equal(removedFromAcervo({ processes: [ana] }, { processes: [{ ...ana, id: 'novo' }] }).size, 0);
  assert.equal(removedFromAcervo({ processes: [{ ...ana, id: 'a' }] }, { processes: [office] }).size, 1);
  assert.deepEqual(runtimeFromAcervo({ processes: [ana] }, { processes: [office, ana] }).processes, [office, ana]);
});

test('REV40C-OBS-03: duas recriações e uma coleta ao mesmo tempo somam exatamente o que foi guardado', async () => {
  const context = await office({ env });
  const ingest = ingestOf(context);
  const contacts = (from, to) => Array.from({ length: to - from }, (_, index) => ({ id: `contato-${from + index}`, name: `Contato Teste ${from + index}`, type: 'pf' }));
  const rebuild = async () => {
    const res = await context.post('/api/system/rebuild-runtime', {});
    const body = await res.json();
    assert.ok([200, 409].includes(res.status), JSON.stringify(body));
    return Number(/(\d+) registros? coletados?/.exec(body.message)?.[1] || 0);
  };
  try {
    let informed = 0;
    for (let round = 0; round < 3; round += 1) {
      const start = round * 24;
      assert.equal((await ingest({ contacts: contacts(start, start + 20) })).status, 200);
      const answers = await Promise.all([rebuild(), rebuild(), (async () => {
        for (let index = start + 20; index < start + 24; index += 1) assert.equal((await ingest({ contacts: contacts(index, index + 1) })).status, 200);
        return 0;
      })()]);
      informed += answers.reduce((sum, value) => sum + value, 0);
    }
    informed += await rebuild();
    const { state } = await context.state();
    assert.equal(state.contacts.filter(item => item.id !== 'contato-base').length, 72, 'nenhuma coleta se perdeu');
    assert.equal(informed, 72, 'as respostas somam o que foi guardado');
    const audited = state.audit.filter(entry => /^Dados derivados recriados/.test(entry.action))
      .reduce((sum, entry) => sum + Number(/(\d+) registros? coletados?/.exec(entry.detail)?.[1] || 0), 0);
    assert.equal(audited, 72, 'a auditoria tem os mesmos números');
  } finally {
    await context.end();
  }
});
