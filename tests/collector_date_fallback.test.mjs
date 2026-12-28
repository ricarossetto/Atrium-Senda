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
import { collectDatajud } from '../collector/adapters/datajud.mjs';
import { sweepAndEnrichProcessesWithA1 } from '../lib/judicial/eproc-a1-downloader.mjs';
import { mergeExternalIntimations, mergeRecordsByIdentity } from '../lib/publications/intimation-merge.mjs';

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

test('todayIsoInSaoPaulo: entrada inválida, null, undefined explícito e string vazia retornam vazio', () => {
  assert.equal(todayIsoInSaoPaulo(null), '', 'null não pode virar época');
  assert.equal(todayIsoInSaoPaulo(undefined), '', 'undefined explícito retorna vazio');
  assert.equal(todayIsoInSaoPaulo(''), '', 'string vazia retorna vazio');
  assert.equal(todayIsoInSaoPaulo('   '), '', 'string só com espaços retorna vazio');
  assert.equal(todayIsoInSaoPaulo('texto-invalido'), '', 'texto inválido não cai no relógio atual');
  assert.equal(todayIsoInSaoPaulo('2026-13-01'), '', 'mês inválido não cai no relógio atual');
  assert.equal(todayIsoInSaoPaulo(new Date('data-invalida')), '', 'Date inválido não cai no relógio atual');
  assert.equal(todayIsoInSaoPaulo(FIXED_NOW), SP_DAY);
  assert.equal(todayIsoInSaoPaulo(new Date(FIXED_NOW)), SP_DAY);
  const current = todayIsoInSaoPaulo();
  assert.match(current, /^\d{4}-\d{2}-\d{2}$/, 'sem argumento continua usando o relógio atual');
  assert.equal(current, todayIsoInSaoPaulo(new Date()), 'sem argumento e Date atual convergem');
});
