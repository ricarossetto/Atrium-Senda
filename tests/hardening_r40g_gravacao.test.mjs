/**
 * Rodada 40G — REV40F-OBS-04: com o mesmo `id` no cadastro do escritório e no particular (dados antigos), a
 * gravação de quem vê os dois, ou só um, mantém os dois, cada um com os próprios dados, em qualquer ordem.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { filterOfficeState, filterPrivateScopeState, mergePrivateScopeState, mergeVisibleClientState, restoreRecordsUnseenByClient } from '../lib/office/access-control.mjs';
import { restoreContactFinanceFields, restoreProcessFinanceFields } from '../lib/office/office-insights.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { collapseDuplicateProcessRows } from '../lib/office/process-rows.mjs';
import { preserveCanonicalTreatment } from '../lib/publications/treatment-authority.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const mine = owner => ({ scope: 'private', privateOwnerUserId: owner });
const NAMES = ['processes', 'tasks', 'contacts', 'agenda', 'intimations'];
const RECORDS = {
  processes: { id: 'mesmo-processo', number: CNJ, client: OFFICE_CLIENT, feeAmount: 100, responsibleUserIds: ['titular'], assignmentStatus: 'assigned' },
  tasks: { id: 'mesma-tarefa', title: 'Tarefa do escritório', process: CNJ, status: 'a_fazer' },
  contacts: { id: 'mesmo-contato', name: OFFICE_CLIENT, contactRole: 'cliente' },
  agenda: { id: 'mesmo-compromisso', title: 'Compromisso do escritório', process: CNJ, date: '2099-12-20' },
  intimations: { id: 'mesma-publicacao', externalId: 'djen:1', source: 'djen', title: 'Intimação', process: CNJ, text: 'Texto sintético', treatmentStatus: 'untreated' }
};
const OWN = {
  processes: { client: RESERVED, feeAmount: 999, responsibleUserIds: [] },
  tasks: { title: `Tarefa de ${RESERVED}` },
  contacts: { name: RESERVED },
  agenda: { title: `Compromisso de ${RESERVED}` },
  intimations: { client: RESERVED, treatmentStatus: 'treated', treatedBy: 'Pessoa dona' }
};
const pairOf = (name, owner) => [{ ...RECORDS[name], scope: 'office' }, { ...RECORDS[name], ...OWN[name], ...mine(owner) }];
const stateOf = (owner, reversed) => ({ terms: [], ...Object.fromEntries(NAMES.map(name => [name, reversed ? pairOf(name, owner).toReversed() : pairOf(name, owner)])) });
const user = (id, extra = {}) => ({ id, username: id, role: 'user', memberKind: 'lawyer', permissions: [], officePermissions: [], ...extra });
const powers = ['office.manage', 'processes.read_all', 'processes.create', 'tasks.read_all', 'agenda.read_all', 'contacts.read_all', 'publications.read_all', 'finance.write', 'finance.read'];
const MANAGER = { role: 'master_admin', permissions: powers, officePermissions: powers };
/** Escopo, dono e conteúdo de cada registro, sem depender da ordem. */
const summary = state => Object.fromEntries(NAMES.map(name => [name, state[name].map(item => [item.scope, item.privateOwnerUserId || '', item.client || item.title || item.name]).sort()]));

test('REV40F-OBS-04: nos dois modos, salvar mantém o registro de cada acervo, para quem vê os dois ou só um', () => {
  for (const reversed of [false, true]) {
    const current = stateOf('dona', reversed);
    const expected = summary(current);
    for (const [who, sees] of [[user('dona', MANAGER), 2], [user('titular', MANAGER), 1]]) {
      for (const [mode, merge, read] of [
        ['shadow', mergePrivateScopeState, state => filterPrivateScopeState(state, who)],
        ['enforced', mergeVisibleClientState, state => filterOfficeState(filterPrivateScopeState(state, who), who)]
      ]) {
        const label = `${mode}, ${who.id}, ${reversed ? 'particular' : 'escritório'} primeiro`;
        const view = read(structuredClone(current));
        for (const name of NAMES) assert.equal(view[name].length, sees, `${label}: ${name}`);
        for (const sent of [view, Object.fromEntries(Object.entries(view).map(([name, list]) => [name, Array.isArray(list) ? list.toReversed() : list]))]) {
          const next = merge(current, structuredClone(sent), who, { allowPrivateCreation: true });
          assert.deepEqual(summary(next), expected, label);
          assert.deepEqual(restoreRecordsUnseenByClient(current, next, view), { restored: [], removed: [] }, label);

          // Quem edita o do escritório não altera o da pessoa, e a exclusão vale só para o que saiu.
          const edited = structuredClone(sent);
          edited.tasks.find(item => item.scope === 'office').description = 'Anotação sintética';
          const kept = merge(current, edited, who, { allowPrivateCreation: true });
          assert.deepEqual(kept.tasks.map(item => [item.scope, item.description]).sort(), [['office', 'Anotação sintética'], ['private', undefined]], label);
          const without = structuredClone(sent);
          without.contacts = without.contacts.filter(item => item.scope !== 'office');
          const emptied = merge(current, without, who, { allowPrivateCreation: true });
          assert.deepEqual(emptied.contacts.map(item => item.scope), ['private'], label);
          assert.deepEqual(restoreRecordsUnseenByClient(current, emptied, view).removed, [{ collection: 'contacts', count: 1 }], label);
        }
        // Reenviar o próprio registro duas vezes não cria linha, e o que não foi entregue volta.
        const twice = structuredClone(view); twice.tasks.push(structuredClone(twice.tasks[0]));
        if (mode === 'enforced') assert.deepEqual(summary(merge(current, twice, who, {})).tasks, expected.tasks, label);
        const lost = { ...structuredClone(current), contacts: current.contacts.filter(item => item.scope === 'office') };
        restoreRecordsUnseenByClient(current, lost, { ...view, contacts: view.contacts.filter(item => item.scope === 'office') });
        assert.deepEqual(summary(lost).contacts, expected.contacts, label);
      }
    }
  }
});

test('REV40F-OBS-04: honorário, tratamento, vínculo e linha repetida continuam no próprio acervo', () => {
  for (const reversed of [false, true]) {
    const current = stateOf('dona', reversed);
    const processes = structuredClone(current.processes).map(item => ({ ...item, feeAmount: 1 }));
    restoreProcessFinanceFields(processes, current.processes);
    assert.deepEqual(processes.map(item => [item.scope, item.feeAmount]).sort(), [['office', 100], ['private', 999]]);
    const [officeContact, ownContact] = pairOf('contacts', 'dona');
    const contacts = [{ ...officeContact, expenses: [{ id: 'e1' }] }, { ...ownContact, expenses: [{ id: 'e2' }] }];
    const sent = structuredClone(contacts).map(item => ({ ...item, expenses: [] }));
    restoreContactFinanceFields(sent, reversed ? contacts.toReversed() : contacts);
    assert.deepEqual(sent.map(item => item.expenses[0].id), ['e1', 'e2']);

    const next = structuredClone(current);
    for (const item of next.intimations) Object.assign(item, { treatmentStatus: 'discarded', treatedBy: 'Outra pessoa' });
    preserveCanonicalTreatment(current, next);
    assert.deepEqual(next.intimations.map(item => [item.scope, item.treatmentStatus, item.treatedBy]).sort(), [['office', 'untreated', undefined], ['private', 'treated', 'Pessoa dona']]);

    // Tarefa do escritório ligada ao id repetido continua do escritório.
    const linked = { id: 't-ligada', title: 'Ligada', processId: 'mesmo-processo', contactId: 'mesmo-contato', intimationId: 'mesma-publicacao', status: 'a_fazer', scope: 'office' };
    const scoped = applyMonitoringScopes({ ...structuredClone(current), tasks: [linked] });
    assert.equal(scoped.tasks[0].scope, 'office');
    assert.deepEqual(filterPrivateScopeState(scoped, user('estagiario')).tasks.map(item => item.id), ['t-ligada']);

    const collapsed = collapseDuplicateProcessRows(structuredClone(current.processes));
    assert.deepEqual(collapsed.map(item => [item.scope, item.client]).sort(), [['office', OFFICE_CLIENT], ['private', RESERVED]], 'o cliente particular não entra no do escritório');
    const repeated = collapseDuplicateProcessRows([...structuredClone(current.processes), { ...pairOf('processes', 'dona')[0], stage: 'recurso', updatedAt: '2099-12-01' }]);
    assert.deepEqual(repeated.map(item => [item.scope, item.client, item.stage]).sort(), [['office', OFFICE_CLIENT, 'recurso'], ['private', RESERVED, undefined]]);
  }
});

test('REV40F-OBS-04, por rota: nos dois modos, salvar várias vezes mantém os dois registros e o nome continua reservado', async () => {
  const { context, people } = await officeWithMembers(['gestor', 'estagiario']);
  try {
    const { titular, gestor, estagiario } = people;
    const base = (await titular.state()).state;
    for (const mode of ['shadow', 'enforced']) {
      const res = await fetch(context.url('/api/office'), { method: 'PATCH', headers: { ...titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessMode: mode }) });
      assert.equal(res.status, 200, await res.clone().text());
      for (const reversed of [false, true]) {
        const initial = stateOf(gestor.id, reversed);
        initial.processes.forEach(item => { if (item.scope === 'office') item.responsibleUserIds = [titular.id]; });
        await context.writeState({ ...base, ...initial });
        const expected = summary(initial);
        const label = `${mode}, ${reversed ? 'particular' : 'escritório'} primeiro`;
        for (const [round, person] of [gestor, titular, gestor, titular, gestor].entries()) {
          await person.save(state => { state.tasks.find(item => item.scope !== 'private').description = `Anotação ${round}`; });
          const seen = Object.fromEntries((await Promise.all([gestor, titular, estagiario].map(async one => [one.name, (await one.state()).state]))));
          assert.deepEqual(summary(seen.gestor), expected, `${label}, gravação ${round + 1}`);
          assert.deepEqual(seen.gestor.tasks.map(item => [item.scope, item.description]).sort(), [['office', `Anotação ${round}`], ['private', undefined]], label);
          assert.deepEqual(seen.gestor.intimations.map(item => [item.scope, item.treatmentStatus]).sort(), [['office', 'untreated'], ['private', 'treated']], label);
          for (const name of NAMES) assert.deepEqual(seen.titular[name].map(item => item.scope), ['office'], `${label}: ${name}`);
          for (const one of ['titular', 'estagiario']) assert.equal(JSON.stringify(seen[one]).includes(RESERVED), false, `${label}: ${one}`);
        }
      }
    }
  } finally {
    await context.end();
  }
});
