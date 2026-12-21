import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const BLOCKER_HOOK_SOURCE = `
import { registerHooks } from 'node:module';

function isPlaywrightSpecifier(specifier) {
  return specifier === 'playwright'
    || specifier === 'playwright-core'
    || specifier.startsWith('playwright/')
    || specifier.startsWith('playwright-core/');
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (isPlaywrightSpecifier(specifier)) {
      const err = new Error(\`PLAYWRIGHT_BLOCKED_AT_BOOT: \${specifier} (parent: \${context.parentURL || 'unknown'})\`);
      err.code = 'PLAYWRIGHT_BLOCKED_AT_BOOT';
      throw err;
    }
    return nextResolve(specifier, context);
  }
});
`;

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function runNode(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

async function listMjsFiles(dir) {
  const results = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listMjsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      results.push(fullPath);
    }
  }
  return results;
}

test('lib/ e server.mjs não possuem import estático de playwright ou playwright-core', async () => {
  const files = [path.join(ROOT, 'server.mjs'), ...(await listMjsFiles(path.join(ROOT, 'lib')))];
  const staticImportPattern = /^\s*import\s+[^;]*?\s+from\s+['"]playwright(?:-core)?(?:\/[^'"]*)?['"]/m;
  const offenders = [];
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    if (staticImportPattern.test(content)) {
      offenders.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(offenders, [], `Imports estáticos de playwright encontrados em: ${offenders.join(', ')}`);
});

test('importar os 3 módulos judiciais e usar injeção de dependência não carrega playwright', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'senda-lazy-pw-mod-'));
  const hookPath = path.join(tempDir, 'block-playwright.mjs');
  try {
    await writeFile(hookPath, BLOCKER_HOOK_SOURCE, 'utf8');
    const script = `
      import assert from 'node:assert/strict';
      import * as a1Sandbox from './lib/judicial/a1-sandbox.mjs';
      import * as eprocDownloader from './lib/judicial/eproc-a1-downloader.mjs';
      import * as pjeServerHost from './lib/judicial/pje/runtime/server-host.mjs';

      assert.equal(typeof a1Sandbox.runA1Sandbox, 'function');
      assert.equal(typeof a1Sandbox.createModernizedPfx, 'function');
      assert.equal(typeof eprocDownloader.downloadProcessWithA1, 'function');
      assert.equal(typeof eprocDownloader.sweepAndEnrichProcessesWithA1, 'function');
      assert.equal(typeof pjeServerHost.openServerPjeSession, 'function');
      assert.equal(typeof pjeServerHost.resolveHeadedDisplayEnv, 'function');

      let closed = false;
      const fakePage = { url: () => 'about:blank' };
      const fakeContext = {
        pages: () => [fakePage],
        newPage: async () => fakePage,
        close: async () => { closed = true; }
      };
      const session = await pjeServerHost.openServerPjeSession({
        portal: { id: 'trt4-pje-1g', baseUrl: 'https://pje.trt4.jus.br' },
        profileDir: '/tmp/fake-profile',
        certificate: null,
        deps: { launchPersistentContext: async () => fakeContext }
      });
      assert.equal(session.runtime, 'server');
      assert.equal(session.page, fakePage);
      await session.close();
      assert.equal(closed, true);
      console.log('LAZY_MODULES_OK');
    `;
    const result = await runNode(['--import', hookPath, '--input-type=module', '-e', script]);
    assert.equal(result.code, 0, `Esperava saída 0, recebeu ${result.code}. stderr: ${result.stderr}`);
    assert.match(result.stdout, /LAZY_MODULES_OK/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('boot HTTP de server.mjs responde /api/health e /api/auth/status sem carregar playwright', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'senda-lazy-pw-srv-'));
  const hookPath = path.join(tempDir, 'block-playwright.mjs');
  const dataDir = path.join(tempDir, 'data');
  let child = null;
  try {
    await writeFile(hookPath, BLOCKER_HOOK_SOURCE, 'utf8');
    const port = await findAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['--import', hookPath, 'server.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env,
        TZ: 'America/Sao_Paulo',
        PORT: String(port),
        HOST: '127.0.0.1',
        KELLER_DATA_DIR: dataDir,
        JURISFLOW_DATA_DIR: dataDir,
        KELLER_SKIP_COLLECTOR_ENV: 'true',
        ATRIUM_MOCK_SMTP: 'true',
        AUTH_SESSION_SECRET: randomBytes(48).toString('base64url'),
        AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        COLLECTOR_INGEST_TOKEN: randomBytes(32).toString('base64url'),
        COOKIE_SECURE: 'false',
        EXTERNAL_CALENDAR_URL: '',
        ATRIUM_ALLOW_INSECURE_TEST_ENV: 'true'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });

    const deadline = Date.now() + 30_000;
    let healthRes = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        assert.fail(`server.mjs encerrou cedo sob bloqueio de Playwright (código ${child.exitCode}): ${output}`);
      }
      try {
        const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) });
        if (res.status === 200) {
          healthRes = res;
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(healthRes, `server.mjs não respondeu /api/health em 30s: ${output}`);
    assert.equal(healthRes.status, 200);

    const authStatusRes = await fetch(`${baseUrl}/api/auth/status`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(authStatusRes.status, 200, `Esperava 200 em /api/auth/status, recebeu ${authStatusRes.status}`);

    const statusRes = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(statusRes.status, 401, `Esperava 401 (protegido por autenticação) em /api/status sem sessão, recebeu ${statusRes.status}`);
  } finally {
    if (child) await stopChild(child);
    await rm(tempDir, { recursive: true, force: true });
  }
});
