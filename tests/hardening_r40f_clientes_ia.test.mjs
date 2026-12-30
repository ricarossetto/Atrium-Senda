/**
 * Rodada 40F — REV40E-OBS-03: o vínculo entre cliente e processo sugerido pela IA diz de qual acervo é e só
 * alcança o processo, as tarefas e os contatos desse acervo, no servidor e na tela, em qualquer ordem da lista.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyClientReconciliation } from '../js/core/client-reconciliation.js';
import { applyClientLinks } from '../lib/contacts/client-links.mjs';
import { officeWithSources, screenOf } from './r40e-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const mine = owner => ({ scope: 'private', privateOwnerUserId: owner });
const officeRecords = {
  processes: { id: 'p-escritorio', number: CNJ, client: '', scope: 'office' },
  tasks: { id: 't-escritorio', title: `Contestação de ${OFFICE_CLIENT}`, process: CNJ, client: '', status: 'a_fazer', scope: 'office' },
  contacts: { id: 'c-escritorio', name: OFFICE_CLIENT, contactRole: 'cliente', scope: 'office' }
};
const ownRecords = (owner, name = `${RESERVED} ${owner}`) => ({
  processes: { id: `p-${owner}`, number: CNJ, client: '', ...mine(owner) },
  tasks: { id: `t-${owner}`, title: `Contestação de ${name}`, process: CNJ, client: '', status: 'a_fazer', ...mine(owner) },
  contacts: { id: `c-${owner}`, name, contactRole: 'cliente', ...mine(owner) }
});
const stateOf = groups => structuredClone(Object.fromEntries(['processes', 'tasks', 'contacts'].map(name => [name, groups.map(group => group[name])])));
const permutations = list => (list.length < 2 ? [list] : list.flatMap((item, index) => permutations(list.toSpliced(index, 1)).map(rest => [item, ...rest])));
const link = (clientName, more = {}) => ({ processNumber: CNJ, clientName, confidence: 0.97, ...more });
const clientsOf = state => Object.fromEntries([...state.processes, ...state.tasks].map(item => [item.id, [item.client, item.contactId]]));

test('REV40E-OBS-03: cada vínculo alcança só o acervo dele, em qualquer ordem dos cadastros e dos vínculos', () => {
  const links = [link(OFFICE_CLIENT, { contactId: 'c-escritorio', scope: 'office' }), ...['dona', 'colega'].map(owner => link(`${RESERVED} ${owner}`, { contactId: `c-${owner}`, ...mine(owner) }))];
  for (const groups of permutations([officeRecords, ownRecords('dona'), ownRecords('colega')])) {
    for (const apply of [applyClientReconciliation, applyClientLinks]) {
      for (const order of [links, links.toReversed()]) {
        const state = stateOf(groups);
        assert.deepEqual(apply(state, order), { linkedProcesses: 3, updatedRecords: 6 });
        const expected = Object.fromEntries([['escritorio', OFFICE_CLIENT], ['dona', `${RESERVED} dona`], ['colega', `${RESERVED} colega`]].flatMap(([id, name]) => [`p-${id}`, `t-${id}`].map(record => [record, [name, `c-${id}`]])));
        assert.deepEqual(clientsOf(state), expected);
      }
    }
  }
});

test('REV40E-OBS-03: vínculo sem acervo é do escritório, e o escritório não usa contato de uma pessoa', () => {
  for (const groups of permutations([officeRecords, ownRecords('dona')])) {
    const state = stateOf(groups);
    // Formato antigo, sem escopo: vale para o cadastro do escritório, nunca para o particular.
    applyClientReconciliation(state, [link(OFFICE_CLIENT)]);
    assert.deepEqual([clientsOf(state)['p-escritorio'][0], clientsOf(state)['p-dona'][0]], [OFFICE_CLIENT, '']);
    const refused = stateOf(groups);
    for (const id of ['c-dona', undefined]) assert.deepEqual(applyClientReconciliation(refused, [link(`${RESERVED} dona`, { contactId: id })]), { linkedProcesses: 0, updatedRecords: 0 });
    assert.equal(clientsOf(refused)['p-escritorio'][0], '');
    // O particular pode usar o contato do escritório.
    applyClientReconciliation(refused, [link(OFFICE_CLIENT, mine('dona'))]);
    assert.deepEqual([clientsOf(refused)['p-dona'], clientsOf(refused)['p-escritorio']], [[OFFICE_CLIENT, 'c-escritorio'], ['', undefined]]);
  }
  // Sem cadastro do acervo do vínculo, nada muda.
  assert.deepEqual(applyClientReconciliation(stateOf([ownRecords('dona')]), [link(`${RESERVED} dona`)]), { linkedProcesses: 0, updatedRecords: 0 });
});

test('REV40E-OBS-03: no servidor, o registro coletado sem escopo segue o termo e o processo já cadastrado', () => {
  const term = { id: 'termo-dona', type: 'oab', oabNumber: '777888', oabUf: 'SP', registration: 'OAB/SP 777888', ...mine('dona') };
  const build = () => ({
    processes: [{ id: 'novo', number: CNJ, client: '', monitoredTermIds: ['termo-dona'] }], tasks: [{ id: 't', process: CNJ, client: '' }], events: [{ id: 'e', process: CNJ, client: '' }],
    contacts: [{ id: 'c-dona', name: `${RESERVED} dona`, contactRole: 'cliente', ...mine('dona') }]
  });
  const suggested = [link(`${RESERVED} dona`, mine('dona'))];
  const onlyOwn = build();
  assert.deepEqual(applyClientLinks(onlyOwn, suggested, { terms: [term], processes: [] }), { linkedProcesses: 1, updatedRecords: 3 });
  // Com o processo no escritório, a tarefa sem escopo é da equipe e não recebe o cliente particular.
  const shared = build();
  applyClientLinks(shared, suggested, { terms: [term], processes: [officeRecords.processes] });
  assert.deepEqual([shared.processes[0].client, shared.tasks[0].client, shared.events[0].client], [`${RESERVED} dona`, '', '']);
});

test('REV40E-OBS-03: pelas rotas, com IA simulada, o cliente particular não chega ao processo nem à tarefa da equipe', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r40f-ia-'));
  const files = { answer: path.join(directory, 'resposta.json'), log: path.join(directory, 'perguntas.jsonl') };
  const suggest = (cnj, names) => writeFile(files.answer, JSON.stringify(names.map(clientName => ({ processNumber: cnj, clientName, confidence: 0.97, basis: 'represented-by-monitored-lawyer', evidence: `Contestação de ${RESERVED}` }))));
  const askedAbout = async cnj => (await readFile(files.log, 'utf8')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(JSON.parse(line)[0].parts[0].text).cases.filter(item => item.processNumber === cnj)).at(-1);
  await writeFile(files.answer, '[]');
  await writeFile(files.log, '');
  const sources = await officeWithSources(['gestor', 'estagiario'], { env: { NODE_OPTIONS: `--import=${new URL('./r40f-offline.mjs', import.meta.url).href}`, GEMINI_API_KEY: 'chave-sintetica-r40f', R40F_AI_FILE: files.answer, R40F_AI_LOG: files.log } });
  try {
    const { titular, gestor: dona, estagiario } = sources.people;
    // Um número por situação, com os mesmos registros dos dois acervos.
    const numbered = (records, cnj) => Object.fromEntries(Object.entries(records).map(([name, record]) => [name, { ...record, id: name === 'contacts' ? record.id : `${record.id}-${cnj.slice(0, 7)}`, ...(name === 'processes' ? { number: cnj } : name === 'tasks' ? { process: cnj } : {}) }]));
    const add = (person, records, cnj) => person.save(state => {
      for (const [name, record] of Object.entries(numbered(records, cnj))) if (!state[name].some(item => item.id === record.id)) state[name].push(record);
    });
    const of = (state, cnj) => [...state.processes.filter(item => item.number === cnj), ...state.tasks.filter(item => item.process === cnj)];
    const ownClients = async cnj => of((await dona.state()).state, cnj).filter(item => item.scope === 'private').map(item => item.client);
    const teamSees = async (cnj, client, label) => {
      for (const person of [titular, estagiario]) {
        const { state } = await person.state();
        const suffix = cnj.slice(0, 7);
        assert.deepEqual(of(state, cnj).map(item => [item.id, item.client]), [[`p-escritorio-${suffix}`, client], [`t-escritorio-${suffix}`, client]], `${person.name}: ${label}`);
        assert.equal(JSON.stringify(state).includes(RESERVED), false, `estado de ${person.name}: ${label}`);
        const found = await (await person.get(`/api/search?q=${encodeURIComponent(RESERVED)}`)).json();
        assert.deepEqual(found.results, [], `busca de ${person.name}: ${label}`);
      }
      const exported = await titular.get('/api/audit/export');
      assert.equal(exported.status, 200);
      assert.equal((await exported.text()).includes(RESERVED), false, `auditoria: ${label}`);
    };
    const syncAs = async (person, cnj, names) => {
      await suggest(cnj, names);
      const screen = await screenOf(person);
      const answer = await sources.sync(person);
      await screen.applySync(answer);
      return answer;
    };
    const group = ownRecords(dona.id, RESERVED);
    const scopes = answer => answer.clientLinks.map(item => [item.scope, item.clientName]).sort();
    for (const [index, inverted] of [false, true].entries()) {
      const label = inverted ? 'particular antes na lista' : 'escritório antes na lista';
      const [first, second] = [0, 1].map(step => `500${index}66${step}-12.2099.8.21.0001`);
      for (const cnj of [first, second]) {
        await add(titular, officeRecords, cnj);
        await add(dona, group, cnj);
        const position = async () => of((await dona.state()).state, cnj)[0].scope;
        if ((await position() === 'private') !== inverted) await dona.save(state => { state.processes.reverse(); state.tasks.reverse(); });
        assert.equal(await position(), inverted ? 'private' : 'office', label);
      }

      // A IA só responde o nome particular: o processo do escritório continua sem cliente.
      const answer = await syncAs(dona, first, [RESERVED]);
      assert.deepEqual(answer.clientLinks.map(item => [item.scope, item.processId, item.clientName]), [['private', numbered(group, first).processes.id, RESERVED]], label);
      assert.deepEqual(await ownClients(first), [RESERVED, RESERVED], label);
      await teamSees(first, '', label);
      // Cada caso leva só a evidência do próprio acervo.
      const cases = await askedAbout(first);
      assert.deepEqual(cases.map(item => [item.evidence.includes(OFFICE_CLIENT), item.evidence.includes(RESERVED)]).sort(), [[false, true], [true, false]], label);

      // Outra pessoa que administra sincroniza: o caso particular não é enviado, e o nome não volta.
      const answered = await syncAs(titular, first, [RESERVED, OFFICE_CLIENT]);
      assert.equal(JSON.stringify(await askedAbout(first)).includes(RESERVED), false);
      assert.equal(JSON.stringify(answered).includes(RESERVED), false);
      assert.deepEqual(answered.clientLinks.map(item => [item.scope, item.clientName, item.evidence]), [['office', OFFICE_CLIENT, `Contestação de ${OFFICE_CLIENT}`]]);
      await teamSees(first, OFFICE_CLIENT, label);

      // As duas sugestões na mesma resposta, na tela da dona: cada uma vai para o cadastro certo.
      assert.deepEqual(scopes(await syncAs(dona, second, [OFFICE_CLIENT, RESERVED])), [['office', OFFICE_CLIENT], ['private', RESERVED]], label);
      assert.deepEqual(await ownClients(second), [RESERVED, RESERVED], label);
      await teamSees(second, OFFICE_CLIENT, `${label}, as duas sugestões`);
    }
  } finally {
    await sources.end();
    await rm(directory, { recursive: true, force: true });
  }
});
