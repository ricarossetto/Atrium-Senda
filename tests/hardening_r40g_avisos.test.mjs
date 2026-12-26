/**
 * Rodada 40G — REV40F-OBS-02: avisos, boletim e organização automática usam o cadastro do acervo do registro.
 * O cadastro particular do mesmo número não cala o aviso do escritório, não troca quem recebe, não leva cliente
 * nem responsável para outro acervo, seja qual for a ordem da lista.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyAutoOrganize, planAutoOrganize } from '../lib/ai/auto-organize.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { EVENT_TYPES, NotificationService } from '../lib/notifications/notification-service.mjs';
import { linkedRegistrations } from '../lib/office/process-registrations.mjs';

const WS = 'ws-r40g';
const CNJ = '5006666-12.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const NOW = '2099-12-01T09:00:00-03:00';
const mine = owner => ({ scope: 'private', privateOwnerUserId: owner });
const user = (id, role = 'collaborator') => ({ id, username: `${id}.teste`, email: `${id}@example.test`, role, status: 'active' });
const USERS = [user('titular', 'master_admin'), user('responsavel'), user('dona'), user('outra'), user('estagiario')];
const office = { id: 'p-escritorio', number: CNJ, client: OFFICE_CLIENT, responsible: 'Responsável Escritório', responsibleUserIds: ['responsavel'], scope: 'office' };
const ownOf = (owner, extra = {}) => ({ id: `p-${owner}`, number: CNJ, client: `${RESERVED}-${owner}`, responsible: `Responsável ${owner}`, responsibleUserIds: ['estagiario'], ...mine(owner), ...extra });
const deleted = { ...office, id: 'p-antigo', captureSuppressed: true };

function permutations(list) {
  if (list.length < 2) return [list];
  return list.flatMap((item, index) => permutations(list.toSpliced(index, 1)).map(rest => [item, ...rest]));
}
const nameOf = processes => processes.map(item => item.id).join(', ') || 'nenhum';
/** Listas em que o escritório tem o processo, e listas em que só alguém o tem como particular. */
const WITH_OFFICE = [[office], [office, ownOf('dona')], [office, ownOf('dona', { restricted: true })], [office, ownOf('dona'), ownOf('outra')], [office, deleted, ownOf('dona')]].flatMap(permutations);
const ONLY_PRIVATE = [[ownOf('dona')], [ownOf('dona'), ownOf('outra')], [deleted, ownOf('dona')]].flatMap(permutations);

function recorder() {
  const events = [];
  const service = Object.create(NotificationService.prototype);
  service.db = { recordEvent: event => { events.push(event); return { isNew: true }; }, purgeTaskCompletionEvents() {} };
  service.getWorkspaceUsers = async () => USERS;
  return { events, service };
}

test('REV40F-OBS-02: prazo e andamento do escritório geram aviso, e os que só existem como particular não', async () => {
  const task = { id: 't1', title: 'Prazo sintético', process: CNJ, deadline: '2099-12-02', status: 'a_fazer', scope: 'office' };
  const movement = { process: CNJ, date: '2099-12-01', description: 'Andamento sintético' };
  const run = async (processes, taskExtra = {}, movementExtra = {}) => {
    const { events, service } = recorder();
    await service.checkDeadlines(WS, [{ ...task, ...taskExtra }], { now: new Date(NOW), processes });
    await service.onNewMovements(WS, [{ ...movement, ...movementExtra }], { processes });
    return events.map(event => event.payload.restricted);
  };
  for (const processes of WITH_OFFICE) {
    assert.deepEqual(await run(processes), [false, false], nameOf(processes));
    assert.deepEqual(await run(processes, { processId: 'p-escritorio' }, { processId: 'p-escritorio' }), [false, false], nameOf(processes));
    assert.deepEqual(await run(processes.map(item => (item.id === 'p-escritorio' ? { ...item, secrecy: true } : item))), [true, true], `sigiloso: ${nameOf(processes)}`);
    // O vínculo que aponta para o particular de alguém continua fora, como na tela.
    if (processes.some(item => item.id === 'p-dona')) assert.deepEqual(await run(processes, { processId: 'p-dona' }, { processId: 'p-dona' }), [], nameOf(processes));
  }
  for (const processes of ONLY_PRIVATE) assert.deepEqual(await run(processes), [], nameOf(processes));
  // Cópia dos dados derivados, sem o escopo, não transforma o particular em cadastro do escritório.
  const copy = { id: 'p-dona', number: CNJ, client: 'Cópia sem escopo' };
  for (const processes of permutations([ownOf('dona'), copy])) assert.deepEqual(await run(processes), [], 'cópia sem escopo');
});

test('REV40F-OBS-02: a conclusão avisa quem é do acervo da tarefa, com o cliente dele', async () => {
  const run = async (processes, extra = {}) => {
    const { events, service } = recorder();
    await service.onTasksCompleted(WS, [{ id: 't1', title: 'Tarefa', process: CNJ, status: 'concluida', completedAt: NOW, ...extra }], { processes });
    return events.map(({ payload }) => [payload.audienceUserIds, payload.client]);
  };
  for (const processes of WITH_OFFICE) {
    const label = nameOf(processes);
    assert.deepEqual(await run(processes), [[['responsavel'], OFFICE_CLIENT]], label);
    assert.deepEqual(await run(processes, { scope: 'office', processId: 'p-escritorio', assigneeUserId: 'outra' }), [[['outra', 'responsavel'], OFFICE_CLIENT]], label);
    // Sem cadastro particular, a tarefa da pessoa usa o do escritório, que ela já vê.
    assert.deepEqual(await run(processes, mine('dona')), [[['dona'], processes.some(item => item.id === 'p-dona') ? `${RESERVED}-dona` : OFFICE_CLIENT]], label);
    const unassigned = processes.map(item => (item.id === 'p-escritorio' ? { ...item, responsibleUserIds: [] } : item));
    assert.deepEqual(await run(unassigned), [[['titular'], OFFICE_CLIENT]], `sem responsável: ${label}`);
  }
  for (const processes of ONLY_PRIVATE) {
    const several = processes.some(item => item.id === 'p-outra');
    if (processes.some(item => item.captureSuppressed)) {
      assert.deepEqual(await run(processes), [], 'o processo do escritório foi excluído');
      continue;
    }
    assert.deepEqual(await run(processes), several ? [] : [[['dona'], `${RESERVED}-dona`]], nameOf(processes));
    assert.deepEqual(await run(processes, mine('estagiario')), [[['estagiario'], '']], `o cliente de outra pessoa não vai: ${nameOf(processes)}`);
  }
});

test('REV40F-OBS-02: o boletim leva prazo, audiência, andamento e publicação do escritório só a quem é do processo', async t => {
  const send = async (processes, records = {}) => {
    const db = new NotificationDatabase({ inMemory: true });
    try {
      db.setSetting('notifications_enabled_at', '2099-11-30T00:00:00.000Z');
      const provider = { getFromAddress: () => 'teste@example.test', checkBudget: () => ({ allowed: true }), sendEmail: async () => ({ providerMessageId: 'sintetica' }) };
      const service = new NotificationService({ db, provider, routingSecret: 'segredo-sintetico-de-teste', securityManager: { listUsers: () => USERS }, logger: { warn() {} } });
      const state = {
        processes,
        tasks: [{ id: 't1', title: 'Prazo sintético', process: CNJ, deadline: '2099-12-02', status: 'a_fazer', scope: 'office' }],
        agenda: [{ id: 'a1', title: 'Audiência sintética', process: CNJ, date: '2099-12-01', time: '15:00', scope: 'office' }],
        intimations: [{ id: 'pub', externalId: 'pub-ext', process: CNJ, text: 'Texto sintético', scope: 'office' }],
        ...records
      };
      for (const [type, payload] of [
        [EVENT_TYPES.PUBLICATION_NEW, { id: 'pub', process: CNJ }], [EVENT_TYPES.MOVEMENT_NEW, { id: 'mov', process: CNJ, description: 'Andamento sintético' }],
        [EVENT_TYPES.DEADLINE_CRITICAL, { taskId: 't1', title: 'Prazo sintético', process: CNJ }], [EVENT_TYPES.HEARING_NEW, { id: 'a1', title: 'Audiência sintética', process: CNJ }]
      ]) {
        const { id } = db.recordEvent({ workspaceId: WS, eventType: type, fingerprint: type, payload });
        db.db.prepare('UPDATE notification_events SET created_at = ? WHERE id = ?').run(new Date('2099-12-01T07:00:00-03:00').toISOString(), id);
      }
      await service.dispatchScheduledBulletins(WS, USERS, state, { now: NOW });
      return Object.fromEntries(USERS.map(({ id, email }) => {
        const row = db.db.prepare("SELECT id FROM notification_outbox WHERE recipient = ? AND event_type = 'OPERATIONAL_BULLETIN'").get(email);
        const payload = row ? db.getOutboxItemById(row.id).payload : null;
        if (!payload) return [id, null];
        assert.equal(`${payload.html}${payload.text}${JSON.stringify(payload.events)}`.includes(RESERVED), false);
        const context = payload.digestContext;
        return [id, [payload.events.length, context.deadlines.length, context.agendaToday.length, context.deadlines[0]?.restricted, payload.html.includes('Texto sintético')]];
      }));
    } finally {
      db.close();
    }
  };
  const nobody = Object.fromEntries(USERS.map(({ id }) => [id, null]));
  for (const processes of WITH_OFFICE) {
    assert.deepEqual(await send(processes), { ...nobody, responsavel: [4, 1, 1, false, true] }, nameOf(processes));
    const secret = await send(processes.map(item => (item.id === 'p-escritorio' ? { ...item, restricted: true } : item)));
    assert.deepEqual(secret, { ...nobody, responsavel: [4, 1, 1, true, false] }, `sigiloso: ${nameOf(processes)}`);
  }
  for (const processes of ONLY_PRIVATE) assert.deepEqual(await send(processes), nobody, nameOf(processes));

  await t.test('o mesmo id nos dois acervos', async () => {
    const pair = item => permutations([{ ...item, scope: 'office' }, { ...item, title: RESERVED, text: RESERVED, ...mine('dona') }]);
    const tasks = pair({ id: 't1', title: 'Prazo sintético', process: CNJ, deadline: '2099-12-02', status: 'a_fazer' });
    const agenda = pair({ id: 'a1', title: 'Audiência sintética', process: CNJ, date: '2099-12-01', time: '15:00' });
    const intimations = pair({ id: 'pub', externalId: 'pub-ext', process: CNJ, text: 'Texto sintético' });
    for (const order of [0, 1]) {
      const result = await send([office, ownOf('dona')], { tasks: tasks[order], agenda: agenda[order], intimations: intimations[order] });
      assert.deepEqual(result, { ...nobody, responsavel: [4, 1, 1, false, true] }, `ordem ${order}`);
    }
  });
});

test('REV40F-OBS-02: a organização automática dá à tarefa o responsável do cadastro do mesmo acervo', () => {
  const members = [{ displayName: 'Titular Teste', status: 'active' }, { displayName: 'Outra Pessoa', status: 'active' }];
  const plan = (processes, extra = {}, more = {}) => planAutoOrganize({ state: { processes, tasks: [{ id: 't1', status: 'andamento', process: CNJ, ...extra }], ...more }, members, now: new Date(NOW) }).taskChanges;
  for (const processes of WITH_OFFICE) {
    assert.deepEqual(plan(processes), [{ id: 't1', responsible: 'Responsável Escritório' }], nameOf(processes));
    const expected = processes.some(item => item.id === 'p-dona') ? 'Responsável dona' : 'Responsável Escritório';
    assert.deepEqual(plan(processes, mine('dona')), [{ id: 't1', collection: 'private:dona', responsible: expected }], nameOf(processes));
  }
  for (const processes of ONLY_PRIVATE.filter(list => !list.some(item => item.captureSuppressed))) {
    assert.deepEqual(plan(processes), [], `o responsável do particular não vai para o escritório: ${nameOf(processes)}`);
  }

  // Mesmo id nos dois acervos: a mudança cai só no registro certo, e o grupo de ação usa só publicação do acervo.
  const area = { configuration: { actionGroups: [{ name: 'Previdenciário' }] }, intimations: [{ id: 'i1', process: CNJ, parties: 'Cliente - INSTITUTO NACIONAL DO SEGURO SOCIAL - INSS', ...mine('dona') }] };
  for (const processes of permutations([{ ...office, id: 'p' }, { ...ownOf('dona'), id: 'p' }])) {
    for (const tasks of permutations([{ id: 't', status: 'andamento', process: CNJ, scope: 'office' }, { id: 't', status: 'andamento', process: CNJ, ...mine('dona') }])) {
      const state = structuredClone({ processes, tasks, ...area });
      applyAutoOrganize(state, planAutoOrganize({ state, members, now: new Date(NOW) }), { nowIso: NOW });
      const pick = (list, field) => Object.fromEntries(list.map(item => [item.scope, item[field]]));
      assert.deepEqual(pick(state.tasks, 'responsible'), { office: 'Responsável Escritório', private: 'Responsável dona' });
      assert.deepEqual(pick(state.processes, 'actionGroup'), { office: undefined, private: 'Previdenciário' });
    }
  }
});

test('REV40F-OBS-02: a procura do cadastro responde sem lista, sem número e sem vínculo', () => {
  const find = linkedRegistrations(null);
  assert.deepEqual([find(null), find({ process: CNJ })], [{ processes: [], office: true, owner: '' }, { processes: [], office: true, owner: '' }]);
  assert.deepEqual(linkedRegistrations([null, 'x', ownOf('dona')])({ process: 'sem número', processId: 'outro' }), { processes: [], office: true, owner: '' });
});
