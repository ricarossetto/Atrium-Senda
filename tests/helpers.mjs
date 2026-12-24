import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import net from 'node:net';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTotp } from '../lib/security.mjs';

// No Windows o SQLite pode segurar o arquivo por instantes: pasta temporária que sobra não reprova o teste.
async function removeDataDirectory(directory, options) {
  try {
    await rm(directory, options);
  } catch (error) {
    if (process.platform !== 'win32' || error?.code !== 'EBUSY') throw error;
  }
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const STARTUP_TIMEOUT_MS = 45_000;

// Teste que cai antes do próprio `finally` (por exemplo, navegador ausente logo depois de subir
// o servidor) deixava `server.mjs` e a pasta de dados para trás. Só alcança o que este processo criou.
const activeServers = new Map();
process.on('exit', () => {
  for (const [child, ownedDirectory] of activeServers) {
    try { child.kill('SIGKILL'); } catch {}
    if (ownedDirectory) try { rmSync(ownedDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

export async function startTestServer({ env = {}, dataDirectory: requestedDataDirectory = null, preserveDataDirectory = false } = {}) {
  const ownsDataDirectory = !requestedDataDirectory;
  const dataDirectory = requestedDataDirectory || await mkdtemp(path.join(tmpdir(), 'keller-security-test-'));
  await mkdir(dataDirectory, { recursive: true });
  const port = await findAvailablePort();
  const collectorToken = randomBytes(32).toString('base64url');
  const sessionSecret = env.AUTH_SESSION_SECRET || randomBytes(48).toString('base64url');
  const encryptionKey = env.AUTH_ENCRYPTION_KEY || randomBytes(32).toString('base64');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1', KELLER_DATA_DIR: dataDirectory, JURISFLOW_DATA_DIR: dataDirectory,
      KELLER_SKIP_COLLECTOR_ENV: 'true', ATRIUM_MOCK_SMTP: 'true',
      AUTH_SESSION_SECRET: sessionSecret, AUTH_ENCRYPTION_KEY: encryptionKey,
      COLLECTOR_INGEST_TOKEN: collectorToken, COOKIE_SECURE: 'false', EXTERNAL_CALENDAR_URL: '',
      ATRIUM_ALLOW_INSECURE_TEST_ENV: 'true',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  activeServers.set(child, ownsDataDirectory && !preserveDataDirectory ? dataDirectory : null);
  child.once('exit', () => activeServers.delete(child));
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`; const started = Date.now();
  let ready = false;
  let lastStartupError = '';
  while (Date.now() - started < STARTUP_TIMEOUT_MS) {
    if (child.exitCode !== null) {
      if (ownsDataDirectory && !preserveDataDirectory) await removeDataDirectory(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      throw new Error(`Servidor de teste encerrou cedo: ${output || `código ${child.exitCode}`}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/auth/status`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) { ready = true; break; }
      lastStartupError = `HTTP ${response.status}`;
    } catch (error) { lastStartupError = error.message; }
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  if (!ready) {
    await stopChild(child);
    if (ownsDataDirectory && !preserveDataDirectory) await removeDataDirectory(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw new Error(`Servidor de teste não iniciou em ${STARTUP_TIMEOUT_MS / 1_000}s: ${output || lastStartupError || 'sem saída do processo'}`);
  }
  return {
    baseUrl,
    dataDirectory,
    collectorToken,
    sessionSecret,
    encryptionKey,
    output: () => output,
    async stop() {
      try { await stopChild(child); } finally {
        if (ownsDataDirectory && !preserveDataDirectory) await removeDataDirectory(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  };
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

async function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref(); probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const address = probe.address(); probe.close(() => resolve(address.port)); });
  });
}

export async function postJson(url, body, headers = {}) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

// O anti-replay de TOTP (RFC 6238 §5.2) consome cada passo de 30s uma única vez
// por usuário no onboarding (verify) e no login. Este provedor usa o passo atual K
// no primeiro uso e avança monotonicamente para K + 1 (dentro da janela ±1 aceita
// pelo servidor), aguardando a virada de janela apenas se necessário — evitando
// `step - 1` (frágil na borda :00/:30).
const defaultConsumedTotpSteps = new Map();

export function createTotpStepProvider(usedSteps = new Map()) {
  return async function nextTotp(secret) {
    const counter = () => Math.floor(Date.now() / 30_000);
    let target = usedSteps.has(secret) ? usedSteps.get(secret) + 1 : counter();
    while (target > counter() + 1) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    target = Math.max(target, counter());
    usedSteps.set(secret, target);
    return generateTotp(secret, target);
  };
}

export async function freshTotp(secret, usedSteps = defaultConsumedTotpSteps) {
  return createTotpStepProvider(usedSteps)(secret);
}
