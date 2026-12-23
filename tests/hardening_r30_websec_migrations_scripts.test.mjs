/**
 * Rodada 30B — regressões dos 25 achados da auditoria 30A.
 * Todos os dados são sintéticos. Nenhum teste abre navegador.
 */
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { parseLegacyMoney } from '../lib/legacy-state-normalizer.mjs';
import { CURRENT_SCHEMA_VERSION, runStateMigrations, validateAppState } from '../lib/state-migrations.mjs';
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
