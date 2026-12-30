import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { derivePublicationDate, isInLegalRecessArt220 } from '../lib/core/business-days.mjs';
import { conferenceDeadline } from '../lib/core/deadline-conference.mjs';
import { writeFileAtomicDurable } from '../lib/core/private-fs.mjs';
import { parseStrictDateOnly, todayIsoInSaoPaulo } from '../lib/core/strict-date.mjs';
import { redactErrorReportText, buildErrorReportCode } from '../lib/admin/error-report.mjs';
import { sanitizeDocumentFilename, validateDocumentUploadSignature, documentNamingValues } from '../lib/documents/document-service.mjs';
import { resolveMaxWorkspaceStorageBytes } from '../lib/http/documents-routes.mjs';
import { buildPjeCommunications } from '../lib/judicial/pje/sync/judicial-communications.mjs';
import { officeStats } from '../lib/office/office-insights.mjs';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { CURRENT_SCHEMA_VERSION, runStateMigrations } from '../lib/state-migrations.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);
const TINY_DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('conteudo-sintetico-r32')]);

async function setupMaster(baseUrl, username = 'master.r32') {
  let res = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    password: 'Senha-Sintetica-R32B!123',
    displayName: 'Advogada Teste R32'
  });
  assert.equal(res.status, 200);
  const setup = await res.json();
  res = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret)
  });
  assert.equal(res.status, 200);
  const verified = await res.json();
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return {
    cookie,
    csrfToken: verified.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }
  };
}

test('R32A-P1-02 & R32A-P3-01: prorrogação legal em dias corridos, validação estrita de days/suspensions e aviso de recesso Art. 220 CPC', () => {
  // R32A-P1-02: feriado nacional (Natal), sábado, domingo e suspensão na direção after
  const natal = conferenceDeadline({ startDate: '2026-12-15', days: 10, counting: 'calendar', direction: 'after' });
  assert.equal(natal.ok, true);
  assert.equal(natal.rawDate, '2026-12-25');
  assert.equal(natal.proposedDate, '2026-12-28');
  assert.equal(natal.prorrogated, true);

  const sabado = conferenceDeadline({ startDate: '2026-12-16', days: 10, counting: 'calendar', direction: 'after' });
  assert.equal(sabado.rawDate, '2026-12-26');
  assert.equal(sabado.proposedDate, '2026-12-28');
  assert.equal(sabado.prorrogated, true);

  const domingo = conferenceDeadline({ startDate: '2026-12-17', days: 10, counting: 'calendar', direction: 'after' });
  assert.equal(domingo.rawDate, '2026-12-27');
  assert.equal(domingo.proposedDate, '2026-12-28');
  assert.equal(domingo.prorrogated, true);

  // Direção before caindo no Natal (2026-12-25) ajusta para o último dia útil anterior (2026-12-24)
  const beforeHoliday = conferenceDeadline({ startDate: '2027-01-04', days: 10, counting: 'calendar', direction: 'before' });
  assert.equal(beforeHoliday.ok, true);
  assert.equal(beforeHoliday.rawDate, '2026-12-25');
  assert.equal(beforeHoliday.proposedDate, '2026-12-24');
  assert.equal(beforeHoliday.prorrogated, true);

  // Dia útil normal em calendar não marca prorrogated
  const normal = conferenceDeadline({ startDate: '2026-09-18', days: 5, counting: 'calendar', direction: 'after' });
  assert.equal(normal.rawDate, '2026-09-23');
  assert.equal(normal.proposedDate, '2026-09-23');
  assert.equal(normal.prorrogated, false);

  // R32A-P3-01: rejeita days não inteiro
  assert.equal(conferenceDeadline({ startDate: '2026-09-18', days: 5.9 }).ok, false);
  assert.equal(conferenceDeadline({ startDate: '2026-09-18', days: 5.9 }).reason, 'invalid-days');
  assert.equal(conferenceDeadline({ startDate: '2026-09-18', days: '10.5' }).reason, 'invalid-days');

  // R32A-P3-01: rejeita suspensão invertida (from > to) e from impossível (REV32B-OBS-03)
  const inverted = conferenceDeadline({
    startDate: '2026-12-18',
    days: 15,
    counting: 'business',
    suspensions: [{ from: '2027-01-20', to: '2026-12-20' }]
  });
  assert.equal(inverted.ok, false);
  assert.equal(inverted.reason, 'invalid-suspension-range');

  const impossibleFrom = conferenceDeadline({
    startDate: '2026-12-18',
    days: 15,
    counting: 'business',
    suspensions: [{ from: '2026-02-31', to: '2026-03-05' }]
  });
  assert.equal(impossibleFrom.ok, false);
  assert.equal(impossibleFrom.reason, 'invalid-suspension-range');

  // R32A-P3-01: aviso de recesso Art. 220 CPC quando não há suspensão cobrindo o recesso
  const withoutRecessSuspension = conferenceDeadline({ startDate: '2026-12-18', days: 15, counting: 'business' });
  assert.equal(withoutRecessSuspension.ok, true);
  assert.equal(withoutRecessSuspension.inLegalRecess, true);
  assert.match(String(withoutRecessSuspension.recessNotice || ''), /art\. 220/i);

  const withRecessSuspension = conferenceDeadline({
    startDate: '2026-12-18',
    days: 15,
    counting: 'business',
    suspensions: [{ from: '2026-12-20', to: '2027-01-20' }]
  });
  assert.equal(withRecessSuspension.ok, true);
  assert.equal(withRecessSuspension.inLegalRecess, false);
  assert.equal(withRecessSuspension.recessNotice, undefined);

  // derivePublicationDate sinaliza recesso Art. 220 CPC
  const pubRecess = derivePublicationDate('2026-12-18');
  assert.equal(pubRecess.publishedAt, '2026-12-21');
  assert.equal(pubRecess.inLegalRecess, true);
  assert.match(String(pubRecess.recessNotice || ''), /art\. 220/i);
  assert.equal(isInLegalRecessArt220('2026-12-20'), true);
  assert.equal(isInLegalRecessArt220('2027-01-20'), true);
  assert.equal(isInLegalRecessArt220('2027-01-21'), false);
});

test('R32A-P1-04 & R32A-P2-01: datas impossíveis rejeitadas no PJe e fuso America/Sao_Paulo às 23:30 BRT', async () => {
  // R32A-P1-04: PJe rejeita datas impossíveis
  const comms = buildPjeCommunications({
    portalId: 'pje-teste',
    portalName: 'PJe Teste',
    expedientes: {
      expedientes: [{
        expedienteIdentity: 'exp-r32-1',
        processNumber: '5000000-00.2026.8.21.0001',
        lastDate: '30/02/2026',
        cienciaAt: '99/99/2026',
        prazoFinal: '31/02/2026'
      }, {
        expedienteIdentity: 'exp-r32-2',
        processNumber: '5000000-00.2026.8.21.0001',
        lastDate: '15/09/2026',
        cienciaAt: '16/09/2026',
        prazoFinal: '30/09/2026'
      }]
    }
  }, { workspaceId: 'ws-teste' });
  assert.equal(comms[0].sourceReportedAt, '');
  assert.equal(comms[0].sourceReportedScienceAt, '');
  assert.equal(comms[0].sourceReportedDeadlineAt, '');
  assert.equal(comms[0].deadline, '');
  assert.equal(comms[0].deadlineSource, null);
  assert.equal(comms[1].sourceReportedAt, '2026-09-15');
  assert.equal(comms[1].sourceReportedScienceAt, '2026-09-16');
  assert.equal(comms[1].sourceReportedDeadlineAt, '2026-09-30');
  assert.equal(comms[1].deadlineSource, 'pje');

  assert.equal(parseStrictDateOnly('2026-02-31'), null);
  assert.equal(parseStrictDateOnly('2026-02-29'), null);
  assert.equal(parseStrictDateOnly('2024-02-29'), '2024-02-29');

  // R32A-P2-01: às 23:30 BRT (02:30Z do dia seguinte), ainda é 2026-12-18 em Brasília
  const lateBrt = new Date('2026-12-18T23:30:00-03:00');
  assert.equal(lateBrt.toISOString(), '2026-12-19T02:30:00.000Z');
  assert.equal(todayIsoInSaoPaulo(lateBrt), '2026-12-18');
  const stats = officeStats(
    { tasks: [{ id: 't1', status: 'triagem', active: true, deadline: '2026-12-18' }] },
    { now: lateBrt }
  );
  assert.equal(stats.openTasks, 1);
  assert.equal(stats.overdueTasks, 0, 'Prazo que vence no próprio dia às 23:30 BRT não pode ser contado como vencido.');

  // Verifica wiring no frontend (financial.js e reports.js)
  const [finSrc, repSrc, pubSrc] = await Promise.all([
    readFile(path.join(ROOT, 'js/features/financial.js'), 'utf8'),
    readFile(path.join(ROOT, 'js/features/reports.js'), 'utf8'),
    readFile(path.join(ROOT, 'js/features/publications.js'), 'utf8')
  ]);
  assert.match(finSrc, /America\/Sao_Paulo/);
  assert.doesNotMatch(finSrc, /new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/);
  assert.match(repSrc, /America\/Sao_Paulo/);
  assert.doesNotMatch(repSrc, /new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/);
  assert.match(pubSrc, /suspensionsApplied/);

  // documentNamingValues e buildErrorReportCode usam data válida AAAA-MM-DD
  const naming = documentNamingValues({ state: {}, ownerType: 'contact', owner: { name: 'Cliente Teste' } });
  assert.match(naming.data, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(buildErrorReportCode({ scope: 'teste', message: 'msg' }), /^ATR-\d{8}-[A-F0-9]{8}$/);
});

test('R32A-P2-02, R32A-P3-02, R32A-P2-03 & R32A-P3-03: magic bytes, sanitizeDocumentFilename UTF-8, redação error-report e fsync atômico', async () => {
  // R32A-P2-02 (unitário)
  assert.throws(
    () => validateDocumentUploadSignature(Buffer.from('<html><script>alert(1)</script></html>'), { mime: 'application/pdf', originalName: 'falso.pdf' }),
    err => err?.statusCode === 415
  );
  assert.throws(
    () => validateDocumentUploadSignature(Buffer.from('<svg onload="alert(1)"/>'), { mime: 'image/png', originalName: 'falso.png' }),
    err => err?.statusCode === 415
  );
  assert.throws(
    () => validateDocumentUploadSignature(Buffer.from('<script>alert(1)</script>'), { mime: 'text/plain', originalName: 'nota.txt' }),
    err => err?.statusCode === 415
  );
  // REV32B-BLK-01 & REV32B-OBS-05: polyglots PDF/PNG com conteúdo ativo e MIMEs +xml
  assert.throws(
    () => validateDocumentUploadSignature(Buffer.from('%PDF-1.4\n<script>alert(1)</script>'), { mime: 'application/pdf', originalName: 'polyglot.pdf' }),
    err => err?.statusCode === 415
  );
  assert.throws(
    () => validateDocumentUploadSignature(Buffer.from('%PDF-1.4\n<html><script>alert(1)</script></html>'), { mime: 'application/pdf', originalName: 'polyglot-html.pdf' }),
    err => err?.statusCode === 415
  );
  assert.throws(
    () => validateDocumentUploadSignature(Buffer.concat([TINY_PNG, Buffer.from('<svg onload="alert(1)"/>')]), { mime: 'image/png', originalName: 'polyglot.png' }),
    err => err?.statusCode === 415
  );
  assert.throws(
    () => validateDocumentUploadSignature(Buffer.from('conteudo comum'), { mime: 'application/rss+xml', originalName: 'feed.txt' }),
    err => err?.statusCode === 415
  );
  assert.equal(validateDocumentUploadSignature(TINY_PDF, { mime: 'application/pdf', originalName: 'ok.pdf' }).kind, 'pdf');
  assert.equal(validateDocumentUploadSignature(TINY_PNG, { mime: 'image/png', originalName: 'ok.png' }).kind, 'png');
  assert.equal(validateDocumentUploadSignature(TINY_DOCX, { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', originalName: 'ok.docx' }).kind, 'zip');
  assert.equal(validateDocumentUploadSignature(Buffer.from('Texto simples seguro'), { mime: 'text/plain', originalName: 'ok.txt' }).kind, 'generic');

  // R32A-P3-02 & REV32B-BLK-02: UTF-8 <= 240 bytes, normalização de backslash e surrogates íntegros no radical e na extensão
  const longUtf8 = sanitizeDocumentFilename(`${'ã'.repeat(170)}.txt`);
  assert.ok(Buffer.byteLength(longUtf8, 'utf8') <= 240, `Esperado <= 240 bytes UTF-8, obtido ${Buffer.byteLength(longUtf8, 'utf8')}`);
  assert.ok(longUtf8.endsWith('.txt'));
  assert.equal(longUtf8.includes('\uFFFD'), false, 'Não pode cortar no meio de codepoint UTF-8.');
  assert.equal(longUtf8.isWellFormed(), true);
  assert.equal(sanitizeDocumentFilename('..\\..\\windows\\system32\\cmd.exe'), 'cmd.exe');

  const surrogateStem = sanitizeDocumentFilename(`${'a'.repeat(175)}\uD834\uDD1E.txt`);
  assert.equal(surrogateStem.isWellFormed(), true, 'Truncagem no radical não pode deixar surrogate UTF-16 órfão.');
  assert.ok(surrogateStem.length <= 180);
  assert.ok(Buffer.byteLength(surrogateStem, 'utf8') <= 240);
  assert.ok(surrogateStem.endsWith('.txt'));

  const surrogateExt = sanitizeDocumentFilename(`${'x'.repeat(170)}.${'a'.repeat(18)}\uD834\uDD1E`);
  assert.equal(surrogateExt.isWellFormed(), true, 'Truncagem na extensão não pode deixar surrogate UTF-16 órfão.');
  assert.ok(surrogateExt.length <= 180);
  assert.ok(Buffer.byteLength(surrogateExt, 'utf8') <= 240);

  // REV32B-OBS-02: fração (0, 1) em ATRIUM_MAX_WORKSPACE_STORAGE_BYTES cai no padrão de 2 GiB
  const prevQuotaEnv = process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES;
  const twoGiB = 2 * 1024 * 1024 * 1024;
  try {
    for (const invalidQuota of ['0.5', '0', '-5', 'NaN']) {
      process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES = invalidQuota;
      assert.equal(resolveMaxWorkspaceStorageBytes(), twoGiB, `Valor ${invalidQuota} deve fazer fallback para 2 GiB.`);
    }
    process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES = '150.9';
    assert.equal(resolveMaxWorkspaceStorageBytes(), 150);
  } finally {
    if (prevQuotaEnv === undefined) delete process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES;
    else process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES = prevQuotaEnv;
  }

  // R32A-P2-03: redação de Bearer, JWT, CNJ e telefone sem '(' residual
  const sample = 'Authorization: Bearer tok_curto_123456 | jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_xyz | cookie=sess_abc | CNJ 5000000-00.2026.8.21.0001 | tel (51) 90000-0000';
  const redacted = redactErrorReportText(sample);
  assert.doesNotMatch(redacted, /tok_curto_123456/);
  assert.doesNotMatch(redacted, /eyJhbGci/);
  assert.doesNotMatch(redacted, /5000000-00\.2026\.8\.21\.0001/);
  assert.doesNotMatch(redacted, /90000-0000/);
  assert.doesNotMatch(redacted, /\(\[telefone removido\]/, 'Não pode deixar parêntese residual antes de [telefone removido].');
  assert.match(redacted, /Bearer \[removido\]/);
  assert.match(redacted, /\[JWT removido\]/);
  assert.match(redacted, /\[CNJ removido\]/);
  assert.match(redacted, /\[telefone removido\]/);

  // R32A-P3-03: writeFileAtomicDurable grava com 0600 e fsync de diretório pai
  const tempDir = await mkdtemp(path.join(tmpdir(), 'senda-r32b-fsync-'));
  try {
    const target = path.join(tempDir, 'state.json');
    await writeFileAtomicDurable(target, '{"ok":true}');
    const content = await readFile(target, 'utf8');
    assert.equal(content, '{"ok":true}');
    if (process.platform !== 'win32') {
      const info = await stat(target);
      assert.equal(info.mode & 0o777, 0o600);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('R32A-P1-03: scripts/state-doctor.mjs rejeita schemaVersion corrompido com exit code 1 em status, validate e migrate', async () => {
  const invalidValues = [null, 'abc', '', false, true, [], {}, -5, 1.5];
  const encKey = Buffer.alloc(32, 0x42).toString('base64');
  const tempDir = await mkdtemp(path.join(tmpdir(), 'senda-r32b-doctor-'));
  try {
    const security = new SecurityManager({
      dataDirectory: tempDir,
      sessionSecret: 'segredo-sessao-sintetico-r32b-testes-1234567890',
      encryptionKey: encKey,
      secureCookies: false
    });
    const stateFile = path.join(tempDir, 'app-state.json');
    const env = {
      ...process.env,
      ATRIUM_DATA_DIR: tempDir,
      AUTH_ENCRYPTION_KEY: encKey,
      AUTH_SESSION_SECRET: 'segredo-sessao-sintetico-r32b-testes-1234567890',
      TZ: 'America/Sao_Paulo'
    };

    for (const badVersion of invalidValues) {
      const corruptedState = {
        ...runStateMigrations({ schemaVersion: CURRENT_SCHEMA_VERSION, dataVersion: CURRENT_SCHEMA_VERSION }, 'test').state,
        schemaVersion: badVersion,
        version: CURRENT_SCHEMA_VERSION
      };
      const envelope = {
        version: 1,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        revision: 'rev-r32-corrupt',
        updatedAt: new Date().toISOString(),
        encrypted: security.encrypt(JSON.stringify(corruptedState))
      };
      await writeFileAtomicDurable(stateFile, JSON.stringify(envelope, null, 2));

      for (const cmd of ['status', 'validate', 'migrate']) {
        let exitCode = 0;
        let stdout = '';
        try {
          const res = await execFileAsync(process.execPath, [path.join(ROOT, 'scripts/state-doctor.mjs'), cmd], { env });
          stdout = res.stdout;
        } catch (err) {
          exitCode = err.code ?? 1;
          stdout = String(err.stdout || '');
        }
        assert.equal(exitCode, 1, `state-doctor ${cmd} deve falhar com exitCode 1 para schemaVersion=${JSON.stringify(badVersion)} (stdout=${stdout})`);
        assert.match(stdout, /\[ERRO\].*schema inválida/i, `state-doctor ${cmd} deve imprimir [ERRO] claro para schemaVersion=${JSON.stringify(badVersion)}`);
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('R32A HTTP integrado: suspensões do workspace em /api/calc/deadline/conference, datas impossíveis, magic bytes/XML, cota de storage, purge LGPD e Cache-Control no-store em /api/state', async () => {
  const server = await startTestServer({
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      ATRIUM_MAX_WORKSPACE_STORAGE_BYTES: '150'
    }
  });
  try {
    const auth = await setupMaster(server.baseUrl);
    const initialState = runStateMigrations({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      dataVersion: CURRENT_SCHEMA_VERSION,
      contacts: [{ id: 'c-r32', name: 'Cliente Teste R32' }],
      processes: [{ id: 'p-r32', number: '5000000-00.2026.8.21.0001', client: 'Cliente Teste R32', contactId: 'c-r32' }],
      intimations: [{
        id: 'int-r32',
        title: 'Intimação Teste R32',
        process: '5000000-00.2026.8.21.0001',
        client: 'Cliente Teste R32',
        publishedAt: '2026-12-18',
        text: 'Texto sintético de intimação.'
      }],
      configuration: {
        taskDefinitions: [{ id: 'td-r32', name: 'Petição intermediária', points: 10, active: true }]
      },
      settings: {
        officeName: 'Escritório Teste R32',
        suspensions: [
          { id: 'recesso-2026', start: '2026-12-20', end: '2027-01-20', scope: 'PJe', note: 'Recesso Art. 220 CPC' },
          // Entrada legada inválida não pode quebrar a rota
          { id: 'legada-invalida', start: '2027-02-10', end: '2027-02-01', scope: 'Outro' }
        ]
      },
      audit: []
    }, 'test').state;

    let res = await postJson(`${server.baseUrl}/api/state`, { state: initialState, revision: null }, auth.headers);
    assert.equal(res.status, 200);
    let revision = (await res.json()).revision;

    // R32A-P2-05: GET /api/state retorna Cache-Control: no-store, private em 200 e 304
    const stateGet = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: auth.cookie } });
    assert.equal(stateGet.status, 200);
    assert.equal(stateGet.headers.get('cache-control'), 'no-store, private');
    const etag = stateGet.headers.get('etag');
    assert.ok(etag);
    const state304 = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: auth.cookie, 'If-None-Match': etag } });
    assert.equal(state304.status, 304);
    assert.equal(state304.headers.get('cache-control'), 'no-store, private');

    // R32A-P1-01: POST /api/calc/deadline/conference aplica state.settings.suspensions automaticamente
    res = await postJson(`${server.baseUrl}/api/calc/deadline/conference`, {
      startDate: '2026-12-18',
      days: 15,
      counting: 'business',
      direction: 'after'
    }, auth.headers);
    assert.equal(res.status, 200);
    const confBody = await res.json();
    assert.equal(confBody.conference.proposedDate, '2027-02-10');
    assert.equal(confBody.conference.suspensionsApplied, 32);

    // R32A-P3-01 via HTTP: days não inteiro e suspensão invertida no body retornam 400
    res = await postJson(`${server.baseUrl}/api/calc/deadline/conference`, {
      startDate: '2026-12-18',
      days: 5.9,
      counting: 'business'
    }, auth.headers);
    assert.equal(res.status, 400);

    res = await postJson(`${server.baseUrl}/api/calc/deadline/conference`, {
      startDate: '2026-12-18',
      days: 15,
      counting: 'business',
      suspensions: [{ from: '2027-03-10', to: '2027-03-01' }]
    }, auth.headers);
    assert.equal(res.status, 400);

    // REV32B-OBS-03 via HTTP: suspensão com from impossível retorna 400
    res = await postJson(`${server.baseUrl}/api/calc/deadline/conference`, {
      startDate: '2026-12-18',
      days: 15,
      counting: 'business',
      suspensions: [{ from: '2026-02-31', to: '2026-03-05' }]
    }, auth.headers);
    assert.equal(res.status, 400);

    // R32A-P1-04 & REV32B-BLK-03 via HTTP: tarefa com deadline impossível retorna 400 com mensagem específica; bissexto válido retorna 201
    for (const badDeadline of ['2026-02-31', '2026-02-29']) {
      res = await postJson(`${server.baseUrl}/api/tasks/from-publication`, {
        publicationId: 'int-r32',
        action: 'peticao_intermediaria',
        definitionName: 'Petição intermediária',
        deadline: badDeadline,
        revision
      }, auth.headers);
      assert.equal(res.status, 400, `Prazo impossível ${badDeadline} deve retornar 400.`);
      const badTaskBody = await res.json();
      assert.match(String(badTaskBody.message || ''), /Prazo da conferência inválido/i);
    }

    res = await postJson(`${server.baseUrl}/api/tasks/from-publication`, {
      publicationId: 'int-r32',
      action: 'peticao_intermediaria',
      definitionName: 'Petição intermediária',
      deadline: '2028-02-29',
      revision
    }, auth.headers);
    assert.equal(res.status, 201, 'Ano bissexto válido (2028-02-29) deve retornar 201.');
    const createdTaskBody = await res.json();
    if (createdTaskBody.revision) revision = createdTaskBody.revision;

    // R32A-P1-04 via HTTP: documento com documentDate impossível retorna 400
    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'contact',
      ownerId: 'c-r32',
      originalName: 'valido.pdf',
      mime: 'application/pdf',
      documentDate: '2026-02-31',
      contentBase64: TINY_PDF.toString('base64')
    }, auth.headers);
    assert.equal(res.status, 400);

    // R32A-P2-02, REV32B-BLK-01 & REV32B-OBS-05 via HTTP: XML, +xml, disfarçados e polyglots PDF/PNG bloqueados com 415
    const blockedUploads = [
      { originalName: 'falso.pdf', mime: 'application/pdf', content: Buffer.from('<html><script>alert(1)</script></html>', 'utf8') },
      { originalName: 'falso-svg.pdf', mime: 'application/pdf', content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', 'utf8') },
      { originalName: 'falso.png', mime: 'image/png', content: Buffer.from('<script>alert(1)</script>not-a-png', 'utf8') },
      { originalName: 'malicioso.xml', mime: 'application/xml', content: Buffer.from('<?xml version="1.0"?><svg onload="alert(1)"/>', 'utf8') },
      { originalName: 'texto-xml.xml', mime: 'text/xml', content: Buffer.from('<?xml version="1.0"?><doc/>', 'utf8') },
      { originalName: 'polyglot-script.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4\n<script>alert(1)</script>', 'utf8') },
      { originalName: 'polyglot-html.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4\n<html><script>alert(1)</script></html>', 'utf8') },
      { originalName: 'polyglot-svg.png', mime: 'image/png', content: Buffer.concat([TINY_PNG, Buffer.from('<svg onload="alert(1)"/>', 'utf8')]) },
      { originalName: 'feed.txt', mime: 'application/rss+xml', content: Buffer.from('texto comum sem tags', 'utf8') }
    ];
    for (const item of blockedUploads) {
      res = await postJson(`${server.baseUrl}/api/documents`, {
        revision,
        ownerType: 'contact',
        ownerId: 'c-r32',
        originalName: item.originalName,
        mime: item.mime,
        documentDate: '2026-12-18',
        contentBase64: item.content.toString('base64')
      }, auth.headers);
      assert.equal(res.status, 415, `Upload malicioso (${item.originalName}) deve retornar 415.`);
    }

    // R32A-P2-04, R32A-P3-04 & REV32B-OBS-01: upload válido cabe na cota (150 bytes), segundo upload excede (413), purge libera cota e minimiza auditoria/FTS sem redação parcial
    const sensitiveOriginalName = 'laudo-sigiloso-r32-sentinela.pdf';
    const sensitiveShortName = 'r32-sentinela';
    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'contact',
      ownerId: 'c-r32',
      originalName: sensitiveOriginalName,
      namingTemplate: sensitiveShortName,
      mime: 'application/pdf',
      documentType: 'Laudo',
      documentDate: '2026-12-18',
      contentBase64: TINY_PDF.toString('base64')
    }, auth.headers);
    assert.equal(res.status, 201);
    const uploaded = await res.json();
    const docId = uploaded.document.id;
    revision = uploaded.revision;

    // Simula entrada de auditoria prévia citando tanto originalName quanto name (name é substring de originalName)
    const stateBeforePurgeRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: auth.cookie } });
    const stateBeforePurge = (await stateBeforePurgeRes.json()).state;
    stateBeforePurge.audit.unshift({
      id: 'aud-r32-obs01',
      at: new Date().toISOString(),
      action: 'Documento renomeado',
      detail: `De ${sensitiveOriginalName} para ${sensitiveShortName}.pdf`,
      documentId: docId,
      actor: 'Advogada Teste R32'
    });
    res = await postJson(`${server.baseUrl}/api/state`, { state: stateBeforePurge, revision }, auth.headers);
    assert.equal(res.status, 200);
    revision = (await res.json()).revision;

    // Segundo upload (108 bytes) excede cota de 150 bytes (44 + 108 > 150) -> 413
    const overQuotaPayload = Buffer.from('A'.repeat(108), 'utf8');
    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'contact',
      ownerId: 'c-r32',
      originalName: 'segundo-estoura-cota.txt',
      mime: 'text/plain',
      documentDate: '2026-12-18',
      contentBase64: overQuotaPayload.toString('base64')
    }, auth.headers);
    assert.equal(res.status, 413, 'Upload acima da cota acumulada do workspace deve retornar 413.');

    // Soft-delete ainda conta na cota (ativos + lixeira)
    res = await postJson(`${server.baseUrl}/api/documents/${docId}/delete`, { revision }, auth.headers);
    assert.equal(res.status, 200);
    revision = (await res.json()).revision;

    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'contact',
      ownerId: 'c-r32',
      originalName: 'na-lixeira-ainda-conta.txt',
      mime: 'text/plain',
      documentDate: '2026-12-18',
      contentBase64: overQuotaPayload.toString('base64')
    }, auth.headers);
    assert.equal(res.status, 413, 'Documentos na lixeira devem continuar contando na cota acumulada.');

    // Purge definitiva libera cota e minimiza auditoria/FTS (LGPD + REV32B-OBS-01)
    res = await fetch(`${server.baseUrl}/api/documents/${docId}`, {
      method: 'DELETE',
      headers: { ...auth.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision, confirm: true })
    });
    assert.equal(res.status, 200);
    revision = (await res.json()).revision;

    // Agora cabe na cota!
    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'contact',
      ownerId: 'c-r32',
      originalName: 'apos-purge-cabe.txt',
      mime: 'text/plain',
      documentDate: '2026-12-18',
      contentBase64: overQuotaPayload.toString('base64')
    }, auth.headers);
    assert.equal(res.status, 201);
    const txtUploaded = await res.json();
    revision = txtUploaded.revision;

    // REV32B-OBS-02: derivação de PDF em POST /api/documents/:id/pdf também respeita a cota acumulada (413)
    res = await postJson(`${server.baseUrl}/api/documents/${txtUploaded.document.id}/pdf`, { revision }, auth.headers);
    assert.equal(res.status, 413, 'Derivação de PDF acima da cota acumulada do workspace deve retornar 413.');

    // REV32B-BLK-01: PNG e DOCX legítimos continuam sendo aceitos (108 + 16 + 26 = 150 bytes)
    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'contact',
      ownerId: 'c-r32',
      originalName: 'valido.png',
      mime: 'image/png',
      documentDate: '2026-12-18',
      contentBase64: TINY_PNG.toString('base64')
    }, auth.headers);
    assert.equal(res.status, 201);
    revision = (await res.json()).revision;

    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'contact',
      ownerId: 'c-r32',
      originalName: 'valido.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      documentDate: '2026-12-18',
      contentBase64: TINY_DOCX.toString('base64')
    }, auth.headers);
    assert.equal(res.status, 201);

    // Verifica que o nome sensível purgado (incluindo prefixo quando name é substring de originalName) não aparece mais em state.audit nem no FTS
    const finalStateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: auth.cookie } });
    const finalState = (await finalStateRes.json()).state;
    const auditBlob = JSON.stringify(finalState.audit || []);
    assert.equal(auditBlob.includes(sensitiveOriginalName), false, 'Nome original do documento purgado deve ser minimizado na auditoria.');
    assert.equal(auditBlob.includes('laudo-sigiloso'), false, 'Prefixo do nome original não pode sobrar na auditoria após redação.');
    assert.equal(auditBlob.includes(sensitiveShortName), false, 'Nome curto do documento purgado deve ser minimizado na auditoria.');
    assert.ok(auditBlob.includes(docId), 'Trilha de auditoria deve preservar o ID do documento purgado.');

    const searchRes = await fetch(`${server.baseUrl}/api/search?q=laudo-sigiloso-r32-sentinela`, { headers: { Cookie: auth.cookie } });
    const searchBody = await searchRes.json();
    assert.equal((searchBody.results || []).length, 0, 'Nome do documento purgado não pode retornar hits no FTS após exclusão definitiva.');
  } finally {
    await server.stop();
  }
});
