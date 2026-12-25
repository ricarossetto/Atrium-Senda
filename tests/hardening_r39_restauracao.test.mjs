/**
 * Rodada 39B — restauração segura: R39A-P1-02, P1-05, P2-04 e P1-04.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { nextDjenMarker, resolveDjenCaptureWindow, rewindDjenMarker } from '../lib/judicial/djen-window.mjs';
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

// ============================================================================
// R39A-P1-05 — marcador do DJEN na restauração
// ============================================================================

test('R39A-P1-05: a janela volta à data da cópia, com teto de 60 dias, e só fecha quando todos os termos foram lidos', () => {
  const now = new Date('2026-12-25T15:00:00.000Z');
  const marker = { initialCaptureCompletedAt: '2026-09-17T10:00:00.000Z', lastSuccessfulSyncAt: '2026-12-25T10:00:00.000Z', termCursor: 3 };
  assert.equal(resolveDjenCaptureWindow(marker, {}, now).lookbackDays, 2, 'o contrato de 2 dias não muda sem restauração');

  const rewound = rewindDjenMarker(marker, { backupCreatedAt: '2026-12-15T12:00:00.000Z', now });
  assert.equal(rewound.recoverSince, '2026-12-15T12:00:00.000Z');
  assert.equal(rewound.lastSuccessfulSyncAt, '2026-12-15T12:00:00.000Z');
  assert.equal(rewound.termCursor, 3);
  const window = resolveDjenCaptureWindow(rewound, {}, now);
  // Hoje (25) até 14/12: o dia da cópia pode ter publicação que saiu depois dela, e a véspera dá a folga de sempre.
  assert.deepEqual([window.initialCapture, window.lookbackDays, window.intimationLookbackDays], [false, 12, 12]);

  // Falha em um termo mantém a janela aberta; a captura completa volta aos 2 dias.
  const partial = nextDjenMarker(rewound, { completedAt: '2026-12-25T16:00:00.000Z', initialCaptureCompleted: false });
  assert.equal(resolveDjenCaptureWindow(partial, {}, now).lookbackDays, 12);
  const complete = nextDjenMarker(partial, { completedAt: '2026-12-25T17:00:00.000Z' });
  assert.equal('recoverSince' in complete, false);
  assert.equal(resolveDjenCaptureWindow(complete, {}, now).lookbackDays, 2);

  // Segunda restauração antes de sincronizar não encurta a lacuna aberta pela primeira.
  assert.equal(rewindDjenMarker(rewound, { backupCreatedAt: '2026-12-24T12:00:00.000Z', now }).recoverSince, '2026-12-15T12:00:00.000Z');
  for (const backupCreatedAt of ['2025-01-01T00:00:00.000Z', undefined, 'data inválida']) {
    assert.equal(resolveDjenCaptureWindow(rewindDjenMarker(marker, { backupCreatedAt, now }), {}, now).lookbackDays, 60, String(backupCreatedAt));
  }
  assert.equal(resolveDjenCaptureWindow(rewindDjenMarker(marker, { backupCreatedAt: '2030-01-01T00:00:00.000Z', now }), {}, now).lookbackDays, 2);
  assert.equal(resolveDjenCaptureWindow(rewindDjenMarker({}, { backupCreatedAt: '2026-12-24T12:00:00.000Z', now }), {}, now).lookbackDays, 60);
});

test('R39A-P1-05: a restauração recua o marcador geral e o particular, e é cancelada se não conseguir', async () => {
  const context = await office();
  try {
    const { backupData } = await context.backup();
    const createdAt = new Date(Date.now() - 10 * DAY_MS).toISOString();
    const files = ['djen-sync.json', 'djen-sync-private.json'].map(name => path.join(context.dataDirectory, name));
    const marker = { initialCaptureCompletedAt: '2026-01-01T10:00:00.000Z', lastSuccessfulSyncAt: new Date().toISOString() };
    for (const file of files) await writeFile(file, JSON.stringify(marker));
    const restored = await (await context.restore({ ...backupData, createdAt })).json();
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.deepEqual(restored.djen, { lookbackDays: 12, beyondLimit: false });
    assert.match(restored.message, /publicações dos últimos 12 dias/);
    for (const file of files) {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(saved.recoverSince, createdAt, file);
      assert.equal(saved.initialCaptureCompletedAt, marker.initialCaptureCompletedAt);
      assert.equal(resolveDjenCaptureWindow(saved).lookbackDays, 12);
    }

    const old = await (await context.restore({ ...backupData, createdAt: new Date(Date.now() - 90 * DAY_MS).toISOString() })).json();
    assert.deepEqual(old.djen, { lookbackDays: 60, beyondLimit: true });
    assert.match(old.message, /confira no DJEN/);

    // Marcador que não pode ser gravado: um diretório no lugar do arquivo.
    const { revision } = await context.state();
    await rm(files[0]);
    await mkdir(path.join(files[0], 'ocupado'), { recursive: true });
    const refused = await context.restore(backupData);
    assert.equal(refused.status, 503);
    assert.match((await refused.json()).message, /Nada foi alterado no acervo/);
    assert.equal((await context.state()).revision, revision);
  } finally {
    await context.end();
  }
});

// ============================================================================
// R39A-P2-04 — documentos do acervo × arquivos em disco
// ============================================================================

const ORPHANS = '/api/system/backup/orphan-documents';

async function upload(context, name, content, owner = { ownerType: 'contact', ownerId: 'contato-base' }) {
  const { revision } = await context.state();
  const res = await context.post('/api/documents', { ...owner, originalName: name, mime: 'text/plain', contentBase64: Buffer.from(content).toString('base64'), revision });
  const body = await res.json();
  assert.ok([201, 409].includes(res.status), JSON.stringify(body));
  return { status: res.status, body };
}
const blobNames = async context => (await readdir(path.join(context.dataDirectory, 'documents', 'blobs'))).sort();

test('R39A-P2-04: documento excluído depois da cópia volta como indisponível, com aviso, e o reenvio devolve o arquivo', async () => {
  const context = await office({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  try {
    const { body: { document } } = await upload(context, 'procuracao-sintetica.txt', 'conteudo sintetico A');
    const { body: { document: kept } } = await upload(context, 'contrato-sintetico.txt', 'conteudo sintetico B');
    const { backupData } = await context.backup();

    let { revision } = await context.state();
    let res = await context.post(`/api/documents/${document.id}/delete`, { revision });
    assert.equal(res.status, 200, await res.clone().text());
    ({ revision } = await context.state());
    res = await fetch(context.url(`/api/documents/${document.id}`), { method: 'DELETE', headers: { ...context.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ revision, confirm: true }) });
    assert.equal(res.status, 200, await res.clone().text());

    const restored = await (await context.restore(backupData)).json();
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.deepEqual(restored.documents, { unavailable: 1, orphans: 0, orphanBytes: 0 });
    assert.match(restored.message, /1 documento voltou sem o arquivo/);

    const documents = (await context.state()).state.documents;
    assert.ok(documents.find(item => item.id === document.id).contentUnavailableAt, 'o documento sem arquivo fica marcado');
    assert.equal(documents.find(item => item.id === kept.id).contentUnavailableAt, undefined);
    for (const route of ['content', 'preview']) {
      const gone = await context.get(`/api/documents/${document.id}/${route}`);
      assert.equal(gone.status, 410, route);
      assert.match((await gone.json()).message, /não está mais no servidor.*Envie o arquivo de novo/);
    }
    assert.equal((await context.get(`/api/documents/${kept.id}/content`)).status, 200);

    const again = await upload(context, 'procuracao-sintetica.txt', 'conteudo sintetico A');
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.document.id, document.id, 'o reenvio reaproveita o registro existente');
    assert.equal(again.body.document.contentUnavailableAt, undefined);
    assert.equal(await (await context.get(`/api/documents/${document.id}/content`)).text(), 'conteudo sintetico A');
    assert.equal((await upload(context, 'copia.txt', 'conteudo sintetico A')).status, 409, 'com o arquivo presente, conteúdo repetido continua recusado');
  } finally {
    await context.end();
  }
});

test('R39A-P2-04: arquivo incluído depois da cópia é listado, recuperado ou excluído pelo titular', async () => {
  const context = await office({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  try {
    const { backupData } = await context.backup();
    await context.save(state => ({ ...state, contacts: [...state.contacts, { id: 'contato-novo', name: 'Cliente Posterior', type: 'pf' }] }));
    const first = (await upload(context, 'laudo-sintetico.txt', 'laudo sintetico')).body.document;
    const second = (await upload(context, 'recibo-sintetico.txt', 'recibo sintetico')).body.document;
    const third = (await upload(context, 'anexo-sintetico.txt', 'anexo sintetico', { ownerType: 'contact', ownerId: 'contato-novo' })).body.document;

    const restored = await (await context.restore(backupData)).json();
    assert.equal(restored.documents.unavailable, 0);
    assert.equal(restored.documents.orphans, 3);
    assert.ok(restored.documents.orphanBytes > 0);
    assert.match(restored.message, /3 arquivos ficaram sem registro/);
    assert.equal((await context.state()).state.documents.length, 0);

    const listed = await (await context.get(ORPHANS)).json();
    assert.deepEqual(listed.documents.map(item => item.name).sort(), ['anexo-sintetico.txt', 'laudo-sintetico.txt', 'recibo-sintetico.txt']);
    assert.equal(listed.documents.find(item => item.name === 'anexo-sintetico.txt').needsOwner, true);
    // A lista guardada em disco não expõe nome de documento.
    const record = await readFile(path.join(context.dataDirectory, 'recovery', 'orphan-documents.json'), 'utf8');
    assert.doesNotMatch(record, /laudo-sintetico/);

    // Proteções: sem CSRF, sem senha, sem confirmação.
    const target = { checksum: second.checksum, confirm: true, password: PASSWORD };
    const { 'X-CSRF-Token': _csrf, ...withoutCsrf } = context.headers;
    assert.equal((await postJson(context.url(`${ORPHANS}/delete`), target, withoutCsrf)).status, 403);
    await context.login(); // sessão nova: sem confirmação de senha recente
    const unconfirmed = await context.post(`${ORPHANS}/delete`, { checksum: second.checksum, confirm: true });
    assert.equal(unconfirmed.status, 403);
    assert.equal((await unconfirmed.json()).code, 'REAUTH_REQUIRED');
    assert.equal((await context.post(`${ORPHANS}/delete`, { ...target, confirm: false })).status, 400);
    assert.equal((await context.post(`${ORPHANS}/delete`, { ...target, checksum: '../../security' })).status, 404);
    assert.equal((await blobNames(context)).length, 3);

    let res = await context.post(`${ORPHANS}/recover`, { checksum: first.checksum, password: PASSWORD });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await (await context.get(`/api/documents/${first.id}/content`)).text(), 'laudo sintetico');

    // O vínculo original não existe no acervo restaurado: é preciso escolher outro.
    res = await context.post(`${ORPHANS}/recover`, { checksum: third.checksum, password: PASSWORD });
    assert.equal(res.status, 409);
    res = await context.post(`${ORPHANS}/recover`, { checksum: third.checksum, ownerType: 'contact', ownerId: 'contato-base', password: PASSWORD });
    assert.equal(res.status, 200, await res.clone().text());

    res = await context.post(`${ORPHANS}/delete`, target);
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(!(await blobNames(context)).includes(`${second.checksum}.json`), 'o arquivo sai do disco');
    assert.deepEqual((await (await context.get(ORPHANS)).json()).documents, []);
    // Documento em uso nunca pode ser excluído por esta rota.
    assert.equal((await context.post(`${ORPHANS}/delete`, { ...target, checksum: first.checksum })).status, 404);

    const { state } = await context.state();
    assert.deepEqual(state.documents.map(item => item.id).sort(), [first.id, third.id].sort());
    assert.ok(state.audit.some(entry => entry.action === 'Arquivo sem registro excluído'));
    assert.ok(state.audit.some(entry => entry.action === 'Documento recuperado do disco'));
  } finally {
    await context.end();
  }
});
