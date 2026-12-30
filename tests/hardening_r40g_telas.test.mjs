/**
 * Rodada 40G — REV40F-OBS-03: as telas procuram o processo pelo vínculo e pelo acervo do registro. Quem vê o
 * cadastro do escritório e o próprio particular do mesmo número não recebe o cliente, os envolvidos nem o
 * vínculo de um no registro do outro, seja qual for a ordem da lista. A conferência no navegador é da 40H.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildActivityInbox } from '../js/core/activity-inbox.js';
import { createInvolvementIndex, publicationInvolvedPeople, taskInvolvedPeople, teamForTask } from '../js/core/office-involved.js';
import { findProcessForRecord, recordInvolvesMember } from '../js/core/office-involvement.js';
import { findLinkedProcess, linkedProcessFinder } from '../js/core/office-scope.js';
import { createPublicationsFeature } from '../js/features/publications.js';
import { buildTaskLinkLookup, resolveTaskClient } from '../js/views/ui-v2/tasks-presenter.js';

const CNJ = '5006666-12.2099.8.21.0001';
const DIGITS = CNJ.replace(/\D/g, '');
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const own = { scope: 'private', privateOwnerUserId: 'dona' };
const office = { id: 'p-escritorio', externalId: 'eproc:1', number: CNJ, client: OFFICE_CLIENT, responsibleUserIds: ['titular'], assignedTeamIds: ['time-escritorio'], scope: 'office' };
const particular = { id: 'p-dona', number: DIGITS, client: RESERVED, contactId: 'c-dona', responsibleUserIds: ['dona'], assignedTeamIds: ['time-dona'], ...own };
const others = { id: 'p-outra', number: CNJ, client: `${RESERVED}-outra`, scope: 'private', privateOwnerUserId: 'outra' };
const deleted = { ...office, id: 'p-antigo', client: 'Cliente antigo', captureSuppressed: true };
const users = ['titular', 'dona', 'outra'].map(id => ({ id, username: id, displayName: `Pessoa ${id}` }));
const teams = [{ id: 'time-dona', name: 'Da dona', memberIds: [] }, { id: 'time-escritorio', name: 'Do escritório', memberIds: [] }];

function permutations(list) {
  if (list.length < 2) return [list];
  return list.flatMap((item, index) => permutations(list.toSpliced(index, 1)).map(rest => [item, ...rest]));
}
const LISTS = [[office, particular], [office, particular, others], [deleted, office, particular]].flatMap(permutations);
const label = list => list.map(item => item.id).join(', ');

test('REV40F-OBS-03: a procura única escolhe pelo acervo, pelo vínculo e pelo número', () => {
  for (const processes of LISTS) {
    const finder = linkedProcessFinder(processes);
    const check = (record, expected, options) => {
      assert.equal(findLinkedProcess(processes, record, options)?.id, expected, `${JSON.stringify(record)}: ${label(processes)}`);
      assert.equal(finder(record, options)?.id, expected, `índice, ${JSON.stringify(record)}: ${label(processes)}`);
    };
    for (const number of [{ process: CNJ }, { processNumber: DIGITS }]) {
      check(number, 'p-escritorio');
      check(number, 'p-escritorio', { anyCollection: true });
      check({ ...number, ...own }, 'p-dona');
      check({ ...number, scope: 'private', privateOwnerUserId: 'estagiario' }, 'p-escritorio');
    }
    check({ processId: 'p-escritorio' }, 'p-escritorio');
    check({ processId: 'eproc:1' }, 'p-escritorio');
    // Vínculo antigo gravado errado: o número do mesmo acervo vence.
    check({ processId: 'p-dona', process: CNJ }, 'p-escritorio', { anyCollection: true });
    check({ processId: 'p-dona' }, undefined);
    check({ processId: 'p-dona' }, 'p-dona', { anyCollection: true });
    check({ process: '5000000-00.2099.8.21.0002' }, undefined, { anyCollection: true });
    check({}, undefined);
  }
  assert.equal(findLinkedProcess([particular], { process: CNJ }), null, 'o particular não responde pelo escritório');
  assert.equal(findLinkedProcess([particular], { process: CNJ }, { anyCollection: true }).id, 'p-dona', 'a não ser para abrir a quem o vê');
  assert.equal(findLinkedProcess([deleted], { process: CNJ }).id, 'p-antigo', 'o excluído só responde sozinho');
  assert.deepEqual([findLinkedProcess(null, { process: CNJ }), linkedProcessFinder(null)({ process: CNJ })], [null, null]);
});

test('REV40F-OBS-03: tarefa, publicação e atividade mostram o cliente do próprio acervo', () => {
  const contacts = [{ id: 'c-dona', name: RESERVED, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...own }];
  const feature = processes => createPublicationsFeature({ store: { state: { processes, contacts, intimations: [] } } });
  for (const processes of LISTS) {
    const lookup = buildTaskLinkLookup(processes, contacts, []);
    for (const index of [null, lookup]) {
      assert.equal(resolveTaskClient({ id: 't', process: CNJ }, processes, contacts, [], index), OFFICE_CLIENT, label(processes));
      assert.equal(resolveTaskClient({ id: 't', process: CNJ, ...own }, processes, contacts, [], index), RESERVED, label(processes));
    }
    const publications = feature(processes);
    assert.equal(publications.intimationParties({ process: CNJ }), OFFICE_CLIENT, label(processes));
    assert.equal(publications.intimationParties({ process: DIGITS, ...own }), RESERVED, label(processes));
    assert.equal(publications.intimationParties({ process: CNJ }, linkedProcessFinder(processes)), OFFICE_CLIENT, label(processes));

    const now = new Date('2099-12-01T12:00:00-03:00');
    const inbox = scope => buildActivityInbox({
      processes, settings: {},
      intimations: [{ id: 'i', title: 'Intimação', process: CNJ, publishedAt: '2099-12-01', treatmentStatus: 'untreated', ...scope }],
      tasks: [{ id: 't', title: 'Tarefa', process: CNJ, deadline: '2099-12-02', status: 'a_fazer', ...scope }],
      agenda: [{ id: 'a', title: 'Audiência', process: CNJ, date: '2099-12-02', ...scope }]
    }, { now }).filter(item => ['intimation', 'task', 'agenda'].includes(item.entityType));
    for (const [scope, id, client, hidden] of [[{}, 'p-escritorio', OFFICE_CLIENT, RESERVED], [own, 'p-dona', RESERVED, OFFICE_CLIENT]]) {
      const items = inbox(scope);
      assert.equal(items.length, 3, label(processes));
      for (const item of items) {
        assert.equal(item.processId, id, `${item.entityType}: ${label(processes)}`);
        assert.equal(item.context.includes(client), true);
        assert.equal(item.context.includes(hidden), false);
      }
    }
  }
  assert.equal(resolveTaskClient({ id: 't', process: CNJ }, [particular], contacts, []), '', 'sem cadastro do escritório, a tarefa fica sem cliente');
  assert.equal(feature([particular]).intimationParties({ process: CNJ }), '');
});

test('REV40F-OBS-03: os envolvidos e a equipe são do processo do mesmo acervo', () => {
  const lawyers = [{ name: 'Advogada Teste', oab: '000000', uf: 'RS' }];
  const intimations = [{ id: 'i-dona', process: CNJ, publicationLawyers: [{ name: 'Advogada Particular', oab: '000001', uf: 'RS' }], publishedAt: '2099-12-01', ...own }];
  for (const processes of LISTS) {
    const index = createInvolvementIndex({ processes, intimations, users, teams });
    for (const used of [null, index]) {
      const names = record => taskInvolvedPeople(record, users, processes, intimations, [], used).map(item => item.id || item.displayName);
      assert.deepEqual(names({ id: 't', process: CNJ }), ['titular'], label(processes));
      assert.deepEqual(names({ id: 't', process: CNJ, ...own }), ['dona'], label(processes));
      assert.deepEqual(names({ id: 't', processId: CNJ }), ['titular'], 'número gravado no vínculo');
      assert.equal(teamForTask({ process: CNJ }, teams, processes, used).id, 'time-escritorio');
      assert.equal(teamForTask({ process: CNJ, ...own }, teams, processes, used).id, 'time-dona');
      assert.deepEqual(publicationInvolvedPeople({ process: CNJ }, { users, processes, lawyers, index: used }).map(item => item.id), ['titular']);
      assert.deepEqual(publicationInvolvedPeople({ process: CNJ, ...own }, { users, processes, lawyers, index: used }).map(item => item.id), ['dona']);
    }
    assert.equal(findProcessForRecord({ process: CNJ }, processes).id, 'p-escritorio');
    assert.deepEqual(users.map(user => recordInvolvesMember({ process: CNJ }, processes, user, teams)), [true, false, false], label(processes));
    assert.deepEqual(users.map(user => recordInvolvesMember({ process: CNJ, ...own }, processes, user, teams)), [false, true, false], label(processes));
  }
  // Sem processo nem responsável, a publicação particular do mesmo número não diz quem é da tarefa do escritório.
  for (const used of [null, createInvolvementIndex({ intimations, users })]) {
    assert.deepEqual(taskInvolvedPeople({ id: 't', process: CNJ }, users, [], intimations, [], used), []);
    assert.equal(taskInvolvedPeople({ id: 't', process: CNJ, ...own }, users, [], intimations, [], used)[0].displayName, 'Advogada Particular');
  }
});

test('REV40F-OBS-03: nenhuma tela volta a procurar o processo só pelo número', () => {
  const read = name => readFileSync(new URL(`../js/${name}`, import.meta.url), 'utf8');
  const files = ['features/publications.js', 'features/tasks.js', 'features/dashboard.js', 'views/ui-v2/tasks-presenter.js', 'core/office-involved.js', 'core/office-involvement.js', 'core/activity-inbox.js', 'components/global-search.js', 'portal.js'];
  for (const name of files) {
    const source = read(name);
    assert.match(source, /findLinkedProcess|linkedProcessFinder/, name);
    assert.doesNotMatch(source, /rocesses\s*(?:\|\| \[\]\))?\.find\([^\n]*\.number/, name);
    assert.doesNotMatch(source, /(?:process|proc)(?:es)?By(?:Number|Digits)/i, name);
  }
  // O que grava vínculo ou cliente não usa o particular de alguém no registro do escritório.
  const modal = read('portal.js').split('openIntimationModal(defaults = {}) {')[1].slice(0, 900);
  assert.match(modal, /findLinkedProcess\(processes, defaults\);/);
  assert.match(modal, /reachableFrom\(collectionKey\(defaults\), contact\) &&/);
  assert.match(read('features/publications.js'), /const currentProcess = findLinkedProcess\(store\.state\.processes, item\);/);
});
