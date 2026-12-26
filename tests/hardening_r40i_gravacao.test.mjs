/**
 * Rodada 40I — gravação da tela, com Store e servidor reais: aviso quando o número do processo é recusado
 * (REV40H-OBS-02).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { clientWasRefused } from '../js/core/client-reconciliation.js';
import { CNJ, ownContact, ownProcess, scenario, task } from './r40i-office.mjs';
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
