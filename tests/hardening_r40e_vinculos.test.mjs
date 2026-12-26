/**
 * Rodada 40E — REV40D-OBS-03: excluir o processo particular desfaz só os vínculos dele. Tarefa, compromisso
 * e contato do escritório com o mesmo número continuam ligados ao processo do escritório, e vice-versa.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { unlinkProcessReferences } from '../js/features/processes.js';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';
import { digits, screenOf } from './r40e-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const OTHER = '5001111-10.2099.8.21.0001';
const mine = { scope: 'private', privateOwnerUserId: 'dona' };
const officeProcess = { id: 'p-escritorio', number: CNJ, scope: 'office' };
const ownProcess = { id: 'p-dona', number: CNJ, ...mine };
const LISTS = ['tasks', 'agenda', 'documents', 'financialEntries', 'intimations'];
const field = name => (name === 'financialEntries' ? 'processNumber' : 'process');

/** Um registro de cada tipo por forma de vínculo, no acervo pedido. */
const linked = (prefix, processId, scope) => Object.fromEntries(LISTS.map(name => [name, [
  { id: `${prefix}-${name}-numero`, [field(name)]: CNJ, deadline: '2026-12-30', ...scope },
  { id: `${prefix}-${name}-id`, processId, [field(name)]: CNJ, ...scope },
  { id: `${prefix}-${name}-dono`, ownerType: 'process', ownerId: processId, ...scope },
  { id: `${prefix}-${name}-outro`, [field(name)]: OTHER, ...scope }
]]));
const joined = (...parts) => Object.fromEntries(LISTS.map(name => [name, parts.flatMap(part => part[name])]));
const withPrefix = (state, prefix) => Object.fromEntries(LISTS.map(name => [name, state[name].filter(record => record.id.startsWith(prefix))]));
const contact = (id, numbers, scope = { scope: 'office' }) => ({ id, name: `Contato ${id}`, relatedProcessNumbers: numbers, ...scope });
const numbersOf = state => Object.fromEntries(state.contacts.map(item => [item.id, item.relatedProcessNumbers]));

function assertUnlinked(state, prefix, message) {
  for (const name of LISTS) {
    const by = suffix => state[name].find(record => record.id === `${prefix}-${name}-${suffix}`);
    assert.deepEqual([by('numero')[field(name)], by('numero').unlinkedProcessNumber], ['', CNJ], `${name}, pelo número: ${message}`);
    assert.deepEqual([by('id').processId, by('id')[field(name)]], [undefined, ''], `${name}, pelo identificador: ${message}`);
    assert.deepEqual([by('dono').ownerType, by('dono').ownerId], [undefined, undefined], `${name}, pelo dono: ${message}`);
    assert.equal(by('outro')[field(name)], OTHER);
  }
  assert.equal(state.tasks[0].deadline, '2026-12-30', 'a data não muda');
}

test('REV40D-OBS-03: cada exclusão desfaz só os vínculos do próprio acervo, nas duas ordens', () => {
  const office = linked('escritorio', 'p-escritorio', { scope: 'office' });
  const unscoped = linked('antigo', 'p-escritorio', {});
  const own = linked('dona', 'p-dona', mine);
  const contacts = [contact('c-escritorio', [CNJ, OTHER]), contact('c-so', [CNJ]), contact('c-antigo', [CNJ], {}), contact('c-dona', [CNJ, OTHER], mine)];
  const start = () => structuredClone({ processes: [ownProcess, officeProcess], ...joined(office, unscoped, own), contacts });
  const remove = (state, item) => { state.processes = state.processes.filter(process => process.id !== item.id); unlinkProcessReferences(state, item); };

  let state = start();
  remove(state, ownProcess);
  assertUnlinked(state, 'dona', 'particular excluído');
  assert.deepEqual([withPrefix(state, 'escritorio'), withPrefix(state, 'antigo')], [office, unscoped], 'nada do escritório muda, nem o registro antigo sem escopo');
  assert.deepEqual(numbersOf(state), { 'c-escritorio': [CNJ, OTHER], 'c-so': [CNJ], 'c-antigo': [CNJ], 'c-dona': [OTHER] });
  remove(state, officeProcess);
  assertUnlinked(state, 'escritorio', 'depois, o do escritório');
  assertUnlinked(state, 'antigo', 'depois, o do escritório');
  assert.deepEqual(numbersOf(state), { 'c-escritorio': [OTHER], 'c-so': [], 'c-antigo': [], 'c-dona': [OTHER] });

  state = start();
  remove(state, officeProcess);
  assertUnlinked(state, 'escritorio', 'escritório excluído primeiro');
  assert.deepEqual(withPrefix(state, 'dona'), own, 'os vínculos particulares continuam');
  assert.deepEqual(numbersOf(state)['c-dona'], [CNJ, OTHER]);
  remove(state, ownProcess);
  assertUnlinked(state, 'dona', 'depois, o particular');
});

test('REV40D-OBS-03: registro sem escopo, processo de colega e vínculo com outro identificador', () => {
  const unlink = (item, extra) => { const state = structuredClone({ processes: [], tasks: [], contacts: [], ...extra }); unlinkProcessReferences(state, item); return state; };
  const task = extra => ({ id: 't', process: CNJ, ...extra });
  // Só o particular tem o número: a tarefa recém-criada, ainda sem escopo, é dele.
  assert.equal(unlink(ownProcess, { tasks: [task()] }).tasks[0].process, '');
  // Do escritório, sem o processo dele à vista (acesso por processo): a tarefa não é do particular.
  assert.equal(unlink(ownProcess, { tasks: [task({ scope: 'office' })] }).tasks[0].process, CNJ);
  assert.deepEqual(numbersOf(unlink(ownProcess, { contacts: [contact('c', [CNJ])] })), { c: [CNJ] });
  assert.deepEqual(numbersOf(unlink(ownProcess, { contacts: [contact('c', [OTHER, CNJ])] })), { c: [OTHER] }, 'o número particular não fica no contato do escritório');
  // Particular da mesma pessoa sobre processo que só o escritório tem.
  assert.equal(unlink(officeProcess, { tasks: [task(mine)] }).tasks[0].process, '');
  // Particular de outra pessoa nunca é alcançado.
  const colleague = { scope: 'private', privateOwnerUserId: 'colega' };
  assert.equal(unlink(ownProcess, { tasks: [task(colleague)] }).tasks[0].process, CNJ);
  // Ligada pelo identificador a outro cadastro que continua no acervo.
  assert.deepEqual(unlink(ownProcess, { processes: [{ id: 'p-2', number: CNJ, ...mine }], tasks: [task({ processId: 'p-2', ...mine })] }).tasks, [task({ processId: 'p-2', ...mine })]);
  // Processo sem escopo gravado é do escritório.
  assert.equal(unlink({ id: 'p', number: CNJ }, { tasks: [task({ scope: 'office' })] }).tasks[0].process, '');
});

test('REV40D-OBS-03: pela tela e pelas rotas, os colegas continuam com os vínculos depois de a dona excluir o particular', async () => {
  const { context, people } = await officeWithMembers(['associada', 'estagiario'], { env: offlineEnv() });
  try {
    const { titular, associada, estagiario } = people;
    await titular.save(state => {
      state.processes.push({ ...officeProcess, client: 'Cliente Teste', source: 'Cadastro manual' });
      state.tasks.push({ id: 't-numero', title: 'Prazo sintético', process: CNJ, deadline: '2026-12-30', status: 'a_fazer' }, { id: 't-id', title: 'Tarefa sintética', process: CNJ, processId: officeProcess.id, status: 'a_fazer' });
      state.agenda.push({ id: 'a-numero', title: 'Compromisso sintético', process: CNJ, date: '2026-12-30' });
      state.contacts.push({ id: 'c-escritorio', name: 'Contato Sintético', type: 'pf', relatedProcessNumbers: [CNJ] });
    });
    await associada.save(state => {
      state.processes.push({ id: 'p-dona', number: CNJ, client: 'Cliente Reservado', source: 'Cadastro manual', scope: 'private', privateOwnerUserId: associada.id });
      state.tasks.push({ id: 't-dona', title: 'Tarefa particular', process: CNJ, processId: 'p-dona', status: 'a_fazer', scope: 'private', privateOwnerUserId: associada.id });
    });
    const links = async person => {
      const { state } = await person.state();
      return { tasks: state.tasks.filter(item => item.id !== 't-dona').map(item => [item.id, item.process, item.processId || '']).sort(), agenda: state.agenda.map(item => item.process), contact: state.contacts.find(item => item.id === 'c-escritorio').relatedProcessNumbers };
    };
    const whole = { tasks: [['t-id', CNJ, officeProcess.id], ['t-numero', CNJ, '']], agenda: [CNJ], contact: [CNJ] };
    assert.deepEqual(await links(estagiario), whole);
    await (await screenOf(associada)).remove(CNJ, 'private');
    for (const person of [titular, associada, estagiario]) assert.deepEqual(await links(person), whole, person.name);
    const { state } = await associada.state();
    assert.deepEqual(state.processes.filter(item => digits(item.number) === digits(CNJ)).map(item => item.id), [officeProcess.id]);
    const own = state.tasks.find(item => item.id === 't-dona');
    assert.deepEqual([own.process, own.processId, own.unlinkedProcessNumber, own.scope], ['', undefined, CNJ, 'private'], 'a tarefa particular foi desvinculada e continua particular');

    await (await screenOf(titular)).remove(CNJ, 'office');
    assert.deepEqual(await links(estagiario), { tasks: [['t-id', '', ''], ['t-numero', '', '']], agenda: [''], contact: [] });
  } finally {
    await context.end();
  }
});
