// Arranque confiável do servidor local (SEN-01/SEN-05): rename com nova tentativa
// no Windows, busy_timeout nos bancos SQLite em WAL e marcadores estáveis de trava
// de instância e de porta ocupada, lidos pelo shell desktop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { renameWithRetry, RENAME_RETRY_DELAYS_MS } from '../lib/atomic-rename.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { EprocSyncScheduler } from '../lib/judicial/eproc/scheduler/sync-scheduler.mjs';
import { OmniStorage } from '../lib/judicial/omni/storage.mjs';
import { startTestServer } from './helpers.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = await mkdtemp(path.join(tmpdir(), 'atrium-startup-resilience-'));
const silentLogger = { warn() {}, info() {}, log() {}, error() {} };

function errorWithCode(code) {
  return Object.assign(new Error(`falha simulada ${code}`), { code });
}

try {
  // 1. rename: EPERM/EBUSY transitórios são repetidos com espera curta.
  {
    const calls = [];
    const sleeps = [];
    const failures = ['EPERM', 'EBUSY'];
    await renameWithRetry('a.tmp', 'a.json', {
      rename: async (from, to) => { calls.push([from, to]); if (failures.length) throw errorWithCode(failures.shift()); },
      sleep: async ms => { sleeps.push(ms); }
    });
    assert.equal(calls.length, 3, 'Duas falhas transitórias + uma tentativa bem-sucedida.');
    assert.deepEqual(sleeps, [25, 50], 'Espera curta e crescente entre as tentativas.');
  }

  // 2. Bloqueio persistente: relança o erro original após o limite (nunca finge sucesso).
  {
    let calls = 0;
    await assert.rejects(
      renameWithRetry('b.tmp', 'b.json', { rename: async () => { calls++; throw errorWithCode('EPERM'); }, sleep: async () => {} }),
      error => error.code === 'EPERM'
    );
    assert.equal(calls, RENAME_RETRY_DELAYS_MS.length + 1, 'Tentativas limitadas.');
    assert.ok(RENAME_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) <= 1_000, 'Espera total curta (até 1 s).');
  }

  // 3. Erro não transitório (ENOENT) não é repetido.
  {
    let calls = 0;
    await assert.rejects(
      renameWithRetry('c.tmp', 'c.json', { rename: async () => { calls++; throw errorWithCode('ENOENT'); }, sleep: async () => {} }),
      error => error.code === 'ENOENT'
    );
    assert.equal(calls, 1, 'ENOENT falha na primeira tentativa.');
  }

  // 4. Caminho real: substitui o destino atomicamente.
  {
    const target = path.join(scratch, 'app-state.json');
    const tmp = `${target}.tmp-teste`;
    await writeFile(target, '{"revision":"antiga"}');
    await writeFile(tmp, '{"revision":"nova"}');
    await renameWithRetry(tmp, target);
    assert.equal(await readFile(target, 'utf8'), '{"revision":"nova"}');
  }

  // 5. O estado oficial usa escrita atômica durável (com renameWithRetry).
  {
    const source = await readFile(path.join(ROOT, 'server.mjs'), 'utf8');
    const privateFsSource = await readFile(path.join(ROOT, 'lib/core/private-fs.mjs'), 'utf8');
    assert.match(source, /writeFileAtomicDurable/, 'app-state.json deve usar writeFileAtomicDurable.');
    assert.match(privateFsSource, /renameWithRetry/, 'writeFileAtomicDurable deve usar renameWithRetry.');
    assert.doesNotMatch(source, /await rename\(tmpFile, stateFile\);/, 'Rename de tentativa única do app-state removido.');
  }

  // 6. busy_timeout = 5000 nos três bancos SQLite em WAL.
  {
    const notifications = new NotificationDatabase({ dbPath: path.join(scratch, 'notifications.sqlite') });
    try {
      assert.equal(notifications.db.prepare('PRAGMA busy_timeout').get().timeout, 5000, 'Notificações: busy_timeout.');
      assert.equal(notifications.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    } finally { notifications.db.close(); }

    const scheduler = new EprocSyncScheduler({ orchestrator: {}, dataDirectory: scratch, logger: silentLogger });
    try {
      assert.ok(scheduler.sqliteDb, 'Slots do eproc devem abrir o SQLite.');
      assert.equal(scheduler.sqliteDb.prepare('PRAGMA busy_timeout').get().timeout, 5000, 'Slots do eproc: busy_timeout.');
      assert.equal(scheduler.sqliteDb.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    } finally { scheduler.sqliteDb?.close(); }

    const fakeSecurity = { encryptionKey: randomBytes(32), encrypt: value => ({ value }), decrypt: payload => payload.value };
    const omni = new OmniStorage({ dataDirectory: scratch, securityManager: fakeSecurity });
    await omni.init();
    try {
      assert.equal(omni.db.prepare('PRAGMA busy_timeout').get().timeout, 5000, 'Cache omni: busy_timeout.');
      assert.equal(omni.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    } finally { omni.db.close(); }
  }

  // 7. Trava de instância: a recusa traz o PID de quem segura a trava em formato estável.
  {
    const first = await startTestServer({});
    try {
      let refusal = '';
      try {
        const second = await startTestServer({ dataDirectory: first.dataDirectory });
        await second.stop();
      } catch (error) {
        refusal = String(error?.message || '');
      }
      const match = refusal.match(/\[ATRIUM_INSTANCE_LOCKED\] pid=(\d+)/);
      assert.ok(match, `Recusa deve trazer o marcador da trava: ${refusal.slice(0, 400)}`);
      const holderPid = Number(match[1]);
      assert.doesNotThrow(() => process.kill(holderPid, 0), 'O PID informado é o do servidor que está de pé.');
      assert.match(refusal, /já está em execução neste diretório de dados/, 'Mensagem humana preservada.');
    } finally {
      await first.stop();
    }
  }

  // 8. Porta ocupada: sai com código 98 e marcador estável, sem exceção crua.
  {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen(0, '127.0.0.1', resolve); });
    const busyPort = blocker.address().port;
    const dataDirectory = await mkdtemp(path.join(tmpdir(), 'atrium-port-busy-'));
    try {
      const child = spawn(process.execPath, ['server.mjs'], {
        cwd: ROOT,
        env: {
          ...process.env,
          PORT: String(busyPort), HOST: '127.0.0.1', JURISFLOW_DATA_DIR: dataDirectory, KELLER_DATA_DIR: dataDirectory,
          KELLER_SKIP_COLLECTOR_ENV: 'true', ATRIUM_MOCK_SMTP: 'true', COOKIE_SECURE: 'false',
          AUTH_SESSION_SECRET: randomBytes(48).toString('base64url'), AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
          ATRIUM_ALLOW_INSECURE_TEST_ENV: 'true', EXTERNAL_CALENDAR_URL: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      const timer = setTimeout(() => child.kill(), 45_000);
      const code = await new Promise(resolve => child.once('exit', resolve));
      clearTimeout(timer);
      assert.equal(code, 98, `Porta ocupada deve sair com código 98: ${output.slice(-600)}`);
      assert.match(output, new RegExp(`\\[ATRIUM_PORT_IN_USE\\] port=${busyPort}`));
      assert.doesNotMatch(output, /Uncaught|at Server\.setupListenHandle/, 'Sem pilha de exceção não tratada.');
    } finally {
      await new Promise(resolve => blocker.close(resolve));
      await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}

console.log('PASS arranque confiável: rename com nova tentativa, busy_timeout nos 3 SQLites, trava e porta ocupada com marcadores.');
