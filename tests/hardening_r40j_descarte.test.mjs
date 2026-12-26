/**
 * Rodada 40J — REV40I-OBS-02: registro novo que o servidor descarta por acesso ou por acervo volta em
 * `discardedCollections`, e o formulário avisa em vez de dizer que salvou. Store e servidor reais.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DISCARDED_RECORD_MESSAGE, REFUSED_CLIENT_MESSAGE, clientWasRefused, linkOwnPublication, markNewClient, recordWasDiscarded, refusalNotice } from '../js/core/client-reconciliation.js';
import { CNJ, OFFICE_CLIENT, RESERVED, officeProcess, own, ownContact, ownProcess, scenario, task } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';

const OWN_CASE = '5007777-12.2099.8.21.0001';
const responsible = person => ({ responsible: `Pessoa Teste ${person.name}`, assigneeUserId: person.id });
const manual = more => ({ title: 'Publicação manual', text: 'Texto sintético', source: 'Manual', treatmentStatus: 'untreated', client: '', ...more });
const appointment = more => ({ title: 'Compromisso novo', date: '2099-03-01', time: '09:00', ...more });

/** Salva como o formulário: grava, audita, envia e pergunta o que avisar. */
async function submit(tab, collection, record) {
  tab.store.upsert(collection, record);
  markNewClient(tab.store.state[collection], record, {}, tab.store.state.processes);
  tab.store.audit('Registro criado', record.title || record.client, { type: ENTITY[collection], id: record.id });
  const sent = { ...record };
  assert.equal(await tab.store.flush(), true, JSON.stringify(tab.store.lastFlush));
  return { discarded: [...tab.store.lastFlush.discardedCollections], notice: refusalNotice(tab.store, collection, sent) };
}
const ENTITY = { tasks: 'task', intimations: 'publication', agenda: 'appointment', leads: 'lead' };
const NOT_SAVED = { saved: false, message: DISCARDED_RECORD_MESSAGE };

test('REV40I-OBS-02: em enforced, o registro descartado é informado, e o que é gravado não gera aviso falso', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: dona, gestor } = people;
    await inBothModes(async mode => {
      const enforced = mode === 'enforced';
      const cases = [
        // [coleção, registro, gravado em enforced?]
        ['tasks', { title: 'Só o número', status: 'triagem', client: '', process: CNJ, ...responsible(dona) }, false],
        ['tasks', { title: 'Só o número, em processNumber', status: 'triagem', client: '', processNumber: CNJ, ...responsible(dona) }, false],
        ['tasks', { title: 'Número com outra pontuação', status: 'triagem', client: '', process: CNJ.replace(/\D/g, ''), ...responsible(dona) }, false],
        ['tasks', { title: 'Ligada ao próprio processo', status: 'triagem', client: RESERVED, process: CNJ, processId: 'p-dona', ...responsible(dona) }, true],
        ['tasks', { title: 'No caso do escritório', status: 'triagem', client: '', process: OWN_CASE, processId: 'p-caso', ...responsible(dona) }, true],
        ['tasks', { title: 'Sem processo', status: 'triagem', client: '', ...responsible(dona) }, true],
        ['intimations', manual({ process: CNJ }), false],
        ['intimations', manual({ process: CNJ, client: 'Cliente Digitado Teste' }), false],
        ['intimations', linkOwnPublication(manual({ process: CNJ }), [ownProcess(dona.id)]), true],
        ['intimations', manual({ process: OWN_CASE, processId: 'p-caso' }), true],
        ['agenda', appointment({ process: CNJ, ownerUserId: dona.id }), true],
        ['agenda', appointment({ process: CNJ }), false],
        ['agenda', appointment({ process: OWN_CASE, processId: 'p-caso' }), true],
        ['leads', { client: 'Interessado Teste', serviceType: 'Consulta', status: 'novo', process: CNJ }, false]
      ];
      for (const [index, [collection, fields, kept]] of cases.entries()) {
        const label = `${mode}: ${collection} ${JSON.stringify(fields)}`;
        const saved = !enforced || kept;
        await write({
          processes: [ownProcess(dona.id), { ...officeProcess, client: OFFICE_CLIENT }, { id: 'p-caso', number: OWN_CASE, client: '', scope: 'office', assignmentStatus: 'assigned', responsibleUserIds: [dona.id] }],
          contacts: [ownContact(dona.id)], tasks: [task('t-1', { processId: 'p-caso', process: OWN_CASE })]
        });
        const tab = await openTab(dona, context.url);
        const id = `novo-${mode}-${index}`;
        const answer = await submit(tab, collection, { id, ...fields });
        assert.deepEqual(answer, saved ? { discarded: [], notice: null } : { discarded: [collection], notice: NOT_SAVED }, label);
        const stored = await read();
        assert.equal(stored[collection].some(item => item.id === id), saved, label);
        assert.equal(tab.store.state[collection].some(item => item.id === id), saved, `${label}: a tela mostra o que ficou gravado`);
        assert.equal(stored.audit.some(entry => entry.entityId === id), saved, `${label}: a auditoria não registra o que não aconteceu`);
        // A gravação seguinte não repete o aviso.
        tab.find('tasks', 't-1').title = `Editada ${id}`;
        assert.deepEqual([await tab.store.flush(), tab.store.lastFlush.discardedCollections], [true, []], label);
        assert.equal((await read()).tasks.find(item => item.id === 't-1').title, `Editada ${id}`, label);
      }
      // Quem lê o acervo todo grava os mesmos registros sem aviso.
      const tab = await openTab(gestor, context.url);
      assert.deepEqual(await submit(tab, 'tasks', task(`gestor-${mode}`, { process: CNJ })), { discarded: [], notice: null }, mode);
      assert.deepEqual(await submit(tab, 'intimations', { id: `gestor-int-${mode}`, ...manual({ process: CNJ }) }), { discarded: [], notice: null }, mode);
    });
  });
});

test('REV40I-OBS-02: o número que só existe no particular de outra pessoa também não vira gravação confirmada, sem dizer por quê', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada, gestor } = people;
    await inBothModes(async mode => {
      await write({ processes: [{ ...ownProcess(gestor.id), ...own(gestor.id) }], contacts: [ownContact(gestor.id)] });
      const tab = await openTab(associada, context.url);
      const answer = await submit(tab, 'tasks', { id: 'novo', title: 'Tarefa', status: 'triagem', client: '', process: CNJ, ...responsible(associada) });
      assert.deepEqual(answer, { discarded: ['tasks'], notice: NOT_SAVED }, mode);
      assert.equal((await read()).tasks.length, 0, mode);
      assert.equal(JSON.stringify(tab.store.state).includes(RESERVED), false, mode);
    });
  });
});

test('REV40I-OBS-02: cópias da mesma publicação que o servidor unifica não contam como descarte', async () => {
  await scenario(async ({ context, people, read, write }) => {
    const { gestor } = people;
    await write({ processes: [{ ...officeProcess, client: OFFICE_CLIENT }] });
    const tab = await openTab(gestor, context.url);
    const copy = id => ({ id, externalId: 'djen:777001', source: 'djen', title: 'Intimação', text: 'Texto sintético igual', process: CNJ, date: '2099-03-01', treatmentStatus: 'untreated', client: '', scope: 'office' });
    tab.store.upsert('intimations', copy('c-1'));
    tab.store.state.intimations.unshift(copy('c-2'));
    assert.equal(await tab.store.flush(), true);
    assert.deepEqual(tab.store.lastFlush.discardedCollections, []);
    assert.ok((await read()).intimations.length >= 1);
  });
});

test('REV40I-OBS-02: registro ausente é recusa, e o aviso separa o que foi gravado em parte do que não foi', () => {
  const sent = { id: 't', client: 'Cliente', process: CNJ };
  assert.equal(clientWasRefused([], sent), true);
  assert.equal(clientWasRefused(undefined, sent), true);
  assert.equal(clientWasRefused([], { client: 'sem id' }), false);
  assert.equal(recordWasDiscarded([{ id: 't' }], sent), false);
  // O registro novo ligado ao particular da pessoa volta com o acervo dela: não é ausência.
  assert.equal(clientWasRefused([{ ...sent, ...own('dona') }], sent), false);
  const store = (records, discardedCollections) => ({ state: { tasks: records }, lastFlush: { discardedCollections } });
  assert.equal(refusalNotice(store([], []), 'tasks', sent), null, 'sem recusa não há aviso');
  assert.equal(refusalNotice(store([], ['agenda']), 'tasks', sent), null, 'recusa em outra coleção');
  assert.equal(refusalNotice(store([], ['tasks']), 'tasks', null), null);
  assert.deepEqual(refusalNotice(store([], ['tasks']), 'tasks', sent), NOT_SAVED);
  assert.deepEqual(refusalNotice(store([{ id: 't', client: '' }], ['tasks']), 'tasks', sent), { saved: true, message: REFUSED_CLIENT_MESSAGE });
  assert.equal(refusalNotice(store([sent], ['tasks']), 'tasks', sent), null);
});
