/**
 * Rodada 40I — o mesmo processo ou a mesma publicação nos dois acervos, pela rota e em `shadow` e `enforced`:
 * publicação com `id` repetido (REV40H-OBS-03) e aba antiga que exclui o particular na mesma gravação (REV40H-OBS-04).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyChangedIntimations } from '../lib/http/state-routes.mjs';
import { guardClientWrites } from '../lib/office/client-write-guard.mjs';
import { CNJ, OFFICE_CLIENT, RESERVED, officeProcess, own, ownContact, ownProcess, publication, scenario, task } from './r40i-office.mjs';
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

test('REV40H-OBS-04: a aba antiga que exclui o particular na mesma gravação não deixa o nome com a equipe', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { titular: dona, gestor } = people;
    const parts = () => ({
      processes: [ownProcess(dona.id), officeProcess], contacts: [ownContact(dona.id)],
      tasks: [task('t-1', { process: CNJ }), task('t-2', { process: CNJ, processId: 'p-escritorio' }), task('t-3'), task('minha', { process: CNJ, processId: 'p-dona', client: RESERVED, ...own(dona.id) })],
      intimations: [publication('pub-1', { process: CNJ })], agenda: [{ id: 'ag-1', title: 'Reunião', date: '2099-12-20', process: CNJ, client: '', scope: 'office' }]
    });
    await inBothModes(async mode => {
      for (const link of [{}, { processId: 'p-dona' }, { processId: 'p-dona', contactId: 'c-dona', clientContactId: 'c-dona' }]) {
        const label = `${mode}, ${Object.keys(link).join(' e ') || 'só o nome'}`;
        await write(parts());
        const { state, revision } = await dona.state();
        for (const record of [...state.tasks.filter(item => item.scope !== 'private' && (item.process || link.processId)), ...state.intimations, ...state.agenda]) Object.assign(record, { client: RESERVED, ...link });
        if (link.processId) state.tasks.find(item => item.id === 't-3').process = CNJ;
        state.tasks.unshift(task('t-nova', { process: CNJ, client: RESERVED, ...link }));
        state.processes = state.processes.filter(item => item.id !== 'p-dona');
        state.contacts = state.contacts.filter(item => item.id !== 'c-dona');
        const res = await dona.post('/api/state', { state, revision });
        const body = await res.json();
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.deepEqual([...body.discardedCollections].sort(), ['agenda', 'intimations', 'tasks'], label);
        const seen = (await gestor.state()).state;
        assert.equal(JSON.stringify(seen).includes(RESERVED), false, `${label}: a equipe não vê o nome`);
        assert.deepEqual([seen.tasks.map(item => item.id).sort(), seen.intimations.length, seen.agenda.length], [['t-1', 't-2', 't-3', 't-nova'], 1, 1], `${label}: nada some`);
        const saved = await read();
        assert.deepEqual([saved.processes.map(item => item.id), saved.contacts.filter(item => item.id === 'c-dona')], [['p-escritorio'], []], `${label}: a exclusão vale`);
        for (const record of [...saved.tasks.filter(item => item.id !== 'minha'), ...saved.intimations, ...saved.agenda]) assert.deepEqual([record.contactId, record.processId === 'p-dona'], [undefined, false], `${label}: ${record.id}`);
      }

      // Excluir o próprio particular, sem mais nada, não é recusado e não muda o escritório.
      await write(parts());
      const tab = await openTab(dona, context.url);
      const before = (await gestor.state()).state;
      tab.store.state.processes = tab.store.state.processes.filter(item => item.id !== 'p-dona');
      tab.store.state.contacts = tab.store.state.contacts.filter(item => item.id !== 'c-dona');
      assert.deepEqual(await tab.flush(), [], `${mode}: exclusão normal`);
      const after = (await gestor.state()).state;
      for (const name of ['processes', 'tasks', 'intimations', 'agenda', 'contacts']) assert.deepEqual(after[name].map(item => [item.id, item.client, item.process, item.processId, item.contactId]), before[name].map(item => [item.id, item.client, item.process, item.processId, item.contactId]), `${mode}: ${name}`);
      assert.equal((await read()).tasks.find(item => item.id === 'minha').client, RESERVED, 'o registro particular continua dela');
    });
  });
});

test('REV40H-OBS-04: levar o caso para o escritório continua possível, e o processo recusado não serve de prova', () => {
  const dona = { id: 'dona' };
  const base = { processes: [ownProcess('dona'), officeProcess], contacts: [ownContact('dona')], tasks: [task('t-1', { process: CNJ })], intimations: [], agenda: [], leads: [] };
  const guard = edit => { const next = structuredClone(base); edit(next); return guardClientWrites(base, next, dona, { now: '2099-12-01T00:00:00.000Z' }); };
  const withoutOwn = state => { state.processes = state.processes.filter(item => item.id !== 'p-dona'); state.contacts = []; };
  // O escritório passa a ter o cliente no processo dele: a tarefa também recebe.
  const moved = guard(state => { withoutOwn(state); state.processes[0].client = RESERVED; state.tasks[0].client = RESERVED; });
  assert.deepEqual([moved.state.processes[0].client, moved.state.tasks[0].client, moved.refused], [RESERVED, RESERVED, []]);
  // O contato particular no processo do escritório é recusado, com ou sem a exclusão, e o nome não passa à tarefa por ele.
  for (const remove of [withoutOwn, () => {}]) {
    const refused = guard(state => { remove(state); Object.assign(state.processes.find(item => item.id === 'p-escritorio'), { client: RESERVED, contactId: 'c-dona' }); state.tasks[0].client = RESERVED; });
    assert.deepEqual([refused.state.processes.at(-1).client, refused.state.processes.at(-1).contactId, refused.state.tasks[0].client, refused.refused], ['', undefined, '', ['processes', 'tasks']]);
  }
  // O contato do escritório que passa a existir com o mesmo id responde pelo vínculo.
  const office = guard(state => { withoutOwn(state); state.contacts = [{ id: 'c-dona', name: OFFICE_CLIENT, scope: 'office' }]; Object.assign(state.tasks[0], { client: OFFICE_CLIENT, contactId: 'c-dona' }); });
  assert.deepEqual([office.state.tasks[0].contactId, office.refused], ['c-dona', []]);
  // A data de digitado também não vale para o cliente que acabou de ser excluído.
  const typed = guard(state => { withoutOwn(state); state.contacts = [{ id: 'c-esc', name: RESERVED, relatedProcessNumbers: [CNJ], scope: 'office' }]; Object.assign(state.tasks[0], { client: RESERVED, clientTypedAt: 'agora' }); });
  assert.deepEqual([typed.state.tasks[0].client, typed.state.tasks[0].clientTypedAt, typed.refused], [RESERVED, undefined, []]);
  // Outra pessoa não recebe recusa por causa do nome.
  const next = structuredClone(base); next.tasks[0].client = RESERVED;
  assert.deepEqual(guardClientWrites(base, next, { id: 'outra' }).refused, []);
});
