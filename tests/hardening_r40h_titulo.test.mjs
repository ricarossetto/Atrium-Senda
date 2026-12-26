/**
 * Rodada 40H — REV40G-OBS-03 e REV40G-OBS-04: o nome do cliente particular sai também do título do processo do
 * escritório, em qualquer posição, e a lista de processos da publicação segue o acervo dela.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createPublicationsFeature } from '../js/features/publications.js';
import { reconcileEprocSourceItems } from '../lib/judicial/eproc-a1-downloader.mjs';
import { mergePjeInventoryIntoState } from '../lib/judicial/pje/sync/ingest-inventory.mjs';
import { planReservedClientRelease, releaseReservedClients } from '../lib/office/reserved-client.mjs';
import { withoutClientName } from '../lib/office/title-client.mjs';

const CNJ = '5006666-12.2099.8.21.0001';
const PORTAL = 'tjrs-eproc-1g';
const NAME = 'João da Silva Teste';
const OFFICE_CLIENT = 'Empresa Escritório Teste';
const own = { scope: 'private', privateOwnerUserId: 'dona' };
const ownProcess = { id: 'p-dona', number: CNJ, client: NAME, contactId: 'c-dona', portalId: PORTAL, title: `Ação de ${NAME}`, ...own };
const ownContact = { id: 'c-dona', name: NAME, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...own };
const officeProcess = { id: 'p-escritorio', number: CNJ, client: '', portalId: PORTAL, scope: 'office' };
const stateWith = (process, more = {}) => structuredClone({ processes: [{ ...officeProcess, ...process }, ownProcess], contacts: [ownContact], intimations: [], tasks: [], agenda: [], documents: [], communications: [], audit: [], terms: [], settings: {}, ...more });
const COLLECTORS = {
  eproc: state => { reconcileEprocSourceItems(state, { portalId: PORTAL, portalLabel: 'TJRS 1G', openDeadlines: [{ itemType: 'open_deadline', processNumber: CNJ, event: 'Intimação', subject: 'Contestação', sentAt: '01/12/2099', deadlineAt: '10/12/2099', sourceText: 'Texto sintético' }], collectedAt: '2099-12-02T10:00:00.000Z', collectionStatus: { open_deadline: { collected: true } } }); return state; },
  pje: state => mergePjeInventoryIntoState(state, { portalId: 'tjmt-pje-1g', portalName: 'PJe TJMT', collectedAt: '2099-12-02T10:00:00.000Z', acervo: { state: 'loaded', processes: [{ processNumber: CNJ, court: 'Vara Teste', summary: 'Conclusos', lastDate: '01/12/2099' }] }, expedientes: { state: 'loaded', situations: [], processes: [], expedientes: [] } }, { now: '2099-12-02T10:00:00.000Z', workspaceId: 'ws-teste' }).state
};

test('REV40G-OBS-03: o nome sai inteiro do título, com o que só existia por causa dele', () => {
  for (const [title, expected] of [
    ['Ação de João da Silva Teste', 'Ação'],
    ['Ação de JOAO  DA SILVA TESTE contra o INSS', 'Ação contra o INSS'],
    ['AÇÃO DE JOÃO DA SILVA TESTE CONTRA O INSS', 'AÇÃO CONTRA O INSS'],
    ['João da Silva Teste — Procedimento comum (TJRS 1G)', 'Procedimento comum (TJRS 1G)'],
    ['João da Silva Teste x INSS', 'INSS'],
    ['Ação do Sr. João da Silva Teste: aposentadoria', 'Ação: aposentadoria'],
    ['Aposentadoria — João da Silva Teste — recurso', 'Aposentadoria — recurso'],
    ['Inventário (João da Silva Teste)', 'Inventário'],
    ['Inventário João da Silva Teste', 'Inventário'],
    ['Empresa Teste Ltda. e João da Silva Teste', 'Empresa Teste Ltda.'],
    ['João da Silva Teste, João da Silva Teste', ''],
    ['João da Silva Teste', '']
  ]) assert.equal(withoutClientName(title, NAME), expected, title);
  // Não é o mesmo nome, ou não há nome: o título fica como estava.
  for (const [title, name] of [
    ['Ação de João da Silva Teste Neto', NAME], ['Ação de João da Silva Teste dos Santos', NAME], ['Ação de Pedro João da Silva Teste', NAME], ['Ação de Mariana Lima', 'Ana Lima'], ['Ação de Ana Limarque', 'Ana Lima'],
    ['Ação  de  cobrança — ', NAME], ['', NAME], ['Ação de cobrança', ''], ['Ação de Jó', 'Jó'], ['Ação do João (Silva)', NAME]
  ]) assert.equal(withoutClientName(title, name), title, title);
});

test('REV40G-OBS-03: a coleta limpa o título do processo reparado, com o cliente já corrigido, vazio ou de agora', () => {
  const cases = [
    ['cliente vazio', { title: `Ação de ${NAME} contra o INSS` }, 'Ação contra o INSS', ''],
    ['cliente já corrigido', { title: `Ação de ${NAME}`, client: OFFICE_CLIENT }, 'Ação', OFFICE_CLIENT],
    ['reparado nesta coleta', { title: `Ação de ${NAME}`, client: NAME, contactId: 'c-dona' }, 'Ação', ''],
    ['só o nome', { title: NAME, actionClass: 'Procedimento comum' }, 'Procedimento comum', ''],
    ['só o nome, sem classe', { title: NAME }, 'Processo judicial', ''],
    // O escritório prova que o nome é dele, ou já o lê no próprio cadastro: o título é legítimo.
    ['cliente do escritório', { title: `Ação de ${NAME}`, client: NAME }, `Ação de ${NAME}`, NAME],
    ['parte do processo', { title: `${OFFICE_CLIENT} x ${NAME}`, client: OFFICE_CLIENT, opposingParty: NAME }, `${OFFICE_CLIENT} x ${NAME}`, OFFICE_CLIENT],
    ['parte informada pelo tribunal', { title: `Ação de ${NAME}`, judicialParties: [{ name: NAME.toUpperCase() }] }, `Ação de ${NAME}`, ''],
    ['outro nome', { title: `Ação de ${NAME} Neto` }, `Ação de ${NAME} Neto`, '']
  ];
  for (const [collector, collect] of Object.entries(COLLECTORS)) {
    for (const [label, process, title, client] of cases) {
      let state = stateWith(process);
      if (cases.indexOf(cases.find(item => item[0] === label)) % 2) state.processes.reverse();
      for (let round = 0; round < 2; round += 1) {
        state = collect(state);
        const repaired = state.processes.find(item => item.id === 'p-escritorio');
        assert.deepEqual([repaired.title, repaired.client], [title, client], `${collector}, ${label}, coleta ${round + 1}`);
        assert.equal(state.processes.find(item => item.id === 'p-dona').title, `Ação de ${NAME}`, 'a dona continua com o título dela');
      }
    }
  }
  const proven = stateWith({ title: `Ação de ${NAME}` }, { contacts: [ownContact, { id: 'c-esc', name: NAME, relatedProcessNumbers: [CNJ], scope: 'office' }] });
  assert.equal(planReservedClientRelease(proven, [CNJ]).size, 0, 'contato do escritório ligado ao número');
  // Sem confirmar de onde veio o nome, o processo continua oculto e nada nele muda.
  const unknown = stateWith({ title: `Ação de ${NAME}`, client: 'Nome Sem Origem', contactId: 'c-dona' });
  releaseReservedClients(unknown, [CNJ]);
  assert.deepEqual([unknown.processes[0].title, unknown.processes[0].contactId], [`Ação de ${NAME}`, 'c-dona']);
});

test('REV40G-OBS-03: título muito longo ou repetitivo não atrasa a coleta', () => {
  for (const [label, title] of [['quase o nome', 'João da Silva Testes '.repeat(5_000)], ['muitas ocorrências', `${NAME} — `.repeat(5_000)], ['espaços', `João${' '.repeat(50_000)}da`], ['acentos em sequência', `Ação de ${NAME} a${'\u0301\u0323'.repeat(20_000)}`], ['no limite', `${NAME} e `.repeat(45)]]) {
    const start = performance.now();
    const result = withoutClientName(title, NAME);
    const ms = performance.now() - start;
    assert.ok(ms < 500, `${label}: ${ms.toFixed(0)} ms`);
    assert.equal(result.includes(`${NAME} `), false, label);
  }
});

test('REV40G-OBS-04: a publicação do escritório não oferece o processo particular para vincular', () => {
  const opened = [];
  const processes = [ownProcess, { ...officeProcess, client: OFFICE_CLIENT }, { id: 'p-outro', number: '5000000-00.2099.8.21.0002', client: 'Outro', scope: 'office' }];
  const feature = createPublicationsFeature({ store: { state: { processes, contacts: [], intimations: [] } }, openModal: (mode, title, eyebrow, fields, defaults) => opened.push({ fields, defaults }) });
  for (const type of ['appointment', 'deadline', 'link']) {
    for (const [scope, offered, current] of [[{ scope: 'office' }, ['p-outro', 'p-escritorio'], 'p-escritorio'], [{}, ['p-outro', 'p-escritorio'], 'p-escritorio'], [own, ['p-outro', 'p-dona', 'p-escritorio'], 'p-dona']]) {
      opened.length = 0;
      assert.equal(feature.openWorkActionModal({ id: 'pub', title: 'Intimação', process: CNJ, ...scope }, type), true);
      const field = opened[0].fields.find(item => item.name === 'processId');
      assert.deepEqual(field.options.slice(1).map(item => item.value), offered, `${type}, ${scope.scope}`);
      assert.equal(JSON.stringify(field.options).includes(NAME), scope === own);
      assert.equal(opened[0].defaults.processId, current);
    }
  }
});
