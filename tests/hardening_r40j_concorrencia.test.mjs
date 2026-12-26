/**
 * Rodada 40J — REV40I-OBS-01: depois de uma recusa, a tela não desfaz nem apaga o que outra pessoa salvou entre a
 * gravação e a leitura seguinte. Store e servidor reais, em `shadow` e `enforced`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { rebaseStateAfterSave } from '../js/core/state-rebase.js';
import { ownContact, ownProcess, scenario, task } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';

const CASE = '5007777-12.2099.8.21.0001';
const linked = { processId: 'p-caso', process: CASE };

/** Acervo em que a dona e o gestor veem o mesmo caso do escritório; o particular dela dá o motivo da recusa. */
const acervo = dona => ({
  processes: [ownProcess(dona), { id: 'p-caso', number: CASE, client: '', scope: 'office', assignmentStatus: 'assigned', responsibleUserIds: [dona] }],
  contacts: [ownContact(dona), { id: 'c-1', name: 'Contato Teste', phone: '(51) 0000-0001', relatedProcessNumbers: [CASE], scope: 'office' }],
  tasks: [task('t-1', linked), task('t-2', linked)],
  agenda: [{ id: 'a-1', title: 'Audiência', date: '2099-03-01', time: '09:00', notes: '', scope: 'office', ...linked }]
});

/** Roda `between` depois que o servidor respondeu à próxima gravação e antes de a tela receber a resposta. */
function afterNextSave(between) {
  const auth = globalThis.KellerAuth;
  const { secureFetch } = auth;
  auth.secureFetch = async (route, options) => {
    const response = await secureFetch(route, options);
    if (options?.method === 'POST') {
      auth.secureFetch = secureFetch;
      await between();
    }
    return response;
  };
}
/** Grava só o que mudou de verdade: o marcador de `tab.flush` não existe no servidor e viraria conflito. */
async function save({ store }) {
  assert.equal(await store.flush(), true, JSON.stringify(store.lastFlush));
  return store.lastFlush.discardedCollections;
}
const byId = (list, id) => list.find(item => item.id === id);

test('REV40I-OBS-01: o que o gestor salvou depois da recusa continua, na tela e no servidor, após a gravação seguinte', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: dona, gestor } = people;
    const changes = [
      ['título e data da audiência', state => { Object.assign(byId(state.agenda, 'a-1'), { title: 'Audiência de instrução', date: '2099-04-02' }); }, state => { const item = byId(state.agenda, 'a-1'); return [item.title, item.date]; }, ['Audiência de instrução', '2099-04-02']],
      ['compromisso novo', state => { state.agenda.push({ id: 'a-2', title: 'Perícia', date: '2099-05-03', time: '10:00', scope: 'office', ...linked }); }, state => byId(state.agenda, 'a-2')?.title, 'Perícia'],
      ['telefone do contato', state => { byId(state.contacts, 'c-1').phone = '(51) 0000-0099'; }, state => byId(state.contacts, 'c-1').phone, '(51) 0000-0099'],
      ['tarefa nova', state => { state.tasks.push(task('t-3', linked)); }, state => byId(state.tasks, 't-3')?.title, 'Tarefa t-3'],
      ['compromisso excluído', state => { state.agenda = []; }, state => state.agenda.length, 0],
      ['processo do caso', state => { byId(state.processes, 'p-caso').notes = 'Anotação do gestor'; }, state => byId(state.processes, 'p-caso').notes, 'Anotação do gestor'],
      ['configurações e listas do escritório', state => { state.settings.lawyerPhone = '(51) 0000-0055'; state.configuration.goals = [{ id: 'g-1', name: 'Meta do gestor' }]; }, state => [state.settings.lawyerPhone, state.configuration.goals.map(item => item.name)], ['(51) 0000-0055', ['Meta do gestor']]]
    ];
    await inBothModes(async mode => {
      for (const [name, change, pick, expected] of changes) {
        const label = `${mode}: ${name}`;
        const { settings, configuration } = await read();
        await write({ ...acervo(dona.id), settings, configuration: { ...configuration, goals: [] } });
        const tab = await openTab(dona, context.url);
        afterNextSave(() => gestor.save(change));
        tab.find('tasks', 't-1').contactId = 'c-dona';
        assert.deepEqual(await save(tab), ['tasks'], label);
        assert.deepEqual(pick(tab.store.state), expected, `${label}: a tela já mostra`);
        assert.equal(tab.find('tasks', 't-1').contactId, undefined, label);
        // Gravação seguinte da dona, em outro registro.
        tab.find('tasks', 't-2').title = 'Editada pela dona';
        assert.deepEqual(await save(tab), [], label);
        const saved = await read();
        assert.deepEqual(pick(saved), expected, `${label}: continua no servidor`);
        assert.equal(byId(saved.tasks, 't-2').title, 'Editada pela dona', label);
        assert.equal(saved.audit.some(entry => entry.action === 'Registros removidos ao salvar' && entry.actor.includes('associada')), false, `${label}: nada foi apagado em nome dela`);
      }
    });
  });
});

test('REV40I-OBS-01: quem administra também não desfaz as configurações que outro administrador salvou', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { gestor, titular } = people;
    await inBothModes(async mode => {
      const { settings, configuration } = await read();
      await write({ ...acervo(gestor.id), settings: { ...settings, lawyerPhone: '', lawyerEmail: '' }, configuration: { ...configuration, goals: [{ id: 'g-1', name: 'Meta antiga' }], origins: [] } });
      const tab = await openTab(gestor, context.url);
      afterNextSave(async () => {
        await titular.save(state => {
          state.settings.lawyerPhone = '(51) 0000-0055';
          state.configuration.goals = [{ id: 'g-1', name: 'Meta do titular' }, { id: 'g-2', name: 'Meta nova' }];
        });
        // No mesmo intervalo, o gestor muda outro campo e outra lista.
        tab.store.state.settings.lawyerEmail = 'gestor@example.test';
        tab.store.state.configuration.origins = [{ id: 'o-1', name: 'Origem do gestor' }];
      });
      tab.find('tasks', 't-1').contactId = 'c-dona';
      assert.deepEqual(await save(tab), ['tasks'], mode);
      tab.find('tasks', 't-2').title = 'Editada pelo gestor';
      assert.deepEqual(await save(tab), [], mode);
      const saved = await read();
      assert.deepEqual([saved.settings.lawyerPhone, saved.settings.lawyerEmail, saved.configuration.goals.map(item => item.name), saved.configuration.origins.map(item => item.name)],
        ['(51) 0000-0055', 'gestor@example.test', ['Meta do titular', 'Meta nova'], ['Origem do gestor']], mode);
    });
  });
});

test('REV40I-OBS-01: o que a própria dona edita, cria ou exclui durante a gravação recusada também continua', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: dona, gestor } = people;
    await inBothModes(async mode => {
      await write(acervo(dona.id));
      const tab = await openTab(dona, context.url);
      afterNextSave(async () => {
        await gestor.save(state => { byId(state.agenda, 'a-1').date = '2099-04-02'; state.tasks = state.tasks.map(item => (item.id === 't-2' ? { ...item, title: 'Do gestor' } : item)); });
        // Mesmo registro, outro campo; registro novo; exclusão em coleção que o servidor não recusou.
        tab.find('agenda', 'a-1').notes = 'Anotação da dona';
        tab.store.state.agenda.push({ id: 'a-3', title: 'Reunião da dona', date: '2099-06-04', time: '11:00', scope: 'office', ...linked });
        tab.store.state.contacts = tab.store.state.contacts.filter(item => item.id !== 'c-1');
        tab.store.audit('Compromisso registrado', 'Reunião da dona', { type: 'appointment', id: `a-3-${mode}` });
      });
      tab.find('tasks', 't-1').contactId = 'c-dona';
      assert.deepEqual(await save(tab), ['tasks'], mode);
      assert.deepEqual([byId(tab.store.state.agenda, 'a-1').date, byId(tab.store.state.agenda, 'a-1').notes], ['2099-04-02', 'Anotação da dona'], mode);
      assert.notEqual(tab.store.persistenceFingerprint(), tab.store.persistedFingerprint, 'a tela sabe que ainda há o que gravar');
      assert.deepEqual(await save(tab), [], mode);
      const saved = await read();
      assert.deepEqual([byId(saved.agenda, 'a-1').date, byId(saved.agenda, 'a-1').notes, byId(saved.agenda, 'a-3')?.title, byId(saved.contacts, 'c-1'), byId(saved.tasks, 't-2').title],
        ['2099-04-02', 'Anotação da dona', 'Reunião da dona', undefined, 'Do gestor'], mode);
      assert.equal(saved.audit.filter(entry => entry.entityId === `a-3-${mode}`).length, 1, 'o evento registrado nesse intervalo não se perde');
    });
  });
});

test('REV40I-OBS-01: a mesma informação mudada pelos dois lados vira conflito, sem sobrescrever ninguém', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: dona, gestor } = people;
    await inBothModes(async mode => {
      await write(acervo(dona.id));
      const tab = await openTab(dona, context.url);
      afterNextSave(async () => {
        await gestor.save(state => { byId(state.agenda, 'a-1').title = 'Título do gestor'; });
        tab.find('agenda', 'a-1').title = 'Título da dona';
      });
      tab.find('tasks', 't-1').contactId = 'c-dona';
      assert.deepEqual(await save(tab), ['tasks'], mode);
      assert.equal(tab.find('tasks', 't-1').contactId, undefined, 'o campo recusado sai da tela mesmo assim');
      assert.equal(await tab.store.flush(), false, mode);
      assert.deepEqual([tab.store.lastFlush.reason, tab.find('agenda', 'a-1').title], ['conflict', 'Título da dona'], 'a dona é avisada e não perde o que digitou');
      assert.equal(byId((await read()).agenda, 'a-1').title, 'Título do gestor', mode);
      // Ela resolve escrevendo o mesmo valor: a gravação passa e nada mais se perde.
      tab.find('agenda', 'a-1').title = 'Título do gestor';
      assert.deepEqual(await save(tab), [], mode);
    });
  });
});

test('REV40I-OBS-01: outra gravação do gestor depois da recusa é reaplicada, e sem recusa nada muda', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: dona, gestor } = people;
    await inBothModes(async mode => {
      for (const refuse of [true, false]) {
        const label = `${mode}, ${refuse ? 'com' : 'sem'} recusa`;
        await write(acervo(dona.id));
        const tab = await openTab(dona, context.url);
        const rename = title => gestor.save(state => { byId(state.agenda, 'a-1').title = title; });
        afterNextSave(() => rename('Primeira mudança'));
        tab.find('tasks', 't-1')[refuse ? 'contactId' : 'title'] = refuse ? 'c-dona' : 'Da dona';
        assert.deepEqual(await save(tab), refuse ? ['tasks'] : [], label);
        // O gestor muda de novo antes da gravação seguinte dela.
        await rename('Segunda mudança');
        tab.find('tasks', 't-2').title = 'Editada pela dona';
        assert.deepEqual(await save(tab), [], label);
        const saved = await read();
        assert.deepEqual([byId(saved.agenda, 'a-1').title, byId(saved.tasks, 't-2').title], ['Segunda mudança', 'Editada pela dona'], label);
        assert.equal(tab.find('agenda', 'a-1').title, 'Segunda mudança', label);
      }
    });
  });
});

test('REV40I-OBS-01: settings e configuration são reaplicados campo a campo, e só o que o servidor não recusou vira conflito', () => {
  const base = { settings: { a: 1, b: 1 }, configuration: { goals: [{ id: 'g', name: 'x' }], stages: [{ id: 's' }] }, tasks: [task('t', { client: 'X' })], audit: [{ action: 'sem id' }] };
  const mine = { ...structuredClone(base), settings: { a: 2, b: 1 }, configuration: { goals: [{ id: 'g', name: 'x' }], stages: [{ id: 's' }, { id: 's2' }] }, tasks: [task('t', { client: 'Y' })], audit: [{ action: 'nova' }, { action: 'sem id' }] };
  const theirs = { ...structuredClone(base), settings: { a: 1, b: 3 }, configuration: { goals: [{ id: 'g', name: 'y' }], stages: [{ id: 's' }] }, tasks: [task('t')], audit: [{ action: 'do servidor' }], documents: [{ id: 'd' }], revision: 'r2' };
  const { state, conflicts } = rebaseStateAfterSave({ base, mine, theirs, refused: ['tasks'] });
  assert.deepEqual(conflicts, []);
  assert.deepEqual(state.settings, { a: 2, b: 3 });
  assert.deepEqual([state.configuration.goals[0].name, state.configuration.stages.map(item => item.id).sort()], ['y', ['s', 's2']]);
  assert.deepEqual([state.tasks[0].client, state.audit[0].action, state.documents, state.revision], ['Y', 'nova', [{ id: 'd' }], 'r2']);
  assert.deepEqual(rebaseStateAfterSave({ base, mine, theirs: { ...theirs, settings: { a: 9, b: 1 } }, refused: ['tasks'] }).conflicts, ['/settings/a']);
  assert.deepEqual(rebaseStateAfterSave({ base, mine, theirs: { ...theirs, settings: { a: 9, b: 1 } }, refused: ['settings'] }).state.settings, { a: 2, b: 1 }, 'recusado: o que ela digitou depois fica e o servidor confere de novo');
  // Lista que a resposta não trouxe não é lista vazia.
  const { tasks: _tasks, ...partial } = theirs;
  assert.deepEqual(rebaseStateAfterSave({ base, mine: structuredClone(base), theirs: partial, refused: [] }).state.tasks, base.tasks);
});
