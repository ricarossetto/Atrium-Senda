/**
 * Rodada 40I — a mesma publicação nos dois acervos, com `id` repetido, pela rota e em `shadow` e `enforced`
 * (REV40H-OBS-03).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyChangedIntimations } from '../lib/http/state-routes.mjs';
import { own, publication, scenario } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';

test('REV40H-OBS-03: publicação com o mesmo id nos dois acervos é alterada sem perder a mudança nem ganhar cópia', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { titular, gestor } = people;
    const pair = [publication('mesma', { title: 'Do escritório' }), publication('mesma', { title: 'Particular', ...own(titular.id) }), publication('outra', { title: 'Outra' })];
    const titles = list => list.map(item => `${item.scope === 'private' ? 'particular' : 'escritório'}: ${item.title}`).sort();
    await inBothModes(async mode => {
      for (const order of [[0, 1, 2], [1, 0, 2]]) {
        const label = `${mode}, ${order[0] ? 'particular' : 'escritório'} primeiro`;
        await write({ intimations: order.map(index => pair[index]) });
        const tab = await openTab(titular, context.url);
        let office = 'Do escritório';
        let particular = 'Particular';
        for (let round = 1; round <= 4; round += 1) {
          if (round !== 3) tab.find('intimations', 'mesma').title = office = `Escritório ${round}`;
          if (round >= 3) tab.find('intimations', 'mesma', 'private').title = particular = `Particular ${round}`;
          assert.deepEqual(tab.store.changedIntimations().map(item => item.title).sort(), [round !== 3 && office, round >= 3 && particular].filter(Boolean).sort(), `${label}: vai só o que mudou`);
          assert.deepEqual(await tab.flush(), []);
          const expected = [`escritório: ${office}`, 'escritório: Outra', `particular: ${particular}`].sort();
          assert.deepEqual(titles((await read()).intimations), expected, `${label}, gravação ${round}`);
          const { state } = await gestor.state();
          assert.deepEqual(titles(state.intimations), expected.filter(item => !item.startsWith('particular')), `${label}: a equipe vê uma só, gravação ${round}`);
        }
      }
      // As cópias que a versão anterior deixou no acervo saem quando a publicação é alterada; as outras não mudam.
      await write({ intimations: [pair[0], { ...pair[0], title: 'Cópia' }, { ...pair[0], title: 'Outra cópia' }, pair[1], pair[2]] });
      const tab = await openTab(titular, context.url);
      tab.find('intimations', 'mesma').title = 'Corrigida';
      await tab.flush();
      assert.deepEqual(titles((await read()).intimations), ['escritório: Corrigida', 'escritório: Outra', 'particular: Particular'], mode);
    });
  });
});

test('REV40H-OBS-03: a lista recomposta mantém a ordem, a publicação nova na frente e o acervo de cada uma', () => {
  const office = publication('mesma', { title: 'Escritório' });
  const particular = publication('mesma', { title: 'Particular', ...own('dona') });
  const other = publication('outra');
  const titles = list => list.map(item => item.title);
  for (const visible of [[office, particular, other], [particular, office, other]]) {
    const before = structuredClone(visible);
    assert.deepEqual(titles(applyChangedIntimations(visible, [{ ...office, title: 'A' }, { ...particular, title: 'B' }])), visible.map(item => (item === office ? 'A' : item === particular ? 'B' : 'Intimação')));
    // Aba da versão anterior: envia também a que não mudou.
    assert.deepEqual(titles(applyChangedIntimations(visible, [office, { ...particular, title: 'B' }])), visible.map(item => (item === office ? 'Escritório' : item === particular ? 'B' : 'Intimação')));
    assert.deepEqual(visible, before, 'o acervo recebido não muda');
  }
  // Sem escopo no envio, vale a única publicação que tem o id.
  const { scope, privateOwnerUserId, ...unscoped } = { ...particular, title: 'Sem escopo' };
  assert.deepEqual(titles(applyChangedIntimations([particular, other], [unscoped])), ['Sem escopo', 'Intimação']);
  assert.deepEqual(applyChangedIntimations([other], [publication('nova'), publication('nova', { title: 'Última' }), null, [], { title: 'sem id' }]).map(item => [item.id, item.title]), [['nova', 'Última'], ['outra', 'Intimação']]);
  assert.deepEqual(applyChangedIntimations(null, []), []);
  // Registro sem id que já estava no acervo continua.
  assert.equal(applyChangedIntimations([{ title: 'legado' }, { title: 'legado' }], [office]).length, 3);
});
