/**
 * Rodada 40I — REV40H-OBS-01 e REV40H-OBS-05: a coleta retira da tarefa e do compromisso criados por pessoa o nome
 * particular que a tela antiga copiou, e mantém o cliente digitado ou comprovado pelo escritório.
 * Sem rede e sem certificado.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { markNewClient } from '../js/core/client-reconciliation.js';
import { applyContactAutoLinks, planContactAutoLinks } from '../lib/contacts/auto-link.mjs';
import { filterPrivateScopeState } from '../lib/office/access-control.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { planReservedClientRelease, releaseReservedClients } from '../lib/office/reserved-client.mjs';
import { officeWithMembers } from './r40b-office.mjs';
import { CNJ, COLLECTORS, PORTAL, collectTimes, loadWithOldScreen } from './r40i-collect.mjs';

const RESERVED = 'ZZDONA CLIENTE';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const AT = '2099-12-02T10:00:00.000Z';
const own = { scope: 'private', privateOwnerUserId: 'dona' };
const officeProcess = { id: 'p-escritorio', number: CNJ, client: '', portalId: PORTAL, scope: 'office' };
const ownProcess = { id: 'p-dona', number: CNJ, client: RESERVED, contactId: 'c-dona', portalId: PORTAL, ...own };
const ownContact = { id: 'c-dona', name: RESERVED, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...own };
const homonym = { id: 'c-escritorio', name: RESERVED, contactRole: 'cliente', scope: 'office' };
const history = [{ at: AT, action: 'Tarefa atribuída', actor: 'Pessoa Titular' }];
const publication = { id: 'pub-1', externalId: 'eproc:antiga', source: 'eproc', process: CNJ, processId: 'p-escritorio', title: 'Intimação', client: '', scope: 'office' };
const fromPublication = { id: 'task-1', title: 'Contestar', process: CNJ, processId: 'p-escritorio', client: '', intimationId: 'pub-1', sourceIntimationId: 'pub-1', status: 'a_fazer', history, scope: 'office' };
const loose = { id: 'task-2', title: 'Ligar para o cliente', process: CNJ, processId: 'p-escritorio', client: '', status: 'a_fazer', history, scope: 'office' };
const appointment = { id: 'agenda-1', title: 'Reunião', date: '2099-12-20', process: CNJ, processId: 'p-escritorio', client: '', scope: 'office' };
const stateWith = (more = {}) => structuredClone({ processes: [ownProcess, officeProcess], contacts: [ownContact], intimations: [publication], tasks: [fromPublication, loose], agenda: [appointment], documents: [], communications: [], audit: [], terms: [], settings: {}, ...more });
const viewOf = (state, id) => filterPrivateScopeState(applyMonitoringScopes(structuredClone(state)), { id, role: id === 'dona' ? 'user' : 'master_admin', username: id, displayName: id, officePermissions: [], permissions: [] }, { teams: [] });
const records = state => [...state.intimations, ...state.tasks, ...state.agenda];
const clientOf = (state, id) => records(state).find(item => item.id === id)?.client;
const IDS = ['pub-1', 'task-1', 'task-2', 'agenda-1'];

test('REV40H-OBS-01: o nome que a tela antiga copiou sai também da tarefa e do compromisso criados por pessoa, em três coletas', async () => {
  for (const name of Object.keys(COLLECTORS)) {
    for (const contacts of [[ownContact], [ownContact, homonym], [homonym, ownContact]]) {
      const label = `${name}, ${contacts.map(item => item.id)}`;
      const contaminated = loadWithOldScreen(stateWith({ contacts }));
      assert.deepEqual(IDS.map(id => clientOf(contaminated, id)), IDS.map(() => RESERVED), 'a tela antiga copiou o nome');
      const state = await collectTimes(name, contaminated, 3, (current, round) => {
        assert.deepEqual(IDS.map(id => clientOf(viewOf(current, 'titular'), id)), IDS.map(() => ''), `${label}, coleta ${round + 1}`);
      });
      assert.equal(JSON.stringify({ ...viewOf(state, 'titular'), contacts: [] }).includes(RESERVED), false, label);
      assert.equal(viewOf(state, 'dona').processes.find(item => item.id === 'p-dona').client, RESERVED, 'a dona continua com o cliente dela');
      assert.equal(records(state).find(item => item.id === 'task-1').processId, 'p-escritorio');
    }
  }
});

test('REV40H-OBS-01: a ordem dos registros não muda o resultado, e o que é do escritório continua', () => {
  const cases = {
    'cliente digitado na tarefa': [state => { state.tasks[0].clientTypedAt = AT; }, IDS.map(() => RESERVED)],
    'cliente do processo do escritório': [state => { state.processes.find(item => item.scope === 'office').client = RESERVED; }, IDS.map(() => RESERVED)],
    'contato do escritório ligado ao número': [state => { state.contacts.push({ ...homonym, relatedProcessNumbers: [CNJ] }); }, IDS.map(() => RESERVED)],
    'contato que uma pessoa ligou à tarefa': [state => { state.contacts.push(homonym); state.tasks[1].contactId = 'c-escritorio'; }, IDS.map(() => RESERVED)],
    'outro cliente na tarefa e no compromisso': [state => { state.tasks[0].client = OFFICE_CLIENT; state.agenda[0].client = OFFICE_CLIENT; }, ['', OFFICE_CLIENT, '', OFFICE_CLIENT]],
    // Limite declarado: sem publicação coletada que mostre a cópia, nada distingue o nome copiado do digitado.
    'só a tarefa e o compromisso da pessoa': [state => { state.intimations = []; }, [undefined, RESERVED, RESERVED, RESERVED]],
    'publicação cadastrada por pessoa': [state => { Object.assign(state.intimations[0], { id: 'int-1', externalId: '' }); }, [undefined, RESERVED, RESERVED, RESERVED]]
  };
  for (const [label, [change, expected]] of Object.entries(cases)) {
    for (const reversed of [false, true]) {
      const state = loadWithOldScreen(stateWith());
      change(state);
      if (reversed) for (const key of ['processes', 'contacts', 'intimations', 'tasks', 'agenda']) state[key].reverse();
      releaseReservedClients(state, [CNJ]);
      assert.deepEqual(IDS.map(id => clientOf(state, id)), expected, `${label}${reversed ? ', invertido' : ''}`);
      assert.equal(planReservedClientRelease(state, [CNJ]).size, 0, `${label}: repetir não muda`);
    }
  }
});

test('REV40H-OBS-01: a publicação contaminada só fica com o nome se uma pessoa a ligou ao contato homônimo do escritório', () => {
  // Vínculo automático por nome: o contato foi achado pelo próprio nome que entrou errado, e sai com ele.
  const automatic = loadWithOldScreen(stateWith({ contacts: [ownContact, homonym] }));
  applyContactAutoLinks(automatic, planContactAutoLinks(automatic));
  assert.deepEqual([automatic.intimations[0].contactId, automatic.intimations[0].autoLinkedBy], ['c-escritorio', 'correspondência exata (nome)']);
  releaseReservedClients(automatic, [CNJ]);
  assert.deepEqual(IDS.map(id => clientOf(automatic, id)), IDS.map(() => ''));
  assert.deepEqual([automatic.intimations[0].contactId, automatic.intimations[0].autoLinkedAt, automatic.intimations[0].autoLinkedBy], ['', undefined, undefined]);
  // A pessoa escolheu o contato, ou o documento confere: o cliente é do escritório, também nos outros registros do número.
  for (const evidence of [{}, { autoLinkedAt: AT, autoLinkedBy: 'correspondência exata (documento)' }]) {
    const chosen = loadWithOldScreen(stateWith({ contacts: [ownContact, homonym] }));
    Object.assign(chosen.intimations[0], { contactId: 'c-escritorio', ...evidence });
    assert.equal(planReservedClientRelease(chosen, [CNJ]).size, 0);
  }
  // Ligado ao número, o contato prova o cliente mesmo que o vínculo tenha sido automático.
  const related = loadWithOldScreen(stateWith({ contacts: [ownContact, { ...homonym, relatedProcessNumbers: [CNJ] }] }));
  applyContactAutoLinks(related, planContactAutoLinks(related));
  assert.equal(planReservedClientRelease(related, [CNJ]).size, 0);
});

test('REV40H-OBS-05: contato apagado não leva junto o cliente que alguém digitou ou que o escritório comprova', async () => {
  const base = { ...loose, client: RESERVED, contactId: 'c-apagado', clientContactId: 'c-apagado' };
  for (const name of Object.keys(COLLECTORS)) {
    const typed = await collectTimes(name, stateWith({ tasks: [{ ...base, clientTypedAt: AT }] }));
    assert.deepEqual([clientOf(typed, 'task-2'), typed.tasks.find(item => item.id === 'task-2').contactId, typed.tasks.find(item => item.id === 'task-2').clientTypedAt], [RESERVED, '', AT], name);
    const untyped = await collectTimes(name, stateWith({ tasks: [base] }));
    assert.equal(clientOf(untyped, 'task-2'), '', `${name}: sem a data, o nome do particular sai`);
  }
  const process = stateWith({ processes: [ownProcess, { ...officeProcess, client: RESERVED, contactId: 'c-apagado', clientTypedAt: AT }] });
  releaseReservedClients(process, [CNJ]);
  assert.deepEqual([process.processes[1].client, process.processes[1].contactId], [RESERVED, '']);
  // Com o contato particular ainda no acervo, a data não basta: o vínculo é que esconde o registro.
  const pointed = stateWith({ tasks: [{ ...base, contactId: 'c-dona', clientContactId: '', clientTypedAt: AT }] });
  releaseReservedClients(pointed, [CNJ]);
  assert.deepEqual([clientOf(pointed, 'task-2'), pointed.tasks[0].contactId, pointed.tasks[0].clientTypedAt], ['', '', undefined]);
});

test('REV40H-OBS-01: a tela marca como digitado só o cliente que a pessoa informou no registro novo', () => {
  const processes = [ownProcess, { ...officeProcess, client: OFFICE_CLIENT }];
  const mark = (created, defaults = {}) => { const list = [structuredClone(created)]; return [markNewClient(list, created, defaults, processes, AT), list[0].clientTypedAt]; };
  const created = { id: 'task-nova', process: CNJ, client: 'Cliente Novo', scope: 'office' };
  assert.deepEqual(mark(created), [true, AT]);
  assert.deepEqual(mark({ ...created, client: OFFICE_CLIENT }), [false, undefined], 'veio do processo escolhido');
  assert.deepEqual(mark(created, { client: 'cliente  novo' }), [false, undefined], 'o formulário já trazia');
  for (const client of ['', 'sem cliente']) assert.deepEqual(mark({ ...created, client }), [false, undefined]);
  assert.deepEqual(mark(created, { id: 'task-nova' }), [false, undefined], 'registro já gravado usa a outra regra');
  assert.equal(markNewClient([], null, {}, processes, AT), false);
});

test('REV40H-OBS-01, por rota: a tarefa criada da publicação ganha a data quando o cliente foi digitado, e a coleta a respeita', async () => {
  const { context, people } = await officeWithMembers(['associada', 'estagiario']);
  try {
    const { titular, associada: dona, estagiario } = people;
    const cipher = await context.crypto();
    const read = async () => JSON.parse(cipher.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted));
    const mutate = async edit => { const state = applyMonitoringScopes(await read()); await context.writeState(await edit(state) || state); };
    const owned = record => ({ ...record, privateOwnerUserId: dona.id });
    const create = async (person, id, client, pub = 'pub-1') => {
      const { revision } = await person.state();
      const res = await person.post(`/api/publications/${pub}/task`, { revision, task: { id, title: 'Contestar', process: CNJ, client, clientTypedAt: '1999-01-01T00:00:00.000Z' } });
      const body = await res.json();
      assert.equal(res.status, 201, JSON.stringify(body));
      return body.task;
    };
    for (const name of Object.keys(COLLECTORS)) {
      await mutate(state => { Object.assign(state, structuredClone({
        processes: [owned(ownProcess), officeProcess], contacts: [owned(ownContact)], communications: [], tasks: [loose], agenda: [appointment],
        // A pub-1 foi contaminada pela tela antiga; a pub-2 está sem cliente.
        intimations: [{ ...publication, text: 'Texto sintético', treatmentStatus: 'untreated', client: RESERVED }, { ...publication, id: 'pub-2', externalId: 'eproc:outra', text: 'Texto sintético', treatmentStatus: 'untreated' }]
      })); });
      const accepted = await create(titular, 'tarefa-aceita', RESERVED);
      assert.equal(accepted.clientTypedAt, undefined, 'o cliente que já estava na publicação não foi digitado');
      assert.equal((await create(titular, 'tarefa-vazia', '')).clientTypedAt, undefined);
      const other = await create(titular, 'tarefa-outra', OFFICE_CLIENT);
      assert.ok(Date.parse(other.clientTypedAt) > Date.parse('2020-01-01'), 'a data é a do servidor');
      assert.equal((await create(dona, 'tarefa-dona', RESERVED, 'pub-2')).clientTypedAt, undefined, 'a dona não marca o próprio cliente');
      for (let round = 0; round < 3; round += 1) {
        await mutate(state => COLLECTORS[name](state, round));
        for (const person of [titular, estagiario]) {
          const { state } = await person.state();
          assert.deepEqual(['pub-1', 'tarefa-aceita', 'tarefa-dona', 'tarefa-outra'].map(id => clientOf(state, id)), ['', '', '', OFFICE_CLIENT], `${person.name}, ${name}, coleta ${round + 1}`);
          assert.equal(JSON.stringify(state).includes(RESERVED), false, `${person.name}, ${name}`);
        }
      }
      // Quem digita o mesmo nome em uma tarefa diz que ele também é cliente do escritório.
      const typed = await create(titular, 'tarefa-digitada', RESERVED, 'pub-2');
      assert.ok(typed.clientTypedAt);
      await mutate(state => COLLECTORS[name](state, 4));
      assert.equal(clientOf((await estagiario.state()).state, 'tarefa-digitada'), RESERVED, name);
    }
  } finally {
    await context.end();
  }
});
