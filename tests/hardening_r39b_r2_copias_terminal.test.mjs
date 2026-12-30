/** Rodada 39B-R2 — cópias feitas pelos scripts entram na lista e no prazo de guarda: REV39B-OBS-05. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { listBackupFiles } from '../lib/backup-files.mjs';
import { PASSWORD, office } from './r39-office.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = '/api/system/backup/files';

/** Executa o script de verdade: o nome do arquivo gerado é o que a lista precisa reconhecer. */
function runScript(context, name, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', name), ...args], { env: { ...process.env, ...context.keys, ATRIUM_DATA_DIR: context.dataDirectory } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', code => (code === 0 ? resolve(output) : reject(new Error(`${name}: ${output}`))));
    child.stdin.end(input);
  });
}

test('REV39B-OBS-05: cópias da importação e do diagnóstico pelo terminal são listadas, excluídas e alcançadas pelo prazo', async () => {
  const context = await office();
  try {
    await context.stop();
    await runScript(context, 'import-spreadsheet.mjs', ['--config-stdin'], `${JSON.stringify({ users: [{ name: 'Usuária Teste', role: 'Administradora' }] })}\n`);
    await runScript(context, 'state-doctor.mjs', ['backup']);
    await context.start();
    await context.login();

    const { files } = await (await context.get(FILES)).json();
    const [imported, doctor] = ['pre-import-', 'manual-backup-'].map(prefix => files.find(file => file.name.startsWith(prefix)));
    assert.deepEqual([imported?.id.startsWith('backups/'), imported?.kind, imported?.expires], [true, 'import', true]);
    assert.deepEqual([doctor?.id.startsWith('migrations/pre-migration/'), doctor?.kind, doctor?.expires], [true, 'manual', true]);

    // A cópia da lista é restaurável, e excluí-la tira o arquivo do disco.
    const restored = await context.restore(JSON.parse(await readFile(path.join(context.dataDirectory, imported.id), 'utf8')));
    assert.equal(restored.status, 200, await restored.clone().text());
    const removed = await context.post(`${FILES}/delete`, { file: imported.id, confirm: true, password: PASSWORD });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal(existsSync(path.join(context.dataDirectory, imported.id)), false);

    // Com a data antiga no nome e três cópias mais novas, o prazo alcança a do diagnóstico.
    const aged = doctor.id.replace(/\d{4}-\d{2}-\d{2}T/, '2020-01-01T');
    await rename(path.join(context.dataDirectory, doctor.id), path.join(context.dataDirectory, aged));
    for (let copies = 0; copies < 3; copies += 1) await context.backup();
    const saved = await context.post(`${FILES}/retention`, { retentionDays: 30, confirm: true, password: PASSWORD });
    assert.equal((await saved.json()).removed, 1);
    assert.equal((await listBackupFiles(context.dataDirectory)).some(file => file.id === aged), false);
  } finally {
    await context.end();
  }
});
