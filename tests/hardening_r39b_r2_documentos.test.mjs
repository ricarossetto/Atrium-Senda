/**
 * Rodada 39B-R2 — arquivo sem registro nunca abre documento particular: REV39B-BLK-02 e REV39B-OBS-04.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */
import assert from 'node:assert/strict';
import { readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createBackupFilesPanel } from '../js/features/backup-files.js';
import { describeOrphan, listOrphanFiles, mergeOrphanRecords, recoverOrphan } from '../lib/documents/document-reconciliation.mjs';
import { PASSWORD, baseState, office } from './r39-office.mjs';

const ORPHANS = '/api/system/backup/orphan-documents';
const OTHER = 'usuario-outra-pessoa';
const documentsEnv = { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } };
const privateContact = { id: 'contato-particular', name: 'SIGILO-R39-CONTATO', type: 'pf', scope: 'private', privateOwnerUserId: OTHER };

async function upload(context, name, content) {
  const { revision } = await context.state();
  const res = await context.post('/api/documents', { ownerType: 'contact', ownerId: 'contato-base', originalName: name, mime: 'text/plain', contentBase64: Buffer.from(content).toString('base64'), revision });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  return body.document;
}
const listOf = async context => (await context.get(ORPHANS)).json();
const recover = (context, checksum, extra = {}) => context.post(`${ORPHANS}/recover`, { checksum, password: PASSWORD, ...extra });
const remove = (context, checksum) => context.post(`${ORPHANS}/delete`, { checksum, confirm: true, password: PASSWORD });
const recordsFile = context => path.join(context.dataDirectory, 'recovery', 'orphan-documents.json');
const blobFiles = async context => (await readdir(path.join(context.dataDirectory, 'documents', 'blobs'))).sort();

/** Muda o acervo no disco, com o servidor parado: é assim que entra documento particular de outra pessoa. */
async function rewrite(context, edit) {
  await context.stop();
  const manager = await context.crypto();
  const stored = JSON.parse(manager.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted));
  await context.writeState(edit(stored));
  await context.start();
  await context.login();
}
/** Arquivo sem dados conhecidos só aparece depois de dez minutos. */
async function age(context) {
  const directory = path.join(context.dataDirectory, 'documents', 'blobs');
  for (const name of await readdir(directory)) {
    const file = path.join(directory, name);
    const old = new Date(Date.now() - 3_600_000);
    await utimes(file, old, old);
    const envelope = JSON.parse(await readFile(file, 'utf8'));
    if (envelope.updatedAt || envelope.createdAt) {
      for (const key of ['updatedAt', 'createdAt']) if (envelope[key]) envelope[key] = old.toISOString();
      await writeFile(file, JSON.stringify(envelope));
      await utimes(file, old, old);
    }
  }
}

test('REV39B-BLK-02: restaurar sobre acervo que não abriu não deixa vincular nenhum arquivo ao escritório', async () => {
  const context = await office(documentsEnv);
  try {
    const { backupData } = await context.backup();
    const secret = await upload(context, 'SIGILO-R39-laudo.txt', 'conteudo particular sintetico');
    await rewrite(context, state => ({
      ...state,
      contacts: [...state.contacts, privateContact],
      documents: state.documents.map(item => ({ ...item, ownerId: privateContact.id, scope: 'private', privateOwnerUserId: OTHER }))
    }));
    assert.equal((await context.state()).state.documents.length, 0, 'o titular não vê o documento particular de outra pessoa');

    await context.stop();
    await writeFile(context.stateFile, '{"version":1,"encrypted":"danificado"}');
    await context.start();
    await context.login();
    const restored = await (await context.restore(backupData)).json();
    assert.equal(restored.ok, true, JSON.stringify(restored));
    await age(context);

    const [item, ...rest] = (await listOf(context)).documents;
    assert.equal(rest.length, 0);
    assert.deepEqual([item.name, item.recoverable, item.needsOwner, item.known], ['Arquivo sem identificação', false, false, false]);
    assert.match(item.note, /pode ser de um documento particular/);
    for (const extra of [{}, { ownerType: 'contact', ownerId: 'contato-base' }]) {
      const refused = await recover(context, secret.checksum, extra);
      const body = await refused.text();
      assert.equal(refused.status, 409, body);
      assert.doesNotMatch(body, /SIGILO/);
    }
    assert.equal((await context.state()).state.documents.length, 0);
    assert.notEqual((await context.get(`/api/documents/${secret.id}/content`)).status, 200);

    // Enviar o original de novo continua possível: vale o sigilo do vínculo escolhido por quem tem o arquivo.
    const again = await upload(context, 'reenvio.txt', 'conteudo particular sintetico');
    assert.equal(again.checksum, secret.checksum);
    assert.deepEqual((await listOf(context)).documents, []);
  } finally {
    await context.end();
  }
});

test('REV39B-BLK-02: arquivo sem identificação pode ser excluído', async () => {
  const context = await office(documentsEnv);
  try {
    const { backupData } = await context.backup();
    const document = await upload(context, 'avulso.txt', 'conteudo avulso');
    await context.restore(backupData);
    await writeFile(recordsFile(context), JSON.stringify({ version: 1, encrypted: (await context.crypto()).encrypt('[]') }));
    await age(context);
    assert.equal((await listOf(context)).documents[0].known, false);
    const deleted = await remove(context, document.checksum);
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.deepEqual(await blobFiles(context), []);
  } finally {
    await context.end();
  }
});

test('REV39B-BLK-02: lista ilegível bloqueia a recuperação, não é apagada e é guardada na restauração seguinte', async () => {
  const context = await office(documentsEnv);
  try {
    const { backupData } = await context.backup();
    const document = await upload(context, 'contrato-sintetico.txt', 'conteudo A');
    const discarded = await upload(context, 'rascunho-sintetico.txt', 'conteudo B');
    await context.restore(backupData);
    await age(context);
    const intact = await readFile(recordsFile(context));
    assert.equal((await listOf(context)).warning, undefined);

    const manager = await context.crypto();
    const sealed = value => JSON.stringify({ version: 1, encrypted: manager.encrypt(value) });
    const [record] = JSON.parse(manager.decrypt(JSON.parse(intact).encrypted));
    const { privateOwnerUserId: _owner, ...withoutOwner } = record;
    const damaged = {
      'JSON cortado': '{"version":1,', 'vazio': '', 'cifra adulterada': JSON.stringify({ version: 1, encrypted: 'x'.repeat(80) }),
      'não é lista': sealed('{}'), 'item nulo': sealed('[null]'), 'item sem a indicação de sigilo': sealed(JSON.stringify([withoutOwner]))
    };
    for (const [name, content] of Object.entries(damaged)) {
      await writeFile(recordsFile(context), content);
      const listed = await listOf(context);
      assert.match(listed.warning, /não pôde ser lida/, name);
      assert.ok(listed.documents.length === 2 && listed.documents.every(item => !item.recoverable && item.name === 'Arquivo sem identificação'), name);
      const refused = await recover(context, document.checksum, { ownerType: 'contact', ownerId: 'contato-base' });
      assert.equal(refused.status, 423, `${name}: ${await refused.clone().text()}`);
      assert.equal(await readFile(recordsFile(context), 'utf8'), content, `${name}: a lista fica como estava`);
    }
    const lastDamage = damaged['item sem a indicação de sigilo'];

    // Excluir continua possível, e também não regrava a lista.
    assert.equal((await remove(context, discarded.checksum)).status, 200);
    assert.equal(await readFile(recordsFile(context), 'utf8'), lastDamage);

    // A restauração seguinte guarda a lista à parte antes de começar outra.
    const again = await (await context.restore(backupData)).json();
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.match(again.documents.preservedList, /^recovery\/orphan-documents-corrupt-.*\.json$/);
    assert.ok(again.message.includes(again.documents.preservedList));
    const preserved = path.join(context.dataDirectory, again.documents.preservedList);
    assert.equal(await readFile(preserved, 'utf8'), lastDamage);
    if (process.platform !== 'win32') assert.equal((await stat(preserved)).mode & 0o077, 0);
    const { files } = await (await context.get('/api/system/backup/files')).json();
    assert.ok(files.some(file => file.id === again.documents.preservedList && file.kind === 'recovery' && !file.expires));
    assert.equal((await recover(context, document.checksum)).status, 409);

    // Controle: com a lista íntegra, o documento do escritório volta.
    await writeFile(recordsFile(context), intact);
    const recovered = await recover(context, document.checksum);
    assert.equal(recovered.status, 200, await recovered.clone().text());
    assert.equal(await (await context.get(`/api/documents/${document.id}/content`)).text(), 'conteudo A');
  } finally {
    await context.end();
  }
});

test('REV39B-OBS-04: arquivo compartilhado com documento particular não volta ao escritório nem expõe nome', async () => {
  const context = await office(documentsEnv);
  try {
    const shared = await upload(context, 'SIGILO-R39-escritorio.txt', 'conteudo repetido');
    const own = await upload(context, 'SIGILO-R39-particular.txt', 'conteudo so particular');
    const common = await upload(context, 'SIGILO-R39-comum.txt', 'conteudo comum');
    // A cópia tem o contato particular; os documentos entram depois dela.
    await rewrite(context, state => ({ ...state, contacts: [...state.contacts, privateContact], documents: [] }));
    const { backupData } = await context.backup();
    const asPrivate = { ownerId: privateContact.id, scope: 'private', privateOwnerUserId: OTHER };
    await rewrite(context, state => ({
      ...state,
      documents: [shared, { ...shared, id: 'doc-particular-compartilhado', name: 'SIGILO-R39-outro.txt', ...asPrivate }, { ...own, ...asPrivate }, common]
    }));
    const restored = await (await context.restore(backupData)).json();
    assert.equal(restored.documents.orphans, 3, JSON.stringify(restored));

    const listed = (await listOf(context)).documents;
    const find = checksum => listed.find(item => item.checksum === checksum);
    assert.deepEqual([find(shared.checksum).name, find(shared.checksum).recoverable], ['Arquivo de documento particular', false]);
    assert.deepEqual([find(own.checksum).name, find(own.checksum).recoverable], ['Documento particular de outra pessoa', true]);
    assert.deepEqual([find(common.checksum).name, find(common.checksum).recoverable], ['SIGILO-R39-comum.txt', true]);

    for (const extra of [{}, { ownerType: 'contact', ownerId: 'contato-base' }]) {
      const refused = await recover(context, shared.checksum, extra);
      const body = await refused.text();
      assert.equal(refused.status, 409, body);
      assert.doesNotMatch(body, /SIGILO/);
    }
    // O documento só particular volta para a pessoa dele, e o titular segue sem vê-lo.
    const back = await recover(context, own.checksum, { ownerType: 'contact', ownerId: 'contato-base' });
    assert.equal(back.status, 200, await back.clone().text());
    assert.equal((await context.state()).state.documents.length, 0);
    assert.notEqual((await context.get(`/api/documents/${own.id}/content`)).status, 200);

    // A exclusão não deixa nome na auditoria, nem o de documento do escritório.
    for (const { checksum } of [shared, common]) assert.equal((await remove(context, checksum)).status, 200);
    await context.stop();
    const manager = await context.crypto();
    const stored = JSON.parse(manager.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted));
    const back2 = stored.documents.find(item => item.id === own.id);
    assert.deepEqual([back2.ownerId, back2.scope, back2.privateOwnerUserId], [privateContact.id, 'private', OTHER]);
    const audit = stored.audit.filter(entry => ['Arquivo sem registro excluído', 'Documento recuperado do disco'].includes(entry.action));
    assert.equal(audit.length, 3);
    assert.doesNotMatch(JSON.stringify(audit), /SIGILO/);
    assert.ok(audit.some(entry => entry.detail === `Arquivo ${common.checksum.slice(0, 12)}`));
  } finally {
    await context.end();
  }
});

test('REV39B-OBS-04: o vínculo do acervo atual decide se o documento particular continua particular', () => {
  const [a, b, text] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
  const state = { contacts: [{ id: 'c1' }, { id: 'c2', scope: 'private' }], documents: [] };
  const blobs = [a, b, text].map(checksum => ({ checksum, size: 1, updatedAt: '2026-01-01T00:00:00.000Z' }));
  const doc = (id, checksum, ownerId, extra = {}) => ({ id, checksum, ownerType: 'contact', ownerId, name: `SIGILO-${id}`, ...extra });
  const list = (documents, owners) => listOrphanFiles({ state, blobs, records: mergeOrphanRecords([], { documents }, state, { ownerUserIdOf: document => owners[document.id] || '' }) });
  const byChecksum = (orphans, checksum) => orphans.find(item => item.checksum === checksum);
  const ownerUserIdOf = document => (document.ownerId === 'c2' ? 'u2' : '');
  const attempt = (orphan, options = {}) => recoverOrphan(orphan, structuredClone(state), { storedChecksums: new Set([a, b, text]), ownerUserIdOf, ...options });

  // O contato era particular e, no acervo restaurado, é do escritório.
  const [changed] = list([doc('d1', a, 'c1')], { d1: 'u1' });
  assert.equal(describeOrphan(changed, { state, ownerUserIdOf }).recoverable, false);
  assert.throws(() => attempt(changed), { statusCode: 409 });

  // Texto extraído usado por documento particular e por outro do escritório.
  const ocr = { intelligence: { ocr: { checksum: text } } };
  const withoutOriginals = listOrphanFiles({
    state, blobs: blobs.filter(blob => blob.checksum === text),
    records: mergeOrphanRecords([], { documents: [doc('d2', a, 'c2', ocr), doc('d3', b, 'c1', ocr)] }, state, { ownerUserIdOf })
  });
  assert.deepEqual(withoutOriginals.map(item => describeOrphan(item, { state, ownerUserIdOf })).map(item => [item.name, item.recoverable]), [['Arquivo de documento particular', false]]);

  // Documento do escritório não é entregue ao contato particular de outra pessoa.
  const officeOrphan = byChecksum(list([doc('d4', b, 'contato-que-saiu')], {}), b);
  assert.equal(describeOrphan(officeOrphan, { state, ownerUserIdOf }).needsOwner, true);
  assert.throws(() => attempt(officeOrphan, { owner: { ownerType: 'contact', ownerId: 'c2' } }), { statusCode: 409 });
  assert.equal(attempt(officeOrphan, { owner: { ownerType: 'contact', ownerId: 'c1' } }).length, 1);
  assert.equal(attempt(officeOrphan, { owner: { ownerType: 'contact', ownerId: 'c2' }, isOwnPrivate: owner => owner === 'u2' }).length, 1);
});

test('REV39B-BLK-02: a tela explica por que o arquivo não pode ser recuperado', async () => {
  const region = { innerHTML: '', addEventListener() {}, querySelector: () => null };
  const answers = {
    files: { ok: true, files: [], totalBytes: 0, retention: { days: 0, keep: 3, options: [{ days: 0, expired: 0 }] } },
    'orphan-documents': { ok: true, totalBytes: 1, warning: 'Lista <ilegível>.', documents: [{ checksum: 'a', name: 'Arquivo sem identificação', size: 1, recoverable: false, needsOwner: false, note: 'Motivo <b>.' }] }
  };
  const panel = createBackupFilesPanel({
    store: { state: baseState() }, byId: id => (id === 'backupFilesRegion' ? region : null), windowRef: {},
    fetchFn: async url => ({ ok: true, json: async () => answers[url.split('/').pop()] }), secureFetch() {}, withReauth() {},
    escapeHtml: value => String(value ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'), iconSvg: () => '', showToast() {}
  });
  await panel.mount();
  assert.match(region.innerHTML, /role="alert">Lista &lt;ilegível&gt;\./);
  assert.match(region.innerHTML, /Motivo &lt;b&gt;\./);
  assert.doesNotMatch(region.innerHTML, /data-backup-action="(?:recover|choose-owner)"/);
  assert.match(region.innerHTML, /data-backup-action="delete-orphan"/);
});
