/**
 * Rotas de documentos e agenda externa.
 *
 * Movidas de server.mjs sem mudar o comportamento. As dependências entram por parâmetro.
 */
export const DOCUMENTS_ROUTE_MISS = Symbol('documents-route-miss');

import { plural } from '../plural.mjs';
import { parseStrictDateOnly, todayIsoInSaoPaulo } from '../core/strict-date.mjs';
import { sanitizeDocumentForClient, sanitizeDocumentsForClient } from '../documents/document-metadata.mjs';
import { validateDocumentUploadSignature } from '../documents/document-service.mjs';
import { settingsVisibleTo } from '../office/process-suppressions.mjs';

const DEFAULT_MAX_WORKSPACE_STORAGE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export function resolveMaxWorkspaceStorageBytes() {
  const raw = Number(process.env.ATRIUM_MAX_WORKSPACE_STORAGE_BYTES);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_WORKSPACE_STORAGE_BYTES;
}

const PREFIXES = ['/api/documents', '/api/calendar'];

export function isDocumentsRoute(url) {
  return PREFIXES.some(prefix => url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
}

export async function handleDocumentsRoute(ctx, req, res, url) {
  const {
    appendDocumentAudit,
    applyMonitoringScopes,
    assertAdmin,
    assertAuthenticated,
    assertDocumentOwner,
    assertDocumentRevision,
    buildContactIndex,
    buildProcessIndex,
    calendarPayload,
    canAccessContact,
    canAccessDocument,
    canAccessProcess,
    createHash,
    decodeDocumentPayload,
    documentActor,
    documentContentReferenceExists,
    documentNamingValues,
    documentResponseState,
    documentStorage,
    enqueueAppStateMutation,
    fetchCalendarSource,
    filterPrivateScopeState,
    json,
    mergeBy,
    monitoringTermsById,
    mutateRuntime,
    normalizeDocumentFilename,
    ownerMatchesUser,
    parseCalendar,
    privateOwnerForRecord,
    randomBytes,
    readAppStateEnvelope,
    readJson,
    resolveDocumentName,
    sanitizeDocumentFilename,
    saveAppState,
    saveAppStateDirectUnlocked,
    security,
    validateCalendarUrl
  } = ctx;

  if (req.method === 'GET' && url.pathname === '/api/documents') {
    const session = assertAuthenticated(req);
    const envelope = await readAppStateEnvelope();
    const ownerType = String(url.searchParams.get('ownerType') || '').trim();
    const ownerId = String(url.searchParams.get('ownerId') || '').trim();
    const includeDeleted = url.searchParams.get('includeDeleted') === 'true';
    let documents = Array.isArray(envelope.state?.documents) ? envelope.state.documents : [];
    const teams = security.listTeams(session.workspaceId);
    const contactIndex = typeof buildContactIndex === 'function' ? buildContactIndex(envelope.state?.contacts) : new Map();
    documents = filterPrivateScopeState(applyMonitoringScopes({ ...envelope.state, documents }), session, { teams }).documents || [];
    if (security.officeProfile(session.workspaceId).accessMode === 'enforced') {
      const index = buildProcessIndex(envelope.state?.processes);
      documents = documents.filter(item => canAccessDocument(session, item, index, teams, contactIndex));
    }
    if (ownerType) documents = documents.filter(item => item.ownerType === ownerType);
    if (ownerId) documents = documents.filter(item => item.ownerId === ownerId);
    if (!includeDeleted) documents = documents.filter(item => !item.deletedAt);
    return json(res, 200, { ok: true, documents: sanitizeDocumentsForClient(documents), revision: envelope.revision });
  }

  if (req.method === 'POST' && url.pathname === '/api/documents') {
    const session = assertAuthenticated(req, true);
    const body = await readJson(req, 28_000_000);
    const BLOCKED_ACTIVE_MIMES = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml', 'application/xml', 'text/xml']);
    const BLOCKED_ACTIVE_EXT_RE = /\.(?:svgz?|html?|xhtml|xml)$/i;
    const rawMime = String(body.mime || '').replace(/[\r\n]/g, '').split(';', 1)[0].trim().toLowerCase();
    const originalNamePrecheck = sanitizeDocumentFilename(body.originalName, 'documento');
    if (BLOCKED_ACTIVE_MIMES.has(rawMime) || rawMime.endsWith('+xml') || BLOCKED_ACTIVE_EXT_RE.test(originalNamePrecheck)) {
      throw Object.assign(
        new Error('Formatos ativos de navegador (SVG, HTML, XHTML e XML) não são permitidos no upload de documentos.'),
        { statusCode: 415 }
      );
    }
    const binary = decodeDocumentPayload(body.contentBase64);
    validateDocumentUploadSignature(binary, { mime: rawMime, originalName: originalNamePrecheck });
    const checksum = createHash('sha256').update(binary).digest('hex');
    const result = await enqueueAppStateMutation(async () => {
      const envelope = await readAppStateEnvelope();
      assertDocumentRevision(envelope, body.revision);
      const state = envelope.state || {};
      if (!Array.isArray(state.documents)) state.documents = [];
      const ownerType = String(body.ownerType || '').trim();
      const ownerId = String(body.ownerId || '').trim();
      const owner = assertDocumentOwner(state, ownerType, ownerId);
      // Autorização do vínculo: o upload não pode anexar a processo/contato que a
      // sessão não pode acessar. Escopo privado vale nos dois modos; o RBAC de
      // escritório vale no modo enforced (mesmo predicado da leitura em /api/documents).
      {
        const accessMode = security.officeProfile(session.workspaceId).accessMode;
        const processIndex = buildProcessIndex(state.processes);
        const contactIndex = typeof buildContactIndex === 'function' ? buildContactIndex(state.contacts) : new Map();
        const sessionId = String(session.id || session.userId || session.username || '');
        const ownerPrivate = privateOwnerForRecord(owner, { termsById: monitoringTermsById(state.terms), processIndex, contactIndex });
        if ((owner?.scope === 'private' && !ownerPrivate) || (ownerPrivate && !ownerMatchesUser(ownerPrivate, session))) {
          throw Object.assign(new Error('Você não tem acesso ao proprietário selecionado para anexar o documento.'), { statusCode: 403 });
        }
        if (accessMode === 'enforced') {
          const teams = security.listTeams(session.workspaceId);
          const allowed = ownerType === 'process'
            ? canAccessProcess(session, owner, teams)
            : canAccessContact(session, owner, processIndex, teams);
          if (!allowed) {
            throw Object.assign(new Error('Você não tem acesso ao proprietário selecionado para anexar o documento.'), { statusCode: 403 });
          }
        }
      }
      const originalName = sanitizeDocumentFilename(body.originalName, 'documento');
      const rawDocumentDate = String(body.documentDate ?? '').trim();
      let documentDate;
      if (rawDocumentDate) {
        const parsedDocumentDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDocumentDate) ? parseStrictDateOnly(rawDocumentDate) : null;
        if (!parsedDocumentDate) {
          throw Object.assign(new Error('Data do documento inválida. Informe uma data real no formato AAAA-MM-DD.'), { statusCode: 400 });
        }
        documentDate = parsedDocumentDate;
      } else {
        documentDate = todayIsoInSaoPaulo();
      }
      const template = body.namingTemplate === undefined
        ? String(state.settings?.documentNamingTemplate || '')
        : String(body.namingTemplate || '');
      const name = resolveDocumentName({
        template,
        originalName,
        values: documentNamingValues({ state, ownerType, owner, documentType: body.documentType, documentDate })
      });
      if (BLOCKED_ACTIVE_EXT_RE.test(name)) {
        throw Object.assign(
          new Error('Formatos ativos de navegador (SVG, HTML, XHTML e XML) não são permitidos no upload de documentos.'),
          { statusCode: 415 }
        );
      }
      const maxWorkspaceBytes = resolveMaxWorkspaceStorageBytes();
      const usedWorkspaceBytes = state.documents.reduce((sum, item) => sum + (Number(item?.size) || 0), 0);
      if (usedWorkspaceBytes + binary.length > maxWorkspaceBytes) {
        throw Object.assign(
          new Error('Cota de armazenamento documental do escritório excedida. Exclua documentos permanentemente ou ajuste o limite configurado.'),
          { statusCode: 413 }
        );
      }
      const sameOwner = item => item?.ownerType === ownerType && item?.ownerId === ownerId;
      // Documento restaurado sem o arquivo: enviar o mesmo conteúdo devolve o arquivo ao registro que já existe.
      const unavailable = state.documents.find(item => sameOwner(item) && !item.deletedAt && item.checksum === checksum && item.contentUnavailableAt);
      if (unavailable) {
        await documentStorage.put(binary);
        for (const item of state.documents) if (item?.checksum === checksum) delete item.contentUnavailableAt;
        unavailable.updatedAt = new Date().toISOString();
        appendDocumentAudit(state, 'Arquivo do documento recuperado', `${unavailable.name} · ${ownerType}:${ownerId}`, session, unavailable);
        const saved = await saveAppStateDirectUnlocked(state, envelope.revision || null);
        return { document: unavailable, state, saved };
      }
      if (state.documents.some(item => sameOwner(item) && !item.deletedAt && item.checksum === checksum)) {
        throw Object.assign(new Error('Este mesmo conteúdo já está vinculado ao proprietário selecionado.'), { statusCode: 409 });
      }
      const normalizedName = normalizeDocumentFilename(name);
      if (state.documents.some(item => sameOwner(item) && !item.deletedAt && normalizeDocumentFilename(item.name) === normalizedName)) {
        throw Object.assign(new Error('Já existe um documento com este nome para o proprietário selecionado. Nenhum arquivo foi sobrescrito.'), { statusCode: 409 });
      }

      const stored = await documentStorage.put(binary);
      for (const item of state.documents) if (item?.checksum === checksum) delete item.contentUnavailableAt;
      const nowIso = new Date().toISOString();
      const processIndex = buildProcessIndex(state.processes);
      const contactIndex = typeof buildContactIndex === 'function' ? buildContactIndex(state.contacts) : new Map();
      const ownerPrivate = privateOwnerForRecord(owner, { termsById: monitoringTermsById(state.terms), processIndex, contactIndex });
      const ownerScopePrivate = owner?.scope === 'private' || Boolean(ownerPrivate);
      const documentPrivateOwner = ownerScopePrivate
        ? String(owner?.privateOwnerUserId || owner?.ownerUserId || ownerPrivate || session.id || session.userId || session.username || '').trim()
        : '';
      const safeMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(rawMime) ? rawMime.slice(0, 120) : 'application/octet-stream';
      const document = {
        id: `doc-${Date.now()}-${randomBytes(5).toString('hex')}`,
        name,
        originalName,
        mime: safeMime,
        size: binary.length,
        createdAt: nowIso,
        updatedAt: nowIso,
        documentDate,
        ownerType,
        ownerId,
        ...(ownerScopePrivate && documentPrivateOwner ? { scope: 'private', privateOwnerUserId: documentPrivateOwner } : {}),
        documentType: String(body.documentType || '').trim().slice(0, 100),
        metadata: {
          origin: 'Upload local', tags: [], summary: '', context: '', entities: [], relatedDocumentIds: [],
          classificationStatus: body.documentType ? 'reviewed' : 'unclassified'
        },
        deletedAt: null,
        deletedBy: null,
        checksum
      };
      state.documents.unshift(document);
      appendDocumentAudit(state, 'Documento adicionado', `${name} · ${ownerType}:${ownerId}`, session, document);
      let saved;
      try {
        saved = await saveAppStateDirectUnlocked(state, envelope.revision || null);
      } catch (error) {
        if (stored?.created) {
          const latest = await readAppStateEnvelope().catch(() => null);
          const stillReferenced = typeof documentContentReferenceExists === 'function'
            ? documentContentReferenceExists(latest?.state, stored.checksum)
            : (latest?.state?.documents || []).some(item => item?.checksum === stored.checksum || item?.intelligence?.ocr?.checksum === stored.checksum);
          if (!stillReferenced) {
            await documentStorage.delete(stored.checksum).catch(() => {});
          }
        }
        throw error;
      }
      return { document, state, saved };
    });
    return json(res, 201, { ok: true, document: sanitizeDocumentForClient(result.document), ...documentResponseState(result.state, result.saved, session) });
  }

  if (req.method === 'PATCH' && url.pathname === '/api/documents/settings') {
    const session = assertAdmin(req, true, 'Apenas administradores podem alterar o padrão de nomes de documentos.');
    const body = await readJson(req, 20_000);
    const template = String(body.template || '').trim();
    // Valida placeholders sem depender de dados reais.
    resolveDocumentName({ template, originalName: 'documento.pdf', values: {} });
    const result = await enqueueAppStateMutation(async () => {
      const envelope = await readAppStateEnvelope();
      assertDocumentRevision(envelope, body.revision);
      const state = envelope.state || {};
      if (!state.settings || typeof state.settings !== 'object') state.settings = {};
      state.settings.documentNamingTemplate = template;
      appendDocumentAudit(state, 'Padrão de nomes documentais atualizado', template || 'Nome original seguro', session);
      const saved = await saveAppStateDirectUnlocked(state, envelope.revision || null);
      return { state, saved };
    });
    return json(res, 200, { ok: true, template, revision: result.saved.revision, settings: settingsVisibleTo(result.state.settings, session) });
  }

  if (req.method === 'POST' && url.pathname === '/api/calendar/configure') {
    // A agenda externa vale para o escritório inteiro: só quem administra configura.
    const session = assertAdmin(req, true, 'Só quem administra o escritório pode configurar a agenda externa.');
    const body = await readJson(req);
    const requestedCalendarUrl = String(body.calendarUrl || '').trim();
    const calendarUrl = requestedCalendarUrl ? (await validateCalendarUrl(requestedCalendarUrl)).toString() : '';

    let importedCount = 0;
    let errorDetail = null;
    let errorStage = null;
    let parsedCalendar = null;
    if (calendarUrl) {
      try {
        parsedCalendar = calendarPayload(parseCalendar(await fetchCalendarSource(calendarUrl)));
        importedCount = parsedCalendar.events.length;
      } catch (err) {
        errorDetail = err.message;
        errorStage = 'fetch';
      }
    }

    const saveResult = await enqueueAppStateMutation(async () => {
      const envelope = await readAppStateEnvelope().catch(() => ({ state: {} }));
      const state = envelope?.state || {};
      state.settings ||= {};
      state.settings.calendarUrl = calendarUrl;
      state.settings.externalCalendarUrl = calendarUrl;
      state.settings.calendarConfigured = Boolean(calendarUrl);
      if (!Array.isArray(state.audit)) state.audit = [];
      state.audit.unshift({
        id: `aud-${Date.now()}-${randomBytes(4).toString('hex')}`,
        at: new Date().toISOString(),
        action: 'Agenda externa configurada',
        detail: calendarUrl ? 'Configuração da agenda externa atualizada.' : 'Configuração da agenda externa removida.',
        actor: documentActor(session)
      });
      state.audit = state.audit.slice(0, 1000);
      // Clientes legados não enviavam revisão. Ler e gravar dentro do lock evita
      // conflito 409 espúrio causado por atividade simultânea durante o fetch HTTP.
      const expectedRevision = body.revision ?? envelope.revision ?? null;
      return saveAppStateDirectUnlocked(state, expectedRevision);
    });

    if (parsedCalendar) {
      try {
        await mutateRuntime(runtime => ({
          ...runtime,
          events: mergeBy(runtime.events, parsedCalendar.events),
          tasks: mergeBy(runtime.tasks, parsedCalendar.tasks),
          sources: mergeBy(runtime.sources, [{
            id: 'external-calendar',
            name: 'Agenda Externa',
            short: 'CAL',
            method: 'Webcal/iCal',
            status: 'ok',
            lastCheck: new Date().toISOString(),
            detail: `${parsedCalendar.events.length} ${plural(parsedCalendar.events.length, 'compromisso', 'compromissos')} ${plural(parsedCalendar.events.length, 'sincronizado', 'sincronizados')}`
          }], 'id'),
          updatedAt: new Date().toISOString()
        }));
      } catch (err) {
        errorDetail = errorDetail || err.message;
        errorStage = errorStage || 'runtime';
      }
    } else if (!calendarUrl) {
      try {
        await mutateRuntime(runtime => ({
          ...runtime,
          events: (Array.isArray(runtime.events) ? runtime.events : []).filter(item => {
            const id = String(item?.id || '');
            const extId = String(item?.externalId || '');
            return !id.startsWith('external-calendar:') && !extId.startsWith('external-calendar:');
          }),
          sources: (Array.isArray(runtime.sources) ? runtime.sources : []).filter(item => item?.id !== 'external-calendar'),
          updatedAt: new Date().toISOString()
        }));
      } catch (err) {
        errorDetail = errorDetail || err.message;
        errorStage = errorStage || 'runtime';
      }
    }

    return json(res, 200, {
      ok: !errorDetail,
      partial: Boolean(errorDetail),
      calendarUrl,
      externalCalendarUrl: calendarUrl,
      calendarConfigured: Boolean(calendarUrl),
      revision: saveResult.revision,
      imported: importedCount,
      error: errorDetail,
      errorStage,
      message: errorDetail
        ? errorStage === 'runtime'
          ? `URL salva, mas os eventos não puderam ser incorporados à agenda: ${errorDetail}`
          : `URL salva, mas a leitura da agenda retornou: ${errorDetail}`
        : `Agenda configurada com sucesso! ${importedCount} ${plural(importedCount, 'evento', 'eventos')} ${plural(importedCount, 'sincronizado', 'sincronizados')}.`
    });
  }

  return DOCUMENTS_ROUTE_MISS;
}
