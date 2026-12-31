/**
 * Rodada 43B — R43A-OBS-01: fallback de data do coletor usa o dia civil de São Paulo.
 * Rodada 43D — R43B-OBS-01/OBS-02: `registeredAt` de contatos usa o dia civil de São Paulo
 * (`todayIsoInSaoPaulo`, o mesmo helper de referência do cadastro por planilha pelo servidor) e o PJe passa a
 * ter asserção de `createdAt`/`collectedAt`.
 *
 * Em madrugada UTC (domingo 27/12/2026 23h30 em São Paulo, 2026-12-28T02:30:00.000Z), uma data de
 * fonte ausente ou ilegível precisa cair em 2026-12-27, e não em 2026-12-28 (dia UTC). A data de
 * fonte válida continua prevalecendo. Os três pontos de `collector/agent.mjs` são executados a partir
 * do próprio arquivo (parser e auxiliares de lá); `collector/adapters/pje.mjs`, que tinha o mesmo
 * fallback, é importado diretamente. Sem rede, sem navegador, somente dados sintéticos.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { saoPauloDateOnly } from '../lib/publications/publication-funnel-weekly.mjs';
import { todayIsoInSaoPaulo } from '../lib/core/strict-date.mjs';
import { looksLikeSecrecySignal } from '../lib/judicial/secrecy-signal.mjs';
import { collectPje } from '../collector/adapters/pje.mjs';
import { appendDjenItem } from '../collector/adapters/djen.mjs';
import { collectDatajud, mergeExternalContacts, mergeExternalProcesses } from '../collector/adapters/datajud.mjs';
import { sweepAndEnrichProcessesWithA1 } from '../lib/judicial/eproc-a1-downloader.mjs';
import { mergeExternalIntimations, mergeRecordsByIdentity } from '../lib/publications/intimation-merge.mjs';
import {
  normalizeExternalContactsForGate,
  normalizeExternalIntimationsForGate,
  normalizeExternalProcessesForGate,
  resolveExternalCollection
} from '../lib/publications/external-collection-gate.mjs';
import { createTasksFeature } from '../js/features/tasks.js';

const FIXED_NOW = '2026-12-28T02:30:00.000Z';
const SP_DAY = '2026-12-27';
const UTC_DAY = '2026-12-28';
const SOURCE_DATE_TEXT = '20/12/2026';
const SOURCE_DAY = '2026-12-20';
const CNJ_A = '5001234-00.2099.8.21.0001';
const CNJ_B = '5005678-00.2099.8.21.0001';

const agentSource = readFileSync(new URL('../collector/agent.mjs', import.meta.url), 'utf8');
const pjeSource = readFileSync(new URL('../collector/adapters/pje.mjs', import.meta.url), 'utf8');
const djenSource = readFileSync(new URL('../collector/adapters/djen.mjs', import.meta.url), 'utf8');
const datajudSource = readFileSync(new URL('../collector/adapters/datajud.mjs', import.meta.url), 'utf8');
const eprocDownloaderSource = readFileSync(new URL('../lib/judicial/eproc-a1-downloader.mjs', import.meta.url), 'utf8');

/** Declaração da função como está em `collector/agent.mjs` (uma linha ou várias), sem copiar código à mão. */
function functionSource(source, name) {
  const single = new RegExp(`\\nfunction ${name}\\([^\\n]*\\) \\{[^\\n]*\\}\\n`).exec(source);
  if (single) return single[0];
  const multiline = new RegExp(`\\nfunction ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}\\n`).exec(source);
  assert.ok(multiline, `função ${name} não encontrada em collector/agent.mjs`);
  return multiline[0];
}

const agentDeclarations = [
  'parseBrazilianDate', 'normalizeLine', 'hash', 'inferClient', 'sanitizeEprocParties',
  'appendEprocNotifications', 'collectProcesses', 'collectIntimations'
].map(name => functionSource(agentSource, name)).join('\n');

const agentScope = {
  DATE_RE: /\b(\d{2})\/(\d{2})\/(\d{4})\b/,
  PROCESS_RE: /\b\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}\b/,
  saoPauloDateOnly,
  looksLikeSecrecySignal,
  configuredTermLabel: () => 'Advogada Teste · OAB/RS 000000',
  configuredResponsible: () => 'Advogada Teste',
  matchesMonitoredTerm: () => true
};

const agent = new Function(
  ...Object.keys(agentScope),
  `${agentDeclarations}\nreturn { parseBrazilianDate, hash, appendEprocNotifications, collectProcesses, collectIntimations };`
)(...Object.values(agentScope));

test('R43A-OBS-01: coletor importa saoPauloDateOnly do módulo oficial do funil semanal', () => {
  assert.match(
    agentSource,
    /import\s*\{\s*saoPauloDateOnly\s*\}\s*from\s*'\.\.\/lib\/publications\/publication-funnel-weekly\.mjs';/,
    'collector/agent.mjs deve usar saoPauloDateOnly de lib/publications/publication-funnel-weekly.mjs'
  );
  assert.match(
    pjeSource,
    /import\s*\{\s*saoPauloDateOnly\s*\}\s*from\s*'\.\.\/\.\.\/lib\/publications\/publication-funnel-weekly\.mjs';/,
    'collector/adapters/pje.mjs deve usar saoPauloDateOnly de lib/publications/publication-funnel-weekly.mjs'
  );
});

test('R43A-OBS-01: fallback de data em agent.mjs grava o dia de São Paulo nos três pontos', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXED_NOW) });
  try {
    assert.equal(new Date().toISOString(), FIXED_NOW);
    assert.equal(saoPauloDateOnly(FIXED_NOW), SP_DAY, 'o instante crítico ainda é domingo 27/12 em São Paulo');
    assert.notEqual(SP_DAY, UTC_DAY);
    assert.equal(agent.parseBrazilianDate(SOURCE_DATE_TEXT), SOURCE_DAY);
    assert.equal(agent.parseBrazilianDate('sem data reconhecível'), '', 'o parser segue vazio quando não há data');

    // 1. Notificação do eproc (appendEprocNotifications, linha 660): publishedAt.
    const eprocTarget = { intimations: [], tasks: [] };
    agent.appendEprocNotifications([
      { process: CNJ_A, className: 'Procedimento', subject: 'Teste', event: 'Intimação sem data de fonte', sentAt: 'sem data', startsAt: '', deadlineAt: '' },
      { process: CNJ_B, className: 'Procedimento', subject: 'Teste', event: 'Intimação com data de fonte', sentAt: SOURCE_DATE_TEXT, startsAt: '', deadlineAt: '' }
    ], { id: 'eproc-teste', name: 'eproc Teste', court: 'Tribunal Teste' }, eprocTarget, false);
    assert.equal(eprocTarget.intimations.length, 2);
    assert.equal(eprocTarget.tasks.length, 2);
    assert.equal(eprocTarget.intimations[0].publishedAt, SP_DAY, 'eproc sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(eprocTarget.intimations[0].publishedAt, UTC_DAY, 'eproc não pode gravar o dia UTC seguinte');
    assert.equal(eprocTarget.intimations[1].publishedAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo no eproc');
    assert.equal(eprocTarget.intimations[0].createdAt, FIXED_NOW);
    assert.equal(eprocTarget.intimations[1].createdAt, FIXED_NOW);

    // 2. Processo genérico (collectProcesses, linha 739): lastMovementAt.
    const processesTarget = { processes: [] };
    agent.collectProcesses([
      `${CNJ_A} Andamento sem data de fonte`,
      `${CNJ_B} Andamento em ${SOURCE_DATE_TEXT}`
    ], { id: 'processos-teste', name: 'Portal Processos Teste' }, processesTarget);
    assert.equal(processesTarget.processes.length, 2);
    assert.equal(processesTarget.processes[0].number, CNJ_A);
    assert.equal(processesTarget.processes[0].lastMovementAt, SP_DAY, 'processo sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(processesTarget.processes[0].lastMovementAt, UTC_DAY, 'processo não pode gravar o dia UTC seguinte');
    assert.equal(processesTarget.processes[1].lastMovementAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo no processo');
    assert.equal(processesTarget.processes[0].monitoring, 'active');
    assert.equal(processesTarget.processes[1].monitoring, 'active');

    // 3. Intimação genérica (collectIntimations, linha 754): publishedAt.
    const intimationsTarget = { intimations: [] };
    agent.collectIntimations([
      `${CNJ_A} Intimação sem data de fonte`,
      `${CNJ_B} Intimação em ${SOURCE_DATE_TEXT}`
    ], { id: 'intimacoes-teste', name: 'Portal Intimações Teste', accountScoped: true }, intimationsTarget);
    assert.equal(intimationsTarget.intimations.length, 2);
    assert.equal(intimationsTarget.intimations[0].process, CNJ_A);
    assert.equal(intimationsTarget.intimations[0].publishedAt, SP_DAY, 'intimação sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(intimationsTarget.intimations[0].publishedAt, UTC_DAY, 'intimação não pode gravar o dia UTC seguinte');
    assert.equal(intimationsTarget.intimations[1].publishedAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo na intimação');
    assert.equal(intimationsTarget.intimations[0].createdAt, FIXED_NOW);
    assert.equal(intimationsTarget.intimations[1].createdAt, FIXED_NOW);
  } finally {
    t.mock.timers.reset();
  }
});

test('R43A-OBS-01: adaptador PJe usa o mesmo fallback de São Paulo em lastMovementAt e publishedAt, preservando createdAt e collectedAt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXED_NOW) });
  try {
    const lines = [
      `${CNJ_A} Intimação sem data de fonte`,
      `${CNJ_B} Intimação em ${SOURCE_DATE_TEXT}`
    ];
    const frame = {
      locator: () => ({ allInnerTexts: async () => lines }),
      getByRole: () => ({ count: async () => 0 }),
      getByText: () => ({ count: async () => 0 })
    };
    const page = {
      url: () => 'https://pje.tjmt.jus.br/pje/Painel/painel_usuario/advogado.seam',
      frames: () => [frame],
      waitForTimeout: async () => {}
    };
    const target = { processes: [], intimations: [], tasks: [] };
    const result = await collectPje(
      page,
      { id: 'pje-teste', name: 'PJe Teste', url: 'https://pje.tjmt.jus.br', court: 'TJMT Teste' },
      { monitoredTerm: { name: 'Advogada Teste', registration: 'OAB/RS 000000', shortName: 'Advogada Teste' } },
      target
    );
    assert.equal(result.processes, 2);
    assert.equal(result.intimations, 2);
    const processA = target.processes.find(item => item.number === CNJ_A);
    const processB = target.processes.find(item => item.number === CNJ_B);
    assert.equal(processA?.lastMovementAt, SP_DAY, 'processo do PJe sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(processA?.lastMovementAt, UTC_DAY, 'processo do PJe não pode gravar o dia UTC seguinte');
    assert.equal(processB?.lastMovementAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo no processo do PJe');
    assert.equal(processA?.collectedAt, FIXED_NOW, 'collectedAt do processo do PJe segue o relógio');
    assert.equal(processB?.collectedAt, FIXED_NOW, 'collectedAt do processo do PJe com data de fonte segue o relógio');
    const intimationA = target.intimations.find(item => item.process === CNJ_A);
    const intimationB = target.intimations.find(item => item.process === CNJ_B);
    assert.equal(intimationA?.publishedAt, SP_DAY, 'intimação do PJe sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(intimationA?.publishedAt, UTC_DAY, 'intimação do PJe não pode gravar o dia UTC seguinte');
    assert.equal(intimationB?.publishedAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo na intimação do PJe');
    assert.equal(intimationA?.createdAt, FIXED_NOW, 'createdAt da intimação do PJe segue o relógio');
    assert.equal(intimationB?.createdAt, FIXED_NOW, 'createdAt da intimação do PJe com data de fonte segue o relógio');
  } finally {
    t.mock.timers.reset();
  }
});

test('R43B-OBS-01: registeredAt de contatos DJEN, DataJud e eproc A1 usa o dia civil de São Paulo', async t => {
  assert.match(
    djenSource,
    /import\s*\{\s*todayIsoInSaoPaulo\s*\}\s*from\s*'\.\.\/\.\.\/lib\/core\/strict-date\.mjs';/,
    'collector/adapters/djen.mjs deve usar o helper de referência de cadastro (todayIsoInSaoPaulo)'
  );
  assert.match(
    datajudSource,
    /import\s*\{\s*todayIsoInSaoPaulo\s*\}\s*from\s*'\.\.\/\.\.\/lib\/core\/strict-date\.mjs';/,
    'collector/adapters/datajud.mjs deve usar o helper de referência de cadastro (todayIsoInSaoPaulo)'
  );
  assert.match(
    eprocDownloaderSource,
    /import\s*\{\s*todayIsoInSaoPaulo\s*\}\s*from\s*'\.\.\/core\/strict-date\.mjs';/,
    'lib/judicial/eproc-a1-downloader.mjs deve usar o helper de referência de cadastro (todayIsoInSaoPaulo)'
  );
  for (const source of [djenSource, datajudSource, eprocDownloaderSource]) {
    assert.doesNotMatch(source, /registeredAt:\s*(?:publishedAt\s*\|\|\s*)?now(?:Iso)?\.slice\(0,\s*10\)/, 'registeredAt não pode voltar ao dia UTC');
  }

  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXED_NOW) });
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r43d-eproc-'));
  try {
    assert.equal(new Date().toISOString(), FIXED_NOW);
    assert.equal(todayIsoInSaoPaulo(FIXED_NOW), SP_DAY, 'o instante crítico ainda é domingo 27/12 em São Paulo');
    assert.notEqual(SP_DAY, UTC_DAY);

    // 1. DJEN: sem data de fonte, o fallback é o dia de São Paulo; com data de fonte, publishedAt prevalece.
    const djenPortal = { id: 'djen-teste', name: 'DJEN / CNJ' };
    const djenConfig = { monitoredTerm: { id: 'term-teste', name: 'Advogada Teste', registration: 'OAB/RS 000000' } };
    const djenSemData = { contacts: [], processes: [], intimations: [], tasks: [], events: [] };
    assert.equal(appendDjenItem({
      id: 901, numero_processo: CNJ_A.replace(/\D/g, ''), numeroprocessocommascara: CNJ_A,
      tipoComunicacao: 'Intimação', texto: '<p>Publicação sem data de fonte</p>',
      destinatarios: [{ nome: 'Cliente Teste', polo: 'AT' }]
    }, djenPortal, djenConfig, djenSemData), 'added');
    assert.equal(djenSemData.contacts.length, 1);
    assert.equal(djenSemData.contacts[0].registeredAt, SP_DAY, 'contato do DJEN sem data de fonte grava o dia civil de São Paulo');
    assert.notEqual(djenSemData.contacts[0].registeredAt, UTC_DAY, 'contato do DJEN não pode gravar o dia UTC seguinte');
    assert.equal(djenSemData.contacts[0].collectedAt, FIXED_NOW);

    const djenComData = { contacts: [], processes: [], intimations: [], tasks: [], events: [] };
    assert.equal(appendDjenItem({
      id: 902, numero_processo: CNJ_B.replace(/\D/g, ''), numeroprocessocommascara: CNJ_B,
      tipoComunicacao: 'Intimação', data_disponibilizacao: '2026-12-17',
      texto: '<p>Publicação com data de fonte</p>',
      destinatarios: [{ nome: 'Cliente Teste', polo: 'AT' }]
    }, djenPortal, djenConfig, djenComData), 'added');
    assert.equal(djenComData.intimations[0].publishedAt, '2026-12-18');
    assert.equal(djenComData.contacts[0].registeredAt, '2026-12-18', 'contato do DJEN mantém a precedência da publicação derivada da fonte');
    assert.notEqual(djenComData.contacts[0].registeredAt, SP_DAY, 'a data de fonte válida não cai no fallback de São Paulo');
    assert.equal(djenComData.contacts[0].collectedAt, FIXED_NOW);

    // 2. DataJud: contato de parte sem data de fonte grava o dia de São Paulo.
    const datajudTarget = { contacts: [], processes: [], intimations: [], tasks: [], events: [] };
    await collectDatajud(
      { id: 'datajud-cnj', name: 'DataJud / CNJ', autoRefreshKey: false, requestSpacingMs: 0 },
      {},
      datajudTarget,
      {
        apiKey: 'chave-valida', sleep: async () => {}, processNumbers: [CNJ_A],
        fetchImpl: async () => new Response(JSON.stringify({
          _shards: { total: 1, successful: 1, failed: 0 },
          hits: { hits: [{ _source: {
            numeroProcesso: CNJ_A.replace(/\D/g, ''), tribunal: 'TJRS', grau: 'G1', nivelSigilo: 0,
            dataAjuizamento: '20240905130939',
            dadosBasicos: { polo: [{ polo: 'AT', partes: [{ pessoa: { nome: 'Parte Sintética', numeroDocumentoPrincipal: '00000000191' } }] }] },
            movimentos: [{ codigo: 123, nome: 'Movimento de teste', dataHora: '2026-08-17T12:00:00.000Z' }]
          } }] }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
    );
    assert.equal(datajudTarget.contacts.length, 1);
    assert.equal(datajudTarget.contacts[0].registeredAt, SP_DAY, 'contato do DataJud grava o dia civil de São Paulo');
    assert.notEqual(datajudTarget.contacts[0].registeredAt, UTC_DAY, 'contato do DataJud não pode gravar o dia UTC seguinte');
    assert.equal(datajudTarget.contacts[0].collectedAt, FIXED_NOW);

    // 3. eproc A1: contatos de cliente e de parte contrária criados na varredura gravam o dia de São Paulo.
    const pfx = path.join(directory, 'sintetico.pfx');
    await writeFile(pfx, 'certificado sintético');
    const state = {
      processes: [{ id: 'p-teste', number: CNJ_A, client: '', contactId: '', portalId: 'tjrs-eproc-1g', scope: 'office' }],
      contacts: [], intimations: [], tasks: [], agenda: [], documents: [], audit: [], events: [], terms: [], settings: {}
    };
    const saved = [];
    await sweepAndEnrichProcessesWithA1({
      portalId: 'tjrs-eproc-1g', processNumber: CNJ_A, maxProcesses: 1,
      securityManager: { decrypt: value => value, encrypt: value => value },
      credentialManager: {
        dataDirectory: directory,
        async init() {},
        async readRawSecrets() {
          return { certificate: { path: pfx, passphrase: 'senha-sintetica' }, totpSecrets: {}, processAccessKeys: {} };
        },
        async getPortalTotpSecret() { return 'JBSWY3DPEHPK3PXP'; },
        async saveProcessAccessKey() { return { ok: true }; }
      },
      readStateEnvelope: async () => ({ state: structuredClone(state), revision: 1 }),
      saveState: async next => { saved.push(structuredClone(next)); return { revision: 2 }; },
      dependencies: {
        createModernizedPfx: async () => ({ modernPath: 'sintetico-2.pfx', modernPassphrase: 'x', cleanup: async () => {} }),
        launchPersistentContext: async () => ({ pages: () => [{ waitForTimeout: async () => {}, url: () => 'https://eproc1g.tjrs.jus.br/eproc/' }], close: async () => {} }),
        authenticateEprocWithCertAndTotp: async () => ({ ok: true, state: 'CONNECTED' }),
        collectEprocDeadlines: async () => ({ openDeadlines: [], pendingIntimations: [], collectionErrors: [], collectionStatus: {} }),
        collectEprocHearings: async () => ({ hearings: [], collectionErrors: [], collectionStatus: { collected: false } }),
        collectEprocSessions: async () => ({ sessions: [], collectionErrors: [], collectionStatus: { collected: false } }),
        openEprocProcessDetails: async () => true,
        extractProcessDetails: async () => ({
          number: CNJ_A, clientName: 'Cliente Portal Teste', clientPoleConfirmed: true, clientDocument: '',
          clientPosition: 'AUTOR', opposingParty: 'Parte Contrária Teste', opposingPartyDocument: '', opposingPosition: 'RÉU',
          actionClass: 'PROCEDIMENTO SINTÉTICO', court: '1ª Vara Sintética', status: 'Em andamento',
          accessKey: '', secrecy: false, secrecyExplicit: true, movementsCount: 0, movements: []
        })
      }
    });
    const persisted = saved.at(-1);
    assert.ok(persisted, 'a varredura deve persistir o estado');
    const clientContact = persisted.contacts.find(contact => contact.name === 'Cliente Portal Teste');
    const opposingContact = persisted.contacts.find(contact => contact.name === 'Parte Contrária Teste');
    assert.ok(clientContact, 'contato do cliente deve ser criado');
    assert.ok(opposingContact, 'contato da parte contrária deve ser criado');
    for (const contact of [clientContact, opposingContact]) {
      assert.equal(contact.registeredAt, SP_DAY, `${contact.contactRole} do eproc A1 grava o dia civil de São Paulo`);
      assert.notEqual(contact.registeredAt, UTC_DAY, `${contact.contactRole} do eproc A1 não pode gravar o dia UTC seguinte`);
      assert.equal(contact.collectedAt, FIXED_NOW);
    }
  } finally {
    t.mock.timers.reset();
    await rm(directory, { recursive: true, force: true });
  }
});

test('R43B-OBS-03: notificação do eproc sem data de fonte reconhece o ID legado no merge sem duplicar', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXED_NOW) });
  try {
    const portal = { id: 'eproc-teste', name: 'eproc Teste', court: 'Tribunal Teste' };
    const deadline = '2027-01-20';
    const row = {
      process: CNJ_A, processDetails: `${CNJ_A} Cliente Teste`, className: 'Procedimento', subject: 'Teste',
      event: 'Intimação sem data de fonte', sentAt: 'sem data', startsAt: '', deadlineAt: '20/01/2027'
    };
    const target = { intimations: [], tasks: [] };
    agent.appendEprocNotifications([row], portal, target, false);
    const collectedIntimation = target.intimations[0];
    const collectedTask = target.tasks[0];
    assert.ok(collectedIntimation, 'a linha do eproc deve gerar intimação');
    assert.ok(collectedTask, 'a linha do eproc deve gerar tarefa');
    assert.equal(collectedIntimation.publishedAt, SP_DAY, 'a notificação nova grava o dia civil de São Paulo');

    // Registro persistido antes da correção (fallback antigo pelo dia UTC de coleta).
    const legacyBase = `${portal.id}:deadline:${CNJ_A}:${agent.hash(`${row.event}:${UTC_DAY}:${deadline}`)}`;
    assert.notEqual(
      collectedIntimation.externalId,
      `int:${legacyBase}`,
      'o cenário reproduz a troca de ID entre o fallback antigo (UTC) e o novo (São Paulo)'
    );
    const legacyIntimation = {
      ...collectedIntimation,
      id: `int:${legacyBase}`,
      externalId: `int:${legacyBase}`,
      publishedAt: UTC_DAY,
      createdAt: '2026-12-28T02:10:00.000Z',
      treatmentStatus: 'in_review',
      unread: false,
      deadline: '2027-01-25',
      deadlineSource: 'eproc',
      sourceDeadline: deadline
    };
    delete legacyIntimation.sourceAliases;

    const merged = mergeExternalIntimations([legacyIntimation], [collectedIntimation]);
    assert.equal(merged.length, 1, 'o merge por identidade reconhece ID novo e ID legado sem duplicar o registro');
    assert.ok(
      Array.isArray(collectedIntimation.sourceAliases) && collectedIntimation.sourceAliases.includes(`int:${legacyBase}`),
      'o coletor guarda o ID legado como alias quando o fallback muda de dia'
    );
    assert.equal(merged[0].id, legacyIntimation.id, 'o ID já persistido permanece');
    assert.equal(merged[0].externalId, legacyIntimation.externalId, 'o externalId já persistido permanece');
    assert.equal(merged[0].treatmentStatus, 'in_review', 'o tratamento existente não é perdido');
    assert.equal(merged[0].deadline, '2027-01-25', 'o prazo existente não é perdido');
    assert.equal(merged[0].deadlineSource, 'eproc', 'a origem do prazo existente não é perdida');
    assert.equal(merged[0].publishedAt, SP_DAY, 'a data de publicação é atualizada para o dia civil de São Paulo');
    assert.ok(merged[0].sourceAliases?.includes(collectedIntimation.externalId), 'o ID novo fica registrado como alias');

    const legacyTask = {
      ...collectedTask,
      id: `task:${legacyBase}`,
      externalId: `task:${legacyBase}`,
      createdAt: '2026-12-28T02:10:00.000Z',
      sourceDeadline: deadline
    };
    delete legacyTask.sourceAliases;
    const mergedTasks = mergeRecordsByIdentity([legacyTask], [collectedTask]);
    assert.equal(mergedTasks.length, 1, 'a tarefa vinculada não duplica no merge por identidade');
    assert.ok(
      Array.isArray(collectedTask.sourceAliases) && collectedTask.sourceAliases.includes(`task:${legacyBase}`),
      'a tarefa do eproc também guarda o ID legado como alias'
    );
    assert.equal(mergedTasks[0].id, legacyTask.id, 'o ID da tarefa já persistida permanece');
    assert.equal(mergedTasks[0].sourceDeadline, deadline, 'o prazo da fonte permanece na tarefa');

    // Linha pending=true: o ID e o alias usam o prefixo pending em intimação e tarefa.
    const pendingTarget = { intimations: [], tasks: [] };
    agent.appendEprocNotifications([{ ...row, startsAt: '21/12/2026' }], portal, pendingTarget, true);
    const pendingIntimation = pendingTarget.intimations[0];
    const pendingTask = pendingTarget.tasks[0];
    const pendingBase = `${portal.id}:pending:${CNJ_A}:${agent.hash(`${row.event}:${SP_DAY}:${deadline}`)}`;
    const pendingLegacyBase = `${portal.id}:pending:${CNJ_A}:${agent.hash(`${row.event}:${UTC_DAY}:${deadline}`)}`;
    assert.ok(pendingIntimation, 'a linha pendente deve gerar intimação');
    assert.ok(pendingTask, 'a linha pendente deve gerar tarefa');
    assert.equal(pendingIntimation.id, `int:${pendingBase}`, 'ID da intimação pendente usa o prefixo pending');
    assert.deepEqual(pendingIntimation.sourceAliases, [`int:${pendingLegacyBase}`], 'alias da intimação pendente usa o prefixo pending');
    assert.equal(pendingTask.id, `task:${pendingBase}`, 'ID da tarefa pendente usa o prefixo pending');
    assert.deepEqual(pendingTask.sourceAliases, [`task:${pendingLegacyBase}`], 'alias da tarefa pendente usa o prefixo pending');

    // Data de fonte real: continua sem alias e com o mesmo ID de antes.
    const realRow = {
      ...row, process: CNJ_B, sentAt: SOURCE_DATE_TEXT, deadlineAt: '25/12/2026'
    };
    const realTarget = { intimations: [], tasks: [] };
    agent.appendEprocNotifications([realRow], portal, realTarget, false);
    const realIntimation = realTarget.intimations[0];
    const realBase = `${portal.id}:deadline:${CNJ_B}:${agent.hash(`${realRow.event}:${SOURCE_DAY}:2026-12-25`)}`;
    assert.equal(realIntimation.publishedAt, SOURCE_DAY, 'a data da fonte válida continua prevalecendo');
    assert.equal(realIntimation.externalId, `int:${realBase}`, 'linha com data de fonte real mantém o ID calculado pela data da fonte');
    assert.equal(realIntimation.sourceAliases, undefined, 'linha com data de fonte real não ganha alias de fallback');
    const mergedReal = mergeExternalIntimations(
      [{ ...realIntimation, treatmentStatus: 'treated', deadline: '2026-12-30', deadlineSource: 'eproc' }],
      [realIntimation]
    );
    assert.equal(mergedReal.length, 1);
    assert.equal(mergedReal[0].treatmentStatus, 'treated');
    assert.equal(mergedReal[0].publishedAt, SOURCE_DAY);

    const otherRealTarget = { intimations: [], tasks: [] };
    agent.appendEprocNotifications([{ ...realRow, sentAt: '19/12/2026' }], portal, otherRealTarget, false);
    const mergedDifferentDates = mergeExternalIntimations([realIntimation], [otherRealTarget.intimations[0]]);
    assert.equal(mergedDifferentDates.length, 2, 'datas de fonte reais diferentes não viram alias uma da outra');
  } finally {
    t.mock.timers.reset();
  }
});

test('todayIsoInSaoPaulo: entrada inválida, null, undefined explícito e string vazia retornam vazio', t => {
  assert.equal(todayIsoInSaoPaulo(null), '', 'null não pode virar época');
  assert.equal(todayIsoInSaoPaulo(undefined), '', 'undefined explícito retorna vazio');
  assert.equal(todayIsoInSaoPaulo(''), '', 'string vazia retorna vazio');
  assert.equal(todayIsoInSaoPaulo('   '), '', 'string só com espaços retorna vazio');
  assert.equal(todayIsoInSaoPaulo('texto-invalido'), '', 'texto inválido não cai no relógio atual');
  assert.equal(todayIsoInSaoPaulo('2026-13-01'), '', 'mês inválido não cai no relógio atual');
  assert.equal(todayIsoInSaoPaulo('2026-02-31'), '', 'data impossível não vira março');
  assert.equal(todayIsoInSaoPaulo('2026-04-31'), '', 'data impossível não vira abril');
  assert.equal(todayIsoInSaoPaulo('2026-12-28'), '2026-12-27', 'texto só-data é meia-noite UTC e cai no dia civil anterior em São Paulo');
  assert.equal(todayIsoInSaoPaulo('2024-02-29'), '2024-02-28', '29/02 válido segue a mesma regra de meia-noite UTC');
  assert.equal(todayIsoInSaoPaulo(new Date('data-invalida')), '', 'Date inválido não cai no relógio atual');
  assert.equal(todayIsoInSaoPaulo(FIXED_NOW), SP_DAY);
  assert.equal(todayIsoInSaoPaulo(new Date(FIXED_NOW)), SP_DAY);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXED_NOW) });
  try {
    const current = todayIsoInSaoPaulo();
    assert.equal(current, SP_DAY, 'sem argumento usa o relógio atual no instante fixo');
    assert.equal(current, todayIsoInSaoPaulo(new Date()), 'sem argumento e Date atual convergem no mesmo instante');
  } finally {
    t.mock.timers.reset();
  }
});

test('R47B-REV-02: casamento direto e por alias preservam e unem sourceAliases sem duplicatas', () => {
  const directIntimations = mergeExternalIntimations(
    [{
      id: 'int:eproc:revisao', externalId: 'int:eproc:revisao', title: 'Intimação original',
      sourceAliases: ['a', 'b'], treatmentStatus: 'in_review', deadline: '2027-01-25', deadlineSource: 'eproc'
    }],
    [{ id: 'int:eproc:revisao', externalId: 'int:eproc:revisao', title: 'Intimação atualizada', sourceAliases: ['c', 'b'] }]
  );
  assert.equal(directIntimations.length, 1);
  assert.deepEqual(directIntimations[0].sourceAliases, ['a', 'b', 'c'], 'casamento direto preserva existentes e acrescenta novos aliases');
  assert.equal(directIntimations[0].title, 'Intimação atualizada');
  assert.equal(directIntimations[0].treatmentStatus, 'in_review');
  assert.equal(directIntimations[0].deadline, '2027-01-25');

  const directLegacy = mergeExternalIntimations(
    [{
      id: 'int:eproc:mesmo', externalId: 'int:eproc:mesmo',
      sourceAliases: ['djen:777'], treatmentStatus: 'treated', deadline: '2027-02-01'
    }],
    [{ id: 'int:eproc:mesmo', externalId: 'int:eproc:mesmo', sourceAliases: ['int:eproc:legacy'] }]
  );
  assert.deepEqual(directLegacy[0].sourceAliases, ['djen:777', 'int:eproc:legacy'], 'alias DJEN e alias legado convivem no casamento direto');
  assert.equal(directLegacy[0].treatmentStatus, 'treated');
  assert.equal(directLegacy[0].deadline, '2027-02-01');

  const aliasIntimations = mergeExternalIntimations(
    [{
      id: 'int:eproc:legado', externalId: 'int:eproc:legado',
      sourceAliases: ['int:eproc:antigo'], treatmentStatus: 'in_review'
    }],
    [{
      id: 'int:eproc:novo', externalId: 'int:eproc:novo',
      sourceAliases: ['int:eproc:legado', 'int:eproc:extra']
    }]
  );
  assert.equal(aliasIntimations.length, 1);
  assert.equal(aliasIntimations[0].id, 'int:eproc:legado');
  assert.deepEqual(
    aliasIntimations[0].sourceAliases,
    ['int:eproc:antigo', 'int:eproc:extra', 'int:eproc:novo'],
    'casamento por alias preserva existentes, ignora o ID primário e acrescenta novos sem duplicar'
  );
  assert.equal(aliasIntimations[0].treatmentStatus, 'in_review');

  const directTasks = mergeRecordsByIdentity(
    [{
      id: 'task:revisao', externalId: 'task:revisao', title: 'Tarefa original',
      sourceAliases: ['task:antiga'], status: 'triagem', deadline: '2027-01-25', responsible: 'Advogada Teste'
    }],
    [{ id: 'task:revisao', externalId: 'task:revisao', title: 'Tarefa atualizada', sourceAliases: ['task:nova'] }]
  );
  assert.equal(directTasks.length, 1);
  assert.deepEqual(directTasks[0].sourceAliases, ['task:antiga', 'task:nova'], 'casamento direto de tarefas une aliases');
  assert.equal(directTasks[0].title, 'Tarefa atualizada');

  const aliasTasks = mergeRecordsByIdentity(
    [{
      id: 'task:legada', externalId: 'task:legada', title: 'Tarefa legada',
      sourceAliases: ['task:antiga'], status: 'triagem'
    }],
    [{ id: 'task:nova', externalId: 'task:nova', title: 'Tarefa nova', sourceAliases: ['task:legada', 'task:extra'] }]
  );
  assert.equal(aliasTasks.length, 1);
  assert.equal(aliasTasks[0].id, 'task:legada');
  assert.deepEqual(aliasTasks[0].sourceAliases, ['task:antiga', 'task:extra', 'task:nova'], 'casamento por alias de tarefas une aliases');
});

test('R47B-REV-03: casamento por alias de tarefa protege curadoria humana e conclusão', () => {
  const legacyTask = {
    id: 'task:legada', externalId: 'task:legada', title: 'Tarefa legada',
    status: 'concluida', deadline: '2027-01-25', responsible: 'Advogada Teste',
    completedAt: '2026-12-28T12:00:00.000Z', sourceDeadline: '2027-01-25'
  };
  const incomingTask = {
    id: 'task:nova', externalId: 'task:nova', title: 'Tarefa nova',
    sourceAliases: ['task:legada'], status: 'triagem', deadline: '', responsible: 'Outra Pessoa',
    completedAt: '2026-12-29T12:00:00.000Z', sourceDeadline: '2027-01-25'
  };
  const merged = mergeRecordsByIdentity([legacyTask], [incomingTask]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'task:legada', 'ID persistido permanece');
  assert.equal(merged[0].status, 'concluida', 'status humano não é sobrescrito pela coleta');
  assert.equal(merged[0].deadline, '2027-01-25', 'prazo humano não é apagado pela coleta');
  assert.equal(merged[0].responsible, 'Advogada Teste', 'responsável humano permanece');
  assert.equal(merged[0].completedAt, '2026-12-28T12:00:00.000Z', 'completedAt permanece coerente com a conclusão');
  assert.ok(merged[0].sourceAliases?.includes('task:nova'), 'ID novo fica como alias');
  assert.equal(merged[0].title, 'Tarefa nova', 'campos de conteúdo continuam atualizando');
});

test('R47B-REV-04: casamento por alias resolve para o keeper quando o perdedor aparece antes', () => {
  const loser = {
    id: 'eproc:old', externalId: 'eproc:old', mergedInto: 'eproc:new:vivo',
    sourceAliases: ['legado'], title: 'Perdedor'
  };
  const keeper = {
    id: 'eproc:new:vivo', externalId: 'eproc:new:vivo', title: 'Keeper', treatmentStatus: 'in_review'
  };
  const incoming = {
    id: 'eproc:fresh', externalId: 'eproc:fresh', sourceAliases: ['legado'],
    title: 'Novo', treatmentStatus: 'untreated'
  };
  const merged = mergeExternalIntimations([loser, keeper], [incoming]);
  assert.equal(merged.length, 2, 'entrada nova não cria terceiro registro');
  const keeperAfter = merged.find(item => item.id === 'eproc:new:vivo');
  assert.equal(keeperAfter?.title, 'Novo', 'atualização cai no keeper vivo');
  assert.equal(keeperAfter?.treatmentStatus, 'in_review', 'tratamento do keeper permanece');
  assert.ok(keeperAfter?.sourceAliases?.includes('eproc:fresh'), 'ID novo vira alias do keeper');
  const loserAfter = merged.find(item => item.id === 'eproc:old');
  assert.equal(loserAfter?.title, 'Perdedor', 'registro perdedor não é alterado');
});

test('R47D-REV-03: casamento por alias e upsertExternalTask aplicam a mesma regra de prazo da fonte', () => {
  const upsertTask = (existing, incomingFields) => {
    const store = {
      state: { tasks: [structuredClone(existing)], audit: [], configuration: { taskDefinitions: [] } },
      upsert(collection, record, key = 'id') {
        const list = this.state[collection] || (this.state[collection] = []);
        const index = list.findIndex(item => item[key] === record[key]);
        if (index >= 0) list[index] = { ...list[index], ...record };
        else list.unshift(record);
        return record;
      },
      save() {},
      audit() {}
    };
    const feature = createTasksFeature({
      store,
      documentRef: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
      windowRef: { clearInterval() {}, setInterval: () => 0 },
      navigatorRef: {},
      isTerminalStatus: () => false,
      showToast() {}
    });
    return feature.upsertExternalTask({ ...incomingFields, id: existing.id, externalId: existing.externalId }, 'externalId');
  };
  const mergeAliasTask = (existing, incomingFields) => {
    const merged = mergeRecordsByIdentity([structuredClone(existing)], [{
      ...incomingFields,
      id: 'task:novo',
      externalId: 'task:novo',
      sourceAliases: [existing.id]
    }]);
    assert.equal(merged.length, 1, 'casamento por alias mantém um registro');
    return merged[0];
  };
  const base = {
    id: 'task:legado', externalId: 'task:legado', title: 'Tarefa legada',
    status: 'concluida', deadline: '2027-01-20', responsible: 'Advogada Teste',
    completedAt: '2026-12-28T12:00:00.000Z'
  };
  const cases = [
    {
      name: 'tarefa legada só com sourceDeadline e entrada legada equivalente',
      existing: { ...base, sourceDeadline: '2027-01-20' },
      incoming: { title: 'Tarefa nova', status: 'triagem', responsible: 'Outra Pessoa', completedAt: '2026-12-29T12:00:00.000Z', deadline: '2027-02-10', sourceDeadline: '2027-02-10' },
      expectedDeadline: '2027-01-20'
    },
    {
      name: 'tarefa legada só com sourceDeadline e entrada com sourceReportedDeadlineAt',
      existing: { ...base, sourceDeadline: '2027-01-20' },
      incoming: { title: 'Tarefa nova', status: 'triagem', responsible: 'Outra Pessoa', completedAt: '2026-12-29T12:00:00.000Z', deadline: '2027-02-10', sourceReportedDeadlineAt: '2027-02-10' },
      expectedDeadline: '2027-01-20'
    },
    {
      name: 'prazo declarado pela fonte com sourceReportedDeadlineAt acompanha a atualização',
      existing: { ...base, sourceReportedDeadlineAt: '2027-01-20', deadlineSource: 'eproc' },
      incoming: { title: 'Tarefa nova', status: 'triagem', responsible: 'Outra Pessoa', completedAt: '2026-12-29T12:00:00.000Z', deadline: '2027-02-10', sourceReportedDeadlineAt: '2027-02-10', deadlineSource: 'eproc' },
      expectedDeadline: '2027-02-10'
    },
    {
      name: 'prazo humano divergente nunca é sobrescrito pela fonte',
      existing: { ...base, deadline: '2027-01-25', sourceReportedDeadlineAt: '2027-01-20' },
      incoming: { title: 'Tarefa nova', status: 'triagem', responsible: 'Outra Pessoa', completedAt: '2026-12-29T12:00:00.000Z', deadline: '2027-02-10', sourceReportedDeadlineAt: '2027-02-10' },
      expectedDeadline: '2027-01-25'
    }
  ];
  for (const scenario of cases) {
    const merged = mergeAliasTask(scenario.existing, scenario.incoming);
    const upserted = upsertTask(scenario.existing, scenario.incoming);
    assert.equal(merged.deadline, scenario.expectedDeadline, `${scenario.name}: merge por alias`);
    assert.equal(upserted.deadline, scenario.expectedDeadline, `${scenario.name}: upsertExternalTask`);
    assert.equal(merged.deadline, upserted.deadline, `${scenario.name}: paridade de prazo entre merge e upsert`);
    for (const field of ['status', 'responsible', 'completedAt']) {
      assert.equal(merged[field], upserted[field], `${scenario.name}: paridade de ${field}`);
    }
    assert.equal(merged.status, 'concluida');
    assert.equal(merged.responsible, 'Advogada Teste');
    assert.equal(merged.completedAt, '2026-12-28T12:00:00.000Z');
  }
});

test('R48C-REV-03: deadlineConflict tem a mesma paridade entre merge por alias e upsertExternalTask', () => {
  const upsertTask = (existing, incomingFields) => {
    const store = {
      state: { tasks: [structuredClone(existing)], audit: [], configuration: { taskDefinitions: [] } },
      upsert(collection, record, key = 'id') {
        const list = this.state[collection] || (this.state[collection] = []);
        const index = list.findIndex(item => item[key] === record[key]);
        if (index >= 0) list[index] = { ...list[index], ...record };
        else list.unshift(record);
        return record;
      },
      save() {},
      audit() {}
    };
    const feature = createTasksFeature({
      store,
      documentRef: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
      windowRef: { clearInterval() {}, setInterval: () => 0 },
      navigatorRef: {},
      isTerminalStatus: () => false,
      showToast() {}
    });
    return feature.upsertExternalTask({ ...incomingFields, id: existing.id, externalId: existing.externalId }, 'externalId');
  };
  const mergeAliasTask = (existing, incomingFields) => {
    const merged = mergeRecordsByIdentity([structuredClone(existing)], [{
      ...incomingFields,
      id: 'task:novo',
      externalId: 'task:novo',
      sourceAliases: [existing.id]
    }]);
    assert.equal(merged.length, 1, 'casamento por alias mantém um registro');
    return merged[0];
  };
  const currentConflict = { source: 'eproc', sourceValue: '2026-09-20', humanValue: '2026-10-02', mode: 'auto' };
  const newConflict = { source: 'pje', sourceValue: '2026-11-01', humanValue: '2026-10-02', mode: 'manual' };
  const base = {
    id: 'task:legado', externalId: 'task:legado', title: 'Tarefa legada',
    status: 'triagem', deadline: '2027-01-20', responsible: 'Advogada Teste'
  };
  const scenarios = [
    { name: 'null remove o aviso atual', existing: { ...base, deadlineConflict: currentConflict }, incoming: { deadlineConflict: null }, expected: undefined },
    { name: 'string vazia preserva o aviso atual', existing: { ...base, deadlineConflict: currentConflict }, incoming: { deadlineConflict: '' }, expected: currentConflict },
    { name: 'false preserva o aviso atual', existing: { ...base, deadlineConflict: currentConflict }, incoming: { deadlineConflict: false }, expected: currentConflict },
    { name: 'objeto substitui o aviso atual', existing: { ...base, deadlineConflict: currentConflict }, incoming: { deadlineConflict: newConflict }, expected: newConflict },
    { name: 'campo ausente preserva o aviso atual', existing: { ...base, deadlineConflict: currentConflict }, incoming: {}, expected: currentConflict },
    { name: 'null sem aviso atual não cria campo', existing: base, incoming: { deadlineConflict: null }, expected: undefined },
    { name: 'string vazia sem aviso atual não cria campo', existing: base, incoming: { deadlineConflict: '' }, expected: undefined },
    { name: 'false sem aviso atual não cria campo', existing: base, incoming: { deadlineConflict: false }, expected: undefined }
  ];
  for (const scenario of scenarios) {
    const merged = mergeAliasTask(scenario.existing, scenario.incoming);
    const upserted = upsertTask(scenario.existing, scenario.incoming);
    const mergedHas = Object.hasOwn(merged, 'deadlineConflict');
    const upsertedHas = Object.hasOwn(upserted, 'deadlineConflict');
    assert.equal(mergedHas, upsertedHas, `${scenario.name}: presença de deadlineConflict em paridade`);
    assert.equal(mergedHas, scenario.expected !== undefined, `${scenario.name}: presença esperada no merge`);
    assert.deepEqual(merged.deadlineConflict, upserted.deadlineConflict, `${scenario.name}: valor de deadlineConflict em paridade`);
    assert.deepEqual(merged.deadlineConflict, scenario.expected, `${scenario.name}: valor esperado`);
  }
});

test('R49B-REV-02: registro mínimo com deadlineConflict tem paridade entre merge direto/alias e upsertExternalTask', () => {
  const upsertTask = (existing, incomingFields) => {
    const store = {
      state: { tasks: [structuredClone(existing)], audit: [], configuration: { taskDefinitions: [] } },
      upsert(collection, record, key = 'id') {
        const list = this.state[collection] || (this.state[collection] = []);
        const index = list.findIndex(item => item[key] === record[key]);
        if (index >= 0) list[index] = { ...list[index], ...record };
        else list.unshift(record);
        return record;
      },
      save() {},
      audit() {}
    };
    const feature = createTasksFeature({
      store,
      documentRef: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
      windowRef: { clearInterval() {}, setInterval: () => 0 },
      navigatorRef: {},
      isTerminalStatus: () => false,
      showToast() {}
    });
    return feature.upsertExternalTask({ ...incomingFields, id: existing.id, externalId: existing.externalId }, 'externalId');
  };
  const mergeDirect = (existing, incomingFields) => {
    const merged = mergeRecordsByIdentity([structuredClone(existing)], [{
      ...incomingFields,
      id: existing.id,
      externalId: existing.externalId
    }]);
    assert.equal(merged.length, 1, 'casamento direto mantém um registro');
    return merged[0];
  };
  const mergeAlias = (existing, incomingFields) => {
    const merged = mergeRecordsByIdentity([structuredClone(existing)], [{
      ...incomingFields,
      id: 'alias-minimo-r50a',
      externalId: 'alias-minimo-r50a',
      sourceAliases: [existing.id]
    }]);
    assert.equal(merged.length, 1, 'casamento por alias mantém um registro');
    return merged[0];
  };
  const currentConflict = { source: 'eproc', sourceValue: '2026-09-20', humanValue: '2026-10-02', mode: 'auto' };
  const newConflict = { source: 'pje', sourceValue: '2026-11-01', humanValue: '2026-10-02', mode: 'manual' };
  // Sem prefixo task:, sem sourceDeadline/responsible/completedAt e sem par status+deadline.
  const minimal = { id: 'registro-minimo-r50a', externalId: 'registro-minimo-r50a', title: 'Registro mínimo' };
  const minimalWithConflict = { ...minimal, deadlineConflict: currentConflict };
  const scenarios = [
    { name: 'null remove o aviso atual', existing: minimalWithConflict, incoming: { deadlineConflict: null }, expected: undefined },
    { name: 'string vazia preserva o aviso atual', existing: minimalWithConflict, incoming: { deadlineConflict: '' }, expected: currentConflict },
    { name: 'false preserva o aviso atual', existing: minimalWithConflict, incoming: { deadlineConflict: false }, expected: currentConflict },
    { name: 'objeto substitui o aviso atual', existing: minimalWithConflict, incoming: { deadlineConflict: newConflict }, expected: newConflict },
    { name: 'campo ausente preserva o aviso atual', existing: minimalWithConflict, incoming: {}, expected: currentConflict },
    { name: 'null sem aviso atual não cria campo', existing: minimal, incoming: { deadlineConflict: null }, expected: undefined },
    { name: 'string vazia sem aviso atual não cria campo', existing: minimal, incoming: { deadlineConflict: '' }, expected: undefined },
    { name: 'false sem aviso atual não cria campo', existing: minimal, incoming: { deadlineConflict: false }, expected: undefined },
    { name: 'objeto sem aviso atual cria campo', existing: minimal, incoming: { deadlineConflict: newConflict }, expected: newConflict },
    { name: 'campo ausente sem aviso atual não cria campo', existing: minimal, incoming: {}, expected: undefined }
  ];
  for (const scenario of scenarios) {
    const upserted = upsertTask(scenario.existing, scenario.incoming);
    for (const [mode, mergeFn] of [['direto', mergeDirect], ['alias', mergeAlias]]) {
      const merged = mergeFn(scenario.existing, scenario.incoming);
      const mergedHas = Object.hasOwn(merged, 'deadlineConflict');
      const upsertedHas = Object.hasOwn(upserted, 'deadlineConflict');
      assert.equal(mergedHas, upsertedHas, `${scenario.name} [${mode}]: presença de deadlineConflict em paridade`);
      assert.equal(mergedHas, scenario.expected !== undefined, `${scenario.name} [${mode}]: presença esperada no merge`);
      assert.deepEqual(merged.deadlineConflict, upserted.deadlineConflict, `${scenario.name} [${mode}]: valor de deadlineConflict em paridade`);
      assert.deepEqual(merged.deadlineConflict, scenario.expected, `${scenario.name} [${mode}]: valor esperado`);
    }
  }
  const eventRecord = { id: 'evento-r50a', title: 'Evento sintético', date: '2026-12-28' };
  const mergedEvent = mergeRecordsByIdentity([eventRecord], [{ id: 'evento-r50a', title: 'Evento atualizado' }])[0];
  assert.equal(Object.hasOwn(mergedEvent, 'deadlineConflict'), false, 'registro que não é tarefa e não traz deadlineConflict não ganha o campo');
  assert.equal(mergedEvent.date, '2026-12-28', 'registro que não é tarefa preserva os demais campos');
});

test('R48C-REV-01: coleção sem novidade preserva o estado exato e entrada vazia não consolida lateralmente', () => {
  const legacyProcess = { id: 'proc-legado-r48c', number: '5067890-12.2026.8.21.0009' };
  const currentProcesses = [legacyProcess];
  const replayProcesses = resolveExternalCollection(
    currentProcesses,
    [{ ...legacyProcess }],
    mergeExternalProcesses,
    normalizeExternalProcessesForGate
  );
  assert.equal(replayProcesses.changed, false, 'replay de processo legado sem novidade não é gravado');
  assert.strictEqual(replayProcesses.next, currentProcesses, 'sem novidade, preserva exatamente a lista atual');
  assert.equal(Object.hasOwn(replayProcesses.next[0], 'source'), false, 'processo legado não ganha source padrão em gravação mista');
  assert.equal(Object.hasOwn(replayProcesses.next[0], 'monitoredTermIds'), false, 'processo legado não ganha monitoredTermIds padrão em gravação mista');

  const currentContacts = [{ id: 'contato-legado-r48c', name: 'Contato Legado Teste' }];
  const realContactChange = resolveExternalCollection(
    currentContacts,
    [{ id: 'contato-legado-r48c', name: 'Contato Legado Teste', email: 'contato.legado@example.test' }],
    mergeExternalContacts,
    normalizeExternalContactsForGate
  );
  assert.equal(realContactChange.changed, true, 'mudança real em contato é gravada na gravação mista');
  assert.equal(realContactChange.next[0].email, 'contato.legado@example.test');
  assert.equal(replayProcesses.changed, false, 'gate do processo continua sem novidade na mesma gravação mista');

  const duplicateContacts = [
    { id: 'contato-dup-r48c', name: 'Contato Duplicado A' },
    { id: 'contato-dup-r48c', name: 'Contato Duplicado B', email: 'duplicado@example.test' }
  ];
  const emptyContacts = resolveExternalCollection(duplicateContacts, [], mergeExternalContacts, normalizeExternalContactsForGate);
  assert.equal(emptyContacts.changed, false, 'entrada vazia de contatos não grava');
  assert.strictEqual(emptyContacts.next, duplicateContacts, 'entrada vazia preserva exatamente a lista de contatos');
  assert.equal(emptyContacts.next.length, 2, 'entrada vazia não deduplica contatos com id repetido (comportamento documentado)');
  const contactsWithInput = resolveExternalCollection(
    duplicateContacts,
    [{ id: 'contato-novo-r48c', name: 'Contato Novo Teste' }],
    mergeExternalContacts,
    normalizeExternalContactsForGate
  );
  assert.equal(contactsWithInput.changed, true, 'com entrada, a coleção de contatos consolida e grava');
  assert.equal(contactsWithInput.next.filter(item => item.id === 'contato-dup-r48c').length, 1, 'com entrada, contatos com id repetido são deduplicados');

  const suppressedA = { id: 'int:suprimida-a', captureSuppressed: true };
  const liveIntimation = { id: 'int:viva-r48c', title: 'Intimação viva' };
  const suppressedB = { id: 'int:suprimida-b', captureSuppressed: true };
  const suppressedDuplicate = { id: 'int:suprimida-a', captureSuppressed: true, note: 'duplicada' };
  const currentIntimations = [suppressedA, liveIntimation, suppressedB, suppressedDuplicate];
  const emptyIntimations = resolveExternalCollection(currentIntimations, [], mergeExternalIntimations, normalizeExternalIntimationsForGate);
  assert.equal(emptyIntimations.changed, false, 'entrada vazia de intimações não grava');
  assert.strictEqual(emptyIntimations.next, currentIntimations, 'entrada vazia preserva exatamente a lista de intimações');
  assert.deepEqual(
    emptyIntimations.next.map(item => item.id),
    ['int:suprimida-a', 'int:viva-r48c', 'int:suprimida-b', 'int:suprimida-a'],
    'entrada vazia mantém ordem e duplicatas de captureSuppressed (comportamento documentado)'
  );
  const intimationsWithInput = resolveExternalCollection(
    currentIntimations,
    [{ id: 'int:nova-r48c', title: 'Intimação nova' }],
    mergeExternalIntimations,
    normalizeExternalIntimationsForGate
  );
  assert.equal(intimationsWithInput.changed, true, 'com entrada, a coleção de intimações consolida e grava');
  assert.deepEqual(
    intimationsWithInput.next.map(item => item.id),
    ['int:nova-r48c', 'int:viva-r48c', 'int:suprimida-a', 'int:suprimida-b'],
    'com entrada, captureSuppressed é reordenado e deduplicado'
  );
});

test('R48C-REV-02: uniformização de formato do número do processo é mudança real e dígitos diferentes continuam detectados', () => {
  const rawNumber = '50678901220268210009';
  const formattedNumber = '5067890-12.2026.8.21.0009';
  const currentRaw = [{ id: 'proc-cru-r48c', number: rawNumber }];
  const incomingFormatted = [{ id: 'proc-cru-r48c', number: formattedNumber }];
  const unified = resolveExternalCollection(currentRaw, incomingFormatted, mergeExternalProcesses, normalizeExternalProcessesForGate);
  assert.equal(unified.changed, true, 'dígitos crus no estado oficial vs número formatado recebido é mudança real de formato');
  assert.equal(unified.next[0].number, formattedNumber, 'uniformização do formato é persistida');

  const currentFormatted = [{ id: 'proc-cru-r48c', number: formattedNumber }];
  const replayFormatted = resolveExternalCollection(currentFormatted, incomingFormatted, mergeExternalProcesses, normalizeExternalProcessesForGate);
  assert.equal(replayFormatted.changed, false, 'mesmo número já no formato CNJ é equivalente semântico e não grava');
  assert.strictEqual(replayFormatted.next, currentFormatted, 'replay no formato CNJ preserva exatamente a lista atual');

  const rawReplay = resolveExternalCollection(
    currentRaw,
    [{ id: 'proc-cru-r48c', number: rawNumber }],
    mergeExternalProcesses,
    normalizeExternalProcessesForGate
  );
  assert.equal(rawReplay.changed, true, 'dígitos crus repetidos ainda uniformizam o formato uma vez');
  assert.equal(rawReplay.next[0].number, formattedNumber);

  const differentDigits = resolveExternalCollection(
    currentFormatted,
    [{ id: 'proc-outro-r48c', number: '5067891-12.2026.8.21.0009' }],
    mergeExternalProcesses,
    normalizeExternalProcessesForGate
  );
  assert.equal(differentDigits.changed, true, 'dígitos diferentes continuam sendo detectados');
  assert.ok(
    differentDigits.next.some(item => item.number === '5067891-12.2026.8.21.0009'),
    'processo com dígitos diferentes entra no resultado'
  );
});
