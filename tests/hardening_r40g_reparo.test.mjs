/**
 * Rodada 40G — REV40F-BLK-01: a coleta repara os registros que versões anteriores ligaram ao cliente particular
 * de alguém sem mostrar esse nome à equipe. O vínculo, o nome e o trecho saem juntos; se a origem do nome não puder
 * ser confirmada, o registro continua oculto. Sem rede e sem certificado.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { collectDatajud } from '../collector/adapters/datajud.mjs';
import { reconcileEprocSourceItems, sweepAndEnrichProcessesWithA1 } from '../lib/judicial/eproc-a1-downloader.mjs';
import { mergeEprocReportInventory, normalizeReportRecord } from '../lib/judicial/eproc/sync/report-sync.mjs';
import { mergePjeInventoryIntoState } from '../lib/judicial/pje/sync/ingest-inventory.mjs';
import { filterOfficeState, filterPrivateScopeState } from '../lib/office/access-control.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { planReservedClientRelease } from '../lib/office/reserved-client.mjs';
import { buildSearchEntries } from '../lib/search-index.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const PORTAL = 'tjrs-eproc-1g';
const RESERVED = 'ZZDONA CLIENTE';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const AT = '2099-12-02T10:00:00.000Z';
const LATER = '2099-12-03T10:00:00.000Z';
const mine = (owner = 'dona') => ({ scope: 'private', privateOwnerUserId: owner });
const permutations = items => (items.length < 2 ? [items] : items.flatMap((item, index) => permutations(items.toSpliced(index, 1)).map(rest => [item, ...rest])));
const provenance = { method: 'ai-grounded', confidence: 0.97, evidence: `Contestação de ${RESERVED} em trecho sintético`, model: 'teste', linkedAt: AT };
const wrongLink = { client: RESERVED, clientName: RESERVED, contactId: 'c-dona' };
const ownProcess = { id: 'p-dona', number: CNJ, client: RESERVED, contactId: 'c-dona', portalId: PORTAL, ...mine() };
const ownContact = { id: 'c-dona', name: RESERVED, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...mine() };
const officeProcess = { id: 'p-escritorio', number: CNJ, client: '', portalId: PORTAL, scope: 'office' };
/** Caso A: a IA da versão anterior ligou o cliente particular ao processo do escritório. */
const contaminated = { ...officeProcess, client: RESERVED, contactId: 'c-dona', clientLinkProvenance: provenance, title: `${RESERVED} — Procedimento comum (TJRS 1G)` };
const stateWith = (processes, more = {}) => structuredClone({ processes, contacts: [ownContact], intimations: [], tasks: [], agenda: [], documents: [], communications: [], audit: [], terms: [], settings: {}, ...more });

const panelItem = { itemType: 'open_deadline', processNumber: CNJ, event: 'Intimação', subject: 'Contestação', sentAt: '01/12/2099', deadlineAt: '10/12/2099', sourceText: 'Texto sintético' };
const inventory = {
  portalId: 'tjmt-pje-1g', portalName: 'PJe TJMT', collectedAt: AT, acervo: { state: 'loaded', processes: [{ processNumber: CNJ, court: 'Vara Teste', summary: 'Conclusos', lastDate: '01/12/2099' }] },
  expedientes: { state: 'loaded', situations: [], processes: [], expedientes: [{ expedienteIdentity: 'id:900000001', processNumber: CNJ, summary: 'Intimação para contestar', lastDate: '01/12/2099', situation: 'Pendentes', prazoFinal: '10/12/2099' }] }
};
const eproc = (state, collectedAt = AT) => { reconcileEprocSourceItems(state, { portalId: PORTAL, portalLabel: 'TJRS 1G', openDeadlines: [panelItem], collectedAt, collectionStatus: { open_deadline: { collected: true } } }); return state; };
const pje = (state, now = AT) => mergePjeInventoryIntoState(state, inventory, { now, workspaceId: 'ws-teste' }).state;
const COLLECTORS = { eproc, pje };

/** O que a pessoa recebe do servidor: escopos resolvidos na leitura e, depois, os filtros de acesso. */
const viewOf = (state, id, role = 'admin') => filterPrivateScopeState(applyMonitoringScopes(structuredClone(state)), { id, role, username: id, displayName: id, officePermissions: [], permissions: [] }, { teams: [] });
const enforcedView = (state, id, role) => filterOfficeState(viewOf(state, id, role), { id, role, permissions: ['office.manage'], officePermissions: ['office.manage'] }, { teams: [] });
const TEAM = [['titular', 'master_admin'], ['estagiario', 'estagiario']];
const teamViews = state => TEAM.flatMap(([id, role]) => [viewOf(state, id, role), enforcedView(state, id, role)]);
/** Lê como a equipe, e também o texto do índice de busca de cada registro que a equipe vê. */
async function assertHidden(state, label, reserved = RESERVED) {
  for (const view of teamViews(state)) assert.equal(JSON.stringify(view).includes(reserved), false, label);
  const visible = viewOf(state, 'titular', 'master_admin');
  const seen = new Set(['processes', 'tasks', 'intimations', 'agenda', 'documents'].flatMap(name => visible[name].map(item => String(item.id))));
  const entries = await buildSearchEntries(applyMonitoringScopes(structuredClone(state)));
  assert.ok(entries.length, label);
  for (const entry of entries) if (seen.has(String(entry.id))) assert.equal(JSON.stringify(entry).toUpperCase().includes(reserved), false, `${label}: índice de ${entry.id}`);
}

test('REV40F-BLK-01, caso A: processo do escritório com o cliente particular volta à equipe sem o nome', async () => {
  const linkedTask = { id: 't-ia', title: 'Contestar', process: CNJ, processId: 'p-escritorio', client: RESERVED, status: 'a_fazer', scope: 'office' };
  const linkedIntimation = { id: 'i-ia', externalId: 'djen:1', source: 'djen', process: CNJ, title: 'Intimação', ...wrongLink, scope: 'office' };
  for (const [name, collect] of Object.entries(COLLECTORS)) {
    // Também sem o cadastro particular, que a dona pode ter apagado: o contato dela ainda existe.
    for (const own of [[ownProcess], [{ ...ownProcess, captureSuppressed: true }], []]) {
      for (const processes of permutations([contaminated, ...own])) {
        const label = `${name}: ${processes.map(item => `${item.id}${item.captureSuppressed ? ' excluído' : ''}`).join(', ')}`;
        const before = stateWith(processes, { tasks: [linkedTask], intimations: [linkedIntimation] });
        assert.deepEqual(viewOf(before, 'titular').processes, [], 'antes da coleta, o vínculo esconde o processo');
        let state = collect(before);
        for (let round = 0; round < 2; round += 1) {
          for (const view of teamViews(state)) {
            const process = view.processes.find(item => item.id === 'p-escritorio');
            assert.ok(process, `a equipe volta a ver o processo: ${label}`);
            assert.deepEqual([process.client, process.contactId, process.clientLinkProvenance, process.title], ['', '', undefined, 'Procedimento comum (TJRS 1G)'], label);
            assert.equal(view.intimations.length, 2, `a da coleta e a antiga: ${label}`);
            assert.equal(view.tasks.length, 2, label);
          }
          await assertHidden(state, label);
          state = collect(state, LATER);
        }
        if (own.length && !own[0].captureSuppressed) {
          const process = viewOf(state, 'dona').processes.find(item => item.id === 'p-dona');
          assert.deepEqual([process.client, process.contactId], [RESERVED, 'c-dona'], `a dona continua com o cliente: ${label}`);
        }
      }
    }
  }
});

test('REV40F-BLK-01, caso B: intimação com o cliente particular, depois que o cadastro particular mudou', async () => {
  const office = { ...officeProcess, client: OFFICE_CLIENT, contactId: 'c-escritorio' };
  const officeContact = { id: 'c-escritorio', name: OFFICE_CLIENT, contactRole: 'cliente', relatedProcessNumbers: [CNJ], scope: 'office' };
  const other = { id: 'c-novo', name: 'Outro Cliente Particular', contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...mine() };
  const changes = {
    'nada mudou': [[ownProcess], [ownContact]],
    'processo apagado': [[], [ownContact]],
    'processo excluído com registro': [[{ ...ownProcess, captureSuppressed: true }], [ownContact]],
    'cliente trocado': [[{ ...ownProcess, client: other.name, contactId: other.id }], [ownContact, other]],
    'nome corrigido no processo': [[{ ...ownProcess, client: 'ZZDONA Corrigida' }], [ownContact]],
    'nome corrigido no processo e no contato': [[{ ...ownProcess, client: 'ZZDONA Corrigida' }], [{ ...ownContact, name: 'ZZDONA Corrigida' }]]
  };
  for (const [name, collect] of Object.entries(COLLECTORS)) {
    for (const [change, [own, ownContacts]] of Object.entries(changes)) {
      for (const processes of permutations([office, ...own])) {
        const label = `${name}, ${change}: ${processes.map(item => item.id).join(', ')}`;
        let state = collect(stateWith([office, ownProcess], { contacts: [officeContact, ownContact] }));
        const target = state.intimations.find(item => item.scope !== 'private');
        Object.assign(target, wrongLink, { treatmentStatus: 'in_review' });
        Object.assign(state.tasks.find(item => item.scope !== 'private'), { client: RESERVED });
        Object.assign(state, structuredClone({ processes, contacts: [officeContact, ...ownContacts] }));
        assert.equal(viewOf(state, 'titular').intimations.length, 0, `oculta antes da coleta: ${label}`);
        state = collect(collect(state, LATER), '2099-12-04T10:00:00.000Z');
        const confirmed = change !== 'nome corrigido no processo e no contato';
        for (const view of teamViews(state)) {
          assert.equal(view.processes.find(item => item.id === 'p-escritorio').client, OFFICE_CLIENT, label);
          // Sem como confirmar de quem é o nome antigo, a intimação continua oculta.
          assert.deepEqual(view.intimations.map(item => [item.client || '', item.contactId, item.treatmentStatus]), confirmed ? [[name === 'eproc' ? OFFICE_CLIENT : '', name === 'eproc' ? 'c-escritorio' : '', 'in_review']] : [], label);
        }
        if (confirmed) await assertHidden(state, label);
        else for (const view of teamViews(state)) assert.equal(JSON.stringify(view.intimations).includes(RESERVED), false, label);
      }
    }
  }
});

test('REV40F-BLK-01: cliente do escritório é mantido, e nome sem origem confirmada continua oculto', async () => {
  const officeContact = { id: 'c-escritorio', name: OFFICE_CLIENT, contactRole: 'cliente', scope: 'office' };
  const only = (process, contacts) => {
    const state = stateWith([process, ownProcess], { contacts: [ownContact, ...contacts] });
    const plan = planReservedClientRelease(state, [CNJ]);
    return [...plan].map(([record, patch]) => [record.id, patch]);
  };
  // O contato do escritório prova que o nome é dele: só o vínculo errado sai, e o certo entra.
  assert.deepEqual(only({ ...officeProcess, client: OFFICE_CLIENT, contactId: 'c-dona' }, [officeContact]), [['p-escritorio', { contactId: 'c-escritorio' }]]);
  // Mesmo nome nos dois acervos: vale o contato do escritório que já está ligado ao número.
  const homonym = { ...officeContact, name: RESERVED, relatedProcessNumbers: [CNJ] };
  assert.deepEqual(only({ ...officeProcess, client: RESERVED, contactId: 'c-dona' }, [homonym]), [['p-escritorio', { contactId: 'c-escritorio' }]]);
  assert.deepEqual(only({ ...officeProcess, client: RESERVED, contactId: 'c-dona' }, [{ ...homonym, relatedProcessNumbers: [] }]), [['p-escritorio', { client: '', contactId: '' }]]);
  // Nome digitado que não é de ninguém conhecido: nada muda e o processo continua oculto, também depois da coleta.
  const typed = { ...officeProcess, client: 'Nome Digitado', contactId: 'c-dona' };
  assert.deepEqual(only(typed, []), []);
  for (const collect of Object.values(COLLECTORS)) {
    const state = collect(collect(stateWith([typed, ownProcess])), LATER);
    for (const view of teamViews(state)) {
      assert.deepEqual(view.processes, []);
      assert.equal(view.intimations.length, 1);
      assert.equal(JSON.stringify(view).includes('Nome Digitado'), false, 'o nome não passa para a intimação nem para a tarefa');
    }
  }
  // Sem vínculo particular, nada muda, mesmo que o cliente seja o mesmo nos dois acervos.
  assert.deepEqual(only({ ...officeProcess, client: RESERVED }, []), []);
  assert.deepEqual(only({ ...officeProcess, client: OFFICE_CLIENT, contactId: 'c-escritorio', clientLinkProvenance: provenance }, [officeContact]), []);
  // Tarefa escrita por pessoa, sem vínculo, fica como está.
  const manual = stateWith([{ ...officeProcess, client: OFFICE_CLIENT }, ownProcess], { tasks: [{ id: 't-manual', title: 'Ligar', process: CNJ, client: RESERVED, scope: 'office' }] });
  assert.equal(planReservedClientRelease(manual, [CNJ]).size, 0);
  // Número que só existe como particular continua com o dono, com o cliente dele.
  const adopted = eproc(stateWith([ownProcess], { intimations: [{ id: 'i-antiga', process: CNJ, ...wrongLink }] }));
  assert.equal(adopted.intimations.find(item => item.id === 'i-antiga').client, RESERVED);
  await assertHidden(adopted, 'só particular');
});

test('REV40F-BLK-01: vínculo com o processo particular e contato apagado também são reparados', async () => {
  const office = { ...officeProcess, client: OFFICE_CLIENT };
  const state = stateWith([ownProcess, office], { intimations: [{ id: 'i-1', process: CNJ, processId: 'p-dona', ...wrongLink, scope: 'office' }] });
  assert.equal(viewOf(state, 'titular').intimations.length, 0);
  const view = viewOf(eproc(state), 'titular');
  const repaired = view.intimations.find(item => item.id === 'i-1');
  assert.deepEqual([repaired.processId, repaired.client, repaired.contactId], ['p-escritorio', '', '']);
  await assertHidden(state, 'processo particular');
  // O contato particular já não existe, e o processo particular ainda tem o nome.
  const orphan = eproc(stateWith([contaminated, ownProcess], { contacts: [] }));
  assert.equal(viewOf(orphan, 'titular').processes[0].client, '');
  await assertHidden(orphan, 'contato apagado');
});

const reportRecord = normalizeReportRecord({ cnj: CNJ.replace(/\D/g, ''), number: CNJ, judicialUnit: 'VARA SINTÉTICA', actionClass: 'PROCEDIMENTO SINTÉTICO', plaintiff: 'Autor Teste', defendant: 'Réu Teste', subject: 'Assunto Teste', lastEvent: 'Sentença', rawLastEventDate: '01/12/2099 10:00:00', lastEventAt: AT, caseValue: 'R$ 1.000,00' }, PORTAL);

test('REV40F-BLK-01: o relatório do eproc e o DataJud também reparam o processo', async () => {
  for (const processes of permutations([contaminated, ownProcess])) {
    const reported = stateWith(processes);
    mergeEprocReportInventory(reported, { portalId: PORTAL, portalLabel: 'TJRS 1G', records: [reportRecord], collectedAt: AT });
    assert.equal(viewOf(reported, 'titular').processes[0].lastEvent, 'Sentença');
    await assertHidden(reported, 'relatório');

    const at = new Date(Date.now() - 3_600_000).toISOString();
    const record = { numeroProcesso: CNJ.replace(/\D/g, ''), tribunal: 'TJRS', grau: 'G1', nivelSigilo: 0, classe: { codigo: 7, nome: 'Procedimento Comum Cível' }, orgaoJulgador: { codigo: 1, nome: 'Vara Teste' }, dataHoraUltimaAtualizacao: at, movimentos: [{ codigo: 85, nome: 'Juntada sintética', dataHora: at }] };
    const searched = stateWith(processes);
    await collectDatajud({ id: 'datajud-cnj', name: 'DataJud / CNJ', movementLookbackDays: 7, requestSpacingMs: 0, autoRefreshKey: false }, { monitoredTerms: [] }, searched, {
      processNumbers: [CNJ], sleep: async () => {}, fetchImpl: async () => new Response(JSON.stringify({ hits: { hits: [{ _source: record }] } }), { status: 200 })
    });
    const team = viewOf(searched, 'titular');
    assert.deepEqual([team.processes.length, team.tasks.map(item => item.client)], [1, ['']]);
    await assertHidden(searched, 'DataJud');
    assert.deepEqual(viewOf(searched, 'dona').tasks.map(item => item.client).sort(), ['', RESERVED]);
  }
});

const details = {
  number: CNJ, clientName: '', clientPoleConfirmed: false, clientDocument: '', clientPosition: 'AUTOR', opposingParty: 'Parte Contrária Teste', opposingPartyDocument: '', opposingPosition: 'RÉU',
  actionClass: 'PROCEDIMENTO SINTÉTICO', court: '1ª Vara Sintética', status: 'Em andamento', accessKey: '', secrecy: false, secrecyExplicit: true, movementsCount: 1, movements: [{ sequence: '1', date: '01/12/2099', description: 'Distribuição', documents: [] }]
};

test('REV40F-BLK-01: a varredura não cria contato do escritório com o nome particular nem o mostra no resultado', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r40g-eproc-'));
  try {
    const pfx = path.join(directory, 'sintetico.pfx');
    await writeFile(pfx, 'certificado sintético');
    const typed = { ...officeProcess, client: 'Nome Digitado', contactId: 'c-dona' };
    for (const [target, confirmed] of [[contaminated, false], [contaminated, true], [typed, false], [{ ...typed, secrecy: true }, true]]) {
      for (const processes of permutations([target, ownProcess])) {
        let saved = null;
        const result = await sweepAndEnrichProcessesWithA1({
          portalId: PORTAL, processNumber: CNJ, maxProcesses: 1, securityManager: { decrypt: value => value, encrypt: value => value },
          credentialManager: { dataDirectory: directory, async init() {}, async readRawSecrets() { return { certificate: { path: pfx, passphrase: 'senha-sintetica' }, totpSecrets: {}, processAccessKeys: {} }; }, async getPortalTotpSecret() { return 'JBSWY3DPEHPK3PXP'; }, async saveProcessAccessKey() { return { ok: true }; } },
          readStateEnvelope: async () => ({ state: stateWith(processes), revision: 1 }), saveState: async next => { saved = structuredClone(next); return { revision: 2 }; },
          dependencies: {
            createModernizedPfx: async () => ({ modernPath: 'sintetico-2.pfx', modernPassphrase: 'x', cleanup: async () => {} }),
            launchPersistentContext: async () => ({ pages: () => [{ waitForTimeout: async () => {}, url: () => 'https://eproc1g.tjrs.jus.br/eproc/' }], close: async () => {} }),
            authenticateEprocWithCertAndTotp: async () => ({ ok: true, state: 'CONNECTED' }),
            collectEprocDeadlines: async () => ({ openDeadlines: [], pendingIntimations: [], collectionErrors: [], collectionStatus: { open_deadline: { discovered: true, collected: true }, pending_intimation: { discovered: true, collected: true } } }),
            collectEprocHearings: async () => ({ hearings: [], collectionErrors: [], collectionStatus: { discovered: true, collected: true }, pages: 1 }),
            collectEprocSessions: async () => ({ sessions: [], collectionErrors: [], collectionStatus: { collected: false } }),
            openEprocProcessDetails: async () => true, extractProcessDetails: async () => ({ ...details, ...(confirmed ? { clientName: 'Cliente Informado pelo Portal', clientPoleConfirmed: true } : {}) })
          }
        });
        const label = `${target.client}, ${confirmed ? 'com' : 'sem'} cliente do portal`;
        const reserved = target === contaminated ? RESERVED : 'Nome Digitado';
        assert.equal(JSON.stringify(result.updatedProcesses).includes(reserved), false, `resultado: ${label}`);
        for (const view of teamViews(saved)) {
          assert.equal(JSON.stringify(view).includes(reserved), false, label);
          assert.deepEqual(view.processes.map(item => item.client), target === typed ? [] : [confirmed ? 'Cliente Informado pelo Portal' : ''], label);
        }
        assert.equal(saved.contacts.some(contact => contact.scope !== 'private' && contact.name === reserved), false, label);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('REV40F-BLK-01: pelas rotas, titular e estagiário não encontram o cliente particular depois da coleta', async () => {
  const { context, people } = await officeWithMembers(['associada', 'estagiario']);
  try {
    const { titular, associada: dona, estagiario } = people;
    const cipher = await context.crypto();
    /** Grava pelo mesmo caminho do servidor: escopos resolvidos na leitura e a coleta sobre o acervo guardado. */
    const mutate = async edit => {
      const state = applyMonitoringScopes(JSON.parse(cipher.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted)));
      await context.writeState(edit(state) || state);
    };
    const read = async (person, route) => { const res = await person.get(route); return { status: res.status, text: await res.text() }; };
    const routes = ['/api/state', `/api/search?q=${encodeURIComponent(RESERVED)}`, '/api/search?q=ZZDONA', '/api/admin/audit', '/api/audit/export'];
    const teamReads = async label => {
      for (const person of [titular, estagiario]) {
        for (const route of routes) {
          const { status, text } = await read(person, route);
          assert.ok([200, 403].includes(status), `${person.name} ${route}: ${status}`);
          if (route.startsWith('/api/search')) assert.deepEqual(JSON.parse(text).results, [], `${person.name}: ${label}`);
          else assert.equal(text.includes(RESERVED), false, `${person.name} ${route}: ${label}`);
        }
      }
    };
    const renamed = (record, prefix) => ({ ...structuredClone(record), id: `${prefix}-${record.id}`, ...(record.privateOwnerUserId ? { privateOwnerUserId: dona.id } : {}), ...(record.contactId ? { contactId: `${prefix}-${record.contactId}` } : {}) });
    for (const [name, collect] of Object.entries(COLLECTORS)) {
      for (const inverted of [false, true]) {
        const label = `${name}, ${inverted ? 'particular primeiro' : 'escritório primeiro'}`;
        await mutate(state => {
          const pair = [renamed(contaminated, 'x'), renamed(ownProcess, 'x')];
          Object.assign(state, {
            processes: inverted ? pair.toReversed() : pair, contacts: [renamed(ownContact, 'x')], tasks: [], communications: [],
            intimations: [renamed({ id: 'i-ia', externalId: 'djen:1', source: 'djen', process: CNJ, title: 'Intimação', ...wrongLink, scope: 'office' }, 'x')],
            audit: [{ id: 'a-1', at: AT, action: 'Vínculo automático de cliente', detail: `Processo x-p-escritorio · ${RESERVED} (correspondência exata de nome)`, actor: 'Sincronização', entityType: 'process', entityId: 'x-p-escritorio', relatedRecords: [{ entityType: 'contact', entityId: 'x-c-dona' }] }]
          });
        });
        await teamReads(`${label}, antes`);
        assert.deepEqual((await titular.state()).state.processes, []);
        await mutate(collect);
        await teamReads(`${label}, depois`);
        for (const person of [titular, estagiario]) {
          const { state } = await person.state();
          assert.deepEqual([state.processes.length, state.intimations.length, state.tasks.length], [1, 2, 1], `${person.name}: ${label}`);
        }
        // Salvar a tela da equipe não traz o nome de volta nem apaga o cadastro particular.
        await titular.save(state => { state.processes[0].notes = 'Anotação sintética'; });
        await teamReads(`${label}, depois de gravar`);
        const { state } = await dona.state();
        assert.deepEqual(state.processes.filter(item => item.scope === 'private').map(item => item.client), [RESERVED], label);
        assert.ok(JSON.parse((await read(dona, '/api/search?q=ZZDONA')).text).results.length > 0, 'a dona continua encontrando');
      }
    }
  } finally {
    await context.end();
  }
});
