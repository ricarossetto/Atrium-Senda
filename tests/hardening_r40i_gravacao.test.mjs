/**
 * Rodada 40I — gravação da tela, com Store e servidor reais: aviso quando o número do processo é recusado
 * (REV40H-OBS-02), edição feita enquanto a gravação corria e publicação cadastrada em processo particular
 * (REV40H-OBS-05).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { clientWasRefused, linkOwnPublication } from '../js/core/client-reconciliation.js';
import { rebaseClientState, rebaseEditsAfterSave } from '../js/core/state-rebase.js';
import { CNJ, OFFICE_CLIENT, RESERVED, officeProcess, own, ownContact, ownProcess, scenario, task } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';

test('REV40H-OBS-02: a tela percebe que o servidor recusou o número do processo e não diz que salvou tudo', async () => {
  await scenario(async ({ context, people, read, write }) => {
    const { associada: dona, gestor } = people;
    for (const field of ['process', 'processNumber']) {
      await write({ processes: [ownProcess(dona.id)], contacts: [ownContact(dona.id)], tasks: [task('t-1'), task('t-2')] });
      const tab = await openTab(dona, context.url);
      const save = async change => {
        const sent = tab.store.upsert('tasks', { ...tab.find('tasks', 't-1'), ...change });
        const copy = { ...sent };
        const refused = await tab.flush();
        return { refused, warned: refused.includes('tasks') && clientWasRefused(tab.store.state.tasks, copy) };
      };
      // Só o número, sem escolher nada na lista: o vínculo esconderia a tarefa da equipe.
      assert.deepEqual(await save({ title: 'Título novo', [field]: CNJ }), { refused: ['tasks'], warned: true }, field);
      const saved = (await read()).tasks.find(item => item.id === 't-1');
      assert.deepEqual([saved.title, saved[field] || '', saved.scope], ['Título novo', '', 'office'], 'o resto da gravação vale');
      assert.equal(tab.find('tasks', 't-1')[field] || '', '', 'a tela mostra o que ficou gravado');
      assert.equal((await gestor.state()).state.tasks.length, 2, 'a equipe continua com a tarefa');
      // Número que a pessoa pode usar é gravado sem aviso.
      assert.deepEqual(await save({ [field]: '5000000-00.2099.8.21.0002' }), { refused: [], warned: false }, field);
      // A recusa em outra tarefa não vira aviso desta.
      tab.find('tasks', 't-2')[field] = CNJ;
      assert.deepEqual(await save({ title: 'Outro título' }), { refused: ['tasks'], warned: false }, field);
    }
  });
  const sent = { id: 't', client: '', process: CNJ, scope: 'office' };
  assert.equal(clientWasRefused([{ id: 't', client: '', scope: 'office' }], sent), true);
  assert.equal(clientWasRefused([{ id: 't', client: '', process: CNJ.replace(/\D/g, ''), scope: 'office' }], sent), false, 'pontuação não é recusa');
  assert.equal(clientWasRefused([{ id: 't', client: '', scope: 'office' }], { ...sent, process: 'Administrativo' }), false);
});

test('REV40H-OBS-05: o que a pessoa editou enquanto a gravação corria continua na tela depois de uma recusa', async () => {
  await scenario(async ({ context, people, read, write }) => {
    const { associada: dona } = people;
    await write({ processes: [ownProcess(dona.id), officeProcess], contacts: [ownContact(dona.id)], tasks: [task('t-1', { process: CNJ }), task('t-2'), task('t-3')] });
    const tab = await openTab(dona, context.url);
    const { secureFetch } = globalThis.KellerAuth;
    let edits = 1;
    globalThis.KellerAuth.secureFetch = async (route, options) => {
      const response = await secureFetch(route, options);
      if (options?.method === 'POST' && edits > 0) {
        edits -= 1;
        // A resposta ainda não chegou à tela.
        tab.find('tasks', 't-1').title = 'Título editado na tarefa recusada';
        tab.find('tasks', 't-2').title = 'Editada durante a gravação';
        tab.store.state.tasks = [task('t-4'), ...tab.store.state.tasks.filter(item => item.id !== 't-3')];
      }
      return response;
    };
    tab.find('tasks', 't-1').client = RESERVED;
    assert.deepEqual(await tab.flush(), ['tasks']);
    const onScreen = () => tab.store.state.tasks.map(item => [item.id, item.title, item.client]).sort();
    const expected = [['t-1', 'Título editado na tarefa recusada', ''], ['t-2', 'Editada durante a gravação', ''], ['t-4', 'Tarefa t-4', '']];
    assert.deepEqual(onScreen(), expected);
    assert.deepEqual(await tab.flush(), []);
    assert.deepEqual((await read()).tasks.map(item => [item.id, item.title, item.client]).sort(), expected, 'a próxima gravação leva o que foi editado');
  });
});

test('REV40H-OBS-05: a reaplicação separa os acervos com o mesmo id e mantém o que foi digitado depois do envio', () => {
  const office = task('mesma', { title: 'Escritório' });
  const particular = task('mesma', { title: 'Particular', client: RESERVED, ...own('dona') });
  for (const order of [list => list, list => list.toReversed()]) {
    const base = order([office, particular]);
    const mine = order([office, { ...particular, title: 'Particular editada' }]);
    const theirs = [{ ...office, title: 'Escritório no servidor' }, particular];
    const merged = rebaseEditsAfterSave({ base, mine, theirs });
    assert.deepEqual(merged.map(item => [item.scope, item.title, item.client]), [['office', 'Escritório no servidor', ''], ['private', 'Particular editada', RESERVED]]);
    const conflict = rebaseClientState({ base: { tasks: base }, mine: { tasks: mine }, theirs: { tasks: theirs } });
    assert.deepEqual([conflict.state.tasks, conflict.conflicts], [merged, []], 'a gravação repetida depois de um conflito usa a mesma regra');
  }
  const typedAgain = rebaseEditsAfterSave({ base: [task('t', { client: RESERVED })], mine: [task('t', { client: OFFICE_CLIENT })], theirs: [task('t')] });
  assert.equal(typedAgain[0].client, OFFICE_CLIENT);
  assert.deepEqual(rebaseEditsAfterSave({ base: { users: [1] }, mine: { users: [1] }, theirs: { users: [] } }), { users: [] });
});

test('REV40H-OBS-05: a publicação cadastrada em processo só particular recebe o cliente e continua da pessoa', async () => {
  await scenario(async ({ context, people, read, write }) => {
    const { associada: dona, gestor } = people;
    await write({ processes: [ownProcess(dona.id)], contacts: [ownContact(dona.id)] });
    const tab = await openTab(dona, context.url);
    const manual = { id: 'int-manual', title: 'Manual', process: CNJ, client: '', text: 'Texto sintético', source: 'Manual', treatmentStatus: 'untreated' };
    const linked = linkOwnPublication(manual, tab.store.state.processes);
    assert.deepEqual([linked.client, linked.processId, linked.contactId], [RESERVED, 'p-dona', 'c-dona']);
    tab.store.upsert('intimations', linked);
    assert.deepEqual(await tab.flush(), []);
    assert.equal((await dona.state()).state.intimations[0].client, RESERVED);
    assert.equal((await gestor.state()).state.intimations.length, 0);
    // O escritório cadastra o processo depois: a publicação dela não passa a mostrar o nome.
    await gestor.save(state => { state.processes.push({ ...officeProcess, client: OFFICE_CLIENT }); });
    assert.equal(JSON.stringify((await gestor.state()).state).includes(RESERVED), false);
    assert.equal((await read()).processes.length, 2);
  });
  const processes = [ownProcess('dona'), officeProcess];
  const manual = { id: 'int-1', process: CNJ, client: '' };
  assert.equal(linkOwnPublication(manual, processes), manual, 'o escritório tem o processo');
  assert.equal(linkOwnPublication({ ...manual, client: 'Outro Cliente' }, [processes[0]]).processId, undefined, 'o que a pessoa informou fica');
  assert.equal(linkOwnPublication(manual, [{ ...processes[0], client: '' }]), manual);
});
