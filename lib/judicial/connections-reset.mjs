/**
 * Redefinição das conexões judiciais, compartilhada pela rota do servidor e pelo script de
 * manutenção. Preserva o certificado A1 e apaga o que mantém uma sessão ou identidade.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomicDurable } from '../core/private-fs.mjs';

/** Limpa o cofre em memória e informa o que havia nele, sem expor valores. */
export function clearConnectionSecrets(secrets) {
  const removedTotpCount = Object.keys(secrets.totpSecrets || {}).length;
  const removedCredentialCount = Object.keys(secrets.portalCredentials || {}).length;
  secrets.totpSecrets = {};
  secrets.portalCredentials = {};
  secrets.managedIdentities = {};
  secrets.workspaces = {};
  secrets.lastTotpValidation = {};
  secrets.allowAutomatedTotp = false;
  secrets.connectionsResetAt = new Date().toISOString();
  return { certificatePreserved: Boolean(secrets.certificate?.path && secrets.certificate?.passphrase), removedTotpCount, removedCredentialCount };
}

/** Preferências cifradas sem nenhum portal habilitado. */
export async function writePortalPreferences(directory, security, enabledIds = []) {
  const updatedAt = new Date().toISOString();
  await writeFileAtomicDurable(path.join(directory, 'judicial-portal-preferences.json'), `${JSON.stringify({
    version: 1,
    algorithm: 'aes-256-gcm',
    encrypted: security.encrypt(JSON.stringify({ enabledIds, updatedAt })),
    updatedAt
  }, null, 2)}\n`);
}

/** Perfis de navegador pertencem ao escritório, nunca à instalação inteira. */
export async function removeBrowserProfiles(directory) {
  await rm(path.join(directory, 'browser-profiles'), { recursive: true, force: true });
}

/** Artefatos do coletor antigo na raiz do projeto; só valem para o escritório padrão. */
export async function resetCollectorArtifacts(root) {
  const collectorEnvFile = path.join(root, '.env.collector');
  if (existsSync(collectorEnvFile)) {
    const lines = (await readFile(collectorEnvFile, 'utf8')).split(/\r?\n/)
      .filter(line => !/^(?:PJE_TOTP_SECRET|ALLOW_AUTOMATED_PORTAL_TOTP)=/.test(line))
      .filter((line, index, values) => line || index < values.length - 1);
    lines.push('ALLOW_AUTOMATED_PORTAL_TOTP=false');
    await writeFileAtomicDurable(collectorEnvFile, `${lines.join('\n')}\n`, { ensureDir: false });
  }
  const profileDirectory = path.resolve(root, 'collector', '.profile');
  await rm(profileDirectory, { recursive: true, force: true });
  await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
}
