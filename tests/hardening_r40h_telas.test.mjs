/**
 * Rodada 40H — REV40G-BLK-01: os formulários usam o acervo do registro. O do escritório não
 * oferece processo nem contato particular, e a tela avisa quando o servidor recusa um. A conferência no navegador
 * é da 40I.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { clientWasRefused, markTypedClient } from '../js/core/client-reconciliation.js';
import { reachableChoices } from '../js/core/office-scope.js';
import { Store } from '../js/core/store.js';
import { createAgendaFeature } from '../js/features/agenda.js';
import { createLeadsFeature } from '../js/features/leads.js';
import { propagateProcessClient } from '../js/features/processes.js';
import { createTasksFeature } from '../js/features/tasks.js';

const CNJ = '5006666-12.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const own = { scope: 'private', privateOwnerUserId: 'dona' };
const processes = [{ id: 'p-dona', number: CNJ, client: RESERVED, contactId: 'c-dona', ...own }, { id: 'p-escritorio', number: CNJ, client: OFFICE_CLIENT, contactId: 'c-escritorio', scope: 'office' }];
const contacts = [{ id: 'c-dona', name: RESERVED, contactRole: 'cliente', ...own }, { id: 'c-escritorio', name: OFFICE_CLIENT, contactRole: 'cliente', scope: 'office' }];
const documentRef = { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, documentElement: { dataset: { ui: 'v2' } }, body: { classList: { add() {}, remove() {} } } };

test('REV40G-BLK-01: o formulário do registro do escritório não oferece processo nem contato particular', () => {
  const opened = [];
  const options = {
    store: { state: { processes, contacts, tasks: [], agenda: [], leads: [], intimations: [], configuration: {}, settings: {} } }, documentRef, openModal: (mode, title, eyebrow, fields) => opened.push(fields),
    normalizeText: value => String(value || ''), escapeHtml: String, decodeHtmlEntities: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, getContacts: () => contacts, getCurrentUserName: () => 'Pessoa Teste', isTerminalStatus: () => false, getColumns: () => []
  };
  const forms = {
    tarefa: [record => createTasksFeature(options).openTaskModal(record), ['process', 'client']],
    compromisso: [record => createAgendaFeature(options).openModal(record), ['process', 'client']],
    atendimento: [record => createLeadsFeature(options).openLeadModal(record), ['client']]
  };
  for (const [label, [open, names]] of Object.entries(forms)) {
    const offered = record => { opened.length = 0; open(record); return names.map(name => opened[0].find(field => field.name === name).suggestions.map(item => item.id).sort()); };
    const all = { process: ['p-dona', 'p-escritorio'], client: ['c-dona', 'c-escritorio'] };
    assert.deepEqual(offered({ id: 'x', process: CNJ, scope: 'office' }), names.map(name => [all[name][1]]), `${label} do escritório`);
    assert.deepEqual(offered({ id: 'x', process: CNJ }), names.map(name => [all[name][1]]), `${label} sem escopo gravado`);
    assert.deepEqual(offered({ id: 'x', process: CNJ, ...own }), names.map(name => all[name]), `${label} particular`);
    assert.deepEqual(offered({}), names.map(name => all[name]), `${label} novo`);
  }
  assert.deepEqual(reachableChoices(null, { id: 'x' }), []);
  const portal = readFileSync(new URL('../js/portal.js', import.meta.url), 'utf8');
  const form = portal.slice(portal.indexOf('openIntimationModal('), portal.indexOf('openProcessModal(defaults'));
  assert.equal(form.match(/reachableChoices\((?:processes|contacts), defaults\)/g)?.length, 2, 'o formulário da publicação usa a mesma regra');
  assert.doesNotMatch(form, /suggestions: (?:processes|contacts)\.map/);
});

test('REV40G-BLK-01: o cliente do processo alcança só o acervo dele e não apaga o que alguém informou', () => {
  const build = () => ({
    contacts: structuredClone(contacts), intimations: [], agenda: [],
    tasks: [{ id: 'vazia', process: CNJ, client: '' }, { id: 'generica', process: CNJ, client: 'Cliente não informado' }, { id: 'anterior', processId: 'p-escritorio', client: 'cliente  antígo' }, { id: 'informada', process: CNJ, client: 'Cliente informado' }, { id: 'outra', process: '5000000-00.2099.8.21.0002', client: '' }, { id: 'particular', process: CNJ, client: '', ...own }]
  });
  const office = build();
  assert.equal(propagateProcessClient(office, processes[1], 'Cliente Antigo'), 4);
  assert.deepEqual(office.tasks.map(item => [item.id, item.client, item.processId, item.contactId]), [
    ['vazia', OFFICE_CLIENT, 'p-escritorio', 'c-escritorio'], ['generica', OFFICE_CLIENT, 'p-escritorio', 'c-escritorio'], ['anterior', OFFICE_CLIENT, 'p-escritorio', 'c-escritorio'],
    ['informada', 'Cliente informado', 'p-escritorio', undefined], ['outra', '', undefined, undefined], ['particular', '', undefined, undefined]
  ]);
  const particular = build();
  assert.equal(propagateProcessClient(particular, processes[0]), 1);
  assert.deepEqual(particular.tasks.filter(item => item.processId || item.client === RESERVED).map(item => item.id), ['anterior', 'particular']);
  // Processo do escritório ainda ligado ao contato particular, sem cliente ou sem nada: não há o que levar.
  for (const process of [{ ...processes[1], client: RESERVED, contactId: 'c-dona' }, { ...processes[1], client: '' }, null]) assert.equal(propagateProcessClient(build(), process), 0);
});

test('REV40G-BLK-01: com o mesmo id nos dois acervos, a tela altera só o registro editado', () => {
  Store.state = { tasks: [{ id: 'mesma', title: 'Particular', ...own }, { id: 'mesma', title: 'Do escritório', scope: 'office' }] };
  Store.save = () => {};
  Store.upsert('tasks', { id: 'mesma', title: 'Alterada', scope: 'office' });
  assert.deepEqual(Store.state.tasks.map(item => [item.scope, item.title]), [['private', 'Particular'], ['office', 'Alterada']]);
  Store.upsert('tasks', { id: 'mesma', title: 'Minha', ...own });
  assert.deepEqual(Store.state.tasks.map(item => item.title), ['Minha', 'Alterada']);
  Store.state.tasks.pop();
  Store.upsert('tasks', { id: 'mesma', title: 'Sem escopo' });
  assert.deepEqual(Store.state.tasks.map(item => item.title), ['Sem escopo'], 'id único vale em qualquer acervo');
});

test('REV40G-BLK-01: a tela informa a troca de cliente e percebe a recusa do servidor', () => {
  const now = '2099-12-01T00:00:00.000Z';
  const defaults = { id: 't', client: 'Cliente Antigo', scope: 'office' };
  for (const [client, expected] of [['Cliente Novo', now], ['cliente  antigo', undefined], ['', undefined], ['sem cliente', undefined]]) {
    const records = [{ id: 't', client: 'Particular', ...own }, { id: 't', client, scope: 'office' }];
    assert.equal(markTypedClient(records, defaults, now), Boolean(expected), client);
    assert.deepEqual(records.map(item => item.clientTypedAt), [undefined, expected]);
  }
  assert.equal(markTypedClient([{ id: 't', client: 'Cliente Novo' }], {}, now), false, 'o registro novo não tem cliente trocado');

  const sent = { id: 't', client: RESERVED, contactId: 'c-dona', processId: 'p-dona' };
  assert.equal(clientWasRefused([{ id: 't', client: '' }], sent), true);
  assert.equal(clientWasRefused([{ id: 't', client: RESERVED, processId: 'p-dona' }], sent), true);
  assert.equal(clientWasRefused([{ ...sent, title: 'Outro' }], sent), false);
  assert.equal(clientWasRefused([{ id: 't', client: 'cliente-reservado', processId: 'p-1' }], { id: 't', client: RESERVED, contactId: '' }), false);
  assert.equal(clientWasRefused([], sent), true, 'registro descartado inteiro também é recusa (REV40I-OBS-02)');
  for (const nothing of [[[], { client: RESERVED }], [[{ id: 't' }], null]]) assert.equal(clientWasRefused(...nothing), false);
});
