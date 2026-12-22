import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { link, open, readFile, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDirSync, ensurePrivateFileMode, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from './private-fs.mjs';

const IS_POSIX = process.platform !== 'win32';
const DEFAULT_STALE_TAKEOVER_MS = 10_000;
const DEFAULT_STALE_EMPTY_LOCK_MS = 2_000;

function resolveLockDirectory(resolvedDataDir) {
  if (process.env.ATRIUM_INSTANCE_LOCK_DIR) {
    const explicit = path.resolve(process.env.ATRIUM_INSTANCE_LOCK_DIR);
    ensurePrivateDirSync(explicit);
    return explicit;
  }
  if (!IS_POSIX) {
    const winDir = path.join(os.tmpdir(), 'atrium-locks');
    ensurePrivateDirSync(winDir);
    return winDir;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const runtimeBase = process.env.XDG_RUNTIME_DIR && existsSync(process.env.XDG_RUNTIME_DIR)
    ? process.env.XDG_RUNTIME_DIR
    : os.tmpdir();
  const candidate = path.join(runtimeBase, `atrium-locks-${uid}`);
  try {
    if (!existsSync(candidate)) {
      mkdirSync(candidate, { recursive: true, mode: PRIVATE_DIR_MODE });
    }
    const info = lstatSync(candidate);
    if (info.isDirectory() && !info.isSymbolicLink() && info.uid === uid) {
      ensurePrivateDirSync(candidate);
      return candidate;
    }
  } catch {
    // Caso o caminho em /tmp tenha sido pré-criado por outro usuário ou falhe,
    // recua para um subdiretório privado dentro do próprio diretório de dados.
  }
  const fallback = path.join(resolvedDataDir, '.runtime-locks');
  ensurePrivateDirSync(fallback);
  return fallback;
}

export function resolveInstanceLockPaths(dataDir) {
  const resolvedDataDir = path.resolve(dataDir);
  const lockDir = resolveLockDirectory(resolvedDataDir);
  const digest = createHash('sha256').update(resolvedDataDir).digest('hex').slice(0, 16);
  const lockFile = path.join(lockDir, `atrium-instance-${digest}.lock`);
  const takeoverDir = `${lockFile}.takeover`;
  return { lockDir, lockFile, takeoverDir };
}

export function isProcessAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
  if (numericPid === process.pid) return true;
  try {
    process.kill(numericPid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function readLockHolderPidSync(dataDir) {
  const { lockFile } = resolveInstanceLockPaths(dataDir);
  try {
    const raw = readFileSync(lockFile, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

export function assertInstanceNotRunning(dataDir, operationName = 'Esta operação') {
  const holderPid = readLockHolderPidSync(dataDir);
  if (holderPid && holderPid !== process.pid && isProcessAlive(holderPid)) {
    throw new Error(`${operationName} bloqueada: o servidor ATRIUM está em execução neste diretório de dados (PID ${holderPid}). Encerre o servidor antes de executar a manutenção.`);
  }
}

async function writeLockAtomically(lockFile, pid = process.pid) {
  const tempFile = `${lockFile}.pid-${pid}-${randomBytes(4).toString('hex')}`;
  let handle = null;
  try {
    handle = await open(tempFile, 'wx', PRIVATE_FILE_MODE);
    await handle.writeFile(String(pid), 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await ensurePrivateFileMode(tempFile);
    await link(tempFile, lockFile);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempFile).catch(() => {});
  }
}

function staleTakeoverThresholdMs(overrideMs) {
  if (Number.isFinite(overrideMs) && overrideMs > 0) return overrideMs;
  const fromEnv = Number(process.env.ATRIUM_INSTANCE_LOCK_STALE_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 100) return fromEnv;
  return DEFAULT_STALE_TAKEOVER_MS;
}

export async function acquireInstanceLock(dataDir, {
  staleTakeoverMs,
  staleEmptyLockMs = DEFAULT_STALE_EMPTY_LOCK_MS,
  onLocked
} = {}) {
  const { lockFile, takeoverDir } = resolveInstanceLockPaths(dataDir);
  const takeoverStaleLimit = staleTakeoverThresholdMs(staleTakeoverMs);
  let owned = false;

  const release = () => {
    if (!owned) return;
    try {
      if (Number(readFileSync(lockFile, 'utf8').trim()) === process.pid) {
        unlinkSync(lockFile);
      }
    } catch {}
    owned = false;
  };

  try {
    await writeLockAtomically(lockFile, process.pid);
    owned = true;
    return { lockFile, takeoverDir, release };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }

  let takeoverOwned = false;
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        mkdirSync(takeoverDir, { mode: PRIVATE_DIR_MODE });
        takeoverOwned = true;
        break;
      } catch (mkdirError) {
        if (mkdirError?.code !== 'EEXIST') throw mkdirError;
        // Se o diretório .takeover ficou órfão após um SIGKILL/OOM antigo,
        // move-o atomicamente antes de remover para eliminar a janela TOCTOU.
        try {
          const info = await stat(takeoverDir);
          if (Date.now() - info.mtimeMs >= takeoverStaleLimit) {
            const stalePath = `${takeoverDir}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
            try {
              renameSync(takeoverDir, stalePath);
              try { rmdirSync(stalePath); } catch {}
            } catch (staleError) {
              if (staleError?.code !== 'ENOENT') throw staleError;
            }
            continue;
          }
        } catch (statError) {
          if (statError?.code === 'ENOENT') continue;
        }
        if (attempt === 39) throw mkdirError;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }

    let holderPid = 0;
    let lockRaw = '';
    try {
      lockRaw = (await readFile(lockFile, 'utf8')).trim();
      holderPid = Number(lockRaw) || 0;
    } catch (readError) {
      if (readError?.code === 'ENOENT') {
        await writeLockAtomically(lockFile, process.pid);
        owned = true;
        return { lockFile, takeoverDir, release };
      }
      throw readError;
    }

    if (!Number.isInteger(holderPid) || holderPid <= 0) {
      // Lock vazio ou corrompido (ex.: crash entre criação e escrita em versão anterior).
      // Se for muito recente, aguarda brevemente; se continuar inválido ou antigo, recupera.
      const emptyLockLimit = Number.isFinite(staleEmptyLockMs) && staleEmptyLockMs >= 0
        ? staleEmptyLockMs
        : DEFAULT_STALE_EMPTY_LOCK_MS;
      let lockAgeMs = emptyLockLimit;
      try {
        const info = await stat(lockFile);
        lockAgeMs = Date.now() - info.mtimeMs;
      } catch {}
      if (lockAgeMs < emptyLockLimit) {
        const waitMs = Math.min(250, Math.max(0, emptyLockLimit - lockAgeMs));
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        try {
          const retryRaw = (await readFile(lockFile, 'utf8')).trim();
          holderPid = Number(retryRaw) || 0;
        } catch {}
      }
    }

    if (Number.isInteger(holderPid) && holderPid > 0 && holderPid !== process.pid && isProcessAlive(holderPid)) {
      if (typeof onLocked === 'function') onLocked(holderPid);
      throw new Error(`ATRIUM já está em execução neste diretório de dados (PID ${holderPid}). Encerrando para evitar perda de dados.`);
    }

    await unlink(lockFile).catch(unlinkError => {
      if (unlinkError?.code !== 'ENOENT') throw unlinkError;
    });
    await writeLockAtomically(lockFile, process.pid);
    owned = true;
    return { lockFile, takeoverDir, release };
  } finally {
    if (takeoverOwned) {
      try { rmdirSync(takeoverDir); } catch {}
    }
  }
}
