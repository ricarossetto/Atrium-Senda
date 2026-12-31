/**
 * Arquivos de documentos sem registro no acervo: listar, recuperar e excluir (R39A-P2-04).
 * Só o administrador principal; alterar exige confirmação de senha.
 */
import { randomBytes } from 'node:crypto';
import {
  describeOrphan, isPrivateOrphan, listOrphanFiles, markUnavailableDocuments, mergeOrphanRecords, readOrphanRecords, recoverOrphan,
  setAsideOrphanRecords, writeOrphanRecords
} from '../documents/document-reconciliation.mjs';
import { contar } from '../plural.mjs';
import { auditRecords } from '../office/audit-scope.mjs';

export const ORPHAN_ROUTE_MISS = Symbol('orphan-route-miss');
const BASE = '/api/system/backup/orphan-documents';

/**
 * Chamada dentro da fila, antes de gravar o acervo restaurado. Ajusta `restoredState` e guarda os
 * dados dos documentos que vão sair, para que o arquivo deles continue identificável.
 */
export async function reconcileRestoredDocuments(ctx, { previousState, restoredState }) {
  const { documentStorage, privateOwnerOfDocument, recoveryDirectory, security } = ctx;
  const vault = { security, directory: recoveryDirectory() };
  const blobs = await documentStorage.list();
  const unavailable = markUnavailableDocuments(restoredState, new Set(blobs.map(blob => blob.checksum)));
  let existing = [];
  let preservedList = null;
  try {
    existing = await readOrphanRecords(vault);
  } catch (error) {
    // Os arquivos da lista perdida passam a contar como sem identificação: só podem ser excluídos.
    console.warn(`[ATRIUM Documentos] Lista de arquivos sem registro ilegível: ${error?.cause?.code || error?.code}`);
    preservedList = await setAsideOrphanRecords(vault);
  }
  const records = mergeOrphanRecords(existing, previousState, restoredState, {
    ownerUserIdOf: document => privateOwnerOfDocument(previousState, document)
  });
  if (records.length || existing.length) await writeOrphanRecords(records, vault);
  const orphans = listOrphanFiles({ state: restoredState, blobs, records });
  return { unavailable, orphans: orphans.length, orphanBytes: orphans.reduce((sum, item) => sum + item.size, 0), ...(preservedList ? { preservedList } : {}) };
}

export async function handleOrphanDocumentsRoute(ctx, req, res, url) {
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return ORPHAN_ROUTE_MISS;
  const {
    assertMasterAdmin, assertReauthentication, documentActor, documentStorage, enqueueAppStateMutation, json, ownerMatchesUser,
    privateOwnerOfDocument, readAppStateEnvelope, readJson, recoveryDirectory, saveAppStateDirectUnlocked, security
  } = ctx;
  const forbidden = 'Apenas o administrador principal pode ver e tratar arquivos sem registro.';

  if (req.method === 'GET' && url.pathname === BASE) {
    const session = assertMasterAdmin(req, false, forbidden);
    // O cofre depende do workspace da sessão: resolver antes da autenticação cairia no padrão.
    const vault = { security, directory: recoveryDirectory(session?.workspaceId) };
    let recordsError = '';
    const [envelope, blobs, records] = await Promise.all([
      readAppStateEnvelope(), documentStorage.list(), readOrphanRecords(vault).catch(error => { recordsError = error.message; return []; })
    ]);
    // Sem acervo legível, todo arquivo pareceria sem registro: nada pode ser listado nem excluído.
    if (!envelope.state) return json(res, 200, { ok: true, documents: [], totalBytes: 0 });
    const documents = listOrphanFiles({ state: envelope.state, blobs, records })
      .map(orphan => describeOrphan(orphan, {
        state: envelope.state, isOwnPrivate: owner => ownerMatchesUser(owner, session), ownerUserIdOf: document => privateOwnerOfDocument(envelope.state, document)
      }));
    return json(res, 200, { ok: true, documents, totalBytes: documents.reduce((sum, item) => sum + item.size, 0), ...(recordsError ? { warning: recordsError } : {}) });
  }

  if (req.method !== 'POST' || ![`${BASE}/recover`, `${BASE}/delete`].includes(url.pathname)) return ORPHAN_ROUTE_MISS;
  const session = assertMasterAdmin(req, true, forbidden);
  const vault = { security, directory: recoveryDirectory(session?.workspaceId) };
  const body = await readJson(req, 20_000);
  await assertReauthentication(req, body, session);
  const checksum = String(body?.checksum || '');
  const recovering = url.pathname.endsWith('/recover');

  const result = await enqueueAppStateMutation(async () => {
    // Tudo relido dentro da fila: o arquivo pode ter ganhado um documento desde a listagem.
    const envelope = await readAppStateEnvelope();
    if (!envelope.state) throw Object.assign(new Error('O acervo não está disponível agora. Nenhum arquivo foi alterado.'), { statusCode: 423 });
    // Lista ilegível impede a recuperação. A exclusão continua possível, como a de um arquivo sem identificação.
    const [blobs, records] = await Promise.all([documentStorage.list(), recovering ? readOrphanRecords(vault) : readOrphanRecords(vault).catch(() => [])]);
    const orphan = listOrphanFiles({ state: envelope.state, blobs, records }).find(item => item.checksum === checksum);
    if (!orphan) throw Object.assign(new Error('Este arquivo não está mais na lista de arquivos sem registro. Atualize a lista.'), { statusCode: 404 });
    const state = envelope.state;
    const audit = (action, detail, records = []) => {
      state.audit = [{
        id: `aud-${Date.now()}-${randomBytes(4).toString('hex')}`, at: new Date().toISOString(), action,
        detail: String(detail).slice(0, 500), actor: documentActor(session), source: 'server', ...auditRecords(...records)
      }, ...(Array.isArray(state.audit) ? state.audit : [])].slice(0, 1000);
    };
    if (recovering) {
      const recovered = recoverOrphan(orphan, state, {
        owner: { ownerType: String(body.ownerType || ''), ownerId: String(body.ownerId || '') },
        storedChecksums: new Set(blobs.map(blob => blob.checksum)),
        ownerUserIdOf: document => privateOwnerOfDocument(state, document),
        isOwnPrivate: owner => ownerMatchesUser(owner, session)
      });
      const exposed = !isPrivateOrphan(orphan) && !recovered.some(document => privateOwnerOfDocument(state, document));
      audit('Documento recuperado do disco', `${exposed ? orphan.records[0].document.name : 'Documento particular'} · ${contar(recovered.length, 'registro', 'registros')}`, recovered.map(document => ['document', document.id]));
      const saved = await saveAppStateDirectUnlocked(state, envelope.revision || null);
      return { recovered: recovered.length, revision: saved.revision };
    }

    if (body.confirm !== true) throw Object.assign(new Error('Confirme a exclusão definitiva do arquivo.'), { statusCode: 400 });
    // Como na exclusão definitiva de um documento, a auditoria identifica o arquivo sem dizer o nome.
    audit('Arquivo sem registro excluído', `Arquivo ${checksum.slice(0, 12)}`);
    // A auditoria é gravada antes: arquivo que sai do disco sem deixar registro é o problema que se quer evitar.
    const saved = await saveAppStateDirectUnlocked(state, envelope.revision || null);
    await documentStorage.delete(checksum);
    for (const record of orphan.records) {
      const text = record.document.intelligence?.ocr?.checksum;
      const stillUsed = text && (state.documents || []).some(item => item?.checksum === text || item?.intelligence?.ocr?.checksum === text);
      if (text && !stillUsed) await documentStorage.delete(text);
    }
    return { deleted: 1, revision: saved.revision };
  });

  // Limpeza da lista: só ficam os registros cujo arquivo ainda existe. Lista ilegível fica como está.
  await enqueueAppStateMutation(async () => {
    const [envelope, records] = await Promise.all([readAppStateEnvelope(), readOrphanRecords(vault)]);
    const present = new Set((await documentStorage.list()).map(blob => blob.checksum));
    const documents = new Set((envelope.state?.documents || []).map(item => String(item?.id)));
    await writeOrphanRecords(records.filter(record => present.has(record.document.checksum) && !documents.has(String(record.document.id))), vault);
  }).catch(error => console.warn(`[ATRIUM Documentos] Lista de arquivos sem registro não atualizada: ${error?.code || error?.message}`));

  return json(res, 200, {
    ok: true, ...result,
    message: recovering ? 'Documento recuperado e de volta ao acervo.' : 'Arquivo excluído definitivamente.'
  });
}
