/**
 * Rodada 59C — regressão focada dos achados da Rodada 59B (R59B-01 a R59B-09).
 * 100% Node puro, sem navegador, dados sintéticos, sem rede externa.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';

import { createDomicilioRunner } from '../lib/judicial/domicilio/domicilio-runner.mjs';
import { normalizeDomicilioBatch, normalizeDomicilioComunicacao } from '../lib/judicial/domicilio/domicilio-normalizer.mjs';
import { computeDomicilioWindow, readDomicilioSyncState } from '../lib/judicial/domicilio/domicilio-sync-state.mjs';
import { mergePjeInventoryIntoState } from '../lib/judicial/pje/sync/ingest-inventory.mjs';
import { buildEprocReportBaseline, mergeEprocReportInventory, normalizeReportRecord } from '../lib/judicial/eproc/sync/report-sync.mjs';
import { collectDatajud, mergeExternalContacts } from '../collector/adapters/datajud.mjs';
import { appendDjenItem, collectDjen } from '../collector/adapters/djen.mjs';
import { parseStrictDateOnly } from '../lib/core/strict-date.mjs';
import { looksLikeSecrecySignal } from '../lib/judicial/secrecy-signal.mjs';
import { generateTotp, SecurityManager } from '../lib/security.mjs';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { readImportedSpreadsheetJson } from '../lib/spreadsheet-process.mjs';
import { parseEprocDeadlinesXls, parseEprocProcessReportXls } from '../lib/judicial/eproc/importers/spreadsheet-importer.mjs';
import { CURRENT_SCHEMA_VERSION, CorruptedStateError, runStateMigrations, validateAppState } from '../lib/state-migrations.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const CNJ = '5000306-11.2026.8.21.0001';
const CNJ_DIGITS = CNJ.replace(/\D/g, '');
const baseState = (more = {}) => ({
  schemaVersion: CURRENT_SCHEMA_VERSION,
  dataVersion: CURRENT_SCHEMA_VERSION,
  terms: [], sources: [], processes: [], contacts: [], tasks: [], intimations: [], agenda: [], audit: [],
  settings: {}, configuration: {}, ...more
});
const makeStorage = entries => {
  const map = new Map(Object.entries(entries));
  return {
    get length() { return map.size; },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => (map.has(key) ? map.get(key) : null)
  };
};
const fakePage = () => ({
  url: () => 'https://portaldeservicos.pdpj.jus.br/',
  frames: () => [{ locator: () => ({ innerText: async () => 'Painel do advogado' }) }],
  goto: async () => {},
  waitForTimeout: async () => {},
  locator: selector => ({
    first() { return this; },
    count: async () => (/certificate|Certificado/.test(selector) ? 1 : 0),
    isVisible: async () => /certificate|Certificado/.test(selector),
    click: async () => {}
  }),
  evaluate: async (fn, arg) => {
    const previous = globalThis.window;
    globalThis.window = {
      localStorage: makeStorage({ access_token: 'jwt-sintetico', tenantId: '00000000-0000-4000-8000-000000000000' }),
      sessionStorage: makeStorage({})
    };
    try { return await fn(arg); } finally { globalThis.window = previous; }
  }
});
const fakeContext = page => ({ pages: () => [page], close: async () => {} });
const makeRunner = ({ dataDirectory, page, captureFromPortal, persistIntimations }) => createDomicilioRunner({
  credentialManager: { getCertificateSecrets: async () => ({ path: 'C:/sintetico/a1.pfx', passphrase: 'x' }) },
  securityManager: {},
  dataDirectory,
  persistIntimations,
  launchPersistentContext: async () => fakeContext(page),
  modernizePfx: async () => ({ modernPath: 'x', modernPassphrase: 'x', cleanup: async () => {} }),
  resolveOab: async () => ({ uf: 'RS', numero: '000000' }),
  captureFromPortal,
  now: () => new Date('2026-09-21T12:00:00Z')
});
const syntheticCapture = () => ({
  status: 'ok',
  items: [{ numeroComunicacao: 'R59C-1', numero_processo: CNJ_DIGITS, datadisponibilizacao: '2026-09-20', tipoDocumento: 'Intimação', texto: 'Teor sintético.' }]
});

/** Declaração da função como está em `collector/agent.mjs`, para exercitar o coletor sem abrir navegador. */
function collectorFunctionSource(source, name) {
  const single = new RegExp(`\\n(?:async\\s+)?function ${name}\\([^\\n]*\\) \\{[^\\n]*\\}\\n`).exec(source);
  if (single) return single[0];
  const multiline = new RegExp(`\\n(?:async\\s+)?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}\\n`).exec(source);
  assert.ok(multiline, `função ${name} não encontrada em collector/agent.mjs`);
  return multiline[0];
}

/** Executa `collectEprocProcessPages` sobre uma tabela sintética do painel eproc (célula 9 = Distribuição). */
async function collectSyntheticEprocRows() {
  const agentSource = readFileSync(new URL('../collector/agent.mjs', import.meta.url), 'utf8');
  const declarations = ['parseBrazilianDate', 'uniqueBy', 'collectEprocProcessPages']
    .map(name => collectorFunctionSource(agentSource, name)).join('\n');
  const agent = new Function(
    'DATE_RE', 'parseStrictDateOnly', 'looksLikeSecrecySignal',
    `${declarations}\nreturn { collectEprocProcessPages };`
  )(/\b(\d{2})\/(\d{2})\/(\d{4})\b/, parseStrictDateOnly, looksLikeSecrecySignal);
  const headers = ['Número Processo', 'Classe', 'Autor', 'Réu', 'Localização', 'Assunto', 'Último Evento', 'Data', 'Distribuição', 'Valor'];
  const dataRows = [
    ['', CNJ, 'PROCEDIMENTO COMUM', 'Cliente Teste A', 'Parte Teste A', '1ª Vara Sintética', 'Assunto A', 'Despacho A', '10/09/2026', '05/01/2024', 'R$ 1.000,00'],
    ['', '5009876-54.2024.4.04.7200', 'PROCEDIMENTO COMUM', 'Cliente Teste B', 'Parte Teste B', '1ª Vara Sintética', 'Assunto B', 'Despacho B', '12/09/2026', '2024-03-15', 'R$ 2.000,00'],
    ['', '5001111-22.2024.4.04.7300', 'PROCEDIMENTO COMUM', 'Cliente Teste C', 'Parte Teste C', '1ª Vara Sintética', 'Assunto C', 'Despacho C', '13/09/2026', '31/02/2026', 'R$ 3.000,00']
  ];
  const table = {
    querySelectorAll: selector => (selector === 'th' ? headers.map(text => ({ textContent: text })) : []),
    rows: [
      { cells: headers.map(text => ({ innerText: text })) },
      ...dataRows.map(cells => ({
        cells: cells.map(text => ({ innerText: text })),
        querySelectorAll: () => [],
        innerText: cells.join(' ')
      }))
    ]
  };
  const page = {
    locator: selector => {
      if (selector === 'table') return { evaluateAll: async (fn, metadata) => fn([table], metadata) };
      return { count: async () => 0 };
    }
  };
  return agent.collectEprocProcessPages(page, { id: 'eproc-teste', name: 'eproc Teste', court: 'TJRS' });
}

async function setupOfficeAdmin(baseUrl) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'advogada.teste',
    displayName: 'Advogada Teste',
    email: 'advogada.teste@example.test',
    password: 'Senha-Teste-R59D-2026!'
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();
  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  return { cookie, authHeaders: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken } };
}

test('R59B-01/02: falha de persistência do Domicílio não marca captura nem reduz a janela; lote inválido não persiste', async () => {
  const server = await startTestServer({ env: { BETA_DISABLE_AUTOMATIONS: 'true' } });
  try {
    const headers = { Authorization: `Bearer ${server.collectorToken}` };
    const validBody = { comunicacoes: [{ numeroComunicacao: 'NO-STATE-1', numeroProcesso: CNJ_DIGITS, dataComunicacao: '2026-09-20', tipoComunicacao: 'Intimação' }] };
    const failed = await postJson(`${server.baseUrl}/api/judicial/domicilio/ingest`, validBody, headers);
    assert.equal(failed.status, 409, 'sem estado oficial a ingestão deve falhar (não 200)');
    const failedBody = await failed.json();
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.status, 'FAILED');
    assert.equal(failedBody.code, 'DOMICILIO_PERSIST_FAILED');
    assert.equal(failedBody.persisted?.reason, 'NO_STATE');
    assert.equal(failedBody.window.days, 7);
    assert.equal(failedBody.state.captures, 0);
    assert.equal(failedBody.state.firstCapturedAt, null);
    const windowAfterFail = await (await fetch(`${server.baseUrl}/api/judicial/domicilio/window`, { headers })).json();
    assert.equal(windowAfterFail.window.days, 7, 'janela inicial continua em 7 dias');
    assert.equal(windowAfterFail.window.primeiraCaptura, true);
    assert.equal(windowAfterFail.state.captures, 0);

    const empty = await postJson(`${server.baseUrl}/api/judicial/domicilio/ingest`, { comunicacoes: [{}] }, headers);
    assert.equal(empty.status, 400, 'lote só com itens sem identificação mínima é recusado');
    const emptyBody = await empty.json();
    assert.equal(emptyBody.ok, false);
    assert.equal(emptyBody.code, 'DOMICILIO_NO_VALID_COMMUNICATIONS');
    assert.equal(emptyBody.resumo.normalizadas, 0);
    assert.equal(emptyBody.resumo.ignoradas, 1);
    const windowAfterEmpty = await (await fetch(`${server.baseUrl}/api/judicial/domicilio/window`, { headers })).json();
    assert.equal(windowAfterEmpty.window.days, 7);
    assert.equal(windowAfterEmpty.state.captures, 0);
  } finally {
    await server.stop();
  }
});

test('R59B-02: normalizador exige processo CNJ válido ou data de comunicação válida', () => {
  for (const raw of [
    null, [], {}, { numeroComunicacao: 'X' },
    { numeroComunicacao: 'QA-INV-2', numeroProcesso: '123', dataComunicacao: '2026-02-31' },
    { numeroProcesso: '123', dataComunicacao: '31/02/2026' }
  ]) {
    assert.equal(normalizeDomicilioComunicacao(raw), null, `deve ignorar ${JSON.stringify(raw)}`);
  }
  const valid = normalizeDomicilioComunicacao({ numeroComunicacao: 'OK-1', numeroProcesso: CNJ_DIGITS, dataComunicacao: '2026-09-20', prazo: '2026-09-30' });
  assert.equal(valid.externalId, 'domicilio:OK-1');
  assert.equal(valid.process, CNJ);
  assert.equal(valid.disponibilizadoEm, '2026-09-20');
  assert.equal(valid.sourceReportedDeadlineAt, '2026-09-30');
  assert.equal('deadline' in valid, false);
  const batch = normalizeDomicilioBatch([{}, { numeroComunicacao: 'SEM-DATA' }, { numeroComunicacao: 'OK-2', dataComunicacao: '2026-09-20' }, null]);
  assert.equal(batch.intimations.length, 1);
  assert.equal(batch.resumo.recebidas, 4);
  assert.equal(batch.resumo.normalizadas, 1);
  assert.equal(batch.resumo.ignoradas, 3);
});

test('R59B-01/02: runner do Domicílio mantém janela pendente quando persistência falha ou lote é inválido', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'r59c-runner-'));
  try {
    const failed = await makeRunner({
      dataDirectory: dir,
      page: fakePage(),
      captureFromPortal: async () => syntheticCapture(),
      persistIntimations: async () => ({ persisted: false, reason: 'NO_STATE' })
    }).run();
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.error.code, 'DOMICILIO_PERSIST_FAILED');
    const afterFailure = await readDomicilioSyncState(dir);
    assert.equal(afterFailure.captures, 0, 'falha de persistência não marca captura');
    assert.equal(afterFailure.firstCapturedAt, null);
    assert.deepEqual(computeDomicilioWindow(afterFailure, { now: new Date('2026-09-21T12:00:00Z') }), {
      dataInicio: '2026-09-15', dataFim: '2026-09-21', days: 7, primeiraCaptura: true
    });

    const recovered = await makeRunner({
      dataDirectory: dir,
      page: fakePage(),
      captureFromPortal: async () => syntheticCapture(),
      persistIntimations: async () => ({ persisted: true, revision: 1 })
    }).run();
    assert.equal(recovered.status, 'COMPLETED', 'próximo ciclo persiste e conclui normalmente');
    const afterSuccess = await readDomicilioSyncState(dir);
    assert.equal(afterSuccess.captures, 1);
    assert.equal(computeDomicilioWindow(afterSuccess, { now: new Date('2026-09-21T18:00:00Z') }).days, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const invalidDir = await mkdtemp(path.join(tmpdir(), 'r59c-runner-invalid-'));
  try {
    const invalid = await makeRunner({
      dataDirectory: invalidDir,
      page: fakePage(),
      captureFromPortal: async () => ({ status: 'ok', items: [{ numeroComunicacao: 'X', numeroProcesso: '123', datadisponibilizacao: '2026-02-31' }] }),
      persistIntimations: async () => { throw new Error('não deveria persistir lote inválido'); }
    }).run();
    assert.equal(invalid.status, 'FAILED');
    assert.equal(invalid.error.code, 'DOMICILIO_NO_VALID_COMMUNICATIONS');
    const marker = await readDomicilioSyncState(invalidDir);
    assert.equal(marker.captures, 0);
    assert.equal(marker.firstCapturedAt, null);
  } finally {
    await rm(invalidDir, { recursive: true, force: true });
  }
});

test('R59B-03: inventário PJe preserva andamento mais novo, não apaga com vazio e valida calendário', () => {
  const inventory = (summary, lastDate) => ({
    portalId: 'pje-teste', portalName: 'PJe Teste', collectedAt: '2026-12-21T10:00:00Z',
    acervo: { state: 'loaded', processes: [{ processNumber: CNJ, summary, lastDate }] },
    expedientes: { state: 'loaded', processes: [], situations: [], expedientes: [] }
  });
  const base = {
    processes: [{ id: `pje:pje-teste:${CNJ}`, number: CNJ, lastMovement: 'Andamento novo', lastMovementAt: '2026-12-20', sourcePortalId: 'pje-teste' }],
    tasks: [], contacts: [], intimations: []
  };
  let result = mergePjeInventoryIntoState(structuredClone(base), inventory('Antigo', '01/12/2026'));
  assert.equal(result.state.processes[0].lastMovement, 'Andamento novo');
  assert.equal(result.state.processes[0].lastMovementAt, '2026-12-20');
  result = mergePjeInventoryIntoState(structuredClone(result.state), inventory('', ''));
  assert.equal(result.state.processes[0].lastMovement, 'Andamento novo');
  assert.equal(result.state.processes[0].lastMovementAt, '2026-12-20');
  result = mergePjeInventoryIntoState(structuredClone(result.state), inventory('Mais novo', '22/12/2026'));
  assert.equal(result.state.processes[0].lastMovement, 'Mais novo');
  assert.equal(result.state.processes[0].lastMovementAt, '2026-12-22');
  result = mergePjeInventoryIntoState(structuredClone(result.state), inventory('Data impossível', '31/02/2026'));
  assert.equal(result.state.processes[0].lastMovement, 'Mais novo');
  assert.equal(result.state.processes[0].lastMovementAt, '2026-12-22');

  const created = mergePjeInventoryIntoState({ processes: [], tasks: [], contacts: [], intimations: [] }, inventory('Sem data válida', '31/02/2026'));
  assert.equal(created.state.processes[0].lastMovementAt, '', 'data 31/02/2026 não é gravada');
  const leap = mergePjeInventoryIntoState({ processes: [], tasks: [], contacts: [], intimations: [] }, inventory('Bissexto', '29/02/2024'));
  assert.equal(leap.state.processes[0].lastMovementAt, '2024-02-29', '29/02/2024 é data válida');
});

test('R59B-04: relatório antigo do eproc não regride eprocReport nem baseline', () => {
  const state = {
    processes: [{
      id: 'p1', number: CNJ, portalId: 'eproc-tjrs-1g', source: 'eproc-tjrs-1g',
      lastEvent: 'Evento novo', lastEventAt: '2026-12-20T10:00:00-03:00',
      lastMovement: 'Evento novo', lastMovementAt: '2026-12-20T10:00:00-03:00',
      eprocReport: { lastEvent: 'Evento novo', lastEventAt: '2026-12-20T10:00:00-03:00', rawLastEventDate: '20/12/2026 10:00:00' }
    }]
  };
  const record = (event, iso, raw) => normalizeReportRecord({ cnj: CNJ_DIGITS, number: CNJ, lastEvent: event, rawLastEventDate: raw, lastEventAt: iso, actionClass: 'Classe', judicialUnit: 'Vara', caseValue: '' }, 'eproc-tjrs-1g');
  mergeEprocReportInventory(state, { portalId: 'eproc-tjrs-1g', portalLabel: 'TJRS 1G', records: [record('Evento antigo', '2026-12-01T10:00:00-03:00', '01/12/2026 10:00:00')], collectedAt: '2026-12-21T10:00:00Z' });
  const proc = state.processes[0];
  assert.equal(proc.lastEvent, 'Evento novo');
  assert.equal(proc.lastEventAt, '2026-12-20T10:00:00-03:00');
  assert.equal(proc.eprocReport.lastEvent, 'Evento novo');
  assert.equal(proc.eprocReport.lastEventAt, '2026-12-20T10:00:00-03:00');
  assert.equal(buildEprocReportBaseline(state.processes, 'eproc-tjrs-1g')[0].lastEventAt, '2026-12-20T10:00:00-03:00');
  mergeEprocReportInventory(state, { portalId: 'eproc-tjrs-1g', portalLabel: 'TJRS 1G', records: [record('Evento mais novo', '2026-12-22T10:00:00-03:00', '22/12/2026 10:00:00')], collectedAt: '2026-12-22T11:00:00Z' });
  assert.equal(proc.eprocReport.lastEvent, 'Evento mais novo', 'relatório mais novo atualiza a fotografia');
  assert.equal(buildEprocReportBaseline(state.processes, 'eproc-tjrs-1g')[0].lastEventAt, '2026-12-22T10:00:00-03:00');
  mergeEprocReportInventory(state, { portalId: 'eproc-tjrs-1g', portalLabel: 'TJRS 1G', records: [{ ...record('Sem data', null, ''), lastEventAt: 'invalid' }], collectedAt: '2026-12-23T10:00:00Z' });
  assert.notEqual(proc.eprocReport.lastEventAt, 'invalid', 'data inválida não entra na fotografia');
});

test('R59B-05: DataJud e DJEN rejeitam datas de calendário impossíveis e preservam válidas/bissexto', async () => {
  const runDatajud = async dataAjuizamento => {
    const target = { events: [], tasks: [], intimations: [], contacts: [], sources: [], processes: [] };
    await collectDatajud({ id: 'datajud-r59c', name: 'DataJud', autoRefreshKey: false, requestSpacingMs: 0, maxAttempts: 1 }, {}, target, {
      apiKey: 'k', sleep: async () => {}, processNumbers: [CNJ],
      fetchImpl: async () => new Response(JSON.stringify({
        _shards: { total: 1, successful: 1, failed: 0 },
        hits: { hits: [{ _source: { numeroProcesso: CNJ_DIGITS, tribunal: 'TJRS', grau: 'G1', nivelSigilo: 0, dataAjuizamento, dataHoraUltimaAtualizacao: '2026-08-17T13:00:00Z' } }] }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    });
    return target.processes[0];
  };
  const invalidMonth = await runDatajud('20241399');
  assert.equal(invalidMonth.filedAt, undefined, '20241399 não vira filedAt');
  const invalidDay = await runDatajud('20250229');
  assert.equal(invalidDay.filedAt, undefined, '29/02/2025 não é bissexto');
  assert.equal((await runDatajud('20240905')).filedAt, '2024-09-05');
  assert.equal((await runDatajud('20240229')).filedAt, '2024-02-29');

  const djenTarget = () => ({ intimations: [], processes: [], contacts: [], tasks: [] });
  const config = { monitoredTerm: { id: 't', name: 'Advogada Teste', registration: 'OAB/RS 000000' } };
  const push = (id, date) => {
    const target = djenTarget();
    const outcome = appendDjenItem({ id, numero_processo: CNJ_DIGITS, numeroprocessocommascara: CNJ, data_disponibilizacao: date, tipoComunicacao: 'Intimação', texto: 'Texto sintético.' }, { name: 'DJEN' }, config, target);
    assert.equal(outcome, 'added');
    return target.intimations[0];
  };
  const invalid = push(9901, '2026-02-31');
  assert.equal(invalid.disponibilizadoEm, '');
  assert.equal(invalid.publishedAt, '');
  const invalidApril = push(9902, '2026-04-31');
  assert.equal(invalidApril.disponibilizadoEm, '');
  assert.notEqual(invalidApril.publishedAt, '2026-04-31');
  const validDjen = push(9903, '2026-08-17');
  assert.equal(validDjen.disponibilizadoEm, '2026-08-17');
  assert.equal(validDjen.publishedAt, '2026-08-18');
  const leapDjen = push(9904, '2024-02-29');
  assert.equal(leapDjen.disponibilizadoEm, '2024-02-29');
  assert.ok(leapDjen.publishedAt);
});

test('R59B-05: planilha rejeita/avisa data com lixo e validateAppState recusa data impossível', async () => {
  const garbage = await parseUploadedSpreadsheet({ filename: 'datas.csv', content: 'Tarefa;Data Limite\nLigar;30/08/2026 lixo' });
  assert.equal(garbage.tasks[0].deadline, '');
  assert.match(garbage.notices.join(' '), /não é uma data válida/);
  const valid = await parseUploadedSpreadsheet({
    filename: 'datas-validas.csv',
    content: [
      'Tarefa;Data Limite',
      'Bissexto;29/02/2024',
      'Hora;17/08/2026 09:30',
      'ISO;2026-09-16T10:00:00Z',
      'Impossivel;31/02/2026'
    ].join('\n')
  });
  assert.deepEqual(valid.tasks.map(task => task.deadline), ['2024-02-29', '2026-08-17', '2026-09-16', '']);

  for (const [collection, record] of [
    ['processes', { id: 'p1', number: CNJ, filedAt: '2024-13-99' }],
    ['processes', { id: 'p2', number: CNJ, lastMovementAt: '2026-02-31' }],
    ['intimations', { id: 'i1', publishedAt: '2026-02-31' }],
    ['intimations', { id: 'i2', disponibilizadoEm: '2024-13-99' }],
    ['contacts', { id: 'c1', name: 'Contato Teste', registeredAt: '2026-02-31' }]
  ]) {
    assert.throws(() => validateAppState(baseState({ [collection]: [record] })), CorruptedStateError, `${collection}: ${JSON.stringify(record)}`);
  }
  assert.doesNotThrow(() => validateAppState(baseState({
    processes: [{ id: 'p-ok', number: CNJ, filedAt: '2024-02-29', lastMovementAt: '2026-09-16T10:00:00-03:00' }],
    intimations: [{ id: 'i-ok', publishedAt: '2026-09-16', disponibilizadoEm: '2026-09-15' }],
    contacts: [{ id: 'c-ok', name: 'Contato Teste', registeredAt: '2026-09-16' }]
  })));
  // Tolerância legada de tarefa/agenda já gravada continua valendo (fora de RECORD_PROBLEM_FINDERS).
  assert.doesNotThrow(() => validateAppState(baseState({ tasks: [{ id: 't-legado', title: 'Antiga', deadline: '2099-02-31' }] })));
});

test('R59B-06: CNJ com 8 dígitos não é mutado na planilha e é recusado no XLS do eproc', async () => {
  const malformed = '12345678-90.2026.8.21.0001';
  const parsed = await parseUploadedSpreadsheet({ filename: 'cnj.csv', content: `Número do Processo;Cliente\n${malformed};Cliente Teste` });
  assert.equal(parsed.processes.length, 1);
  assert.equal(parsed.processes[0].number, malformed, 'número preservado como informado, sem perder o primeiro dígito');
  assert.equal(parsed.processes.some(process => process.number === '2345678-90.2026.8.21.0001'), false, 'primeiro dígito não some');
  assert.match(parsed.notices.join(' '), /CNJ inválido/);
  assert.equal(parsed.processes[0].id.startsWith('proc-import-'), true, 'não é tratado como CNJ válido');

  const valid = await parseUploadedSpreadsheet({ filename: 'cnj-ok.csv', content: `Número do Processo;Cliente\n${CNJ};Cliente Teste` });
  assert.equal(valid.processes[0].number, CNJ);
  assert.equal(valid.processes[0].id.startsWith('proc-'), true);

  const reportBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(reportBook, XLSX.utils.aoa_to_sheet([
    ['Processo', 'Classe', 'Autor', 'Último Evento', 'Data/Hora'],
    [malformed, 'Classe A', 'Autor Teste', 'Mov A', '17/08/2026 10:00:00'],
    [CNJ, 'Classe B', 'Autor Teste', 'Mov B', '17/08/2026 10:00:00']
  ]), 'Dados');
  const reportXls = Buffer.from(XLSX.write(reportBook, { type: 'buffer', bookType: 'biff8' }));
  const report = parseEprocProcessReportXls(reportXls, { portalId: 'tjrs-eproc-1g' });
  assert.equal(report.length, 1);
  assert.equal(report[0].cnj, CNJ_DIGITS);
  assert.equal(report.every(item => item.cnj.length === 20), true);

  const deadlineBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(deadlineBook, XLSX.utils.aoa_to_sheet([
    ['Processo', 'Órgão', 'Partes', 'Classe', 'Assunto', 'Evento e Prazo', 'Envio', 'Início', 'Final'],
    [malformed, '1ª Vara', 'Autor x Réu', 'Classe', 'Assunto', '10 dias', '01/08/2026', '02/08/2026', '20/08/2026'],
    [CNJ, '1ª Vara', 'Autor x Réu', 'Classe', 'Assunto', '10 dias', '01/08/2026', '02/08/2026', '20/08/2026']
  ]), 'Prazos');
  const deadlineXls = Buffer.from(XLSX.write(deadlineBook, { type: 'buffer', bookType: 'biff8' }));
  const deadlines = parseEprocDeadlinesXls(deadlineXls, { portalId: 'tjrs-eproc-1g' });
  assert.equal(deadlines.length, 1);
  assert.equal(deadlines[0].cnj, CNJ_DIGITS);
});

test('R59B-07: DJEN sem count confiável não declara complete:true e mantém o caso com count', async () => {
  const item = index => ({ id: 1000 + index, numero_processo: CNJ_DIGITS, data_disponibilizacao: '2026-08-17', texto: 'Publicação sintética' });
  const portal = { id: 'djen', name: 'DJEN', numeroOab: '000000', ufOab: 'RS', maxPages: 5, requestSpacingMs: 0 };
  const config = { monitoredTerm: { id: 't', name: 'Advogada Teste', registration: 'OAB/RS 000000' } };
  const run = async payloadFor => {
    let calls = 0;
    const result = await collectDjen(portal, config, { intimations: [], processes: [], contacts: [], tasks: [] }, {
      sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify(payloadFor(calls)), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });
    return { result, calls };
  };
  const missing = await run(call => ({ items: call === 1 ? Array.from({ length: 100 }, (_, i) => item(i)) : [item(999)] }));
  assert.equal(missing.calls, 1, 'sem count encerra sem paginar até maxPages');
  assert.equal(missing.result.complete, false, 'sem count nunca declara complete:true');
  const nonNumeric = await run(() => ({ count: 'invalid-count', items: [item(1)] }));
  assert.equal(nonNumeric.calls, 1);
  assert.equal(nonNumeric.result.complete, false);
  const withCount = await run(() => ({ count: 1, items: [item(1)] }));
  assert.equal(withCount.result.complete, true, 'count oficial válido continua completo');
  assert.equal(withCount.result.announced, 1);
  const zero = await run(() => ({ count: 0, items: [] }));
  assert.equal(zero.result.complete, true);
  assert.equal(zero.result.records, 0);
});

test('R59B-08: base64 inválido e texto sem tabela retornam 400; CSV/XLSX válidos e vazio legítimo continuam', async () => {
  await assert.rejects(
    () => parseUploadedSpreadsheet({ filename: 'x.csv', base64: '!!!notbase64' }),
    error => error.statusCode === 400 && error.code === 'SPREADSHEET_INVALID_BASE64' && /base64/.test(error.message)
  );
  await assert.rejects(
    () => parseUploadedSpreadsheet({ filename: 'ok.bin', base64: Buffer.from('texto arbitrário sem tabela').toString('base64') }),
    error => error.statusCode === 400 && error.code === 'SPREADSHEET_MALFORMED' && /tabela/.test(error.message)
  );
  await assert.rejects(
    () => readImportedSpreadsheetJson({ filename: 'x.csv', base64: '!!!notbase64' }),
    error => error.statusCode === 400 && error.code === 'SPREADSHEET_INVALID_BASE64'
  );
  const csv = await parseUploadedSpreadsheet({ filename: 'ok.csv', content: 'Nome;Email\nAna Teste;ana@example.test' });
  assert.equal(csv.totalRows, 1);
  assert.equal(csv.contacts[0].name, 'Ana Teste');
  const emptyCsv = await parseUploadedSpreadsheet({ filename: 'vazia.csv', content: 'Nome;Email\n' });
  assert.equal(emptyCsv.totalRows, 0, 'arquivo válido vazio mantém 0 linhas');
  assert.deepEqual([emptyCsv.contacts, emptyCsv.processes, emptyCsv.tasks], [[], [], []]);
  const emptyXlsxBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(emptyXlsxBook, XLSX.utils.aoa_to_sheet([['Nome', 'Email']]), 'Contatos');
  const emptyXlsx = await parseUploadedSpreadsheet({ filename: 'vazia.xlsx', base64: XLSX.write(emptyXlsxBook, { type: 'base64', bookType: 'xlsx' }) });
  assert.equal(emptyXlsx.totalRows, 0, 'XLSX válido só com cabeçalho mantém 0 linhas');
  const fullBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(fullBook, XLSX.utils.aoa_to_sheet([['Nome', 'Email'], ['Ana Teste', 'ana@example.test']]), 'Contatos');
  const xlsx = await parseUploadedSpreadsheet({ filename: 'ok.xlsx', base64: XLSX.write(fullBook, { type: 'base64', bookType: 'xlsx' }) });
  assert.equal(xlsx.totalRows, 1);
  assert.equal(xlsx.contacts[0].name, 'Ana Teste');
});

test('R59B-09: homônimos sem documento não se fundem por nome; contato compartilhado/documento continua unindo', () => {
  const first = { id: 'c1', name: 'José da Silva', email: 'jose.a@example.test', phone: '51999990001', relatedProcessNumbers: ['A'] };
  const second = { id: 'c2', name: 'José da Silva', email: 'jose.b@example.test', phone: '51999990002', relatedProcessNumbers: ['B'] };
  const homonyms = mergeExternalContacts([first], [second]);
  assert.equal(homonyms.length, 2, 'homônimos sem documento/contato compartilhado permanecem separados');
  const serialized = JSON.stringify(homonyms);
  for (const expected of ['jose.a@example.test', 'jose.b@example.test', '51999990001', '51999990002']) assert.ok(serialized.includes(expected), expected);
  assert.deepEqual(homonyms.map(contact => contact.relatedProcessNumbers).sort(), [['A'], ['B']]);

  const noContact = mergeExternalContacts([{ id: 'n1', name: 'Maria Teste', relatedProcessNumbers: ['A'] }], [{ id: 'n2', name: 'Maria Teste', relatedProcessNumbers: ['B'] }]);
  assert.equal(noContact.length, 2, 'nome isolado é sinal fraco e não funde');

  const sameEmail = mergeExternalContacts(
    [{ id: 'e1', name: 'Ana Teste', email: 'ana@example.test', relatedProcessNumbers: ['A'] }],
    [{ id: 'e2', name: 'Ana Teste', email: 'ANA@example.test', relatedProcessNumbers: ['B'] }]
  );
  assert.equal(sameEmail.length, 1, 'nome + e-mail compartilhado sem conflito pode unir');
  assert.deepEqual(sameEmail[0].relatedProcessNumbers.sort(), ['A', 'B']);

  const samePhone = mergeExternalContacts(
    [{ id: 'p1', name: 'Caio Teste', phone: '(51) 99999-0001', relatedProcessNumbers: ['A'] }],
    [{ id: 'p2', name: 'Caio Teste', mobile: '51999990001', relatedProcessNumbers: ['B'] }]
  );
  assert.equal(samePhone.length, 1, 'nome + telefone compartilhado sem conflito pode unir');

  const conflict = mergeExternalContacts(
    [{ id: 'x1', name: 'Bia Teste', email: 'bia@example.test', phone: '51999990001', relatedProcessNumbers: ['A'] }],
    [{ id: 'x2', name: 'Bia Teste', email: 'bia@example.test', phone: '51999990002', relatedProcessNumbers: ['B'] }]
  );
  assert.equal(conflict.length, 2, 'telefone conflitante do segundo não é descartado');
  assert.ok(JSON.stringify(conflict).includes('51999990002'));

  const sameDocument = mergeExternalContacts(
    [{ id: 'd1', name: 'José da Silva', document: '000.000.001-91', relatedProcessNumbers: ['A'] }],
    [{ id: 'd2', name: 'José S.', document: '00000000191', email: 'jose@example.test', relatedProcessNumbers: ['B'] }]
  );
  assert.equal(sameDocument.length, 1, 'documento é sinal forte');
  assert.equal(sameDocument[0].email, 'jose@example.test');

  const sameExternalId = mergeExternalContacts(
    [{ id: 'z1', name: 'Pessoa Teste', externalId: 'datajud:party:1', relatedProcessNumbers: ['A'] }],
    [{ id: 'z2', name: 'Pessoa Teste', externalId: 'datajud:party:1', relatedProcessNumbers: ['B'] }]
  );
  assert.equal(sameExternalId.length, 1);
});

test('REV59C-01: coletor eproc normaliza Distribuição para ISO e estado schema 13 legado converte filedAt BR sem isolar', async () => {
  const rows = await collectSyntheticEprocRows();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].filedAt, '2024-01-05', 'Distribuição DD/MM/AAAA vira ISO no coletor');
  assert.equal(rows[0].lastMovementAt, '2026-09-10');
  assert.equal(rows[1].filedAt, '2024-03-15', 'Distribuição que já está ISO é preservada');
  assert.equal(rows[2].filedAt, null, 'Distribuição inválida não vira data e fica nula');
  assert.doesNotThrow(() => validateAppState(baseState({ processes: rows })), 'processo do coletor passa na validação estrita');

  const legacy = {
    ...baseState({
      schemaVersion: 13,
      dataVersion: 13,
      processes: [
        { id: 'eproc:legado', number: CNJ, filedAt: '05/01/2024', lastMovementAt: '2026-09-10' },
        { id: 'eproc:valido', number: '5009876-54.2024.4.04.7200', filedAt: '2024-02-29', lastMovementAt: '2026-09-12' }
      ]
    })
  };
  const migrated = runStateMigrations(legacy, 'r59d');
  assert.equal(migrated.state.processes.length, 2, 'processo legítimo com filedAt BR não sai do acervo ativo');
  assert.equal(migrated.isolatedRecords.length, 0);
  const converted = migrated.state.processes.find(proc => proc.id === 'eproc:legado');
  assert.equal(converted.filedAt, '2024-01-05');
  assert.equal(converted.legacyFiledAt, '05/01/2024', 'valor original preservado no próprio registro');
  assert.equal(converted.lastMovementAt, '2026-09-10');
  assert.ok(migrated.adjustments.some(item => item.collection === 'processes' && item.id === 'eproc:legado' && item.field === 'filedAt'));
  const valid = migrated.state.processes.find(proc => proc.id === 'eproc:valido');
  assert.equal(valid.filedAt, '2024-02-29', 'estado já em ISO não regride');
  assert.equal(valid.legacyFiledAt, undefined);
  assert.doesNotThrow(() => validateAppState(migrated.state, CURRENT_SCHEMA_VERSION));

  const reopened = runStateMigrations(structuredClone(migrated.state), 'r59d');
  assert.equal(reopened.isolatedRecords.length, 0);
  assert.deepEqual(reopened.state.processes, migrated.state.processes, 'reabrir estado válido não altera processos');
  assert.deepEqual(reopened.adjustments, []);

  for (const filedAt of ['31/02/2026', '2024-13-99']) {
    assert.throws(
      () => validateAppState(baseState({ processes: [{ id: 'eproc:invalido', number: CNJ, filedAt }] })),
      CorruptedStateError,
      `validateAppState deve recusar filedAt=${filedAt}`
    );
    const isolated = runStateMigrations(baseState({
      schemaVersion: 13,
      dataVersion: 13,
      processes: [{ id: 'eproc:invalido', number: CNJ, filedAt }]
    }), 'r59d');
    assert.equal(isolated.state.processes.length, 0, `data realmente inválida (${filedAt}) não é convertida`);
    assert.equal(isolated.isolatedRecords.length, 1);
  }
});

test('REV59C-01: POST /api/state e /api/sync persistem processo eproc legítimo do coletor', async () => {
  const encryptionKey = randomBytes(32).toString('base64');
  const sessionSecret = randomBytes(48).toString('base64url');
  const server = await startTestServer({
    env: {
      AUTH_ENCRYPTION_KEY: encryptionKey,
      AUTH_SESSION_SECRET: sessionSecret,
      BETA_DISABLE_AUTOMATIONS: 'true'
    }
  });
  try {
    const { cookie, authHeaders } = await setupOfficeAdmin(server.baseUrl);
    const seedRes = await postJson(`${server.baseUrl}/api/state`, { state: baseState(), revision: null }, authHeaders);
    assert.equal(seedRes.status, 200);
    const current = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json();
    const rows = await collectSyntheticEprocRows();

    const stateRes = await postJson(`${server.baseUrl}/api/state`, {
      state: { ...current.state, processes: [rows[0]] },
      revision: current.revision
    }, authHeaders);
    assert.equal(stateRes.status, 200, `POST /api/state: ${await stateRes.clone().text()}`);

    const ingestRes = await postJson(`${server.baseUrl}/api/ingest`, {
      processes: [
        rows[1],
        { id: 'eproc:runtime-legado', externalId: 'eproc:runtime-legado', number: '5001111-22.2024.4.04.7300', filedAt: '10/01/2024', lastMovementAt: '2026-09-13', source: 'eproc-teste', client: 'Cliente Teste C' }
      ]
    }, { Authorization: `Bearer ${server.collectorToken}` });
    assert.equal(ingestRes.status, 200);
    const syncRes = await postJson(`${server.baseUrl}/api/sync`, {}, authHeaders);
    assert.equal(syncRes.status, 200);

    const security = new SecurityManager({ dataDirectory: server.dataDirectory, sessionSecret, encryptionKey });
    const envelope = JSON.parse(await readFile(path.join(server.dataDirectory, 'app-state.json'), 'utf8'));
    const officialState = JSON.parse(security.decrypt(envelope.encrypted));
    const byNumber = number => officialState.processes.find(proc => String(proc.number || '').replace(/\D/g, '') === number.replace(/\D/g, ''));
    const savedA = byNumber(CNJ);
    const savedB = byNumber('5009876-54.2024.4.04.7200');
    const savedC = byNumber('5001111-22.2024.4.04.7300');
    assert.equal(savedA?.filedAt, '2024-01-05', 'POST /api/state persiste o processo do coletor');
    assert.equal(savedB?.filedAt, '2024-03-15', '/api/sync persiste o processo do agente');
    assert.equal(savedC?.filedAt, '2024-01-10', 'runtime legado com filedAt BR é convertido no /api/sync');
  } finally {
    await server.stop();
  }
});

test('REV59C-02: criação de processo no relatório eproc usa datas saneadas', () => {
  const state = { processes: [] };
  const record = normalizeReportRecord({
    cnj: CNJ_DIGITS,
    number: CNJ,
    lastEvent: 'Evento sintético',
    lastEventAt: 'invalid',
    actionClass: 'Classe Teste',
    judicialUnit: 'Vara Teste',
    caseValue: ''
  }, 'eproc-teste');
  mergeEprocReportInventory(state, { portalId: 'eproc-teste', portalLabel: 'TJRS Teste', records: [record], collectedAt: '2026-12-21T10:00:00Z' });
  const created = state.processes[0];
  assert.equal(created.eprocReport.lastEventAt, null);
  assert.equal(created.lastEventAt, null);
  assert.equal(created.lastMovementAt, null);
  assert.doesNotThrow(() => validateAppState(baseState({ processes: state.processes })));

  const calendarState = { processes: [] };
  const calendarRecord = normalizeReportRecord({
    cnj: '50011112220244047300',
    number: '5001111-22.2024.4.04.7300',
    lastEvent: 'Evento sintético',
    lastEventAt: '2026-02-31',
    actionClass: 'Classe Teste',
    judicialUnit: 'Vara Teste',
    caseValue: ''
  }, 'eproc-teste');
  mergeEprocReportInventory(calendarState, { portalId: 'eproc-teste', portalLabel: 'TJRS Teste', records: [calendarRecord], collectedAt: '2026-12-21T10:00:00Z' });
  assert.equal(calendarState.processes[0].lastEventAt, null, 'data impossível não entra no processo novo');
  assert.equal(calendarState.processes[0].lastMovementAt, null);
  assert.equal(calendarState.processes[0].eprocReport.lastEventAt, null);
  assert.doesNotThrow(() => validateAppState(baseState({ processes: calendarState.processes })));
});

test('REV59C-03: planilha avisa CNJ com prefixo curto e XLS do eproc recusa a linha', async () => {
  const short = '123456-90.2026.8.21.0001';
  const parsed = await parseUploadedSpreadsheet({ filename: 'cnj-curto.csv', content: `Número do Processo;Cliente\n${short};Cliente Teste` });
  assert.equal(parsed.processes.length, 1);
  assert.equal(parsed.processes[0].number, short, 'número preservado sem mutação');
  assert.equal(parsed.processes[0].id.startsWith('proc-import-'), true, 'não é tratado como CNJ válido');
  assert.match(parsed.notices.join(' '), /CNJ inválido/);

  const valid = await parseUploadedSpreadsheet({
    filename: 'cnj-ok.csv',
    content: `Número do Processo;Cliente\n${CNJ};Cliente Teste\n${CNJ_DIGITS};Cliente Teste Dois`
  });
  assert.equal(valid.processes.length, 2);
  assert.equal(valid.processes[0].number, CNJ, 'CNJ formal válido não quebra');
  assert.equal(valid.processes[1].number, CNJ_DIGITS, '20 dígitos crus continuam aceitos');
  assert.doesNotMatch(valid.notices.join(' '), /CNJ inválido/);

  const long = '12345678-90.2026.8.21.0001';
  const reportBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(reportBook, XLSX.utils.aoa_to_sheet([
    ['Processo', 'Classe', 'Autor', 'Último Evento', 'Data/Hora'],
    [short, 'Classe A', 'Autor Teste', 'Mov A', '17/08/2026 10:00:00'],
    [long, 'Classe B', 'Autor Teste', 'Mov B', '17/08/2026 10:00:00'],
    [CNJ, 'Classe C', 'Autor Teste', 'Mov C', '17/08/2026 10:00:00']
  ]), 'Dados');
  const report = parseEprocProcessReportXls(Buffer.from(XLSX.write(reportBook, { type: 'buffer', bookType: 'biff8' })), { portalId: 'eproc-teste' });
  assert.equal(report.length, 1);
  assert.equal(report[0].cnj, CNJ_DIGITS);

  const deadlineBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(deadlineBook, XLSX.utils.aoa_to_sheet([
    ['Processo', 'Órgão', 'Partes', 'Classe', 'Assunto', 'Evento e Prazo', 'Envio', 'Início', 'Final'],
    [short, '1ª Vara', 'Autor x Réu', 'Classe', 'Assunto', '10 dias', '01/08/2026', '02/08/2026', '20/08/2026'],
    [long, '1ª Vara', 'Autor x Réu', 'Classe', 'Assunto', '10 dias', '01/08/2026', '02/08/2026', '20/08/2026'],
    [CNJ, '1ª Vara', 'Autor x Réu', 'Classe', 'Assunto', '10 dias', '01/08/2026', '02/08/2026', '20/08/2026']
  ]), 'Prazos');
  const deadlines = parseEprocDeadlinesXls(Buffer.from(XLSX.write(deadlineBook, { type: 'buffer', bookType: 'biff8' })), { portalId: 'eproc-teste' });
  assert.equal(deadlines.length, 1);
  assert.equal(deadlines[0].cnj, CNJ_DIGITS);
});
