/**
 * Rodadas 41B e 41C — R41A-P1-01, REV40J-OBS-01, REV40J-OBS-02, R40K-F-03, R41A-P2-07, REV41B-BLK-03 e OBS-04: a edição que tira o acesso de quem
 * edita grava o registro em vez de apagá-lo; a recusa devolve a versão gravada e aparece no formulário; e quem
 * cadastra continua vendo o que cadastrou. Store e servidor reais, nos dois modos de acesso.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DISCARDED_CADASTRO_MESSAGE, DISCARDED_RECORD_MESSAGE, RELEASED_RECORD_MESSAGE, RESTORED_RECORD_MESSAGE, refusalNotice } from '../js/core/client-reconciliation.js';
import { materializeCollection } from '../js/core/recurrence.js';
import { createAgendaFeature } from '../js/features/agenda.js';
import { restoreRecordsUnseenByClient } from '../lib/office/access-control.mjs';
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
