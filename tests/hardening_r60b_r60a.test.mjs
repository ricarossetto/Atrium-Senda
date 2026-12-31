/**
 * Rodada 60B — regressão focada dos achados R60A-01 (replay do Domicílio),
 * P4-01 (restore de backup de schema corrente com data legada) e P4-02
 * (prefixo de CNJ sem dígitos na planilha).
 * 100% Node puro, sem navegador, dados sintéticos, sem rede externa.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';

import { SecurityManager } from '../lib/security.mjs';
import { mergeExternalIntimations } from '../lib/publications/intimation-merge.mjs';
import { normalizeExternalIntimationsForGate, resolveExternalCollection } from '../lib/publications/external-collection-gate.mjs';
import { normalizeDomicilioBatch } from '../lib/judicial/domicilio/domicilio-normalizer.mjs';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { CURRENT_SCHEMA_VERSION } from '../lib/state-migrations.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

const CNJ = '5000306-11.2026.8.21.0001';
const CNJ_DIGITS = CNJ.replace(/\D/g, '');
const CNJ_CONC = '50098765420244047200';
const baseState = (more = {}) => ({
  schemaVersion: CURRENT_SCHEMA_VERSION,
  dataVersion: CURRENT_SCHEMA_VERSION,
  terms: [], sources: [], processes: [], contacts: [], tasks: [], intimations: [], agenda: [], audit: [],
  settings: {}, configuration: {}, ...more
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function setupOfficeAdmin(baseUrl, username = 'advogada.teste') {
  const password = 'Senha-Teste-R60B-2026!';
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Advogada Teste',
    email: `${username}@example.test`,
    password
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();
  const usedSteps = new Map();
  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret, usedSteps)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  return {
    cookie,
    authHeaders: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': verified.csrfToken },
    stepUp: async () => ({ password, code: await freshTotp(setup.manualSecret, usedSteps) })
  };
}

async function readState(baseUrl, cookie) {
  const response = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

test('R60A-01: replay idêntico do Domicílio converge sem novidade e conteúdo novo atualiza', () => {
  const raw = {
    numeroComunicacao: 'R60B-UNIT-1',
    numeroProcesso: CNJ_DIGITS,
    dataComunicacao: '2026-09-20',
    tipoComunicacao: 'Intimação',
    texto: 'Teor sintético de teste.',
    prazo: '2026-09-30'
  };
  const stored = normalizeDomicilioBatch([raw], { collectedAt: '2026-09-20T10:00:00.000Z' }).intimations;
  assert.equal(stored.length, 1);
  const replayIncoming = normalizeDomicilioBatch([raw], { collectedAt: '2026-09-20T11:00:00.000Z' }).intimations;
  const replay = resolveExternalCollection(stored, replayIncoming, mergeExternalIntimations, normalizeExternalIntimationsForGate);
  assert.equal(replay.changed, false, 'replay idêntico não é mudança real');
  assert.strictEqual(replay.next, stored, 'sem novidade, preserva exatamente a lista atual');
  const mergedReplay = mergeExternalIntimations(stored, replayIncoming);
  assert.equal(mergedReplay[0].createdAt, '2026-09-20T10:00:00.000Z');
  assert.equal(mergedReplay[0].updatedAt, '2026-09-20T10:00:00.000Z');
  assert.equal(mergedReplay[0].sourceCollectedAt, '2026-09-20T10:00:00.000Z');

  const changedIncoming = normalizeDomicilioBatch(
    [{ ...raw, texto: 'Teor sintético atualizado.' }],
    { collectedAt: '2026-09-20T12:00:00.000Z' }
  ).intimations;
  const changed = resolveExternalCollection(stored, changedIncoming, mergeExternalIntimations, normalizeExternalIntimationsForGate);
  assert.equal(changed.changed, true, 'conteúdo diferente continua sendo atualização real');
  assert.equal(changed.next[0].text, 'Teor sintético atualizado.');
  assert.equal(changed.next[0].createdAt, '2026-09-20T10:00:00.000Z', 'createdAt original é preservado');
  assert.equal(changed.next[0].updatedAt, '2026-09-20T12:00:00.000Z', 'updatedAt acompanha a mudança real');
  assert.equal(changed.next[0].sourceCollectedAt, '2026-09-20T10:00:00.000Z', 'sourceCollectedAt original é preservado');
});

test('R60A-01: ingestão HTTP do Domicílio — replay idêntico e 10 envios concorrentes convergem para NO_CHANGES', async () => {
  const server = await startTestServer({ env: { BETA_DISABLE_AUTOMATIONS: 'true' } });
  try {
    const admin = await setupOfficeAdmin(server.baseUrl, 'advogada.domicilio');
    const seed = await postJson(`${server.baseUrl}/api/state`, { state: baseState(), revision: null }, admin.authHeaders);
    assert.equal(seed.status, 200);
    const collectorHeaders = { Authorization: `Bearer ${server.collectorToken}`, 'Content-Type': 'application/json' };
    const item = {
      numeroComunicacao: 'R60B-REPLAY-1',
      numeroProcesso: CNJ_DIGITS,
      dataComunicacao: '2026-09-20',
      tipoComunicacao: 'Intimação',
      texto: 'Teor sintético de replay.'
    };

    const firstRes = await postJson(`${server.baseUrl}/api/judicial/domicilio/ingest`, { comunicacoes: [item] }, collectorHeaders);
    assert.equal(firstRes.status, 200);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.persisted?.persisted, true, 'primeira ingestão persiste');
    const afterFirst = await readState(server.baseUrl, admin.cookie);
    const firstRecord = afterFirst.state.intimations.find(record => record.externalId === 'domicilio:R60B-REPLAY-1');
    assert.ok(firstRecord, 'registro normalizado nasce no acervo');

    await sleep(25);
    const secondRes = await postJson(`${server.baseUrl}/api/judicial/domicilio/ingest`, { comunicacoes: [item] }, collectorHeaders);
    assert.equal(secondRes.status, 200);
    const secondBody = await secondRes.json();
    assert.equal(secondBody.persisted?.persisted, false, 'replay idêntico não grava');
    assert.equal(secondBody.persisted?.reason, 'NO_CHANGES');
    const afterSecond = await readState(server.baseUrl, admin.cookie);
    assert.equal(afterSecond.revision, afterFirst.revision, 'revisão estável no replay idêntico');
    const replayRecords = afterSecond.state.intimations.filter(record => record.externalId === 'domicilio:R60B-REPLAY-1');
    assert.equal(replayRecords.length, 1, 'replay não duplica');
    for (const field of ['createdAt', 'updatedAt', 'sourceCollectedAt']) {
      assert.equal(replayRecords[0][field], firstRecord[field], `${field} estável no replay`);
    }

    await sleep(25);
    const changedRes = await postJson(`${server.baseUrl}/api/judicial/domicilio/ingest`, {
      comunicacoes: [{ ...item, texto: 'Teor sintético de replay atualizado.' }]
    }, collectorHeaders);
    assert.equal(changedRes.status, 200);
    const changedBody = await changedRes.json();
    assert.equal(changedBody.persisted?.persisted, true, 'conteúdo diferente persiste');
    const afterChanged = await readState(server.baseUrl, admin.cookie);
    assert.notEqual(afterChanged.revision, afterSecond.revision, 'mudança real avança a revisão');
    const changedRecord = afterChanged.state.intimations.find(record => record.externalId === 'domicilio:R60B-REPLAY-1');
    assert.equal(changedRecord.text, 'Teor sintético de replay atualizado.');
    assert.equal(changedRecord.createdAt, firstRecord.createdAt, 'createdAt original preservado na atualização');
    assert.notEqual(changedRecord.updatedAt, firstRecord.updatedAt, 'updatedAt avança na atualização real');
    assert.equal(changedRecord.sourceCollectedAt, firstRecord.sourceCollectedAt, 'sourceCollectedAt original preservado na atualização');

    const concItem = {
      numeroComunicacao: 'R60B-CONC-1',
      numeroProcesso: CNJ_CONC,
      dataComunicacao: '2026-09-21',
      tipoComunicacao: 'Intimação',
      texto: 'Teor sintético concorrente.'
    };
    const beforeConc = await readState(server.baseUrl, admin.cookie);
    const responses = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
      await sleep(index * 4);
      const response = await postJson(`${server.baseUrl}/api/judicial/domicilio/ingest`, { comunicacoes: [concItem] }, collectorHeaders);
      return { status: response.status, body: await response.json() };
    }));
    assert.deepEqual(responses.map(response => response.status), Array(10).fill(200), '10 ingestões concorrentes respondem 200');
    const persistedResponses = responses.filter(response => response.body?.persisted?.persisted === true);
    const noChangesResponses = responses.filter(response => response.body?.persisted?.persisted === false && response.body?.persisted?.reason === 'NO_CHANGES');
    assert.equal(persistedResponses.length, 1, 'apenas uma das 10 ingestões concorrentes grava');
    assert.equal(noChangesResponses.length, 9, 'as outras 9 convergem para NO_CHANGES');
    const afterConc = await readState(server.baseUrl, admin.cookie);
    const concRecords = afterConc.state.intimations.filter(record => record.externalId === 'domicilio:R60B-CONC-1');
    assert.equal(concRecords.length, 1, '10 envios concorrentes deixam um único registro');
    assert.equal(afterConc.revision, persistedResponses[0].body.persisted.revision, 'revisão final é a da única gravação real');
    assert.notEqual(afterConc.revision, beforeConc.revision, 'a primeira gravação real avança a revisão');
  } finally {
    await server.stop();
  }
});

test('P4-01: restore de backup v2 schema corrente converte filedAt DD/MM/AAAA e recusa datas inválidas e backup corrompido', async () => {
  const server = await startTestServer({
    env: {
      AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      AUTH_SESSION_SECRET: randomBytes(48).toString('base64url'),
      BETA_DISABLE_AUTOMATIONS: 'true'
    }
  });
  try {
    const admin = await setupOfficeAdmin(server.baseUrl, 'advogada.backup');
    const seed = await postJson(`${server.baseUrl}/api/state`, { state: baseState(), revision: null }, admin.authHeaders);
    assert.equal(seed.status, 200);
    const created = await postJson(`${server.baseUrl}/api/system/backup/create`, await admin.stepUp(), admin.authHeaders);
    const createdBody = await created.json();
    assert.equal(created.status, 200, JSON.stringify(createdBody));
    const workspaceId = createdBody.backupData.workspaceId;
    assert.ok(workspaceId);

    const manager = new SecurityManager({
      dataDirectory: server.dataDirectory,
      sessionSecret: server.sessionSecret,
      encryptionKey: server.encryptionKey,
      secureCookies: false
    });
    await manager.init();
    const backupFor = state => {
      const plaintext = JSON.stringify({ ...state, __backupWorkspaceId: workspaceId });
      return {
        format: 'atrium-encrypted-backup-v2',
        createdAt: new Date().toISOString(),
        appVersion: '3.6.0',
        workspaceId,
        encryptedState: manager.encrypt(plaintext, { aad: Buffer.from(`atrium-backup-v2:${workspaceId}`, 'utf8') }),
        checksum: createHash('sha256').update(plaintext).digest('hex')
      };
    };
    const restore = async backupData => {
      const response = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
        backupData,
        ...(await admin.stepUp())
      }, admin.authHeaders);
      return { status: response.status, body: await response.json() };
    };

    const br = await restore(backupFor(baseState({
      processes: [{ id: 'proc-br-backup-r60b', number: CNJ, filedAt: '05/01/2024', client: 'Cliente Teste' }]
    })));
    assert.equal(br.status, 200, JSON.stringify(br.body));
    const afterBr = await readState(server.baseUrl, admin.cookie);
    const proc = afterBr.state.processes.find(record => record.id === 'proc-br-backup-r60b');
    assert.ok(proc, 'processo restaurado está no acervo');
    assert.equal(proc.filedAt, '2024-01-05', 'DD/MM/AAAA legítimo vira ISO no restore');
    assert.equal(proc.legacyFiledAt, '05/01/2024', 'valor original preservado em legacyFiledAt');
    assert.equal(proc.number, CNJ);
    assert.equal(proc.client, 'Cliente Teste');
    assert.ok(
      Array.isArray(afterBr.state.migrationHistory)
      && afterBr.state.migrationHistory.some(entry => Array.isArray(entry.adjustments)
        && entry.adjustments.some(item => item.collection === 'processes' && item.id === 'proc-br-backup-r60b' && item.field === 'filedAt')),
      'ajuste de data registrado em migrationHistory'
    );

    const beforeInvalid = await readState(server.baseUrl, admin.cookie);
    const invalid = await restore(backupFor(baseState({
      processes: [
        { id: 'proc-inv-31-02-2026', number: CNJ, filedAt: '31/02/2026' },
        { id: 'proc-inv-2024-13-99', number: CNJ, filedAt: '2024-13-99' }
      ]
    })));
    assert.equal(invalid.status, 400, 'datas realmente inválidas (31/02/2026 e 2024-13-99) continuam recusadas');
    const afterInvalid = await readState(server.baseUrl, admin.cookie);
    assert.equal(afterInvalid.revision, beforeInvalid.revision, 'recusa de datas inválidas não altera o acervo');
    assert.equal(
      afterInvalid.state.processes.some(record => record.id.startsWith('proc-inv-')),
      false,
      'processos com datas inválidas não entram no acervo'
    );

    const beforeCorrupt = await readState(server.baseUrl, admin.cookie);
    const corrupt = await restore(backupFor(baseState({ contacts: { invalid: true } })));
    assert.equal(corrupt.status, 400, 'estrutura inválida no backup continua recusada');
    const afterCorrupt = await readState(server.baseUrl, admin.cookie);
    assert.equal(afterCorrupt.revision, beforeCorrupt.revision, 'backup corrompido não altera o acervo');

    const valid = backupFor(baseState({
      processes: [{ id: 'proc-tamper-r60b', number: CNJ, filedAt: '2024-01-05' }]
    }));
    const tampered = await restore({ ...valid, checksum: '0'.repeat(64) });
    assert.equal(tampered.status, 400, 'checksum divergente é recusado');
    const afterTamper = await readState(server.baseUrl, admin.cookie);
    assert.equal(afterTamper.revision, afterCorrupt.revision, 'backup adulterado não altera o acervo');
  } finally {
    await server.stop();
  }
});

test('P4-02: planilha avisa CNJ com zero dígitos antes do hífen, preserva o número e não avisa CNJ válido', async () => {
  const zeroDigits = '-90.2026.8.21.0001';
  const parsed = await parseUploadedSpreadsheet({
    filename: 'cnj-zero.csv',
    content: `Número do Processo;Cliente\n${zeroDigits};Cliente Teste`
  });
  assert.equal(parsed.processes.length, 1);
  assert.equal(parsed.processes[0].number, zeroDigits, 'número preservado sem mutação');
  assert.equal(parsed.processes[0].id.startsWith('proc-import-'), true, 'não é tratado como CNJ válido');
  assert.match(parsed.notices.join(' '), /CNJ inválido/, 'prefixo sem dígitos gera aviso de CNJ malformado');

  const valid = await parseUploadedSpreadsheet({
    filename: 'cnj-ok.csv',
    content: `Número do Processo;Cliente\n${CNJ};Cliente Teste\n${CNJ_DIGITS};Cliente Teste Dois`
  });
  assert.equal(valid.processes.length, 2);
  assert.equal(valid.processes[0].number, CNJ);
  assert.equal(valid.processes[1].number, CNJ_DIGITS);
  assert.doesNotMatch(valid.notices.join(' '), /CNJ inválido/, 'CNJ formal e 20 dígitos crus não geram aviso');
});
