/**
 * Rotas de administração do escritório (/api/admin/).
 *
 * Movidas de server.mjs sem mudar o comportamento. As dependências entram por parâmetro.
 */
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { handleMailAdminRoute, isMailAdminRoute } from './mail-admin-routes.mjs';
import { filterPrivateScopeState } from '../office/access-control.mjs';
import { assertCanGrantOfficeRole } from '../office/role-catalog.mjs';
import { aiProviderDiagnostic } from '../system-diagnostic.mjs';

export function isAdminRoute(url) {
  return url.pathname.startsWith('/api/admin/');
}

export async function handleAdminRoute(ctx, req, res, url) {
  const {
    APP_VERSION,
    BUILD_ID,
    BUILT_AT,
    CURRENT_SCHEMA_VERSION,
    GIT_SHA,
    ROOT,
    appStateFile,
    appendServerAudit,
    applyMonitoringScopes,
    assertAdmin,
    assertReauthentication,
    buildEprocIntegrationHealth,
    createWorkspaceFactoryResetService,
    currentSearchIndex,
    currentWorkspaceId,
    enqueueAppStateMutation,
    filterAuditEvents,
    isOfficePrincipalMember,
    judicialOrchestratorForCurrentWorkspace,
    json,
    maskEmail,
    normalizeAuditEvent,
    notificationDbForWorkspace,
    notificationServiceForWorkspace,
    parseKnownIssuesStats,
    principalProtectionError,
    readActiveProvider,
    readAiApiKey,
    readAppStateEnvelope,
    readJson,
    rebuildWorkspaceRuntime,
    resendProvider,
    runtimeFile,
    runtimeHealth,
    saveAppStateDirectUnlocked,
    security,
    stateHealth
  } = ctx;
  const adminSession = assertAdmin(req, req.method !== 'GET', 'Acesso negado: apenas administradores possuem acesso aos serviços administrativos do ATRIUM.');

  // 1. Visão Geral e Saúde dos Subsistemas (System Health KPIs)
  if (req.method === 'GET' && url.pathname === '/api/admin/overview') {
    const appEnv = await readAppStateEnvelope();
    const rawState = appEnv.state || {};
    const scopedState = typeof applyMonitoringScopes === 'function' ? applyMonitoringScopes(rawState) : rawState;
    const state = filterPrivateScopeState(scopedState, adminSession, {
      teams: security.listTeams ? security.listTeams(adminSession.workspaceId) : []
    });
    const aiKey = await readAiApiKey();
    const dbFileExists = existsSync(appStateFile());

    let storageSizeBytes = 0;
    if (dbFileExists) {
      try { storageSizeBytes = (await stat(appStateFile())).size; } catch {}
    }

    let eprocIntegration = { status: 'DEGRADED', mode: 'consulta_publica', connectedPortals: 0 };
    try {
      const judicialOrchestrator = await judicialOrchestratorForCurrentWorkspace();
      eprocIntegration = buildEprocIntegrationHealth(
        await judicialOrchestrator.getEprocIntegrationsStatus(currentWorkspaceId())
      );
    } catch {
      // Falha ao ler o orquestrador não pode derrubar o painel; o fallback é honesto.
    }

    // System Health Determinístico
    const health = {
      overall: (stateHealth().status === 'READY' && dbFileExists) ? 'HEALTHY' : (stateHealth().status === 'NEW_INSTALL' ? 'DEGRADED' : 'DOWN'),
      frontend: 'HEALTHY',
      backend: 'HEALTHY',
      database: (dbFileExists && stateHealth().status === 'READY') ? 'HEALTHY' : 'DEGRADED',
      storage: storageSizeBytes > 0 ? 'HEALTHY' : 'DEGRADED',
      auth: 'HEALTHY',
      securityVault: 'HEALTHY',
      integrations: {
        djen: { status: 'HEALTHY', type: 'consulta_publica_sob_demanda' },
        datajud: { status: 'HEALTHY', type: 'consulta_publica_cnj' },
        eproc: eprocIntegration,
        gemini: { status: aiKey ? 'HEALTHY' : 'UNKNOWN', configured: Boolean(aiKey) }
      },
      version: APP_VERSION,
      appVersion: APP_VERSION,
      gitSha: GIT_SHA,
      commitSha: GIT_SHA,
      buildId: BUILD_ID,
      builtAt: BUILT_AT,
      environment: process.env.NODE_ENV || 'production',
      uptimeSeconds: Math.floor(process.uptime()),
      nodeVersion: process.version,
      platform: `${process.platform} (${process.arch})`
    };

    const activeCount = list => Array.isArray(list)
      ? list.filter(item => item && !item.mergedInto && !item.deletedAt && !item.absorbedInto).length
      : 0;
    const counts = {
      processes: activeCount(state.processes),
      contacts: activeCount(state.contacts),
      tasks: activeCount(state.tasks),
      intimations: activeCount(state.intimations),
      agenda: activeCount(state.agenda),
      documents: activeCount(state.documents),
      auditEvents: activeCount(state.audit),
      users: security.listUsers ? security.listUsers(adminSession.workspaceId).length : 1
    };

    let knownIssuesStats = { total: 0, open: 0, needsRevalidation: 0, fixed: 0, risk: 0 };
    try {
      knownIssuesStats = parseKnownIssuesStats(await readFile(path.resolve(ROOT, 'KNOWN_ISSUES.md'), 'utf8'));
    } catch {
      // Catálogo ausente não derruba o painel; a contagem fica zerada e honesta.
    }

    return json(res, 200, { ok: true, health, counts, knownIssuesStats, adminUser: adminSession.username });
  }

  // 2. Gestão de Usuários e RBAC Server-Side (Sanitizado: sem senhas ou segredos)
  if (req.method === 'GET' && url.pathname === '/api/admin/users') {
    const rawUsers = security.listUsers ? security.listUsers(adminSession.workspaceId) : [];
    const sanitizedUsers = rawUsers.map(u => ({
      id: u.id,
      username: u.username,
      displayName: u.displayName || u.username,
      email: u.email || '—',
      role: u.role || 'collaborator',
      status: u.status || 'active',
      createdAt: u.createdAt || null,
      mfaEnabled: Boolean(u.mfaEnabled || u.twoFactorEnabled),
      oab: u.oab || null
    }));
    return json(res, 200, { ok: true, users: sanitizedUsers, currentAdminRole: adminSession.role });
  }

  // 3. Atualização de Role/Status de Usuário (com trava para não remover último admin e audit log)
  if (req.method === 'POST' && url.pathname === '/api/admin/users/role') {
    const body = await readJson(req);
    const actorPerms = Array.isArray(adminSession.permissions) ? adminSession.permissions : [];
    const canManageMembers = adminSession.role === 'master_admin'
      || isOfficePrincipalMember(adminSession)
      || actorPerms.includes('members.manage')
      || actorPerms.includes('office.manage');
    if (!canManageMembers) {
      throw Object.assign(new Error('Você não possui permissão para gerenciar membros deste escritório.'), { statusCode: 403 });
    }
    await assertReauthentication(req, body, adminSession);
    const { userId, role, status } = body;
    if (!userId) throw Object.assign(new Error('ID do usuário é obrigatório.'), { statusCode: 400 });

    const rawUsers = security.listUsers ? security.listUsers(adminSession.workspaceId) : [];
    const targetUser = rawUsers.find(u => u.id === userId);
    if (!targetUser) throw Object.assign(new Error('Usuário não localizado no escritório.'), { statusCode: 404 });

    // Trava de segurança: o titular é identificado pelo papel (mesmo critério de
    // `isOfficePrincipalMember`), não pelo `master_admin` legado. Ele não pode ser
    // rebaixado nem receber status diferente de `active` por esta rota. O caso do
    // único Administrador Mestre preserva o contrato anterior (400) como caminho de
    // compatibilidade; os demais casos usam a recusa de titularidade (409).
    if (isOfficePrincipalMember(targetUser) && ((role && role !== 'master_admin') || (status && status !== 'active'))) {
      const otherActiveMasters = rawUsers.filter(u => u.role === 'master_admin' && u.status === 'active' && u.id !== userId);
      const legacyLastMaster = targetUser.role === 'master_admin' && otherActiveMasters.length === 0 && ((role && role !== 'master_admin') || status === 'inactive');
      if (legacyLastMaster) {
        throw Object.assign(new Error('Operação bloqueada: não é permitido rebaixar ou desativar o único Administrador Mestre do escritório.'), { statusCode: 400 });
      }
      throw principalProtectionError();
    }

    if (role && !['admin', 'collaborator'].includes(role)) {
      throw Object.assign(new Error('Papel de usuário inválido.'), { statusCode: 400 });
    }
    if (role) {
      const targetOfficeRoleId = role === 'admin'
        ? 'office_manager'
        : (targetUser.memberKind === 'staff' ? 'paralegal' : 'associate');
      assertCanGrantOfficeRole({
        actorRoleId: adminSession.officeRoleId || '',
        actorPermissions: Array.isArray(adminSession.permissions) ? adminSession.permissions : [],
        targetRoleId: targetOfficeRoleId,
        workspaceId: adminSession.workspaceId
      });
    }
    const targetIsManager = targetUser.officeRoleId === 'office_manager'
      || targetUser.role === 'admin'
      || (Array.isArray(targetUser.permissions) && targetUser.permissions.includes('office.manage'));
    if (targetIsManager && targetUser.id !== adminSession.id && !isOfficePrincipalMember(adminSession) && !adminSession.permissions?.includes('office.principal')) {
      assertCanGrantOfficeRole({
        actorRoleId: adminSession.officeRoleId || '',
        actorPermissions: Array.isArray(adminSession.permissions) ? adminSession.permissions : [],
        targetRoleId: 'office_manager',
        workspaceId: adminSession.workspaceId
      });
    }

    const updated = await security.updateUserStatus(userId, { role, status }, adminSession.workspaceId);

    // Registro de Auditoria Server-Side
    await enqueueAppStateMutation(async () => {
      const env = await readAppStateEnvelope();
      const state = env.state || {};
      if (!Array.isArray(state.audit)) state.audit = [];
      const nowIso = new Date().toISOString();
      const detailsText = `Usuário ${targetUser.username} atualizado para perfil: ${role || targetUser.role}, status: ${status || targetUser.status}`;
      state.audit.unshift({
        id: `aud-${Date.now()}-${randomBytes(4).toString('hex')}`,
        at: nowIso,
        timestamp: nowIso,
        actor: adminSession.username,
        user: adminSession.username,
        action: 'ADMIN_USER_RBAC_UPDATE',
        module: 'Admin Control Plane',
        detail: detailsText,
        details: detailsText,
        result: 'SUCCESS',
        source: 'server'
      });
      if (state.audit.length > 1000) state.audit = state.audit.slice(0, 1000);
      await saveAppStateDirectUnlocked(state, env.revision);
    });

    return json(res, 200, { ok: true, user: updated, message: 'Privilégios e status de acesso atualizados com sucesso.' });
  }

  // 4. Trilha de Auditoria Oficial Filtrada (Audit Log)
  if (req.method === 'GET' && url.pathname === '/api/admin/audit') {
    const appEnv = await readAppStateEnvelope();
    const teams = typeof security?.listTeams === 'function'
      ? security.listTeams(adminSession.workspaceId)
      : [];
    const projectedState = filterPrivateScopeState(appEnv.state || {}, adminSession, { teams });
    const auditList = Array.isArray(projectedState?.audit) ? projectedState.audit : [];
    const filterUser = String(url.searchParams.get('user') || '').trim().toLowerCase();
    const filterAction = String(url.searchParams.get('action') || '').trim().toLowerCase();
    const filterModule = String(url.searchParams.get('module') || '').trim().toLowerCase();
    const rawLimitParam = url.searchParams.get('limit');
    const rawOffsetParam = url.searchParams.get('offset');
    const parsedLimit = rawLimitParam !== null && rawLimitParam.trim() !== '' ? Number(rawLimitParam) : 50;
    const parsedOffset = rawOffsetParam !== null && rawOffsetParam.trim() !== '' ? Number(rawOffsetParam) : 0;
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(Math.trunc(parsedLimit), 1), 200) : 50;
    const offset = Number.isFinite(parsedOffset) ? Math.max(Math.trunc(parsedOffset), 0) : 0;

const normalized = auditList.map(normalizeAuditEvent);
const filtered = filterAuditEvents(normalized, {
  user: filterUser,
  action: filterAction,
  module: filterModule
});

const paginated = filtered.slice(offset, offset + limit);
    return json(res, 200, { ok: true, total: filtered.length, limit, offset, events: paginated });
  }

  // 5. Diagnóstico Detalhado do Sistema (sem shell arbitrário)
  if (req.method === 'GET' && url.pathname === '/api/admin/diagnostic') {
    const appEnv = await readAppStateEnvelope();
    const storageStats = {
      stateFileExists: existsSync(appStateFile()),
      sizeBytes: existsSync(appStateFile()) ? (await stat(appStateFile())).size : 0,
      stateStatus: stateHealth().status,
      revision: appEnv.revision || 'initial',
      schemaVersion: CURRENT_SCHEMA_VERSION,
      runtimeFileExists: existsSync(runtimeFile()),
      runtimeStatus: runtimeHealth().status
    };

    const securityStats = {
      ciphers: 'AES-256-GCM (Authenticated Encryption)',
      keyDerivation: 'Scrypt N=32768 r=8 p=1',
      sessionCookie: security.secureCookies ? 'Secure, HttpOnly, SameSite=Strict' : 'HttpOnly, SameSite=Strict (Local)',
      // As chaves que o servidor usa de verdade; o valor nunca sai daqui.
      secretsStatus: {
        authEncryptionKey: process.env.AUTH_ENCRYPTION_KEY ? 'configured' : 'missing',
        authSessionSecret: process.env.AUTH_SESSION_SECRET ? 'configured' : 'missing',
        aiProvider: aiProviderDiagnostic(await readActiveProvider())
      }
    };

    return json(res, 200, { ok: true, storageStats, securityStats, uptime: Math.floor(process.uptime()), timestamp: new Date().toISOString() });
  }

  // 6. Catálogo de Known Issues
  if (req.method === 'GET' && url.pathname === '/api/admin/known-issues') {
    const issuesPath = path.resolve(ROOT, 'KNOWN_ISSUES.md');
    let content = '';
    try { if (existsSync(issuesPath)) content = await readFile(issuesPath, 'utf8'); } catch {}
    return json(res, 200, { ok: true, rawMarkdown: content, timestamp: new Date().toISOString() });
  }

  // 7. Ações de Manutenção Segura: Rebuild Runtime
  if (req.method === 'POST' && url.pathname === '/api/admin/actions/rebuild-runtime') {
    const { consolidated, message } = await rebuildWorkspaceRuntime(adminSession.username);
    await enqueueAppStateMutation(async () => {
      const env = await readAppStateEnvelope();
      if (!env.state) return;
      const state = env.state;
      if (!Array.isArray(state.audit)) state.audit = [];
      const nowIso = new Date().toISOString();
      const detailsText = message;
      state.audit.unshift({
        id: `aud-${Date.now()}-${randomBytes(4).toString('hex')}`,
        at: nowIso,
        timestamp: nowIso,
        actor: adminSession.username,
        user: adminSession.username,
        action: 'ADMIN_REBUILD_RUNTIME',
        module: 'Admin Control Plane',
        detail: detailsText,
        details: detailsText,
        result: 'SUCCESS',
        source: 'server'
      });
      if (state.audit.length > 1000) state.audit = state.audit.slice(0, 1000);
      await saveAppStateDirectUnlocked(state, env.revision);
    });
    return json(res, 200, { ok: true, consolidated, message });
  }

  // 8. Ações de Manutenção Segura: Rebuild Search Index
  if (req.method === 'POST' && url.pathname === '/api/admin/actions/rebuild-search') {
    const envelope = await readAppStateEnvelope();
    const rebuilt = await currentSearchIndex().rebuild({ state: envelope.state || {}, revision: envelope.revision || null });
    return json(res, 200, { ok: true, index: rebuilt, message: 'Índice de busca global reconstruído com sucesso.' });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/workspace/factory-reset') {
    if (adminSession.role !== 'master_admin') {
      throw Object.assign(new Error('Somente o administrador principal pode redefinir o escritório.'), { statusCode: 403 });
    }
    const body = await readJson(req, 50_000);
    if (body.workspaceId && body.workspaceId !== adminSession.workspaceId) {
      throw Object.assign(new Error('O escritório informado não corresponde à sessão atual.'), { statusCode: 403 });
    }
    const service = await createWorkspaceFactoryResetService(adminSession, req);
    const result = await service.execute({
      actor: adminSession,
      workspaceId: adminSession.workspaceId,
      confirmationToken: body.confirmationToken,
      reauthenticationProof: { password: body.password, code: body.code },
      request: req
    });
    return json(res, 200, {
      ok: true,
      operationId: result.operationId,
      workspaceId: result.workspaceId,
      onboardingRequired: true,
      message: 'Os dados do escritório foram redefinidos. A identidade do administrador principal foi preservada.'
    });
  }

  // 9. ATRIUM Mail Control Plane (master_admin do workspace autenticado)
  if (isMailAdminRoute(url)) {
    const handled = await handleMailAdminRoute({ json, readJson, maskEmail, appendServerAudit, notificationDbForWorkspace, notificationServiceForWorkspace, resendProvider, assertReauthentication }, req, res, url, adminSession);
    if (handled) return;
  }

  return json(res, 404, { message: 'Rota administrativa não encontrada.' });
}
