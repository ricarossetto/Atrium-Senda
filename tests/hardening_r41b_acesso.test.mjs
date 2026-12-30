/**
 * Rodadas 41B a 41F — R41A-P1-01, REV40J-OBS-01, REV40J-OBS-02, R40K-F-03, R41A-P2-07, REV41B-BLK-03 e OBS-04,
 * REV41C-OBS-01 e 06, REV41D-OBS-01, 02 e 05, REV41E-OBS-04: a edição que tira o acesso de quem
 * edita grava o registro em vez de apagá-lo; a recusa devolve a versão gravada e aparece no formulário; e quem
 * cadastra continua vendo o que cadastrou. Store e servidor reais, nos dois modos de acesso.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DISCARDED_CADASTRO_MESSAGE, DISCARDED_RECORD_MESSAGE, DISCARDED_SERIES_MESSAGE, RELEASED_RECORD_MESSAGE, RESTORED_RECORD_MESSAGE, refusalNotice } from '../js/core/client-reconciliation.js';
import { applyRecurrenceEdit, materializeCollection } from '../js/core/recurrence.js';
import { createAgendaFeature } from '../js/features/agenda.js';
import { mergePrivateScopeState, mergeVisibleClientState, restoreRecordsUnseenByClient } from '../lib/office/access-control.mjs';
import { submittedSeries, undoIncompleteSplits } from '../lib/office/series-split.mjs';
import { RESERVED, own, scenario, task } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';

const MINE = '5001111-12.2099.8.21.0001';
const OTHERS = '5002222-12.2099.8.21.0001';
const SECRET = '5003333-12.2099.8.21.0001';
const COLLECTIONS = ['processes', 'contacts', 'tasks', 'intimations', 'agenda', 'leads'];
const nameOf = person => `Pessoa Teste ${person.name}`;
const assigned = person => ({ responsible: nameOf(person), assigneeUserId: person.id });
const officeCase = (id, number, person, more = {}) => ({ id, number, client: '', scope: 'office', assignmentStatus: 'assigned', responsibleUserIds: person ? [person.id] : [], ...more });

/** Acervo da tabela: um processo da pessoa, um do escritório sem acesso e um particular de outra pessoa. */
const seed = (person, holder) => ({
  audit: [],
  processes: [officeCase('p-meu', MINE, person), officeCase('p-alheio', OTHERS, null), { id: 'p-sigilo', number: SECRET, client: RESERVED, ...own(holder.id) }],
  tasks: [
    task('avulsa', assigned(person)), task('seguida', { followers: [nameOf(person)], followerUserIds: [person.id] }),
    task('ligada', { process: MINE, processId: 'p-meu', ...assigned(person) })
  ],
  agenda: [{ id: 'compromisso', title: 'Reunião', date: '2099-03-01', process: MINE, processId: 'p-meu', scope: 'office' }],
  leads: [{ id: 'atendimento', client: 'Interessado Teste', status: 'novo', process: MINE, scope: 'office' }],
  contacts: [{ id: 'contato', name: 'Contato Teste', contactRole: 'cliente', relatedProcessNumbers: [MINE], scope: 'office' }],
  intimations: [{ id: 'publicacao', source: 'Manual', title: 'Publicação', text: 'Texto sintético', treatmentStatus: 'untreated', client: '', process: MINE, processId: 'p-meu', scope: 'office' }]
});

/** Altera como o formulário (o Store junta os campos), envia e devolve o aviso. */
async function edit(tab, collection, id, changes) {
  const before = tab.find(collection, id);
  assert.ok(before, `${collection}/${id} deveria estar na tela`);
  tab.store.upsert(collection, { ...before, ...changes });
  tab.store.audit('Registro alterado', id, { type: 'task', id });
  const sent = { ...before, ...changes };
  assert.equal(await tab.store.flush(), true, JSON.stringify(tab.store.lastFlush));
  return refusalNotice(tab.store, collection, sent);
}

const loose = { process: '', processId: '', processNumber: '' };
const kindOf = notice => (!notice ? 'gravada' : notice.released ? 'liberada' : 'devolvida');

// [caso, coleção, id, alteração, resultado em enforced para quem depende do vínculo]
const EDITS = colleague => [
  ['delegar a avulsa', 'tasks', 'avulsa', { ...assigned(colleague), notes: 'Digitado' }, 'liberada'],
  ['retirar o responsável', 'tasks', 'avulsa', { responsible: '', assigneeUserId: '', notes: 'Digitado' }, 'liberada'],
  ['deixar de seguir', 'tasks', 'seguida', { followers: [], followerUserIds: [], notes: 'Digitado' }, 'liberada'],
  ['limpar o processo e delegar', 'tasks', 'ligada', { ...loose, ...assigned(colleague), notes: 'Digitado' }, 'liberada'],
  ['delegar a ligada a processo acessível', 'tasks', 'ligada', { ...assigned(colleague), notes: 'Digitado' }, 'gravada'],
  ['retirar o processo do compromisso', 'agenda', 'compromisso', { ...loose, description: 'Digitado' }, 'liberada'],
  ['retirar o vínculo do atendimento', 'leads', 'atendimento', { process: '', notes: 'Digitado' }, 'liberada'],
  ['retirar o vínculo do contato', 'contacts', 'contato', { relatedProcessNumbers: [], notes: 'Digitado' }, 'liberada'],
  ['número que não acessa, na tarefa', 'tasks', 'avulsa', { ...assigned(colleague), process: OTHERS, processId: 'p-alheio', notes: 'Digitado' }, 'devolvida'],
  ['número que não acessa, no compromisso', 'agenda', 'compromisso', { process: OTHERS, processId: 'p-alheio', description: 'Digitado' }, 'devolvida'],
  ['número particular de outra pessoa', 'agenda', 'compromisso', { process: SECRET, processId: '', description: 'Digitado' }, 'devolvida']
];

test('R41A-P1-01: a edição que tira o próprio acesso nunca apaga o registro, para nenhum papel, nos dois modos', async () => {
  const roles = ['associada', 'socio', 'secretaria', 'contratada', 'gestor'];
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    await inBothModes(async mode => {
      for (const role of roles) {
        const person = people[role];
        const colleague = people[role === 'associada' ? 'socio' : 'associada'];
        for (const [label, collection, id, changes, expected] of EDITS(colleague)) {
          const where = `${mode}/${role}: ${label}`;
          await write(seed(person, people.titular));
          const tab = await openTab(person, context.url);
          const notice = await edit(tab, collection, id, changes);
          const stored = await read();
          const record = stored[collection].find(item => item.id === id);
          assert.ok(record, `${where}: o registro continua no acervo`);
          const text = record.notes || record.description || '';
          if (kindOf(notice) === 'devolvida') {
            assert.equal(notice.message, RESTORED_RECORD_MESSAGE, where);
            assert.equal(notice.saved, false, where);
            assert.equal(text, '', `${where}: devolvida inteira`);
            assert.equal(stored.audit.some(entry => entry.entityId === id), false, `${where}: a auditoria não registra a edição recusada`);
          } else {
            assert.equal(text, 'Digitado', `${where}: gravada`);
          }
          if (notice?.released) assert.deepEqual([notice.message, tab.find(collection, id)], [RELEASED_RECORD_MESSAGE, undefined], where);
          // Quem lê o acervo todo só é recusado ao apontar para o particular de outra pessoa.
          const seesAll = role === 'gestor' || mode === 'shadow';
          assert.equal(kindOf(notice), seesAll ? (changes.process === SECRET ? 'devolvida' : 'gravada') : expected, where);
          assert.equal(stored.audit.some(entry => /Registros removidos/.test(entry.action || '')), false, `${where}: nada é contado como remoção`);
          assert.equal(JSON.stringify([notice, tab.store.lastFlush, tab.store.state]).includes(RESERVED), false, `${where}: o aviso não revela o particular`);
        }
      }
      // Quem recebeu a delegação encontra a tarefa.
      await write(seed(people.associada, people.titular));
      await edit(await openTab(people.associada, context.url), 'tasks', 'avulsa', assigned(people.socio));
      assert.ok((await people.socio.state()).state.tasks.some(item => item.id === 'avulsa'), `${mode}: o colega recebe a tarefa`);
    });
  }, roles);
});

test('R41A-P1-01: processo delegado ou sem responsável continua no acervo com os vínculos; exclusão pedida continua valendo', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada, socio } = people;
    await inBothModes(async mode => {
      for (const responsibleUserIds of [[socio.id], []]) {
        await write(seed(associada, people.titular));
        const tab = await openTab(associada, context.url);
        await edit(tab, 'processes', 'p-meu', { responsibleUserIds, responsible: '', notes: 'Digitado' });
        const stored = await read();
        const process = stored.processes.find(item => item.id === 'p-meu');
        assert.equal(process?.notes, 'Digitado', mode);
        assert.equal(stored.tasks.find(item => item.id === 'ligada').processId, 'p-meu', mode);
        assert.equal(stored.processes.length, 3, mode);
      }
      await write(seed(associada, people.titular));
      const tab = await openTab(associada, context.url);
      tab.store.state.tasks = tab.store.state.tasks.filter(item => item.id !== 'avulsa');
      await tab.flush();
      assert.equal((await read()).tasks.some(item => item.id === 'avulsa'), false, `${mode}: a ausência no corpo é exclusão`);
    });
  }, ['associada', 'socio']);
});

test('R41A-P1-01: enforced não deixa tomar o número nem o identificador de um processo que a pessoa não vê', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada } = people;
    await inBothModes(async mode => {
      if (mode === 'shadow') return;
      await write(seed(associada, people.titular));
      const tab = await openTab(associada, context.url);
      assert.equal(kindOf(await edit(tab, 'processes', 'p-meu', { number: OTHERS })), 'devolvida');
      tab.store.upsert('processes', { id: 'novo', number: OTHERS, client: '' });
      await tab.flush();
      const stored = await read();
      assert.deepEqual(stored.processes.map(item => [item.id, item.number]).sort(), [['p-alheio', OTHERS], ['p-meu', MINE], ['p-sigilo', SECRET]]);
    });
  }, ['associada']);
});

test('REV40J-OBS-01 e 02: quem pode cadastrar grava e continua vendo contato, processo, atendimento e compromisso', async () => {
  const roles = ['operacoes', 'socio', 'associada', 'contratada', 'paralegal', 'estagiario', 'secretaria', 'gestor'];
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    await inBothModes(async mode => {
      const outcome = {};
      for (const role of roles) {
        const person = people[role];
        await write({});
        const records = {
          contacts: { id: 'novo-c', name: 'Contato Novo', contactRole: 'cliente' },
          processes: { id: 'novo-p', number: MINE, client: '' },
          leads: { id: 'novo-l', client: 'Interessado Teste', status: 'novo' },
          agenda: { id: 'novo-a', title: 'Compromisso', date: '2099-03-01' }
        };
        outcome[role] = [];
        for (const [collection, record] of Object.entries(records)) {
          const tab = await openTab(person, context.url);
          tab.store.upsert(collection, record);
          assert.equal(await tab.store.flush(), true, `${mode}/${role}/${collection}: ${JSON.stringify(tab.store.lastFlush)}`);
          const notice = refusalNotice(tab.store, collection, record);
          const stored = (await read())[collection].find(item => item.id === record.id);
          const seen = Boolean(tab.find(collection, record.id));
          assert.equal(Boolean(stored), seen, `${mode}/${role}/${collection}: a tela mostra o que ficou gravado`);
          // Nunca há recusa calada.
          assert.equal(notice === null, seen, `${mode}/${role}/${collection}: ${JSON.stringify(notice)}`);
          if (notice) assert.equal(notice.message, ['contacts', 'processes'].includes(collection) ? DISCARDED_CADASTRO_MESSAGE : DISCARDED_RECORD_MESSAGE);
          if (stored && mode === 'enforced' && role !== 'gestor') {
            if (collection === 'processes') assert.deepEqual([stored.responsibleUserIds, stored.assignmentStatus], [[person.id], 'provisional'], role);
            else assert.equal(stored.ownerUserId, person.id, `${role}/${collection}`);
          }
          if (stored) outcome[role].push(collection);
          // A gravação seguinte, sem mudança, não perde o cadastro.
          await tab.flush();
          assert.equal((await read())[collection].some(item => item.id === record.id), seen, `${mode}/${role}/${collection}`);
          assert.equal((await person.state()).state[collection].some(item => item.id === record.id), seen, `${mode}/${role}/${collection}: continua visível para quem cadastrou`);
        }
      }
      for (const role of ['socio', 'associada', 'contratada', 'secretaria', 'gestor']) assert.deepEqual(outcome[role], ['contacts', 'processes', 'leads', 'agenda'], `${mode}/${role}`);
    });
  }, roles);
});

test('R41A-P2-07: a edição desfeita em shadow volta com aviso neutro nas quatro coleções, e o texto digitado não é dado como salvo', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { gestor, associada } = people;
    await inBothModes(async mode => {
      for (const [collection, id, changes] of [
        ['tasks', 'avulsa', { process: SECRET }], ['agenda', 'compromisso', { process: SECRET, processId: '' }],
        ['leads', 'atendimento', { process: SECRET }], ['contacts', 'contato', { relatedProcessNumbers: [SECRET] }]
      ]) {
        const where = `${mode}/${collection}`;
        await write(seed(gestor, associada));
        const before = (await read())[collection].find(item => item.id === id);
        const tab = await openTab(gestor, context.url);
        const notice = await edit(tab, collection, id, { ...changes, notes: 'Digitado' });
        assert.deepEqual(notice, { saved: false, message: RESTORED_RECORD_MESSAGE }, where);
        assert.ok(tab.store.lastFlush.discardedCollections.includes(collection), where);
        const record = (await read())[collection].find(item => item.id === id);
        assert.deepEqual([record.notes, record.process, record.relatedProcessNumbers], [before.notes, before.process, before.relatedProcessNumbers], where);
        // A gravação seguinte não repete o aviso.
        await tab.flush();
        assert.equal(refusalNotice(tab.store, collection, record), null, where);
      }
      for (const collection of COLLECTIONS) assert.ok(Array.isArray((await read())[collection]), collection);
    });
  }, ['gestor', 'associada']);
});

const weekly = (id, more = {}) => ({ id, title: 'Reunião', date: '2099-03-02', time: '09:00', scope: 'office', recurrence: { rule: { frequency: 'weekly', interval: 1, count: 3 }, seriesId: id, startDate: '2099-03-02' }, ...more });
const exceptionOf = (id, seriesId, more = {}) => ({ id, title: 'Trocada', date: '2099-03-10', time: '15:00', recurrence: { exceptionOf: seriesId, occurrenceDate: '2099-03-09', ...(more.skipped ? { skipped: true } : {}) } });
const daysSeenBy = async person => materializeCollection((await person.state()).state.agenda, { from: '2099-03-01', to: '2099-03-31' }).map(item => `${item.date.slice(5)} ${item.title}`).sort();
const WHOLE = ['03-02 Reunião', '03-09 Reunião', '03-16 Reunião'];

test('REV41B-BLK-03: em enforced, quem não alcança a série do escritório não cancela nem altera ocorrência dela', async () => {
  await scenario(async ({ people, read, write, inBothModes }) => {
    const { associada, gestor } = people;
    await inBothModes(async mode => {
      const enforced = mode === 'enforced';
      const send = async (agenda, change) => {
        await write({ audit: [], processes: [officeCase('p-meu', MINE, associada), officeCase('p-alheio', OTHERS, null)], agenda });
        return associada.save(state => { change(state.agenda); });
      };
      const hidden = weekly('serie', { process: OTHERS, processId: 'p-alheio' });
      for (const [label, exception, inShadow] of [
        ['cancelar', exceptionOf('x1', 'serie', { skipped: true }), ['03-02 Reunião', '03-16 Reunião']],
        ['alterar', exceptionOf('x1', 'serie'), ['03-02 Reunião', '03-10 Trocada', '03-16 Reunião']],
        ['com a dona declarada', { ...exceptionOf('x1', 'serie'), ownerUserId: associada.id }, ['03-02 Reunião', '03-10 Trocada', '03-16 Reunião']],
        ['ligada ao próprio processo', { ...exceptionOf('x1', 'serie'), process: MINE, processId: 'p-meu' }, ['03-02 Reunião', '03-10 Trocada', '03-16 Reunião']]
      ]) {
        const answer = await send([hidden], agenda => { agenda.push(exception); });
        assert.deepEqual(answer.discardedCollections || [], enforced ? ['agenda'] : [], `${mode}: ${label}`);
        assert.equal((await read()).agenda.some(item => item.id === 'x1'), !enforced, `${mode}: ${label}`);
        assert.deepEqual(await daysSeenBy(gestor), enforced ? WHOLE : inShadow, `${mode}: ${label}`);
      }
      // Um compromisso próprio também não passa a valer como ocorrência da série alheia, nem a exceção muda de dia.
      const mine = { id: 'meu', title: 'Meu', date: '2099-03-20', scope: 'office', ownerUserId: associada.id };
      const mineInSeries = { ...exceptionOf('meu', 'serie'), scope: 'office', ownerUserId: associada.id };
      for (const [label, start, change] of [
        ['aponta para a série', mine, { recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-09', skipped: true } }],
        ['muda o dia que substitui', mineInSeries, { recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-16', skipped: true } }]
      ]) {
        const before = await (async () => { await write({ audit: [], processes: [officeCase('p-alheio', OTHERS, null)], agenda: [hidden, start] }); return daysSeenBy(gestor); })();
        const answer = await associada.save(state => { Object.assign(state.agenda.find(item => item.id === 'meu'), change); });
        if (enforced) {
          assert.deepEqual([answer.discardedCollections, answer.restoredRecords], [['agenda'], [{ collection: 'agenda', id: 'meu' }]], label);
          assert.deepEqual(await daysSeenBy(gestor), before, label);
        }
      }
      // Série que não existe não recebe ocorrência; a que vem no mesmo envio recebe, em qualquer ordem.
      const orphan = await send([], agenda => { agenda.push(exceptionOf('x1', 'inexistente')); });
      assert.deepEqual([orphan.discardedCollections || [], (await read()).agenda.length], enforced ? [['agenda'], 0] : [[], 1], mode);
      for (const reverse of [false, true]) {
        const pair = [weekly('nova'), exceptionOf('x1', 'nova')];
        const together = await send([], agenda => { agenda.push(...(reverse ? pair.reverse() : pair)); });
        assert.equal(together.discardedCollections, undefined, mode);
        assert.deepEqual(await daysSeenBy(associada), ['03-02 Reunião', '03-10 Trocada', '03-16 Reunião'], mode);
      }
    });
  });
});

test('REV41B-BLK-03: quem alcança a série continua editando a ocorrência, as seguintes e a série, com o processo mantido ou retirado', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada, gestor } = people;
    await inBothModes(async mode => {
      for (const fields of [{ process: MINE, processId: 'p-meu' }, { process: '', processId: '' }]) {
        await write({ audit: [], processes: [officeCase('p-meu', MINE, associada)], agenda: [weekly('serie', { process: MINE, processId: 'p-meu' })] });
        const tab = await openTab(associada, context.url);
        const agenda = createAgendaFeature({ store: tab.store, documentRef: { getElementById: () => null }, formatDate: String });
        const open = date => materializeCollection(tab.store.state.agenda, { from: '2099-03-01', to: '2099-03-31' }).find(item => item.date === date);
        const steps = [
          [{ title: 'Trocada', date: '2099-03-09', time: '14:00', ...fields, recurrenceScope: 'single' }, '2099-03-09', ['03-02 Reunião', '03-09 Trocada', '03-16 Reunião']],
          [{ title: 'Seguintes', date: '2099-03-10', time: '10:00', ...fields, recurrenceScope: 'following' }, '2099-03-09', ['03-02 Reunião', '03-10 Seguintes', '03-17 Seguintes']]
        ];
        for (const [data, date, expected] of steps) {
          const saved = agenda.saveRecord(data, open(date));
          assert.equal(await tab.store.flush(), true);
          const where = `${mode}, ${data.recurrenceScope}, processo “${fields.process}”`;
          assert.equal(refusalNotice(tab.store, 'agenda', saved)?.saved ?? true, true, where);
          assert.deepEqual([await daysSeenBy(gestor), await daysSeenBy(associada)], [expected, expected], where);
        }
        assert.equal((await read()).agenda.length, 3, mode);
      }
    });
  });
});

const MARCH = { from: '2099-03-01', to: '2099-03-31' };
const agendaOf = tab => createAgendaFeature({ store: tab.store, documentRef: { getElementById: () => null }, formatDate: String });
/** Abre a ocorrência do dia, salva como o formulário e devolve o aviso. */
async function saveOccurrence(tab, date, data) {
  const open = materializeCollection(tab.store.state.agenda, MARCH).find(item => item.date === date);
  assert.ok(open, `ocorrência em ${date}`);
  const saved = agendaOf(tab).saveRecord({ time: '09:00', date, ...data }, open);
  assert.equal(await tab.store.flush(), true, JSON.stringify(tab.store.lastFlush));
  return refusalNotice(tab.store, 'agenda', saved);
}
const splitAudit = state => state.audit.filter(entry => entry.action === 'Série de compromissos dividida').length;

test('REV41C-OBS-01: dividir a série de outra pessoa e retirar o processo não apaga as ocorrências de ninguém', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { socio: beatriz, associada: ana, gestor } = people;
    await inBothModes(async mode => {
      for (const editedAhead of [false, true]) {
        for (const fields of [loose, { process: MINE, processId: 'p-meu' }]) {
          const where = `${mode}, processo “${fields.process}”, ${editedAhead ? 'com' : 'sem'} ocorrência futura editada`;
          await write({ audit: [], processes: [officeCase('p-meu', MINE, beatriz, { responsibleUserIds: [beatriz.id, ana.id] })] });
          // Beatriz cria a série sem processo, e depois a liga a um que Ana também acessa.
          let tab = await openTab(beatriz, context.url);
          const series = agendaOf(tab).saveRecord({ title: 'Reunião', date: '2099-03-02', time: '09:00', recurrenceFrequency: 'weekly' }, {});
          await tab.flush();
          assert.equal(await saveOccurrence(tab, '2099-03-02', { title: 'Reunião', process: MINE, processId: 'p-meu', recurrenceScope: 'series' }), null, where);
          if (editedAhead) assert.equal(await saveOccurrence(tab, '2099-03-23', { title: 'Remarcada', date: '2099-03-24', process: MINE, processId: 'p-meu', recurrenceScope: 'single' }), null, where);
          const storedSeries = (await read()).agenda.find(item => item.id === series.id);
          assert.equal(storedSeries.ownerUserId, mode === 'enforced' ? beatriz.id : undefined, where);

          tab = await openTab(ana, context.url);
          assert.equal(await saveOccurrence(tab, '2099-03-16', { title: 'Seguintes', ...fields, recurrenceScope: 'following' }), null, where);
          const expected = ['03-02 Reunião', '03-09 Reunião', '03-16 Seguintes', editedAhead ? '03-24 Remarcada' : '03-23 Seguintes', '03-30 Seguintes'];
          for (const person of [gestor, beatriz, ana]) assert.deepEqual(await daysSeenBy(person), expected, `${where}: ${person.name}`);
          const stored = await read();
          assert.equal(splitAudit(stored), 1, where);
          const next = stored.agenda.find(item => item.recurrence?.splitFrom === series.id);
          if (mode === 'enforced') {
            // Sem outro caminho de acesso, responde pela série nova quem a gravou, e a dona da antiga continua a vê-la.
            assert.deepEqual([next.ownerUserId, next.followerUserIds], fields.process ? [beatriz.id, undefined] : [ana.id, [beatriz.id]], where);
          }
          // A aba de Ana não conhece esses campos: a gravação seguinte não os apaga.
          await tab.flush();
          assert.equal(await saveOccurrence(tab, '2099-03-30', { title: 'Última', ...fields, recurrenceScope: 'following' }), null, where);
          for (const person of [gestor, beatriz, ana]) assert.deepEqual(await daysSeenBy(person), [...expected.slice(0, 4), '03-30 Última'], `${where}: ${person.name}`);
        }
      }
      // Uma só ocorrência, com o processo retirado: a dona da série vê a mudança no dia dela.
      await write({ audit: [], processes: [officeCase('p-meu', MINE, ana)], agenda: [weekly('serie', { ownerUserId: beatriz.id, process: MINE, processId: 'p-meu' })] });
      assert.equal(await saveOccurrence(await openTab(ana, context.url), '2099-03-09', { title: 'Trocada', ...loose, recurrenceScope: 'single' }), null, mode);
      for (const person of [gestor, beatriz, ana]) assert.deepEqual(await daysSeenBy(person), ['03-02 Reunião', '03-09 Trocada', '03-16 Reunião'], `${mode}: ${person.name}`);
    });
  }, ['associada', 'socio', 'gestor']);
});

test('REV41C-OBS-01: série nova recusada por qualquer motivo desfaz a divisão inteira, nos dois modos, com aviso', async () => {
  const OWN = '5004444-12.2099.8.21.0001';
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: ana, secretaria, gestor } = people;
    await inBothModes(async mode => {
      const edited = { ...exceptionOf('x1', 'serie'), title: 'Remarcada', date: '2099-03-17', scope: 'office', process: MINE, processId: 'p-meu', recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-16' } };
      const office = {
        audit: [],
        processes: [officeCase('p-meu', MINE, ana), officeCase('p-alheio', OTHERS, null), { id: 'p-sigilo', number: SECRET, client: RESERVED, ...own(people.titular.id) }, { id: 'p-ana', number: OWN, client: 'Cliente Teste', ...own(ana.id) }],
        agenda: [weekly('serie', { process: MINE, processId: 'p-meu' }), edited]
      };
      for (const [label, fields, refused] of [
        ['particular de outra pessoa', { process: SECRET, processId: '' }, true],
        ['particular da própria pessoa', { process: OWN, processId: 'p-ana' }, true],
        ['processo do escritório sem acesso', { process: OTHERS, processId: 'p-alheio' }, mode === 'enforced']
      ]) {
        const where = `${mode}: ${label}`;
        await write(office);
        const before = (await read()).agenda;
        const tab = await openTab(ana, context.url);
        const notice = await saveOccurrence(tab, '2099-03-09', { title: 'Digitado', ...fields, recurrenceScope: 'following' });
        if (!refused) { assert.equal(notice, null, where); continue; }
        assert.deepEqual(notice, { saved: false, message: DISCARDED_SERIES_MESSAGE }, where);
        assert.deepEqual(tab.store.lastFlush.restoredRecords.map(item => item.id).sort(), ['serie', 'x1'], where);
        assert.deepEqual((await read()).agenda, before, `${where}: o acervo volta ao que estava gravado`);
        for (const person of [gestor, ana]) assert.deepEqual(await daysSeenBy(person), ['03-02 Reunião', '03-09 Reunião', '03-17 Remarcada'], `${where}: ${person.name}`);
        assert.equal(splitAudit(await read()), 0, `${where}: a auditoria não registra a divisão`);
        assert.equal(JSON.stringify([notice, tab.store.lastFlush]).includes(RESERVED), false, where);
        // Corrigido o processo no mesmo formulário, a divisão vale.
        assert.equal(await saveOccurrence(tab, '2099-03-09', { title: 'Corrigido', process: MINE, processId: 'p-meu', recurrenceScope: 'following' }), null, where);
        assert.deepEqual(await daysSeenBy(gestor), ['03-02 Reunião', '03-09 Corrigido', '03-17 Remarcada'], where);
      }
      // Quem não pode mais criar particular não perde a série particular que já tinha.
      await write({ audit: [], agenda: [{ ...weekly('serie'), ...own(secretaria.id) }] });
      const notice = await saveOccurrence(await openTab(secretaria, context.url), '2099-03-09', { title: 'Digitado', recurrenceScope: 'following' });
      assert.equal(notice?.saved, false, mode);
      assert.deepEqual(await daysSeenBy(secretaria), WHOLE, mode);
    });
  }, ['associada', 'secretaria', 'gestor']);
});

test('REV41C-OBS-01: divisões seguidas no mesmo envio são desfeitas juntas, e outra edição do envio continua valendo', () => {
  const until = (series, date) => ({ ...series, recurrence: { ...series.recurrence, rule: { frequency: 'weekly', interval: 1, until: date } } });
  const from = (id, origin, start) => weekly(id, { date: start, recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: id, startDate: start, ...(origin ? { splitFrom: origin } : {}) } });
  const [a, b] = [weekly('a'), weekly('b')];
  const run = (sent, kept) => {
    const [current, next] = [{ agenda: [a, b] }, { agenda: sent.filter(item => kept.includes(item.id)) }];
    const restored = undoIncompleteSplits(current, next, submittedSeries({ agenda: sent }, current));
    return [restored, next.agenda.map(item => `${item.id} ${item.recurrence.rule?.until || ''}`.trim())];
  };
  const chain = [until(a, '2099-03-08'), until(b, '2099-03-08'), until(from('a2', 'a', '2099-03-09'), '2099-03-15'), from('a3', 'a2', '2099-03-16'), from('b2', 'b', '2099-03-09')];
  assert.deepEqual(run(chain, ['a', 'b', 'a2', 'a3', 'b2']), [[], ['a 2099-03-08', 'b 2099-03-08', 'a2 2099-03-15', 'a3', 'b2']], 'tudo aceito');
  for (const missing of ['a2', 'a3']) assert.deepEqual(run(chain, ['a', 'b', 'a2', 'a3', 'b2'].filter(id => id !== missing)), [['a'], ['a', 'b 2099-03-08', 'b2']], missing);
  // A aba antiga não diz a origem: volta a série encerrada que nenhuma outra divisão explica.
  const old = [until(a, '2099-03-08'), until(b, '2099-03-08'), from('a2', '', '2099-03-09'), from('b2', 'b', '2099-03-09')];
  assert.deepEqual(run(old, ['a', 'b', 'b2']), [['a'], ['a', 'b 2099-03-08', 'b2']]);
  // Série nova recusada que não saiu de nenhuma: nada mais muda. Ocorrência nova dela também não fica solta.
  assert.deepEqual(run([{ ...a, title: 'Outro' }, b, from('c', '', '2099-03-09'), { ...exceptionOf('x', 'c') }], ['a', 'b', 'x']), [[], ['a', 'b']]);
  // Apontar para uma série que não foi encerrada não a devolve nem a cita na resposta.
  assert.deepEqual(run([a, b, from('c', 'b', '2099-03-09')], ['a', 'b']), [[], ['a', 'b']]);
});

test('REV41C-OBS-01: em registro novo, a dona que a tela informa não vale, nos dois modos', async () => {
  await scenario(async ({ people, read, write, inBothModes }) => {
    const { associada: ana, socio: beatriz } = people;
    await inBothModes(async mode => {
      const enforced = mode === 'enforced';
      const records = more => ({ contacts: { id: 'c', name: 'Contato Teste', ...more }, leads: { id: 'l', client: 'Interessado Teste', status: 'novo', ...more }, agenda: { id: 'a', title: 'Compromisso', date: '2099-03-01', ...more } });
      for (const [label, link, owner] of [['sem processo', {}, enforced ? ana.id : undefined], ['com processo que ela acessa', { process: MINE, processId: 'p-meu' }, undefined]]) {
        await write({ audit: [], processes: [officeCase('p-meu', MINE, ana)] });
        const answer = await ana.save(state => { for (const [collection, record] of Object.entries(records({ ...link, ownerUserId: beatriz.id }))) state[collection].push(record); });
        assert.equal(answer.discardedCollections, undefined, `${mode}: ${label}`);
        const stored = await read();
        for (const collection of ['contacts', 'leads', 'agenda']) assert.deepEqual([stored[collection].length, stored[collection][0].ownerUserId], [1, owner], `${mode}/${collection}: ${label}`);
        const seen = (await beatriz.state()).state;
        if (enforced) assert.deepEqual([seen.contacts.length, seen.agenda.length], [0, 0], `${label}: não aparece para quem foi apontada`);
      }
    });
  }, ['associada', 'socio']);
});

test('REV41C-OBS-06: série recusada não conta como criada no mesmo envio, e a ocorrência dela não entra', async () => {
  await scenario(async ({ people, read, write, inBothModes }) => {
    const { associada } = people;
    await inBothModes(async mode => {
      if (mode === 'shadow') return;
      for (const reverse of [false, true]) {
        await write({ audit: [], processes: [officeCase('p-alheio', OTHERS, null)] });
        const pair = [weekly('nova', { process: OTHERS, processId: 'p-alheio' }), exceptionOf('x1', 'nova')];
        const answer = await associada.save(state => { state.agenda.push(...(reverse ? pair.reverse() : pair)); });
        assert.deepEqual([answer.discardedCollections, (await read()).agenda], [['agenda'], []]);
      }
    });
  }, ['associada']);
  // A regra vale já na fusão, sem depender da conferência que desfaz a divisão depois dela.
  const current = { processes: [officeCase('p-alheio', OTHERS, null)], agenda: [] };
  const merged = agenda => mergeVisibleClientState(current, { ...current, agenda }, { id: 'u-1', permissions: [] }).agenda.map(item => item.id);
  assert.deepEqual(merged([weekly('nova', { process: OTHERS, processId: 'p-alheio' }), exceptionOf('x1', 'nova')]), []);
  assert.deepEqual(merged([exceptionOf('x1', 'nova'), weekly('nova')]).sort(), ['nova', 'x1']);
});

/** Segundas de março de 2099, sem fim. */
const mondays = (id, more = {}) => weekly(id, { recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: id, startDate: '2099-03-02' }, ...more });
const FIVE = ['03-02 Reunião', '03-09 Reunião', '03-16 Reunião', '03-23 Reunião', '03-30 Reunião'];
/** Preenche o formulário da ocorrência do dia, sem gravar ainda: duas edições podem ir no mesmo envio. */
function typeOccurrence(tab, date, data) {
  const open = materializeCollection(tab.store.state.agenda, MARCH).find(item => item.date === date);
  assert.ok(open, `ocorrência em ${date}`);
  const saved = agendaOf(tab).saveRecord({ time: '09:00', date, ...data }, open);
  assert.ok(saved, `edição em ${date}`);
  return saved;
}

test('REV41D-OBS-01: se a série antiga não fica encerrada, a divisão é desfeita, e nenhum dia aparece em dobro', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: ana, socio: beatriz, gestor } = people;
    await inBothModes(async mode => {
      const linked = { process: MINE, processId: 'p-meu' };
      // "Toda a série" com o número de um processo particular alheio e, antes de gravar, "Esta e as seguintes" com o certo.
      await write({ audit: [], processes: [officeCase('p-meu', MINE, ana), { id: 'p-sigilo', number: SECRET, client: RESERVED, ...own(people.titular.id) }], agenda: [mondays('serie', linked)] });
      let before = (await read()).agenda;
      let tab = await openTab(ana, context.url);
      typeOccurrence(tab, '2099-03-02', { title: 'Reunião', process: SECRET, processId: '', recurrenceScope: 'series' });
      const next = typeOccurrence(tab, '2099-03-16', { title: 'Seguintes', ...linked, recurrenceScope: 'following' });
      assert.equal(await tab.store.flush(), true);
      assert.deepEqual(refusalNotice(tab.store, 'agenda', next), { saved: false, message: DISCARDED_SERIES_MESSAGE }, mode);
      assert.equal(JSON.stringify(tab.store.lastFlush).includes(RESERVED), false, mode);
      assert.deepEqual((await read()).agenda, before, `${mode}: o acervo volta ao que estava gravado`);
      for (const person of [gestor, ana]) assert.deepEqual(await daysSeenBy(person), FIVE, `${mode}: ${person.name}`);
      assert.equal(splitAudit(await read()), 0, mode);
      // Repetida com o processo certo, a divisão vale.
      assert.equal(await saveOccurrence(tab, '2099-03-16', { title: 'Seguintes', ...linked, recurrenceScope: 'following' }), null, mode);
      assert.deepEqual(await daysSeenBy(gestor), [...FIVE.slice(0, 2), '03-16 Seguintes', '03-23 Seguintes', '03-30 Seguintes'], mode);

      // Ana perde o acesso com a aba aberta e divide a série de Beatriz, retirando o processo.
      if (mode === 'shadow') return;
      await write({ audit: [], processes: [officeCase('p-meu', MINE, beatriz, { responsibleUserIds: [beatriz.id, ana.id] })], agenda: [mondays('serie', { ownerUserId: beatriz.id, ...linked })] });
      tab = await openTab(ana, context.url);
      const stored = await read();
      await write({ audit: [], processes: stored.processes.map(item => ({ ...item, responsibleUserIds: [beatriz.id] })), agenda: stored.agenda });
      before = (await read()).agenda;
      const late = typeOccurrence(tab, '2099-03-16', { title: 'Seguintes', ...loose, recurrenceScope: 'following' });
      assert.equal(await tab.store.flush(), true);
      assert.equal(refusalNotice(tab.store, 'agenda', late)?.saved, false);
      assert.deepEqual((await read()).agenda, before);
      for (const person of [gestor, beatriz]) assert.deepEqual(await daysSeenBy(person), FIVE, person.name);
      assert.deepEqual(await daysSeenBy(ana), []);
    });
  }, ['associada', 'socio', 'gestor']);
});

test('REV41E-OBS-04: se um colega já dividiu a série, vale a divisão dele, e o aviso não culpa a falta de acesso', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: ana, socio: beatriz, gestor } = people;
    await inBothModes(async mode => {
      const linked = { process: MINE, processId: 'p-meu' };
      await write({ audit: [], processes: [officeCase('p-meu', MINE, ana, { responsibleUserIds: [ana.id, beatriz.id] })], agenda: [mondays('serie', linked)] });
      const late = await openTab(ana, context.url);
      // Beatriz grava pela rota: o Store do teste é um só, e a aba de Ana precisa continuar como foi aberta.
      const answer = await beatriz.save(state => { state.agenda = applyRecurrenceEdit({ items: state.agenda, masterId: 'serie', occurrenceDate: '2099-03-16', scope: 'following', patch: { title: 'De Beatriz' }, createId: () => 'de-beatriz' }).items; });
      assert.equal(answer.discardedCollections, undefined, mode);
      const stored = (await read()).agenda;
      const notice = await saveOccurrence(late, '2099-03-16', { title: 'De Ana', ...linked, recurrenceScope: 'following' });
      assert.deepEqual(notice, { saved: false, message: DISCARDED_SERIES_MESSAGE }, mode);
      assert.doesNotMatch(notice.message, /acesso|permite|colega|particular/, mode);
      assert.deepEqual((await read()).agenda, stored, `${mode}: a divisão de Beatriz continua como estava`);
      for (const person of [gestor, beatriz, ana]) assert.deepEqual(await daysSeenBy(person), [...FIVE.slice(0, 2), '03-16 De Beatriz', '03-23 De Beatriz', '03-30 De Beatriz'], `${mode}: ${person.name}`);
      // Com a página atualizada, a mesma mudança é aceita.
      assert.equal(await saveOccurrence(await openTab(ana, context.url), '2099-03-16', { title: 'De Ana', ...linked, recurrenceScope: 'series' }), null, mode);
    });
  }, ['associada', 'socio', 'gestor']);
  // O motivo certo continua nos outros registros; só a parte de uma série recebe o aviso dela.
  const notice = (collection, record) => refusalNotice({ state: { [collection]: [] }, lastFlush: { discardedCollections: [collection] } }, collection, { id: 'x', ...record });
  assert.equal(notice('agenda', { recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-16' } }).message, DISCARDED_SERIES_MESSAGE);
  assert.equal(notice('agenda', { recurrence: { seriesId: 'x', rule: { frequency: 'weekly' } } }).message, DISCARDED_RECORD_MESSAGE);
  for (const collection of ['agenda', 'tasks', 'leads', 'intimations']) assert.equal(notice(collection, {}).message, DISCARDED_RECORD_MESSAGE, collection);
  for (const collection of ['contacts', 'processes']) assert.equal(notice(collection, {}).message, DISCARDED_CADASTRO_MESSAGE, collection);
});

test('REV41D-OBS-01: a conferência distingue a série que continua da que foi encerrada, movida, excluída ou deixou de repetir', () => {
  const rule = (more = {}) => ({ frequency: 'weekly', interval: 1, ...more });
  const series = (id, until, start = '2099-03-02', splitFrom = '') => weekly(id, { date: start, recurrence: { rule: rule(until ? { until } : {}), seriesId: id, startDate: start, ...(splitFrom ? { splitFrom } : {}) } });
  const run = (official, kept, sent) => {
    const [current, next] = [{ agenda: official }, { agenda: structuredClone(kept) }];
    return [undoIncompleteSplits(current, next, submittedSeries({ agenda: sent || kept }, current)), next.agenda.map(item => item.id)];
  };
  const tail = series('nova', '', '2099-03-16', 'serie');
  for (const [label, official, kept, ids] of [
    ['voltou como estava, sem fim', series('serie'), series('serie'), ['serie']],
    ['voltou como estava, com fim', series('serie', '2099-04-27'), series('serie', '2099-04-27'), ['serie']],
    ['ficou sem o fim que tinha', series('serie', '2099-04-27'), series('serie'), ['serie']],
    ['encerrada', series('serie'), series('serie', '2099-03-15'), ['serie', 'nova']],
    ['encerrada antes do fim que tinha', series('serie', '2099-04-27'), series('serie', '2099-03-15'), ['serie', 'nova']],
    ['movida e encerrada no fim que já tinha', series('serie', '2099-03-15'), series('serie', '2099-03-15', '2099-03-03'), ['serie', 'nova']],
    ['deixou de repetir', series('serie'), { ...series('serie'), recurrence: undefined }, ['serie', 'nova']]
  ]) assert.deepEqual(run([official], [kept, tail])[1], ids, label);
  // A série original que a pessoa ou um colega excluiu não impede a continuação.
  assert.deepEqual(run([series('serie')], [tail]), [[], ['nova']]);
  assert.deepEqual(run([], [tail]), [[], ['nova']]);
  // A divisão seguinte, saída da que foi desfeita, também sai; a de outra série fica.
  const others = [series('outra', '2099-03-08'), series('outra-2', '', '2099-03-09', 'outra')];
  assert.deepEqual(run([series('serie'), series('outra')], [series('serie'), series('nova', '2099-03-22', '2099-03-16', 'serie'), series('nova-2', '', '2099-03-23', 'nova'), ...others]), [[], ['serie', 'outra', 'outra-2']]);
});

test('REV41D-OBS-02: com duas edições no mesmo envio, a dona da série continua vendo tudo, e nada muda de dona', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: ana, socio: beatriz, gestor } = people;
    await inBothModes(async mode => {
      for (const [label, steps, expected] of [
        ['duas divisões', [['2099-03-16', { title: 'Terceira', recurrenceScope: 'following' }], ['2099-03-23', { title: 'Quarta', recurrenceScope: 'following' }]], ['03-16 Terceira', '03-23 Quarta', '03-30 Quarta']],
        ['três divisões', [['2099-03-16', { title: 'Terceira', recurrenceScope: 'following' }], ['2099-03-23', { title: 'Quarta', recurrenceScope: 'following' }], ['2099-03-30', { title: 'Quinta', recurrenceScope: 'following' }]], ['03-16 Terceira', '03-23 Quarta', '03-30 Quinta']],
        ['divisão e ocorrência da série nova', [['2099-03-16', { title: 'Terceira', recurrenceScope: 'following' }], ['2099-03-23', { title: 'Só esta', recurrenceScope: 'single' }]], ['03-16 Terceira', '03-23 Só esta', '03-30 Terceira']]
      ]) {
        const where = `${mode}: ${label}`;
        await write({ audit: [], agenda: [mondays('serie', { ownerUserId: beatriz.id, followerUserIds: [ana.id] })] });
        const tab = await openTab(ana, context.url);
        const saved = steps.map(([date, data]) => typeOccurrence(tab, date, data));
        assert.equal(await tab.store.flush(), true, where);
        for (const record of saved) assert.equal(refusalNotice(tab.store, 'agenda', record), null, where);
        const days = [...FIVE.slice(0, 2), ...expected];
        for (const person of [gestor, beatriz, ana]) assert.deepEqual(await daysSeenBy(person), days, `${where}: ${person.name}`);
        const stored = (await read()).agenda;
        assert.equal(stored.length, steps.length + 1, where);
        for (const item of stored) assert.deepEqual([item.ownerUserId, item.followerUserIds], [beatriz.id, [ana.id]], `${where}: ${item.title}`);
      }
    });
  }, ['associada', 'socio', 'gestor']);
});

/** O que as duas fusões, a de `enforced` e a de `shadow`, gravam quando a pessoa `u-1` envia compromissos novos. */
const mergedAgenda = (merge, stored, sent, options) => merge({ processes: [], agenda: stored }, { processes: [], agenda: sent }, { id: 'u-1', permissions: [] }, options).agenda;
const continuation = (id, origin, more = {}) => mondays(id, { recurrence: { ...mondays(id).recurrence, splitFrom: origin }, ...more });

test('REV41D-OBS-02: a origem é seguida até a série gravada, em qualquer ordem, sem laço e sem ficar lenta', () => {
  const stored = mondays('serie', { ownerUserId: 'u-2', followerUserIds: ['u-1'] });
  const chain = [continuation('b', 'serie'), continuation('c', 'b'), exceptionOf('x', 'c')];
  for (const merge of [mergeVisibleClientState, mergePrivateScopeState]) {
    for (const sent of [chain, [...chain].reverse()]) {
      assert.deepEqual(mergedAgenda(merge, [stored], [stored, ...sent]).filter(item => item.id !== 'serie').map(item => [item.id, item.ownerUserId, item.followerUserIds]).sort(), ['b', 'c', 'x'].map(id => [id, 'u-2', ['u-1']]), merge.name);
    }
    // Duas séries que dizem sair uma da outra não têm origem gravada.
    const circle = mergedAgenda(merge, [stored], [stored, continuation('b', 'c', { ownerUserId: 'u-2' }), continuation('c', 'b', { ownerUserId: 'u-2' })]);
    assert.deepEqual(circle.filter(item => item.id !== 'serie').map(item => item.ownerUserId === 'u-2'), [false, false], merge.name);
  }
  // Cadeia longa, enviada do fim para o começo: resolver cada uma do zero custaria 200 milhões de passos.
  const long = Array.from({ length: 20_000 }, (_, index) => continuation(`s${index}`, index ? `s${index - 1}` : 'serie')).reverse();
  const started = performance.now();
  assert.equal(mergedAgenda(mergePrivateScopeState, [stored], [stored, ...long]).filter(item => item.ownerUserId === 'u-2').length, long.length + 1);
  const current = { agenda: [stored] };
  const next = { agenda: [stored, ...long] };
  undoIncompleteSplits(current, next, submittedSeries({ agenda: next.agenda }, current));
  assert.deepEqual(next.agenda.map(item => item.id), ['serie']);
  assert.ok(performance.now() - started < 5_000, `${Math.round(performance.now() - started)} ms`);
});

test('REV41D-OBS-05: a série nova não herda a dona de série que a pessoa não vê, nem a de série particular', async () => {
  const hidden = mondays('serie', { ownerUserId: 'u-2', followerUserIds: ['u-3'] });
  for (const sent of [[continuation('b', 'serie')], [continuation('b', 'serie'), continuation('c', 'b')], [continuation('b', 'serie', { ownerUserId: 'u-2' })]]) {
    const kept = mergedAgenda(mergeVisibleClientState, [hidden], sent).filter(item => item.id !== 'serie');
    assert.deepEqual(kept.map(item => [item.ownerUserId, item.followerUserIds]), sent.map(() => ['u-1', undefined]), 'enforced: quem gravou é a dona');
  }
  const secret = mondays('serie', { scope: 'private', privateOwnerUserId: 'u-2', ownerUserId: 'u-2', followerUserIds: ['u-3'] });
  for (const merge of [mergeVisibleClientState, mergePrivateScopeState]) {
    const kept = mergedAgenda(merge, [secret], [continuation('b', 'serie', { ownerUserId: 'u-2' })]).filter(item => item.id !== 'serie');
    assert.deepEqual(kept.map(item => [item.id, item.ownerUserId === 'u-2', item.followerUserIds]), [['b', false, undefined]], merge.name);
  }

  // Pela rota, com o envio forjado: nada aparece na agenda da dona, e a série dela não muda.
  await scenario(async ({ people, read, write, inBothModes }) => {
    const { associada: ana, socio: beatriz } = people;
    await inBothModes(async mode => {
      for (const [label, access] of [['particular', own(beatriz.id)], ...(mode === 'enforced' ? [['sem acesso', { ownerUserId: beatriz.id }]] : [])]) {
        await write({ audit: [], agenda: [mondays('serie', access)] });
        const before = (await read()).agenda;
        const answer = await ana.save(state => { state.agenda.push(continuation('forjada', 'serie', { title: 'Forjada', ownerUserId: beatriz.id })); });
        assert.deepEqual((await read()).agenda, before, `${mode}: ${label}`);
        assert.deepEqual(await daysSeenBy(beatriz), FIVE, `${mode}: ${label}`);
        assert.deepEqual([answer.discardedCollections, answer.restoredRecords || []], [['agenda'], []], `${mode}: ${label}: a resposta não cita a série`);
      }
    });
  }, ['associada', 'socio']);
});

test('REV41D-OBS-05: na aba aberta antes da atualização, a série que só mudou de início não conta como encerrada', () => {
  const series = (id, start, until, splitFrom) => weekly(id, { date: start, recurrence: { rule: { frequency: 'weekly', interval: 1, ...(until ? { until } : {}) }, seriesId: id, startDate: start, ...(splitFrom ? { splitFrom } : {}) } });
  const [divided, moved] = [series('dividida', '2099-03-02', '2099-04-27'), series('movida', '2099-03-09', '2099-04-27')];
  const sent = [series('dividida', '2099-03-02', '2099-03-15'), series('movida', '2099-03-02', '2099-04-20'), series('nova', '2099-03-16', '2099-04-27')];
  const current = { agenda: [divided, moved] };
  const next = { agenda: sent.filter(item => item.id !== 'nova') };
  assert.deepEqual(undoIncompleteSplits(current, next, submittedSeries({ agenda: sent }, current)), ['dividida']);
  assert.deepEqual(next.agenda, [divided, sent[1]]);
});

test('REV41B-OBS-04: lançamento financeiro ligado ao particular de outra pessoa volta à versão gravada, com aviso', async () => {
  // O financeiro é recurso Pro: sem ele, o servidor devolve as coleções inteiras, e esta regra não seria exercitada.
  await scenario(async ({ people, read, write, inBothModes }) => {
    const { financeiro, associada } = people;
    await inBothModes(async mode => {
      const entry = { id: 'lancamento', type: 'receita', description: 'Honorários Teste', amount: 100, date: '2099-03-01', status: 'pendente', createdByUserId: financeiro.id };
      await write({ audit: [], processes: [{ id: 'p-sigilo', number: SECRET, client: RESERVED, ...own(associada.id) }], financialEntries: [entry] });
      const answer = await financeiro.save(state => { Object.assign(state.financialEntries[0], { amount: 999, processId: 'p-sigilo', process: SECRET }); });
      const stored = (await read()).financialEntries;
      assert.deepEqual(stored.map(item => [item.id, item.amount, item.processId ?? null]), [['lancamento', 100, null]], mode);
      assert.deepEqual([answer.discardedCollections, answer.restoredRecords], [['financialEntries'], [{ collection: 'financialEntries', id: 'lancamento' }]], mode);
      assert.equal(JSON.stringify(answer).includes(RESERVED), false, mode);
    });
    await write({ financialEntries: [] });
  }, ['financeiro', 'associada'], { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
});

test('REV41B-OBS-04: o registro que a tela enviou e uma regra retirou volta ao acervo, e só a ausência no envio conta como exclusão', () => {
  const [sent, absent, unseen] = ['enviado', 'ausente', 'oculto'].map(id => ({ id, scope: 'office' }));
  const run = submitted => {
    const next = { tasks: [] };
    const report = restoreRecordsUnseenByClient({ tasks: [sent, absent, unseen] }, next, { tasks: [sent, absent] }, submitted);
    return [next.tasks.map(item => item.id), report];
  };
  assert.deepEqual(run({ tasks: [{ id: ' enviado ', scope: 'office' }] }), [['enviado', 'oculto'], { restored: [{ collection: 'tasks', count: 2 }], removed: [{ collection: 'tasks', count: 1 }] }]);
  assert.deepEqual(run(null)[0], ['oculto']);
});
