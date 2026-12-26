/**
 * Rodada 40H — REV40G-BLK-02 e REV40G-OBS-01: o reparo da coleta tira só o cliente que veio do cadastro particular.
 * O cliente que o escritório prova ser dele, ou que uma pessoa digitou, continua depois de várias coletas do eproc, do
 * PJe e do DataJud, em qualquer ordem da lista e com `id` repetido, e o reparo não percorre os contatos por registro.
 * Sem rede e sem certificado.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { collectDatajud } from '../collector/adapters/datajud.mjs';
import { reconcileEprocSourceItems } from '../lib/judicial/eproc-a1-downloader.mjs';
import { mergePjeInventoryIntoState } from '../lib/judicial/pje/sync/ingest-inventory.mjs';
import { filterPrivateScopeState } from '../lib/office/access-control.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { planReservedClientRelease, pointsToReservedContact } from '../lib/office/reserved-client.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const PORTAL = 'tjrs-eproc-1g';
// O mesmo cliente nos dois acervos: é o caso comum, porque o processo é o mesmo.
const SHARED = 'Cliente Comum Teste';
const RESERVED = 'ZZDONA CLIENTE';
const AT = '2099-12-02T10:00:00.000Z';
const mine = (owner = 'dona') => ({ scope: 'private', privateOwnerUserId: owner });
const permutations = items => (items.length < 2 ? [items] : items.flatMap((item, index) => permutations(items.toSpliced(index, 1)).map(rest => [item, ...rest])));

const officeProcess = { id: 'p-escritorio', number: CNJ, client: '', portalId: PORTAL, scope: 'office' };
const ownProcess = { id: 'p-dona', number: CNJ, client: SHARED, contactId: 'c-dona', portalId: PORTAL, ...mine() };
const ownContact = { id: 'c-dona', name: SHARED, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...mine() };
const officeContact = { id: 'c-escritorio', name: SHARED, contactRole: 'cliente', scope: 'office' };
const stateWith = (more = {}) => structuredClone({ processes: [officeProcess, ownProcess], contacts: [officeContact, ownContact], intimations: [], tasks: [], agenda: [], documents: [], communications: [], audit: [], terms: [], settings: {}, ...more });

const panelItem = { itemType: 'open_deadline', processNumber: CNJ, event: 'Intimação', subject: 'Contestação', sentAt: '01/12/2099', deadlineAt: '10/12/2099', sourceText: 'Texto sintético' };
const inventory = {
  portalId: 'tjmt-pje-1g', portalName: 'PJe TJMT', collectedAt: AT, acervo: { state: 'loaded', processes: [{ processNumber: CNJ, court: 'Vara Teste', summary: 'Conclusos', lastDate: '01/12/2099' }] },
  expedientes: { state: 'loaded', situations: [], processes: [], expedientes: [{ expedienteIdentity: 'id:900000001', processNumber: CNJ, summary: 'Intimação para contestar', lastDate: '01/12/2099', situation: 'Pendentes', prazoFinal: '10/12/2099' }] }
};
/** Cada coleta recebe o acervo e a rodada, para o DataJud ter sempre um andamento novo. */
const COLLECTORS = {
  eproc: async (state, round = 0) => { reconcileEprocSourceItems(state, { portalId: PORTAL, portalLabel: 'TJRS 1G', openDeadlines: [panelItem], collectedAt: `2099-12-0${round + 2}T10:00:00.000Z`, collectionStatus: { open_deadline: { collected: true } } }); return state; },
  pje: async (state, round = 0) => mergePjeInventoryIntoState(state, inventory, { now: `2099-12-0${round + 2}T10:00:00.000Z`, workspaceId: 'ws-teste' }).state,
  datajud: async (state, round = 0) => {
    const at = new Date(Date.now() - (8 - round) * 3_600_000).toISOString();
    const record = { numeroProcesso: CNJ.replace(/\D/g, ''), tribunal: 'TJRS', grau: 'G1', nivelSigilo: 0, classe: { codigo: 7, nome: 'Procedimento Comum Cível' }, orgaoJulgador: { codigo: 1, nome: 'Vara Teste' }, dataHoraUltimaAtualizacao: at, movimentos: [{ codigo: 85, nome: `Juntada sintética ${round}`, dataHora: at }] };
    await collectDatajud({ id: 'datajud-cnj', name: 'DataJud / CNJ', movementLookbackDays: 7, requestSpacingMs: 0, autoRefreshKey: false }, { monitoredTerms: [] }, state, {
      processNumbers: [CNJ], sleep: async () => {}, fetchImpl: async () => new Response(JSON.stringify({ hits: { hits: [{ _source: record }] } }), { status: 200 })
    });
    return state;
  }
};
const collectTimes = async (name, state, times = 3, each = () => {}) => {
  for (let round = 0; round < times; round += 1) { state = await COLLECTORS[name](state, round); each(state, round); }
  return state;
};
const viewOf = (state, id) => filterPrivateScopeState(applyMonitoringScopes(structuredClone(state)), { id, role: id === 'dona' ? 'user' : 'master_admin', username: id, displayName: id, officePermissions: [], permissions: [] }, { teams: [] });

const pointed = { id: 'pub-contato', externalId: 'djen:1', source: 'djen', process: CNJ, title: 'Intimação', client: SHARED, clientName: SHARED, contactId: 'c-escritorio', scope: 'office' };
const typedTask = { id: 'tarefa-digitada', title: 'Contestar', process: CNJ, client: SHARED, intimationId: 'pub-contato', sourceIntimationId: 'pub-contato', status: 'a_fazer', history: [{ at: AT, action: 'Tarefa atribuída', actor: 'Pessoa Titular' }], scope: 'office' };

test('REV40G-BLK-02: o cliente do escritório continua na publicação e na tarefa, em várias coletas do eproc, do PJe e do DataJud', async () => {
  const related = { ...officeContact, relatedProcessNumbers: [CNJ] };
  const cases = {
    'publicação aponta para o contato do escritório': { contacts: [officeContact, ownContact], intimations: [pointed], tasks: [typedTask] },
    'contato do escritório ligado ao número': { contacts: [related, ownContact], intimations: [{ ...pointed, contactId: '' }], tasks: [{ id: 'task:eproc-panel:antiga', externalId: 'task:eproc-panel:antiga', title: 'Prazo', process: CNJ, client: SHARED, scope: 'office' }] },
    'contato ligado ao processo do escritório': { processes: [{ ...officeProcess, contactId: 'c-escritorio' }, ownProcess], intimations: [{ ...pointed, contactId: '' }], tasks: [] },
    'nome digitado na tarefa da publicação': { contacts: [ownContact], intimations: [{ ...pointed, client: '', clientName: '', contactId: '' }], tasks: [typedTask] },
    'nome digitado na publicação coletada': { contacts: [ownContact], intimations: [{ ...pointed, contactId: '', clientTypedAt: AT }], tasks: [{ id: 'task:datajud:antiga', externalId: 'task:datajud:antiga', title: 'Revisar', process: CNJ, client: SHARED, scope: 'office' }] },
    'mesmo id nos dois acervos': { processes: [{ ...officeProcess, client: SHARED, contactId: 'c-mesmo' }, { ...ownProcess, contactId: 'c-mesmo' }], contacts: [{ ...officeContact, id: 'c-mesmo' }, { ...ownContact, id: 'c-mesmo' }], intimations: [{ ...pointed, contactId: 'c-mesmo' }], tasks: [typedTask] }
  };
  for (const name of Object.keys(COLLECTORS)) {
    for (const [label, parts] of Object.entries(cases)) {
      const start = stateWith(parts);
      for (const processes of permutations(start.processes)) {
        for (const contacts of permutations(start.contacts)) {
          const where = `${name}, ${label}: ${processes.map(item => item.id)} / ${contacts.map(item => `${item.id} ${item.scope}`)}`;
          const expected = Object.fromEntries([...start.intimations, ...start.tasks].map(item => [item.id, item.client]));
          const officeClient = start.processes.find(item => item.scope === 'office').client;
          const state = await collectTimes(name, structuredClone({ ...start, processes, contacts }), 3, (current, round) => {
            const team = viewOf(current, 'titular');
            for (const [id, client] of Object.entries(expected)) {
              const found = [...team.intimations, ...team.tasks].find(item => item.id === id);
              assert.ok(found, `${id} continua com a equipe: ${where}`);
              // Vazio pode receber o cliente do processo do escritório; preenchido não muda.
              if (client) assert.equal(found.client, client, `${id}, coleta ${round + 1}: ${where}`);
            }
            if (officeClient) assert.equal(team.processes.find(item => item.id === 'p-escritorio').client, officeClient, where);
          });
          const own = viewOf(state, 'dona').processes.find(item => item.scope === 'private');
          assert.equal(own.client, SHARED, `a dona continua com o cliente dela: ${where}`);
        }
      }
    }
  }
});

test('REV40G-BLK-02: a tarefa criada por pessoa e adotada pela coleta continua de quem a escreveu', async () => {
  for (const name of ['eproc', 'pje']) {
    for (const processes of permutations([officeProcess, ownProcess])) {
      let state = await COLLECTORS[name](stateWith({ processes, contacts: [ownContact] }));
      const publication = state.intimations.find(item => item.scope !== 'private');
      state.tasks = [{ ...typedTask, intimationId: publication.id, sourceIntimationId: publication.id }];
      state = await collectTimes(name, state);
      const task = state.tasks.find(item => item.id === typedTask.id);
      assert.equal(task.client, SHARED, name);
      // A coleta preenche só a publicação vazia; o nome digitado na tarefa não é levado a ela.
      assert.equal(state.intimations.find(item => item.id === publication.id).client || '', '', name);
    }
  }
});

test('REV40G-BLK-02: a contaminação de verdade continua saindo, também com homônimo que não prova nada', async () => {
  const wrong = { client: RESERVED, clientName: RESERVED };
  const own = { ...ownProcess, client: RESERVED };
  const reservedContact = { ...ownContact, name: RESERVED };
  // Contato do escritório com o mesmo nome, mas que ninguém ligou a este processo.
  for (const contacts of [[reservedContact], ...permutations([reservedContact, { ...officeContact, name: RESERVED }])]) {
    for (const name of Object.keys(COLLECTORS)) {
      const process = { ...officeProcess, ...wrong, contactId: 'c-dona', title: `${RESERVED} — Procedimento comum` };
      const collected = { ...pointed, id: 'djen:1', ...wrong, contactId: '' };
      const collectedTask = { id: 'task:pje-panel:antiga', externalId: 'task:pje-panel:antiga', title: 'Prazo', process: CNJ, client: RESERVED, scope: 'office' };
      const copied = { ...typedTask, client: RESERVED };
      for (const processes of permutations([process, own])) {
        const state = await collectTimes(name, stateWith({ processes, contacts, intimations: [collected], tasks: [collectedTask, copied] }));
        const team = JSON.stringify({ ...viewOf(state, 'titular'), contacts: [] });
        assert.equal(team.includes(RESERVED), false, `${name}: ${contacts.map(item => item.id)}`);
        assert.equal(viewOf(state, 'dona').processes.find(item => item.id === 'p-dona').client, RESERVED);
        // Sem o vínculo no processo, o nome que a tela antiga copiou sai do que a coleta criou. A tarefa da pessoa o perde
        // junto com a publicação (R40H-OBS-01) e fica com ele quando nenhuma publicação mostra que houve cópia.
        const office = processes.map(item => (item === process ? officeProcess : item));
        const loose = await collectTimes(name, stateWith({ processes: office, contacts, intimations: [collected], tasks: [collectedTask, copied] }));
        assert.deepEqual(['djen:1', 'task:pje-panel:antiga', typedTask.id].map(id => [...loose.intimations, ...loose.tasks].find(item => item.id === id).client), ['', '', ''], name);
        const alone = await collectTimes(name, stateWith({ processes: office, contacts, tasks: [collectedTask, copied] }));
        assert.deepEqual(['task:pje-panel:antiga', typedTask.id].map(id => alone.tasks.find(item => item.id === id).client), ['', RESERVED], name);
      }
    }
  }
});

test('REV40G-BLK-02: com o mesmo id nos dois acervos, o vínculo do escritório é com o contato dele', () => {
  const pair = [{ ...officeContact, id: 'c-mesmo' }, { ...ownContact, id: 'c-mesmo' }];
  for (const contacts of permutations(pair)) {
    assert.equal(pointsToReservedContact({ contacts }, { contactId: 'c-mesmo', scope: 'office' }), false);
    assert.equal(pointsToReservedContact({ contacts }, { contactId: 'c-mesmo', ...mine() }), false);
    assert.equal(planReservedClientRelease(stateWith({ contacts, processes: [{ ...officeProcess, client: SHARED, contactId: 'c-mesmo' }, ownProcess] }), [CNJ]).size, 0);
  }
  assert.equal(pointsToReservedContact({ contacts: [ownContact] }, { contactId: 'c-dona', scope: 'office' }), true);
});

test('REV40G-OBS-01: o reparo de muitas publicações contaminadas não percorre todos os contatos a cada uma', async () => {
  const count = 150;
  const numberOf = index => `${String(5100000 + index)}-12.2099.8.21.0001`;
  const build = ({ name }) => stateWith({
    processes: Array.from({ length: count }, (_, index) => [{ id: `pe-${index}`, number: numberOf(index), client: 'Empresa Escritório Teste', scope: 'office' }, { id: `pp-${index}`, number: numberOf(index), client: `Particular ${index}`, contactId: `cp-${index}`, ...mine() }]).flat(),
    contacts: [...Array.from({ length: 5_000 }, (_, index) => ({ id: `ce-${index}`, name: `Contato Sintético ${index} da Conceição`, contactRole: 'cliente', relatedProcessNumbers: [numberOf(9_000 + index)], scope: 'office' })),
      ...Array.from({ length: count }, (_, index) => ({ id: `cp-${index}`, name: `Particular ${index}`, contactRole: 'cliente', relatedProcessNumbers: [numberOf(index)], ...mine() }))],
    intimations: Array.from({ length: count }, (_, index) => ({ id: `djen:${index}`, externalId: `djen:${index}`, process: numberOf(index), client: name(index), contactId: `cp-${index}`, scope: 'office' }))
  });
  const run = { eproc: state => reconcileEprocSourceItems(state, { portalId: PORTAL, portalLabel: 'TJRS 1G', openDeadlines: Array.from({ length: count }, (_, index) => ({ ...panelItem, processNumber: numberOf(index) })), collectedAt: AT, collectionStatus: { open_deadline: { collected: true } } }) };
  run.pje = state => { Object.assign(state, mergePjeInventoryIntoState(state, { ...inventory, acervo: { state: 'loaded', processes: Array.from({ length: count }, (_, index) => ({ processNumber: numberOf(index), court: 'Vara Teste', summary: 'Conclusos', lastDate: '01/12/2099' })) }, expedientes: { state: 'loaded', situations: [], processes: [], expedientes: [] } }, { now: AT, workspaceId: 'ws-teste' }).state); };
  for (const [collector, collect] of Object.entries(run)) {
    for (const [label, name, client] of [['nome particular', index => `Particular ${index}`, ''], ['origem não confirmável', index => `Nome Antigo ${index}`, null]]) {
      const state = build({ name });
      for (let round = 0; round < 2; round += 1) {
        const start = performance.now();
        collect(state);
        const ms = performance.now() - start;
        assert.ok(ms < 1_200, `${collector}, ${label}, coleta ${round + 1}: ${ms.toFixed(0)} ms`);
      }
      const old = state.intimations.filter(item => item.id.startsWith('djen:'));
      assert.equal(old.length, count);
      for (const [index, item] of old.entries()) assert.deepEqual([item.client, item.contactId], client === null ? [name(index), `cp-${index}`] : [client, ''], `${collector}, ${label}`);
    }
  }
});

test('REV40G-BLK-02, por rota: o titular informa o cliente, e nenhuma coleta apaga', async () => {
  const { context, people } = await officeWithMembers(['associada', 'estagiario']);
  try {
    const { titular, associada: dona, estagiario } = people;
    const cipher = await context.crypto();
    const mutate = async edit => {
      const state = applyMonitoringScopes(JSON.parse(cipher.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted)));
      await context.writeState(await edit(state) || state);
    };
    const owned = record => ({ ...record, privateOwnerUserId: dona.id });
    for (const [name, collect] of Object.entries(COLLECTORS)) {
      for (const inverted of [false, true]) {
        const label = `${name}, ${inverted ? 'particular primeiro' : 'escritório primeiro'}`;
        const order = list => (inverted ? list.toReversed() : list);
        await mutate(state => { Object.assign(state, structuredClone({
          processes: order([officeProcess, owned(ownProcess)]), contacts: order([officeContact, owned(ownContact)]), tasks: [], communications: [],
          intimations: [{ id: 'pub-1', externalId: 'djen:1', source: 'djen', process: CNJ, title: 'Intimação', text: 'Texto sintético', treatmentStatus: 'untreated', scope: 'office' }]
        })); });
        await titular.save(state => { Object.assign(state.intimations[0], { client: SHARED, contactId: 'c-escritorio' }); });
        const { revision } = await titular.state();
        const created = await titular.post('/api/publications/pub-1/task', { revision, task: { id: 'tarefa-1', title: 'Contestar', process: CNJ, client: SHARED } });
        assert.equal(created.status, 201, await created.clone().text());
        for (let round = 0; round < 3; round += 1) {
          await mutate(state => collect(state, round));
          for (const person of [titular, estagiario]) {
            const { state } = await person.state();
            assert.equal(state.intimations.find(item => item.id === 'pub-1').client, SHARED, `${person.name}, publicação, coleta ${round + 1}: ${label}`);
            assert.equal(state.tasks.find(item => item.id === 'tarefa-1').client, SHARED, `${person.name}, tarefa, coleta ${round + 1}: ${label}`);
          }
        }
      }
    }
  } finally {
    await context.end();
  }
});

test('REV40G-OBS-07: registro ligado só pelo processId, sem número, também perde o cliente particular', async () => {
  const reserved = { client: RESERVED, contactId: 'c-dona' };
  const contacts = [{ ...ownContact, name: RESERVED }];
  const processes = [officeProcess, { ...ownProcess, client: RESERVED }];
  const linked = {
    tasks: [{ id: 't-vinculo', title: 'Ligar', processId: 'p-escritorio', ...reserved, scope: 'office' }, { id: 't-particular', title: 'Ligar', processId: 'p-dona', client: RESERVED, scope: 'office' }, { id: 'task:x', externalId: 'task:x', title: 'Conferir', processId: 'p-escritorio', client: RESERVED, scope: 'office' }],
    agenda: [{ id: 'a-vinculo', title: 'Audiência', processId: 'p-escritorio', ...reserved, scope: 'office' }],
    documents: [{ id: 'd-processo', name: 'peticao.pdf', ownerType: 'process', ownerId: 'p-escritorio', ...reserved, scope: 'office' }]
  };
  for (const name of Object.keys(COLLECTORS)) {
    for (const order of permutations(processes)) {
      const state = await collectTimes(name, stateWith({ processes: order, contacts, ...linked }), 2);
      for (const [collection, items] of Object.entries(linked)) {
        for (const { id } of items) {
          const item = viewOf(state, 'titular')[collection].find(record => record.id === id);
          assert.ok(item, `${name}: a equipe vê ${id}`);
          assert.deepEqual([item.client, item.contactId || ''], ['', ''], `${name}: ${id}`);
          if (collection !== 'documents') assert.equal(item.processId, 'p-escritorio', `${name}: ${id}`);
        }
      }
    }
  }
  // Só existe o processo particular: o registro continua da pessoa. Sem número e sem vínculo, nada diz de que caso é.
  const alone = stateWith({ processes: [{ ...ownProcess, client: RESERVED }], contacts, tasks: [linked.tasks[1], { id: 't-avulsa', title: 'Ligar', client: RESERVED, scope: 'office' }] });
  assert.equal(planReservedClientRelease(alone, [CNJ]).size, 0);
  // Limite declarado: com o processo e o contato particulares renomeados, nada no acervo liga o nome antigo à pessoa.
  const renamed = stateWith({ processes: [officeProcess, { ...ownProcess, client: 'Nome Novo' }], contacts: [{ ...ownContact, name: 'Nome Novo' }], tasks: [{ id: 'task:x', externalId: 'task:x', title: 'Conferir', process: CNJ, client: RESERVED, scope: 'office' }] });
  assert.equal(planReservedClientRelease(renamed, [CNJ]).size, 0);
});
