/**
 * Rotas de cópia de segurança e restauração do escritório.
 *
 * As dependências entram por parâmetro. Só o administrador principal chega aqui, sempre com
 * confirmação de senha.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { ensurePrivateDir } from '../core/private-fs.mjs';
import { momentInSaoPaulo } from '../core/strict-date.mjs';
import { contar } from '../plural.mjs';
import { BACKUP_FILES_ROUTE_MISS, enforceBackupRetention, handleBackupFilesRoute } from './backup-files-routes.mjs';
import { ORPHAN_ROUTE_MISS, handleOrphanDocumentsRoute, reconcileRestoredDocuments } from './backup-orphan-routes.mjs';
import { assertRestorableSize, invalidBackup, isEmptyBackupState, preserveUnreadableState, stateSizeReport, writeIsolatedRecords } from '../state-backup.mjs';

export const BACKUP_ROUTE_MISS = Symbol('backup-route-miss');

export function isBackupRoute(url) {
  return url.pathname.startsWith('/api/system/backup/');
}

export async function handleBackupRoute(ctx, req, res, url) {
  const {
    APP_VERSION,
    MAX_BACKUP_RESTORE_BYTES,
    MAX_STORED_STATE_BYTES,
    appStateFile,
    appendServerAudit,
    assertMasterAdmin,
    assertReauthentication,
    emptyBackupState,
    createEncryptedBackupPayload,
    createPreRestoreSafetySnapshot,
    currentWorkspaceId,
    decryptAndValidateBackup,
    enqueueAppStateMutation,
    json,
    readAppStateEnvelope,
    readJson,
    recoveryDirectory,
    rewindDjenMarkersForRestore,
    saveAppStateDirectUnlocked,
    security,
    stateHealth,
    waitForRestoreConcurrencyTestWindow,
    workspaceDataDirectory,
    writePrivateJsonAtomically
  } = ctx;

  const orphanResult = await handleOrphanDocumentsRoute(ctx, req, res, url);
  if (orphanResult !== ORPHAN_ROUTE_MISS) return orphanResult;
  const filesResult = await handleBackupFilesRoute(ctx, req, res, url);
  if (filesResult !== BACKUP_FILES_ROUTE_MISS) return filesResult;

  if (req.method === 'POST' && url.pathname === '/api/system/backup/create') {
    const session = assertMasterAdmin(req, true);
    if (session.role !== 'master_admin') throw Object.assign(new Error('Apenas o administrador principal pode criar backups.'), { statusCode: 403 });
    const stepUpBody = await readJson(req, 10_000).catch(() => ({}));
    await assertReauthentication(req, stepUpBody, session);

    const health = stateHealth();
    if (health.status === 'RECOVERY_REQUIRED' || health.status === 'FUTURE_SCHEMA_ERROR') {
      const preserved = health.recoveryDetails?.file ? ` O arquivo original está preservado em ${health.recoveryDetails.file}.` : '';
      throw Object.assign(new Error(`O acervo está em modo de recuperação e não pode ser copiado agora: o backup sairia vazio.${preserved}`), { statusCode: 423 });
    }

    const appEnv = await readAppStateEnvelope();
    const state = appEnv.state || emptyBackupState();
    const size = stateSizeReport(Buffer.byteLength(JSON.stringify(state)), MAX_STORED_STATE_BYTES);
    assertRestorableSize(size);
    const backupDir = path.join(workspaceDataDirectory(), 'backups');
    await ensurePrivateDir(backupDir);

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const suffix = randomBytes(4).toString('hex');
    const backupPayload = createEncryptedBackupPayload(state, { createdBy: session.username });

    const backupFileName = `atrium-backup-${timestamp}-${suffix}.atrium-backup`;
    const backupFilePath = path.join(backupDir, backupFileName);
    await writePrivateJsonAtomically(backupFilePath, backupPayload);
    await appendServerAudit('Backup criado', `Arquivo: ${backupFileName}`, session.displayName || session.username);
    await enforceBackupRetention(ctx);

    return json(res, 200, {
      ok: true,
      fileName: backupFileName,
      createdAt: backupPayload.createdAt,
      checksum: backupPayload.checksum,
      ...(size.sizeWarning ? { sizeWarning: size.sizeWarning } : {}),
      backupData: backupPayload
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/system/backup/restore') {
    const session = assertMasterAdmin(req, true);
    if (session.role !== 'master_admin') throw Object.assign(new Error('Apenas o administrador principal pode restaurar backups.'), { statusCode: 403 });
    let body;
    try {
      body = await readJson(req, MAX_BACKUP_RESTORE_BYTES);
    } catch (error) {
      if (error instanceof SyntaxError) throw invalidBackup('JSON do arquivo de backup é inválido.');
      if (error?.statusCode === 413) error.message = `O arquivo é maior que a maior cópia aceita (acervo de até ${MAX_STORED_STATE_BYTES / 1_000_000} MB). Nada foi alterado.`;
      throw error;
    }
    await assertReauthentication(req, body, session);
    const backup = body && Object.prototype.hasOwnProperty.call(body, 'backupData') ? body.backupData : body;
    const { restoredState, isolatedRecords, legacy } = decryptAndValidateBackup(backup, session?.workspaceId || currentWorkspaceId(), {
      allowLegacyBackup: body?.allowLegacyBackup === true
    });
    const recovering = ['RECOVERY_REQUIRED', 'FUTURE_SCHEMA_ERROR'].includes(stateHealth().status);
    if (recovering && isEmptyBackupState(restoredState) && body?.confirmEmptyRestore !== true) {
      throw invalidBackup('Este backup não tem processos, contatos nem tarefas, e o acervo atual está em modo de recuperação. Restaurá-lo substitui o acervo por um vazio. Se for essa a intenção, confirme a restauração vazia (confirmEmptyRestore).');
    }
    const isolatedFile = await writeIsolatedRecords(isolatedRecords, { security, directory: recoveryDirectory(), appVersion: APP_VERSION });
    const backupCreatedAt = momentInSaoPaulo(backup?.createdAt) || 'data não informada';
    restoredState.audit = [{
      id: `aud-${Date.now()}-${randomBytes(4).toString('hex')}`,
      at: new Date().toISOString(),
      action: 'Backup restaurado',
      detail: `Backup de ${backupCreatedAt}${legacy ? ' · formato antigo (v1)' : ''}${isolatedFile ? ` · ${contar(isolatedRecords.length, 'registro separado', 'registros separados')} em recovery/${path.basename(isolatedFile)}` : ''}`.slice(0, 500),
      actor: String(session.displayName || session.username || 'Sistema').slice(0, 100),
      source: 'server'
    }, ...(Array.isArray(restoredState.audit) ? restoredState.audit : [])];

    // Leitura, snapshot e commit na MESMA seção crítica da fila de mutações. Ler o
    // envelope fora dela fazia o restore competir com outro write em curso: o
    // revision lido já não era o do commit e o resultado era 409 espúrio, mesmo sem
    // conflito real. A validação do candidato continua antes de tocar no estado.
    let preservedFile = null;
    let djen = null;
    let documents = null;
    const saved = await enqueueAppStateMutation(async () => {
      const currentEnv = await readAppStateEnvelope();
      // Acervo que não pôde ser aberto não gera cópia preventiva: guarda o arquivo como está.
      if (!currentEnv.state) preservedFile = await preserveUnreadableState({ stateFile: appStateFile(), directory: recoveryDirectory() });
      if (preservedFile) restoredState.audit[0].detail = `${restoredState.audit[0].detail} · acervo anterior guardado em ${preservedFile}`.slice(0, 500);
      const safetySnapshot = await createPreRestoreSafetySnapshot(currentEnv, session);
      if (safetySnapshot) await waitForRestoreConcurrencyTestWindow();
      // Antes de gravar: se a gravação falhar depois, a busca só fica mais ampla que o necessário.
      djen = await rewindDjenMarkersForRestore(backup?.createdAt);
      documents = await reconcileRestoredDocuments(ctx, { previousState: currentEnv.state, restoredState });
      if (documents.unavailable || documents.orphans) {
        restoredState.audit[0].detail = `${restoredState.audit[0].detail} · ${contar(documents.unavailable, 'documento sem arquivo', 'documentos sem arquivo')} · ${contar(documents.orphans, 'arquivo sem registro', 'arquivos sem registro')}`.slice(0, 500);
      }
      return saveAppStateDirectUnlocked(restoredState, currentEnv.revision, { allowDegraded: true });
    });
    // A exclusão por prazo entra na auditoria e gera outra revisão do acervo.
    const expired = await enforceBackupRetention(ctx);
    const revision = expired ? (await readAppStateEnvelope()).revision : saved?.revision;
    return json(res, 200, {
      ok: true,
      revision: revision || null,
      ...(preservedFile ? { preservedFile } : {}),
      ...(isolatedFile ? { isolatedRecords: isolatedRecords.length, isolatedFile: path.posix.join('recovery', path.basename(isolatedFile)) } : {}),
      ...(djen ? { djen } : {}),
      documents,
      message: [
        'Dados restaurados com sucesso a partir do backup.',
        preservedFile ? `O acervo anterior não pôde ser aberto e foi guardado, como estava, em ${preservedFile}.` : '',
        isolatedFile ? `${contar(isolatedRecords.length, 'registro da cópia estava', 'registros da cópia estavam')} em formato inválido e ${isolatedRecords.length === 1 ? 'foi guardado' : 'foram guardados'} em recovery/${path.basename(isolatedFile)}.` : '',
        djen && djen.lookbackDays > 2 ? `A próxima sincronização vai buscar as publicações dos últimos ${djen.lookbackDays} dias.` : '',
        documents.unavailable ? `${contar(documents.unavailable, 'documento voltou', 'documentos voltaram')} sem o arquivo, porque ele foi excluído depois da cópia. Envie o arquivo de novo para usar.` : '',
        documents.preservedList ? `A lista que identificava os arquivos sem registro não pôde ser lida e foi guardada em ${documents.preservedList}. Os arquivos que dependiam dela só podem ser excluídos.` : '',
        documents.orphans ? `${contar(documents.orphans, 'arquivo ficou', 'arquivos ficaram')} sem registro no acervo restaurado. Confira em Configurações, Cópias de segurança.` : '',
        djen?.beyondLimit ? 'Para o período anterior a esse, confira no DJEN as publicações.' : ''
      ].filter(Boolean).join(' ')
    });
  }

  return BACKUP_ROUTE_MISS;
}
