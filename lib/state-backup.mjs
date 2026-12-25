/**
 * Formato dos backups cifrados do escritório e arquivos de recuperação do estado.
 *
 * - `v2` (atual): AES-256-GCM com AAD vinculado ao escritório e marcador
 *   `__backupWorkspaceId` dentro do conteúdo cifrado.
 * - `v1` com AAD: compilações intermediárias da 3.6.1; mesma garantia de vínculo.
 * - `v1` sem AAD: versões publicadas de 3.0.0 a 3.6.0. O escritório declarado no
 *   envelope não é autenticado, por isso só é aceito com confirmação explícita e em
 *   instalação de escritório único.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir, writeFileAtomicDurable } from './core/private-fs.mjs';

export const ENCRYPTED_BACKUP_FORMAT = 'atrium-encrypted-backup-v2';
export const LEGACY_ENCRYPTED_BACKUP_FORMAT = 'atrium-encrypted-backup-v1';

const AAD_PREFIXES = Object.freeze({
  [ENCRYPTED_BACKUP_FORMAT]: 'atrium-backup-v2',
  [LEGACY_ENCRYPTED_BACKUP_FORMAT]: 'atrium-backup-v1'
});

export const LEGACY_BACKUP_MULTI_WORKSPACE_MESSAGE = 'Este backup usa o formato antigo (v1, gerado até a versão 3.6.0), que não comprova o escritório de origem. Como esta instalação tem mais de um escritório, ele não pode ser restaurado aqui. Restaure-o em uma instalação com um único escritório e gere um novo backup.';
export const LEGACY_BACKUP_CONFIRMATION_MESSAGE = 'Este backup usa o formato antigo (v1, gerado até a versão 3.6.0), que não comprova o escritório de origem. A chave está correta. Para restaurar, confirme que o arquivo pertence a este escritório (allowLegacyBackup).';
const DECRYPT_FAILURE_MESSAGE = 'Falha ao descriptografar o backup. Verifique se a chave do escritório é a mesma e se o arquivo não foi alterado.';

export function invalidBackup(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function isSupportedBackupFormat(format) {
  return typeof format === 'string' && Object.hasOwn(AAD_PREFIXES, format);
}

export function backupAadForWorkspace(workspaceId, format = ENCRYPTED_BACKUP_FORMAT) {
  return Buffer.from(`${AAD_PREFIXES[format]}:${String(workspaceId || '')}`, 'utf8');
}

export function buildEncryptedBackup(state, { security, appVersion, workspaceId, createdBy, purpose, sourceRevision } = {}) {
  const resolvedWorkspaceId = String(workspaceId || '').trim();
  const plaintext = JSON.stringify({
    ...(state && typeof state === 'object' && !Array.isArray(state) ? state : {}),
    __backupWorkspaceId: resolvedWorkspaceId
  });
  return {
    format: ENCRYPTED_BACKUP_FORMAT,
    createdAt: new Date().toISOString(),
    createdBy: createdBy || 'system',
    appVersion,
    workspaceId: resolvedWorkspaceId,
    ...(purpose ? { purpose } : {}),
    ...(sourceRevision ? { sourceRevision } : {}),
    encryptedState: security.encrypt(plaintext, { aad: backupAadForWorkspace(resolvedWorkspaceId) }),
    checksum: createHash('sha256').update(plaintext).digest('hex')
  };
}

/**
 * Decifra o conteúdo do backup. Devolve `bound: true` quando o escritório de origem está
 * autenticado pela AAD; o formato antigo sem AAD só passa com `allowLegacy` e um único
 * escritório na instalação.
 */
export function decryptBackupPlaintext(backup, { security, workspaceId, allowLegacy = false, workspaceCount = 1 } = {}) {
  try {
    return { plaintext: security.decrypt(backup.encryptedState, { aad: backupAadForWorkspace(workspaceId, backup.format) }), bound: true };
  } catch {
    if (backup.format !== LEGACY_ENCRYPTED_BACKUP_FORMAT) throw invalidBackup(DECRYPT_FAILURE_MESSAGE);
  }
  let plaintext;
  try {
    plaintext = security.decrypt(backup.encryptedState);
  } catch {
    throw invalidBackup(DECRYPT_FAILURE_MESSAGE);
  }
  // A cifra abriu com a chave local: o arquivo é autêntico, mas o vínculo não é comprovado.
  if (workspaceCount > 1) throw invalidBackup(LEGACY_BACKUP_MULTI_WORKSPACE_MESSAGE);
  if (allowLegacy !== true) throw invalidBackup(LEGACY_BACKUP_CONFIRMATION_MESSAGE);
  return { plaintext, bound: false };
}

/** Verdadeiro quando o estado não tem processos, contatos nem tarefas. */
export function isEmptyBackupState(state) {
  return ['processes', 'contacts', 'tasks'].every(collection => !Array.isArray(state?.[collection]) || state[collection].length === 0);
}

/** Guarda, cifrados, os registros que a abertura tolerante precisou separar do acervo. */
export const STATE_SIZE_WARNING_RATIO = 0.8;
const megabytes = bytes => (bytes / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 });

/** Tamanho do acervo diante do maior que uma cópia de segurança consegue restaurar. */
export function stateSizeReport(stateBytes, limitBytes) {
  const nearLimit = stateBytes >= limitBytes * STATE_SIZE_WARNING_RATIO;
  return {
    stateBytes,
    stateLimitBytes: limitBytes,
    nearLimit,
    ...(nearLimit ? { sizeWarning: stateBytes > limitBytes
      ? `O acervo ocupa ${megabytes(stateBytes)} MB e passou do limite de ${megabytes(limitBytes)} MB das cópias de segurança. Guarde a pasta de dados inteira, com o ATRIUM desligado.`
      : `O acervo ocupa ${megabytes(stateBytes)} MB dos ${megabytes(limitBytes)} MB que uma cópia de segurança aceita. Ao passar do limite, será preciso guardar a pasta de dados inteira.` } : {})
  };
}

/** Recusa a cópia que a própria instalação não conseguiria restaurar. */
export function assertRestorableSize(size) {
  if (size.stateBytes <= size.stateLimitBytes) return;
  throw Object.assign(new Error(`A cópia não foi gerada, porque não poderia ser restaurada. ${size.sizeWarning}`), { statusCode: 413, code: 'STATE_TOO_LARGE_FOR_BACKUP' });
}

export async function writeIsolatedRecords(isolatedRecords, { security, directory, appVersion } = {}) {
  if (!Array.isArray(isolatedRecords) || isolatedRecords.length === 0) return null;
  const at = new Date().toISOString();
  await ensurePrivateDir(directory);
  const target = path.join(directory, `isolated-records-${at.replace(/[:.]/g, '-')}.json`);
  await writeFileAtomicDurable(target, JSON.stringify({
    version: 1,
    algorithm: 'aes-256-gcm',
    createdAt: at,
    appVersion,
    count: isolatedRecords.length,
    encrypted: security.encrypt(JSON.stringify(isolatedRecords))
  }, null, 2));
  return target;
}

/**
 * Copia para `recovery/` o arquivo do acervo como está no disco, sem abri-lo. É a única
 * proteção possível quando o acervo não pode ser lido (gravado por versão mais nova, por
 * exemplo). Devolve `null` se não há arquivo. Qualquer falha é lançada: quem chama vai
 * sobrescrever o original e não pode seguir sem a cópia.
 */
export async function preserveUnreadableState({ stateFile, directory }) {
  if (!existsSync(stateFile)) return null;
  const name = `app-state-pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.json`;
  const target = path.join(directory, name);
  try {
    const original = await readFile(stateFile);
    await writeFileAtomicDurable(target, original, { encoding: null });
    if (!(await readFile(target)).equals(original)) throw new Error('a cópia não confere com o original');
  } catch (cause) {
    throw Object.assign(
      new Error('A restauração foi cancelada: não foi possível guardar a cópia do acervo atual na pasta recovery. Nada foi alterado. Confira o espaço em disco e as permissões da pasta de dados e tente de novo.', { cause }),
      { statusCode: 503, code: 'RESTORE_SAFETY_COPY_FAILED' }
    );
  }
  return path.posix.join('recovery', name);
}
