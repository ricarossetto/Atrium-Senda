/**
 * Lista, exclusão e prazo de guarda das cópias que ficam na pasta de dados (R39A-P3-01).
 * Só o administrador principal; alterar exige confirmação de senha.
 */
import {
  BACKUP_RETENTION_DAYS, BACKUP_RETENTION_KEEP, applyBackupRetention, deleteBackupFile, expiredBackupFiles,
  listBackupFiles, readBackupRetention, writeBackupRetention
} from '../backup-files.mjs';
import { contar } from '../plural.mjs';

export const BACKUP_FILES_ROUTE_MISS = Symbol('backup-files-route-miss');
const BASE = '/api/system/backup/files';
const LOCKED = 'O acervo está em modo de recuperação, e estas cópias podem ser a única forma de voltar. Recupere o acervo antes de excluir.';

const isLocked = stateHealth => ['RECOVERY_REQUIRED', 'FUTURE_SCHEMA_ERROR'].includes(stateHealth().status);

/** Aplica o prazo de guarda do escritório atual. Falha aqui não desfaz a operação que a chamou. */
export async function enforceBackupRetention({ appendServerAudit, stateHealth, workspaceDataDirectory }, actor = 'Sistema') {
  if (isLocked(stateHealth)) return 0;
  try {
    const removed = await applyBackupRetention(workspaceDataDirectory());
    if (removed.length) {
      await appendServerAudit('Cópias antigas excluídas', `${contar(removed.length, 'cópia excluída', 'cópias excluídas')} pelo prazo de guarda do escritório.`, actor);
    }
    return removed.length;
  } catch (error) {
    console.warn(`[ATRIUM Cópias] Prazo de guarda não aplicado: ${error?.code || error?.name}`);
    return 0;
  }
}

export async function handleBackupFilesRoute(ctx, req, res, url) {
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return BACKUP_FILES_ROUTE_MISS;
  const { appendServerAudit, assertMasterAdmin, assertReauthentication, json, readJson, stateHealth, workspaceDataDirectory } = ctx;
  const forbidden = 'Apenas o administrador principal pode ver e excluir cópias de segurança.';

  if (req.method === 'GET' && url.pathname === BASE) {
    const session = assertMasterAdmin(req, false, forbidden);
    // O diretório depende do workspace da sessão: resolver antes da autenticação cairia no padrão.
    const directory = workspaceDataDirectory(session?.workspaceId);
    const [files, retentionDays] = await Promise.all([listBackupFiles(directory), readBackupRetention(directory)]);
    return json(res, 200, {
      ok: true,
      files,
      totalBytes: files.reduce((sum, file) => sum + file.size, 0),
      retention: {
        days: retentionDays,
        keep: BACKUP_RETENTION_KEEP,
        // Quantas cópias cada prazo excluiria agora, para a tela avisar antes de gravar.
        options: BACKUP_RETENTION_DAYS.map(days => ({ days, expired: expiredBackupFiles(files, days).length }))
      }
    });
  }

  if (req.method !== 'POST' || ![`${BASE}/delete`, `${BASE}/retention`].includes(url.pathname)) return BACKUP_FILES_ROUTE_MISS;
  const session = assertMasterAdmin(req, true, forbidden);
  const directory = workspaceDataDirectory(session?.workspaceId);
  const body = await readJson(req, 20_000);
  await assertReauthentication(req, body, session);
  if (isLocked(stateHealth)) throw Object.assign(new Error(LOCKED), { statusCode: 423 });
  const actor = session.displayName || session.username;

  if (url.pathname.endsWith('/retention')) {
    const days = body?.retentionDays;
    if (!BACKUP_RETENTION_DAYS.includes(days)) throw Object.assign(new Error('Escolha um dos prazos de guarda da lista.'), { statusCode: 400 });
    const expired = expiredBackupFiles(await listBackupFiles(directory), days).length;
    if (expired && body.confirm !== true) {
      throw Object.assign(new Error(`Este prazo exclui agora ${contar(expired, 'cópia antiga', 'cópias antigas')}. Confirme para continuar.`), { statusCode: 400 });
    }
    await writeBackupRetention(directory, days);
    await appendServerAudit('Prazo de guarda das cópias alterado', days ? `${days} dias` : 'Sem prazo', actor);
    const removed = await enforceBackupRetention(ctx, actor);
    return json(res, 200, {
      ok: true, retentionDays: days, removed,
      message: [days ? `Prazo de guarda salvo: ${days} dias.` : 'As cópias passam a ser guardadas sem prazo.', removed ? `${contar(removed, 'cópia antiga foi excluída', 'cópias antigas foram excluídas')}.` : ''].filter(Boolean).join(' ')
    });
  }

  if (body?.confirm !== true) throw Object.assign(new Error('Confirme a exclusão definitiva da cópia.'), { statusCode: 400 });
  const file = await deleteBackupFile(directory, String(body.file || ''));
  if (!file) throw Object.assign(new Error('Esta cópia não está mais na lista. Atualize a lista.'), { statusCode: 404 });
  await appendServerAudit('Cópia de segurança excluída', `Arquivo: ${file.name}`, actor);
  return json(res, 200, { ok: true, deleted: file.id, message: 'Cópia excluída definitivamente.' });
}
