/**
 * Rodada 40F — REV40E-OBS-05: quem administra e já tem um item particular do mesmo número consegue impedir a
 * descoberta do processo do escritório que só está nos dados derivados. Sem processo do escritório, nada muda.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeSuppressions } from '../lib/office/process-suppressions.mjs';
import { digits, KEY, OFFICE_TERM, officeWithSources, privateTerm, screenOf } from './r40e-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const cnj = digits(CNJ);
const listOf = async person => (await person.state()).state.settings[KEY] || [];
const shown = list => list.map(item => `${item.scope}:${item.cnj}`).sort();

test('REV40E-OBS-05: decisão por gravação, com e sem item particular, no acervo e só nos derivados', () => {
  const mine = { scope: 'private', privateOwnerUserId: 'eu' };
  const ownItem = extra => ({ id: 'meu', cnj, deletedAt: '2026-12-10T10:00:05.000Z', ...mine, ...extra });
  const officeProcess = { id: 'e', number: CNJ, scope: 'office' };
  const save = ({ list = [], processes = [], next = [], request = {}, derived, canManage }) => {
    const result = mergeSuppressions({ current: { settings: { [KEY]: list }, processes }, nextProcesses: next, submitted: [...list, { cnj, scope: 'office', ...request }], user: { id: 'eu' }, canManage, ...(derived ? { derived } : {}) });
    return [result.list.map(entry => entry.scope).sort(), result.refused, result.unresolved];
  };
  const later = { deletedAt: '2026-12-11T08:00:00.000Z' };
  const derivedOffice = { processes: [officeProcess] };
  for (const item of [ownItem(), ownItem({ requestedAt: '2026-12-10T10:00:00.000Z' })]) {
    // O pedido novo pede para consultar os derivados; com o processo do escritório neles, a administração é atendida.
    assert.deepEqual(save({ list: [item], request: later, canManage: true }), [['private'], false, true]);
    assert.deepEqual(save({ list: [item], request: later, derived: derivedOffice, canManage: true }).slice(0, 2), [['office', 'private'], false]);
    // Quem não administra é recusado, com aviso, como quem não tem item particular.
    assert.deepEqual(save({ list: [item], request: later, derived: derivedOffice, canManage: false }).slice(0, 2), [['private'], true]);
    // Sem processo do escritório nos derivados, o número particular não vira exclusão da equipe.
    for (const derived of [{ processes: [] }, { processes: [{ id: 'd', number: CNJ, ...mine }] }, { processes: [{ id: 'x', number: CNJ, scope: 'private', privateOwnerUserId: 'colega' }] }]) {
      for (const canManage of [true, false]) assert.deepEqual(save({ list: [item], request: later, derived, canManage }).slice(0, 2), [['private'], false]);
    }
    // A mesma aba salvando de novo repete a data do pedido que criou o item, mesmo com o processo nos derivados.
    for (const request of [{ deletedAt: '2026-12-10T10:00:00.000Z' }, {}]) {
      for (const canManage of [true, false]) assert.deepEqual(save({ list: [item], request, derived: derivedOffice, canManage }), [['private'], false, false]);
    }
    // Processo do escritório no acervo, retirado nesta gravação: a exclusão vale para qualquer pessoa.
    for (const canManage of [true, false]) assert.deepEqual(save({ list: [item], processes: [officeProcess], request: later, canManage }), [['office', 'private'], false, false]);
  }
  // Com o relógio do computador atrasado, a data do pedido guardada no item evita a confusão.
  assert.deepEqual(save({ list: [ownItem({ requestedAt: '2026-12-10T09:00:00.000Z' })], request: { deletedAt: '2026-12-10T09:30:00.000Z' }, derived: derivedOffice, canManage: true }).slice(0, 2), [['office', 'private'], false]);
  assert.deepEqual(save({ request: later, derived: derivedOffice, canManage: true }).slice(0, 2), [['office'], false]);
  assert.deepEqual(save({ request: later, derived: derivedOffice, canManage: false }).slice(0, 2), [[], true]);
});

test('REV40E-OBS-05: pela tela e pelas rotas, quem administra impede a descoberta do escritório sem perder o item particular', async () => {
  const office = await officeWithSources(['gestor', 'associada', 'estagiario']);
  try {
    const { people, ingest } = office;
    const { titular, gestor, associada, estagiario } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await gestor.save(state => { state.terms.push(privateTerm(gestor.id)); });
    await associada.save(state => { state.terms.push(privateTerm(associada.id, '555444')); });
    for (const person of [gestor, associada]) {
      await person.save(state => { state.processes.push({ id: `p-${person.name}`, number: CNJ, client: 'CLIENTE-RESERVADO', source: 'DJEN/CNJ', scope: 'private', privateOwnerUserId: person.id }); });
      const tab = await screenOf(person);
      await tab.remove(CNJ, 'private');
      assert.deepEqual(shown(await listOf(person)), [`private:${cnj}`], person.name);
    }
    assert.deepEqual(await listOf(titular), []);
    assert.equal(await ingest({ processes: [{ id: 'coleta-1', number: CNJ, source: 'DJEN/CNJ', scope: 'office' }] }), 1);

    // A tela mostra o processo que ainda só está nos dados derivados, e a pessoa o exclui.
    const removeDerived = async person => {
      const tab = await screenOf(person);
      tab.store.state.processes.push({ id: 'coleta-1', number: CNJ, source: 'DJEN/CNJ', scope: 'office' });
      await tab.remove(CNJ, 'office');
      return tab;
    };
    const refused = await removeDerived(associada);
    assert.ok(refused.store.lastFlush.discardedCollections.includes('settings'), 'quem não administra recebe a recusa');
    assert.deepEqual([shown(await listOf(associada)), await listOf(titular)], [[`private:${cnj}`], []]);

    const tab = await removeDerived(gestor);
    assert.deepEqual(shown(await listOf(gestor)), [`office:${cnj}`, `private:${cnj}`]);
    const before = await listOf(gestor);
    assert.equal(await tab.store.flush(), true);
    assert.deepEqual(await listOf(gestor), before, 'salvar de novo não repete nem troca os itens');
    for (const person of [titular, estagiario]) {
      const list = await listOf(person);
      assert.deepEqual(shown(list), [`office:${cnj}`], `${person.name} vê só o item do escritório`);
      assert.equal(JSON.stringify(list).includes(gestor.id), false);
    }
    assert.equal(await ingest({ processes: [{ id: 'coleta-2', number: CNJ, source: 'DJEN/CNJ', scope: 'office' }] }), 0, 'o escritório não descobre mais o processo');
  } finally {
    await office.end();
  }
});
