const SYSTEM_ADMIN_ICON_NAMES = new Set(['configuration', 'court', 'delete', 'download', 'edit', 'security', 'sync', 'theme-light', 'upload']);
const iconSvg = name => {
  const safeName = SYSTEM_ADMIN_ICON_NAMES.has(name) ? name : 'configuration';
  return `<svg class="atrium-icon" aria-hidden="true" focusable="false"><use href="assets/icons/atrium-ui-icons.svg?v=3.5.0#atrium-icon-${safeName}"></use></svg>`;
};

// Os códigos seguem iguais na API e no relatório exportado; aqui só muda o que aparece na tela.
const STATUS_LABELS = new Map([
  ['READY', 'Pronto'],
  ['NEW_INSTALL', 'Instalação nova'],
  ['EMPTY', 'Vazio'],
  ['QUARANTINED', 'Em quarentena'],
  ['RECOVERY_REQUIRED', 'Em recuperação'],
  ['FUTURE_SCHEMA_ERROR', 'Versão mais nova'],
  ['UNREADABLE', 'Não pôde ser lido'],
  ['UNKNOWN', 'Não informado'],
  ['ATTENTION', 'Requer atenção'],
  ['STALE', 'Desatualizado'],
  ['ERROR', 'Com erro'],
  ['DEGRADED', 'Parcial'],
  ['conectado', 'Conectado'],
  ['consulta_sob_demanda', 'Consulta quando solicitada']
]);
const statusLabel = status => STATUS_LABELS.get(status) || status;
/** Acervo que não abriu não tem contagem nem tamanho: a tela diz isso em vez de mostrar zero. */
const measured = (value, format = String) => (value === null || value === undefined ? 'Indisponível' : format(value));
const kilobytes = bytes => `${(bytes / 1024).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
const storageNotice = storage => storage.recovery?.message || storage.sizeWarning || '';
const aiConfigured = integrations => (integrations.ai || integrations.gemini)?.status === 'configurado';
const aiLabel = integrations => (aiConfigured(integrations) ? integrations.ai?.provider || 'Configurado' : 'Não configurado');

const BACKUPS_NOT_ALLOWED = 'Só o administrador principal do escritório gera, restaura e exclui cópias de segurança.';

export function createSystemAdminFeature({
  store,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  secureFetch,
  fetchFn = (...args) => globalThis.fetch(...args),
  escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])),
  showToast = () => {},
  openModal = () => {},
  closeModal = () => {},
  withReauth = exec => exec({}),
  setTheme = () => {},
  switchView = () => {},
  getCurrentUser = () => null,
  /** Troca a falha de rede do navegador pela mensagem do ATRIUM. */
  reachServer = request => request,
  createBackupFilesPanel = () => ({ mount() {}, refresh() {} })
} = {}) {
  const byId = id => documentRef.getElementById(id);
  const isV2 = () => documentRef.documentElement?.dataset?.ui === 'v2';

  /** O servidor só aceita cópia e restauração do administrador principal: os botões seguem a mesma regra. */
  const canManageBackups = () => {
    const user = getCurrentUser();
    return !user || String(user.role || '').trim().toLowerCase() === 'master_admin';
  };

  const backupFiles = createBackupFilesPanel({ store, byId, windowRef, fetchFn, secureFetch, withReauth, escapeHtml, iconSvg, showToast });

  const downloadBlob = (blob, fileName) => {
    const url = windowRef.URL.createObjectURL(blob);
    const anchor = documentRef.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    windowRef.URL.revokeObjectURL(url);
  };

  const feature = {
    async renderDiagnostic() {
      const container = byId('configurationList');
      if (!container) return;
      container.innerHTML = '<div class="empty-detail configuration-system-loading" role="status"><span class="auth-spinner"></span><h3>Consultando diagnóstico…</h3><p>Verificando a integridade dos subsistemas.</p></div>';
      try {
        const response = await reachServer(fetchFn('/api/system/diagnostic', { credentials: 'same-origin' }));
        const data = await response.json();
        if (!data.ok || !data.diagnostic) throw new Error(data.message || 'Falha ao obter diagnóstico.');
        const diagnostic = data.diagnostic;
        container.innerHTML = feature.diagnosticHtml(diagnostic);
        feature.bindDiagnosticActions();
      } catch (error) {
        container.innerHTML = `<div class="empty-detail configuration-system-error" role="alert"><span aria-hidden="true">!</span><h3>Erro ao gerar diagnóstico</h3><p>${escapeHtml(error.message)}</p></div>`;
      }
    },

    diagnosticHtml(diagnostic) {
      const d = diagnostic;
      const runtime = d.runtime || { status: 'UNKNOWN', recoveryDetails: null, fileExists: false, lastRuntimeUpdate: null };
      const runtimeNeedsAttention = runtime.status === 'QUARANTINED' || Boolean(storageNotice(d.storage));
      if (isV2()) return feature.diagnosticV2Html(d, runtime, runtimeNeedsAttention);
      return `
          <div class="diagnostic-panel" style="padding: 16px; display: flex; flex-direction: column; gap: 20px;">
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--line);">
              <div>
                <h4 style="margin: 0; font-size: 1.1rem; color: var(--ivory);">${escapeHtml(d.app.name)} v${escapeHtml(d.app.version)}</h4>
                <p style="margin: 4px 0 0; font-size: 12px; color: var(--muted);">Uptime: ${Math.floor(d.app.uptimeSeconds / 60)} min · Node ${escapeHtml(d.app.nodeVersion)} · ${escapeHtml(d.app.platform)} (${escapeHtml(d.app.arch)})</p>
              </div>
              <div style="display: flex; gap: 8px;">
                <button type="button" class="button ghost" id="btnExportDiagnosticJson">${iconSvg('download')} Exportar Relatório Anonimizado (.json)</button>
                <button type="button" class="button gold" id="btnOpenFeedbackModal">${iconSvg('edit')} Registrar comentário</button>
              </div>
            </div>

            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px;">
              <div class="card" style="padding: 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel-soft);">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                  <strong style="font-size: 13px; color: var(--ivory);">Banco de Dados e Estado</strong>
                  <span class="status-chip ${runtimeNeedsAttention ? 'warning' : 'connected'}" style="font-size: 10px;">${runtimeNeedsAttention ? 'Atenção' : 'Ativo'}</span>
                </div>
                <p style="font-size: 12px; color: var(--muted); margin: 0 0 8px;">${escapeHtml(d.storage.type)}</p>
                ${storageNotice(d.storage) ? `<p role="status" style="font-size: 12px; color: var(--ivory); margin: 0 0 8px;">${escapeHtml(storageNotice(d.storage))}</p>` : ''}
                <ul style="margin: 0; padding-left: 18px; font-size: 11.5px; color: var(--muted); line-height: 1.6;">
                  <li>Contatos: <strong>${escapeHtml(measured(d.storage.records.contacts))}</strong></li>
                  <li>Processos: <strong>${escapeHtml(measured(d.storage.records.processes))}</strong></li>
                  <li>Tarefas: <strong>${escapeHtml(measured(d.storage.records.tasks))}</strong></li>
                  <li>Intimações: <strong>${escapeHtml(measured(d.storage.records.intimations))}</strong></li>
                  <li>Dados derivados: <strong>${escapeHtml(statusLabel(runtime.status))}</strong></li>
                  <li>Tamanho do arquivo: <strong>${escapeHtml(measured(d.storage.sizeBytes, kilobytes))}</strong></li>
                </ul>
              </div>

              <div class="card" style="padding: 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel-soft);">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                  <strong style="font-size: 13px; color: var(--ivory);">Criptografia e Sessão</strong>
                  <span class="status-chip connected" style="font-size: 10px;">Protegido</span>
                </div>
                <p style="font-size: 12px; color: var(--muted); margin: 0 0 8px;">${escapeHtml(d.security.encryption)}</p>
                <ul style="margin: 0; padding-left: 18px; font-size: 11.5px; color: var(--muted); line-height: 1.6;">
                  <li>Segundo Fator: <strong>${escapeHtml(d.security.twoFactor)}</strong></li>
                  <li>Sessão com cookie protegido: <strong>Ativa</strong></li>
                  <li>Usuários Registrados: <strong>${d.security.totalUsers}</strong></li>
                  <li>Modo: <strong>${d.app.cloudMode ? 'Nuvem' : 'Desenvolvimento local'}</strong></li>
                </ul>
              </div>

              <div class="card" style="padding: 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel-soft);">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                  <strong style="font-size: 13px; color: var(--ivory);">Tribunais e Coleta</strong>
                  <span class="status-chip ${d.integrations.djen.status === 'conectado' ? 'connected' : 'warning'}" style="font-size: 10px;">${escapeHtml(statusLabel(d.integrations.djen.status))}</span>
                </div>
                <p style="font-size: 12px; color: var(--muted); margin: 0 0 8px;">${escapeHtml(d.integrations.djen.description)}</p>
                <ul style="margin: 0; padding-left: 18px; font-size: 11.5px; color: var(--muted); line-height: 1.6;">
                  <li>DataJud CNJ: <strong>${d.integrations.datajud.status === 'configurado' ? 'Chave Ativa' : 'Consulta Pública'}</strong></li>
                  <li>Assistente de IA: <strong>${escapeHtml(aiLabel(d.integrations))}</strong></li>
                  <li>Última Coleta: <strong>${d.integrations.collector.lastRun ? new Date(d.integrations.collector.lastRun).toLocaleString('pt-BR') : 'Nenhuma'}</strong></li>
                </ul>
              </div>
            </div>

            <div style="border-top: 1px solid var(--line); padding-top: 20px; margin-top: 8px;">
              <h4 style="margin: 0 0 12px; font-size: 1rem; color: var(--ivory);">Higiene de Dados</h4>
              <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-bottom: 16px;">
                <div class="card" style="padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel-soft);">
                  <p style="margin: 0 0 4px; font-size: 12px; color: var(--muted);">App Version</p>
                  <p style="margin: 0; font-size: 14px; color: var(--ivory); font-weight: 600;">${escapeHtml(store.serverMeta?.appVersion || d.app.version || '—')}</p>
                </div>
                <div class="card" style="padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel-soft);">
                  <p style="margin: 0 0 4px; font-size: 12px; color: var(--muted);">Git Commit</p>
                  <p style="margin: 0; font-size: 14px; color: var(--ivory); font-family: monospace;">${escapeHtml(store.serverMeta?.gitSha || d.app.gitSha || '—')}</p>
                </div>
                <div class="card" style="padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel-soft);">
                  <p style="margin: 0 0 4px; font-size: 12px; color: var(--muted);">Build ID</p>
                  <p style="margin: 0; font-size: 14px; color: var(--ivory); font-family: monospace;">${escapeHtml(store.serverMeta?.buildId || d.app.buildId || '—')}</p>
                </div>
                <div class="card" style="padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel-soft);">
                  <p style="margin: 0 0 4px; font-size: 12px; color: var(--muted);">Schema Version</p>
                  <p style="margin: 0; font-size: 14px; color: var(--ivory); font-weight: 600;">v${escapeHtml(String(store.serverMeta?.schemaVersion || '?'))}</p>
                </div>
                <div class="card" style="padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel-soft);">
                  <p style="margin: 0 0 4px; font-size: 12px; color: var(--muted);">Estado</p>
                  <p style="margin: 0; font-size: 14px; color: ${store.stateStatus === 'READY' ? 'var(--emerald)' : 'var(--danger)'}; font-weight: 600;">${escapeHtml(statusLabel(store.stateStatus || 'READY'))}</p>
                </div>
              </div>
              <div style="display: flex; flex-wrap: wrap; gap: 10px;">
                <button type="button" class="button ghost" id="btnClearUiCache" title="Remove apenas caches transitórios do navegador. Seus processos, tarefas e dados jurídicos permanecem intactos.">${iconSvg('delete')} Limpar cache da interface</button>
                <button type="button" class="button ghost" id="btnResetVisualPrefs" title="Reseta tema e layout para o padrão. Nenhum dado jurídico é afetado.">${iconSvg('theme-light')} Resetar preferências visuais</button>
                <button type="button" class="button ghost" id="btnRebuildRuntime" title="Recria os dados derivados a partir do acervo. O que foi coletado e ainda não estava nele é guardado antes.">${iconSvg('sync')} Recriar dados derivados</button>
                <button type="button" class="button ghost" id="btnManagePortalSessions" title="Gerencie sessões de login dos portais judiciais. A1, TOTP e processos são preservados.">${iconSvg('court')} Gerenciar sessões do tribunal</button>
              </div>
            </div>
          </div>`;
    },

    diagnosticV2Html(d, runtime, runtimeNeedsAttention) {
      const djenConnected = d.integrations.djen.status === 'conectado';
      const lastCollectorRun = d.integrations.collector.lastRun
        ? new Date(d.integrations.collector.lastRun).toLocaleString('pt-BR')
        : 'Nenhuma coleta registrada';
      const stateStatus = store.stateStatus || 'READY';
      return `
        <section class="configuration-system-panel diagnostic-v2-panel" aria-labelledby="diagnosticV2Title">
          <header class="configuration-system-header">
            <div>
              <p class="eyebrow">Saúde do sistema e proteção dos dados</p>
              <h4 id="diagnosticV2Title">${escapeHtml(d.app.name)} <span>v${escapeHtml(d.app.version)}</span></h4>
              <p>Situação do ambiente, dos dados e das integrações.</p>
            </div>
            <div class="configuration-system-header-actions">
              <button type="button" class="button ghost" id="btnExportDiagnosticJson">${iconSvg('download')}Exportar relatório JSON</button>
              <button type="button" class="button gold" id="btnOpenFeedbackModal">${iconSvg('edit')}Registrar comentário</button>
            </div>
          </header>

          <div class="diagnostic-v2-grid">
            <article class="diagnostic-v2-card" data-health-state="${runtimeNeedsAttention ? 'attention' : 'ready'}">
              <div class="diagnostic-v2-card-heading"><div><span class="diagnostic-v2-kicker">Estado e persistência</span><h5>Dados jurídicos</h5></div><span class="configuration-status-badge ${runtimeNeedsAttention ? 'warning' : 'success'}">${runtimeNeedsAttention ? 'Requer atenção' : 'Operacional'}</span></div>
              <p${storageNotice(d.storage) ? ' role="status"' : ''}>${escapeHtml(storageNotice(d.storage) || 'Estado cifrado (AES-256-GCM)')}</p>
              <dl class="diagnostic-v2-definition-grid">
                <div><dt>Contatos</dt><dd>${escapeHtml(measured(d.storage.records.contacts))}</dd></div>
                <div><dt>Processos</dt><dd>${escapeHtml(measured(d.storage.records.processes))}</dd></div>
                <div><dt>Tarefas</dt><dd>${escapeHtml(measured(d.storage.records.tasks))}</dd></div>
                <div><dt>Publicações</dt><dd>${escapeHtml(measured(d.storage.records.intimations))}</dd></div>
                <div><dt>Dados derivados</dt><dd>${escapeHtml(statusLabel(runtime.status))}</dd></div>
                <div><dt>Arquivo de estado</dt><dd>${escapeHtml(measured(d.storage.sizeBytes, kilobytes))}</dd></div>
              </dl>
            </article>

            <article class="diagnostic-v2-card">
              <div class="diagnostic-v2-card-heading"><div><span class="diagnostic-v2-kicker">Segurança</span><h5>Criptografia e sessão</h5></div><span class="configuration-status-badge success">Protegido</span></div>
              <p>${escapeHtml(d.security.encryption)}</p>
              <dl class="diagnostic-v2-list">
                <div><dt>Segundo fator</dt><dd>${escapeHtml(d.security.twoFactor)}</dd></div>
                <div><dt>Sessão</dt><dd>Cookie protegido</dd></div>
                <div><dt>Usuários registrados</dt><dd>${escapeHtml(d.security.totalUsers)}</dd></div>
                <div><dt>Modo</dt><dd>${d.app.cloudMode ? 'Nuvem' : 'Desenvolvimento local'}</dd></div>
              </dl>
            </article>

            <article class="diagnostic-v2-card">
              <div class="diagnostic-v2-card-heading"><div><span class="diagnostic-v2-kicker">Integrações</span><h5>Fontes e serviços</h5></div><span class="configuration-status-badge ${djenConnected ? 'success' : 'neutral'}">${escapeHtml(statusLabel(d.integrations.djen.status))}</span></div>
              <p>${escapeHtml(d.integrations.djen.description)}</p>
              <dl class="diagnostic-v2-list">
                <div><dt>DataJud CNJ</dt><dd>${d.integrations.datajud.status === 'configurado' ? 'Chave ativa' : 'Consulta pública'}</dd></div>
                <div><dt>Assistente de IA</dt><dd>${escapeHtml(aiLabel(d.integrations))}</dd></div>
                <div><dt>Última coleta</dt><dd>${escapeHtml(lastCollectorRun)}</dd></div>
              </dl>
            </article>

            <article class="diagnostic-v2-card diagnostic-v2-runtime-card">
              <div class="diagnostic-v2-card-heading"><div><span class="diagnostic-v2-kicker">Ambiente</span><h5>Versões do ambiente</h5></div><span class="configuration-status-badge ${stateStatus === 'READY' ? 'success' : 'warning'}">${escapeHtml(statusLabel(stateStatus))}</span></div>
              <dl class="diagnostic-v2-list">
                <div><dt>Versão do aplicativo</dt><dd>${escapeHtml(store.serverMeta?.appVersion || d.app.version || '—')}</dd></div>
                <div><dt>Commit</dt><dd><code>${escapeHtml(store.serverMeta?.gitSha || d.app.gitSha || '—')}</code></dd></div>
                <div><dt>Build ID</dt><dd><code>${escapeHtml(store.serverMeta?.buildId || d.app.buildId || '—')}</code></dd></div>
                <div><dt>Compilado em</dt><dd>${escapeHtml(store.serverMeta?.builtAt || d.app.builtAt || '—')}</dd></div>
                <div><dt>Versão do esquema</dt><dd>v${escapeHtml(String(store.serverMeta?.schemaVersion || '?'))}</dd></div>
                <div><dt>Node / plataforma</dt><dd>${escapeHtml(d.app.nodeVersion)} · ${escapeHtml(d.app.platform)} (${escapeHtml(d.app.arch)})</dd></div>
                <div><dt>Tempo no ar</dt><dd>${escapeHtml(Math.floor(d.app.uptimeSeconds / 60))} min</dd></div>
              </dl>
            </article>
          </div>

          <section class="diagnostic-v2-actions" aria-labelledby="diagnosticActionsTitle">
            <div><p class="eyebrow">Ações explícitas</p><h5 id="diagnosticActionsTitle">Manutenção administrativa</h5><p>Nenhuma destas operações é executada automaticamente.</p></div>
            <div class="diagnostic-v2-action-grid">
              <button type="button" class="button ghost" id="btnClearUiCache" title="Remove apenas caches transitórios do navegador.">${iconSvg('delete')}Limpar cache da interface</button>
              <button type="button" class="button ghost" id="btnResetVisualPrefs" title="Reseta tema e layout sem apagar a escolha explícita de interface.">${iconSvg('theme-light')}Resetar preferências visuais</button>
              <button type="button" class="button ghost" id="btnRebuildRuntime" title="Recria os dados derivados a partir do acervo. O que foi coletado e ainda não estava nele é guardado antes.">${iconSvg('sync')}Recriar dados derivados</button>
              <button type="button" class="button ghost" id="btnManagePortalSessions" title="Abre as integrações judiciais para gerenciar sessões.">${iconSvg('court')}Gerenciar sessões do tribunal</button>
            </div>
          </section>
        </section>`;
    },

    bindDiagnosticActions() {
      byId('btnExportDiagnosticJson')?.addEventListener('click', () => feature.exportDiagnostic());
      byId('btnOpenFeedbackModal')?.addEventListener('click', () => feature.openFeedbackModal());
      byId('btnClearUiCache')?.addEventListener('click', () => feature.clearUiCache());
      byId('btnResetVisualPrefs')?.addEventListener('click', () => feature.resetVisualPreferences());
      byId('btnRebuildRuntime')?.addEventListener('click', () => feature.rebuildRuntime());
      byId('btnManagePortalSessions')?.addEventListener('click', () => feature.managePortalSessions());
    },

    async exportDiagnostic() {
      const button = byId('btnExportDiagnosticJson');
      if (button) button.disabled = true;
      try {
        const response = await fetchFn('/api/system/diagnostic/export', { credentials: 'same-origin' });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.message || 'O servidor não gerou o relatório.');
        }
        const fileName = /filename="([^"]+)"/.exec(response.headers?.get('content-disposition') || '')?.[1]
          || `atrium-diagnostic-${new Date().toISOString().slice(0, 10)}.json`;
        downloadBlob(await response.blob(), fileName);
        showToast('Relatório de diagnóstico baixado.', 'success');
        return true;
      } catch (error) {
        showToast(`Não foi possível exportar o diagnóstico. ${error?.message || 'Verifique a conexão e tente de novo.'}`, 'error');
        return false;
      } finally {
        if (button) button.disabled = false;
      }
    },

    clearUiCache() {
      const keys = [];
      for (let index = 0; index < windowRef.localStorage.length; index++) {
        const key = windowRef.localStorage.key(index);
        if (key?.startsWith('atrium:cache:')) keys.push(key);
      }
      keys.forEach(key => windowRef.localStorage.removeItem(key));
      showToast('Cache da interface limpo com sucesso. Dados jurídicos preservados.', 'success');
    },

    resetVisualPreferences() {
      ['atrium_theme', 'jurisflow_theme', 'atrium_sidebar_collapsed', 'atrium_tour_seen', 'jurisflow_tour_seen'].forEach(key => windowRef.localStorage.removeItem(key));
      setTheme('dark');
      showToast('Preferências visuais resetadas para o padrão. Dados jurídicos preservados.', 'success');
    },

    async rebuildRuntime() {
      try {
        const response = await secureFetch('/api/system/rebuild-runtime', { method: 'POST' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || 'Não foi possível recriar os dados derivados.');
        showToast(data.message || 'Dados derivados recriados.', 'success');
        return true;
      } catch (error) {
        showToast(error?.message || 'Não foi possível recriar os dados derivados.', 'error');
        return false;
      }
    },

    managePortalSessions() {
      switchView('integrations');
      showToast('Abra um portal judicial e use "Limpar sessão local" para resetar a conexão desse tribunal.', 'info');
    },

    renderBackups() {
      const container = byId('configurationList');
      if (!container) return;
      if (isV2()) {
        container.innerHTML = feature.backupsV2Html();
      } else {
        container.innerHTML = `
        <div style="padding: 16px; display: flex; flex-direction: column; gap: 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--line);">
            <div>
              <h4 style="margin: 0; font-size: 1.1rem; color: var(--ivory);">Cópia de Segurança e Restauração (Zero Trust)</h4>
              <p style="margin: 4px 0 0; font-size: 12px; color: var(--muted);">Gere snapshots cifrados dos dados processuais, tarefas e contatos ou restaure de um arquivo.</p>
            </div>
            ${canManageBackups() ? `<div style="display: flex; gap: 8px;">
              <button type="button" class="button gold" id="btnCreateBackupNow">${iconSvg('security')} Gerar Backup Criptografado (.atrium-backup)</button>
              <label class="button ghost" style="cursor: pointer; margin: 0; display: inline-flex; align-items: center; gap: 6px;">
                ${iconSvg('upload')} Restaurar do Arquivo
                <input type="file" id="inputRestoreBackup" accept=".atrium-backup,.json" style="display: none;">
              </label>
            </div>` : `<p style="margin: 0; font-size: 12px; color: var(--muted);">${BACKUPS_NOT_ALLOWED}</p>`}
          </div>

          <div class="card" style="padding: 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel-soft);">
            <h5 style="margin: 0 0 8px; font-size: 13px; color: var(--ivory);">Regras de Proteção de Dados:</h5>
            <ul style="margin: 0; padding-left: 18px; font-size: 12px; color: var(--muted); line-height: 1.6;">
              <li>Cada backup possui <strong>checksum SHA-256</strong> e é protegido com <strong>criptografia AES-256-GCM</strong>.</li>
              <li>Antes de qualquer restauração, o sistema cria automaticamente um snapshot de emergência pré-restauração.</li>
              <li>A cópia só abre nesta instalação. Para se proteger de perda do computador, guarde também a pasta de dados inteira.</li>
            </ul>
          </div>
        </div>`;
      }
      byId('btnCreateBackupNow')?.addEventListener('click', () => feature.createBackup());
      byId('inputRestoreBackup')?.addEventListener('change', event => feature.restoreBackup(event.target.files?.[0], event.target));
      void backupFiles.mount();
    },

    backupsV2Html() {
      const allowed = canManageBackups();
      return `
        <section class="configuration-system-panel backup-v2-panel" aria-labelledby="backupV2Title">
          <header class="configuration-system-header">
            <div>
              <p class="eyebrow">Proteção e recuperação</p>
              <h4 id="backupV2Title">Cópias de segurança do ATRIUM</h4>
              <p>${allowed ? 'Baixe uma cópia cifrada ou restaure um arquivo depois de confirmar.' : BACKUPS_NOT_ALLOWED}</p>
            </div>
          </header>
          <div class="backup-v2-grid">
            ${allowed ? `<article class="backup-v2-card backup-v2-create">
              <span class="backup-v2-index">01</span>
              <p class="eyebrow">Criar backup</p>
              <h5>Guardar uma cópia protegida</h5>
              <p>Gera e baixa um arquivo <code>.atrium-backup</code> com o estado atual cifrado.</p>
              <button type="button" class="button gold" id="btnCreateBackupNow">${iconSvg('security')}Gerar cópia de segurança</button>
            </article>
            <article class="backup-v2-card backup-v2-restore">
              <span class="backup-v2-index">02</span>
              <p class="eyebrow">Restaurar</p>
              <h5>Restaurar uma cópia existente</h5>
              <p>A cópia só abre nesta instalação. Para se proteger de perda do computador, guarde também a pasta de dados inteira.</p>
              <label class="button configuration-restore-button" for="inputRestoreBackup">${iconSvg('upload')}Selecionar arquivo para restaurar</label>
              <input type="file" id="inputRestoreBackup" accept=".atrium-backup,.json" class="configuration-restore-input">
            </article>` : ''}
            <aside class="backup-v2-protections" aria-labelledby="backupProtectionsTitle">
              <p class="eyebrow">Proteções</p>
              <h5 id="backupProtectionsTitle">Integridade antes da restauração</h5>
              <ul>
                <li><strong>SHA-256</strong><span>confere se o arquivo chegou íntegro</span></li>
                <li><strong>AES-256-GCM</strong><span>conteúdo protegido por criptografia autenticada</span></li>
                <li><strong>Cópia preventiva</strong><span>o servidor guarda uma cópia antes de restaurar</span></li>
              </ul>
            </aside>
          </div>
          ${allowed ? '<p class="sr-only" id="backupFilesStatus" role="status"></p><div class="backup-files" id="backupFilesRegion"></div>' : ''}
        </section>`;
    },

    async createBackup() {
      try {
        showToast('Gerando cópia de segurança cifrada…', 'info');
        const response = await reachServer(withReauth(stepUp => secureFetch('/api/system/backup/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(stepUp)
        })));
        if (response.reauthCancelled) {
          showToast('Backup cancelado. Nenhuma mudança foi aplicada.', 'warning');
          return null;
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok || !data.backupData) throw new Error(data.message || 'Falha ao criar backup.');
        const BlobConstructor = windowRef.Blob || globalThis.Blob;
        const blob = new BlobConstructor([JSON.stringify(data.backupData, null, 2)], { type: 'application/json' });
        const fileName = data.fileName || `atrium-backup-${new Date().toISOString().slice(0, 10)}.atrium-backup`;
        downloadBlob(blob, fileName);
        showToast('Cópia de segurança gerada e baixada.', 'success');
        if (data.sizeWarning) showToast(data.sizeWarning, 'warning');
        void backupFiles.refresh();
        return { blob, fileName };
      } catch (error) {
        showToast(`Erro no backup: ${error.message}`, 'error');
        return null;
      }
    },

    async restoreBackup(file, input) {
      if (!file) return false;
      if (!windowRef.confirm(`Confirma a restauração do backup "${file.name}"? O sistema criará uma cópia de segurança antes de aplicar os dados.`)) {
        if (input) input.value = '';
        return false;
      }
      try {
        const text = await file.text();
        let backupData = null;
        try { backupData = JSON.parse(text); } catch { /* o motivo técnico não ajuda quem escolheu o arquivo */ }
        if (!backupData || typeof backupData !== 'object') throw new Error('O arquivo está incompleto ou não é uma cópia do ATRIUM.');
        // Formato antigo (versões 3.0.0 a 3.6.0): o servidor só aceita com confirmação explícita.
        const legacyBackup = backupData?.format === 'atrium-encrypted-backup-v1';
        if (legacyBackup && !windowRef.confirm('Este backup está no formato antigo (até a versão 3.6.0) e não comprova de qual escritório veio. Confirma que ele pertence a este escritório?')) {
          if (input) input.value = '';
          return false;
        }
        showToast('Validando integridade e restaurando dados…', 'info');
        const response = await reachServer(withReauth(stepUp => secureFetch('/api/system/backup/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ backupData, ...(legacyBackup ? { allowLegacyBackup: true } : {}), ...stepUp })
        })));
        if (response.reauthCancelled) {
          if (input) input.value = '';
          showToast('Restauração cancelada. Nenhuma mudança foi aplicada.', 'warning');
          return false;
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.message || 'Falha ao restaurar dados.');
        showToast('Backup restaurado com sucesso! Atualizando o sistema…', 'success');
        // O que exige ação da pessoa fica na tela até ela confirmar a leitura; a atualização apaga o aviso.
        const needsAttention = data.preservedFile || data.isolatedFile || data.documents?.unavailable || data.documents?.orphans || data.djen?.lookbackDays > 2;
        if (needsAttention && data.message) windowRef.alert?.(data.message);
        windowRef.setTimeout(() => windowRef.location.reload(), 1200);
        return true;
      } catch (error) {
        if (input) input.value = '';
        showToast(`Erro na restauração: ${error.message}`, 'error');
        return false;
      }
    },

    openFeedbackModal() {
      const labels = ['Sugestão de Melhoria', 'Relato de Problema / Bug', 'Dificuldade de Uso', 'Desempenho / Lentidão'];
      openModal('feedback', 'Registrar comentário', 'Registro privado neste ambiente', [
        { name: 'type', label: 'Tipo de Feedback', type: 'select', options: [
          { value: 'sugestao', label: labels[0] },
          { value: 'bug', label: labels[1] },
          { value: 'dificuldade', label: labels[2] },
          { value: 'performance', label: labels[3] }
        ], required: true },
        { name: 'component', label: 'Módulo / Tela Afetada', type: 'select', options: [
          { value: 'Geral', label: 'Geral / Outros' },
          { value: 'Área de Trabalho', label: 'Área de Trabalho' },
          { value: 'Kanban', label: 'Kanban e Tarefas' },
          { value: 'Intimações', label: 'Caixa de Intimações' },
          { value: 'Processos', label: 'Processos' },
          { value: 'Financeiro', label: 'Financeiro e RPVs' },
          { value: 'Documentos', label: 'Minutas e Modelos' },
          { value: 'Configurações', label: 'Configurações' }
        ], required: true },
        { name: 'message', label: 'Descrição Detalhada', type: 'textarea', full: true, required: true, placeholder: 'Descreva o que ocorreu ou sua sugestão sem incluir dados pessoais, processos ou conteúdo confidencial.' }
      ], {});
    },

    async submitFeedback(data = {}) {
      try {
        const payload = { type: data.type, component: data.component, message: data.message };
        const response = await secureFetch('/api/system/feedback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload)
        });
        const responsePayload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(responsePayload.message || 'Falha ao registrar feedback.');
        showToast('Feedback registrado localmente com sucesso.', 'success');
        closeModal();
        return true;
      } catch (error) {
        showToast(error.message || 'Falha ao registrar feedback.', 'error');
        return false;
      }
    }
  };

  return feature;
}
