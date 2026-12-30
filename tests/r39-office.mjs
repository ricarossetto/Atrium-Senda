/** Escritório sintético com servidor de verdade, para as suítes da rodada 39B. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SecurityManager } from '../lib/security.mjs';
import { CURRENT_SCHEMA_VERSION } from '../lib/state-migrations.mjs';
import { postJson, startTestServer } from './helpers.mjs';

export const PASSWORD = 'Senha-Titular-R39B-2026!';

export async function office({ env = {}, withState = true, copyFrom = null } = {}) {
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

  if (copyFrom) {
    await cp(copyFrom, dataDirectory, { recursive: true });
    await context.start();
    await context.login();
    return context;
  }
  await context.start();
  let res = await postJson(context.url('/api/auth/setup'), { username: 'titular.r39', displayName: 'Advogada Teste', email: 'titular.r39@example.test', password: PASSWORD });
  const setup = await res.json();
  assert.equal(res.status, 200, JSON.stringify(setup));
  res = await postJson(context.url('/api/auth/setup/verify'), { setupToken: setup.setupToken, skipMfa: true });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  context.headers = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': verified.csrfToken };
  if (!withState) return context;
  res = await context.post('/api/state', { state: baseState(), revision: null });
  assert.equal(res.status, 200, await res.clone().text());
  return context;
}

export function baseState(extra = {}) {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION, terms: [], sources: [], tasks: [], intimations: [], processes: [], agenda: [], audit: [], leads: [],
    contacts: [{ id: 'contato-base', name: 'Cliente Teste', type: 'pf' }], customPrompts: [], customLinks: [], configuration: {},
    settings: { officeName: 'Escritório Teste' }, ...extra
  };
}
