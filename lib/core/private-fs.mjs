import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { chmod, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../atomic-rename.mjs';

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

const IS_POSIX = process.platform !== 'win32';

async function fsyncDirectoryBestEffort(dirPath) {
  if (!IS_POSIX) return;
  let dirHandle = null;
  try {
    dirHandle = await open(dirPath, 'r');
    await dirHandle.sync();
  } catch (error) {
    const code = error?.code;
    if (code && !['EINVAL', 'EROFS', 'EBADF', 'EPERM', 'EACCES', 'EISDIR'].includes(code)) {
      // Alguns sistemas de arquivos virtuais podem recusar fsync em diretório com códigos específicos.
    }
  } finally {
    if (dirHandle) await dirHandle.close().catch(() => {});
  }
}

export async function writeFileAtomicDurable(targetPath, data, { encoding = 'utf8', ensureDir = true } = {}) {
  const dir = path.dirname(targetPath);
  if (ensureDir) await ensurePrivateDir(dir);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  let handle = null;
  try {
    handle = await open(tmpPath, 'wx', PRIVATE_FILE_MODE);
    await handle.writeFile(data, encoding ? { encoding } : undefined);
    await handle.sync();
    await handle.close();
    handle = null;
    await ensurePrivateFileMode(tmpPath);
    await renameWithRetry(tmpPath, targetPath);
    await fsyncDirectoryBestEffort(dir);
    await ensurePrivateFileMode(targetPath);
    return targetPath;
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function ensurePrivateDir(dirPath, { ancestors = [] } = {}) {
  await mkdir(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
  if (IS_POSIX) {
    for (const ancestor of ancestors) {
      if (ancestor) await chmod(ancestor, PRIVATE_DIR_MODE).catch(() => {});
    }
    await chmod(dirPath, PRIVATE_DIR_MODE).catch(() => {});
  }
  return dirPath;
}

export function ensurePrivateDirSync(dirPath, { ancestors = [] } = {}) {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  if (IS_POSIX) {
    for (const ancestor of ancestors) {
      if (ancestor && existsSync(ancestor)) {
        try { chmodSync(ancestor, PRIVATE_DIR_MODE); } catch {}
      }
    }
    try { chmodSync(dirPath, PRIVATE_DIR_MODE); } catch {}
  }
  return dirPath;
}

export async function ensurePrivateFileMode(filePath) {
  if (IS_POSIX) {
    await chmod(filePath, PRIVATE_FILE_MODE).catch(() => {});
  }
  return filePath;
}

export function ensurePrivateFileSync(filePath, { ancestors = [] } = {}) {
  ensurePrivateDirSync(path.dirname(filePath), { ancestors });
  if (!existsSync(filePath)) {
    closeSync(openSync(filePath, 'wx', PRIVATE_FILE_MODE));
  }
  if (IS_POSIX) {
    try { chmodSync(filePath, PRIVATE_FILE_MODE); } catch {}
  }
  return filePath;
}
