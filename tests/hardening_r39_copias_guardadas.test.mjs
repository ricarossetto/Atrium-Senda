/** R39A-P3-01: cópias guardadas têm lista, exclusão e prazo de guarda, sem risco para o acervo. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyBackupRetention, deleteBackupFile, expiredBackupFiles, listBackupFiles, readBackupRetention, writeBackupRetention } from '../lib/backup-files.mjs';
import { handleBackupFilesRoute } from '../lib/http/backup-files-routes.mjs';
import { postJson } from './helpers.mjs';
import { PASSWORD, office } from './r39-office.mjs';

const DAY = 86_400_000;
const stamp = daysAgo => new Date(Date.now() - daysAgo * DAY).toISOString().replace(/[:.]/g, '-');
const manual = daysAgo => `backups/atrium-backup-${stamp(daysAgo)}-0a1b2c3d.atrium-backup`;
const preventive = daysAgo => `backups/safety-snapshot-pre-restore-${stamp(daysAgo)}-0a1b2c3d.atrium-backup`;
const update = daysAgo => `migrations/pre-migration/pre-migration-${stamp(daysAgo)}.atrium-backup`;
const isolated = daysAgo => `recovery/isolated-records-${stamp(daysAgo)}.json`;

async function seed(directory, ids) {
  for (const id of ids) {
    await mkdir(path.dirname(path.join(directory, id)), { recursive: true });
    await writeFile(path.join(directory, id), 'cópia sintética');
  }
}

async function folder(t, ids = []) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r39b-copias-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await seed(directory, ids);
  return directory;
}

const FILES = '/api/system/backup/files';
const auditOf = async context => (await context.state()).state.audit.map(item => item.action);

test('R39A-P3-01: a lista só traz arquivos gerados pelo ATRIUM e a exclusão não sai dela', async t => {
  const ids = [manual(1), preventive(2), update(3), isolated(4)];
  const directory = await folder(t, ids);
  const alheios = ['app-state.json', 'recovery/orphan-documents.json', 'backups/anotacoes.txt', 'backups/atrium-backup-x.atrium-backup.tmp'];
  await seed(directory, alheios);
  await symlink(path.join(directory, 'app-state.json'), path.join(directory, 'backups', 'atrium-backup-atalho.atrium-backup'));

  const files = await listBackupFiles(directory);
  assert.deepEqual(files.map(file => file.id), ids, 'da mais recente para a mais antiga');
  assert.deepEqual(files.map(file => file.kind), ['manual', 'preventive', 'update', 'recovery']);
  assert.ok(files.every(file => file.size > 0));

  for (const id of [...alheios, 'backups/atrium-backup-atalho.atrium-backup', '../app-state.json', 'backups/../app-state.json', `backups/../${ids[0]}`, `${ids[0]}/`, path.join(directory, ids[0]), '', ids[0].toUpperCase()]) {
    assert.equal(await deleteBackupFile(directory, id), null, id);
  }
  for (const id of [...ids, ...alheios]) assert.ok(existsSync(path.join(directory, id)), id);

  assert.equal((await deleteBackupFile(directory, ids[1])).id, ids[1]);
  assert.equal(existsSync(path.join(directory, ids[1])), false);
  assert.equal(await deleteBackupFile(directory, ids[1]), null, 'repetir a exclusão não atinge outro arquivo');
});

test('R39A-P3-01: o prazo é opcional, conserva as três cópias mais recentes e não alcança a recuperação', async t => {
  const antigas = [manual(100), preventive(200), update(300), manual(400), manual(500)];
  const directory = await folder(t, [...antigas, isolated(900)]);

  assert.deepEqual(await applyBackupRetention(directory), [], 'sem prazo escolhido, nada sai');
  for (const conteudo of ['{', '{"retentionDays":1}', '{"retentionDays":"30"}', '{"retentionDays":-5}', 'null']) {
    await writeFile(path.join(directory, 'backup-policy.json'), conteudo);
    assert.equal(await readBackupRetention(directory), 0, conteudo);
    assert.deepEqual(await applyBackupRetention(directory), [], conteudo);
  }

  await writeBackupRetention(directory, 30);
  assert.deepEqual((await applyBackupRetention(directory)).map(file => file.id), antigas.slice(3), 'as três mais recentes ficam mesmo vencidas');
  assert.deepEqual((await listBackupFiles(directory)).map(file => file.kind), ['manual', 'preventive', 'update', 'recovery']);
  assert.deepEqual(await applyBackupRetention(directory), [], 'repetir não exclui mais nada');

  const files = [1, 2, 3, 29, 31].map(days => ({ id: String(days), expires: true, createdAt: new Date(Date.now() - days * DAY).toISOString() }));
  assert.deepEqual(expiredBackupFiles(files, 30).map(file => file.id), ['31']);
  assert.deepEqual(expiredBackupFiles(files, 0), []);
});

test('R39A-P3-01: titular lista, exclui e define o prazo no servidor, com senha, confirmação e auditoria', async t => {
  const context = await office();
  t.after(() => context.end());
  await context.backup();
  const antigas = [manual(40), preventive(50), update(60), manual(70)];
  await seed(context.dataDirectory, [...antigas, isolated(800)]);

  let lista = await (await context.get(FILES)).json();
  assert.equal(lista.files.length, 6);
  assert.equal(lista.totalBytes, lista.files.reduce((sum, file) => sum + file.size, 0));
  assert.equal(lista.retention.days, 0);
  assert.deepEqual(lista.retention.options.find(option => option.days === 30), { days: 30, expired: 2 });

  assert.equal((await fetch(context.url('/js/features/backup-files.js'))).status, 200, 'o servidor entrega o módulo da tela');
  // Sem sessão, sem CSRF, sem senha recente e sem confirmação.
  assert.equal((await fetch(context.url(FILES))).status, 401);
  assert.equal((await postJson(context.url(`${FILES}/delete`), { file: antigas[0], confirm: true, password: PASSWORD }, { Cookie: context.headers.Cookie })).status, 403);
  await context.login();
  for (const [route, body] of [['delete', { file: antigas[0], confirm: true }], ['retention', { retentionDays: 30, confirm: true }]]) {
    const res = await context.post(`${FILES}/${route}`, body);
    assert.ok([401, 403].includes(res.status), `${route}: ${res.status}`);
  }
  let res = await context.post(`${FILES}/delete`, { file: antigas[0], password: PASSWORD });
  assert.equal(res.status, 400);
  res = await context.post(`${FILES}/delete`, { file: '../app-state.json', confirm: true, password: PASSWORD });
  assert.equal(res.status, 404);
  assert.ok(existsSync(context.stateFile));
  assert.equal((await (await context.get(FILES)).json()).files.length, 6, 'nenhuma recusa excluiu cópia');

  res = await context.post(`${FILES}/delete`, { file: antigas[0], confirm: true, password: PASSWORD });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(existsSync(path.join(context.dataDirectory, antigas[0])), false);
  assert.ok((await auditOf(context)).includes('Cópia de segurança excluída'));

  for (const retentionDays of [1, '30', null, -30, 30.5]) {
    assert.equal((await context.post(`${FILES}/retention`, { retentionDays, confirm: true, password: PASSWORD })).status, 400, String(retentionDays));
  }
  res = await context.post(`${FILES}/retention`, { retentionDays: 30, password: PASSWORD });
  assert.equal(res.status, 400);
  assert.match((await res.json()).message, /exclui agora 1 cópia antiga/);
  res = await context.post(`${FILES}/retention`, { retentionDays: 30, confirm: true, password: PASSWORD });
  const salvo = await res.json();
  assert.equal(res.status, 200, JSON.stringify(salvo));
  assert.equal(salvo.removed, 1);
  assert.equal(existsSync(path.join(context.dataDirectory, antigas[3])), false);
  assert.ok((await auditOf(context)).includes('Cópias antigas excluídas'));

  // A cópia nova empurra as vencidas para fora das três mais recentes; a de recuperação fica.
  await context.backup();
  lista = await (await context.get(FILES)).json();
  assert.deepEqual(lista.files.map(file => file.kind), ['manual', 'manual', 'preventive', 'recovery']);

  // O prazo sobrevive ao reinício e vale já na partida.
  await context.stop();
  const vencida = manual(90);
  await seed(context.dataDirectory, [vencida]);
  await context.start();
  await context.login();
  assert.equal(existsSync(path.join(context.dataDirectory, vencida)), false);
  assert.equal((await (await context.get(FILES)).json()).retention.days, 30);

  // Restaurar também aplica o prazo e devolve a revisão atual do acervo.
  const { backupData } = await context.backup();
  res = await context.restore(backupData);
  const restaurado = await res.json();
  assert.equal(res.status, 200, JSON.stringify(restaurado));
  assert.equal(restaurado.revision, (await context.state()).revision);
});

test('R39A-P3-01: com o acervo em recuperação, nenhuma cópia é excluída', async t => {
  const context = await office();
  t.after(() => context.end());
  const antigas = [manual(400), manual(410), manual(420), manual(430), manual(440)];
  await context.post(`${FILES}/retention`, { retentionDays: 30, password: PASSWORD });
  await context.stop();
  await seed(context.dataDirectory, antigas);
  await writeFile(context.stateFile, '{ acervo cortado');
  await context.start();
  await context.login();
  assert.equal((await readdir(path.join(context.dataDirectory, 'backups'))).length, 5, 'a partida não aplica o prazo');
  const res = await context.post(`${FILES}/delete`, { file: antigas[0], confirm: true, password: PASSWORD });
  assert.equal(res.status, 423);
  assert.match((await res.json()).message, /única forma de voltar/);
  assert.equal(JSON.parse(await readFile(path.join(context.dataDirectory, 'backup-policy.json'), 'utf8')).retentionDays, 30);
  assert.equal((await (await context.get(FILES)).json()).files.filter(file => file.kind === 'manual').length, 5);
});

test('R39A-P3-01: quem não é o administrador principal é barrado antes de qualquer leitura ou exclusão', async t => {
  const directory = await folder(t, [manual(1)]);
  const csrf = [];
  const intocavel = name => () => { throw new Error(`${name} não pode ser chamada`); };
  const ctx = {
    assertMasterAdmin: (_req, requireCsrf, message) => { csrf.push(requireCsrf); throw Object.assign(new Error(message), { statusCode: 403 }); },
    workspaceDataDirectory: () => directory,
    ...Object.fromEntries(['appendServerAudit', 'assertReauthentication', 'json', 'readJson', 'stateHealth'].map(name => [name, intocavel(name)]))
  };
  for (const [method, route] of [['GET', FILES], ['POST', `${FILES}/delete`], ['POST', `${FILES}/retention`]]) {
    await assert.rejects(handleBackupFilesRoute(ctx, { method }, {}, { pathname: route }), error => error.statusCode === 403 && /administrador principal/.test(error.message));
  }
  assert.deepEqual(csrf, [false, true, true]);
  assert.equal((await listBackupFiles(directory)).length, 1);
});
