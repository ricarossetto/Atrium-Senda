/**
 * Rodada 40H — REV40G-BLK-01: a tela de quem vê os dois acervos não leva o cliente nem o vínculo particular ao
 * registro do escritório, e o servidor recusa o que uma aba antiga ainda enviar. O registro reparado continua
 * reparado e visível para a equipe.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { guardClientWrites } from '../lib/office/client-write-guard.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { releaseReservedClients } from '../lib/office/reserved-client.mjs';
import { officeWithMembers } from './r40b-office.mjs';
import { openTab } from './r40h-tab.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const COLLECTIONS = ['tasks', 'intimations', 'agenda'];
const own = owner => ({ scope: 'private', privateOwnerUserId: owner });
const officeProcess = { id: 'p-escritorio', number: CNJ, client: '', scope: 'office', assignmentStatus: 'assigned' };
const particulars = owner => ({ process: { id: 'p-dona', number: CNJ, client: RESERVED, contactId: 'c-dona', ...own(owner) }, contact: { id: 'c-dona', name: RESERVED, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...own(owner) } });
/** Um registro ligado pelo número, um pelo `processId` e um sem nada, em cada coleção. */
const records = client => ({
  tasks: [{ id: 'task:1', externalId: 'eproc:1', title: 'Prazo', process: CNJ, client }, { id: 'task-2', title: 'Tarefa ligada', process: CNJ, processId: 'p-escritorio', client }, { id: 'task-3', title: 'Tarefa avulsa', client: '' }].map(item => ({ ...item, status: 'triagem', scope: 'office' })),
  intimations: [{ id: 'pub-1', process: CNJ }, { id: 'pub-2', process: CNJ, processId: 'p-escritorio' }].map(item => ({ ...item, externalId: `djen:${item.id}`, source: 'djen', title: 'Intimação', text: 'Texto sintético', treatmentStatus: 'untreated', client, scope: 'office' })),
  agenda: [{ id: 'ag-1', process: CNJ }, { id: 'ag-2', process: CNJ, processId: 'p-escritorio' }].map(item => ({ ...item, title: 'Audiência', date: '2099-12-20', client, scope: 'office' }))
});
const stateOf = (owner, { client = '', processClient = client, reversed = false } = {}) => {
  const { process, contact } = particulars(owner);
  const processes = [{ ...officeProcess, client: processClient }, process];
  return { terms: [], leads: [], communications: [], contacts: [contact], processes: reversed ? processes.toReversed() : processes, ...records(client) };
};
const linksOf = item => [item.contactId, item.clientContactId, item.processId].filter(Boolean).filter(id => id !== 'p-escritorio');

async function scenario(run, roles = ['associada', 'estagiario', 'gestor']) {
  const { context, people } = await officeWithMembers(roles);
  try {
    const cipher = await context.crypto();
    const read = async () => JSON.parse(cipher.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted));
    const mutate = async edit => { const state = await read(); await context.writeState(await edit(state) || state); };
    await run({ context, people, read, mutate });
  } finally {
    await context.end();
  }
}

/** O que está no arquivo e o que cada perfil lê: registro do escritório sem cliente nem vínculo particular, e nenhum some. */
async function assertClean({ read, people }, label, client = '') {
  const saved = await read();
  for (const name of COLLECTIONS) {
    for (const item of saved[name].filter(record => record.id !== 'particular')) {
      assert.deepEqual([item.scope, item.client || '', linksOf(item)], ['office', item.id === 'task-3' ? '' : client, []], `${label}: ${name} ${item.id}`);
    }
  }
  for (const person of [people.estagiario, people.gestor, people.titular]) {
    const { state } = await person.state();
    assert.equal(JSON.stringify(state).includes(RESERVED), false, `${label}: ${person.name} não vê o cliente particular`);
    for (const name of COLLECTIONS) assert.equal(state[name].filter(item => item.id !== 'particular').length, records('')[name].length, `${label}: ${person.name} vê ${name}`);
  }
}

test('REV40G-BLK-01: carregar e salvar a tela não leva o cliente particular ao registro do escritório', async () => {
  await scenario(async ctx => {
    const { associada: dona, estagiario } = ctx.people;
    for (const reversed of [false, true]) {
      for (const client of ['', OFFICE_CLIENT]) {
        const label = `${reversed ? 'particular' : 'escritório'} primeiro, ${client ? 'com' : 'sem'} cliente`;
        await ctx.mutate(state => { Object.assign(state, stateOf(dona.id, { client, reversed })); });
        for (const person of [dona, estagiario, dona]) {
          const tab = await openTab(person, ctx.context.url);
          for (const name of COLLECTIONS) for (const item of tab.store.state[name]) assert.deepEqual([item.client || '', linksOf(item)], [item.id === 'task-3' ? '' : client, []], `${label}: tela de ${person.name}, ${item.id}`);
          assert.deepEqual(await tab.flush(), [], `${label}: ${person.name}`);
          await assertClean(ctx, `${label}, depois de ${person.name}`, client);
        }
      }
    }
    // O escritório tem o cliente no processo: a tarefa sem cliente recebe o dele, e a particular, o da pessoa.
    await ctx.mutate(state => {
      Object.assign(state, stateOf(dona.id, { processClient: OFFICE_CLIENT, reversed: true }));
      state.tasks.push({ id: 'particular', title: 'Minha tarefa', process: CNJ, client: '', status: 'triagem', ...own(dona.id) });
    });
    const tab = await openTab(dona, ctx.context.url);
    assert.deepEqual([tab.find('tasks', 'task:1').client, tab.find('tasks', 'task:1').processId], [OFFICE_CLIENT, 'p-escritorio']);
    assert.deepEqual([tab.find('tasks', 'particular', 'private').client, tab.find('tasks', 'particular', 'private').processId], [RESERVED, 'p-dona']);
    await tab.flush();
    const { state } = await estagiario.state();
    assert.deepEqual(state.tasks.map(item => [item.id, item.client]).sort(), [['task-2', OFFICE_CLIENT], ['task-3', ''], ['task:1', OFFICE_CLIENT]]);
  });
});

test('REV40G-BLK-01: o registro reparado pela coleta continua reparado depois que a tela salva', async () => {
  await scenario(async ctx => {
    const { associada: dona } = ctx.people;
    for (const reversed of [false, true]) {
      const label = reversed ? 'particular primeiro' : 'escritório primeiro';
      await ctx.mutate(state => {
        Object.assign(state, stateOf(dona.id, { reversed }));
        for (const name of COLLECTIONS) for (const item of state[name].filter(record => record.process)) Object.assign(item, { client: RESERVED, contactId: 'c-dona' });
        assert.ok(releaseReservedClients(state, [CNJ]) > 0);
      });
      await assertClean(ctx, `${label}, reparado`);
      const tab = await openTab(dona, ctx.context.url);
      assert.deepEqual(await tab.flush(), []);
      await assertClean(ctx, `${label}, tela nova`);

      // Aba antiga: ainda junta os dois acervos ao carregar e grava o que juntou.
      const { state, revision } = await dona.state();
      for (const name of COLLECTIONS) for (const item of state[name].filter(record => record.process)) Object.assign(item, { client: RESERVED, clientName: RESERVED, processId: 'p-dona', contactId: 'c-dona', clientContactId: 'c-dona' });
      state.tasks.find(item => item.id === 'task-2').title = 'Título novo';
      const res = await dona.post('/api/state', { state, revision });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.deepEqual([...body.discardedCollections].sort(), ['agenda', 'intimations', 'tasks'], label);
      await assertClean(ctx, `${label}, aba antiga`);
      const saved = await ctx.read();
      assert.equal(saved.tasks.find(item => item.id === 'task-2').title, 'Título novo', 'o resto da gravação vale');
      assert.equal(saved.tasks.find(item => item.id === 'task-2').processId, 'p-escritorio');
    }
  });
});

test('REV40G-BLK-01: salvar o processo leva o cliente só aos registros do próprio acervo', async () => {
  // O formulário completa os honorários vazios, e o servidor informa que essa parte não mudou: a recusa não é de cliente.
  const flush = async tab => (await tab.flush()).filter(name => name !== 'processes');
  await scenario(async ctx => {
    const { associada: dona, estagiario, titular } = ctx.people;
    for (const reversed of [false, true]) {
      const label = reversed ? 'particular primeiro' : 'escritório primeiro';
      await ctx.mutate(state => {
        Object.assign(state, stateOf(dona.id, { reversed }));
        for (const name of COLLECTIONS) state[name].push({ ...records('')[name][0], id: 'particular', externalId: '', client: '', ...own(dona.id) });
      });
      let tab = await openTab(dona, ctx.context.url);
      const particular = tab.find('processes', 'p-dona', 'private');
      assert.ok(tab.feature.saveProcess({ number: CNJ, client: `${RESERVED} novo` }, particular), JSON.stringify(tab.toasts));
      assert.deepEqual(await flush(tab), [], label);
      await assertClean(ctx, `${label}, particular salvo`);
      const saved = await ctx.read();
      for (const name of COLLECTIONS) assert.equal(saved[name].find(item => item.id === 'particular').client, `${RESERVED} novo`, `${label}: ${name}`);

      // O escritório salva o dele: a equipe recebe o cliente, e o registro particular fica com o da pessoa.
      tab = await openTab(titular, ctx.context.url);
      tab.find('tasks', 'task-2').client = 'Cliente informado na tarefa';
      assert.ok(tab.feature.saveProcess({ number: CNJ, client: OFFICE_CLIENT }, tab.find('processes', 'p-escritorio')), JSON.stringify(tab.toasts));
      assert.deepEqual(await flush(tab), [], label);
      // A mudança seguinte acompanha o cliente anterior do processo e não apaga o que alguém informou.
      assert.ok(tab.feature.saveProcess({ number: CNJ, client: `${OFFICE_CLIENT} Ltda.` }, tab.find('processes', 'p-escritorio')), JSON.stringify(tab.toasts));
      assert.deepEqual(await flush(tab), [], label);
      const { state } = await estagiario.state();
      const clients = Object.fromEntries(COLLECTIONS.flatMap(name => state[name].map(item => [item.id, item.client])));
      assert.deepEqual(clients, { 'task:1': `${OFFICE_CLIENT} Ltda.`, 'task-2': 'Cliente informado na tarefa', 'task-3': '', 'pub-1': `${OFFICE_CLIENT} Ltda.`, 'pub-2': `${OFFICE_CLIENT} Ltda.`, 'ag-1': `${OFFICE_CLIENT} Ltda.`, 'ag-2': `${OFFICE_CLIENT} Ltda.` }, label);
      const after = await ctx.read();
      for (const name of COLLECTIONS) assert.equal(after[name].find(item => item.id === 'particular').client, `${RESERVED} novo`, `${label}: ${name}`);
    }
  });
});

test('REV40G-BLK-01: tarefa criada da publicação não recebe o cliente particular, e o servidor avisa', async () => {
  await scenario(async ctx => {
    const { associada: dona, estagiario } = ctx.people;
    await ctx.mutate(state => { Object.assign(state, stateOf(dona.id)); });
    const create = async (id, client) => {
      const { revision } = await dona.state();
      const res = await dona.post('/api/publications/pub-1/task', { revision, task: { id, title: 'Contestar', process: CNJ, client } });
      const body = await res.json();
      assert.equal(res.status, 201, JSON.stringify(body));
      return body;
    };
    const refused = await create('task-nova', RESERVED);
    assert.equal(refused.task.client, '');
    assert.match(refused.message, /sem o cliente particular/);
    assert.equal((await create('task-outra', 'Cliente Teste')).task.client, 'Cliente Teste');
    const { state } = await estagiario.state();
    assert.deepEqual(['task-nova', 'task-outra'].map(id => state.tasks.find(item => item.id === id)?.client), ['', 'Cliente Teste']);
  });
});

test('REV40G-BLK-01: o cliente que uma pessoa digita ganha data só do servidor, e a coleta o mantém', async () => {
  await scenario(async ctx => {
    const { associada: dona, estagiario, gestor } = ctx.people;
    await ctx.mutate(state => { Object.assign(state, stateOf(dona.id, { processClient: OFFICE_CLIENT })); });
    const edit = async (person, change) => {
      const { state, revision } = await person.state();
      change(state);
      const res = await person.post('/api/state', { state, revision });
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()).discardedCollections || [];
    };
    const task = state => state.tasks.find(item => item.id === 'task:1');
    // Outra pessoa pode ter um cliente com o mesmo nome: a gravação não é recusada nem revela que ele existe.
    assert.deepEqual(await edit(gestor, state => { Object.assign(task(state), { client: RESERVED, clientTypedAt: '1999-01-01T00:00:00.000Z' }); }), []);
    const typed = task(await ctx.read());
    assert.equal(typed.client, RESERVED);
    assert.ok(Date.parse(typed.clientTypedAt) > Date.parse('2020-01-01'), 'a data é a do servidor');
    await ctx.mutate(state => { releaseReservedClients(state, [CNJ]); });
    assert.equal(task(await ctx.read()).client, RESERVED, 'a coleta mantém o que a pessoa digitou');
    // Sem trocar o cliente, a data não muda nem pode ser apagada ou criada pela tela.
    await edit(estagiario, state => { delete task(state).clientTypedAt; state.tasks.find(item => item.id === 'task-2').clientTypedAt = typed.clientTypedAt; });
    const saved = await ctx.read();
    assert.deepEqual([task(saved).clientTypedAt, saved.tasks.find(item => item.id === 'task-2').clientTypedAt], [typed.clientTypedAt, undefined]);
    await edit(gestor, state => { task(state).client = ''; });
    assert.equal(task(await ctx.read()).clientTypedAt, undefined);
    // A pessoa dona do particular não consegue marcar o próprio cliente como do escritório.
    assert.deepEqual(await edit(dona, state => { Object.assign(task(state), { client: RESERVED, clientTypedAt: new Date().toISOString() }); }), ['tasks']);
    assert.deepEqual([task(await ctx.read()).client, task(await ctx.read()).clientTypedAt], ['', undefined]);
  });
});

test('REV40G-BLK-01: a conferência só barra o particular de quem grava e respeita o cliente que o escritório comprova', () => {
  const dona = { id: 'dona', username: 'dona' };
  const guard = (edit, { user = dona, base = stateOf('dona'), before = () => {} } = {}) => {
    before(base);
    const next = structuredClone(base);
    edit(next);
    return { base, ...guardClientWrites(base, next, user, { now: '2099-12-01T00:00:00.000Z' }) };
  };
  const task = result => result.state.tasks[0];
  // Provas do escritório: cliente do processo, contato ligado ao número e contato ligado ao processo.
  for (const [label, before] of [
    ['cliente do processo', state => { state.processes[0].client = 'Cliente  reservado'.replace('  ', '-'); }],
    ['contato do número', state => { state.contacts.push({ id: 'c-esc', name: RESERVED, relatedProcessNumbers: [CNJ], scope: 'office' }); }],
    ['contato do processo', state => { state.contacts.push({ id: 'c-esc', name: RESERVED, scope: 'office' }); state.processes[0].contactId = 'c-esc'; }]
  ]) {
    const result = guard(state => { state.tasks[0].client = RESERVED; }, { before });
    assert.deepEqual([task(result).client, result.refused], [RESERVED, []], label);
  }
  // Homônimo do escritório sem relação com o caso não prova nada.
  const homonym = guard(state => { state.tasks[0].client = RESERVED; }, { before: state => { state.contacts.push({ id: 'c-esc', name: RESERVED, scope: 'office' }); } });
  assert.deepEqual([task(homonym).client, homonym.refused], ['', ['tasks']]);
  // O cliente que já estava gravado volta inteiro, com o vínculo e a evidência dele.
  const withClient = state => { state.contacts.push({ id: 'c-esc', name: OFFICE_CLIENT, scope: 'office' }); Object.assign(state.tasks[0], { client: OFFICE_CLIENT, contactId: 'c-esc', clientLinkProvenance: { evidence: 'Trecho do escritório' } }); };
  const replaced = guard(state => { Object.assign(state.tasks[0], { client: RESERVED, contactId: 'c-dona', clientLinkProvenance: { evidence: 'Trecho particular' } }); }, { before: withClient });
  assert.deepEqual(task(replaced), replaced.base.tasks[0]);
  // Processo do escritório: o cliente digitado vale; o que veio com o contato particular, não.
  assert.deepEqual(guard(state => { state.processes[0].client = RESERVED; }).refused, []);
  const linked = guard(state => { Object.assign(state.processes[0], { client: RESERVED, contactId: 'c-dona' }); });
  assert.deepEqual([linked.state.processes[0].client, linked.state.processes[0].contactId, linked.refused], ['', undefined, ['processes']]);
  // O registro novo ligado ao particular é da pessoa; o novo do escritório não leva o nome; atendimento e número também contam.
  const created = guard(state => { state.tasks.push({ id: 'nova', processId: 'p-dona', client: RESERVED, scope: 'office' }, { id: 'nova-2', process: CNJ, client: RESERVED, scope: 'office' }); });
  assert.deepEqual([created.state.tasks.at(-2).client, created.state.tasks.at(-1).client, created.refused], [RESERVED, '', ['tasks']]);
  const lead = guard(state => { Object.assign(state.leads[0], { client: RESERVED, contactId: 'c-dona' }); }, { before: state => { state.leads = [{ id: 'lead-1', client: 'Interessado Teste', scope: 'office' }]; } });
  assert.deepEqual([lead.state.leads[0], lead.refused], [{ id: 'lead-1', client: 'Interessado Teste', scope: 'office' }, ['leads']]);
  const other = '5007777-12.2099.8.21.0001';
  const moved = guard(state => { Object.assign(state.tasks[2], { process: other, client: 'Outro reservado' }); }, { before: state => { state.processes.push({ id: 'p-dona-2', number: other, client: 'Outro reservado', ...own('dona') }); } });
  assert.deepEqual([moved.state.tasks[2].process, moved.state.tasks[2].client, moved.refused], [undefined, '', ['tasks']]);
  // Quem não é dona nunca recebe aviso, e o registro que já estava oculto fica como está até a coleta.
  const stranger = guard(state => { state.tasks[0].client = RESERVED; }, { user: { id: 'outra' } });
  assert.deepEqual([task(stranger).client, stranger.refused], [RESERVED, []]);
  const hidden = guard(state => { state.tasks[0].title = 'Outro título'; }, { before: state => { Object.assign(state.tasks[0], { client: RESERVED, contactId: 'c-dona' }); } });
  assert.deepEqual([task(hidden).title, task(hidden).client, task(hidden).contactId, hidden.refused], ['Outro título', RESERVED, 'c-dona', []]);
  // Tirar o vínculo que escondia o registro não mostra o nome à equipe; apagar o contato particular também não.
  for (const edit of [state => { state.tasks[0].contactId = ''; }, state => { state.contacts = []; state.processes = [officeProcess]; }]) {
    const released = guard(edit, { before: state => { Object.assign(state.tasks[0], { client: RESERVED, contactId: 'c-dona' }); } });
    assert.deepEqual([task(released).client, released.refused], ['', []]);
  }
  // Com o mesmo id nos dois acervos, o vínculo é com o do escritório.
  const repeated = guard(state => { state.tasks[0].contactId = 'c-dona'; }, { before: state => { state.contacts.push({ id: 'c-dona', name: OFFICE_CLIENT, scope: 'office' }); } });
  assert.deepEqual([task(repeated).contactId, repeated.refused], ['c-dona', []]);
  // Sem particular no acervo, nada é recalculado.
  const plain = stateOf('dona'); plain.processes = [officeProcess]; plain.contacts = [];
  assert.deepEqual(guardClientWrites(plain, plain, dona), { state: plain, refused: [] });
  assert.equal(applyMonitoringScopes(guard(state => { Object.assign(state.tasks[0], { client: RESERVED, contactId: 'c-dona' }); }).state).tasks[0].scope, 'office');
});

test('REV40G-OBS-02: quem tem o particular cadastra o mesmo número para o escritório, e a repetição no mesmo acervo é recusada', async () => {
  await scenario(async ctx => {
    const { gestor: dona, estagiario, titular } = ctx.people;
    const VALID = '5006666-02.2099.8.21.0001';
    const { process, contact } = particulars(dona.id);
    await ctx.mutate(state => { Object.assign(state, { terms: [], leads: [], communications: [], processes: [{ ...process, number: VALID }], contacts: [contact], tasks: [], intimations: [], agenda: [] }); });
    const processes = async person => (await person.state()).state.processes.map(item => [item.scope, item.client]).sort();
    let tab = await openTab(dona, ctx.context.url);
    assert.ok(tab.feature.saveProcess({ number: VALID, client: OFFICE_CLIENT }), JSON.stringify(tab.toasts));
    await tab.flush();
    for (const person of [estagiario, titular]) assert.deepEqual(await processes(person), [['office', OFFICE_CLIENT]], person.name);
    assert.deepEqual(await processes(dona), [['office', OFFICE_CLIENT], ['private', RESERVED]]);

    // Outro do escritório com o mesmo número continua recusado, com o cliente do escritório na mensagem.
    tab = await openTab(dona, ctx.context.url);
    assert.equal(tab.feature.saveProcess({ number: VALID, client: 'Outro Cliente' }), null);
    assert.match(tab.toasts.at(-1)[1], new RegExp(`já está cadastrado para ${OFFICE_CLIENT}`));
    // O número de um processo particular também não se repete no acervo da pessoa.
    assert.equal(tab.feature.saveProcess({ number: VALID, client: 'Outro Cliente' }, { id: 'p-novo', number: '', ...own(dona.id) }), null);
    assert.match(tab.toasts.at(-1)[1], new RegExp(`já está cadastrado para ${RESERVED}`));
    assert.ok(tab.feature.saveProcess({ number: VALID, client: OFFICE_CLIENT }, tab.find('processes', tab.store.state.processes.find(item => item.scope !== 'private').id)), 'editar o próprio cadastro não é repetição');
  });
});
