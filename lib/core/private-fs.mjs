import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

const IS_POSIX = process.platform !== 'win32';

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
