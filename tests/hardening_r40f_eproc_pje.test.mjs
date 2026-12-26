/**
 * Rodada 40F — REV40E-OBS-02: o que o eproc e o PJe informam entra no cadastro do próprio acervo. O número
 * que também é particular de alguém não leva o cliente nem o contato dessa pessoa para o registro da equipe,
 * em qualquer ordem da lista, e o relatório atualiza todos os cadastros. Sem rede e sem certificado.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { downloadProcessWithA1, reconcileEprocSourceItems, selectEprocSweepTargets, sweepAndEnrichProcessesWithA1 } from '../lib/judicial/eproc-a1-downloader.mjs';
import { mergeEprocReportInventory, normalizeReportRecord } from '../lib/judicial/eproc/sync/report-sync.mjs';
import { mergePjeInventoryIntoState } from '../lib/judicial/pje/sync/ingest-inventory.mjs';
import { filterOfficeState, filterPrivateScopeState } from '../lib/office/access-control.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const PORTAL = 'tjrs-eproc-1g';
const RESERVED = 'CLIENTE-RESERVADO';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const mine = owner => ({ scope: 'private', privateOwnerUserId: owner });
const officeProcess = { id: 'p-escritorio', number: CNJ, client: OFFICE_CLIENT, contactId: 'c-escritorio', portalId: PORTAL, scope: 'office' };
const ownProcess = owner => ({ id: `p-${owner}`, number: CNJ, client: `${RESERVED} ${owner}`, contactId: `c-${owner}`, portalId: PORTAL, ...mine(owner) });
const contacts = [
  { id: 'c-escritorio', name: OFFICE_CLIENT, contactRole: 'cliente', relatedProcessNumbers: [CNJ], scope: 'office' },
  ...['dona', 'colega'].map(owner => ({ id: `c-${owner}`, name: `${RESERVED} ${owner}`, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...mine(owner) }))
];
const stateWith = (processes, more = {}) => structuredClone({ processes, contacts, intimations: [], tasks: [], agenda: [], documents: [], audit: [], terms: [], settings: {}, ...more });
const permutations = list => (list.length < 2 ? [list] : list.flatMap((item, index) => permutations(list.toSpliced(index, 1)).map(rest => [item, ...rest])));
/** O que cada pessoa lê: os escopos que a leitura do acervo resolve e, depois, os filtros do servidor. */
const viewOf = (state, id, role = 'admin') => {
  const user = { id, role, username: id, displayName: id, officePermissions: [], permissions: [] };
  return filterPrivateScopeState(applyMonitoringScopes(structuredClone(state)), user, { teams: [] });
};
const enforcedView = (state, id, role) => filterOfficeState(viewOf(state, id, role), { id, role, permissions: [], officePermissions: [] }, { teams: [] });
const withoutPrivateData = (view, label) => assert.equal(JSON.stringify(view).includes(RESERVED), false, label);

const panelItem = (more = {}) => ({ itemType: 'open_deadline', processNumber: CNJ, event: 'Intimação', subject: 'Contestação', sentAt: '01/12/2099', deadlineAt: '10/12/2099', sourceText: 'Texto sintético', ...more });
const panel = (state, items = [panelItem()], collectedAt = '2099-12-02T10:00:00.000Z') => reconcileEprocSourceItems(state, {
  portalId: PORTAL, portalLabel: 'TJRS 1G', openDeadlines: items, collectedAt, collectionStatus: { open_deadline: { collected: true } }
});

test('REV40E-OBS-02: no Painel do eproc, a intimação e a tarefa do escritório ficam com a equipe em qualquer ordem', () => {
  for (const processes of permutations([officeProcess, ownProcess('dona'), ownProcess('colega')])) {
    const order = processes.map(item => item.id).join(', ');
    const state = stateWith(processes);
    const counts = panel(state);
    assert.deepEqual([counts.created, counts.deadlines], [1, 1], order);
    panel(state, undefined, '2099-12-03T10:00:00.000Z');
    assert.equal(state.intimations.length, 1, `a segunda coleta não repete a intimação: ${order}`);
    assert.equal(state.tasks.length, 1, order);
    for (const [id, role] of [['titular', 'master_admin'], ['estagiario', 'estagiario']]) {
      const view = viewOf(state, id, role);
      assert.equal(view.intimations.length, 1, `${id} vê a intimação: ${order}`);
      assert.deepEqual([view.intimations[0].client, view.intimations[0].contactId], [OFFICE_CLIENT, 'c-escritorio'], order);
      assert.equal(view.tasks.length, 1, order);
      withoutPrivateData(view, `${id}: ${order}`);
      withoutPrivateData(enforcedView(state, id, role), `${id}, acesso por equipe: ${order}`);
    }
  }
});

test('REV40E-OBS-02: sem processo do escritório, o item do Painel é de cada pessoa que tem o particular', () => {
  for (const owners of [['dona', 'colega'], ['colega', 'dona']]) {
    const state = stateWith(owners.map(ownProcess));
    const counts = panel(state);
    assert.deepEqual([counts.created, counts.deadlines, state.processes.length], [1, 1, 2], 'conta itens do Painel e não cria processo do escritório');
    panel(state, undefined, '2099-12-03T10:00:00.000Z');
    assert.deepEqual([state.intimations.length, state.tasks.length], [2, 2]);
    assert.equal(new Set(state.intimations.map(item => item.id)).size, 2);
    for (const owner of owners) {
      const view = viewOf(state, owner);
      assert.deepEqual([view.intimations.length, view.tasks.length], [1, 1], owner);
      assert.equal(view.intimations[0].client, `${RESERVED} ${owner}`);
      assert.equal(JSON.stringify(view).includes(`${RESERVED} ${owner === 'dona' ? 'colega' : 'dona'}`), false, owner);
    }
    for (const id of ['titular', 'estagiario']) {
      const view = viewOf(state, id);
      assert.deepEqual([view.intimations.length, view.tasks.length], [0, 0], id);
      withoutPrivateData(view, id);
    }
    // O escritório cadastra o processo depois: recebe o próprio registro, e cada particular continua com o seu.
    state.processes.push({ ...officeProcess });
    panel(state, undefined, '2099-12-04T10:00:00.000Z');
    panel(state, undefined, '2099-12-05T10:00:00.000Z');
    const team = viewOf(state, 'titular');
    assert.deepEqual([team.intimations.length, team.tasks.length, state.intimations.length, state.tasks.length], [1, 1, 3, 3]);
    assert.equal(team.intimations[0].client, OFFICE_CLIENT);
    assert.equal(new Set(state.intimations.map(item => item.id)).size, 3);
    assert.equal(state.tasks.some(task => task.absorbedInto), false, 'a tarefa de um acervo não absorve a de outro');
    withoutPrivateData(team, 'depois do cadastro do escritório');
  }
});

test('REV40E-OBS-02: a coleta corrige a intimação do escritório que recebeu o cliente e o contato do particular', () => {
  for (const processes of permutations([officeProcess, ownProcess('dona')])) {
    const state = stateWith(processes);
    panel(state);
    const wrong = { client: `${RESERVED} dona`, clientName: `${RESERVED} dona`, contactId: 'c-dona' };
    Object.assign(state.intimations[0], wrong, { treatmentStatus: 'in_review' });
    Object.assign(state.tasks[0], wrong);
    assert.equal(viewOf(state, 'titular').intimations.length, 0, 'o vínculo errado escondia o registro da equipe');
    panel(state, undefined, '2099-12-03T10:00:00.000Z');
    const view = viewOf(state, 'titular');
    assert.deepEqual([view.intimations[0].client, view.intimations[0].clientName, view.intimations[0].contactId, view.intimations[0].treatmentStatus], [OFFICE_CLIENT, OFFICE_CLIENT, 'c-escritorio', 'in_review']);
    assert.equal(view.tasks.length, 1);
    withoutPrivateData(view, 'depois da correção');
  }
  // Cliente escrito por pessoa, que não é o do particular, continua como está.
  const state = stateWith([ownProcess('dona'), officeProcess]);
  panel(state);
  state.intimations[0].client = 'Cliente Digitado';
  panel(state, undefined, '2099-12-03T10:00:00.000Z');
  assert.equal(state.intimations[0].client, 'Cliente Digitado');
});

const reportRecord = normalizeReportRecord({ cnj: CNJ.replace(/\D/g, ''), number: CNJ, judicialUnit: 'VARA SINTÉTICA', actionClass: 'PROCEDIMENTO SINTÉTICO', plaintiff: 'Autor Teste', defendant: 'Réu Teste', subject: 'Assunto Teste', lastEvent: 'Sentença', rawLastEventDate: '01/12/2099 10:00:00', lastEventAt: '2099-12-01T10:00:00.000Z', caseValue: 'R$ 1.000,00' }, PORTAL);

test('REV40E-OBS-02: o relatório do eproc atualiza todos os cadastros do número e conta uma vez', () => {
  for (const processes of permutations([officeProcess, ownProcess('dona'), ownProcess('colega')])) {
    const state = stateWith(processes);
    const merge = () => mergeEprocReportInventory(state, { portalId: PORTAL, portalLabel: 'TJRS 1G', records: [reportRecord], collectedAt: '2099-12-02T10:00:00.000Z' });
    assert.deepEqual(merge(), { created: 0, updated: 1, untouched: 0 });
    assert.deepEqual(state.processes.map(item => [item.id, item.lastEvent, item.client]), processes.map(item => [item.id, 'Sentença', item.client]), 'cada cadastro com o andamento e o próprio cliente');
    assert.notEqual(state.processes[0].eprocReport, state.processes[1].eprocReport, 'cada cadastro guarda a própria cópia do relatório');
    assert.deepEqual(merge(), { created: 0, updated: 0, untouched: 1 });
    withoutPrivateData(viewOf(state, 'titular').processes, 'relatório');
  }
});

const inventory = (processNumber = CNJ) => ({
  portalId: 'tjmt-pje-1g', portalName: 'PJe TJMT', collectedAt: '2099-12-02T10:00:00.000Z',
  acervo: { state: 'loaded', processes: [{ processNumber, court: 'Vara Teste', summary: 'Conclusos', lastDate: '01/12/2099' }] },
  expedientes: { state: 'loaded', situations: [], processes: [{ processNumber, summary: 'Conclusos', lastDate: '01/12/2099' }], expedientes: [{ expedienteIdentity: 'id:900000001', processNumber, summary: 'Intimação para contestar', lastDate: '01/12/2099', situation: 'Pendentes', prazoFinal: '10/12/2099' }] }
});
const pje = state => mergePjeInventoryIntoState(state, inventory(), { now: '2099-12-02T10:00:00.000Z', workspaceId: 'ws-teste' });

test('REV40E-OBS-02: no PJe, cada cadastro é atualizado e a intimação do escritório leva o cliente do escritório', () => {
  for (const processes of permutations([officeProcess, ownProcess('dona'), ownProcess('colega')])) {
    const order = processes.map(item => item.id).join(', ');
    const first = pje(stateWith(processes));
    assert.deepEqual([first.counters.processesCreated, first.counters.processesUpdated], [0, 1], order);
    assert.deepEqual(first.state.processes.map(item => [item.id, item.lastMovement, item.client]), processes.map(item => [item.id, 'Conclusos', item.client]), order);
    const second = pje(first.state);
    assert.deepEqual([second.counters.processesUnchanged, second.counters.tasksCreated, second.counters.pjeIntimationsCreated], [1, 0, 0], order);
    for (const id of ['titular', 'estagiario']) {
      const view = viewOf(second.state, id);
      assert.deepEqual([view.intimations.length, view.tasks.length, view.tasks[0]?.client], [1, 1, OFFICE_CLIENT], `${id}: ${order}`);
      withoutPrivateData(view, `${id}: ${order}`);
    }
  }
});

test('REV40E-OBS-02: processo novo do PJe não nasce com o contato particular, e o que já nasceu é corrigido', () => {
  const onlyPrivateContact = contacts.filter(contact => contact.id === 'c-dona');
  const created = pje(stateWith([], { contacts: onlyPrivateContact }));
  assert.equal(created.counters.processesCreated, 1);
  assert.deepEqual([created.state.processes[0].client, created.state.processes[0].contactId], ['', undefined]);
  const team = viewOf(created.state, 'titular');
  assert.deepEqual([team.processes.length, team.intimations.length, team.tasks.length], [1, 1, 1]);
  withoutPrivateData(team, 'processo novo');

  // Com contato do escritório, ele é usado mesmo que o particular venha antes na lista.
  const linked = pje(stateWith([], { contacts: [contacts[1], contacts[0]] }));
  assert.deepEqual([linked.state.processes[0].client, linked.state.processes[0].contactId], [OFFICE_CLIENT, 'c-escritorio']);

  // Registro que uma versão anterior criou com o contato particular.
  const legacy = created.state;
  Object.assign(legacy.processes[0], { client: `${RESERVED} dona`, contactId: 'c-dona' });
  assert.equal(viewOf(legacy, 'titular').processes.length, 0);
  const repaired = viewOf(pje(legacy).state, 'titular');
  assert.equal(repaired.processes.length, 1);
  withoutPrivateData(repaired.processes, 'processo corrigido');
});

test('REV40E-OBS-02: no PJe, sem processo do escritório, a comunicação e a tarefa são de cada dono', () => {
  for (const owners of [['dona', 'colega'], ['colega', 'dona']]) {
    const first = pje(stateWith(owners.map(ownProcess)));
    assert.deepEqual([first.counters.processesCreated, first.counters.pjeIntimationsCreated], [0, 1]);
    const { state } = pje(first.state);
    assert.deepEqual([state.processes.length, state.intimations.length, state.tasks.length], [2, 2, 2]);
    for (const owner of owners) {
      const view = viewOf(state, owner);
      assert.deepEqual([view.intimations.length, view.tasks.length, view.tasks[0].client], [1, 1, `${RESERVED} ${owner}`], owner);
      assert.equal(JSON.stringify(view).includes(`${RESERVED} ${owner === 'dona' ? 'colega' : 'dona'}`), false, owner);
    }
    const team = viewOf(state, 'titular');
    assert.deepEqual([team.processes.length, team.intimations.length, team.tasks.length], [0, 0, 0]);
    withoutPrivateData(team, 'só particular');
  }
});

const details = {
  number: CNJ, clientName: 'Cliente Informado pelo Portal', clientPoleConfirmed: true, clientDocument: '', clientPosition: 'AUTOR', opposingParty: 'Parte Contrária Teste', opposingPartyDocument: '', opposingPosition: 'RÉU',
  actionClass: 'PROCEDIMENTO SINTÉTICO', court: '1ª Vara Sintética', status: 'Em andamento', accessKey: '', secrecy: false, secrecyExplicit: true, movementsCount: 1, movements: [{ sequence: '1', date: '01/12/2099', description: 'Distribuição', documents: [] }]
};
async function withPortal(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r40f-eproc-'));
  try {
    const pfx = path.join(directory, 'sintetico.pfx');
    await writeFile(pfx, 'certificado sintético');
    const saved = [];
    const common = state => ({
      portalId: PORTAL,
      securityManager: { decrypt: value => value, encrypt: value => value },
      credentialManager: {
        dataDirectory: directory, async init() {}, async readRawSecrets() { return { certificate: { path: pfx, passphrase: 'senha-sintetica' }, totpSecrets: {}, processAccessKeys: {} }; },
        async getPortalTotpSecret() { return 'JBSWY3DPEHPK3PXP'; }, async saveProcessAccessKey() { return { ok: true }; }
      },
      readStateEnvelope: async () => ({ state, revision: 1 }),
      saveState: async next => { saved.push(structuredClone(next)); return { revision: 2 }; }
    });
    const dependencies = {
      createModernizedPfx: async () => ({ modernPath: 'sintetico-2.pfx', modernPassphrase: 'x', cleanup: async () => {} }),
      launchPersistentContext: async () => ({ pages: () => [{ waitForTimeout: async () => {}, url: () => 'https://eproc1g.tjrs.jus.br/eproc/' }], close: async () => {} }),
      authenticateEprocWithCertAndTotp: async () => ({ ok: true, state: 'CONNECTED' }),
      collectEprocDeadlines: async () => ({ openDeadlines: [panelItem()], pendingIntimations: [], collectionErrors: [], collectionStatus: { open_deadline: { discovered: true, collected: true }, pending_intimation: { discovered: true, collected: true } } }),
      collectEprocHearings: async () => ({ hearings: [], collectionErrors: [], collectionStatus: { discovered: true, collected: true }, pages: 1 }),
      collectEprocSessions: async () => ({ sessions: [], collectionErrors: [], collectionStatus: { collected: false } }),
      openEprocProcessDetails: async () => true,
      extractProcessDetails: async () => structuredClone(details)
    };
    await run({ common, dependencies, directory, saved });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('REV40E-OBS-02: a varredura completa do eproc não leva cliente nem contato particular para a equipe', async () => {
  assert.deepEqual(selectEprocSweepTargets([ownProcess('dona'), officeProcess], PORTAL, { processNumber: CNJ }).map(item => item.id), ['p-escritorio', 'p-dona'], 'a atualização de um número alcança todos os cadastros');
  await withPortal(async ({ common, dependencies, saved }) => {
    for (const processes of permutations([{ ...officeProcess, client: '', contactId: '' }, ownProcess('dona')])) {
      const order = processes.map(item => item.id).join(', ');
      const result = await sweepAndEnrichProcessesWithA1({ ...common(stateWith(processes, { contacts: contacts.slice(1, 2) })), processNumber: CNJ, maxProcesses: 1, dependencies });
      const state = saved.at(-1);
      withoutPrivateData(result.updatedProcesses, `resultado lido pela equipe: ${order}`);
      const team = viewOf(state, 'titular');
      assert.deepEqual([team.processes.length, team.intimations.length, team.tasks.length], [1, 1, 1], order);
      assert.equal(team.processes[0].client, 'Cliente Informado pelo Portal', order);
      assert.equal(team.intimations[0].client, 'Cliente Informado pelo Portal', order);
      withoutPrivateData(team, order);
      const own = viewOf(state, 'dona').processes.find(item => item.id === 'p-dona');
      assert.deepEqual([own.client, own.contactId], [`${RESERVED} dona`, 'c-dona'], order);
      assert.equal(own.movements.length, 1, 'o particular também recebe os dados do portal');
    }
  });
});

test('REV40E-OBS-02: os autos baixados entram no cadastro de quem pediu', async () => {
  await withPortal(async ({ common, dependencies, directory, saved }) => {
    const file = path.join(directory, 'peca.pdf');
    await writeFile(file, 'peça sintética');
    const documentStorage = { init: async () => {}, put: async () => ({ checksum: 'a'.repeat(64) }) };
    for (const processes of permutations([officeProcess, ownProcess('dona')])) {
      for (const [processId, owner, seen] of [['', 'p-escritorio', 1], ['p-escritorio', 'p-escritorio', 1], ['p-dona', 'p-dona', 0]]) {
        await downloadProcessWithA1({
          ...common(stateWith(processes)), cnj: CNJ, processId, documentStorage,
          dependencies: { ...dependencies, downloadAndOrganizeProcessDocuments: async () => ({ files: [{ name: 'peca.pdf', path: file, type: 'peca' }], totalFiles: 1, piecesCount: 1 }) }
        });
        const state = saved.at(-1);
        assert.equal(state.documents[0].ownerId, owner);
        assert.equal(viewOf(state, 'titular').documents.length, seen, `documento de ${owner}`);
      }
    }
  });
});
