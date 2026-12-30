/**
 * Rodada 40F — REV40E-OBS-01: o contexto da busca sai do processo do mesmo acervo do registro. O número
 * que também é particular de alguém não leva o cliente dessa pessoa para a equipe, em qualquer ordem da lista.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSearchEntries, SEARCH_INDEX_VERSION, SearchIndex } from '../lib/search-index.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Cliente do Escritório';
const mine = owner => ({ scope: 'private', privateOwnerUserId: owner });
const officeProcess = { id: 'p-escritorio', number: CNJ, client: OFFICE_CLIENT, court: 'Vara Teste', scope: 'office' };
const ownProcess = owner => ({ id: `p-${owner}`, number: CNJ, client: `${RESERVED} ${owner}`, court: 'Vara Teste', ...mine(owner) });
const records = owners => ({
  tasks: [{ id: 't-escritorio', title: 'Tarefa do escritório', process: CNJ, scope: 'office' }, ...owners.map(owner => ({ id: `t-${owner}`, title: 'Tarefa particular', process: CNJ, ...mine(owner) }))],
  agenda: [{ id: 'a-escritorio', title: 'Compromisso do escritório', process: CNJ, scope: 'office' }, ...owners.map(owner => ({ id: `a-${owner}`, title: 'Compromisso particular', process: CNJ, ...mine(owner) }))],
  intimations: [{ id: 'i-escritorio', title: 'Publicação do escritório', process: CNJ, scope: 'office', workNotes: [{ id: 'n', text: 'Nota sintética' }] }],
  documents: [{ id: 'd-escritorio', name: 'Documento do escritório', ownerType: 'process', ownerId: 'p-escritorio', scope: 'office' }]
});
const permutations = list => (list.length < 2 ? [list] : list.flatMap((item, index) => permutations(list.toSpliced(index, 1)).map(rest => [item, ...rest])));
const textOf = (entries, id) => JSON.stringify(entries.filter(entry => entry.id === id));

test('REV40E-OBS-01: em qualquer ordem, cada registro leva o cliente do processo do próprio acervo', async () => {
  for (const processes of permutations([officeProcess, ownProcess('dona'), ownProcess('colega')])) {
    const order = processes.map(item => item.id).join(', ');
    const entries = await buildSearchEntries({ ...records(['dona', 'colega']), processes });
    for (const id of ['t-escritorio', 'a-escritorio', 'i-escritorio', 'd-escritorio']) {
      assert.match(textOf(entries, id), new RegExp(OFFICE_CLIENT), `${id}: ${order}`);
      assert.equal(textOf(entries, id).includes(RESERVED), false, `${id}: ${order}`);
    }
    for (const owner of ['dona', 'colega']) {
      for (const id of [`t-${owner}`, `a-${owner}`]) {
        assert.match(textOf(entries, id), new RegExp(`${RESERVED} ${owner}`), `${id}: ${order}`);
        assert.equal(textOf(entries, id).includes(OFFICE_CLIENT) || textOf(entries, id).includes(`${RESERVED} ${owner === 'dona' ? 'colega' : 'dona'}`), false, `${id}: ${order}`);
      }
    }
  }
});

test('REV40E-OBS-01: sem processo do escritório, vínculo antigo errado, processo superado e registro sem escopo', async () => {
  const client = async state => textOf(await buildSearchEntries({ tasks: [{ id: 't', title: 'Tarefa', process: CNJ, ...state.task }], documents: state.documents, contacts: state.contacts, processes: state.processes }), state.id || 't');
  // Só o particular existe: nem assim o nome entra no registro do escritório.
  assert.equal((await client({ processes: [ownProcess('dona')] })).includes(RESERVED), false);
  // Tarefa do escritório que uma versão anterior ligou ao processo particular volta ao do escritório pelo número.
  const wrong = await client({ processes: [ownProcess('dona'), officeProcess], task: { processId: 'p-dona' } });
  assert.deepEqual([wrong.includes(RESERVED), wrong.includes(OFFICE_CLIENT)], [false, true]);
  // Registro e processo sem escopo gravado são do escritório.
  const { scope: _none, ...unscoped } = officeProcess;
  assert.match(await client({ processes: [ownProcess('dona'), unscoped] }), new RegExp(OFFICE_CLIENT));
  // O processo superado pela captura do escritório não serve de contexto.
  assert.equal((await client({ processes: [{ ...ownProcess('dona'), captureSuppressed: true }], task: mine('dona') })).includes(RESERVED), false);
  // O dono do documento segue a mesma regra, para processo e para contato.
  const contacts = [{ id: 'c-dona', name: RESERVED, ...mine('dona') }];
  for (const link of [{ ownerType: 'process', ownerId: 'p-dona' }, { ownerType: 'contact', ownerId: 'c-dona' }]) {
    const state = { processes: [ownProcess('dona')], contacts, id: 'd' };
    assert.equal((await client({ ...state, documents: [{ id: 'd', name: 'Documento', ...link }] })).includes(RESERVED), false, link.ownerType);
    assert.equal((await client({ ...state, documents: [{ id: 'd', name: 'Documento', ...link, ...mine('dona') }] })).includes(RESERVED), true, link.ownerType);
  }
});

test('REV40E-OBS-01: mudar só o escopo do processo refaz o contexto guardado', async () => {
  assert.ok(SEARCH_INDEX_VERSION >= 18, 'o índice em memória é refeito com a regra nova');
  const index = new SearchIndex();
  const state = { tasks: [{ id: 't', title: 'Tarefa', process: CNJ, scope: 'office' }], processes: [{ ...officeProcess, client: RESERVED }] };
  await index.ensure({ state, revision: 'r1' });
  assert.equal(index.search(RESERVED).some(result => result.entityType === 'task'), true);
  await index.ensure({ state: { ...state, processes: [{ ...state.processes[0], ...mine('dona') }] }, revision: 'r2' });
  assert.equal(index.search(RESERVED).some(result => result.entityType === 'task'), false);
});

test('REV40E-OBS-01: pelas rotas, ninguém além da dona encontra o cliente particular, antes e depois de outra pessoa gravar', async () => {
  const { context, people } = await officeWithMembers(['gestor', 'associada', 'estagiario']);
  try {
    const { titular, gestor, associada: dona, estagiario } = people;
    await titular.save(state => {
      state.processes.push({ ...officeProcess });
      state.tasks.push({ id: 't-escritorio', title: 'Tarefa do escritório', process: CNJ, status: 'a_fazer' });
      state.agenda.push({ id: 'a-escritorio', title: 'Compromisso do escritório', process: CNJ, date: '2099-01-10', time: '10:00' });
    });
    const search = async (person, query) => {
      const res = await person.get(`/api/search?q=${encodeURIComponent(query)}`);
      assert.equal(res.status, 200);
      return (await res.json()).results;
    };
    const check = async moment => {
      for (const person of [titular, gestor, estagiario]) {
        assert.deepEqual(await search(person, RESERVED), [], `${person.name}, ${moment}`);
        const byNumber = JSON.stringify(await search(person, CNJ));
        assert.equal(byNumber.includes(RESERVED), false, `${person.name}, ${moment}`);
        assert.match(byNumber, /t-escritorio/, `${person.name} continua encontrando a tarefa, ${moment}`);
        assert.match(JSON.stringify(await search(person, OFFICE_CLIENT)), /a-escritorio/, `${person.name} encontra pelo cliente do escritório, ${moment}`);
      }
      const own = await search(dona, RESERVED);
      assert.deepEqual([...new Set(own.map(result => result.id))].sort(), ['p-dona', 't-dona'], `a dona encontra o que é dela, ${moment}`);
    };
    // O particular entra depois, no fim da lista: era a posição em que o nome aparecia.
    await dona.save(state => {
      state.processes.push({ ...ownProcess(dona.id), id: 'p-dona', client: RESERVED });
      state.tasks.push({ id: 't-dona', title: 'Tarefa particular', process: CNJ, status: 'a_fazer', ...mine(dona.id) });
    });
    const order = async () => (await dona.state()).state.processes.map(item => item.scope).join(',');
    const first = await order();
    await check('particular no fim da lista');
    // A gravação de outra pessoa leva o registro oculto para o começo.
    await titular.save(state => { state.tasks[0].description = 'Anotação sintética'; });
    const second = await order();
    assert.notEqual(first, second, 'a ordem da lista mudou');
    await check('depois de outra pessoa gravar');
    await dona.save(state => { state.processes.reverse(); });
    await check('depois de a dona inverter a lista');
  } finally {
    await context.end();
  }
});
