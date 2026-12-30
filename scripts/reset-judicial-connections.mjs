/**
 * Redefine as conexões judiciais de um escritório, com o servidor parado.
 *
 * Uso: node scripts/reset-judicial-connections.mjs [--workspace <id>] [--env-file <arquivo>]
 *
 * Preserva o certificado A1 e apaga vínculos 2FA, credenciais de portal, identidades por
 * escopo e sessões de navegador. Todos os pré-requisitos são conferidos antes de alterar o cofre.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listOfficeDirectories, prepareCliEnvironment } from '../lib/core/cli-environment.mjs';
import { assertInstanceNotRunning } from '../lib/core/instance-lock.mjs';
import { writeFileAtomicDurable } from '../lib/core/private-fs.mjs';
import { clearConnectionSecrets, removeBrowserProfiles, resetCollectorArtifacts, writePortalPreferences } from '../lib/judicial/connections-reset.mjs';
import { JudicialCredentialManager } from '../lib/judicial/credential-manager.mjs';
import { contar } from '../lib/plural.mjs';
import { SecurityManager } from '../lib/security.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readOption(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return '';
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Informe um valor para --${name}.`);
  return value;
}

async function main() {
  const requestedWorkspace = readOption('workspace');
  const { dataDirectory } = await prepareCliEnvironment(ROOT, { envFile: readOption('env-file') });
  assertInstanceNotRunning(dataDirectory, 'Redefinição de conexões judiciais');

  const offices = await listOfficeDirectories(dataDirectory);
  const office = requestedWorkspace
    ? offices.find(item => item.id === requestedWorkspace)
    : offices.find(item => item.directory === dataDirectory) || { id: 'ws-default', directory: dataDirectory };
  if (!office) throw new Error('O escritório informado não existe neste diretório de dados.');
  const isDefaultOffice = office.directory === dataDirectory;

  const vaultFile = path.join(office.directory, 'judicial-integrations.json');
  if (!existsSync(vaultFile)) throw new Error('O cofre judicial não existe; não há conexão para redefinir.');

  // O construtor basta para cifrar e decifrar; `init()` gravaria em security.json.
  const security = new SecurityManager({
    dataDirectory: office.directory,
    sessionSecret: process.env.AUTH_SESSION_SECRET || '',
    encryptionKey: process.env.AUTH_ENCRYPTION_KEY || '',
    secureCookies: false
  });
  const vault = new JudicialCredentialManager({
    dataDirectory: office.directory,
    securityManager: security,
    workspaceId: office.id,
    allowLegacyRootFallback: false,
    allowEnvironmentFallback: false
  });
  const current = await vault.readRawSecrets();
  if (!current.certificate?.path || !current.certificate?.passphrase) {
    throw new Error('O certificado A1 não está configurado no cofre; redefinição interrompida para evitar perda indevida.');
  }

  // Lista local de portais: opcional e lida antes de qualquer alteração.
  const portalsFile = path.join(ROOT, 'collector', 'portals.json');
  let portalConfig = null;
  if (isDefaultOffice && existsSync(portalsFile)) {
    try {
      portalConfig = JSON.parse(await readFile(portalsFile, 'utf8'));
    } catch (cause) {
      throw new Error('A lista local de portais (collector/portals.json) é inválida. Corrija ou remova o arquivo; o cofre não foi alterado.', { cause });
    }
  }

  const summary = await vault.updateSecrets(clearConnectionSecrets);
  await writePortalPreferences(office.directory, security, []);
  await removeBrowserProfiles(office.directory);

  let disabledPortalCount = 0;
  if (Array.isArray(portalConfig?.portals)) {
    for (const portal of portalConfig.portals) {
      if (!portal?.usesCertificate) continue;
      if (portal.enabled) disabledPortalCount += 1;
      portal.enabled = false;
    }
    await writeFileAtomicDurable(portalsFile, `${JSON.stringify(portalConfig, null, 2)}\n`, { ensureDir: false });
  }
  if (isDefaultOffice) await resetCollectorArtifacts(ROOT);

  const removedTwoFactorLinks = summary.removedTotpCount;
  const removedPortalAccessCount = summary.removedCredentialCount;
  console.log(`Redefinição concluída: certificado A1 preservado; ${contar(removedTwoFactorLinks, 'vínculo 2FA removido', 'vínculos 2FA removidos')}; ${contar(removedPortalAccessCount, 'credencial de portal removida', 'credenciais de portal removidas')}; ${contar(disabledPortalCount, 'portal desabilitado', 'portais desabilitados')}; sessões judiciais locais apagadas.`);
}

main().catch(error => {
  console.error(`[ERRO] ${error.message}`);
  process.exit(1);
});
