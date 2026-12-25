/**
 * Partes do diagnóstico do sistema que dependem da situação do acervo.
 *
 * Acervo que não abriu não tem contagem: o diagnóstico diz que está indisponível, nunca zero.
 * O tamanho é o do acervo inteiro, que é o que conta para o limite; as contagens são só do que
 * a pessoa pode ver.
 */
import path from 'node:path';
import { listBackupFiles } from './backup-files.mjs';
import { stateSizeReport } from './state-backup.mjs';

const COUNTED = Object.freeze({
  contacts: 'contacts', processes: 'processes', tasks: 'tasks', intimations: 'intimations', agenda: 'agenda', leads: 'leads', auditLogs: 'audit'
});

const RECOVERY_MESSAGES = Object.freeze({
  FUTURE_SCHEMA_ERROR: 'O acervo foi gravado por uma versão mais nova do ATRIUM. Atualize o ATRIUM para abri-lo.',
  RECOVERY_REQUIRED: 'O acervo não pôde ser aberto e está em modo de recuperação. O arquivo original foi preservado. Restaure uma cópia de segurança.',
  UNREADABLE: 'O acervo não pôde ser lido agora. Confira a chave de criptografia, o disco e as permissões da pasta de dados.'
});

/** Só o que ajuda o suporte: a mensagem técnica do erro pode citar trecho do arquivo. */
function recoveryReport(status, details) {
  if (!RECOVERY_MESSAGES[status]) return null;
  return {
    reason: String(details?.reason || status),
    file: details?.file ? path.posix.basename(String(details.file)) : null,
    at: details?.at || null,
    message: RECOVERY_MESSAGES[status]
  };
}

export function acervoDiagnostic({ envelope = {}, health = {}, visibleState = {}, sizeBytes = null, limitBytes }) {
  const status = envelope.status || (envelope.state ? 'READY' : health.status || 'NEW_INSTALL');
  const recovery = recoveryReport(status, envelope.recoveryDetails || health.recoveryDetails);
  const available = !recovery;
  const records = {};
  for (const [name, collection] of Object.entries(COUNTED)) {
    records[name] = !available ? null : Array.isArray(visibleState?.[collection]) ? visibleState[collection].length : 0;
  }
  return {
    status,
    available,
    recovery,
    sizeBytes,
    ...(available
      ? stateSizeReport(Buffer.byteLength(JSON.stringify(envelope.state || {})), limitBytes)
      : { stateBytes: null, stateLimitBytes: limitBytes, nearLimit: false }),
    revision: envelope.revision || (available ? 'initial' : null),
    records
  };
}

/** Cópias da mesma lista da tela Cópias de segurança. Arquivos de recuperação não são cópias. */
export async function backupsDiagnostic(workspaceDirectory) {
  try {
    const files = await listBackupFiles(workspaceDirectory);
    const copies = files.filter(file => file.kind !== 'recovery');
    return {
      available: true,
      totalBackups: copies.length,
      lastBackupDate: copies[0]?.createdAt || null,
      recoveryFiles: files.length - copies.length
    };
  } catch (error) {
    return { available: false, totalBackups: null, lastBackupDate: null, recoveryFiles: null, error: error?.code || 'ERRO' };
  }
}

/** Situação do provedor de IA em uso, seja qual for. */
export function aiProviderDiagnostic(provider) {
  const configured = Boolean(provider?.apiKey);
  const label = configured ? String(provider.definition?.label || provider.id || 'Provedor de IA') : null;
  return { status: configured ? 'configurado' : 'nao_configurado', provider: label, description: configured ? `${label} configurado` : 'Não configurado' };
}
