/**
 * Rodada 47C — R47B-REV-01: replay de /api/sync com registro casado por alias
 * não pode gravar o estado oficial nem alterar a revisão. Mudança real (primeira
 * absorção de alias, campo atualizado, entrada nova) continua gravando e
 * incrementando a revisão. Sonda E2E sintética, sem rede e sem navegador.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { startTestServer, postJson } from './helpers.mjs';
import { generateTotp, SecurityManager } from '../lib/security.mjs';

console.log('--- Iniciando Teste E2E: revisão estável em replay de alias no sync ---');

const ENCRYPTION_KEY = randomBytes(32).toString('base64');
const SESSION_SECRET = randomBytes(48).toString('base64url');
const CNJ = '5067890-12.2026.8.21.0007';
const LEGACY_ID = 'int:eproc-teste:deadline:revisao47c-legado';
const NEW_ID = 'int:eproc-teste:deadline:revisao47c-novo';
const OTHER_ID = 'int:eproc-teste:deadline:revisao47c-outro';
const LEGACY_CONTACT_ID = 'contato-legado-r47d';
const LEGACY_PROCESS_ID = 'proc-legado-r47d';
const LEGACY_PROCESS_NUMBER = '5067890-12.2026.8.21.0009';
const LEGACY_CONTACT = { id: LEGACY_CONTACT_ID, name: 'Contato Legado Teste' };
const LEGACY_PROCESS = { id: LEGACY_PROCESS_ID, number: LEGACY_PROCESS_NUMBER };
const ADMIN_PASSWORD = 'Admin-Password-Alias-Stability-12345!';

const server = await startTestServer({
  env: { AUTH_ENCRYPTION_KEY: ENCRYPTION_KEY, AUTH_SESSION_SECRET: SESSION_SECRET }
});
const security = new SecurityManager({
  dataDirectory: server.dataDirectory,
  sessionSecret: SESSION_SECRET,
  encryptionKey: ENCRYPTION_KEY
});

async function readOfficialEnvelope() {
  const envelope = JSON.parse(await readFile(path.join(server.dataDirectory, 'app-state.json'), 'utf8'));
  return { revision: envelope.revision, state: JSON.parse(security.decrypt(envelope.encrypted)) };
}

try {
  let setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'admin_alias_sync',
    displayName: 'Administradora Alias Sync Teste',
    email: 'admin.alias.sync@example.test',
    password: ADMIN_PASSWORD
  });
  assert.equal(setupRes.status, 200);
  const setupData = await setupRes.json();
  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setupData.setupToken,
    code: generateTotp(setupData.manualSecret)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const authHeaders = { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken };

  // Estado oficial com o registro legado (anterior à troca de fallback de data).
  const seedRes = await postJson(`${server.baseUrl}/api/state`, {
    state: {
      intimations: [{
        id: LEGACY_ID,
        externalId: LEGACY_ID,
        process: CNJ,
        processNumber: CNJ,
        source: 'eproc Teste',
        title: 'Intimação legada do eproc',
        text: 'Teor sintético da intimação legada.',
        publishedAt: '2026-12-28',
        treatmentStatus: 'in_review',
        unread: false,
        deadline: '2027-01-25',
        deadlineSource: 'eproc',
        sourceDeadline: '2027-01-20',
        createdAt: '2026-12-28T02:10:00.000Z',
        updatedAt: '2026-12-28T02:10:00.000Z'
      }],
      tasks: [],
      processes: [LEGACY_PROCESS],
      contacts: [LEGACY_CONTACT],
      settings: {}
    },
    revision: null
  }, authHeaders);
  assert.equal(seedRes.status, 200, `seed oficial deve gravar (HTTP ${seedRes.status})`);
  const seeded = await readOfficialEnvelope();
  assert.equal(seeded.state.intimations.length, 1);
  assert.equal(seeded.state.contacts.length, 1, 'contato legado mínimo persiste no acervo');
  assert.equal(seeded.state.contacts[0].id, LEGACY_CONTACT_ID);
  assert.equal(Object.hasOwn(seeded.state.contacts[0], 'contactRole'), false, 'contato legado começa sem contactRole normalizado');
  assert.equal(Object.hasOwn(seeded.state.contacts[0], 'monitoredTermIds'), false, 'contato legado começa sem monitoredTermIds normalizado');
  assert.equal(seeded.state.processes.length, 1, 'processo legado mínimo persiste no acervo');
  assert.equal(seeded.state.processes[0].id, LEGACY_PROCESS_ID);
  assert.equal(Object.hasOwn(seeded.state.processes[0], 'source'), false, 'processo legado começa sem source normalizada');
  assert.equal(Object.hasOwn(seeded.state.processes[0], 'monitoredTermIds'), false, 'processo legado começa sem monitoredTermIds normalizado');

  const newIntimation = {
    id: NEW_ID,
    externalId: NEW_ID,
    sourceAliases: [LEGACY_ID],
    process: CNJ,
    processNumber: CNJ,
    source: 'eproc Teste',
    title: 'Intimação nova do eproc',
    text: 'Teor sintético da intimação nova.',
    publishedAt: '2026-12-27',
    treatmentStatus: 'untreated',
    unread: true,
    sourceDeadline: '2027-01-20',
    createdAt: '2026-12-28T02:30:00.000Z',
    updatedAt: '2026-12-28T02:30:00.000Z'
  };

  const ingestRes = await postJson(`${server.baseUrl}/api/ingest`, {
    intimations: [newIntimation]
  }, { Authorization: `Bearer ${server.collectorToken}` });
  assert.equal(ingestRes.status, 200, `ingest deve aceitar a coleta sintética (HTTP ${ingestRes.status})`);

  // 1. Primeiro sync: absorve o alias novo no registro legado e grava a revisão.
  const sync1 = await postJson(`${server.baseUrl}/api/sync`, {}, authHeaders);
  assert.equal(sync1.status, 200, `primeiro sync deve concluir (HTTP ${sync1.status})`);
  const afterFirst = await readOfficialEnvelope();
  assert.notEqual(afterFirst.revision, seeded.revision, 'primeira absorção de alias grava e incrementa a revisão');
  assert.equal(afterFirst.state.intimations.length, 1, 'registro casado por alias não duplica');
  const officialRecord = afterFirst.state.intimations[0];
  assert.equal(officialRecord.id, LEGACY_ID, 'ID legado permanece no registro oficial');
  assert.equal(officialRecord.externalId, LEGACY_ID, 'externalId legado permanece no registro oficial');
  assert.ok(officialRecord.sourceAliases?.includes(NEW_ID), 'ID novo fica registrado em sourceAliases');
  assert.equal(officialRecord.publishedAt, '2026-12-27', 'publicação atualiza para o dia civil de São Paulo');
  assert.equal(officialRecord.treatmentStatus, 'in_review', 'tratamento existente permanece');
  assert.equal(officialRecord.deadline, '2027-01-25', 'prazo existente permanece');
  assert.equal(officialRecord.deadlineSource, 'eproc', 'origem do prazo existente permanece');

  // 2. Replay sem novidade: mesmo estado oficial e mesma revisão, inclusive para
  // contato e processo legados que os helpers normalizariam ao fundir (R47D-REV-01).
  const replayLegacyRes = await postJson(`${server.baseUrl}/api/ingest`, {
    contacts: [LEGACY_CONTACT],
    processes: [LEGACY_PROCESS]
  }, { Authorization: `Bearer ${server.collectorToken}` });
  assert.equal(replayLegacyRes.status, 200, `ingest do replay legado deve ser aceito (HTTP ${replayLegacyRes.status})`);
  const sync2 = await postJson(`${server.baseUrl}/api/sync`, {}, authHeaders);
  assert.equal(sync2.status, 200, `segundo sync deve concluir (HTTP ${sync2.status})`);
  const afterSecond = await readOfficialEnvelope();
  assert.equal(afterSecond.revision, afterFirst.revision, 'replay por alias sem novidade não altera a revisão');
  assert.deepEqual(afterSecond.state.intimations, afterFirst.state.intimations, 'replay por alias sem novidade não grava mudança');
  assert.deepEqual(afterSecond.state.contacts, afterFirst.state.contacts, 'replay de contato legado não grava só para normalizar');
  assert.deepEqual(afterSecond.state.processes, afterFirst.state.processes, 'replay de processo legado não grava só para normalizar');
  assert.equal(Object.hasOwn(afterSecond.state.contacts[0], 'contactRole'), false, 'contato legado não recebe campo padrão em replay');
  assert.equal(Object.hasOwn(afterSecond.state.processes[0], 'monitoredTermIds'), false, 'processo legado não recebe campo padrão em replay');

  // 3. Mudança real (publicação atualizada + entrada nova) ainda grava e incrementa.
  const ingestChangeRes = await postJson(`${server.baseUrl}/api/ingest`, {
    intimations: [
      {
        ...newIntimation,
        title: 'Intimação nova atualizada',
        publishedAt: '2026-12-26',
        updatedAt: '2026-12-28T03:00:00.000Z'
      },
      {
        ...newIntimation,
        id: OTHER_ID,
        externalId: OTHER_ID,
        sourceAliases: undefined,
        title: 'Outra intimação nova',
        process: '5067890-12.2026.8.21.0008',
        processNumber: '5067890-12.2026.8.21.0008',
        publishedAt: '2026-12-26'
      }
    ],
    contacts: [{ ...LEGACY_CONTACT, source: 'DJEN', monitoredTermIds: ['termo-r47d'] }],
    processes: [{ ...LEGACY_PROCESS, court: 'TJRS' }]
  }, { Authorization: `Bearer ${server.collectorToken}` });
  assert.equal(ingestChangeRes.status, 200, `ingest de mudança real deve ser aceito (HTTP ${ingestChangeRes.status})`);
  const sync3 = await postJson(`${server.baseUrl}/api/sync`, {}, authHeaders);
  assert.equal(sync3.status, 200, `terceiro sync deve concluir (HTTP ${sync3.status})`);
  const afterThird = await readOfficialEnvelope();
  assert.notEqual(afterThird.revision, afterSecond.revision, 'mudança real ainda grava e incrementa a revisão');
  assert.equal(afterThird.state.intimations.length, 2, 'entrada nova é persistida sem duplicar o registro por alias');
  const updatedLegacy = afterThird.state.intimations.find(item => item.id === LEGACY_ID);
  const added = afterThird.state.intimations.find(item => item.id === OTHER_ID);
  assert.equal(updatedLegacy?.publishedAt, '2026-12-26', 'mudança real de publishedAt chega ao registro oficial');
  assert.equal(updatedLegacy?.title, 'Intimação nova atualizada', 'conteúdo atualizado chega ao registro oficial');
  assert.equal(updatedLegacy?.treatmentStatus, 'in_review', 'tratamento humano continua preservado na mudança real');
  assert.equal(updatedLegacy?.deadline, '2027-01-25', 'prazo humano continua preservado na mudança real');
  assert.ok(added, 'entrada nova é gravada no estado oficial');
  const updatedContact = afterThird.state.contacts.find(item => item.id === LEGACY_CONTACT_ID);
  const updatedProcess = afterThird.state.processes.find(item => item.id === LEGACY_PROCESS_ID);
  assert.equal(updatedContact?.source, 'DJEN', 'mudança real de contato legado continua gravando');
  assert.deepEqual(updatedContact?.monitoredTermIds, ['termo-r47d'], 'termo novo do contato legado é persistido');
  assert.equal(updatedProcess?.court, 'TJRS', 'mudança real de processo legado continua gravando');

  console.log('✓ Sync: replay por alias e de contato/processo legado mantém revisão estável e mudança real continua gravando.');
} finally {
  await server.stop();
}

console.log('\n[PASS] Revisão estável em replay de alias no sync validada.');
