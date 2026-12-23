/**
 * Rodada 30B — regressões dos 25 achados da auditoria 30A.
 * Todos os dados são sintéticos. Nenhum teste abre navegador.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { resolveDataDirectory } from '../lib/core/cli-environment.mjs';
import { resolveInstanceLockPaths } from '../lib/core/instance-lock.mjs';
import { exitCodeFor, parseFailOn } from '../lib/judicial-intelligence/security/report.mjs';
import { hmacIdentifier, loadExternalBlocklist, looksLikeRealCnj, scanBlockedIdentifiers } from '../lib/judicial-intelligence/security/blocked-identifiers-scanner.mjs';
import { HttpTransport } from '../lib/judicial-intelligence/core/http.mjs';
import { createDatajudProvider } from '../lib/judicial-intelligence/providers/datajud/index.mjs';
import { createPdpjProvider } from '../lib/judicial-intelligence/providers/pdpj/index.mjs';
import { runDatajudCheck, runPdpjProbe } from '../scripts/judicial-intelligence.mjs';
import { JudicialCredentialManager } from '../lib/judicial/credential-manager.mjs';
import { decryptBackupPlaintext } from '../lib/state-backup.mjs';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { createRequestGuard, parseHostHeader } from '../lib/http/request-guard.mjs';
import { parseLegacyMoney } from '../lib/legacy-state-normalizer.mjs';
import { CURRENT_SCHEMA_VERSION, resolveStrictSchemaVersion, runStateMigrations, validateAppState } from '../lib/state-migrations.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = 'Senha-Sintetica-R30B-2026!';
const SESSION_SECRET = randomBytes(48).toString('base64url');
const ENCRYPTION_KEY = randomBytes(32).toString('base64');
const LEGACY_VERSIONS = [
  { appVersion: '3.0.0', schemaVersion: 12 },
  { appVersion: '3.5.1', schemaVersion: 12 },
  { appVersion: '2.0.0', schemaVersion: 7 }
];

async function withDataDirectory(label, run) {
  const directory = await mkdtemp(path.join(tmpdir(), `senda-r30b-${label}-`));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function startServer(dataDirectory, env = {}) {
  return startTestServer({ dataDirectory, env: { AUTH_SESSION_SECRET: SESSION_SECRET, AUTH_ENCRYPTION_KEY: ENCRYPTION_KEY, ...env } });
}

async function openSecurity(dataDirectory) {
  const manager = new SecurityManager({ dataDirectory, sessionSecret: SESSION_SECRET, encryptionKey: ENCRYPTION_KEY, secureCookies: false });
  await manager.init();
  return manager;
}

async function setupMaster(server, username = 'titular_r30b') {
  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Titular Sintético',
    email: `${username.replaceAll('_', '.')}@example.test`,
    workspaceName: 'Escritório Sintético R30B',
    password: PASSWORD
  });
  const setup = await setupRes.json();
  assert.equal(setupRes.status, 200, JSON.stringify(setup));
  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, code: generateTotp(setup.manualSecret) });
  const verified = await verifyRes.json();
  assert.equal(verifyRes.status, 200, JSON.stringify(verified));
  return sessionFrom(verifyRes, verified, { secret: setup.manualSecret, recoveryCodes: [...(verified.recoveryCodes || [])], username });
}

function sessionFrom(response, payload, extra = {}) {
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).filter(value => !value.endsWith('=')).join('; ');
  const session = { ...extra, id: payload.user?.id, cookie, csrf: payload.csrfToken, headers: { Cookie: cookie, 'X-CSRF-Token': payload.csrfToken } };
  session.stepUp = async () => ({ password: PASSWORD, ...(session.secret ? { code: session.recoveryCodes?.shift() || await freshTotp(session.secret) } : {}) });
  return session;
}

/** Cenários com muitas partidas usam conta sem segundo fator: cada código TOTP só vale uma vez. */
async function disableMfa(dataDirectory) {
  const file = path.join(dataDirectory, 'security.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  for (const target of [stored, ...stored.users]) Object.assign(target, { encryptedTotp: null, mfaEnabled: false, recoveryHashes: [] });
  await writeFile(file, JSON.stringify(stored), { mode: 0o600 });
}

async function login(server, master) {
  const response = await postJson(`${server.baseUrl}/api/auth/login`, { username: master.username, password: PASSWORD, code: master.recoveryCodes?.shift() });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  return sessionFrom(response, payload, { secret: master.secret, recoveryCodes: master.recoveryCodes, username: master.username });
}

async function readState(server, session) {
  const response = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: session.cookie } });
  return { status: response.status, body: await response.json() };
}

async function writeLegacyEnvelope(dataDirectory, state, { appVersion, schemaVersion }) {
  const manager = await openSecurity(dataDirectory);
  await writeFile(path.join(dataDirectory, 'app-state.json'), JSON.stringify({
    version: 2,
    schemaVersion,
    appVersion,
    algorithm: 'aes-256-gcm',
    revision: `rev-${appVersion}`,
    updatedAt: '2026-12-01T12:00:00.000Z',
    encrypted: manager.encrypt(JSON.stringify({ ...state, schemaVersion, dataVersion: schemaVersion, appVersion }))
  }), { mode: 0o600 });
}

// Registros que as versões publicadas 3.0.0 a 3.5.1 gravavam e a validação atual recusa.
function legacyState() {
  return {
    settings: { officeName: 'Escritório Sintético R30B' },
    terms: [null, { id: 'term-1', name: 'Advogada Teste', registration: 'OAB/RS 000000', oabUf: 'RS', oabNumber: '000000' }],
    processes: [
      { id: 'proc-neg', number: '', client: 'Cliente Teste', responsible: 'Titular Sintético', feeAmount: -250, expenses: [{ id: 'exp-1', description: 'd'.repeat(700), amount: 10 }, null] },
      { id: 'proc-brl', number: '', client: 'Cliente Teste Dois', responsible: 'Titular Sintético', feeAmount: 'R$ 1.500,00' },
      null
    ],
    contacts: [{ id: 'cont-1', name: 'Cliente Teste', type: 'cliente' }],
    tasks: [{ id: 'task-1', title: 'Tarefa sintética', status: 'pendente' }],
    leads: [
      { id: 'lead-notes', client: 'Interessado Teste', status: 'novo', notes: 'n'.repeat(6000) },
      { id: 'lead-status', client: 'Interessado Teste Dois', status: 'contato' }
    ],
    officeExpenses: [{ id: 'exp-1', description: 'Despesa sintética', amount: 'R$ 10,50', status: 'pago', date: '2026-11-02' }],
    audit: [],
    intimations: []
  };
}

test('R30A-P0-01: normalização preserva o valor anterior, isola o irrecuperável e a gravação segue estrita', () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 13);
  for (const { appVersion, schemaVersion } of LEGACY_VERSIONS) {
    const original = { ...legacyState(), schemaVersion, dataVersion: schemaVersion, appVersion };
    const snapshot = JSON.stringify(original);
    const { state, adjustments, isolatedRecords, toVersion } = runStateMigrations(original, '3.6.1');
    assert.equal(JSON.stringify(original), snapshot, 'A migração não altera o estado recebido.');
    assert.equal(toVersion, CURRENT_SCHEMA_VERSION);
    assert.deepEqual(isolatedRecords, []);
    const byId = (collection, id) => state[collection].find(item => item.id === id);
    assert.equal(byId('processes', 'proc-neg').feeAmount, 0);
    assert.equal(byId('processes', 'proc-neg').legacyFeeAmount, -250);
    assert.equal(byId('processes', 'proc-brl').feeAmount, 1500);
    assert.equal(byId('processes', 'proc-brl').legacyFeeAmount, 'R$ 1.500,00');
    assert.equal(state.processes.length, 2);
    assert.equal(byId('leads', 'lead-notes').notes.length, 5000);
    assert.equal(byId('leads', 'lead-notes').legacyNotes.length, 6000);
    assert.equal(byId('leads', 'lead-status').status, 'novo');
    assert.equal(byId('leads', 'lead-status').legacyStatus, 'contato');
    assert.equal(byId('officeExpenses', 'exp-1').amount, 10.5);
    const [expense, ...others] = byId('processes', 'proc-neg').expenses;
    assert.deepEqual([expense.description.length, expense.legacyDescription.length, others.length], [500, 700, 0]);
    assert.ok(adjustments.some(item => item.collection === 'leads' && item.id === 'lead-notes'), 'O aviso traz coleção e id.');
    assert.doesNotThrow(() => validateAppState(state, CURRENT_SCHEMA_VERSION));
    const again = runStateMigrations(state, '3.6.1');
    assert.deepEqual(again.adjustments, [], 'Segunda abertura não ajusta nada.');
  }

  assert.throws(
    () => validateAppState({ ...legacyState(), terms: [], processes: [], officeExpenses: [], schemaVersion: 13, dataVersion: 13 }, 13),
    error => /leads/i.test(error.message) && error.message.includes('lead-notes') && error.recordId === 'lead-notes'
  );
  for (const [text, expected] of [['R$ 1.500,00', 1500], ['1,500.00', 1500], ['1500', 1500], ['0,5', 0.5], ['-10,00', -10], ['a combinar', null]]) {
    assert.equal(parseLegacyMoney(text), expected, text);
  }
});

test('R30A-P3-03: termos nulos e fonte sem id sobrevivem à cadeia de migrações', () => {
  const { state } = runStateMigrations({
    schemaVersion: 1,
    terms: [null, 'texto', { id: 't-1', name: 'Advogada Teste', registration: 'OAB/RS 000000' }],
    sources: [{ name: 'Fonte sintética sem identificador', url: 'https://example.test/fonte' }]
  }, '3.6.1');
  assert.deepEqual(state.terms.map(term => term.id), ['t-1']);
  const kept = state.sources.find(source => source.name === 'Fonte sintética sem identificador');
  assert.ok(kept?.id, 'A fonte permanece e recebe identificador.');
});

// Conta de titular sem segundo fator, preparada uma vez e copiada para cada cenário.
let seedPromise = null;
function seededSecurity() {
  seedPromise ||= withDataDirectory('seed', async dataDirectory => {
    const server = await startServer(dataDirectory);
    let username;
    try {
      ({ username } = await setupMaster(server));
    } finally {
      await server.stop();
    }
    await disableMfa(dataDirectory);
    return { username, content: await readFile(path.join(dataDirectory, 'security.json'), 'utf8') };
  });
  return seedPromise;
}

async function withSeededOffice(label, run) {
  const { username, content } = await seededSecurity();
  return withDataDirectory(label, async dataDirectory => {
    await writeFile(path.join(dataDirectory, 'security.json'), content, { mode: 0o600 });
    return run({ dataDirectory, master: { username } });
  });
}

async function withServer(dataDirectory, run, env = {}) {
  const server = await startServer(dataDirectory, env);
  try {
    return await run(server);
  } finally {
    await server.stop();
  }
}

test('R30A: atualização, recuperação e cópias de segurança pela API', { concurrency: 3 }, async t => {
  await seededSecurity();
  await Promise.all([
    t.test('P0-01: dados das versões anteriores abrem sem modo de recuperação', () => withSeededOffice('upgrade', async ({ dataDirectory, master }) => {
    for (const version of LEGACY_VERSIONS) {
      await writeLegacyEnvelope(dataDirectory, legacyState(), version);
      await withServer(dataDirectory, async server => {
        const session = await login(server, master);
        const { status, body } = await readState(server, session);
        assert.equal(status, 200);
                assert.equal(body.state.leads.length, 2);
        assert.equal(body.state.processes.length, 2);
        assert.match(server.output(), /leads.*lead-notes|lead-notes/, 'O registro do servidor cita coleção e id ajustados.');

        const invalid = structuredClone(body.state);
        invalid.leads[0].notes = 'n'.repeat(5001);
        const rejected = await postJson(`${server.baseUrl}/api/state`, { state: invalid, revision: body.revision }, session.headers);
        assert.ok([400, 422].includes(rejected.status), `POST /api/state continua estrito (${rejected.status}).`);
      });
    }
    const backupsOnDisk = (await readdir(dataDirectory, { recursive: true })).filter(name => /pre-migration/.test(name));
    assert.ok(backupsOnDisk.length >= LEGACY_VERSIONS.length, 'Cada atualização guarda cópia prévia.');

    })),
    t.test('REV30B-BLK-02: schemaVersion inválido vai para RECOVERY_REQUIRED e upgrades legítimos sobem em READY', () => withSeededOffice('invalid-schema', async ({ dataDirectory, master }) => {
      const manager = await openSecurity(dataDirectory);
      const invalidVersions = ['corrupt', 'v12', -1, 1.5, null, {}, '', false, true, []];

      assert.equal(resolveStrictSchemaVersion({ version: 1 }), 1);
      assert.equal(resolveStrictSchemaVersion({}), 1);
      assert.equal(resolveStrictSchemaVersion({ schemaVersion: 12 }), 12);
      assert.equal(resolveStrictSchemaVersion({ schemaVersion: '12' }), 12);
      assert.ok(Number.isNaN(resolveStrictSchemaVersion({ schemaVersion: null, version: 1 })), 'schemaVersion null não pode cair no fallback version.');

      for (const badVersion of invalidVersions) {
        assert.ok(Number.isNaN(resolveStrictSchemaVersion({ schemaVersion: badVersion })), `resolveStrictSchemaVersion deve rejeitar ${JSON.stringify(badVersion)}.`);
        assert.throws(() => validateAppState({ schemaVersion: badVersion }), /Versão de schema inválida/);
        assert.throws(() => runStateMigrations({ schemaVersion: badVersion }), /Versão de schema inválida/);

        const corruptPayload = {
          schemaVersion: badVersion,
          terms: 'NAO_E_ARRAY',
          processes: [{ id: 'p-bad', feeAmount: -999 }],
          leads: [{ id: 'l-bad', notes: 'x'.repeat(6000) }]
        };
        await writeFile(path.join(dataDirectory, 'app-state.json'), JSON.stringify({
          version: 2,
          schemaVersion: badVersion,
          algorithm: 'aes-256-gcm',
          revision: `rev-bad-${JSON.stringify(badVersion)}`,
          updatedAt: '2026-12-01T12:00:00.000Z',
          encrypted: manager.encrypt(JSON.stringify(corruptPayload))
        }), { mode: 0o600 });
        await withServer(dataDirectory, async server => {
          const session = await login(server, master);
          const { body } = await readState(server, session);
          assert.equal(body.stateStatus, 'RECOVERY_REQUIRED', `schemaVersion=${JSON.stringify(badVersion)} nunca deve subir como READY.`);
          assert.equal(body.recoveryDetails?.reason, 'INVALID_SCHEMA_VERSION');
          assert.ok(body.recoveryDetails?.file, 'Detalhes de recuperação devem informar o arquivo em quarentena.');
        });
      }
      const recoveryFiles = await readdir(path.join(dataDirectory, 'recovery'));
      assert.ok(recoveryFiles.length >= invalidVersions.length, `Estados com schemaVersion inválido devem ser movidos para quarentena (${recoveryFiles.join(', ')}).`);

      // Upgrades legítimos: version: 1 sem schemaVersion, pré-v1 sem nenhuma chave, e 3.5.1 (schemaVersion 12) -> v13.
      const legitimateCases = [
        { label: 'version-1', payload: { version: 1, terms: [], processes: [], contacts: [], tasks: [] } },
        { label: 'pre-v1', payload: { terms: [], processes: [], contacts: [], tasks: [] } },
        { label: 'v12-3.5.1', payload: { ...legacyState(), appVersion: '3.5.1', schemaVersion: 12, dataVersion: 12 } }
      ];
      for (const item of legitimateCases) {
        await writeFile(path.join(dataDirectory, 'app-state.json'), JSON.stringify({
          version: 2,
          algorithm: 'aes-256-gcm',
          revision: `rev-ok-${item.label}`,
          updatedAt: '2026-12-01T12:00:00.000Z',
          encrypted: manager.encrypt(JSON.stringify(item.payload))
        }), { mode: 0o600 });
        await withServer(dataDirectory, async server => {
          const session = await login(server, master);
          const { status, body } = await readState(server, session);
          assert.equal(status, 200);
          assert.equal(body.stateStatus, 'READY', `Caso legítimo ${item.label} deve subir em READY.`);
          assert.equal(body.state.schemaVersion, CURRENT_SCHEMA_VERSION);
        });
      }

      // Restore com schemaVersion inválido (null, "", false, []) deve ser rejeitado com HTTP 400.
      await withServer(dataDirectory, async server => {
        const session = await login(server, master);
        const created = await postJson(`${server.baseUrl}/api/system/backup/create`, await session.stepUp(), session.headers);
        assert.equal(created.status, 200);
        const validBackup = (await created.json()).backupData;
        for (const badVersion of [null, '', false, []]) {
          const badPlaintext = JSON.stringify({
            schemaVersion: badVersion,
            terms: [],
            processes: [],
            contacts: [],
            tasks: [],
            __backupWorkspaceId: validBackup.workspaceId
          });
          const badBackup = {
            ...validBackup,
            encryptedState: manager.encrypt(badPlaintext, { aad: `atrium-backup-v2:${validBackup.workspaceId}` }),
            checksum: createHash('sha256').update(badPlaintext).digest('hex')
          };
          const denied = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
            backupData: badBackup,
            confirmEmptyRestore: true,
            ...(await session.stepUp())
          }, session.headers);
          assert.equal(denied.status, 400, `Restore com schemaVersion=${JSON.stringify(badVersion)} deve retornar 400.`);
        }
      });
    })),
    t.test('P1-01, P1-02 e P3-04: cópia v2 de estado com mais de 8 MB é criada, restaurada e auditada', () => withSeededOffice('grande', async ({ dataDirectory, master }) => {
    // Estado grande: antes, o corpo da restauração estourava o limite de leitura.
    await withServer(dataDirectory, async server => {
      const session = await login(server, master);
      const current = await readState(server, session);
      const bigState = { terms: [], processes: [], contacts: [], tasks: [], audit: [], ...current.body.state };
      const text = 'Texto sintético de publicação. '.repeat(330);
      bigState.intimations = Array.from({ length: 880 }, (_, index) => ({
        id: `int-${index}`, title: `Publicação ${index}`, content: `${index} ${text}`, date: '2026-12-01', treatmentStatus: 'untreated'
      }));
      assert.ok(JSON.stringify(bigState).length > 8 * 1024 * 1024);
      const saved = await postJson(`${server.baseUrl}/api/state`, { state: bigState, revision: current.body.revision }, session.headers);
      assert.equal(saved.status, 200, await saved.clone().text());

      const created = await postJson(`${server.baseUrl}/api/system/backup/create`, await session.stepUp(), session.headers);
      const createdBody = await created.json();
      assert.equal(created.status, 200, JSON.stringify(createdBody).slice(0, 300));
      const bigBackup = createdBody.backupData;
      assert.equal(bigBackup.format, 'atrium-encrypted-backup-v2');
      assert.equal(JSON.stringify(bigBackup).includes('Texto sintético'), false);

      const restored = await postJson(`${server.baseUrl}/api/system/backup/restore`, { backupData: bigBackup, ...(await session.stepUp()) }, session.headers);
      assert.equal(restored.status, 200, await restored.clone().text());
      const after = await readState(server, session);
      assert.equal(after.body.state.intimations.length, 880);
      const actions = after.body.state.audit.map(entry => entry.action);
      assert.ok(actions.includes('Backup criado') && actions.includes('Backup restaurado'), 'Criação e restauração ficam na auditoria.');

      const tampered = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
        backupData: { ...bigBackup, format: 'atrium-encrypted-backup-v1' }, allowLegacyBackup: true, ...(await session.stepUp())
      }, session.headers);
      assert.equal(tampered.status, 400, 'v2 rebatizado de v1 não abre.');
    });

    })),
    t.test('P1-01 e P2-01: formato antigo com um e com dois escritórios, e cópia durante a recuperação', () => withSeededOffice('legado', async ({ dataDirectory, master }) => {
    // Formato antigo sem vínculo, com um só escritório e depois com dois.
    const manager = await openSecurity(dataDirectory);
    const legacyPlaintext = JSON.stringify({ ...legacyState(), schemaVersion: 12, dataVersion: 12 });
    const legacyBackup = {
      format: 'atrium-encrypted-backup-v1', createdAt: '2026-10-01T10:00:00.000Z', createdBy: 'titular_r30b', appVersion: '3.5.1', workspaceId: manager.state.defaultWorkspaceId,
      encryptedState: manager.encrypt(legacyPlaintext), checksum: createHash('sha256').update(legacyPlaintext).digest('hex')
    };
    const emptyPlaintext = JSON.stringify({ schemaVersion: 12, dataVersion: 12, terms: [], processes: [], contacts: [], tasks: [] });
    const emptyBackup = { ...legacyBackup, encryptedState: manager.encrypt(emptyPlaintext), checksum: createHash('sha256').update(emptyPlaintext).digest('hex') };

    const stateFile = path.join(dataDirectory, 'app-state.json');
    await writeFile(stateFile, '{"version":2,"encrypted":', { mode: 0o600 });
    await withServer(dataDirectory, async server => {
      const session = await login(server, master);
      const url = `${server.baseUrl}/api/system/backup`;
      assert.equal((await readState(server, session)).body.stateStatus, 'RECOVERY_REQUIRED');
      const blocked = await postJson(`${url}/create`, await session.stepUp(), session.headers);
      assert.equal(blocked.status, 423, 'Em recuperação, a cópia sairia vazia e é recusada.');

      const emptyDenied = await postJson(`${url}/restore`, { backupData: emptyBackup, allowLegacyBackup: true, ...(await session.stepUp()) }, session.headers);
      assert.equal(emptyDenied.status, 400);
      assert.match(await emptyDenied.text(), /confirmEmptyRestore/);
      assert.equal((await readState(server, session)).body.stateStatus, 'RECOVERY_REQUIRED');

      const noConfirmation = await postJson(`${url}/restore`, { backupData: legacyBackup, ...(await session.stepUp()) }, session.headers);
      assert.equal(noConfirmation.status, 400);
      assert.match(await noConfirmation.text(), /allowLegacyBackup/);

      const accepted = await postJson(`${url}/restore`, { backupData: legacyBackup, allowLegacyBackup: true, ...(await session.stepUp()) }, session.headers);
      assert.equal(accepted.status, 200, await accepted.clone().text());
      const recovered = await readState(server, session);
      assert.equal(recovered.body.state.leads.length, 2);
    });

    // Segundo escritório: o formato antigo não comprova a origem e é sempre recusado.
    const securityFile = path.join(dataDirectory, 'security.json');
    const stored = JSON.parse(await readFile(securityFile, 'utf8'));
    stored.workspaces.push({ id: 'ws-00000000-0000-4000-8000-000000000002', name: 'Escritório Sintético Dois', status: 'active', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
    await writeFile(securityFile, JSON.stringify(stored), { mode: 0o600 });
    await withServer(dataDirectory, async server => {
      const session = await login(server, master);
      const denied = await postJson(`${server.baseUrl}/api/system/backup/restore`, { backupData: legacyBackup, allowLegacyBackup: true, ...(await session.stepUp()) }, session.headers);
      assert.equal(denied.status, 400);
      assert.match(await denied.text(), /mais de um escritório/);
      assert.equal((await readState(server, session)).body.state.leads.length, 2, 'O acervo não muda.');
    });
    }))
  ]);
});

test('R30A-P3-01: arquivo de contas com itens inválidos abre; contas sem configuração concluída falham fechado', async () => {
  await withDataDirectory('security', async dataDirectory => {
    const securityFile = path.join(dataDirectory, 'security.json');
    const user = { id: 'usr-1', username: 'titular_r30b', displayName: 'Titular Sintético', role: 'master_admin', status: 'active', salt: 'c2FsdA==', passwordHash: 'aGFzaA==', workspaceId: 'ws-default' };
    const damaged = {
      configured: true, username: 'titular_r30b', users: [null, 'texto', { id: 'sem-login' }, user],
      trustedDevices: [null], pendingRegistrations: [null], pendingWorkspaceRegistrations: [null], teamInvitations: [null, 3],
      workspaces: [null, { id: 'ws-default', name: 'X', status: 'active' }], defaultWorkspaceId: 'ws-default',
      teams: [null, { id: 'team-1', name: 'Equipe', memberIds: 'invalido', workspaceId: 'ws-default' }]
    };
    const raw = JSON.stringify(damaged);
    await writeFile(securityFile, raw, { mode: 0o600 });
    const manager = await openSecurity(dataDirectory);
    assert.deepEqual(manager.state.users.map(item => item.username), ['titular_r30b']);
    assert.deepEqual(manager.state.teams.find(team => team.id === 'team-1').memberIds, []);
    assert.equal(manager.state.workspaces[0].name, 'X', 'Nome antigo curto é mantido.');
    const copies = await readdir(path.join(dataDirectory, 'recovery'));
    assert.equal(await readFile(path.join(dataDirectory, 'recovery', copies[0]), 'utf8'), raw, 'O original fica preservado.');
    await openSecurity(dataDirectory);
    assert.equal((await readdir(path.join(dataDirectory, 'recovery'))).length, 1, 'A segunda partida não acusa de novo.');

    await writeFile(securityFile, JSON.stringify({ ...damaged, workspaces: [{ id: 'ws-default', name: 'N'.repeat(300) }] }), { mode: 0o600 });
    assert.equal((await openSecurity(dataDirectory)).state.workspaces[0].name.length, 300);

    for (const configured of [false, undefined, 'true']) {
      const inconsistent = JSON.stringify({ ...damaged, users: [user], configured });
      await writeFile(securityFile, inconsistent, { mode: 0o600 });
      await assert.rejects(openSecurity(dataDirectory), error => error.code === 'SECURITY_STATE_CORRUPT');
      assert.equal(await readFile(securityFile, 'utf8'), inconsistent, 'O arquivo não é sobrescrito.');
    }
  });
});

test('R30A-P3-02: conta migrada da versão 1 mostra a contagem real de códigos de recuperação', async () => {
  await withDataDirectory('mfa', async dataDirectory => {
    await writeFile(path.join(dataDirectory, 'security.json'), JSON.stringify({
      configured: true, username: 'titular_r30b', displayName: 'Titular Sintético', salt: 'c2FsdA==', passwordHash: 'aGFzaA==', mfaEnabled: true,
      recoverySalt: 'c2FsdA==', recoveryHashes: ['aGFzaC0x', 'aGFzaC0y', 'aGFzaC0z']
    }), { mode: 0o600 });
    const manager = await openSecurity(dataDirectory);
    const user = manager.state.users[0];
    assert.equal(manager.getUserMfaStatus(user.username).recoveryCodesRemaining, 3);
  });
});

test('R30A-P3-05: etiqueta GCM encurtada é recusada mesmo quando seria válida', async () => {
  await withDataDirectory('gcm', async dataDirectory => {
    const manager = await openSecurity(dataDirectory);
    const payload = manager.encrypt('conteúdo sintético');
    assert.equal(manager.decrypt(payload), 'conteúdo sintético');
    const short = Buffer.from(payload.tag, 'base64').subarray(0, 4).toString('base64');
    assert.throws(() => manager.decrypt({ ...payload, tag: short }), /[Ee]tiqueta/);
    assert.throws(() => manager.decrypt({ ...payload, tag: undefined }), /[Ee]tiqueta/);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(ENCRYPTION_KEY, 'base64'), iv, { authTagLength: 4 });
    const ciphertext = Buffer.concat([cipher.update('forjado', 'utf8'), cipher.final()]);
    assert.throws(() => manager.decrypt({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }), /[Ee]tiqueta/);
  });
});

// ---------------------------------------------------------------------------
// Lote 2 — segurança web e autenticação
// ---------------------------------------------------------------------------

/** Requisição crua: `fetch` não deixa escolher `Host`. */
function rawRequest(server, { method = 'GET', url = '/api/auth/status', headers = {}, body = '' }) {
  const { port } = new URL(server.baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('R30A-P2-04: lista de hosts por modo de instalação', () => {
  assert.deepEqual(parseHostHeader('[::1]:4173'), { hostname: '::1', port: '4173' });
  assert.deepEqual(parseHostHeader('[::1]'), { hostname: '::1', port: '' });
  for (const bad of ['', '::1', '2001:db8::1', 'a b', 'host:99999', 'user@host', 'host/x', '[::1', 'a:b:c', '%zz', '[abc]:1']) assert.equal(parseHostHeader(bad), null, bad);

  const allowed = (guard, host) => {
    try { guard.assertHost({ headers: { host } }); return true; } catch { return false; }
  };
  const local = createRequestGuard({ bindHost: '127.0.0.1', env: {} });
  for (const host of ['127.0.0.1:4173', 'localhost', 'LOCALHOST:80', '[::1]:4173', '[::1]']) assert.equal(allowed(local, host), true, host);
  for (const host of ['::1', 'evil.example', '127.0.0.1.evil.example', '192.0.2.10']) assert.equal(allowed(local, host), false, host);
  const lan = createRequestGuard({ bindHost: '0.0.0.0', env: { ATRIUM_ALLOWED_HOSTS: 'atrium.lan:4173' } });
  assert.deepEqual(['192.0.2.10:4173', 'atrium.lan', 'evil.example'].map(host => allowed(lan, host)), [true, true, false]);
  const cloud = createRequestGuard({ bindHost: '0.0.0.0', cloudMode: true, env: { ATRIUM_APP_URL: 'https://app.example.test' } });
  assert.deepEqual(['app.example.test', 'evil.example'].map(host => allowed(cloud, host)), [true, false]);
  const undeclared = createRequestGuard({ bindHost: '0.0.0.0', cloudMode: true, env: {} });
  assert.equal(undeclared.enforceHost, false, 'Nuvem sem endereço declarado continua no ar e avisa na partida.');
});

test('R30A-P2-04 e P3-09: Host, Origin, Sec-Fetch-Site e Content-Type antes do login', () => withDataDirectory('guard', dataDirectory => withServer(dataDirectory, async server => {
  const { host } = new URL(server.baseUrl);
  const { port } = new URL(server.baseUrl);
  const setupBody = JSON.stringify({ username: 'invasor', password: PASSWORD });
  const json = { 'Content-Type': 'application/json' };
  const post = (headers, body = setupBody, url = '/api/auth/setup') => rawRequest(server, { method: 'POST', url, headers: { Host: host, ...json, ...headers }, body });

  for (const Host of [host, `localhost:${port}`, `[::1]:${port}`]) assert.equal((await rawRequest(server, { headers: { Host } })).status, 200, Host);
  assert.equal((await rawRequest(server, { url: '/api/health', headers: { Host: `[::1]:${port}` } })).status, 200, 'IPv6 com colchetes em /api/health deve retornar 200.');
  assert.equal((await rawRequest(server, { url: '/api/health', headers: { Host: '::1' } })).status, 400, 'IPv6 sem colchetes em /api/health deve retornar 400 (nunca 500).');
  for (const url of ['/api/auth/status', '/', '/api/health']) assert.equal((await rawRequest(server, { url, headers: { Host: 'evil.example' } })).status, 403, url);
  for (const Host of ['::1', 'a b', '[::1', 'host:99999', 'user@host']) assert.equal((await rawRequest(server, { headers: { Host } })).status, 400, Host);

  assert.equal((await post({ Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ Origin: 'null' })).status, 403);
  assert.equal((await post({ Origin: 'http://127.0.0.1:1' })).status, 403, 'Outra porta local é outra origem.');
  assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post({ Origin: 'https://evil.example' }, '{}', '/api/auth/login')).status, 403);
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    assert.equal((await rawRequest(server, { method, url: '/api/state', headers: { Host: host, Origin: 'https://evil.example' } })).status, 403, method);
  }
  assert.equal((await post({ 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await rawRequest(server, { method: 'POST', url: '/api/auth/setup', headers: { Host: host }, body: setupBody })).status, 415, 'Sem tipo declarado também é recusado.');
  assert.equal(JSON.parse((await rawRequest(server, { headers: { Host: host } })).body).configured, false);

  const legitimate = await post({ Origin: server.baseUrl, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({
    username: 'titular_r30b', displayName: 'Titular Sintético', email: 'titular.r30b@example.test', workspaceName: 'Escritório Sintético', password: PASSWORD
  }));
  assert.equal(legitimate.status, 200, legitimate.body);
}, { ATRIUM_BASE_URL: '', ATRIUM_APP_URL: '' })));

test('R30A-P2-04: origem de ATRIUM_FRONTEND_ORIGINS continua aceita', () => {
  const guard = createRequestGuard({ bindHost: '127.0.0.1', env: {}, allowedOrigins: new Set(['https://app.example.test']) });
  const headers = { host: '127.0.0.1:4173', origin: 'https://app.example.test', 'sec-fetch-site': 'cross-site' };
  assert.doesNotThrow(() => guard.assertMutationOrigin({ method: 'POST', headers }));
  assert.doesNotThrow(() => guard.assertMutationOrigin({ method: 'POST', headers: { host: 'app.example.test', origin: 'https://app.example.test' } }));
  assert.throws(() => guard.assertMutationOrigin({ method: 'POST', headers: { ...headers, origin: 'https://evil.example' } }), error => error.statusCode === 403);
});

test('R30A-P3-06 e P3-09: ativar a MFA troca a sessão; modelo do CNIS leva política restritiva', () => withSeededOffice('mfa-http', ({ dataDirectory, master }) => withServer(dataDirectory, async server => {
  const session = await login(server, master);
  const template = await fetch(`${server.baseUrl}/api/calc/cnis/template`, { headers: { Cookie: session.cookie } });
  assert.equal(template.status, 200);
  assert.equal(template.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
  await template.arrayBuffer();

  const started = await postJson(`${server.baseUrl}/api/auth/mfa/enroll`, { password: PASSWORD }, session.headers);
  const setup = await started.json();
  assert.equal(started.status, 200, JSON.stringify(setup));
  const enabled = await postJson(`${server.baseUrl}/api/auth/mfa/enable`, { password: PASSWORD, code: generateTotp(setup.manualSecret || setup.secret) }, session.headers);
  const payload = await enabled.json();
  assert.equal(enabled.status, 200, JSON.stringify(payload));
  assert.equal('token' in payload, false, 'O identificador da sessão só vai no cookie HttpOnly.');
  const next = sessionFrom(enabled, payload);
  assert.notEqual(next.cookie, session.cookie);
  const statusFor = async cookie => (await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: cookie } })).json()).authenticated;
  assert.equal(await statusFor(session.cookie), false, 'O cookie anterior à ativação deixa de valer.');
  assert.equal(await statusFor(next.cookie), true);
  assert.equal((await postJson(`${server.baseUrl}/api/auth/logout`, {}, next.headers)).status, 200, 'O novo token CSRF acompanha a sessão.');
})));

async function managerWithMaster(dataDirectory) {
  const { content } = await seededSecurity();
  await writeFile(path.join(dataDirectory, 'security.json'), content, { mode: 0o600 });
  return openSecurity(dataDirectory);
}

test('R30A-P2-02: conta inexistente custa o mesmo cálculo de senha', () => withDataDirectory('timing', async dataDirectory => {
  const manager = await managerWithMaster(dataDirectory);
  const measure = async (username, address) => {
    const started = performance.now();
    await assert.rejects(manager.login({ username, password: 'Senha-Errada-R30B-2026!' }, address), error => error.statusCode === 401);
    return performance.now() - started;
  };
  const samples = { known: [], unknown: [] };
  for (let index = 0; index < 4; index += 1) {
    samples.unknown.push(await measure(`ninguem_${index}`, `192.0.2.${index}`));
    samples.known.push(await measure(manager.state.users[0].username, `198.51.100.${index}`));
  }
  const best = values => Math.min(...values);
  assert.ok(best(samples.unknown) > best(samples.known) * 0.5, `inexistente ${best(samples.unknown).toFixed(1)} ms, existente ${best(samples.known).toFixed(1)} ms`);
}));

test('R30A-P2-03 e P3-08: troca de e-mail invalida o link pendente; redefinição libera a conta bloqueada', () => withDataDirectory('reset', async dataDirectory => {
  const manager = await managerWithMaster(dataDirectory);
  const user = manager.state.users[0];
  const oldLink = await manager.requestPasswordReset({ identifier: user.username }, '192.0.2.1');
  assert.equal(oldLink.delivered, true);
  await manager.updateCurrentUserProfile(user.username, { displayName: user.displayName, email: 'novo.titular@example.test', currentPassword: PASSWORD });
  await assert.rejects(manager.completePasswordReset({ token: oldLink.token, password: 'Outra-Senha-R30B-2026!' }, '192.0.2.1'), error => error.statusCode === 401);

  for (let index = 0; index < 30; index += 1) await manager.login({ username: user.username, password: 'errada' }, `192.0.2.${20 + index}`).catch(() => {});
  await assert.rejects(manager.login({ username: user.username, password: PASSWORD }, '192.0.2.10'), error => error.statusCode === 429, 'A conta precisa estar bloqueada para a prova valer.');
  const link = await manager.requestPasswordReset({ identifier: user.username }, '192.0.2.1');
  await manager.completePasswordReset({ token: link.token, password: 'Outra-Senha-R30B-2026!' }, '192.0.2.1');
  const session = await manager.login({ username: user.username, password: 'Outra-Senha-R30B-2026!' }, '192.0.2.10');
  assert.ok(session.token, 'Quem redefiniu a senha entra sem esperar o bloqueio.');
  assert.ok([...manager.loginAttempts.keys()].some(key => key.startsWith('address:192.0.2.2')), 'A contagem por endereço permanece.');
}));

test('R30A-P3-07: convite volta a valer se o cadastro expirar e some só quando termina', () => withDataDirectory('invite', async dataDirectory => {
  let manager = await managerWithMaster(dataDirectory);
  const { inviteToken, invitation } = await manager.createTeamInvitation({ displayName: 'Integrante Teste', email: 'integrante@example.test' });
  const accept = username => manager.acceptTeamInvitation({ inviteToken, username, password: PASSWORD });
  await accept('integrante_um');
  await assert.rejects(accept('integrante_dois'), error => error.statusCode === 401, 'Enquanto o cadastro corre, o link não abre outro.');
  assert.equal(manager.listTeamInvitations().length, 0);

  manager = await openSecurity(dataDirectory);
  assert.equal(manager.state.teamInvitations.length, 1, 'A reserva sobrevive ao reinício.');
  manager.state.pendingRegistrations[0].expiresAt = Date.now() - 1;
  manager.state.teamInvitations[0].pendingUntil = Date.now() - 1;
  assert.equal(manager.listTeamInvitations()[0].id, invitation.id);
  const retry = await accept('integrante_dois');
  const pending = manager.state.pendingRegistrations.find(item => item.username === 'integrante_dois');
  const done = await manager.verifyRegisteredUser({ setupToken: retry.setupToken, code: generateTotp(manager.decrypt(pending.encryptedTotp)) });
  assert.equal(done.status, 'active');
  assert.equal(manager.state.teamInvitations.length, 0);
  await assert.rejects(accept('integrante_tres'), error => error.statusCode === 401);

  const second = await manager.createTeamInvitation({ displayName: 'Integrante Revogado', email: 'revogado@example.test' });
  const started = await manager.acceptTeamInvitation({ inviteToken: second.inviteToken, username: 'integrante_rev', password: PASSWORD });
  await manager.revokeTeamInvitation(second.invitation.id);
  await assert.rejects(manager.verifyRegisteredUser({ setupToken: started.setupToken, code: '000000' }), error => error.statusCode === 401, 'Convite revogado encerra o cadastro em curso.');
}));

// ---------------------------------------------------------------------------
// Lote 3 — scripts de manutenção
// ---------------------------------------------------------------------------

const EMOJI = /\p{Extended_Pictographic}/u;

/** Ambiente sem variáveis herdadas de diretório de dados nem arquivo `.env` do repositório. */
function scriptEnv(overrides = {}) {
  const env = { ...process.env, KELLER_SKIP_COLLECTOR_ENV: 'true', ATRIUM_ENV_FILE: path.join(tmpdir(), 'senda-r30b-sem-env'), AUTH_SESSION_SECRET: SESSION_SECRET, AUTH_ENCRYPTION_KEY: ENCRYPTION_KEY, ...overrides };
  for (const key of ['JURISFLOW_DATA_DIR', 'KELLER_DATA_DIR', 'ATRIUM_DATA_DIR']) if (!(key in overrides)) delete env[key];
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

function runScript(script, args = [], { env = scriptEnv(), input = '', root = ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout, stderr, output: stdout + stderr }));
    child.stdin.end(input);
  });
}

async function writeWorkbook(file, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Dados');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  await workbook.xlsx.writeFile(file);
}

function cipher(dataDirectory) {
  return new SecurityManager({ dataDirectory, sessionSecret: SESSION_SECRET, encryptionKey: ENCRYPTION_KEY, secureCookies: false });
}

async function writeOfficeState(directory, dataDirectory, state) {
  await mkdir(directory, { recursive: true });
  const { state: current } = runStateMigrations({ schemaVersion: 1, terms: [], ...state }, '3.6.1');
  const file = path.join(directory, 'app-state.json');
  await writeFile(file, JSON.stringify({ version: 1, revision: 'rev-sintetica', encrypted: cipher(dataDirectory).encrypt(JSON.stringify(current)) }), { mode: 0o600 });
  return file;
}

async function readOfficeState(file, dataDirectory) {
  return JSON.parse(cipher(dataDirectory).decrypt(JSON.parse(await readFile(file, 'utf8')).encrypted));
}

/** Ocupa a trava de instância como o servidor faria, com um processo vivo que não é este. */
async function withRunningInstance(dataDirectory, run) {
  const { lockFile } = resolveInstanceLockPaths(dataDirectory);
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await writeFile(lockFile, String(holder.pid), { mode: 0o600 });
  try {
    return await run();
  } finally {
    holder.kill('SIGKILL');
    await rm(lockFile, { force: true });
  }
}

test('R30A-P1-03: importação respeita a trava, copia antes, valida e preserva registros e homônimos', () => withDataDirectory('import', async dataDirectory => {
  const file = await writeOfficeState(dataDirectory, dataDirectory, {
    contacts: [
      { id: 'cont-manual', name: 'Cliente Homônimo Teste', document: '000.000.001-91', email: 'manual@example.test', notes: 'Observação manual' },
      { id: 'cont-planilha', name: 'Cliente Planilha Teste', origin: 'Planilha', mobile: '(51) 90000-0001', favorite: true }
    ],
    processes: [{ id: 'proc-manual', number: '0000001-00.2026.8.21.0001', client: 'Cliente Homônimo Teste', stage: 'Recurso', source: 'Planilha', feeAmount: 100 }],
    tasks: [{ id: 'task-antiga', title: 'Tarefa de planilha anterior', status: 'concluida', source: 'Planilha' }]
  });
  const contacts = path.join(dataDirectory, 'contatos.xlsx');
  const processes = path.join(dataDirectory, 'processos.xlsx');
  await writeWorkbook(contacts, ['Nome', 'CPF/CNPJ', 'E-mail', 'Celular'], [
    ['Cliente Homônimo Teste', '000.000.002-72', 'outro@example.test', '(51) 90000-0009'],
    ['Outro Nome na Planilha', '00000000191', 'novo@example.test', '(51) 90000-0002'],
    ['Cliente Planilha Teste', '', 'planilha@example.test', '(51) 98888-0000']
  ]);
  await writeWorkbook(processes, ['Nome do cliente', 'Número do processo', 'Fase', 'Tribunal'], [['Cliente Planilha Teste', '00000010020268210001', 'Inicial', 'TJRS']]);
  const env = scriptEnv({ ATRIUM_DATA_DIR: dataDirectory });
  const before = await readFile(file, 'utf8');

  const blocked = await withRunningInstance(dataDirectory, () => runScript('import-spreadsheet.mjs', [contacts], { env }));
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.output, /servidor ATRIUM está em execução/);
  const unknown = path.join(dataDirectory, 'desconhecida.xlsx');
  await writeWorkbook(unknown, ['Coluna qualquer'], [['valor']]);
  assert.notEqual((await runScript('import-spreadsheet.mjs', [contacts, unknown], { env })).code, 0);
  assert.equal(await readFile(file, 'utf8'), before, 'Falha não altera o estado.');

  const imported = await runScript('import-spreadsheet.mjs', [contacts, processes], { env });
  assert.equal(imported.code, 0, imported.output);
  const summary = JSON.parse(imported.stdout);
  const state = await readOfficeState(file, dataDirectory);
  assert.equal(state.schemaVersion, CURRENT_SCHEMA_VERSION);
  const contact = id => state.contacts.find(item => item.id === id);
  assert.deepEqual([contact('cont-manual').name, contact('cont-manual').email, contact('cont-manual').notes, contact('cont-manual').mobile],
    ['Cliente Homônimo Teste', 'manual@example.test', 'Observação manual', '(51) 90000-0002'], 'Casado pelo documento: completa só o que faltava.');
  assert.deepEqual([contact('cont-planilha').mobile, contact('cont-planilha').favorite, contact('cont-planilha').email], ['(51) 90000-0001', true, 'planilha@example.test']);
  const homonym = state.contacts.find(item => item.document === '000.000.002-72');
  assert.ok(homonym && homonym.id !== 'cont-manual', 'Homônimo com outro documento vira contato próprio.');
  assert.equal(state.contacts.length, 3);
  assert.deepEqual(state.processes.map(item => [item.id, item.stage, item.feeAmount, item.court]), [['proc-manual', 'Recurso', 100, 'TJRS']]);
  assert.ok(state.tasks.some(item => item.id === 'task-antiga'), 'Importação anterior não é apagada.');

  assert.equal((await stat(summary.backup)).mode & 0o777, 0o600);
  const backup = JSON.parse(await readFile(summary.backup, 'utf8'));
  assert.equal(backup.format, 'atrium-encrypted-backup-v2');
  const { plaintext } = decryptBackupPlaintext(backup, { security: cipher(dataDirectory), workspaceId: 'ws-default' });
  assert.equal(JSON.parse(plaintext).contacts.length, 2, 'A cópia guarda o acervo anterior.');

  await runScript('import-spreadsheet.mjs', [contacts, processes], { env });
  assert.equal((await readOfficeState(file, dataDirectory)).contacts.length, 3, 'Repetir a importação não duplica.');
  const replaced = await runScript('import-spreadsheet.mjs', ['--replace-previous', processes], { env });
  assert.equal(replaced.code, 0, replaced.output);
  assert.equal((await readOfficeState(file, dataDirectory)).tasks.length, 0, 'A troca só ocorre a pedido.');
  assert.equal(existsSync(path.join(dataDirectory, 'security.json')), false);
}));

test('R30A-P2-05: redefinição judicial usa o .env, confere pré-requisitos e limpa todas as conexões', () => withDataDirectory('reset', async sandbox => {
  // O script altera a pasta do projeto; por isso roda em uma cópia descartável.
  const root = path.join(sandbox, 'projeto');
  for (const name of ['lib', 'js', 'scripts', 'package.json']) await cp(path.join(ROOT, name), path.join(root, name), { recursive: true });
  await symlink(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  await mkdir(path.join(root, 'collector', '.profile'), { recursive: true });
  await writeFile(path.join(root, 'collector', '.profile', 'sessao'), 'sintetica');
  const dataDirectory = path.join(sandbox, 'dados');
  await mkdir(path.join(dataDirectory, 'browser-profiles', 'usuario', 'portal'), { recursive: true });
  const envFile = path.join(sandbox, 'instalacao.env');
  await writeFile(envFile, `AUTH_SESSION_SECRET="${SESSION_SECRET}"\nAUTH_ENCRYPTION_KEY='${ENCRYPTION_KEY}'\nJURISFLOW_DATA_DIR=${dataDirectory}\n`);
  const env = scriptEnv({ ATRIUM_ENV_FILE: envFile, AUTH_SESSION_SECRET: undefined, AUTH_ENCRYPTION_KEY: undefined, KELLER_SKIP_COLLECTOR_ENV: undefined });
  const vault = new JudicialCredentialManager({ dataDirectory, securityManager: cipher(dataDirectory), workspaceId: 'ws-default', allowLegacyRootFallback: false, allowEnvironmentFallback: false });
  const filled = {
    certificate: { path: '/caminho/sintetico.pfx', passphrase: 'sintetica' }, totpSecrets: { portal: 'x' }, portalCredentials: { portal: { user: 'x' } },
    managedIdentities: { a: {} }, workspaces: { b: {} }, lastTotpValidation: { portal: 'ontem' }, allowAutomatedTotp: true, processAccessKeys: { mantida: 'sim' }
  };
  await vault.saveRawSecrets({ ...filled, certificate: null });
  const denied = await runScript('reset-judicial-connections.mjs', [], { env, root });
  assert.notEqual(denied.code, 0);
  assert.match(denied.output, /certificado A1 não está configurado/);
  assert.equal((await vault.readRawSecrets()).allowAutomatedTotp, true, 'Pré-requisito ausente não altera o cofre.');

  await vault.saveRawSecrets(filled);
  const portals = path.join(root, 'collector', 'portals.json');
  await writeFile(portals, '{ inválido');
  assert.notEqual((await runScript('reset-judicial-connections.mjs', [], { env, root })).code, 0);
  assert.deepEqual((await vault.readRawSecrets()).totpSecrets, { portal: 'x' }, 'A lista de portais é lida antes do cofre.');
  await rm(portals);

  const done = await runScript('reset-judicial-connections.mjs', [], { env, root });
  assert.equal(done.code, 0, done.output);
  const secrets = await vault.readRawSecrets();
  for (const field of ['totpSecrets', 'portalCredentials', 'managedIdentities', 'workspaces', 'lastTotpValidation']) assert.deepEqual(secrets[field], {}, field);
  assert.equal(secrets.allowAutomatedTotp, false);
  assert.ok(secrets.connectionsResetAt);
  assert.deepEqual(secrets.certificate, filled.certificate);
  assert.deepEqual(secrets.processAccessKeys, filled.processAccessKeys);
  assert.equal(existsSync(path.join(dataDirectory, 'browser-profiles')), false);
  assert.deepEqual(await readdir(path.join(root, 'collector', '.profile')), []);
  const preferences = JSON.parse(await readFile(path.join(dataDirectory, 'judicial-portal-preferences.json'), 'utf8'));
  assert.deepEqual(JSON.parse(cipher(dataDirectory).decrypt(preferences.encrypted)).enabledIds, []);
  assert.equal(existsSync(path.join(dataDirectory, 'security.json')), false);
}));

test('R30A-P2-06: state-doctor lê o .env, segue a precedência do servidor e não grava no diagnóstico', () => withDataDirectory('doctor', async sandbox => {
  const dataDirectory = path.join(sandbox, 'dados');
  await writeOfficeState(dataDirectory, dataDirectory, { contacts: [{ id: 'cont-1', name: 'Cliente Teste' }] });
  const envFile = path.join(sandbox, 'instalacao.env');
  await writeFile(envFile, `AUTH_ENCRYPTION_KEY=${ENCRYPTION_KEY}\nATRIUM_DATA_DIR=${path.join(sandbox, 'errado')}\nJURISFLOW_DATA_DIR=${dataDirectory}\n`);
  const env = scriptEnv({ ATRIUM_ENV_FILE: envFile, AUTH_ENCRYPTION_KEY: undefined, AUTH_SESSION_SECRET: undefined });
  for (const command of ['status', 'validate', 'list-profiles']) {
    const result = await runScript('state-doctor.mjs', [command], { env });
    assert.equal(result.code, 0, result.output);
    assert.doesNotMatch(result.output, EMOJI);
    assert.deepEqual(await readdir(dataDirectory), ['app-state.json'], `${command} não cria arquivos.`);
  }
  assert.match((await runScript('state-doctor.mjs', ['status'], { env })).stdout, /contacts\s+1/);

  await writeLegacyEnvelope(dataDirectory, legacyState(), LEGACY_VERSIONS[1]);
  await rm(path.join(dataDirectory, 'security.json'), { force: true });
  const invalid = await runScript('state-doctor.mjs', ['validate'], { env });
  assert.equal(invalid.code, 1);
  assert.match(invalid.stdout, /proc-neg|lead-notes/, 'O registro com problema é identificado.');
  const migrated = await runScript('state-doctor.mjs', ['migrate'], { env });
  assert.equal(migrated.code, 0, migrated.output);
  assert.equal((await runScript('state-doctor.mjs', ['validate'], { env })).code, 0);
  assert.equal(existsSync(path.join(dataDirectory, 'security.json')), false);
  assert.equal((await runScript('state-doctor.mjs', ['inexistente'], { env })).code, 1);
  assert.equal(resolveDataDirectory('/raiz', { ATRIUM_DATA_DIR: '/a', KELLER_DATA_DIR: '/k', JURISFLOW_DATA_DIR: '/j' }), path.resolve('/j'));
}));

test('R30A-P2-07: deduplicação encontra os escritórios atuais, não grava no diagnóstico e respeita a trava', () => withDataDirectory('dedupe', async dataDirectory => {
  const env = scriptEnv({ ATRIUM_DATA_DIR: dataDirectory });
  const empty = await runScript('dedupe-contacts.mjs', ['--json'], { env });
  assert.notEqual(empty.code, 0, 'Sem escritório, o comando falha.');
  assert.deepEqual(await readdir(dataDirectory), []);

  const second = 'ws-00000000-0000-4000-8000-000000000002';
  const duplicated = prefix => [1, 2].map(index => ({ id: `${prefix}-${index}`, name: 'Cliente Duplicado Teste', document: '000.000.001-91' }));
  const files = {
    'ws-default': await writeOfficeState(dataDirectory, dataDirectory, { contacts: duplicated('a') }),
    [second]: await writeOfficeState(path.join(dataDirectory, 'workspaces', second), dataDirectory, { contacts: duplicated('b') })
  };
  await writeFile(path.join(dataDirectory, 'security.json'), JSON.stringify({ configured: true, defaultWorkspaceId: 'ws-default', workspaces: [{ id: 'ws-default' }, { id: second }, { id: '../fora' }] }));
  const listing = async () => (await readdir(dataDirectory, { recursive: true })).sort();
  const before = await listing();
  const contents = await Promise.all(Object.values(files).map(file => readFile(file, 'utf8')));
  const dryRun = await runScript('dedupe-contacts.mjs', ['--json'], { env });
  assert.equal(dryRun.code, 0, dryRun.output);
  assert.deepEqual(JSON.parse(dryRun.stdout).tenants.map(item => [item.id, item.autoRemoveCount]), [['ws-default', 1], [second, 1]]);
  assert.deepEqual(await listing(), before);
  assert.deepEqual(await Promise.all(Object.values(files).map(file => readFile(file, 'utf8'))), contents);

  const blocked = await withRunningInstance(dataDirectory, () => runScript('dedupe-contacts.mjs', ['--execute'], { env }));
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.output, /servidor ATRIUM está em execução/);

  const executed = await runScript('dedupe-contacts.mjs', ['--execute', '--json'], { env });
  assert.equal(executed.code, 0, executed.output);
  for (const entry of JSON.parse(executed.stdout).tenants) {
    assert.equal(entry.applied.removed, 1);
    assert.ok(existsSync(path.join(entry.backup, 'app-state.json')));
    assert.equal(existsSync(path.join(entry.backup, 'workspaces')), false, 'A cópia de um escritório não leva outro.');
    assert.equal((await readOfficeState(files[entry.id], dataDirectory)).contacts.length, 1);
  }
  assert.notEqual((await runScript('dedupe-contacts.mjs', ['--tenant', 'ws-inexistente'], { env })).code, 0);
}));

test('R30A-P3-10: --fail-on recusa nível desconhecido e aceita valor separado por espaço', () => withDataDirectory('audit', async project => {
  assert.throws(() => parseFailOn('hihg'), /desconhecido/);
  assert.throws(() => exitCodeFor({ findings: [] }, { failOn: 'tudo' }), /desconhecido/);
  assert.deepEqual([parseFailOn('HIGH'), parseFailOn(undefined), parseFailOn('none')], ['high', 'never', 'never']);
  await writeFile(path.join(project, '.gitignore'), '.env\ndata/\n');
  await writeFile(path.join(project, 'config.mjs'), ['const ', 'pass', "word = 'credencial-", "sintetica-999';\n"].join(''));
  const run = (...args) => runScript('audit-privacy.mjs', [`--root=${project}`, ...args]);
  assert.equal((await run('--fail-on', 'high')).code, 1);
  assert.equal((await run('--fail-on=high')).code, 1);
  assert.equal((await run()).code, 0);
  const [unknown, missing] = await Promise.all([run('--fail-on=hihg'), run('--fail-on')]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /hihg/);
  assert.equal(missing.code, 2);
}));

test('R30A-P3-11: judicial-intelligence executa datajud-check e pdpj-probe sem shadowing de process', async () => {
  const source = await readFile(path.join(ROOT, 'scripts', 'judicial-intelligence.mjs'), 'utf8');
  assert.doesNotMatch(source, /(?:const|let|var)\s+process\s*=/);

  const syntheticCnj = seq => {
    const tail = '20268217000';
    const dv = String(98 - Number(BigInt(`${seq}${tail}00`) % 97n)).padStart(2, '0');
    return `${seq}-${dv}.2026.8.21.7000`;
  };
  const cnjFound = syntheticCnj('5000101');
  const cnjFoundDigits = cnjFound.replace(/\D/g, '');
  const cnjMissing = syntheticCnj('5000102');

  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (req.method === 'POST' && req.url === '/api_publica_tjrs/_search') {
        const parsed = JSON.parse(bodyText || '{}');
        const queried = parsed?.query?.match?.numeroProcesso || parsed?.query?.term?.numeroProcesso || JSON.stringify(parsed);
        const hits = String(queried).includes(cnjFoundDigits)
          ? [{
            _source: {
              numeroProcesso: cnjFoundDigits,
              tribunal: 'TJRS',
              orgaoJulgador: { nome: '1ª Vara Sintética' },
              classe: { nome: 'Procedimento Comum Cível' },
              assuntos: [{ nome: 'Obrigação de Fazer' }],
              dataAjuizamento: '20260115100000',
              nivelSigilo: 0,
              movimentos: [{ codigo: 26, nome: 'Distribuição', dataHora: '2026-01-15T10:00:00.000Z' }]
            }
          }]
          : [];
        res.writeHead(200);
        res.end(JSON.stringify({ hits: { total: { value: hits.length }, hits } }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/v2/processos?')) {
        res.writeHead(200);
        res.end(JSON.stringify({
          total: 1,
          content: [{
            numeroProcesso: cnjFound,
            siglaTribunal: 'TJRS',
            classe: { nome: 'Procedimento Comum Cível' },
            nivelSigilo: 0
          }]
        }));
        return;
      }
      if (req.method === 'GET' && req.url === `/v2/processos/${cnjFoundDigits}`) {
        res.writeHead(200);
        res.end(JSON.stringify({
          numeroProcesso: cnjFound,
          siglaTribunal: 'TJRS',
          orgaoJulgador: { nome: '1ª Vara Sintética' },
          assuntos: [{ nome: 'Obrigação de Fazer' }],
          partes: [{ nome: 'Cliente Teste', polo: 'ATIVO' }],
          movimentos: [{ nome: 'Distribuição', dataHora: '2026-01-15T10:00:00.000Z' }],
          documentos: []
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });

  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    BETA_PROCESS_INTELLIGENCE: 'true',
    BETA_PDPJ_PROVIDER: 'true',
    BETA_DISABLE_AUTOMATIONS: 'false'
  };
  const transport = new HttpTransport({ allowLoopback: true, requireHttps: false, policy: { hostSpacingMs: 0, maxAttempts: 1 } });
  const capture = () => {
    let text = '';
    return { write: chunk => { text += String(chunk); }, read: () => text };
  };

  try {
    const datajudOut = capture();
    const datajudErr = capture();
    const datajudProvider = createDatajudProvider({ env, baseUrl, transport, apiKey: 'chave-sintetica-r30b' });
    await runDatajudCheck(['datajud-check', '--cnj', `${cnjFound},${cnjMissing}`], {
      env,
      provider: datajudProvider,
      stdout: datajudOut,
      stderr: datajudErr
    });
    assert.equal(datajudErr.read(), '');
    const datajudPayload = JSON.parse(datajudOut.read());
    assert.equal(datajudPayload.count, 2);
    assert.equal(datajudPayload.missing, 1);
    assert.equal(datajudPayload.results[0].status, 'FOUND');
    assert.equal(datajudPayload.results[0].cnj, cnjFoundDigits);
    assert.equal(datajudPayload.results[0].movementCount, 1);
    assert.equal(datajudPayload.results[1].status, 'NOT_FOUND');
    assert.equal(datajudPayload.results[1].cnj, cnjMissing);

    const jwtHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const jwtPayload = Buffer.from(JSON.stringify({ sub: 'sintetico', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    const syntheticToken = `${jwtHeader}.${jwtPayload}.assinatura-sintetica`;
    const pdpjOut = capture();
    const pdpjErr = capture();
    const pdpjProvider = createPdpjProvider({ env, baseUrl, transport, token: syntheticToken });
    await runPdpjProbe(['pdpj-probe', '--cnj', cnjFound], {
      env,
      provider: pdpjProvider,
      stdout: pdpjOut,
      stderr: pdpjErr
    });
    assert.equal(pdpjErr.read(), '');
    const pdpjPayload = JSON.parse(pdpjOut.read());
    assert.equal(pdpjPayload.found, 1);
    assert.equal(pdpjPayload.candidate.cnj, cnjFound);
    assert.equal(pdpjPayload.process.parties, 1);
    assert.equal(pdpjPayload.process.movements, 1);
  } finally {
    await new Promise(resolve => mockServer.close(resolve));
  }
});

test('R30A-P2-08: scanner de identificadores não guarda hashes sem chave e usa lista externa HMAC', () => withDataDirectory('blocklist', async sandbox => {
  const scannerSource = await readFile(path.join(ROOT, 'lib', 'judicial-intelligence', 'security', 'blocked-identifiers-scanner.mjs'), 'utf8');
  assert.doesNotMatch(scannerSource, /[0-9a-f]{64}/i, 'Nenhum hash fixo pode constar do código público.');
  assert.equal(await loadExternalBlocklist({}), null);

  const key = 'S'.repeat(32);
  const paddedKey = `  ${key}\n`;
  assert.throws(() => hmacIdentifier('998877', ' '.repeat(40)), /ATRIUM_PRIVACY_HMAC_KEY/);
  assert.throws(() => hmacIdentifier('998877', `   ${'S'.repeat(31)}   `), /ATRIUM_PRIVACY_HMAC_KEY/);
  assert.equal(hmacIdentifier('998877', paddedKey), hmacIdentifier('998877', key), 'hmacIdentifier normaliza espaços nas extremidades da chave.');

  const hashedCli = await runScript('audit-privacy.mjs', ['--hash-identifiers'], {
    env: scriptEnv({ ATRIUM_PRIVACY_HMAC_KEY: paddedKey }),
    input: '998877\n'
  });
  assert.equal(hashedCli.code, 0, hashedCli.output);
  const cliEntries = JSON.parse(hashedCli.stdout);
  assert.equal(cliEntries.length, 1);
  assert.equal(cliEntries[0].hmac, hmacIdentifier('998877', key));

  const blocklistPath = path.join(sandbox, 'blocklist.json');
  await writeFile(blocklistPath, JSON.stringify([
    { id: 'oab-teste', length: 6, hmac: cliEntries[0].hmac }
  ]));
  await assert.rejects(
    () => loadExternalBlocklist({ ATRIUM_PRIVACY_BLOCKLIST_FILE: blocklistPath, ATRIUM_PRIVACY_HMAC_KEY: 'curta' }),
    /ATRIUM_PRIVACY_HMAC_KEY/
  );
  await assert.rejects(
    () => loadExternalBlocklist({ ATRIUM_PRIVACY_BLOCKLIST_FILE: blocklistPath, ATRIUM_PRIVACY_HMAC_KEY: ' '.repeat(40) }),
    /ATRIUM_PRIVACY_HMAC_KEY/
  );
  const loaded = await loadExternalBlocklist({ ATRIUM_PRIVACY_BLOCKLIST_FILE: blocklistPath, ATRIUM_PRIVACY_HMAC_KEY: paddedKey });
  const hits = scanBlockedIdentifiers({ file: 'tests/probe.mjs', blocklist: loaded, lines: ["const x = 'OAB/RS 998.877';"] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].severity, 'CRITICAL');
  assert.equal(hits[0].evidence.includes('998877'), false);
}));

test('R30A-P2-09 e P2-10: CNJ fora das faixas sintéticas é bloqueado e fixtures autenticadas são sintéticas', async () => {
  const seq = '1234567';
  const tail = '20268210001';
  const dv = String(98 - Number(BigInt(`${seq}${tail}00`) % 97n)).padStart(2, '0');
  const outsideSynthetic = `${seq}-${dv}.2026.8.21.0001`;
  assert.equal(looksLikeRealCnj(outsideSynthetic), true);
  assert.equal(looksLikeRealCnj('5000101-34.2026.8.21.7000'), false);
  const findings = scanBlockedIdentifiers({ file: 'tests/probe.mjs', lines: [`const cnj = '${outsideSynthetic}';`] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, 'real-cnj');
  assert.equal(findings[0].evidence.includes(seq), false);

  for (const rel of [
    'tests/fixtures/authenticated/jfrs/process.html',
    'tests/fixtures/authenticated/jfrs/relatorio.html',
    'tests/fixtures/authenticated/trf4/process.html',
    'tests/fixtures/authenticated/trf4/relatorio.html'
  ]) {
    const html = await readFile(path.join(ROOT, rel), 'utf8');
    assert.ok(html.length > 100 && html.length < 70000, `${rel} deve ser fixture sintética mínima.`);
    assert.equal(scanBlockedIdentifiers({ file: rel, content: html }).length, 0, `${rel} não pode conter CNJ real.`);
  }
});
