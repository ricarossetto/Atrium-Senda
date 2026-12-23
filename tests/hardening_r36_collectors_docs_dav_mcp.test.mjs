/**
 * Rodada 36B — Suíte Dedicada de Hardening: Coletores Judiciais, Documentos/OCR/PDF, DAV, MCP e OAuth
 *
 * Cobre todos os 17 achados comprovados na Rodada 36A (0 P0 · 8 P1 · 5 P2 · 4 P3).
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as xlsxModule from 'xlsx';

import { handleJudicialRoute } from '../lib/http/judicial-routes.mjs';
import { EprocSyncScheduler } from '../lib/judicial/eproc/scheduler/sync-scheduler.mjs';
import { parseEprocDeadlinesXls } from '../lib/judicial/eproc/importers/spreadsheet-importer.mjs';
import { parseEprocMovements } from '../lib/judicial/eproc/parsers/movement-parser.mjs';
import { mergeEprocReportInventory } from '../lib/judicial/eproc/sync/report-sync.mjs';
import { parseEprocDeadlines } from '../lib/judicial/eproc/parsers/panel-parser.mjs';
import { extractEprocAccessKey, parseEprocCaseDetails } from '../lib/judicial/eproc/parsers/case-parser.mjs';
import { createOmniHttpHandler } from '../lib/judicial/omni/http-routes.mjs';
import { CanonicalNormalizer } from '../lib/judicial/omni/normalizer.mjs';
import { computeMovementDiff } from '../lib/judicial/omni/diff-engine.mjs';
import { CHALLENGE_STATUS, computeCnjCheckDigits, formatCnj } from '../lib/judicial/omni/contracts.mjs';
import { DjenAdapter } from '../lib/judicial/omni/adapters/djen-adapter.mjs';
import { collectDatajud } from '../collector/adapters/datajud.mjs';
import { auditLegacyHtmSheet } from '../lib/calc/civel-htm-import.mjs';
import { CnisOcrError, createCnisOcr } from '../lib/calc/cnis-ocr.mjs';
import { createCalcHttpHandler } from '../lib/http/calc-routes.mjs';
import { renderCalcReportPdf } from '../lib/calc/pdf/calc-report.mjs';
import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { createTjrsSidecarHttpHandler } from '../lib/http/tjrs-sidecar-routes.mjs';
import { createLegalIntelligenceService } from '../lib/legal-intelligence/index.mjs';
import { createLegalIntelligenceHttpHandler } from '../lib/http/legal-intelligence-routes.mjs';
import { DavIntegrationService } from '../lib/dav/dav-integration-service.mjs';
import { SecurityManager } from '../lib/security.mjs';
import { createGoogleCalendarService } from '../lib/calendar-sync/google-calendar-service.mjs';
import { handleGoogleCalendarRoute } from '../lib/http/google-calendar-routes.mjs';

const XLSX = xlsxModule.default || xlsxModule;

function mockRes() {
  const state = { status: null, headers: {}, body: null };
  return {
    state,
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = headers;
    },
    end(payload) {
      state.body = payload;
    }
  };
}

function makeJsonResponder() {
  return (res, status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(payload);
  };
}

async function makeSecurity(dir) {
  const security = new SecurityManager({
    dataDirectory: dir,
    sessionSecret: randomBytes(32).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64'),
    secureCookies: false
  });
  await security.init();
  return security;
}

function validTjrsCnj(seq = '5000001') {
  const check = computeCnjCheckDigits(`${seq}20268210001`);
  const digits = `${seq}${check}20268210001`;
  return { digits, formatted: formatCnj(digits) };
}

// PDF mínimo válido (1 página em branco sem texto) para acionar o fluxo OCR em analisarPdfCnis
const BLANK_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 100 100]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000052 00000 n \n0000000101 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n163\n%%EOF\n',
  'latin1'
);

// ============================================================================
// LOTE 1 — R36A-P1-01 e R36A-P1-02
// ============================================================================

test('R36A-P1-01: GET /api/integrations/eproc/status projeta status.activeJob por sessão sem vazar certificado particular alheio', async () => {
  const viewerSession = { id: 'user-colleague', role: 'collaborator', workspaceId: 'ws-r36' };
  const rawActiveJob = {
    active: true,
    job: {
      id: 'sync-test-1',
      state: 'RUNNING',
      overall: {
        currentProfile: {
          scope: 'private',
          identityId: 'id-priv-1',
          holderUserId: 'user-owner',
          label: 'Certificado Particular Dra. Teste'
        }
      },
      identityRuns: [
        {
          identityId: 'id-priv-1',
          scope: 'private',
          holderUserId: 'user-owner',
          label: 'Certificado Particular Dra. Teste',
          action: 'Coletando processos sigilosos',
          counts: { processes: 12 },
          error: 'Falha privada de TOTP'
        }
      ],
      portals: []
    }
  };

  const ctx = {
    assertAuthenticated: () => viewerSession,
    currentWorkspaceId: () => 'ws-r36',
    security: { hasOfficePermission: () => false },
    judicialOrchestratorForCurrentWorkspace: async () => ({
      getEprocIntegrationsStatus: async () => ({ ok: true, activeJob: structuredClone(rawActiveJob), portals: [] })
    }),
    json: makeJsonResponder()
  };

  const res = mockRes();
  await handleJudicialRoute(ctx, { method: 'GET' }, res, new URL('http://127.0.0.1/api/integrations/eproc/status'));
  assert.equal(res.state.status, 200);
  const serialized = JSON.stringify(res.state.body);
  assert.equal(serialized.includes('user-owner'), false, 'holderUserId privado não pode vazar em activeJob');
  assert.equal(serialized.includes('Certificado Particular Dra. Teste'), false, 'label privado de colega não pode vazar');
  assert.equal(serialized.includes('Falha privada de TOTP'), false, 'erro privado de colega não pode vazar');
  assert.equal(res.state.body.activeJob.job.overall.currentProfile.masked, true);
  assert.equal(res.state.body.activeJob.job.identityRuns.length, 0, 'collaborator sem office.manage não deve enxergar run privado alheio');
});

test('R36A-P1-02: join de job ativo higieniza telemetria, POST /eproc/sync projeta job e SQLite isola slots por workspaceId', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'senda-r36b-sched-'));
  let scheduler;
  let inspectDb;
  try {
    let releasePipeline;
    const gate = new Promise(resolve => { releasePipeline = resolve; });
    const orchestrator = {
      credentialManager: { getPublicStatus: async () => ({ certificate: { summary: { holder: 'Escritório Teste' } } }) },
      syncPortal: async () => {
        await gate;
        return { ok: true, counts: { processes: 1 } };
      }
    };

    scheduler = new EprocSyncScheduler({ orchestrator, dataDirectory: dir, logger: { info() {}, warn() {}, error() {} } });
    const first = await scheduler.requestSync({ workspaceId: 'ws-alpha', trigger: 'scheduled', portals: ['tjrs-eproc-1g'] });
    assert.equal(first.ok, true);

    // Injeta dados sensíveis e identidade privada no job ativo em memória
    const liveJob = scheduler.activeJobs.get('ws-alpha');
    liveJob.identityRuns = [
      {
        identityId: 'priv-99',
        scope: 'private',
        holderUserId: 'user-other',
        label: 'Certificado Privado Colega',
        error: 'CPF 123.456.789-01 com PHPSESSID=secret999xyz',
        counts: { processes: 3 }
      }
    ];

    // Join sem waitForCompletion deve higienizar telemetria e remover completionPromise
    const joined = await scheduler.requestSync({ workspaceId: 'ws-alpha', trigger: 'manual', portals: ['tjrs-eproc-1g'] });
    assert.equal(joined.joinedExisting, true);
    assert.equal('completionPromise' in joined.job, false, 'completionPromise não pode vazar no retorno');
    const joinedJson = JSON.stringify(joined.job);
    assert.equal(joinedJson.includes('123.456.789-01'), false, 'CPF bruto não pode vazar no join');
    assert.equal(joinedJson.includes('secret999xyz'), false, 'PHPSESSID bruto não pode vazar no join');

    // POST /api/integrations/eproc/sync deve projetar result.job pela sessão
    const adminSession = { id: 'admin-1', role: 'admin', workspaceId: 'ws-alpha' };
    const ctx = {
      assertAdmin: () => adminSession,
      currentWorkspaceId: () => 'ws-alpha',
      factoryResetWorkspaces: new Set(),
      readJson: async () => ({ portals: ['tjrs-eproc-1g'] }),
      security: { hasOfficePermission: () => true },
      judicialOrchestratorForCurrentWorkspace: async () => ({
        requestEprocSync: args => scheduler.requestSync(args)
      }),
      json: makeJsonResponder()
    };
    const res = mockRes();
    await handleJudicialRoute(ctx, { method: 'POST' }, res, new URL('http://127.0.0.1/api/integrations/eproc/sync'));
    assert.equal(res.state.status, 200);
    const httpJson = JSON.stringify(res.state.body.job);
    assert.equal(httpJson.includes('user-other'), false, 'holderUserId não pode vazar em POST /eproc/sync');
    assert.equal(httpJson.includes('Certificado Privado Colega'), false, 'label privado deve ser mascarado para outro usuário');
    assert.equal(res.state.body.job.identityRuns[0].masked, true);

    // Slot agendado no SQLite deve estar gravado sob workspace_id = 'ws-alpha' (nunca 'default')
    inspectDb = new DatabaseSync(path.join(dir, 'eproc-sync-slots.sqlite'));
    const rows = inspectDb.prepare('SELECT workspace_id, slot_key FROM eproc_sync_slots').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].workspace_id, 'ws-alpha');

    releasePipeline();
    await liveJob.completionPromise;
  } finally {
    if (inspectDb) inspectDb.close();
    if (scheduler?.sqliteDb) scheduler.sqliteDb.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// LOTE 2 — R36A-P1-03, R36A-P1-04, R36A-P2-01, R36A-P2-02, R36A-P2-03, R36A-P2-05
// ============================================================================

test('R36A-P1-03: parseEprocDeadlinesXls não captura "15" de "15 dias" como sourceRecordId e evita colisão de fingerprint', () => {
  const wb = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Processo', 'Órgão Julgador', 'Partes', 'Evento e Prazo', 'Data Inicial', 'Data Final'],
    ['5000001-11.2026.8.21.0001', '1ª Vara Cível', 'Autor Teste x Réu Teste', 'Intimação para réplica - 15 dias', '01/12/2026 00:00:00', '16/12/2026 23:59:59'],
    ['5000001-11.2026.8.21.0001', '1ª Vara Cível', 'Autor Teste x Réu Teste', 'Intimação para contrarrazões - 15 dias', '01/12/2026 00:00:00', '16/12/2026 23:59:59'],
    ['5000001-11.2026.8.21.0001', '1ª Vara Cível', 'Autor Teste x Réu Teste', 'Intimação - 15 dias', '01/12/2026 00:00:00', '16/12/2026 23:59:59'],
    ['5000001-11.2026.8.21.0001', '1ª Vara Cível', 'Autor Teste x Réu Teste', 'Evento 42 - 15 dias', '01/12/2026 00:00:00', '16/12/2026 23:59:59']
  ]);
  XLSX.utils.book_append_sheet(wb, sheet, 'Prazos');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' });

  const deadlines = parseEprocDeadlinesXls(buf, { portalId: 'tjrs-eproc-1g' });
  assert.equal(deadlines.length, 4);
  assert.equal(deadlines[0].sourceRecordId, null);
  assert.equal(deadlines[1].sourceRecordId, null);
  assert.equal(deadlines[2].sourceRecordId, null);
  assert.notEqual(deadlines[0].fingerprint, deadlines[1].fingerprint, 'Prazos distintos de 15 dias não podem colidir no fingerprint');
  assert.equal(deadlines[3].sourceRecordId, '42', 'Prefixo explícito "Evento 42" deve continuar sendo capturado');
});

test('R36A-P1-04: parseEprocMovements grava offset BRT (-03:00) preservando dia civil entre 00:00 e 02:59', () => {
  const html = `
    <table id="tblEventos">
      <tr><th>Evento</th><th>Data/Hora</th><th>Descrição</th></tr>
      <tr><td>10</td><td>23/12/2026 01:30:00</td><td>Juntada de Petição</td></tr>
    </table>
  `;
  const movs = parseEprocMovements(html);
  assert.equal(movs.length, 1);
  assert.equal(movs[0].occurredAt, '2026-12-23T01:30:00-03:00');
  const dayBr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(movs[0].occurredAt));
  assert.equal(dayBr, '2026-12-23');
});

test('R36A-P2-01: mergeEprocReportInventory compara timestamps via Date.parse e não sobrescreve com lastEventAt nulo', () => {
  const state = {
    processes: [
      {
        id: 'proc-1',
        number: '5000001-11.2026.8.21.0001',
        portalId: 'tjrs-eproc-1g',
        lastEvent: 'Despacho anterior',
        lastEventAt: '2026-12-23T12:00:00Z',
        lastMovement: 'Despacho anterior',
        lastMovementAt: '2026-12-23T12:00:00Z'
      }
    ]
  };

  // 10:00 BRT = 13:00Z > 12:00Z -> deve atualizar
  mergeEprocReportInventory(state, {
    portalId: 'tjrs-eproc-1g',
    collectedAt: '2026-12-23T14:00:00Z',
    records: [
      {
        number: '5000001-11.2026.8.21.0001',
        cnj: '50000011120268210001',
        lastEvent: 'Sentença mais recente',
        lastEventAt: '2026-12-23T10:00:00-03:00'
      }
    ]
  });
  assert.equal(state.processes[0].lastEvent, 'Sentença mais recente');
  assert.equal(state.processes[0].lastEventAt, '2026-12-23T10:00:00-03:00');

  // lastEventAt nulo não pode sobrescrever lastEvent existente
  mergeEprocReportInventory(state, {
    portalId: 'tjrs-eproc-1g',
    collectedAt: '2026-12-23T15:00:00Z',
    records: [
      {
        number: '5000001-11.2026.8.21.0001',
        cnj: '50000011120268210001',
        lastEvent: 'Texto sem data',
        lastEventAt: null
      }
    ]
  });
  assert.equal(state.processes[0].lastEvent, 'Sentença mais recente');
  assert.equal(state.processes[0].lastMovement, 'Sentença mais recente');
});

test('R36A-P2-02: Omni http-routes deduplica occurredAt/date, propaga isSecret -> secrecy e bloqueia intern/secretary em preview e discover/oab', async () => {
  const { formatted: cnj, digits: cnjDigits } = validTjrsCnj('5000001');
  let currentActor = { id: 'u-intern', role: 'intern', workspaceId: 'ws-1' };
  let savedState = null;
  const hub = {
    isKnownCourt: () => true,
    discoverByOab: async () => ({ success: true, cnjs: [] }),
    syncProcess: async () => ({
      source: 'DATAJUD',
      diff: { newMovements: [], changedMovements: [] },
      canonical: {
        cnj: cnjDigits,
        metadata: { court: 'TJRS', isSecret: true },
        parties: [],
        movements: [{ date: '2026-12-23T13:00:00.000Z', description: 'Despacho inicial' }]
      }
    })
  };
  const handler = createOmniHttpHandler({
    hub,
    assertAuthenticated: () => currentActor,
    readJson: async (req) => req._body,
    readStateEnvelope: async () => ({
      revision: 1,
      state: {
        processes: [{
          id: 'p1',
          number: cnj,
          movements: [{ occurredAt: '2026-12-23T10:00:00-03:00', description: 'Despacho inicial' }]
        }]
      }
    }),
    saveState: async (next) => { savedState = next; return { revision: 2 }; },
    json: makeJsonResponder()
  });

  // 1. intern bloqueado em preview e discover/oab (403)
  await assert.rejects(
    () => handler({ method: 'POST', _body: { processNumber: cnj } }, mockRes(), new URL('http://127.0.0.1/api/integrations/omni/processes/preview')),
    err => err.statusCode === 403
  );
  await assert.rejects(
    () => handler({ method: 'POST', _body: { oab: '123456', uf: 'RS' } }, mockRes(), new URL('http://127.0.0.1/api/integrations/omni/discover/oab')),
    err => err.statusCode === 403
  );

  // 2. secretary bloqueado em preview (403)
  currentActor = { id: 'u-sec', role: 'secretary', workspaceId: 'ws-1' };
  await assert.rejects(
    () => handler({ method: 'POST', _body: { processNumber: cnj } }, mockRes(), new URL('http://127.0.0.1/api/integrations/omni/processes/preview')),
    err => err.statusCode === 403
  );

  // 3. advogado sincroniza: dedup entre occurredAt (-03:00) e date (Z) + isSecret -> secrecy = true
  currentActor = { id: 'u-adv', role: 'collaborator', workspaceId: 'ws-1' };
  const res = mockRes();
  await handler(
    { method: 'POST', _body: { processNumber: cnj, processId: 'p1', revision: 1 } },
    res,
    new URL('http://127.0.0.1/api/integrations/omni/processes/sync')
  );
  assert.equal(res.state.status, 200);
  assert.equal(savedState.processes[0].movements.length, 1, 'Movimentação equivalente em occurredAt/date não pode duplicar');
  assert.equal(savedState.processes[0].secrecy, true, 'isSecret=true deve propagar para updated.secrecy');
});

test('R36A-P2-03: DataJud prepend sem falsos changedMovements, panel-parser sem deadline fabricado e case-parser O(n) sem falso positivo de prosa', () => {
  // 1. Omni normalizer + diff-engine com prepend
  const norm = new CanonicalNormalizer();
  const baseHit = {
    numeroProcesso: '50000011120268210001',
    movimentos: [
      { dataHora: '2026-12-20T10:00:00.000Z', nome: 'Despacho', codigo: 11009 },
      { dataHora: '2026-12-10T10:00:00.000Z', nome: 'Distribuição', codigo: 26 }
    ]
  };
  const updatedHit = {
    numeroProcesso: '50000011120268210001',
    movimentos: [
      { dataHora: '2026-12-23T10:00:00.000Z', nome: 'Sentença', codigo: 193 },
      ...baseHit.movimentos
    ]
  };
  const prev = norm.normalizeDataJud(baseHit);
  const curr = norm.normalizeDataJud(updatedHit);
  const diff = computeMovementDiff(prev.movements, curr.movements);
  assert.equal(diff.newMovements.length, 1);
  assert.equal(diff.unchangedMovements.length, 2);
  assert.equal(diff.changedMovements.length, 0);

  // 2. panel-parser com única data não fabrica deadlineAt
  const singleDateRow = `
    <table>
      <tr>
        <td>5000001-11.2026.8.21.0001</td>
        <td>Procedimento Comum</td>
        <td>Cível</td>
        <td>Cobrança</td>
        <td>Intimação eletrônica</td>
        <td>23/12/2026</td>
      </tr>
    </table>
  `;
  const parsed = parseEprocDeadlines(singleDateRow);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].sentAt, '23/12/2026');
  assert.equal(parsed[0].deadlineAt, '', 'Linha com única data não pode fabricar deadlineAt === sentAt');

  // 3. case-parser O(n) em Valor da Causa + sem falso positivo em prosa "chave especial"
  const padding = ' '.repeat(16_000);
  const redosHtml = `<div>Valor da Causa:${padding}<span>Sem número aqui</span></div><p>A chave especial de leitura não é credencial.</p>`;
  const t0 = performance.now();
  const details = parseEprocCaseDetails(redosHtml);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `parseEprocCaseDetails deve ser linear O(n), levou ${elapsed.toFixed(1)} ms`);
  assert.equal(details.accessKey, '', '"chave especial" não pode virar accessKey="special"');
  assert.equal(extractEprocAccessKey('<p>A chave especial do contrato</p>'), '');
  assert.equal(extractEprocAccessKey('<div>Chave de acesso: 778899001122</div>'), '778899001122');
});

test('R36A-P2-05: DjenAdapter separa CloudFront 403 GeoIP de HUMAN_ACTION_REQUIRED e DataJud limita autoRefreshKey a 1 tentativa com diagnóstico claro', async () => {
  // 1. DjenAdapter GeoIP CloudFront 403
  const adapter = new DjenAdapter({
    fetch: async () => ({
      ok: false,
      status: 403,
      headers: new Headers({ server: 'CloudFront', 'x-cache': 'Error from cloudfront' })
    })
  });
  await assert.rejects(
    () => adapter.queryPublications({ oab: '000000', uf: 'RS' }),
    err => err.statusCode === 403 && err.challengeStatus === CHALLENGE_STATUS.GEO_BLOCKED && err.geoBlocked === true
  );

  // 2. DataJud 401 + falha/timeout na wiki tenta refresh no máximo 1 vez e orienta DATAJUD_API_KEY
  let wikiCalls = 0;
  const result = await collectDatajud(
    { id: 'datajud', name: 'DataJud', autoRefreshKey: true, requestSpacingMs: 0, keyRefreshTimeoutMs: 1000 },
    {},
    {},
    {
      processNumbers: ['5000001-11.2026.8.21.0001', '5000002-93.2026.8.21.0001'],
      sleep: async () => {},
      fetchImpl: async (url) => {
        const str = String(url);
        if (str.includes('datajud-wiki.cnj.jus.br')) {
          wikiCalls += 1;
          throw new Error('TimeoutError');
        }
        return { ok: false, status: 401, headers: new Headers() };
      }
    }
  );
  assert.equal(wikiCalls, 1, 'autoRefreshKey deve ser tentado no máximo 1 vez por execução');
  assert.equal(result.authRejected, true);
  assert.equal(result.keyRefreshFailed, true);
  assert.match(result.authDiagnostic, /DATAJUD_API_KEY/);
  assert.match(result.authDiagnostic, /wiki CNJ falhou/i);
});

// ============================================================================
// LOTE 3 — R36A-P1-05, R36A-P1-06, R36A-P3-01, R36A-P3-04
// ============================================================================

test('R36A-P1-05: auditLegacyHtmSheet remove meta refresh com entidades HTML e frameset/frame', () => {
  const maliciousHtml = `
    <html>
      <head>
        <meta http-equiv="&#x72;efresh" content="0;url=javascript:alert(1)">
        <meta http-equiv="&#114;&#101;fresh" content="0;url=https://evil.example.test">
      </head>
      <frameset><frame src="https://evil.example.test/phish"></frameset>
      <body><table><tr><td>01/2025</td><td>1.000,00</td></tr></table></body>
    </html>
  `;
  const result = auditLegacyHtmSheet(maliciousHtml);
  const repaired = String(result.repairedHtml || '');
  assert.equal(/http-equiv/i.test(repaired), false, 'meta refresh com entidade HTML deve ser removido');
  assert.equal(/<frameset\b/i.test(repaired), false, 'frameset deve ser removido');
  assert.equal(/<frame\b/i.test(repaired), false, 'frame deve ser removido');
});

test('R36A-P1-06: cnis-ocr aplica ordenação numérica, teto de bytes PNG e calc-routes protege OCR com withDocumentProcessingSlot', async () => {
  // 1. Ordenação numérica (pagina-2 antes de pagina-10)
  const ocrOrder = [];
  const ocr = createCnisOcr({
    execFileImpl: async (cmd, args) => {
      if (cmd === 'pdftoppm') {
        const prefix = args[args.length - 1];
        await fs.writeFile(`${prefix}-10.png`, Buffer.alloc(16, 1));
        await fs.writeFile(`${prefix}-2.png`, Buffer.alloc(16, 1));
        await fs.writeFile(`${prefix}-1.png`, Buffer.alloc(16, 1));
        return { stdout: '' };
      }
      if (cmd === 'tesseract') {
        const base = path.basename(args[0]);
        ocrOrder.push(base);
        return { stdout: `texto-${base}` };
      }
      return { stdout: '' };
    }
  });
  const res = await ocr.reconhecer(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
  assert.deepEqual(ocrOrder, ['pagina-1.png', 'pagina-2.png', 'pagina-10.png']);
  assert.equal(res.dpi, 150);

  // 2. Teto de tamanho de PNG por página
  const ocrCap = createCnisOcr({
    maxPaginaBytes: 1024,
    execFileImpl: async (cmd, args) => {
      if (cmd === 'pdftoppm') {
        const prefix = args[args.length - 1];
        await fs.writeFile(`${prefix}-1.png`, Buffer.alloc(2048, 1));
        return { stdout: '' };
      }
      return { stdout: '' };
    }
  });
  await assert.rejects(() => ocrCap.reconhecer(new Uint8Array([1, 2, 3])), CnisOcrError);

  // 3. calc-routes envolve OCR em withDocumentProcessingSlot
  let slotCalledWithWorkspace = null;
  const handler = createCalcHttpHandler({
    source: { rows: () => [], taxaLegalRates: () => [] },
    assertAuthenticated: () => ({ id: 'u1', role: 'admin', workspaceId: 'ws-cnis' }),
    readJson: async () => ({ filename: 'extrato.pdf', base64: BLANK_PDF_BYTES.toString('base64'), ocr: true }),
    json: makeJsonResponder(),
    ocr: {
      disponivel: async () => true,
      reconhecer: async () => ({ texto: '01/2020 2.500,00', paginas: 1, idioma: 'por', dpi: 150, avisos: [] })
    },
    withDocumentProcessingSlot: async (wsId, fn) => {
      slotCalledWithWorkspace = wsId;
      throw Object.assign(new Error('Limite de concorrência OCR'), { statusCode: 429 });
    }
  });
  await assert.rejects(
    () => handler({ method: 'POST', socket: { remoteAddress: '127.0.0.1' } }, mockRes(), new URL('http://127.0.0.1/api/calc/cnis/parse')),
    err => err.statusCode === 429
  );
  assert.equal(slotCalledWithWorkspace, 'ws-cnis');

  // 4. Verificação estrutural de saveAiAttachment usando withDocumentProcessingSlot em server.mjs
  const serverSrc = await fs.readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(serverSrc, /async function saveAiAttachment[\s\S]{0,900}withDocumentProcessingSlot\(/);
});

test('R36A-P3-01: renderCalcReportPdf limita tabela de vínculos em MAX_DETAIL_ROWS e parseCnisPlanilha impõe teto de células', () => {
  // 1. renderCalcReportPdf com 600 vínculos deve truncar em 480 e incluir nota
  const vinculos = Array.from({ length: 600 }, (_, i) => ({
    empresa: `Empresa Sintética ${i + 1}`,
    inicio: '2010-01-01',
    fim: '2010-01-31',
    fator: '1.00',
    diasEfetivos: 30,
    concomitante: false
  }));
  const { bytes: pdf } = renderCalcReportPdf({
    aba: 'previdenciario',
    tempoResultado: {
      tempo: {
        total: { anos: 10, meses: 0, dias: 0 },
        carenciaMeses: 120,
        totalDiasEfetivos: 3650,
        vinculos
      }
    }
  });
  const pdfText = Buffer.from(pdf).toString('latin1');
  assert.match(pdfText, /480 de 600/);
  assert.equal(pdfText.includes('Empresa Sintética 599'), false);

  // 2. parseCnisPlanilha rejeita planilha com >250.000 células
  const wideRow = new Array(260).fill('x').join(';');
  const csvRows = ['competencia;remuneracao', ...new Array(1000).fill(wideRow)].join('\n');
  assert.throws(
    () => parseCnisPlanilha({ content: csvRows }),
    err => /células|caracteres/i.test(err.message)
  );
});

test('R36A-P3-04: /api/legal-intelligence/status em SENDA_BASIC_ALLOWED_STATUS_GET_PATHS e download-autos aplica cota 413', async () => {
  const serverSrc = await fs.readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(serverSrc, /SENDA_BASIC_ALLOWED_STATUS_GET_PATHS\s*=\s*new Set\(\[[\s\S]*?'\/api\/legal-intelligence\/status'/);

  const prevQuota = process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES;
  process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES = '100';
  let putCalls = 0;
  const { formatted: cnj } = validTjrsCnj('5000002');
  try {
    const handler = createTjrsSidecarHttpHandler({
      client: { health: async () => ({}), getProcess: async () => null },
      assertAuthenticated: () => ({ id: 'u1', role: 'admin', workspaceId: 'ws-quota' }),
      readJson: async () => ({ processId: 'p1', processNumber: cnj, revision: 1 }),
      readStateEnvelope: async () => ({
        revision: 1,
        state: {
          processes: [{
            id: 'p1',
            number: cnj,
            client: 'Cliente Teste',
            movements: [{ date: '2026-12-23', description: 'Despacho sintético' }]
          }],
          documents: [{ id: 'd0', size: 95 }]
        }
      }),
      saveState: async () => ({ revision: 2 }),
      documentStorage: { put: async () => { putCalls += 1; } },
      json: makeJsonResponder()
    });
    await assert.rejects(
      () => handler({ method: 'POST' }, mockRes(), new URL('http://127.0.0.1/api/integrations/tjrs-sidecar/processes/download-autos')),
      err => err.statusCode === 413
    );
    assert.equal(putCalls, 0, 'Nenhum blob deve ser gravado quando a cota documental é excedida');
  } finally {
    if (prevQuota === undefined) delete process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES;
    else process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES = prevQuota;
  }
});

// ============================================================================
// LOTE 4 — R36A-P1-07, R36A-P1-08, R36A-P2-04, R36A-P3-02, R36A-P3-03
// ============================================================================

test('R36A-P1-07: legal-intelligence/research rejeita tools não-array (400) e aplica LEGAL_MCP_ALLOWED_TOOLS no provedor único', async () => {
  const calledUrls = [];
  const service = await createLegalIntelligenceService({
    rootDir: process.cwd(),
    env: {
      ATRIUM_LEGAL_MCP_ENABLED: 'true',
      ATRIUM_LEGAL_MCP_BASE_URL: 'https://mcp.example.test'
    },
    fetchImpl: async (url) => {
      calledUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ items: [] })
      };
    }
  });

  // 1. Provedor único só pode chamar ferramentas de LEGAL_MCP_ALLOWED_TOOLS
  const res = await service.research({
    claim: 'dano moral',
    tools: ['djen_search_comunicacoes', 'legal_dossie', 'processos_buscar_por_nome', 'jurisprudencia_buscar']
  });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].tool, 'jurisprudencia_buscar');
  assert.equal(calledUrls.some(u => u.includes('/djen/') || u.includes('/dossie') || u.includes('/processos/')), false);

  // 2. Rota HTTP rejeita tools não-array com HTTP 400 (nunca 500)
  const httpHandler = createLegalIntelligenceHttpHandler({
    service,
    assertAuthenticated: () => ({ id: 'u1', role: 'admin', workspaceId: 'ws-1' }),
    readJson: async () => ({ claim: 'dano moral', tools: 'not-an-array' }),
    json: makeJsonResponder()
  });
  await assert.rejects(
    () => httpHandler({ method: 'POST', socket: { remoteAddress: '127.0.0.1' } }, mockRes(), new URL('http://127.0.0.1/api/legal-intelligence/research')),
    err => err.statusCode === 400
  );
});

test('R36A-P1-08 e R36A-P3-02 (DAV): bloqueia path traversal, prefixo irmão, XXE UTF-16LE/BE e vincula AAD retrocompatível', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'senda-r36b-dav-'));
  try {
    const security = await makeSecurity(dir);

    let nextResponse = () => ({ ok: true, status: 207, headers: new Headers(), body: [Buffer.from('<ok/>')] });
    const dav = new DavIntegrationService({
      dataDirectory: path.join(dir, 'ws-a'),
      workspaceId: 'ws-a',
      securityManager: security,
      allowLocalTestEndpoints: true,
      lookupFn: async () => [{ address: '127.0.0.1' }],
      fetchFn: async () => nextResponse()
    });
    await dav.configure('caldav', {
      baseUrl: 'http://127.0.0.1:4555/calendars/userA/',
      username: 'userA',
      password: 'SYNTHETIC-DAV-PASSWORD'
    });

    // 1. Path traversal e prefixo irmão (/calendars/userA2/) bloqueados
    await assert.rejects(() => dav.propfind('caldav', '../userB/private/'), err => err.statusCode === 400);
    await assert.rejects(() => dav.propfind('caldav', '../userA2/'), err => err.statusCode === 400);

    // 2. Redirect para fora do prefixo base bloqueado
    nextResponse = () => ({
      ok: false,
      status: 307,
      headers: new Headers({ location: '/calendars/userB/private/' }),
      body: []
    });
    await assert.rejects(() => dav.propfind('caldav', 'events/'), err => err.statusCode === 400);

    // 3. XXE em UTF-16LE com BOM bloqueado
    const xxeText = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE x [<!ENTITY a "b">]><d:multistatus/>';
    const utf16leBom = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(xxeText, 'utf16le')]);
    nextResponse = () => ({
      ok: true,
      status: 207,
      headers: new Headers({ 'content-type': 'application/xml' }),
      body: [utf16leBom]
    });
    await assert.rejects(() => dav.propfind('caldav', 'events/'), /XML DAV insegura/);

    // 4. XXE em UTF-16BE sem BOM bloqueado
    const utf16be = Buffer.from(xxeText, 'utf16le');
    utf16be.swap16();
    nextResponse = () => ({
      ok: true,
      status: 207,
      headers: new Headers({ 'content-type': 'application/xml' }),
      body: [utf16be]
    });
    await assert.rejects(() => dav.propfind('caldav', 'events/'), /XML DAV insegura/);

    // 5. AAD vinculado a workspaceId: cópia do arquivo para outro workspace falha
    const wsBDir = path.join(dir, 'ws-b');
    await fs.mkdir(wsBDir, { recursive: true });
    await fs.copyFile(path.join(dir, 'ws-a', 'dav-integrations.json'), path.join(wsBDir, 'dav-integrations.json'));
    const davB = new DavIntegrationService({
      dataDirectory: wsBDir,
      workspaceId: 'ws-b',
      securityManager: security,
      allowLocalTestEndpoints: true,
      lookupFn: async () => [{ address: '127.0.0.1' }],
      fetchFn: async () => nextResponse()
    });
    await assert.rejects(() => davB.readRawState(), /configurações DAV cifradas/);

    // 6. Fallback retrocompatível: arquivo legado sem AAD continua legível
    const legacyDir = path.join(dir, 'ws-legacy');
    await fs.mkdir(legacyDir, { recursive: true });
    const legacyEnvelope = {
      version: 1,
      algorithm: 'aes-256-gcm',
      updatedAt: new Date().toISOString(),
      encrypted: security.encrypt(JSON.stringify({ version: 1, connections: { caldav: { baseUrl: 'https://dav.example.test/u/', username: 'u', password: 'p' } } }))
    };
    await fs.writeFile(path.join(legacyDir, 'dav-integrations.json'), JSON.stringify(legacyEnvelope), 'utf8');
    const davLegacy = new DavIntegrationService({
      dataDirectory: legacyDir,
      workspaceId: 'ws-legacy',
      securityManager: security,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      fetchFn: async () => nextResponse()
    });
    const loadedLegacy = await davLegacy.readRawState();
    assert.equal(loadedLegacy.connections.caldav.username, 'u');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('R36A-P2-04: acceptTeamInvitation rejeita convite de escritório suspenso/inativo', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'senda-r36b-inv-'));
  try {
    const security = await makeSecurity(dir);
    const wsId = security.state.defaultWorkspaceId;
    const { inviteToken } = await security.createTeamInvitation({
      displayName: 'Advogada Teste',
      email: 'convite@example.test',
      officeRoleId: 'associate'
    }, wsId);

    // Suspende o escritório
    const ws = security.state.workspaces.find(w => w.id === wsId);
    ws.status = 'suspended';
    await security.save();

    assert.throws(() => security.validateTeamInvitation(inviteToken), err => err.statusCode === 401);
    await assert.rejects(
      () => security.acceptTeamInvitation({ inviteToken, username: 'adv.teste', password: 'SenhaForte!2026Synthetic' }),
      err => err.statusCode === 401
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('R36A-P3-02 (Google Agenda) e R36A-P3-03: caps nos Maps OAuth, rate limit 429, AAD retrocompatível e ATRIUM_APP_URL no reset', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'senda-r36b-gcal-'));
  try {
    const security = await makeSecurity(dir);
    const api = {
      authorizationUrl: ({ state }) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
      exchangeCode: async () => ({ refresh_token: 'rt-synthetic', access_token: 'at-synthetic', email: 'teste@example.test' })
    };
    const svc = createGoogleCalendarService({
      api,
      security,
      dataDirectoryFor: wsId => path.join(dir, wsId),
      withWorkspace: async (_wsId, fn) => fn(),
      readState: async () => ({ agenda: [], tasks: [], processes: [], contacts: [] }),
      mutateState: async () => {},
      visibleStateFor: () => ({ agenda: [], tasks: [] }),
      findUser: () => ({ id: 'u1', username: 'u1' }),
      redirectUriFor: () => 'http://127.0.0.1:4173/api/google-calendar/callback',
      maxPending: 2
    });

    // 1. Cap nos Maps pendingAuthorizations: 3º pedido evicta o 1º
    const first = svc.beginConnection({ workspaceId: 'ws-1', userId: 'u1', req: {} });
    const firstState = new URL(first.authorizationUrl).searchParams.get('state');
    svc.beginConnection({ workspaceId: 'ws-1', userId: 'u1', req: {} });
    svc.beginConnection({ workspaceId: 'ws-1', userId: 'u1', req: {} });
    await assert.rejects(() => svc.finishAuthorization({ state: firstState, code: 'abc' }), err => err.statusCode === 400);

    // 2. Rate limit em /connect e /callback (HTTP 429)
    const rateStore = new Map();
    const routeDeps = {
      service: svc,
      assertAuthenticated: () => ({ id: 'u1', workspaceId: 'ws-1' }),
      json: makeJsonResponder(),
      readJson: async () => ({}),
      appUrl: 'http://127.0.0.1:4173',
      redirect: (res, loc) => { res.writeHead(302, { Location: loc }); res.end(); },
      oauthRateLimit: { max: 2, windowMs: 60_000, store: rateStore }
    };
    const fakeReq = { method: 'POST', socket: { remoteAddress: '10.0.0.5' } };
    await handleGoogleCalendarRoute(routeDeps, fakeReq, mockRes(), new URL('http://127.0.0.1/api/google-calendar/connect'));
    await handleGoogleCalendarRoute(routeDeps, fakeReq, mockRes(), new URL('http://127.0.0.1/api/google-calendar/connect'));
    await assert.rejects(
      () => handleGoogleCalendarRoute(routeDeps, fakeReq, mockRes(), new URL('http://127.0.0.1/api/google-calendar/connect')),
      err => err.statusCode === 429
    );

    // 3. AAD por workspace em google-calendar.json + rejeição de swap cross-workspace + fallback legado
    const third = svc.beginConnection({ workspaceId: 'ws-1', userId: 'u1', req: {} });
    const thirdState = new URL(third.authorizationUrl).searchParams.get('state');
    const connId = await svc.finishAuthorization({ state: thirdState, code: 'ok-code' });
    await svc.confirmConnection({ workspaceId: 'ws-1', userId: 'u1', connectionId: connId });

    // Copia cofre cifrado de ws-1 para ws-2 -> leitura deve falhar por AAD divergente
    await fs.mkdir(path.join(dir, 'ws-2'), { recursive: true });
    await fs.copyFile(path.join(dir, 'ws-1', 'google-calendar.json'), path.join(dir, 'ws-2', 'google-calendar.json'));
    await assert.rejects(() => svc.status('ws-2', 'u1'));

    // Cofre legado sem AAD continua legível
    await fs.mkdir(path.join(dir, 'ws-legacy'), { recursive: true });
    const legacyGcal = {
      version: 1,
      algorithm: 'aes-256-gcm',
      updatedAt: new Date().toISOString(),
      encrypted: security.encrypt(JSON.stringify({ version: 1, connections: { u1: { account: 'legado@example.test', privacy: 'busy' } } }))
    };
    await fs.writeFile(path.join(dir, 'ws-legacy', 'google-calendar.json'), JSON.stringify(legacyGcal), 'utf8');
    const legacyStatus = await svc.status('ws-legacy', 'u1');
    assert.equal(legacyStatus.connected, true);
    assert.equal(legacyStatus.account, 'legado@example.test');

    // 4. R36A-P3-03: passwordResetUrl aceita ATRIUM_BASE_URL || ATRIUM_APP_URL
    const serverSrc = await fs.readFile(new URL('../server.mjs', import.meta.url), 'utf8');
    assert.match(serverSrc, /function passwordResetUrl\(token\)[\s\S]*?process\.env\.ATRIUM_BASE_URL\s*\|\|\s*process\.env\.ATRIUM_APP_URL/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
