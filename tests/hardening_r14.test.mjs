import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { parseEprocDocuments } from '../lib/judicial/eproc/parsers/document-parser.mjs';
import { parseEprocMovements } from '../lib/judicial/eproc/parsers/movement-parser.mjs';
import { extractEprocAccessKey, parseEprocParties } from '../lib/judicial/eproc/parsers/case-parser.mjs';
import { parseEprocHearings } from '../lib/judicial/eproc/parsers/hearing-parser.mjs';
import { parseEprocSessions } from '../lib/judicial/eproc/parsers/session-parser.mjs';
import { parseEprocPublicKeyForm } from '../lib/judicial/eproc/public-search/key-search-parser.mjs';
import { parseCnj } from '../lib/judicial/eproc/cnj-resolver.mjs';
import { parsePjePautaRow } from '../lib/judicial/pje/collectors/pauta.mjs';
import { normalizeDomicilioComunicacao } from '../lib/judicial/domicilio/domicilio-normalizer.mjs';
import { createDomicilioClient } from '../lib/judicial/domicilio/domicilio-client.mjs';
import { TjdftAdapter } from '../lib/judicial/omni/adapters/tjdft-adapter.mjs';
import { TjspAdapter } from '../lib/judicial/omni/adapters/tjsp-adapter.mjs';
import { DjenAdapter } from '../lib/judicial/omni/adapters/djen-adapter.mjs';
import { BaseAdapter } from '../lib/judicial/omni/adapters/base-adapter.mjs';
import { wrapResponseWithBodyLimit } from '../lib/core/http-body-limit.mjs';
import { CHALLENGE_STATUS } from '../lib/judicial/omni/contracts.mjs';
import { CanonicalNormalizer } from '../lib/judicial/omni/normalizer.mjs';
import { mergeExternalIntimations } from '../lib/publications/intimation-merge.mjs';
import { collectDjen, validDjenItem } from '../collector/adapters/djen.mjs';
import { FactoryResetService, recoverInterruptedFactoryResets } from '../lib/workspaces/factory-reset-service.mjs';
import { TenantManager } from '../lib/tenant/tenant-manager.mjs';
import { InpiService } from '../lib/inpi/inpi-service.mjs';
import { unlinkProcessReferences } from '../js/features/processes.js';
import { pickKeeperIndex, rewireContactReferences } from '../js/core/contact-identity.js';
import { postJson, startTestServer } from './helpers.mjs';

const execFileAsync = promisify(execFile);
const IS_POSIX = process.platform !== 'win32';
const ROOT = process.cwd();
const SYNTH_PASSWORD = 'Synthetic-R14-Password-2026!';

async function startMockHttpServer(t, handler) {
  const srv = http.createServer(handler);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));
  const { port } = srv.address();
  return `http://127.0.0.1:${port}`;
}

function runServerProcess(env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 10_000);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function setupAuthenticatedServer(t) {
  const server = await startTestServer({ env: { ATRIUM_MOCK_SMTP: 'true', ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  t.after(async () => { await server.stop(); });

  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'master.r14',
    displayName: 'Advogada Teste R14',
    email: 'master-r14@example.test',
    workspaceName: 'Escritório Sintético R14',
    password: SYNTH_PASSWORD
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();
  const baseStep = Math.floor(Date.now() / 30000);
  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret, baseStep - 1)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken };
  return { server, cookie, headers };
}

test('R14B-P0-01: security.json corrompido vai para quarentena 0600, não é sobrescrito e aborta boot', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r14-sec-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const corruptContent = '{"configured":true,"username":"adv_teste","users":[{"id":"u1"';
  const secFile = path.join(dir, 'security.json');
  await writeFile(secFile, corruptContent, { encoding: 'utf8', mode: 0o600 });

  const sessionSecret = randomBytes(48).toString('base64url');
  const encryptionKey = randomBytes(32).toString('base64');

  const security = new SecurityManager({ dataDirectory: dir, sessionSecret, encryptionKey });
  await assert.rejects(() => security.init(), err => err?.code === 'SECURITY_STATE_CORRUPT');

  // Arquivo original permanece intacto
  assert.equal(await readFile(secFile, 'utf8'), corruptContent);
  const recoveryDir = path.join(dir, 'recovery');
  const recoveryFiles = (await readdir(recoveryDir)).filter(f => f.startsWith('security-corrupt-'));
  assert.ok(recoveryFiles.length >= 1, 'deve preservar cópia em recovery/security-corrupt-*.json');
  const quarantinedPath = path.join(recoveryDir, recoveryFiles[0]);
  assert.equal(await readFile(quarantinedPath, 'utf8'), corruptContent);
  if (IS_POSIX) {
    const info = await stat(quarantinedPath);
    assert.equal(info.mode & 0o777, 0o600, 'cópia de quarentena deve ter permissão 0600');
  }

  // Boot de server.mjs deve encerrar com código não-zero e diagnóstico legível
  const boot = await runServerProcess({
    ATRIUM_DATA_DIR: dir,
    AUTH_SESSION_SECRET: sessionSecret,
    AUTH_ENCRYPTION_KEY: encryptionKey,
    PORT: '0'
  });
  assert.notEqual(boot.code, 0, 'server.mjs deve encerrar com código não-zero com security.json corrompido');
  assert.match(boot.stderr, /corrompido|segurança/i);
  assert.equal(await readFile(secFile, 'utf8'), corruptContent, 'server.mjs não pode sobrescrever security.json');
});

test('R14B-P0-02: parsers HTML do eproc executam em tempo linear (< 100 ms) em entradas de prova ReDoS', () => {
  const docPayload = '<a href="acao=acessar_documento&id=1" '.repeat(600);
  const t0 = performance.now();
  assert.deepEqual(parseEprocDocuments(docPayload), []);
  assert.ok(performance.now() - t0 < 100, 'parseEprocDocuments deve ser linear');

  // Funcionalidade preservada em HTML válido
  const validDocs = parseEprocDocuments('<a href="controlador.php?acao=acessar_documento&amp;id_documento=991">Sentença.pdf</a>');
  assert.equal(validDocs.length, 1);
  assert.equal(validDocs[0].id, '991');
  assert.equal(validDocs[0].type, 'PDF');

  const movPayload = `<table><tr><td>1</td><td>10/03/2025 14:30:00</td><td>Desc</td><td>${'<a href="documento&id=1" '.repeat(50_000)}</td></tr></table>`;
  const t1 = performance.now();
  const movs = parseEprocMovements(movPayload);
  assert.ok(performance.now() - t1 < 150, 'parseEprocMovements (N=50_000, ~1,25 MB) deve ser linear (< 150 ms)');
  assert.equal(movs.length, 1);

  const partyPayload = `<table id="tblPartesERepresentantes"><tr><td>${'A '.repeat(1_000_000)}XX99999999</td><td>Réu Teste</td></tr></table>`;
  const t2 = performance.now();
  parseEprocParties(partyPayload);
  assert.ok(performance.now() - t2 < 100, 'parseEprocParties (2 MB) deve ser linear (< 100 ms)');

  const validParties = parseEprocParties("<table id=\"tblPartesERepresentantes\"><tr><td>AUTOR TESTE (000.000.000-00) CARLOS D'AVILA RS12345 Tipo de Usuário: ADVOGADO</td><td>REU TESTE</td></tr></table>");
  assert.ok(validParties.some(p => p.role === 'ADVOGADO' && p.oab === 'RS12345' && p.name === "CARLOS D'AVILA"));

  const keyPayload109k = '<input id="x" '.repeat(8_000);
  const t3 = performance.now();
  assert.equal(extractEprocAccessKey(keyPayload109k), '');
  assert.ok(performance.now() - t3 < 100, 'extractEprocAccessKey (109 KB) deve ser linear');

  const keyPayload2m = '<input id="x" '.repeat(150_000);
  const t4 = performance.now();
  assert.equal(extractEprocAccessKey(keyPayload2m), '');
  assert.ok(performance.now() - t4 < 100, 'extractEprocAccessKey (2 MB) deve ser linear');

  assert.equal(extractEprocAccessKey('<input value="CHAVE998877" name="txtChaveProcesso">'), 'CHAVE998877');
  assert.equal(extractEprocAccessKey('<input id="campo1" name="txtChaveProcesso" value="ABC123XYZ">'), 'ABC123XYZ');
  assert.equal(extractEprocAccessKey('<span class="badge" id="spnChaveProcesso">987654321012</span>'), '987654321012');
});

test('R14B-P1-01, R14B-P1-02 & R14B-P3-03: undo cruzado bloqueado, status default triagem, merge/consolidate com revision + MERGE_REFUSED', async (t) => {
  const { server, cookie, headers } = await setupAuthenticatedServer(t);

  const initialStateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } });
  assert.equal(initialStateRes.status, 200);
  const initialEnv = await initialStateRes.json();
  const state = initialEnv.state || {};
  const nowIso = new Date().toISOString();
  state.intimations = [
    {
      id: 'djen:pub-X',
      externalId: 'djen:pub-X',
      source: 'DJEN',
      process: '0000101-11.2026.8.21.0001',
      title: 'Publicação X',
      text: 'Intimação de teste X',
      publishedAt: '2026-03-10',
      treatmentStatus: 'untreated',
      unread: true,
      createdAt: nowIso
    },
    {
      id: 'djen:pub-Y',
      externalId: 'djen:pub-Y',
      source: 'DJEN',
      process: '0000102-22.2026.8.21.0001',
      title: 'Publicação Y',
      text: 'Intimação de teste Y',
      publishedAt: '2026-03-10',
      treatmentStatus: 'untreated',
      unread: true,
      createdAt: nowIso
    },
    {
      id: 'djen:pub-treated',
      externalId: 'djen:pub-treated',
      source: 'DJEN',
      process: '0000103-33.2026.8.21.0001',
      title: 'Publicação Tratada',
      text: 'Mesmo teor para conflito de merge',
      publishedAt: '2026-03-10',
      treatmentStatus: 'untreated',
      unread: true,
      createdAt: nowIso
    },
    {
      id: 'eproc:pub-discarded',
      externalId: 'eproc:pub-discarded',
      source: 'eproc',
      process: '0000103-33.2026.8.21.0001',
      title: 'Publicação Descartada',
      text: 'Teor distinto para evitar auto-merge e testar conflito manual',
      publishedAt: '2026-03-11',
      treatmentStatus: 'untreated',
      unread: true,
      createdAt: nowIso
    },
    {
      id: 'djen:alias-pub',
      externalId: 'djen:alias-pub',
      source: 'DJEN',
      process: '0000104-44.2026.8.21.0001',
      title: 'Publicação Alias DJEN',
      text: 'Teor sintético publicado no DJEN para testar undo pós-fusão.',
      publishedAt: '2026-03-12',
      treatmentStatus: 'untreated',
      unread: true,
      createdAt: nowIso
    },
    {
      id: 'eproc:keeper-pub',
      externalId: 'eproc:keeper-pub',
      source: 'eproc',
      portalId: 'tjrs-eproc-1g',
      process: '0000104-44.2026.8.21.0001',
      title: 'Intimação Keeper eproc',
      sourceText: 'Teor oficial coletado no Painel do Advogado para testar undo pós-fusão.',
      sourceReportedAt: '2026-03-12',
      publishedAt: '2026-03-12',
      treatmentStatus: 'untreated',
      unread: true,
      createdAt: nowIso
    }
  ];
  state.tasks = [
    { id: 'tsk-dup-1', title: 'Protocolar recurso', status: 'triagem', process: '0000101-11.2026.8.21.0001', active: true, createdAt: nowIso },
    { id: 'tsk-dup-2', title: 'Protocolar recurso', status: 'triagem', process: '0000101-11.2026.8.21.0001', active: true, createdAt: nowIso }
  ];

  const seedRes = await postJson(`${server.baseUrl}/api/state`, { state, expectedRevision: initialEnv.revision }, headers);
  assert.equal(seedRes.status, 200);
  let rev = (await seedRes.json()).revision;

  // R14B-P3-03: criar tarefa em pub-Y omitindo status -> deve receber default 'triagem'
  const createTaskRes = await postJson(`${server.baseUrl}/api/publications/djen:pub-Y/task`, {
    revision: rev,
    task: { id: 'task-y-r14', title: 'Conferir intimação Y', aiSuggestion: { piece: 'Manifestação' } }
  }, headers);
  assert.equal(createTaskRes.status, 201);
  const createdTaskPayload = await createTaskRes.json();
  assert.equal(createdTaskPayload.task.status, 'triagem');
  rev = createdTaskPayload.revision;

  // R14B-P1-01: tentar desfazer task-y-r14 pela URL de djen:pub-X deve falhar com 409 sem apagar a tarefa
  const crossUndoRes = await postJson(`${server.baseUrl}/api/publications/djen:pub-X/task/undo`, {
    revision: rev,
    taskId: 'task-y-r14'
  }, headers);
  assert.equal(crossUndoRes.status, 409);

  // Confirmar que task-y-r14 continua viva e pode ser desfeita na publicação correta (pub-Y)
  const validUndoRes = await postJson(`${server.baseUrl}/api/publications/djen:pub-Y/task/undo`, {
    revision: rev,
    taskId: 'task-y-r14'
  }, headers);
  assert.equal(validUndoRes.status, 200);
  rev = (await validUndoRes.json()).revision;

  // R14C-REV-P1-01: undo legítimo via keeper após fusão (sourceAliases preservados)
  const createAliasTaskRes = await postJson(`${server.baseUrl}/api/publications/djen:alias-pub/task`, {
    revision: rev,
    task: { id: 'task-alias-r14', title: 'Conferir intimação alias', aiSuggestion: { piece: 'Manifestação' } }
  }, headers);
  assert.equal(createAliasTaskRes.status, 201);
  rev = (await createAliasTaskRes.json()).revision;

  const mergeAliasRes = await postJson(`${server.baseUrl}/api/publications/merge`, {
    publicationId: 'djen:alias-pub',
    otherId: 'eproc:keeper-pub'
  }, headers);
  assert.equal(mergeAliasRes.status, 200);
  const mergeAliasBody = await mergeAliasRes.json();
  assert.equal(mergeAliasBody.keeperId, 'eproc:keeper-pub');
  assert.equal(mergeAliasBody.loserId, 'djen:alias-pub');
  rev = mergeAliasBody.revision;

  const undoViaKeeperRes = await postJson(`${server.baseUrl}/api/publications/eproc:keeper-pub/task/undo`, {
    revision: rev,
    taskId: 'task-alias-r14'
  }, headers);
  assert.equal(undoViaKeeperRes.status, 200);
  rev = (await undoViaKeeperRes.json()).revision;

  // Transicionar pub-treated -> treated e pub-discarded -> discarded pelas rotas oficiais de tratamento
  const treatRes = await postJson(`${server.baseUrl}/api/publications/djen:pub-treated/treatment`, {
    action: 'mark_treated',
    revision: rev
  }, headers);
  assert.equal(treatRes.status, 200);
  rev = (await treatRes.json()).revision;

  const discardRes = await postJson(`${server.baseUrl}/api/publications/eproc:pub-discarded/treatment`, {
    action: 'discard',
    revision: rev
  }, headers);
  assert.equal(discardRes.status, 200);
  rev = (await discardRes.json()).revision;

  // R14B-P1-02 + R14C-REV-P1-04: /api/publications/merge preserva contrato de produto (sem 409 por revisão da tela)
  // e devolve recusa de domínio 409 MERGE_REFUSED + reason em conflito treated x discarded
  const refusedMergeRes = await postJson(`${server.baseUrl}/api/publications/merge`, {
    publicationId: 'djen:pub-treated',
    otherId: 'eproc:pub-discarded'
  }, headers);
  assert.equal(refusedMergeRes.status, 409);
  const refusedMergeBody = await refusedMergeRes.json();
  assert.equal(refusedMergeBody.code, 'MERGE_REFUSED');
  assert.equal(refusedMergeBody.reason, 'treatment-conflict');

  // R14B-P1-02: /api/tasks/consolidate com revisão obsoleta -> 409 REVISION_CONFLICT
  const staleConsolidateRes = await postJson(`${server.baseUrl}/api/tasks/consolidate`, {
    keeperId: 'tsk-dup-1',
    loserIds: ['tsk-dup-2'],
    revision: 'revisao-obsoleta-r14'
  }, headers);
  assert.equal(staleConsolidateRes.status, 409);
  const staleConsolidateBody = await staleConsolidateRes.json();
  assert.equal(staleConsolidateBody.code, 'REVISION_CONFLICT');
});

test('R14B-P1-03: Factory Reset purga quarentena ao concluir e recovery limpa resíduos completed', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'senda-r14-reset-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const wsDir = path.join(root, 'workspaces', 'ws-r14');
  await mkdir(path.join(wsDir, 'documents'), { recursive: true });
  await writeFile(path.join(wsDir, 'security.json'), 'master-synth');
  await writeFile(path.join(wsDir, 'documents', 'sigilo.pdf'), 'conteudo-sintetico');
  await writeFile(path.join(wsDir, 'app-state.json'), '{"processes":[]}');

  const service = new FactoryResetService({
    dataDirectory: root,
    workspaceDirectory: wsDir,
    workspaceId: 'ws-r14',
    reauthenticationVerifier: async () => true,
    securityAdapter: {
      authorizeFactoryReset: async () => true,
      preserveWorkspaceMasterIdentity: async () => {},
      initializeWorkspaceAfterReset: async () => {}
    }
  });
  const res = await service.execute({
    actor: { username: 'master.r14', role: 'master_admin', workspaceId: 'ws-r14' },
    confirmationToken: 'ZERAR_ESCRITORIO',
    reauthenticationProof: 'ok'
  });
  assert.equal(res.ok, true);
  assert.equal(existsSync(path.join(root, '.factory-reset', 'ws-r14', res.operationId)), false, 'quarentena deve ser removida');
  assert.equal(existsSync(path.join(root, '.factory-reset')), false, 'diretório .factory-reset vazio deve ser removido');

  // Simular interrupção entre gravar status=completed e rm(quarantine)
  const staleOp = path.join(root, '.factory-reset', 'ws-r14', 'op-completed-stale');
  await mkdir(staleOp, { recursive: true });
  await writeFile(path.join(staleOp, 'app-state.json'), 'residuo');
  await writeFile(path.join(staleOp, 'manifest.json'), JSON.stringify({ status: 'completed', workspaceId: 'ws-r14' }));
  await recoverInterruptedFactoryResets({ dataDirectory: root });
  assert.equal(existsSync(staleOp), false, 'recoverInterruptedFactoryResets deve purgar quarentena completed');
});

test('R14B-P1-04: adaptadores Omni TJDFT, TJSP e DJEN tratam HTTP 500/429/403 corretamente', async (t) => {
  const baseUrl = await startMockHttpServer(t, (req, res) => {
    if (req.url.includes('500')) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
      return;
    }
    if (req.url.includes('429')) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Too Many Requests' }));
      return;
    }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden' }));
  });

  const cnj = '0000101-11.2026.8.21.0001';
  const tjdft500 = await new TjdftAdapter({ baseUrl: `${baseUrl}/500`, customFetch: globalThis.fetch }).collectProcess(cnj);
  assert.equal(tjdft500.success, false);
  assert.equal(tjdft500.httpStatus, 500);

  const tjdft429 = await new TjdftAdapter({ baseUrl: `${baseUrl}/429`, customFetch: globalThis.fetch }).collectProcess(cnj);
  assert.equal(tjdft429.success, false);
  assert.equal(tjdft429.httpStatus, 429);
  assert.equal(tjdft429.challengeStatus, CHALLENGE_STATUS.RATE_LIMITED);

  const tjsp500 = await new TjspAdapter({ baseUrl: `${baseUrl}/500`, customFetch: globalThis.fetch }).collectProcess(cnj);
  assert.equal(tjsp500.success, false);
  assert.equal(tjsp500.httpStatus, 500);

  const tjsp429 = await new TjspAdapter({ baseUrl: `${baseUrl}/429`, customFetch: globalThis.fetch }).collectProcess(cnj);
  assert.equal(tjsp429.success, false);
  assert.equal(tjsp429.httpStatus, 429);
  assert.equal(tjsp429.challengeStatus, CHALLENGE_STATUS.RATE_LIMITED);

  const djen429 = await new DjenAdapter({ baseUrl: `${baseUrl}/429`, customFetch: globalThis.fetch }).collectProcess(cnj);
  assert.equal(djen429.success, false);
  assert.equal(djen429.httpStatus, 429);
  assert.equal(djen429.challengeStatus, CHALLENGE_STATUS.RATE_LIMITED);

  const djen403 = await new DjenAdapter({ baseUrl: `${baseUrl}/403`, customFetch: globalThis.fetch }).collectProcess(cnj);
  assert.equal(djen403.success, false);
  assert.equal(djen403.httpStatus, 403);
  assert.equal(djen403.challengeStatus, CHALLENGE_STATUS.HUMAN_ACTION_REQUIRED);
});

test('R14B-P1-05 & R14B-P3-01: segurança contra null/malformados, code points inválidos, chaves reservadas, CNJ zeros e href inseguro', async (t) => {
  const pub = { id: 'djen:1', externalId: 'djen:1', text: 'ok' };
  const merged = mergeExternalIntimations([pub, null, undefined], [null, undefined, 123, pub]);
  assert.equal(merged.length, 1);

  const norm = new CanonicalNormalizer();
  assert.ok(norm.normalizeRaw(null));
  const tjrs = norm.normalizeTjrs({ parties: [null, 'x'], movements: [null], metadata: { valorCausa: 'not-a-number', classCode: 'abc' } });
  assert.equal(tjrs.metadata.value, null);
  assert.equal(tjrs.metadata.classCode, null);
  assert.equal(tjrs.parties.length, 0);
  const tjdft = norm.normalizeTjdft({ dadosBasicos: { valorCausa: 'NaN', polo: [null, { parte: [null] }] }, movimentacoes: [null] });
  assert.equal(tjdft.metadata.value, null);
  const tjsp = norm.normalizeTjsp({ partes: [null], movimentacoes: [null], capa: { valorAcao: 'invalido' } });
  assert.equal(tjsp.metadata.value, null);
  const dj = norm.normalizeDataJud({ dadosBasicos: { valorCausa: 'xyz', polo: [null, { parte: [null] }] }, movimentos: [null] });
  assert.equal(dj.metadata.value, null);

  // collectDjen com JSON null
  const nullMockUrl = await startMockHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('null');
  });
  const djenTarget = { intimations: [], processes: [], contacts: [], sources: [] };
  await collectDjen(
    { id: 'djen', name: 'DJEN', lookbackDays: 1 },
    { monitoredTerm: { id: 't1', name: 'Teste', oabNumber: '12345', oabUf: 'RS' } },
    djenTarget,
    { fetchImpl: (_url, init) => globalThis.fetch(nullMockUrl, init) }
  );
  assert.ok(Array.isArray(djenTarget.intimations));

  // key-search-parser: entidade fora de faixa + chaves reservadas
  const formHtml = `
    <form action="/consultar">
      <input name="txtNumProcesso" value="&#99999999;">
      <input name="txtNumChaveDocumento" value="ABC123">
      <input name="__proto__" value="polluted">
      <input name="constructor" value="bad">
      <input name="prototype" value="bad">
    </form>
  `;
  const form = parseEprocPublicKeyForm(formHtml, 'https://eproc.example.test');
  assert.ok(form);
  assert.equal(Object.getPrototypeOf(form.fields), null);
  assert.equal('__proto__' in form.fields, false);
  assert.equal('constructor' in form.fields, false);
  assert.equal('prototype' in form.fields, false);
  assert.equal(form.fields.txtNumProcesso, '&#99999999;');

  // CNJ zeros
  assert.equal(parseCnj('0000000-00.0000.0.00.0000'), null);
  assert.equal(validDjenItem({ id: 1, numeroProcesso: '00000000000000000000' }), false);

  // href javascript: bloqueado em pauta.mjs e inpi-service.mjs
  const pautaUnsafe = parsePjePautaRow('0000101-11.2026.8.21.0001 Sessão 15/05/2026 14:00', { href: 'javascript:alert(1)' });
  assert.equal(pautaUnsafe.href, '');
  const pautaSafe = parsePjePautaRow('0000101-11.2026.8.21.0001 Sessão 15/05/2026 14:00', { href: 'https://pje.example.test/pauta/1' });
  assert.equal(pautaSafe.href, 'https://pje.example.test/pauta/1');

  const inpi = new InpiService({ dataDirectory: os.tmpdir() });
  const conv = inpi.convertMatchToIntimation({
    id: 'm1',
    revista: { numero: '2800', data: '2026-03-10' },
    processo: '900000001',
    links: { pdf: 'javascript:alert(1)', xml: 'data:text/html,bad' }
  });
  assert.equal(conv.link, 'https://revistas.inpi.gov.br/rpi/');
});

test('R14B-P1-06: TenantManager evita corrida TOCTOU, grava catálogo atomicamente e falha fechado em corrupção', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r14-tenant-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const sessionSecret = randomBytes(48).toString('base64url');
  const encryptionKey = randomBytes(32).toString('base64');
  const tm = new TenantManager({ dataDirectory: dir, sessionSecret, encryptionKey });
  await tm.init();

  const payload = {
    name: 'Escritório Concorrência R14',
    slug: 'escritorio-race-r14',
    ownerName: 'Advogada Teste R14',
    ownerEmail: 'race-r14@example.test',
    password: SYNTH_PASSWORD
  };
  const [r1, r2] = await Promise.allSettled([tm.createTenant(payload), tm.createTenant(payload)]);
  const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled');
  const rejected = [r1, r2].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'apenas uma criação simultânea do mesmo slug deve vencer');
  assert.equal(rejected.length, 1);

  const tenantDirs = await readdir(path.join(dir, 'tenants'));
  assert.equal(tenantDirs.length, 1, 'apenas um diretório de tenant deve ser criado');

  // Corromper tenants.json -> novo TenantManager.init() deve falhar fechado sem sobrescrever
  const catalogFile = path.join(dir, 'system', 'tenants.json');
  const broken = '[{"slug":"quebrado"';
  await writeFile(catalogFile, broken, 'utf8');
  const tm2 = new TenantManager({ dataDirectory: dir, sessionSecret, encryptionKey });
  await assert.rejects(() => tm2.init(), err => err?.code === 'TENANT_CATALOG_CORRUPT');
  assert.equal(await readFile(catalogFile, 'utf8'), broken);
});

test('R14B-P2-01: datas impossíveis (31/02/2025, 99/99/9999, 99:99) rejeitadas nos 6 parsers', async () => {
  assert.equal(parsePjePautaRow('0000101-11.2026.8.21.0001 Sessão 31/02/2025 99:99'), null);

  const dom = normalizeDomicilioComunicacao({
    numeroComunicacao: 'DOM-1',
    numeroProcesso: '00001011120268210001',
    dataComunicacao: '31/02/2025',
    prazo: '99/99/9999',
    dataFinalCiencia: '2025-02-31'
  });
  assert.equal(dom.disponibilizadoEm ?? null, null);
  assert.equal(dom.sourceReportedDeadlineAt ?? null, null);
  assert.equal(dom.noticeDeadlineAt ?? null, null);

  const movs = parseEprocMovements('<table><tr><td>1</td><td>31/02/2025 99:99:99</td><td>Evento</td></tr></table>');
  assert.equal(movs[0].occurredAt, null);

  const hearings = parseEprocHearings('<table><tr><td>0000101-11.2026.8.21.0001</td><td>31/02/2025 99:99</td><td>1ª Vara</td></tr></table>');
  assert.equal(hearings[0].scheduledAt, null);

  const sessions = parseEprocSessions('<table><tr><td>0000101-11.2026.8.21.0001</td><td>Assunto</td><td>Sessão</td><td>Data da sessão: 31/02/2025 99:99</td></tr></table>');
  assert.equal(sessions[0]?.sessionStart || '', '');

  const { stdout } = await execFileAsync('python3', [
    '-c',
    'import sys; sys.path.insert(0, "lib/inpi"); import scanner; print(repr(scanner.inpi_date_to_iso("31/02/2025")), repr(scanner.inpi_date_to_iso("99/99/9999")), repr(scanner.inpi_date_to_iso("28/02/2025")))'
  ], { cwd: ROOT });
  assert.equal(stdout.trim(), "'' '' '2025-02-28'");
});

test('R14B-P2-02 & R14B-P2-03: teto de bytes HTTP, escrita atômica/guarda ZIP em scanner.py e formatação de erros INPI', async (t) => {
  const bigBody = JSON.stringify({ items: [{ data: 'X'.repeat(50_000) }], count: 1 });
  const bigServerUrl = await startMockHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(bigBody);
  });

  const domClient = createDomicilioClient({ baseUrl: bigServerUrl, allowInsecureLoopback: true, maxResponseBytes: 4096 });
  await assert.rejects(
    () => domClient.listarComunicacoes(
      { accessToken: 'tok', tenantId: 'ten' },
      { dataInicio: '2026-03-01', dataFim: '2026-03-05' }
    ),
    err => err?.code === 'DOMICILIO_RESPONSE_TOO_LARGE'
  );

  const baseAdapter = new BaseAdapter({ customFetch: globalThis.fetch, maxResponseBytes: 4096 });
  const baseRes = await baseAdapter.fetch(bigServerUrl);
  await assert.rejects(() => baseRes.text(), err => err?.code === 'RESPONSE_TOO_LARGE');

  // R14C-REV-P3-02: Proxy não inventa text/json quando o objeto original não possui esses métodos
  const plainWrapped = wrapResponseWithBodyLimit({ status: 200 });
  assert.equal(typeof plainWrapped.text, 'undefined');
  assert.equal(typeof plainWrapped.json, 'undefined');

  await assert.rejects(
    () => collectDjen(
      { id: 'djen', name: 'DJEN', lookbackDays: 1, maxResponseBytes: 4096 },
      { monitoredTerm: { id: 't1', name: 'Teste', oabNumber: '12345', oabUf: 'RS' } },
      { intimations: [], processes: [], contacts: [], sources: [] },
      { fetchImpl: (_url, init) => globalThis.fetch(bigServerUrl, init) }
    ),
    err => err?.code === 'RESPONSE_TOO_LARGE'
  );

  // scanner.py: write_json atômico + 0600 + scan_zip rejeita XML acima do limite
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r14-inpi-'));
  t.after(async () => { await rm(tmpDir, { recursive: true, force: true }); });
  const pyCheck = await execFileAsync('python3', [
    '-c',
    `
import sys, zipfile
from pathlib import Path
sys.path.insert(0, "lib/inpi")
import scanner
root = Path(sys.argv[1])
out_json = root / "dash.json"
scanner.write_json(out_json, {"ok": True})
zpath = root / "bomb.zip"
with zipfile.ZipFile(zpath, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("rm.xml", "<revista>" + ("A" * 50000) + "</revista>")
try:
    scanner.scan_zip(zpath, {"numero": "2800", "data": "2026-03-10"}, [], max_xml_bytes=4096)
    print("UNEXPECTED_OK")
except RuntimeError as exc:
    print("BLOCKED:" + str(exc))
`,
    tmpDir
  ], { cwd: ROOT });
  assert.match(pyCheck.stdout, /BLOCKED:/);
  if (IS_POSIX) {
    const info = await stat(path.join(tmpDir, 'dash.json'));
    assert.equal(info.mode & 0o777, 0o600);
  }

  // R14B-P2-03: formatScanErrors nunca retorna [object Object]
  const inpi = new InpiService({ dataDirectory: tmpDir });
  const formatted = inpi.formatScanErrors([{ revista: '2800', message: 'ZIP invalido' }]);
  assert.equal(formatted, 'RPI 2800: ZIP invalido');
  assert.equal(formatted.includes('[object Object]'), false);
});

test('R14B-P2-04: PORT inválido aborta boot limpo com exit 1 antes de abrir locks/estado', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r14-port-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const sessionSecret = randomBytes(48).toString('base64url');
  const encryptionKey = randomBytes(32).toString('base64');

  for (const badPort of ['abc', '-1', '99999']) {
    const res = await runServerProcess({
      ATRIUM_DATA_DIR: dir,
      AUTH_SESSION_SECRET: sessionSecret,
      AUTH_ENCRYPTION_KEY: encryptionKey,
      PORT: badPort
    });
    assert.equal(res.code, 1, `PORT=${badPort} deve sair com código 1`);
    assert.match(res.stderr, /PORT inválida/i);
    assert.equal(res.stderr.includes('ERR_SOCKET_BAD_PORT'), false, 'não deve vazar stack trace de node:net');
  }
});

test('R14B-P2-05 & R14B-P3-02: unlinkProcessReferences, rewireContactReferences e pickKeeperIndex tie-break', () => {
  const state = {
    tasks: [{ id: 't1', processId: 'p1', process: '0000101-11.2026.8.21.0001' }],
    intimations: [{
      id: 'i1',
      processId: 'p1',
      contactId: 'c2',
      linkedWorkActions: [{ id: 'wa1', processId: 'p1' }]
    }],
    documents: [{ id: 'd1', processId: 'p1' }],
    agenda: [{ id: 'a1', processId: 'p1', process: '0000101-11.2026.8.21.0001' }],
    financialEntries: [{ id: 'f1', processId: 'p1', processNumber: '0000101-11.2026.8.21.0001', contactId: 'c2' }],
    contacts: [{ id: 'c1', relatedProcessNumbers: ['0000101-11.2026.8.21.0001', '0000202-22.2026.8.21.0001'] }]
  };

  unlinkProcessReferences(state, { id: 'p1', number: '0000101-11.2026.8.21.0001' });
  assert.equal(state.agenda[0].processId, undefined);
  assert.equal(state.agenda[0].process, '');
  assert.equal(state.financialEntries[0].processId, undefined);
  assert.equal(state.financialEntries[0].processNumber, '');
  assert.deepEqual(state.contacts[0].relatedProcessNumbers, ['0000202-22.2026.8.21.0001']);
  assert.equal(state.intimations[0].linkedWorkActions[0].processId, undefined);

  const moved = rewireContactReferences(state, 'c1', ['c2']);
  assert.equal(moved, 2);
  assert.equal(state.intimations[0].contactId, 'c1');
  assert.equal(state.financialEntries[0].contactId, 'c1');

  // R14B-P3-02: empate de data deve eleger menor índice (0)
  const keeper = pickKeeperIndex(
    [{ id: 'a', createdAt: '2026-01-01T00:00:00Z' }, { id: 'b', createdAt: '2026-01-01T00:00:00Z' }],
    [0, 1]
  );
  assert.equal(keeper, 0);
});

test('R14B-P2-06 & R14B-P2-07: contratos de cleanup em collector/agent.mjs e #primaryTermCard em monitoring/portal', async () => {
  const agentSrc = await readFile(path.join(ROOT, 'collector', 'agent.mjs'), 'utf8');
  assert.match(agentSrc, /for\s*\(\s*const sig of \['SIGTERM',\s*'SIGINT'\]\)/);
  const loadProcSection = agentSrc.slice(agentSrc.indexOf('async function loadExistingProcessNumbers'));
  assert.equal(loadProcSection.includes('security.init()'), false, 'collector/agent.mjs não deve chamar security.init() em leitores de segredo/runtime');

  const monitoringSrc = await readFile(path.join(ROOT, 'js', 'features', 'monitoring.js'), 'utf8');
  assert.match(monitoringSrc, /Configurar termo principal de monitoramento/);
  assert.equal(monitoringSrc.includes("aria-label', `Editar termo principal ${term.name || 'Dr(a). Advogado(a) Titular'}, ${term.registration || 'OAB/UF 000000'}`"), false);

  const portalSrc = await readFile(path.join(ROOT, 'js', 'portal.js'), 'utf8');
  assert.equal(portalSrc.includes('[data-source-id], #primaryTermCard'), false, '#primaryTermCard não deve estar duplicado no fallback global Enter');
  assert.match(portalSrc, /primaryTermCard\.setAttribute\('aria-label', 'Configurar termo principal de monitoramento'\)/);
});
