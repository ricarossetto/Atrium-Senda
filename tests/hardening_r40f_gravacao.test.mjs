/**
 * Rodada 40F — REV40E-OBS-04: dados antigos com o mesmo identificador externo do DataJud no cadastro do
 * escritório e no particular. A gravação de quem não vê o particular não apaga o do escritório, não revela o
 * particular e não cria outro registro.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { filterPrivateScopeState, mergePrivateScopeState, mergeVisibleClientState } from '../lib/office/access-control.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const EXTERNAL = `datajud-cnj:process:${CNJ}`;
const TASK = `task:datajud:${CNJ}:85`;
const mine = owner => ({ scope: 'private', privateOwnerUserId: owner });
const officeRecords = { processes: { id: 'p-escritorio', externalId: EXTERNAL, number: CNJ, client: 'Empresa Escritório Teste', scope: 'office' }, tasks: { id: 't-escritorio', externalId: TASK, title: 'Tarefa do escritório', process: CNJ, status: 'a_fazer', scope: 'office' }, contacts: { id: 'c-escritorio', externalId: 'datajud:party:1', name: 'Empresa Escritório Teste', contactRole: 'cliente', scope: 'office' } };
const ownRecords = owner => ({ processes: { id: 'p-dona', externalId: EXTERNAL, number: CNJ, client: RESERVED, ...mine(owner) }, tasks: { id: 't-dona', externalId: TASK, title: `Tarefa de ${RESERVED}`, process: CNJ, status: 'a_fazer', ...mine(owner) }, contacts: { id: 'c-dona', externalId: 'datajud:party:1', name: RESERVED, contactRole: 'cliente', ...mine(owner) } });
const MANAGER = { id: 'titular', role: 'master_admin', permissions: ['office.manage', 'processes.read_all', 'processes.create'], officePermissions: ['office.manage', 'processes.read_all', 'processes.create'] };
const NAMES = ['processes', 'tasks', 'contacts'];
const ids = state => Object.fromEntries(NAMES.map(name => [name, state[name].map(item => item.id).filter(id => id !== 'contato-base').sort()]));
const ALL = { processes: ['p-dona', 'p-escritorio'], tasks: ['t-dona', 't-escritorio'], contacts: ['c-dona', 'c-escritorio'] };
const ONLY_OFFICE = { processes: ['p-escritorio'], tasks: ['t-escritorio'], contacts: ['c-escritorio'] };

test('REV40E-OBS-04: nas duas ordens e nos dois modos de acesso, a gravação mantém os dois cadastros', () => {
  const office = officeRecords; const own = ownRecords('dona');
  const user = MANAGER;
  for (const pair of [[office, own], [own, office]]) {
    const current = { terms: [], ...Object.fromEntries(NAMES.map(name => [name, pair.map(group => structuredClone(group[name]))])) };
    for (const merge of [mergePrivateScopeState, mergeVisibleClientState]) {
      const read = filterPrivateScopeState(structuredClone(current), user);
      assert.deepEqual(ids(read), ONLY_OFFICE);
      read.tasks[0].description = 'Anotação sintética';
      const next = merge(current, read, user, { allowPrivateCreation: true });
      assert.deepEqual(ids(next), ALL, merge.name);
      assert.equal(next.tasks.find(item => item.id === 't-escritorio').description, 'Anotação sintética');
      for (const name of NAMES) assert.deepEqual(next[name].map(item => item.scope).sort(), ['office', 'private'], `${merge.name}: ${name}`);

      // Reenviar o registro que não se vê, ou plantar outro com o mesmo id, continua sem efeito.
      const planted = filterPrivateScopeState(structuredClone(current), user);
      planted.tasks.push({ ...own.tasks, title: 'Trocado', scope: 'office' });
      const kept = merge(current, planted, user, { allowPrivateCreation: true });
      assert.deepEqual([ids(kept), kept.tasks.find(item => item.id === 't-dona').title], [ALL, `Tarefa de ${RESERVED}`], merge.name);

      // O que a pessoa excluiu do escritório continua excluído.
      const emptied = { ...filterPrivateScopeState(structuredClone(current), user), tasks: [] };
      assert.deepEqual(merge(current, emptied, user).tasks.map(item => item.id), ['t-dona'], merge.name);
    }
  }
});

test('REV40E-OBS-04: o mesmo id nos dois acervos também não apaga nem troca o dono do cadastro do escritório', () => {
  const user = MANAGER;
  const pair = [{ ...officeRecords.processes, id: EXTERNAL }, { ...ownRecords('dona').processes, id: EXTERNAL }];
  for (const processes of [pair, pair.toReversed()]) {
    const current = { terms: [], tasks: [], contacts: [], processes: structuredClone(processes) };
    for (const merge of [mergePrivateScopeState, mergeVisibleClientState]) {
      const next = merge(current, { terms: [], tasks: [], contacts: [], processes: [{ ...pair[0], court: 'Vara Teste' }] }, user);
      assert.deepEqual(next.processes.map(item => [item.scope, item.privateOwnerUserId, item.client, item.court]).sort(), [['office', undefined, 'Empresa Escritório Teste', 'Vara Teste'], ['private', 'dona', RESERVED, undefined]], merge.name);
    }
  }
});

test('REV40E-OBS-04: o identificador externo repetido no mesmo acervo oculto não cria registro', () => {
  const user = { id: 'associada', role: 'user', permissions: [], officePermissions: [] };
  const hidden = { ...officeRecords.processes, responsibleUserIds: ['outra'], assignmentStatus: 'assigned' };
  const current = { terms: [], tasks: [], contacts: [], processes: [hidden] };
  const next = mergeVisibleClientState(current, { terms: [], tasks: [], contacts: [], processes: [{ ...hidden, id: 'outro-id' }] }, { ...user, permissions: ['processes.create'], officePermissions: ['processes.create'] }, {});
  assert.deepEqual(next.processes.map(item => item.id), ['p-escritorio']);
});

test('REV40E-OBS-04: pelas rotas, titular e estagiário gravam dados antigos sem apagar nem revelar nada', async () => {
  const { context, people } = await officeWithMembers(['associada', 'estagiario']);
  try {
    const { titular, associada: dona, estagiario } = people;
    const add = records => state => { for (const name of NAMES) state[name].push(structuredClone(records[name])); };
    await titular.save(add(officeRecords));
    await dona.save(add(ownRecords(dona.id)));
    assert.deepEqual(ids((await dona.state()).state), ALL);
    for (const inverted of [false, true]) {
      if (inverted) await dona.save(state => { for (const name of NAMES) state[name].reverse(); });
      for (const person of [titular, estagiario, titular]) {
        const label = `${person.name}, ${inverted ? 'invertida' : 'normal'}`;
        const answer = await person.save(state => { state.tasks[0].description = `Anotação de ${label}`; });
        assert.equal(JSON.stringify(answer).includes(RESERVED), false, label);
        for (const reader of [titular, estagiario]) {
          const { state } = await reader.state();
          assert.deepEqual(ids(state), ONLY_OFFICE, `${reader.name} depois de ${label}`);
          assert.equal(state.tasks[0].description, `Anotação de ${label}`);
          assert.equal(JSON.stringify(state).includes(RESERVED), false, label);
        }
        const { state } = await dona.state();
        assert.deepEqual(ids(state), ALL, `a dona depois de ${label}`);
        assert.equal(state.processes.find(item => item.id === 'p-dona').client, RESERVED);
      }
    }
  } finally {
    await context.end();
  }
});
