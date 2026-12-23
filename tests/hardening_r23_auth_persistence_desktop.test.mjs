import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { SearchIndex } from '../lib/search-index.mjs';
import { resolveInstanceLockPaths } from '../lib/core/instance-lock.mjs';
import { writeFileAtomicDurable } from '../lib/core/private-fs.mjs';
import { FactoryResetService } from '../lib/workspaces/factory-reset-service.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function cookieValue(response, name) {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  for (const raw of cookies) {
    const pair = String(raw || '').split(';')[0];
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return '';
}

async function setupMaster(baseUrl, {
  username = 'titular.r23',
  displayName = 'Advogada Titular Teste',
  email = 'titular.r23@example.test',
  password = 'Senha-Titular-2026!',
  skipMfa = false
} = {}) {
  const beginRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    displayName,
    email,
    password
  });
  assert.equal(beginRes.status, 200, `setup begin falhou (${beginRes.status})`);
  const begin = await beginRes.json();
  let setupTotpStep = null;
  let setupTotpCode = null;
  if (!skipMfa) {
    const remainderMs = Date.now() % 30_000;
    if (remainderMs > 25_000) {
      await new Promise(resolve => setTimeout(resolve, 30_200 - remainderMs));
    }
    setupTotpStep = Math.floor(Date.now() / 30_000);
    setupTotpCode = generateTotp(begin.manualSecret, setupTotpStep);
  }
  const verifyPayload = skipMfa
    ? { setupToken: begin.setupToken, skipMfa: true }
    : { setupToken: begin.setupToken, code: setupTotpCode };
  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, verifyPayload);
  assert.equal(verifyRes.status, 200, `setup verify falhou (${verifyRes.status})`);
  const verified = await verifyRes.json();
  const cookie = cookieValue(verifyRes, 'keller_session');
  return {
    username,
    password,
    email,
    manualSecret: begin.manualSecret,
    setupTotpStep,
    setupTotpCode,
    cookie,
    csrf: verified.csrfToken,
    recoveryCodes: [...(verified.recoveryCodes || [])],
    headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }
  };
}

// ============================================================================
// GRUPO 1 — OS 3 ACHADOS P0 (CRÍTICOS)
// ============================================================================

test('R23A-P0-01: boot em resources/app read-only (0555) sem COLLECTOR_INGEST_TOKEN e segredos Tauri', async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-p001-'));
  const roAppDir = path.join(tmpBase, 'ro-app');
  const dataDir = path.join(tmpBase, 'data');
  await mkdir(roAppDir, { recursive: true });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(roAppDir, 0o555);
  const port = await getFreePort();
  const envFileInRo = path.join(roAppDir, '.env');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: roAppDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      ATRIUM_DATA_DIR: dataDir,
      ATRIUM_ENV_FILE: envFileInRo,
      KELLER_SKIP_COLLECTOR_ENV: 'true',
      COOKIE_SECURE: 'false',
      AUTH_SESSION_SECRET: randomBytes(48).toString('base64url'),
      AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      COLLECTOR_INGEST_TOKEN: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  try {
    let healthy = false;
    let body = null;
    for (let i = 0; i < 60; i += 1) {
      if (child.exitCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.status === 200) {
          body = await res.json();
          healthy = true;
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.equal(healthy, true, `Servidor não subiu em diretório read-only (exitCode=${child.exitCode}): ${stderr}`);
    assert.equal(body?.service, 'atrium-api');
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    await chmod(roAppDir, 0o755).catch(() => {});
    await rm(tmpBase, { recursive: true, force: true });
  }

  const libRs = await readFile(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
  assert.match(libRs, /SECRET_KEYS[\s\S]*COLLECTOR_INGEST_TOKEN/, 'SECRET_KEYS em lib.rs deve incluir COLLECTOR_INGEST_TOKEN');
  assert.match(libRs, /\.env\("ATRIUM_ENV_FILE",\s*config_root\(\)\?\.join\("\.env"\)\)/, 'spawn_server deve passar ATRIUM_ENV_FILE');
});

test('R23A-P0-02: corrida paralela Promise.all não contorna nem autocancela lockout de login', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });
    const burst = await Promise.all(
      Array.from({ length: 12 }, () =>
        postJson(`${server.baseUrl}/api/auth/login`, {
          username: master.username,
          password: 'Senha-Incorreta-Burst-2026!'
        })
      )
    );
    const statuses = burst.map(r => r.status);
    const count401 = statuses.filter(s => s === 401).length;
    const count429 = statuses.filter(s => s === 429).length;
    assert.equal(count401, 5, `Esperado exatamente 5 respostas 401, obtido ${count401} (${statuses.join(',')})`);
    assert.equal(count429, 7, `Esperado exatamente 7 respostas 429, obtido ${count429} (${statuses.join(',')})`);

    const afterBurst = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: master.username,
      password: master.password
    });
    assert.equal(afterBurst.status, 429, 'Conta não pode ser destravada após rajada paralela de falhas');
  } finally {
    await server.stop();
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-p002-'));
  try {
    const sec = new SecurityManager({
      dataDirectory: dir,
      sessionSecret: randomBytes(48).toString('base64url'),
      encryptionKey: randomBytes(32).toString('base64')
    });
    await sec.init();
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) sec.registerLoginAttempt('attempt:127.0.0.1:teste', now + i);
    const blockedUntil = sec.loginAttempts.get('attempt:127.0.0.1:teste')?.blockedUntil;
    assert.ok(blockedUntil > now, '5 falhas devem ativar blockedUntil');
    sec.registerLoginAttempt('attempt:127.0.0.1:teste', now + 10);
    assert.equal(sec.loginAttempts.get('attempt:127.0.0.1:teste')?.blockedUntil, blockedUntil, '6ª falha durante bloqueio não pode zerar blockedUntil');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R23A-P0-03: rebaixamento via PATCH /api/office/members/:id sincroniza role, revoga sessões e trustedDevices', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });
    const regRes = await postJson(`${server.baseUrl}/api/auth/register`, {
      username: 'gestor.r23',
      displayName: 'Gestor Teste R23',
      email: 'gestor.r23@example.test',
      password: 'Senha-Gestor-2026!'
    }, master.headers);
    assert.equal(regRes.status, 200);
    const reg = await regRes.json();
    const verifyReg = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
      setupToken: reg.setupToken,
      skipMfa: true
    });
    assert.equal(verifyReg.status, 200);

    const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } });
    const gestor = (await usersRes.json()).users.find(u => u.username === 'gestor.r23');
    assert.ok(gestor);

    const approveRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: gestor.id,
      status: 'active',
      role: 'admin',
      password: master.password
    }, master.headers);
    assert.equal(approveRes.status, 200);

    const loginB = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'gestor.r23',
      password: 'Senha-Gestor-2026!',
      trustBrowser: true
    });
    assert.equal(loginB.status, 200);
    const cookieB = cookieValue(loginB, 'keller_session');
    const trustedB = cookieValue(loginB, 'keller_trusted');
    assert.ok(cookieB && trustedB);

    const beforeOverview = await fetch(`${server.baseUrl}/api/admin/overview`, { headers: { Cookie: cookieB } });
    assert.equal(beforeOverview.status, 200);

    const patchRes = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(gestor.id)}`, {
      method: 'PATCH',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ officeRoleId: 'associate', password: master.password })
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.member.role, 'collaborator', 'user.role legado deve ser sincronizado para collaborator');
    assert.equal(patched.member.officeRoleId, 'associate');

    const statusOldB = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: cookieB } })).json();
    assert.equal(statusOldB.authenticated, false, 'Sessão antiga do membro rebaixado deve ser revogada');
    const oldAdminAccess = await fetch(`${server.baseUrl}/api/admin/overview`, { headers: { Cookie: cookieB } });
    assert.equal(oldAdminAccess.status, 401);

    const statusTrustedB = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: trustedB } })).json();
    assert.equal(statusTrustedB.trustedDevice, false, 'trustedDevice do membro rebaixado deve ser revogado');

    const reloginB = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'gestor.r23',
      password: 'Senha-Gestor-2026!'
    });
    assert.equal(reloginB.status, 200);
    const reloginBody = await reloginB.json();
    assert.equal(reloginBody.user.role, 'collaborator');
    const newCookieB = cookieValue(reloginB, 'keller_session');
    const overviewAfter = await fetch(`${server.baseUrl}/api/admin/overview`, { headers: { Cookie: newCookieB } });
    assert.equal(overviewAfter.status, 403);
    const auditAfter = await fetch(`${server.baseUrl}/api/admin/audit`, { headers: { Cookie: newCookieB } });
    assert.equal(auditAfter.status, 403);
    const roleAfter = await postJson(`${server.baseUrl}/api/admin/users/role`, {
      userId: gestor.id,
      status: 'inactive'
    }, { Cookie: newCookieB, 'X-CSRF-Token': reloginBody.csrfToken });
    assert.equal(roleAfter.status, 403);
  } finally {
    await server.stop();
  }
});

// ============================================================================
// GRUPO 2 — OS 8 ACHADOS P1 (ALTOS)
// ============================================================================

test('R23A-P1-01: lockout por conta não pode ser contornado alternando username e email', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });
    for (let i = 0; i < 5; i += 1) {
      const r = await postJson(`${server.baseUrl}/api/auth/login`, {
        username: master.username,
        password: 'Senha-Errada-Alias-2026!'
      });
      assert.equal(r.status, 401);
    }
    const lockedUser = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: master.username,
      password: master.password
    });
    assert.equal(lockedUser.status, 429);

    const bypassEmail = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: master.email,
      password: master.password
    });
    assert.equal(bypassEmail.status, 429, 'Login via email não pode contornar lockout ativo no username');
  } finally {
    await server.stop();
  }
});

test('R23A-P1-02: rotas de auth usam publicClientAddress (ATRIUM_EDGE_KEY) evitando DoS global atrás de proxy', async () => {
  const edgeKey = randomBytes(32).toString('base64url');
  const server = await startTestServer({ env: { ATRIUM_EDGE_KEY: edgeKey } });
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });
    for (let i = 0; i < 20; i += 1) {
      await postJson(`${server.baseUrl}/api/auth/login`, {
        username: `inexistente_${i}`,
        password: 'Senha-Errada-Proxy-2026!'
      }, {
        'x-atrium-edge-key': edgeKey,
        'x-atrium-client-ip': '203.0.113.10'
      });
    }
    const attackerRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: master.username,
      password: master.password
    }, {
      'x-atrium-edge-key': edgeKey,
      'x-atrium-client-ip': '203.0.113.10'
    });
    assert.equal(attackerRes.status, 429, 'IP atacante deve ser bloqueado');

    const victimRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: master.username,
      password: master.password
    }, {
      'x-atrium-edge-key': edgeKey,
      'x-atrium-client-ip': '198.51.100.77'
    });
    assert.equal(victimRes.status, 200, 'Outro IP atrás do proxy confiável não pode sofrer DoS global');
  } finally {
    await server.stop();
  }
});

test('R23A-P1-03: verifyReauthentication bloqueia replay de código TOTP já consumido', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: false });
    const stepNow = master.setupTotpStep;
    const consumedCode = master.setupTotpCode;

    const replaySetup = await postJson(`${server.baseUrl}/api/auth/profile`, {
      displayName: 'Advogada Titular Teste',
      email: 'novo1.r23@example.test',
      currentPassword: master.password,
      mfaCode: consumedCode
    }, master.headers);
    assert.equal(replaySetup.status, 403, 'Código TOTP já consumido no setup deve ser rejeitado no step-up');

    const freshCode = generateTotp(master.manualSecret, stepNow + 1);
    const firstUse = await postJson(`${server.baseUrl}/api/auth/profile`, {
      displayName: 'Advogada Titular Teste',
      email: 'novo2.r23@example.test',
      currentPassword: master.password,
      mfaCode: freshCode
    }, master.headers);
    assert.equal(firstUse.status, 200);

    const secondUse = await postJson(`${server.baseUrl}/api/auth/profile`, {
      displayName: 'Advogada Titular Teste',
      email: 'novo3.r23@example.test',
      currentPassword: master.password,
      mfaCode: freshCode
    }, master.headers);
    assert.equal(secondUse.status, 403, 'Replay imediato do mesmo código TOTP no step-up deve ser bloqueado');
  } finally {
    await server.stop();
  }
});

test('R23A-P1-04: POST /api/auth/mfa/enable recusa segredo fraco do cliente e revoga sessões/trustedDevices pré-MFA', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });
    const login2 = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: master.username,
      password: master.password,
      trustBrowser: true
    });
    assert.equal(login2.status, 200);
    const otherSession = cookieValue(login2, 'keller_session');
    const preMfaTrusted = cookieValue(login2, 'keller_trusted');

    const weakRes = await postJson(`${server.baseUrl}/api/auth/mfa/enable`, {
      password: master.password,
      totpSecret: 'A',
      code: generateTotp('A')
    }, master.headers);
    assert.equal(weakRes.status, 400, 'Segredo fraco fornecido pelo cliente sem enroll deve ser rejeitado');

    const enrollRes = await postJson(`${server.baseUrl}/api/auth/mfa/enroll`, {}, master.headers);
    assert.equal(enrollRes.status, 200);
    const enroll = await enrollRes.json();
    assert.ok(enroll.manualSecret && enroll.manualSecret.length >= 32);

    const enableRes = await postJson(`${server.baseUrl}/api/auth/mfa/enable`, {
      password: master.password,
      code: generateTotp(enroll.manualSecret)
    }, master.headers);
    assert.equal(enableRes.status, 200);

    // R30B: a sessão atual continua, com identificador novo; o anterior deixa de valer.
    const rotatedCookie = cookieValue(enableRes, 'keller_session');
    const currentStatus = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: rotatedCookie } })).json();
    assert.equal(currentStatus.authenticated, true);
    const previousStatus = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: master.cookie } })).json();
    assert.equal(previousStatus.authenticated, false, 'O identificador anterior à ativação deve ser revogado');
    const otherStatus = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: otherSession } })).json();
    assert.equal(otherStatus.authenticated, false, 'Outra sessão pré-MFA deve ser revogada ao ativar 2FA');

    const trustedBypass = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: master.username,
      password: master.password
    }, { Cookie: preMfaTrusted });
    assert.equal(trustedBypass.status, 401, 'trustedDevice pré-MFA não pode contornar 2FA recém-ativado');
  } finally {
    await server.stop();
  }
});

test('R23A-P1-05: flood em POST /api/state não apaga auditoria admin e eventos admin preservam ordem/at', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });
    const reg = await (await postJson(`${server.baseUrl}/api/auth/register`, {
      username: 'colab.audit',
      displayName: 'Colaborador Audit Teste',
      email: 'colab.audit@example.test',
      password: 'Senha-Colab-2026!'
    }, master.headers)).json();
    await postJson(`${server.baseUrl}/api/auth/register/verify`, { setupToken: reg.setupToken, skipMfa: true });
    const colab = (await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } })).json())
      .users.find(u => u.username === 'colab.audit');

    const roleRes = await postJson(`${server.baseUrl}/api/admin/users/role`, {
      userId: colab.id,
      status: 'active',
      password: master.password
    }, master.headers);
    assert.equal(roleRes.status, 200);

    const colabLoginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'colab.audit',
      password: 'Senha-Colab-2026!'
    });
    const colabLogin = await colabLoginRes.json();
    const colabHeaders = { Cookie: cookieValue(colabLoginRes, 'keller_session'), 'X-CSRF-Token': colabLogin.csrfToken };

    for (let round = 0; round < 15; round += 1) {
      const stateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: colabHeaders.Cookie } });
      const current = await stateRes.json();
      const floodEntries = Array.from({ length: 40 }, (_, i) => ({
        id: `flood-${round}-${i}`,
        at: new Date().toISOString(),
        action: `Flood sintético ${round}-${i}`,
        detail: 'ruído'
      }));
      const nextState = { ...current.state, audit: [...floodEntries, ...(current.state.audit || [])] };
      const saveRes = await postJson(`${server.baseUrl}/api/state`, {
        revision: current.revision,
        state: nextState
      }, colabHeaders);
      assert.equal(saveRes.status, 200);
    }

    const adminAudit = await (await fetch(`${server.baseUrl}/api/admin/audit?action=ADMIN_USER_RBAC_UPDATE&limit=50`, { headers: { Cookie: master.cookie } })).json();
    const rbacEvent = adminAudit.events.find(ev => ev.action === 'ADMIN_USER_RBAC_UPDATE');
    assert.ok(rbacEvent, 'Evento ADMIN_USER_RBAC_UPDATE não pode ser apagado por flood de colaborador');

    const rawState = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
    const rawRbac = rawState.state.audit.find(ev => ev.action === 'ADMIN_USER_RBAC_UPDATE');
    assert.ok(rawRbac?.at && rawRbac?.timestamp, 'Evento admin deve gravar at e timestamp');
  } finally {
    await server.stop();
  }
});

test('R23A-P1-06: instance lock em diretório privado 0700 com recuperação de .takeover órfão e .lock vazio', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-p106-'));
  const { lockDir, lockFile, takeoverDir } = resolveInstanceLockPaths(dataDir);
  try {
    if (process.platform !== 'win32') {
      const dirInfo = await stat(lockDir);
      assert.equal(dirInfo.mode & 0o777, 0o700, 'Diretório de lock deve ter permissão 0700');
      assert.notEqual(path.resolve(lockDir), path.resolve(os.tmpdir()), 'Lock não deve ficar solto diretamente em /tmp');
    }

    await writeFile(lockFile, '999999999');
    await mkdir(takeoverDir, { recursive: true });
    const past = new Date(Date.now() - 30_000);
    await utimes(takeoverDir, past, past);
    const srv1 = await startTestServer({ dataDirectory: dataDir });
    try {
      const health = await (await fetch(`${srv1.baseUrl}/api/health`)).json();
      assert.equal(health.ok, true);
    } finally {
      await srv1.stop();
    }

    await writeFile(lockFile, '');
    const srv2 = await startTestServer({ dataDirectory: dataDir });
    try {
      const health = await (await fetch(`${srv2.baseUrl}/api/health`)).json();
      assert.equal(health.ok, true);
    } finally {
      await srv2.stop();
    }
  } finally {
    await rm(lockFile, { force: true }).catch(() => {});
    await rm(takeoverDir, { recursive: true, force: true }).catch(() => {});
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('R23A-P1-07: capabilities Tauri sem shell:allow-open nem updater:default', async () => {
  const caps = JSON.parse(await readFile(path.join(ROOT, 'desktop', 'src-tauri', 'capabilities', 'default.json'), 'utf8'));
  assert.deepEqual(caps.permissions, ['core:default']);
});

test('R23A-P1-08: process_guard.rs implementa detecção de executável no macOS via proc_pidpath', async () => {
  const src = await readFile(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'process_guard.rs'), 'utf8');
  assert.match(src, /#\[cfg\(target_os = "macos"\)\][\s\S]*proc_pidpath/);
});

// ============================================================================
// GRUPO 3 — OS 7 ACHADOS P2 (MÉDIOS) E 3 ACHADOS P3 (BAIXOS)
// ============================================================================

test('R23A-P2-01: POST /api/auth/setup/verify paralelo é serializado (apenas um 200, outro 409)', async () => {
  const server = await startTestServer({});
  try {
    const begin = await (await postJson(`${server.baseUrl}/api/auth/setup`, {
      username: 'race.setup',
      displayName: 'Titular Corrida Teste',
      email: 'race.setup@example.test',
      password: 'Senha-Corrida-2026!'
    })).json();
    const code = generateTotp(begin.manualSecret);
    const [r1, r2] = await Promise.all([
      postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: begin.setupToken, code }),
      postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: begin.setupToken, code })
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `Esperado [200, 409], obtido ${JSON.stringify(statuses)}`);
  } finally {
    await server.stop();
  }
});

test('R23A-P2-02: login() bloqueia workspace suspenso e init() não trunca trustedDevices de 500 para 10', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-p202-'));
  const sessionSecret = randomBytes(48).toString('base64url');
  const encryptionKey = randomBytes(32).toString('base64');
  try {
    const sec = new SecurityManager({ dataDirectory: dir, sessionSecret, encryptionKey });
    await sec.init();
    const setup = await sec.beginSetup({
      username: 'master.p202',
      displayName: 'Master P202 Teste',
      email: 'master.p202@example.test',
      password: 'Senha-Master-2026!'
    }, '127.0.0.1');
    await sec.finishSetup({ setupToken: setup.setupToken, skipMfa: true });

    const ws2 = await sec.beginWorkspaceRegistration({
      workspaceName: 'Escritório Suspenso Teste',
      username: 'owner.ws2',
      displayName: 'Titular WS2 Teste',
      email: 'owner.ws2@example.test',
      password: 'Senha-WS2-2026!'
    }, '127.0.0.1');
    const ws2Done = await sec.finishWorkspaceRegistration({ setupToken: ws2.setupToken, skipMfa: true });
    await sec.setWorkspaceStatus(ws2Done.workspace.id, 'suspended');

    await assert.rejects(
      () => sec.login({ username: 'owner.ws2', password: 'Senha-WS2-2026!', trustBrowser: true }, '127.0.0.1'),
      err => err?.statusCode === 403
    );

    const expiresAt = Date.now() + 86_400_000;
    sec.state.trustedDevices = Array.from({ length: 17 }, (_, i) => ({
      id: `td-${i}`,
      tokenHash: `hash-${i}`,
      username: `user-${i}`,
      workspaceId: sec.state.defaultWorkspaceId,
      userAgent: 'TestBrowser',
      createdAt: new Date().toISOString(),
      expiresAt
    }));
    await sec.save();

    const reloaded = new SecurityManager({ dataDirectory: dir, sessionSecret, encryptionKey });
    await reloaded.init();
    assert.equal(reloaded.state.trustedDevices.length, 17, 'init() não pode truncar trustedDevices válidos para 10');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R23A-P2-03: primeira vinculação de e-mail em conta sem e-mail prévio exige step-up/reautenticação', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { email: '', skipMfa: true });
    const withoutAuth = await postJson(`${server.baseUrl}/api/auth/profile`, {
      displayName: 'Advogada Titular Teste',
      email: 'primeiro.email@example.test'
    }, master.headers);
    assert.equal(withoutAuth.status, 403);
    const denied = await withoutAuth.json();
    assert.equal(denied.code, 'REAUTH_REQUIRED');

    const withAuth = await postJson(`${server.baseUrl}/api/auth/profile`, {
      displayName: 'Advogada Titular Teste',
      email: 'primeiro.email@example.test',
      currentPassword: master.password
    }, master.headers);
    assert.equal(withAuth.status, 200);
    const updated = await withAuth.json();
    assert.equal(updated.user.email, 'primeiro.email@example.test');
  } finally {
    await server.stop();
  }
});

test('R23A-P2-04: SQLite claimNextOutboxBatch isola poison-pill e getRecentHistory decifra last_error', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-p204-'));
  const sec = new SecurityManager({
    dataDirectory: dir,
    sessionSecret: randomBytes(48).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64')
  });
  await sec.init();
  const db = new NotificationDatabase({ tenantDir: dir, securityManager: sec });
  try {
    const { id: id1 } = db.enqueueOutbox({
      workspaceId: 'ws-test',
      eventType: 'SYSTEM_TEST',
      recipient: 'ok1@example.test',
      idempotencyKey: 'p204-1',
      payload: { subject: 'Teste 1' }
    });
    const { id: id2 } = db.enqueueOutbox({
      workspaceId: 'ws-test',
      eventType: 'SYSTEM_TEST',
      recipient: 'ok2@example.test',
      idempotencyKey: 'p204-2',
      payload: { subject: 'Teste 2' }
    });
    db.db.prepare('UPDATE notification_outbox SET payload = ? WHERE id = ?').run('enc:v1:AAAA:BBB:CCCC', id1);

    const claimed = db.claimNextOutboxBatch(10);
    assert.equal(claimed.length, 1, 'Item saudável deve ser reivindicado mesmo com poison-pill no lote');
    assert.equal(claimed[0].id, id2);

    const poisonRow = db.db.prepare('SELECT status FROM notification_outbox WHERE id = ?').get(id1);
    assert.equal(poisonRow.status, 'FAILED', 'Item poison-pill deve ser marcado como FAILED');

    const history = db.getRecentHistory(10);
    const poisonHistory = history.find(row => row.id === id1);
    assert.ok(poisonHistory, 'Item deve aparecer no histórico recente');
    assert.equal(poisonHistory.last_error, 'OUTBOX_PAYLOAD_UNREADABLE', 'getRecentHistory deve decifrar last_error em vez de vazar ciphertext');
    assert.ok(!String(poisonHistory.last_error || '').startsWith('enc:v1:'));
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('R23A-P2-05: SearchIndex.ensure() usa single-flight e indexa eventos admin (user/details/timestamp)', async () => {
  let ocrCalls = 0;
  const index = new SearchIndex({
    loadOcrText: async () => {
      ocrCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return 'Texto OCR sintético de teste';
    }
  });
  const state = {
    documents: [{
      id: 'doc-1',
      title: 'Petição Inicial Teste',
      fileName: 'peticao.pdf',
      intelligence: { ocr: { checksum: 'sha256-r23-ocr-1' } }
    }],
    audit: [{
      id: 'aud-admin-1',
      timestamp: '2026-12-22T12:00:00.000Z',
      user: 'gestor.admin.teste',
      action: 'ADMIN_USER_RBAC_UPDATE',
      details: 'Alteração sintética de papel administrativo'
    }]
  };

  await Promise.all(Array.from({ length: 5 }, () => index.ensure({ state, revision: 'rev-1' })));
  assert.equal(ocrCalls, 1, `Esperado 1 carga OCR com single-flight, obtido ${ocrCalls}`);

  const hitsByUser = index.search('gestor.admin.teste');
  assert.ok(hitsByUser.some(r => r.entityType === 'audit'), 'Evento admin deve ser encontrado por user');
  const hitsByDetails = index.search('Alteração sintética de papel');
  assert.ok(hitsByDetails.some(r => r.entityType === 'audit'), 'Evento admin deve ser encontrado por details');
});

test('R23A-P2-06: workflows desktop fazem checkout de inputs.tag e usam --frozen-lockfile', async () => {
  const macosYml = await readFile(path.join(ROOT, '.github', 'workflows', 'desktop-macos.yml'), 'utf8');
  const releaseYml = await readFile(path.join(ROOT, '.github', 'workflows', 'desktop-release.yml'), 'utf8');
  assert.match(macosYml, /uses:\s*actions\/checkout@v4\s*\n\s*with:\s*\n\s*ref:\s*\$\{\{\s*github\.event\.inputs\.tag\s*\}\}/);
  assert.match(macosYml, /pnpm --dir desktop install --frozen-lockfile/);
  assert.match(releaseYml, /pnpm --dir desktop install --frozen-lockfile/);
});

test('R23A-P2-07: scripts de manutenção respeitam instance lock, gravam atomicamente e state-doctor backup usa formato oficial', async () => {
  const sharedEnv = {
    AUTH_SESSION_SECRET: randomBytes(48).toString('base64url'),
    AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64')
  };
  const server = await startTestServer({ env: sharedEnv });
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });
    const getRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } });
    const current = await getRes.json();
    const saveRes = await postJson(`${server.baseUrl}/api/state`, {
      revision: current.revision,
      state: { ...current.state, processes: [{ id: 'proc-r23', number: '0000001-00.2026.8.21.0001', title: 'Processo Teste R23' }] }
    }, master.headers);
    assert.equal(saveRes.status, 200);

    const migrateWhileRunning = await new Promise(resolve => {
      const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'state-doctor.mjs'), 'migrate'], {
        env: { ...process.env, ...sharedEnv, ATRIUM_DATA_DIR: server.dataDirectory },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { out += d.toString(); });
      child.once('exit', code => resolve({ code, out }));
    });
    assert.notEqual(migrateWhileRunning.code, 0, 'state-doctor migrate deve falhar quando o servidor está ativo');
    assert.match(migrateWhileRunning.out, /servidor ATRIUM está em execução/);

    const backupRun = await new Promise(resolve => {
      const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'state-doctor.mjs'), 'backup'], {
        env: { ...process.env, ...sharedEnv, ATRIUM_DATA_DIR: server.dataDirectory },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { out += d.toString(); });
      child.once('exit', code => resolve({ code, out }));
    });
    assert.equal(backupRun.code, 0, `state-doctor backup falhou: ${backupRun.out}`);
    const backupsDir = path.join(server.dataDirectory, 'migrations', 'pre-migration');
    const files = (await readdir(backupsDir)).filter(f => f.startsWith('manual-backup-'));
    assert.ok(files.length >= 1);
    const backupObj = JSON.parse(await readFile(path.join(backupsDir, files[0]), 'utf8'));
    assert.equal(backupObj.format, 'atrium-encrypted-backup-v1');
    assert.ok(backupObj.encryptedState?.ciphertext && /^[a-f0-9]{64}$/.test(backupObj.checksum));

    // Prova cruzada R20B + R23B: backup gerado pelo state-doctor deve restaurar com HTTP 200
    // no mesmo workspace (validando AAD atrium-backup-v1:<workspaceId> e __backupWorkspaceId)
    // e ser rejeitado com HTTP 400 em outro workspace.
    const restoreSame = await postJson(`${server.baseUrl}/api/system/backup/restore`, {
      backupData: backupObj,
      password: master.password
    }, master.headers);
    assert.equal(restoreSame.status, 200, `restore do backup state-doctor no mesmo workspace deve retornar 200, veio ${restoreSame.status}`);
    const restoreSameBody = await restoreSame.json();
    assert.equal(restoreSameBody.ok, true);

    const otherServer = await startTestServer({ env: sharedEnv });
    try {
      const otherMaster = await setupMaster(otherServer.baseUrl, { skipMfa: true });
      const restoreOther = await postJson(`${otherServer.baseUrl}/api/system/backup/restore`, {
        backupData: backupObj,
        password: otherMaster.password
      }, otherMaster.headers);
      assert.equal(restoreOther.status, 400, `restore cross-workspace do backup state-doctor deve retornar 400, veio ${restoreOther.status}`);
    } finally {
      await otherServer.stop();
    }
  } finally {
    await server.stop();
  }

  for (const rel of ['scripts/migrate-judicial-secrets.mjs', 'scripts/reset-judicial-connections.mjs']) {
    const src = await readFile(path.join(ROOT, rel), 'utf8');
    assert.match(src, /assertInstanceNotRunning/, `${rel} deve verificar instance lock`);
    assert.match(src, /writeFileAtomicDurable/, `${rel} deve gravar atomicamente com fsync`);
  }
});

test('R23A-P3-01: preserveWorkspaceMasterIdentity respeita ordem do cookie atual e persistSessionsSnapshot é atômico 0600', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-p301-'));
  try {
    const sec = new SecurityManager({
      dataDirectory: dir,
      sessionSecret: randomBytes(48).toString('base64url'),
      encryptionKey: randomBytes(32).toString('base64')
    });
    await sec.init();
    const setup = await sec.beginSetup({
      username: 'master.p301',
      displayName: 'Master P301 Teste',
      email: 'master.p301@example.test',
      password: 'Senha-P301-2026!'
    }, '127.0.0.1');
    const verified = await sec.finishSetup({ setupToken: setup.setupToken, skipMfa: true });
    await sec.preserveWorkspaceMasterIdentity({
      workspaceId: sec.state.defaultWorkspaceId,
      username: 'master.p301',
      req: { headers: { cookie: `atrium_session=obsoleto-invalido; keller_session=${verified.token}` } }
    });
    const count = await sec.persistSessionsSnapshot();
    assert.equal(count, 1);
    if (process.platform !== 'win32') {
      const mode = (await stat(sec.sessionsSnapshotFile())).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R23A-P3-02: install.sh cita Exec=, healthcheck valida atrium-api e server.log tem rotação e modo 0600', async () => {
  const installSh = await readFile(path.join(ROOT, 'packaging', 'linux', 'install.sh'), 'utf8');
  assert.match(installSh, /Exec="\$APP_DIR\/ATRIUM\.AppImage" %U/);

  const libRs = await readFile(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
  assert.match(libRs, /\\"service\\":\\"atrium-api\\"/);
  assert.match(libRs, /SERVER_LOG_MAX_BYTES/);
  assert.match(libRs, /opts\.mode\(0o600\)/);
});

test('R23A-P3-03: escrita atômica durável com fsync (handle.sync) em app-state.json, security.json e createPreMigrationBackup', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-p303-'));
  try {
    const target = path.join(dir, 'atomic-test.json');
    await writeFileAtomicDurable(target, JSON.stringify({ ok: true }));
    assert.equal(JSON.parse(await readFile(target, 'utf8')).ok, true);
    if (process.platform !== 'win32') {
      assert.equal((await stat(target)).mode & 0o777, 0o600);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const privateFs = await readFile(path.join(ROOT, 'lib', 'core', 'private-fs.mjs'), 'utf8');
  assert.match(privateFs, /await handle\.sync\(\)/);
  const serverSrc = await readFile(path.join(ROOT, 'server.mjs'), 'utf8');
  assert.match(serverSrc, /async function createPreMigrationBackup[\s\S]*writeFileAtomicDurable/);
  assert.match(serverSrc, /async function writePrivateJsonAtomically[\s\S]*writeFileAtomicDurable/);
  assert.match(serverSrc, /const stateFile = appStateFile\(\);\s*\n\s*await writeFileAtomicDurable\(stateFile/);
  const secSrc = await readFile(path.join(ROOT, 'lib', 'security.mjs'), 'utf8');
  assert.match(secSrc, /await writeFileAtomicDurable\(this\.file, snapshot\)/);
});

// ============================================================================
// GRUPO 4 — FECHAMENTO DOS BLOQUEADORES E OBSERVAÇÕES DA REVISÃO R23B (R2)
// ============================================================================

test('REV23B-BLK-01: PATCH /api/office/roles/:id ao remover office.manage sincroniza role, revoga sessões/trustedDevices e protege último gestor', async () => {
  const server = await startTestServer({});
  try {
    const master = await setupMaster(server.baseUrl, { skipMfa: true });

    const createRoleRes = await postJson(`${server.baseUrl}/api/office/roles`, {
      name: 'Gestor Temporário Teste',
      description: 'Papel customizado com gestão temporária',
      memberKinds: ['lawyer', 'staff'],
      permissions: ['office.manage', 'members.manage', 'audit.read', 'processes.read_all'],
      password: master.password
    }, master.headers);
    assert.equal(createRoleRes.status, 201, 'Criação de papel customizado com office.manage deve retornar 201');
    const createdRole = (await createRoleRes.json()).role;
    assert.ok(createdRole?.id);

    const regRes = await postJson(`${server.baseUrl}/api/auth/register`, {
      username: 'custom.admin.r23',
      displayName: 'Gestora Custom Teste',
      email: 'custom.admin.r23@example.test',
      password: 'Senha-Custom-Admin-2026!'
    }, master.headers);
    assert.equal(regRes.status, 200);
    const reg = await regRes.json();
    const verifyReg = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
      setupToken: reg.setupToken,
      skipMfa: true
    });
    assert.equal(verifyReg.status, 200);

    const usersBefore = await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } })).json();
    const member = usersBefore.users.find(u => u.username === 'custom.admin.r23');
    assert.ok(member);

    const activateRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: member.id,
      status: 'active',
      role: 'collaborator',
      password: master.password
    }, master.headers);
    assert.equal(activateRes.status, 200);

    const assignCustomRes = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(member.id)}`, {
      method: 'PATCH',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ officeRoleId: createdRole.id, password: master.password })
    });
    assert.equal(assignCustomRes.status, 200);
    const assignedBody = await assignCustomRes.json();
    assert.equal(assignedBody.member.role, 'admin', 'Atribuir papel customizado com office.manage deve promover user.role para admin');

    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'custom.admin.r23',
      password: 'Senha-Custom-Admin-2026!',
      trustBrowser: true
    });
    assert.equal(loginRes.status, 200);
    const oldCookie = cookieValue(loginRes, 'keller_session');
    const oldTrusted = cookieValue(loginRes, 'keller_trusted');
    assert.ok(oldCookie && oldTrusted);

    const overviewBefore = await fetch(`${server.baseUrl}/api/admin/overview`, { headers: { Cookie: oldCookie } });
    assert.equal(overviewBefore.status, 200, 'Membro com papel customizado administrativo deve acessar /api/admin/overview antes do rebaixamento');

    const stripRoleRes = await fetch(`${server.baseUrl}/api/office/roles/${encodeURIComponent(createdRole.id)}`, {
      method: 'PATCH',
      headers: { ...master.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: ['processes.read_all'], password: master.password })
    });
    assert.equal(stripRoleRes.status, 200);

    const usersAfter = await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } })).json();
    const demotedUser = usersAfter.users.find(u => u.username === 'custom.admin.r23');
    assert.equal(demotedUser?.role, 'collaborator', 'Remover office.manage do papel customizado deve sincronizar user.role para collaborator');

    const oldStatus = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: oldCookie } })).json();
    assert.equal(oldStatus.authenticated, false, 'Sessão anterior deve ser revogada imediatamente');
    const oldOverview = await fetch(`${server.baseUrl}/api/admin/overview`, { headers: { Cookie: oldCookie } });
    assert.equal(oldOverview.status, 401, 'Sessão anterior revogada deve receber 401 em /api/admin/overview');

    const oldTrustedStatus = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: oldTrusted } })).json();
    assert.equal(oldTrustedStatus.trustedDevice, false, 'trustedDevices do membro rebaixado devem ser removidos');

    const reloginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'custom.admin.r23',
      password: 'Senha-Custom-Admin-2026!'
    });
    assert.equal(reloginRes.status, 200);
    const reloginBody = await reloginRes.json();
    assert.equal(reloginBody.user.role, 'collaborator');
    const newCookie = cookieValue(reloginRes, 'keller_session');
    const overviewAfter = await fetch(`${server.baseUrl}/api/admin/overview`, { headers: { Cookie: newCookie } });
    assert.equal(overviewAfter.status, 403, 'Novo login após remoção de office.manage deve receber 403 em /api/admin/overview');
    const auditAfter = await fetch(`${server.baseUrl}/api/admin/audit`, { headers: { Cookie: newCookie } });
    assert.equal(auditAfter.status, 403, 'Novo login após remoção de office.manage deve receber 403 em /api/admin/audit');
  } finally {
    await server.stop();
  }

  // Proteção do último gestor ativo em updateOfficeRole (lança 409 sem mutar o papel)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-blk01-'));
  try {
    const sec = new SecurityManager({
      dataDirectory: dir,
      sessionSecret: randomBytes(48).toString('base64url'),
      encryptionKey: randomBytes(32).toString('base64')
    });
    await sec.init();
    const wsId = sec.state.defaultWorkspaceId;
    const custom = await sec.createOfficeRole({
      name: 'Gestor Único Custom',
      permissions: ['office.manage', 'processes.read_all']
    }, wsId);
    sec.state.users = [{
      id: 'usr-unico-gestor',
      username: 'unico.gestor',
      displayName: 'Único Gestor Teste',
      role: 'admin',
      officeRoleId: custom.id,
      permissionOverrides: [],
      status: 'active',
      workspaceId: wsId
    }];
    await assert.rejects(
      () => sec.updateOfficeRole(custom.id, { permissions: ['processes.read_all'] }, wsId),
      err => err?.statusCode === 409,
      'Remover office.manage do último gestor ativo deve lançar 409'
    );
    const persistedRole = sec.publicOfficeRoles(wsId).find(r => r.id === custom.id);
    const persistedPerms = persistedRole?.defaultPermissions || persistedRole?.permissions || [];
    assert.ok(persistedPerms.includes('office.manage'), 'Permissões do papel não podem ser mutadas quando o 409 aborta a alteração');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('REV23B-BLK-02: FactoryResetService preserva .runtime-locks no workspace padrão em listMovableEntries() e plan()', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r23b-blk02-'));
  try {
    const runtimeLocksDir = path.join(dataDir, '.runtime-locks');
    await mkdir(runtimeLocksDir, { recursive: true });
    await writeFile(path.join(runtimeLocksDir, 'atrium-instance-teste.lock'), String(process.pid), 'utf8');
    await writeFile(path.join(dataDir, 'app-state.json'), '{"version":1}', 'utf8');
    await writeFile(path.join(dataDir, 'security.json'), '{}', 'utf8');

    const actor = { username: 'titular.r23', role: 'master_admin', workspaceId: 'default' };
    const service = new FactoryResetService({
      dataDirectory: dataDir,
      workspaceDirectory: dataDir,
      workspaceId: 'default',
      isDefaultWorkspace: true,
      securityAdapter: {
        authorizeFactoryReset: async () => true
      }
    });

    const movableNames = (await service.listMovableEntries()).map(entry => entry.name);
    assert.ok(!movableNames.includes('.runtime-locks'), '.runtime-locks não pode aparecer em listMovableEntries()');
    assert.ok(movableNames.includes('app-state.json'), 'app-state.json deve continuar movível');

    const planned = await service.plan({ actor, workspaceId: 'default' });
    assert.ok(planned.preservedEntries.includes('.runtime-locks'), 'plan().preservedEntries deve incluir .runtime-locks');
    assert.ok(
      !planned.entries.some(item => item.path === '.runtime-locks' || item.path.startsWith(`.runtime-locks${path.sep}`)),
      'plan().entries não pode incluir arquivos de .runtime-locks'
    );
    assert.ok(planned.entries.some(item => item.path === 'app-state.json'), 'plan().entries deve listar app-state.json');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
