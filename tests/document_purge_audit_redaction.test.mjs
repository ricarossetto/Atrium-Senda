import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { CURRENT_SCHEMA_VERSION, runStateMigrations } from '../lib/state-migrations.mjs';
import { generateTotp } from '../lib/security.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const TEST_PASSWORD = 'Senha-Sintetica-R75C!123';

async function setupMaster(baseUrl, username = 'master.r75c') {
  let res = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    password: TEST_PASSWORD,
    displayName: 'Advogada Teste R75C'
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
  return { cookie, headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }, totpSecret: setup.manualSecret };
}

async function createConversation(server) {
  const auth = await setupMaster(server.baseUrl);
  const initialState = runStateMigrations({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    dataVersion: CURRENT_SCHEMA_VERSION,
    contacts: [{ id: 'c-r75c', name: 'Cliente Teste R75C' }],
    processes: [
      { id: 'p-r75c', number: '5000000-00.2026.8.21.0001', client: 'Cliente Teste R75C', contactId: 'c-r75c' },
      { id: 'p-r75c-2', number: '5000000-00.2026.8.21.0002', client: 'Cliente Teste R75C', contactId: 'c-r75c' },
      { id: 'p-r75c-3', number: '5000000-00.2026.8.21.0003', client: 'Cliente Teste R75C', contactId: 'c-r75c' }
    ],
    audit: [{
      id: 'aud-unrelated-r75c',
      at: '2026-12-20T10:00:00.000Z',
      action: 'Login realizado',
      detail: 'Acesso sintético de teste R75C',
      actor: 'Advogada Teste R75C'
    }]
  }, 'test').state;
  let res = await postJson(`${server.baseUrl}/api/state`, { state: initialState, revision: null }, auth.headers);
  assert.equal(res.status, 200);
  let revision = (await res.json()).revision;

  const upload = async (originalName, ownerId = 'p-r75c') => {
    res = await postJson(`${server.baseUrl}/api/documents`, {
      revision,
      ownerType: 'process',
      ownerId,
      originalName,
      mime: 'text/plain',
      documentDate: '2026-12-20',
      contentBase64: Buffer.from(`Conteúdo sintético R75C para derivar PDF (${ownerId}/${originalName}).`, 'utf8').toString('base64')
    }, auth.headers);
    assert.equal(res.status, 201, await res.clone().text());
    const body = await res.json();
    revision = body.revision;
    return body.document;
  };

  const derive = async sourceId => {
    res = await postJson(`${server.baseUrl}/api/documents/${sourceId}/pdf`, { revision }, auth.headers);
    assert.equal(res.status, 201, await res.clone().text());
    const body = await res.json();
    revision = body.revision;
    return body.document;
  };

  const purge = async id => {
    res = await postJson(`${server.baseUrl}/api/documents/${id}/delete`, { revision }, auth.headers);
    assert.equal(res.status, 200, await res.clone().text());
    revision = (await res.json()).revision;
    res = await fetch(`${server.baseUrl}/api/documents/${id}`, {
      method: 'DELETE',
      headers: { ...auth.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision, confirm: true })
    });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json();
    revision = body.revision;
  };

  const envelope = async () => (await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: auth.cookie } })).json());
  const state = async () => (await envelope()).state;
  const saveState = async nextState => {
    const current = await envelope();
    res = await postJson(`${server.baseUrl}/api/state`, { state: nextState, revision: current.revision }, auth.headers);
    assert.equal(res.status, 200, await res.clone().text());
    revision = (await res.json()).revision;
    return revision;
  };

  return { auth, upload, derive, purge, envelope, state, saveState };
}

function findEntry(audit, action, documentId) {
  return (audit || []).find(entry => entry.action === action && entry.documentId === documentId);
}

async function withServer(fn) {
  const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  try {
    await fn(server);
  } finally {
    await server.stop();
  }
}

test('R75B-AUD-01: purgar só a origem redige o nome da origem na auditoria do PDF derivado', async () => {
  await withServer(async server => {
    const ctx = await createConversation(server);
    const sourceName = 'origem-sigilosa-r75c-alfa.txt';
    const source = await ctx.upload(sourceName);
    const derived = await ctx.derive(source.id);
    const derivedName = derived.name;
    assert.equal(derivedName.includes(sourceName), false);

    await ctx.purge(source.id);
    const state = await ctx.state();
    const auditBlob = JSON.stringify(state.audit || []);
    assert.equal(auditBlob.includes(sourceName), false, 'Nome da origem purgada não pode permanecer na auditoria.');
    const derivedEntry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.ok(derivedEntry);
    assert.equal(derivedEntry.detail, `${derivedName} · origem [documento removido:${source.id}]`);
    assert.ok(state.documents.some(doc => doc.id === derived.id), 'Purgar a origem não remove o derivado.');
    const purgeEntry = findEntry(state.audit, 'Documento excluído permanentemente', source.id);
    assert.ok(purgeEntry && purgeEntry.detail.includes(source.id), 'Evento de purga continua registrado de forma minimizada.');
    assert.ok(findEntry(state.audit, 'Login realizado'), 'Auditoria não relacionada permanece intacta.');
    assert.equal(state.audit.find(entry => entry.id === 'aud-unrelated-r75c').detail, 'Acesso sintético de teste R75C');
  });
});

test('R75B-AUD-01: purgar origem e depois derivado elimina ambos os nomes e preserva IDs nas entradas de purga', async () => {
  await withServer(async server => {
    const ctx = await createConversation(server);
    const sourceName = 'origem-sigilosa-r75c-beta.txt';
    const source = await ctx.upload(sourceName);
    const derived = await ctx.derive(source.id);
    const derivedName = derived.name;

    await ctx.purge(source.id);
    await ctx.purge(derived.id);
    const state = await ctx.state();
    const auditBlob = JSON.stringify(state.audit || []);
    for (const name of [sourceName, derivedName]) {
      assert.equal(auditBlob.includes(name), false, `Nome ${name} não pode permanecer na auditoria.`);
    }
    assert.equal(auditBlob.includes('origem-sigilosa-r75c'), false);
    const derivedEntry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(derivedEntry.detail, `[documento removido:${derived.id}] · origem [documento removido:${source.id}]`);
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', source.id).detail.includes(source.id));
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', derived.id).detail.includes(derived.id));
    assert.deepEqual(state.documents, []);
    assert.ok(findEntry(state.audit, 'Login realizado'));
  });
});

test('R75B-AUD-01: purgar derivado e depois origem redige o nome da origem na entrada já redigida do derivado', async () => {
  await withServer(async server => {
    const ctx = await createConversation(server);
    const sourceName = 'origem-sigilosa-r75c-gama.txt';
    const source = await ctx.upload(sourceName);
    const derived = await ctx.derive(source.id);
    const derivedName = derived.name;

    await ctx.purge(derived.id);
    let state = await ctx.state();
    let derivedEntry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(derivedEntry.detail, `[documento removido:${derived.id}] · origem ${sourceName}`, 'Origem ativa não é redigida ao purgar apenas o derivado.');
    assert.ok(state.documents.some(doc => doc.id === source.id));

    await ctx.purge(source.id);
    state = await ctx.state();
    const auditBlob = JSON.stringify(state.audit || []);
    assert.equal(auditBlob.includes(sourceName), false);
    assert.equal(auditBlob.includes('origem-sigilosa-r75c'), false);
    derivedEntry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(derivedEntry.detail, `[documento removido:${derived.id}] · origem [documento removido:${source.id}]`);
    assert.deepEqual(state.documents, []);
    assert.ok(findEntry(state.audit, 'Login realizado'));
  });
});


function decryptStateFile(envelope, keyBase64) {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyBase64, 'base64'), Buffer.from(envelope.encrypted.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.encrypted.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.encrypted.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
}

function encryptStateFile(state, keyBase64) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyBase64, 'base64'), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

function findEntryByDetail(audit, action, detail) {
  return (audit || []).find(entry => entry.action === action && entry.detail === detail);
}

test('R75D-AUD-01: purgar nome idêntico em p1 redige p1 e preserva p2 ativo com e sem derivado', async () => {
  await withServer(async server => {
    const ctx = await createConversation(server);
    const name = 'igual-r75d.txt';
    const sourceP1 = await ctx.upload(name, 'p-r75c');
    const derivedP1 = await ctx.derive(sourceP1.id);
    const sourceP2 = await ctx.upload(name, 'p-r75c-2');
    const derivedP2 = await ctx.derive(sourceP2.id);
    const sourceP3 = await ctx.upload(name, 'p-r75c-3');

    await ctx.purge(sourceP1.id);
    const state = await ctx.state();
    const purgedEntries = (state.audit || []).filter(entry => entry.documentId === sourceP1.id);
    assert.ok(purgedEntries.length > 0);
    for (const entry of purgedEntries) {
      assert.equal(entry.detail.includes(name), false, 'Nome do documento purgado deve sair de suas entradas de auditoria.');
    }
    assert.equal(findEntry(state.audit, 'Documento adicionado', sourceP1.id).detail, `[documento removido:${sourceP1.id}] · process:p-r75c`);
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', sourceP1.id));
    assert.equal(findEntry(state.audit, 'PDF documental derivado', derivedP1.id).detail, `${derivedP1.name} · origem [documento removido:${sourceP1.id}]`);
    assert.ok(state.documents.some(doc => doc.id === derivedP1.id));

    assert.equal(findEntry(state.audit, 'Documento adicionado', sourceP2.id).detail, `${name} · process:p-r75c-2`);
    assert.equal(findEntry(state.audit, 'PDF documental derivado', derivedP2.id).detail, `${derivedP2.name} · origem ${name}`);
    assert.equal(findEntry(state.audit, 'Documento adicionado', sourceP3.id).detail, `${name} · process:p-r75c-3`);
    assert.ok(state.documents.some(doc => doc.id === sourceP2.id));
    assert.ok(state.documents.some(doc => doc.id === derivedP2.id));
    assert.ok(state.documents.some(doc => doc.id === sourceP3.id));
    assert.ok(findEntry(state.audit, 'Login realizado'));
  });
});

test('R75D-AUD-01: purgar ato.txt em p1 não redige contrato-ato.txt nem contrato.txt ativos em p2', async () => {
  await withServer(async server => {
    const ctx = await createConversation(server);
    const source = await ctx.upload('ato.txt', 'p-r75c');
    const derived = await ctx.derive(source.id);
    const activeSource = await ctx.upload('contrato-ato.txt', 'p-r75c-2');
    const activeDerived = await ctx.derive(activeSource.id);
    const plainActive = await ctx.upload('contrato.txt', 'p-r75c-2');

    await ctx.purge(source.id);
    const state = await ctx.state();
    for (const entry of (state.audit || []).filter(item => item.documentId === source.id)) {
      assert.equal(entry.detail.includes('ato.txt'), false, 'Nome da origem purgada deve sair de suas entradas de auditoria.');
    }
    assert.equal(findEntry(state.audit, 'Documento adicionado', source.id).detail, `[documento removido:${source.id}] · process:p-r75c`);
    assert.equal(JSON.stringify(state.audit).includes(activeDerived.name), true, 'Nome do derivado ativo não pode ser mutilado.');
    assert.equal(findEntry(state.audit, 'PDF documental derivado', derived.id).detail, `${derived.name} · origem [documento removido:${source.id}]`);
    assert.equal(findEntry(state.audit, 'Documento adicionado', activeSource.id).detail, 'contrato-ato.txt · process:p-r75c-2');
    assert.equal(findEntry(state.audit, 'PDF documental derivado', activeDerived.id).detail, `${activeDerived.name} · origem contrato-ato.txt`);
    assert.equal(findEntry(state.audit, 'Documento adicionado', plainActive.id).detail, 'contrato.txt · process:p-r75c-2');
    assert.ok(findEntry(state.audit, 'Login realizado'));
  });
});

test('R75F-AUD-01: entrada legada de derivado purgado redige a origem após reabrir estado persistente', async () => {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'atrium-r75g-legacy-'));
  let server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  const runtime = { sessionSecret: server.sessionSecret, encryptionKey: server.encryptionKey };
  try {
    const ctx = await createConversation(server);
    const sourceName = 'origem-legado-r75g.txt';
    const source = await ctx.upload(sourceName);
    const derived = await ctx.derive(source.id);
    const activeSub = await ctx.upload(`contrato-${sourceName}`, 'p-r75c-2');
    await ctx.purge(derived.id);

    const persisted = await ctx.envelope();
    const legacyEntry = findEntry(persisted.state.audit, 'PDF documental derivado', derived.id);
    assert.ok(legacyEntry && legacyEntry.sourceDocumentId === source.id);
    assert.equal(legacyEntry.detail, `[documento removido:${derived.id}] · origem ${sourceName}`);
    const statePath = path.join(dataDirectory, 'app-state.json');
    const fileEnvelope = JSON.parse(await readFile(statePath, 'utf8'));
    const legacyState = decryptStateFile(fileEnvelope, runtime.encryptionKey);
    const persistedLegacyEntry = findEntry(legacyState.audit, 'PDF documental derivado', derived.id);
    assert.ok(persistedLegacyEntry && persistedLegacyEntry.sourceDocumentId === source.id);
    delete persistedLegacyEntry.sourceDocumentId;
    fileEnvelope.encrypted = encryptStateFile(legacyState, runtime.encryptionKey);
    await writeFile(statePath, JSON.stringify(fileEnvelope));
    await server.stop();

    server = await startTestServer({
      dataDirectory,
      env: {
        ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
        AUTH_SESSION_SECRET: runtime.sessionSecret,
        AUTH_ENCRYPTION_KEY: runtime.encryptionKey
      }
    });
    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'master.r75c',
      password: TEST_PASSWORD,
      code: generateTotp(ctx.auth.totpSecret, Math.floor(Date.now() / 30_000) + 1)
    });
    assert.equal(loginRes.status, 200, await loginRes.clone().text());
    const login = await loginRes.json();
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie, 'X-CSRF-Token': login.csrfToken };

    let envelope = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(findEntry(envelope.state.audit, 'PDF documental derivado', derived.id).sourceDocumentId, undefined);
    assert.equal(envelope.state.documents.some(doc => doc.id === derived.id), false);
    assert.ok(envelope.state.documents.some(doc => doc.id === source.id));

    let res = await postJson(`${server.baseUrl}/api/documents/${source.id}/delete`, { revision: envelope.revision }, headers);
    assert.equal(res.status, 200, await res.clone().text());
    envelope = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json();
    res = await fetch(`${server.baseUrl}/api/documents/${source.id}`, {
      method: 'DELETE',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: envelope.revision, confirm: true })
    });
    assert.equal(res.status, 200, await res.clone().text());
    const state = (await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()).state;

    const redactedEntry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(redactedEntry.detail, `[documento removido:${derived.id}] · origem [documento removido:${source.id}]`);
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', source.id)?.detail.includes(source.id));
    assert.equal(findEntry(state.audit, 'Documento adicionado', activeSub.id).detail, `contrato-${sourceName} · process:p-r75c-2`);
    assert.equal(findEntry(state.audit, 'Login realizado').detail, 'Acesso sintético de teste R75C');
  } finally {
    await server?.stop().catch(() => {});
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('R75H-AUD-01: purgar homônimo não relacionado não redige nem atribui ID a entrada legada de derivado purgado', async () => {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'atrium-r75i-legacy-'));
  let server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  const runtime = { sessionSecret: server.sessionSecret, encryptionKey: server.encryptionKey };
  try {
    const ctx = await createConversation(server);
    const name = 'colisao-legado-r75h.txt';
    const source = await ctx.upload(name, 'p-r75c');
    const derived = await ctx.derive(source.id);
    await ctx.purge(derived.id);

    const persisted = await ctx.envelope();
    const legacyEntry = findEntry(persisted.state.audit, 'PDF documental derivado', derived.id);
    assert.ok(legacyEntry && legacyEntry.sourceDocumentId === source.id);
    const statePath = path.join(dataDirectory, 'app-state.json');
    const fileEnvelope = JSON.parse(await readFile(statePath, 'utf8'));
    const legacyState = decryptStateFile(fileEnvelope, runtime.encryptionKey);
    const persistedLegacyEntry = findEntry(legacyState.audit, 'PDF documental derivado', derived.id);
    delete persistedLegacyEntry.sourceDocumentId;
    fileEnvelope.encrypted = encryptStateFile(legacyState, runtime.encryptionKey);
    await writeFile(statePath, JSON.stringify(fileEnvelope));
    await server.stop();

    server = await startTestServer({
      dataDirectory,
      env: {
        ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
        AUTH_SESSION_SECRET: runtime.sessionSecret,
        AUTH_ENCRYPTION_KEY: runtime.encryptionKey
      }
    });
    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'master.r75c',
      password: TEST_PASSWORD,
      code: generateTotp(ctx.auth.totpSecret, Math.floor(Date.now() / 30_000) + 1)
    });
    assert.equal(loginRes.status, 200, await loginRes.clone().text());
    const login = await loginRes.json();
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie, 'X-CSRF-Token': login.csrfToken };
    const getState = async () => (await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json());
    let envelope = await getState();
    let revision = envelope.revision;
    assert.equal(findEntry(envelope.state.audit, 'PDF documental derivado', derived.id).sourceDocumentId, undefined);

    const uploadAs = async (originalName, ownerId) => {
      const res = await postJson(`${server.baseUrl}/api/documents`, {
        revision,
        ownerType: 'process',
        ownerId,
        originalName,
        mime: 'text/plain',
        documentDate: '2026-12-20',
        contentBase64: Buffer.from(`Conteúdo sintético R75I (${ownerId}/${originalName}).`, 'utf8').toString('base64')
      }, headers);
      assert.equal(res.status, 201, await res.clone().text());
      const body = await res.json();
      revision = body.revision;
      return body.document;
    };
    const purgeAs = async id => {
      let res = await postJson(`${server.baseUrl}/api/documents/${id}/delete`, { revision }, headers);
      assert.equal(res.status, 200, await res.clone().text());
      revision = (await res.json()).revision;
      res = await fetch(`${server.baseUrl}/api/documents/${id}`, {
        method: 'DELETE',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, confirm: true })
      });
      assert.equal(res.status, 200, await res.clone().text());
      revision = (await res.json()).revision;
    };

    const activeSame = await uploadAs(name, 'p-r75c-2');
    const otherHomonym = await uploadAs(name, 'p-r75c-3');
    await purgeAs(otherHomonym.id);
    let state = (await getState()).state;
    let entry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(entry.detail, `[documento removido:${derived.id}] · origem ${name}`, 'Purgar homônimo não relacionado não pode mutar a entrada legada.');
    assert.equal(entry.sourceDocumentId, undefined, 'Purgar homônimo não relacionado não pode atribuir ID à entrada legada.');
    assert.ok(state.documents.some(doc => doc.id === source.id), 'Origem real continua ativa.');
    assert.ok(state.documents.some(doc => doc.id === activeSame.id), 'Homônimo ativo preservado.');
    assert.equal(findEntry(state.audit, 'Documento adicionado', source.id).detail, `${name} · process:p-r75c`);
    assert.equal(findEntry(state.audit, 'Documento adicionado', activeSame.id).detail, `${name} · process:p-r75c-2`);
    assert.equal(findEntry(state.audit, 'Documento adicionado', otherHomonym.id).detail, `[documento removido:${otherHomonym.id}] · process:p-r75c-3`);
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', otherHomonym.id)?.detail.includes(otherHomonym.id));

    await purgeAs(source.id);
    state = (await getState()).state;
    entry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(entry.detail, `[documento removido:${derived.id}] · origem ${name}`, 'Cenário ambíguo com homônimo ativo preserva a entrada legada.');
    assert.equal(entry.sourceDocumentId, undefined);
    assert.ok(state.documents.some(doc => doc.id === activeSame.id));
    assert.equal(findEntry(state.audit, 'Documento adicionado', activeSame.id).detail, `${name} · process:p-r75c-2`);
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', source.id)?.detail.includes(source.id));
    assert.ok(findEntry(state.audit, 'Login realizado'));
  } finally {
    await server?.stop().catch(() => {});
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('R75H-AUD-01: purgar derivado preenche sourceDocumentId em entrada legada e a origem casa por identidade', async () => {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'atrium-r75i-backfill-'));
  let server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  const runtime = { sessionSecret: server.sessionSecret, encryptionKey: server.encryptionKey };
  try {
    const ctx = await createConversation(server);
    const name = 'origem-backfill-r75h.txt';
    const source = await ctx.upload(name, 'p-r75c');
    const derived = await ctx.derive(source.id);
    const activeSame = await ctx.upload(name, 'p-r75c-2');

    const statePath = path.join(dataDirectory, 'app-state.json');
    const fileEnvelope = JSON.parse(await readFile(statePath, 'utf8'));
    const legacyState = decryptStateFile(fileEnvelope, runtime.encryptionKey);
    const persistedLegacyEntry = findEntry(legacyState.audit, 'PDF documental derivado', derived.id);
    assert.ok(persistedLegacyEntry && persistedLegacyEntry.sourceDocumentId === source.id);
    delete persistedLegacyEntry.sourceDocumentId;
    fileEnvelope.encrypted = encryptStateFile(legacyState, runtime.encryptionKey);
    await writeFile(statePath, JSON.stringify(fileEnvelope));
    await server.stop();

    server = await startTestServer({
      dataDirectory,
      env: {
        ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
        AUTH_SESSION_SECRET: runtime.sessionSecret,
        AUTH_ENCRYPTION_KEY: runtime.encryptionKey
      }
    });
    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'master.r75c',
      password: TEST_PASSWORD,
      code: generateTotp(ctx.auth.totpSecret, Math.floor(Date.now() / 30_000) + 1)
    });
    assert.equal(loginRes.status, 200, await loginRes.clone().text());
    const login = await loginRes.json();
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie, 'X-CSRF-Token': login.csrfToken };
    const getState = async () => (await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json());
    let envelope = await getState();
    let revision = envelope.revision;
    assert.equal(findEntry(envelope.state.audit, 'PDF documental derivado', derived.id).sourceDocumentId, undefined);
    assert.ok(envelope.state.documents.some(doc => doc.id === derived.id));

    const purgeAs = async id => {
      let res = await postJson(`${server.baseUrl}/api/documents/${id}/delete`, { revision }, headers);
      assert.equal(res.status, 200, await res.clone().text());
      revision = (await res.json()).revision;
      res = await fetch(`${server.baseUrl}/api/documents/${id}`, {
        method: 'DELETE',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, confirm: true })
      });
      assert.equal(res.status, 200, await res.clone().text());
      revision = (await res.json()).revision;
    };

    await purgeAs(derived.id);
    let state = (await getState()).state;
    let entry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(entry.sourceDocumentId, source.id, 'Purga do derivado restaura o vínculo por ID na entrada legada.');
    assert.equal(entry.detail, `[documento removido:${derived.id}] · origem ${name}`);

    await purgeAs(source.id);
    state = (await getState()).state;
    entry = findEntry(state.audit, 'PDF documental derivado', derived.id);
    assert.equal(entry.detail, `[documento removido:${derived.id}] · origem [documento removido:${source.id}]`, 'Origem casa por identidade mesmo com homônimo ativo.');
    assert.ok(state.documents.some(doc => doc.id === activeSame.id));
    assert.equal(findEntry(state.audit, 'Documento adicionado', activeSame.id).detail, `${name} · process:p-r75c-2`);
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', source.id)?.detail.includes(source.id));
    assert.ok(findEntry(state.audit, 'Login realizado'));
  } finally {
    await server?.stop().catch(() => {});
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('R75F-AUD-02: purgar documento redige entrada vinculada só por entityType/entityId sem tocar ativos', async () => {
  await withServer(async server => {
    const ctx = await createConversation(server);
    const name = 'recuperado-sigiloso-r75g.txt';
    const target = await ctx.upload(name, 'p-r75c');
    const activeSame = await ctx.upload(name, 'p-r75c-2');
    const activeSub = await ctx.upload(`contrato-${name}`, 'p-r75c-2');

    const envelope = await ctx.envelope();
    envelope.state.audit.unshift(
      {
        id: 'aud-recuperado-r75g', at: '2026-12-20T11:00:00.000Z', action: 'Documento recuperado do disco',
        detail: `${name} · 1 registro`, actor: 'Advogada Teste R75C', entityType: 'document', entityId: target.id
      },
      {
        id: 'aud-recuperado-r75g-ativo', at: '2026-12-20T11:01:00.000Z', action: 'Documento recuperado do disco',
        detail: `${name} · 1 registro`, actor: 'Advogada Teste R75C', entityType: 'document', entityId: activeSame.id
      },
      {
        id: 'aud-recuperado-r75g-sub', at: '2026-12-20T11:02:00.000Z', action: 'Documento recuperado do disco',
        detail: `contrato-${name} · 1 registro`, actor: 'Advogada Teste R75C', entityType: 'document', entityId: activeSub.id
      }
    );
    await ctx.saveState(envelope.state);
    await ctx.purge(target.id);
    const state = await ctx.state();

    const entryById = id => (state.audit || []).find(entry => entry.id === id);
    assert.equal(entryById('aud-recuperado-r75g').detail, `[documento removido:${target.id}] · 1 registro`);
    assert.equal(entryById('aud-recuperado-r75g-ativo').detail, `${name} · 1 registro`);
    assert.equal(entryById('aud-recuperado-r75g-sub').detail, `contrato-${name} · 1 registro`);
    assert.equal(findEntry(state.audit, 'Documento adicionado', target.id).detail, `[documento removido:${target.id}] · process:p-r75c`);
    assert.ok(findEntry(state.audit, 'Documento excluído permanentemente', target.id)?.detail.includes(target.id));
    assert.equal(findEntry(state.audit, 'Documento adicionado', activeSame.id).detail, `${name} · process:p-r75c-2`);
    assert.equal(findEntry(state.audit, 'Documento adicionado', activeSub.id).detail, `contrato-${name} · process:p-r75c-2`);
    assert.ok(findEntry(state.audit, 'Login realizado'));
  });
});
