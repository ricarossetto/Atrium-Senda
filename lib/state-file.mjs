/** Leitura e gravação do arquivo de estado pelos scripts de manutenção, com o servidor parado. */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir, writeFileAtomicDurable } from './core/private-fs.mjs';
import { buildEncryptedBackup } from './state-backup.mjs';
import { CURRENT_SCHEMA_VERSION, applySafeDefaults, validateAppState } from './state-migrations.mjs';

/** Devolve `null` quando não há arquivo; falha com mensagem clara quando ele não abre. */
export async function readStateFile(file, security) {
  if (!existsSync(file)) return null;
  try {
    const envelope = JSON.parse(await readFile(file, 'utf8'));
    if (!envelope?.encrypted) throw new Error('Envelope sem conteúdo cifrado.');
    return { envelope, state: JSON.parse(security.decrypt(envelope.encrypted)) };
  } catch (cause) {
    throw new Error('O estado cifrado não pôde ser lido. Confira a chave AUTH_ENCRYPTION_KEY. Nada foi alterado.', { cause });
  }
}

/** Valida e grava de forma atômica, no mesmo envelope usado pelo servidor. */
export async function writeStateFile(file, state, { security, appVersion } = {}) {
  validateAppState(state, CURRENT_SCHEMA_VERSION);
  const envelope = {
    version: 1,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    appVersion,
    algorithm: 'aes-256-gcm',
    revision: randomBytes(18).toString('base64url'),
    encrypted: security.encrypt(JSON.stringify(applySafeDefaults(state))),
    updatedAt: new Date().toISOString()
  };
  await writeFileAtomicDurable(file, JSON.stringify(envelope, null, 2));
  return envelope;
}

/** Cópia restaurável pela tela de Configurações, com permissão restrita ao dono (0600). */
export async function writeStateBackup(directory, prefix, state, options) {
  await ensurePrivateDir(directory);
  const target = path.join(directory, `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.atrium-backup`);
  await writeFileAtomicDurable(target, JSON.stringify(buildEncryptedBackup(state, options), null, 2));
  return target;
}
