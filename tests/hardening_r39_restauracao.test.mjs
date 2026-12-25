/**
 * Rodada 39B — restauração segura: R39A-P1-02, P1-05, P2-04 e P1-04.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SecurityManager } from '../lib/security.mjs';
import { CURRENT_SCHEMA_VERSION } from '../lib/state-migrations.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const PASSWORD = 'Senha-Titular-R39B-2026!';
const DAY_MS = 86_400_000;

async function office({ env = {} } = {}) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'r39b-restore-'));
  const keys = { AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'), AUTH_SESSION_SECRET: randomBytes(48).toString('base64url'), ...env };
  const context = { dataDirectory, keys, server: null, headers: null };
  context.start = async () => { context.server = await startTestServer({ dataDirectory, env: keys }); };
  context.stop = async () => { await context.server?.stop(); context.server = null; };
  context.end = async () => { await context.stop(); await rm(dataDirectory, { recursive: true, force: true }); };
  context.url = route => `${context.server.baseUrl}${route}`;
  context.post = (route, body = {}) => postJson(context.url(route), body, context.headers);
  context.get = route => fetch(context.url(route), { headers: context.headers });
  context.login = async () => {
    const res = await postJson(context.url('/api/auth/login'), { username: 'titular.r39', password: PASSWORD });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    context.headers = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': body.csrfToken };
  };
  context.crypto = async () => {
    const manager = new SecurityManager({ dataDirectory, sessionSecret: keys.AUTH_SESSION_SECRET, encryptionKey: keys.AUTH_ENCRYPTION_KEY, secureCookies: false });
    await manager.init();
    return manager;
  };
  context.stateFile = path.join(dataDirectory, 'app-state.json');
  context.writeState = async state => {
    const manager = await context.crypto();
    await writeFile(context.stateFile, JSON.stringify({
      version: 1, schemaVersion: state.schemaVersion, algorithm: 'aes-256-gcm', revision: randomBytes(18).toString('base64url'),
      encrypted: manager.encrypt(JSON.stringify(state)), updatedAt: new Date().toISOString()
    }));
  };
  context.state = async () => (await context.get('/api/state')).json();
  context.save = async edit => {
    const { state, revision } = await context.state();
    const next = edit(state);
    const res = await context.post('/api/state', { state: next, revision });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  context.backup = async () => {
    const res = await context.post('/api/system/backup/create', { password: PASSWORD });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body).slice(0, 300));
    return body;
  };
  context.restore = backupData => context.post('/api/system/backup/restore', { backupData, password: PASSWORD });

  await context.start();
  let res = await postJson(context.url('/api/auth/setup'), { username: 'titular.r39', displayName: 'Advogada Teste', email: 'titular.r39@example.test', password: PASSWORD });
  const setup = await res.json();
  assert.equal(res.status, 200, JSON.stringify(setup));
  res = await postJson(context.url('/api/auth/setup/verify'), { setupToken: setup.setupToken, skipMfa: true });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  context.headers = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': verified.csrfToken };
  res = await context.post('/api/state', { state: baseState(), revision: null });
  assert.equal(res.status, 200, await res.clone().text());
  return context;
}

function baseState(extra = {}) {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION, terms: [], sources: [], tasks: [], intimations: [], processes: [], agenda: [], audit: [], leads: [],
    contacts: [{ id: 'contato-base', name: 'Cliente Teste', type: 'pf' }], customPrompts: [], customLinks: [], configuration: {},
    settings: { officeName: 'Escritório Teste' }, ...extra
  };
}

// ============================================================================
// R39A-P1-02 — acervo gravado por versão mais nova
// ============================================================================

test('R39A-P1-02: restaurar sobre acervo de versão mais nova guarda o arquivo original e cancela se a cópia falhar', async () => {
  const context = await office();
  try {
    const { backupData } = await context.backup();
    await context.stop();
    await context.writeState(baseState({ schemaVersion: 99, contacts: [{ id: 'c-sentinela', name: 'SENTINELA-R39-FUTURO' }] }));
    const original = await readFile(context.stateFile);
    await context.start();
    await context.login();
    assert.equal((await context.state()).stateStatus, 'FUTURE_SCHEMA_ERROR');

    // `recovery` ocupado por um arquivo: a cópia não tem onde ficar.
    const recovery = path.join(context.dataDirectory, 'recovery');
    await rm(recovery, { recursive: true, force: true });
    await writeFile(recovery, 'ocupado');
    const refused = await context.restore(backupData);
    const refusedBody = await refused.json();
    assert.equal(refused.status, 503, JSON.stringify(refusedBody));
    assert.match(refusedBody.message, /restauração foi cancelada.*Nada foi alterado/);
    assert.ok((await readFile(context.stateFile)).equals(original), 'o acervo segue intacto quando a cópia falha');

    await rm(recovery);
    const restored = await context.restore(backupData);
    const body = await restored.json();
    assert.equal(restored.status, 200, JSON.stringify(body));
    assert.match(body.preservedFile, /^recovery\/app-state-pre-restore-.*\.json$/);
    assert.ok(body.message.includes(body.preservedFile));
    const preserved = await readFile(path.join(context.dataDirectory, body.preservedFile));
    assert.ok(preserved.equals(original), 'a cópia é o arquivo como estava no disco');
    if (process.platform !== 'win32') assert.equal((await stat(path.join(context.dataDirectory, body.preservedFile))).mode & 0o077, 0);
    const manager = await context.crypto();
    assert.match(manager.decrypt(JSON.parse(preserved).encrypted), /SENTINELA-R39-FUTURO/);

    const { state } = await context.state();
    assert.deepEqual(state.contacts.map(item => item.id), ['contato-base']);
    assert.ok(state.audit.some(entry => entry.action === 'Backup restaurado' && entry.detail.includes(body.preservedFile)));

    // Com o acervo legível, continua valendo a cópia preventiva em backups/, sem duplicar em recovery/.
    const again = await (await context.restore(backupData)).json();
    assert.equal(again.ok, true);
    assert.equal(again.preservedFile, undefined);
    assert.equal((await readdir(recovery)).length, 1);
    assert.equal((await readdir(path.join(context.dataDirectory, 'backups'))).filter(name => name.startsWith('safety-snapshot-')).length, 1);
  } finally {
    await context.end();
  }
});
