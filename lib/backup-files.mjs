/**
 * Cópias de segurança guardadas pelo servidor na pasta de dados: lista, exclusão e prazo de guarda.
 *
 * Só entram arquivos com nome gerado pelo próprio ATRIUM. O prazo de guarda nunca alcança os arquivos
 * de recuperação: eles podem ser a única via de um registro que não abriu.
 */
import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomicDurable } from './core/private-fs.mjs';

/** Prazos aceitos, em dias. Zero guarda sem prazo e é o padrão. */
export const BACKUP_RETENTION_DAYS = Object.freeze([0, 30, 90, 180, 365]);
/** Quantidade de cópias mais recentes que o prazo nunca exclui. */
export const BACKUP_RETENTION_KEEP = 3;
const POLICY_FILE = 'backup-policy.json';
const DAY_MS = 86_400_000;

const GROUPS = Object.freeze([
  { folder: 'backups', kind: 'manual', expires: true, pattern: /^atrium-backup-[\w-]+\.atrium-backup$/ },
  { folder: 'backups', kind: 'preventive', expires: true, pattern: /^safety-snapshot-pre-restore-[\w-]+\.atrium-backup$/ },
  { folder: 'backups', kind: 'import', expires: true, pattern: /^pre-import-[\w-]+\.atrium-backup$/ },
  { folder: 'migrations/pre-migration', kind: 'manual', expires: true, pattern: /^manual-backup-[\w-]+\.atrium-backup$/ },
  { folder: 'migrations/pre-migration', kind: 'update', expires: true, pattern: /^pre-migration-[\w-]+\.atrium-backup$/ },
  { folder: 'recovery', kind: 'recovery', expires: false, pattern: /^(?:app-state-pre-restore|app-state-corrupt|runtime-corrupt|orphan-documents-corrupt|isolated-records)-[\w-]+\.json$/ }
]);

/** Data escrita no nome, que sobrevive a uma cópia da pasta; sem ela, a data do arquivo. */
function createdAtOf(name, info) {
  const match = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(name);
  const fromName = match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : NaN;
  return Number.isFinite(fromName) ? fromName : info.mtimeMs;
}

/** Cópias do escritório, da mais recente para a mais antiga. */
export async function listBackupFiles(workspaceDirectory) {
  const files = [];
  for (const { folder, kind, expires, pattern } of GROUPS) {
    const directory = path.join(workspaceDirectory, ...folder.split('/'));
    let names;
    try {
      names = await readdir(directory);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names.filter(item => pattern.test(item))) {
      const info = await lstat(path.join(directory, name)).catch(() => null);
      // Atalho para fora da pasta de dados não é cópia do ATRIUM.
      if (!info?.isFile()) continue;
      files.push({ id: `${folder}/${name}`, name, kind, expires, size: info.size, createdAt: new Date(createdAtOf(name, info)).toISOString() });
    }
  }
  return files.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

/** Exclui uma cópia da lista. O identificador só vale se for igual a um item listado agora. */
export async function deleteBackupFile(workspaceDirectory, id) {
  const file = (await listBackupFiles(workspaceDirectory)).find(item => item.id === id);
  if (!file) return null;
  try {
    await unlink(path.join(workspaceDirectory, ...file.id.split('/')));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return file;
}

/** O que o prazo excluiria agora. As cópias mais recentes ficam, qualquer que seja a idade. */
export function expiredBackupFiles(files, days, now = Date.now()) {
  if (!days) return [];
  return files.filter(file => file.expires).slice(BACKUP_RETENTION_KEEP)
    .filter(file => now - Date.parse(file.createdAt) > days * DAY_MS);
}

/** Prazo escolhido pelo escritório. Arquivo ausente ou ilegível vale como guarda sem prazo. */
export async function readBackupRetention(workspaceDirectory) {
  try {
    const { retentionDays } = JSON.parse(await readFile(path.join(workspaceDirectory, POLICY_FILE), 'utf8'));
    return BACKUP_RETENTION_DAYS.includes(retentionDays) ? retentionDays : 0;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`[ATRIUM Cópias] Prazo de guarda ilegível; nada será excluído: ${error?.code || error?.name}`);
    return 0;
  }
}

export async function writeBackupRetention(workspaceDirectory, retentionDays) {
  await writeFileAtomicDurable(path.join(workspaceDirectory, POLICY_FILE), JSON.stringify({ version: 1, retentionDays, updatedAt: new Date().toISOString() }));
}

/** Aplica o prazo de guarda e devolve as cópias excluídas. */
export async function applyBackupRetention(workspaceDirectory, { now = Date.now() } = {}) {
  const days = await readBackupRetention(workspaceDirectory);
  if (!days) return [];
  const removed = [];
  for (const file of expiredBackupFiles(await listBackupFiles(workspaceDirectory), days, now)) {
    try {
      if (await deleteBackupFile(workspaceDirectory, file.id)) removed.push(file);
    } catch (error) {
      console.warn(`[ATRIUM Cópias] Cópia vencida não excluída: ${error?.code || error?.name}`);
    }
  }
  return removed;
}
