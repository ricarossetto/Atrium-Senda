/**
 * Rodada 40E — REV40D-OBS-02: o DataJud atualiza cada cadastro do mesmo número em separado, e a tarefa
 * leva o cliente e o escopo do cadastro dela.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { collectDatajud, datajudInternals } from '../collector/adapters/datajud.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { datajudRecord, digits, OFFICE_TERM, officeWithSources, privateTerm, screenOf } from './r40e-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const SECOND = '5007777-34.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const TITLE = 'Revisar nova movimentação no DataJud';
const PORTAL = { id: 'datajud-cnj', name: 'DataJud / CNJ', movementLookbackDays: 7, requestSpacingMs: 0, autoRefreshKey: false };
const mine = owner => ({ scope: 'private', privateOwnerUserId: owner });
const officeRecord = (extra = {}) => ({ id: 'p-escritorio', number: CNJ, client: 'Cliente do Escritório', source: 'Cadastro manual', scope: 'office', ...extra });
const ownRecord = (owner = 'dona', extra = {}) => ({ id: `p-${owner}`, number: CNJ, client: `${RESERVED} ${owner}`, source: 'Cadastro manual', ...mine(owner), ...extra });

async function collect(target, records = { [CNJ]: datajudRecord() }) {
  const state = { intimations: [], tasks: [], contacts: [], terms: [], ...target };
  const byNumber = Object.fromEntries(Object.entries(records).map(([number, record]) => [digits(number), record]));
  const result = await collectDatajud(PORTAL, { monitoredTerms: state.terms }, state, {
    processNumbers: Object.keys(records), sleep: async () => {},
    fetchImpl: async (_url, init) => {
      const number = String(init.body).match(/\d{20}/)[0];
      return new Response(JSON.stringify({ hits: { hits: byNumber[number] ? [{ _source: { numeroProcesso: number, ...byNumber[number] } }] : [] } }), { status: 200 });
    }
  });
  return { state, result, byId: id => state.processes.find(item => item.id === id), tasks: state.tasks.map(task => [task.scope || '', task.privateOwnerUserId || '', task.client]).sort() };
}

test('REV40D-OBS-02: cada cadastro recebe o andamento e a tarefa é a do cadastro, em qualquer ordem', async () => {
  const records = { [CNJ]: datajudRecord() };
  const orders = [[ownRecord(), officeRecord()], [officeRecord(), ownRecord()], [ownRecord('colega'), officeRecord(), ownRecord()]];
  for (const processes of orders) {
    const owners = processes.filter(item => item.scope === 'private').map(item => item.privateOwnerUserId);
    const { state, result, byId, tasks } = await collect({ processes: structuredClone(processes) }, records);
    assert.equal(state.processes.length, processes.length);
    for (const item of state.processes) assert.equal(item.lastMovement, 'Juntada de petição sintética', item.id);
    assert.equal(byId('p-escritorio').client, 'Cliente do Escritório');
    assert.deepEqual(tasks, [['', '', 'Cliente do Escritório'], ...owners.map(owner => ['private', owner, `${RESERVED} ${owner}`])].sort());
    assert.equal(new Set(state.tasks.map(task => task.externalId)).size, processes.length, 'identidades separadas');
    assert.equal(state.tasks.find(task => !task.scope).id.includes('private'), false);
    assert.deepEqual([result.found, result.updated], [1, 1], 'a contagem lida pela equipe não diz que há cadastro particular');
    // O dado do escritório não recebe nada do particular.
    assert.equal(JSON.stringify([byId('p-escritorio'), ...state.tasks.filter(task => !task.scope)]).includes(RESERVED), false);
    // Repetir a coleta não cria tarefa nova nem muda o que foi gravado.
    const again = await collect(structuredClone(state), records);
    assert.equal(again.state.tasks.length, state.tasks.length);
    const externalIds = state.processes.map(item => item.externalId);
    assert.equal(new Set(externalIds).size, processes.length, `cada cadastro tem identificador externo próprio: ${externalIds}`);
  }
});

test('REV40D-OBS-02: só um cadastro, cadastro sem escopo, processo novo, contatos e termos seguem o próprio acervo', async () => {
  assert.deepEqual((await collect({ processes: [officeRecord()] })).tasks, [['', '', 'Cliente do Escritório']]);
  assert.deepEqual((await collect({ processes: [ownRecord()] })).tasks, [['private', 'dona', `${RESERVED} dona`]]);

  // Cópia derivada sem escopo do particular: não vira tarefa do escritório nem segunda tarefa.
  const term = privateTerm('dona');
  const copy = await collect({ terms: [term], processes: [ownRecord(), { id: 'copia', number: CNJ, source: 'DataJud / CNJ', monitoredTermIds: [term.id] }] });
  assert.deepEqual(copy.tasks, [['private', 'dona', `${RESERVED} dona`]]);

  // Processo novo, descoberto por publicação particular: nasce particular, com identificador próprio.
  const publication = { id: 'pub', process: CNJ, source: 'DJEN', monitoredTermIds: [term.id], ...mine('dona') };
  const found = await collect({ terms: [OFFICE_TERM, term], processes: [], intimations: [publication] });
  assert.deepEqual(found.state.processes.map(item => [item.scope, item.privateOwnerUserId]), [['private', 'dona']]);
  assert.notEqual(found.state.processes[0].id, `datajud-cnj:process:${CNJ}`, 'não pode se fundir ao do escritório de mesmo id');
  assert.deepEqual(found.tasks, [['private', 'dona', '']]);
  const officeFound = await collect({ terms: [OFFICE_TERM, term], processes: [], intimations: [{ ...publication, scope: 'office', privateOwnerUserId: undefined, monitoredTermIds: [OFFICE_TERM.id] }] });
  assert.deepEqual(officeFound.state.processes.map(item => [item.id, item.scope]), [[`datajud-cnj:process:${CNJ}`, undefined]]);

  // Termo e publicação particulares não entram no cadastro nem na tarefa do escritório, e o contato particular não vira cliente dele.
  const mixed = await collect({
    terms: [OFFICE_TERM, term], intimations: [publication], contacts: [{ id: 'c-dona', name: RESERVED, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...mine('dona') }],
    processes: [ownRecord(), officeRecord({ client: '', monitoredTermIds: [OFFICE_TERM.id] })]
  });
  assert.deepEqual(mixed.byId('p-escritorio').monitoredTermIds, [OFFICE_TERM.id]);
  assert.deepEqual([mixed.byId('p-escritorio').client, mixed.byId('p-escritorio').contactId], ['', undefined]);
  assert.deepEqual(mixed.tasks, [['', '', ''], ['private', 'dona', `${RESERVED} dona`]]);
  // Relido do acervo, cada um continua no seu: a consulta não troca o cadastro do escritório de dono.
  const read = applyMonitoringScopes({ ...mixed.state, terms: [OFFICE_TERM, term] });
  assert.deepEqual(read.processes.map(item => [item.id, item.scope]).sort(), [['p-dona', 'private'], ['p-escritorio', 'office']]);
  assert.deepEqual(read.tasks.map(item => item.scope).sort(), ['office', 'private']);

  // Partes localizadas: o cadastro particular não escreve no contato do escritório.
  const party = { ...datajudRecord(), dadosBasicos: { polo: [{ polo: 'AT', partes: [{ pessoa: { nome: 'Parte Sintética', numeroDocumentoPrincipal: '00000000191' }, advogado: [{ nome: 'Advogada Particular', inscricao: '777888', uf: 'SP' }] }] }] } };
  const shared = { id: 'c-escritorio', name: 'Parte Sintética', document: '00000000191', contactRole: 'outro', relatedProcessNumbers: [SECOND], scope: 'office' };
  const parties = await collect({ terms: [term], contacts: [structuredClone(shared)], processes: [ownRecord('dona', { client: '' })] }, { [CNJ]: party });
  assert.deepEqual(parties.state.contacts, [shared]);
  assert.deepEqual([parties.state.processes[0].client, parties.state.processes[0].contactId], ['Parte Sintética', 'c-escritorio']);
  const both = await collect({ terms: [OFFICE_TERM, term], processes: [ownRecord('dona', { client: '' }), officeRecord({ client: '' })] }, { [CNJ]: party });
  assert.equal(both.byId('p-escritorio').client, '', 'quem representa a parte é o termo particular: o escritório não fica sabendo');
  assert.equal(both.byId('p-dona').client, 'Parte Sintética');
  assert.deepEqual(both.state.contacts.map(contact => [contact.scope, contact.contactRole]), [[undefined, 'outro']]);

  // O particular já trazia o identificador externo comum, da versão anterior: o do escritório não o repete.
  const legacyId = `datajud-cnj:process:${CNJ}`;
  const older = await collect({ processes: [ownRecord('dona', { externalId: legacyId }), officeRecord()] });
  assert.deepEqual(older.state.processes.map(item => item.externalId), [legacyId, undefined]);

  // Tarefa que a versão anterior gravou com o cliente particular é corrigida quando o andamento chega ao escritório.
  const record = datajudRecord();
  const at = new Date(record.movimentos[0].dataHora).toISOString();
  const id = `task:datajud:${digits(CNJ)}:85:${at}`;
  const repaired = await collect({ processes: [ownRecord('dona', { lastMovementAt: at }), officeRecord()], tasks: [{ id, externalId: id, title: TITLE, client: `${RESERVED} dona`, process: CNJ, status: 'a_fazer', monitoredTermIds: [] }] }, { [CNJ]: record });
  assert.deepEqual(repaired.state.tasks.map(task => [task.id, task.client, task.status]), [[id, 'Cliente do Escritório', 'a_fazer']]);

  // Custo: 250 números, 5 mil contatos e 5 mil publicações.
  const number = index => `${String(5_100_000 + index)}-10.2099.8.21.0001`;
  const big = {
    intimations: Array.from({ length: 5_000 }, (_, index) => ({ id: `i-${index}`, process: number(index % 250), scope: 'office' })), tasks: [], terms: [OFFICE_TERM, term],
    contacts: Array.from({ length: 5_000 }, (_, index) => ({ id: `c-${index}`, name: `Contato ${index}`, relatedProcessNumbers: [number(index % 250)] })),
    processes: Array.from({ length: 500 }, (_, index) => (index % 2 ? officeRecord({ id: `e-${index}`, number: number(index >> 1) }) : ownRecord('dona', { id: `p-${index}`, number: number(index >> 1) })))
  };
  const start = performance.now();
  for (let index = 0; index < 250; index += 1) datajudInternals.mergeDatajudRecord({ numeroProcesso: digits(number(index)), ...record }, number(index), 'tjrs', PORTAL, { monitoredTerms: big.terms }, big);
  assert.equal(big.tasks.length, 500);
  assert.ok(performance.now() - start < 4_000, `${(performance.now() - start).toFixed(0)} ms`);
});

test('REV40D-OBS-02: pelas rotas, nenhum perfil lê o cliente particular, cada cadastro recebe o andamento e outro escritório não é tocado', async () => {
  const office = await officeWithSources(['gestor', 'associada', 'estagiario']);
  try {
    const { people, sync, datajud } = office;
    // A dona é a gestora, que também pode sincronizar.
    const { titular, gestor: dona, associada, estagiario } = people;
    await dona.save(state => { state.processes.push(ownRecord(dona.id, { id: 'p-dona', client: RESERVED })); });
    await titular.save(state => { state.processes.push(officeRecord({ client: '' }), officeRecord({ id: 'p-so-escritorio', number: SECOND, client: 'Cliente Dois' })); });
    const order = (await dona.state()).state.processes.filter(item => digits(item.number) === digits(CNJ)).map(item => item.scope);
    assert.deepEqual(order, ['private', 'office'], 'o particular vem primeiro na lista');
    const second = await office.secondOffice();
    await second.save(state => { state.processes.push(officeRecord({ client: 'Cliente de Outro Escritório' })); });
    await datajud({ [digits(CNJ)]: datajudRecord(), [digits(SECOND)]: datajudRecord(6) });

    const colleagues = [titular, associada, estagiario];
    const nobodyReads = async moment => {
      for (const person of [...colleagues, second]) {
        for (const route of ['/api/state', '/api/events', '/api/sync/status', '/api/audit/export', '/api/search?q=RESERVADO']) {
          const text = await (await person.get(route)).text();
          assert.equal((route.includes('search') ? JSON.stringify(JSON.parse(text).results || []) : text).includes(RESERVED), false, `${person.name} em ${route}, ${moment}`);
        }
      }
    };
    const answer = await sync(titular);
    assert.equal(JSON.stringify(answer).includes(RESERVED), false, 'resposta da sincronização');
    const tasksOf = list => list.filter(task => task.title === TITLE).map(task => [digits(task.process), task.scope || 'office', task.client]).sort();
    const officeTasks = [[digits(CNJ), 'office', ''], [digits(SECOND), 'office', 'Cliente Dois']];
    assert.deepEqual(tasksOf(answer.tasks), officeTasks);
    await nobodyReads('depois da sincronização');
    const tab = await screenOf(titular);
    await tab.applySync(answer);
    await nobodyReads('depois de gravar pela tela');
    for (const person of colleagues) {
      const { state } = await person.state();
      assert.deepEqual(tasksOf(state.tasks), officeTasks, person.name);
      assert.deepEqual(state.processes.map(item => [item.id, item.lastMovement]).sort(), [['p-escritorio', 'Juntada de petição sintética'], ['p-so-escritorio', 'Juntada de petição sintética']], 'o andamento chega ao cadastro do escritório, e a gravação não o retira');
    }
    const events = await (await dona.get('/api/events')).json();
    assert.deepEqual(tasksOf(events.tasks), [[digits(CNJ), 'office', ''], [digits(CNJ), 'private', RESERVED], [digits(SECOND), 'office', 'Cliente Dois']]);

    // A dona sincroniza e grava pela própria aba: o cliente dela não passa para o cadastro do escritório.
    await datajud({ [digits(CNJ)]: datajudRecord(1, 'Conclusos sintéticos') });
    const own = await screenOf(dona);
    await own.applySync(await sync(dona));
    await nobodyReads('depois de a dona sincronizar');
    const { state } = await dona.state();
    assert.deepEqual(state.processes.filter(item => digits(item.number) === digits(CNJ)).map(item => [item.id, item.client, item.lastMovement, item.scope]).sort(), [['p-dona', RESERVED, 'Conclusos sintéticos', 'private'], ['p-escritorio', '', 'Conclusos sintéticos', 'office']]);
    assert.equal(tasksOf(state.tasks).filter(([, scope]) => scope === 'private').length, 2, 'as tarefas da dona ficam no acervo dela');
    const { state: shared } = await titular.state();
    assert.equal(tasksOf(shared.tasks).length, 3);
    assert.match(shared.sources.find(source => source.id === 'datajud-cnj').detail, /^1\/2 processos localizados; 1 atualizado$/, 'a situação da fonte conta números, não cadastros');

    // O outro escritório não recebeu nada até sincronizar, e então recebe só o dele.
    assert.deepEqual([(await second.state()).state.processes.map(item => item.lastMovement), tasksOf((await (await second.get('/api/events')).json()).tasks)], [[undefined], []]);
    assert.deepEqual(tasksOf((await sync(second)).tasks), [[digits(CNJ), 'office', 'Cliente de Outro Escritório']]);
    assert.equal((await (await dona.get('/api/events')).text()).includes('Outro Escritório'), false);
  } finally {
    await office.end();
  }
});
