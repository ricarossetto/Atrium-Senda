// Telas próprias para estados do Store que não permitem renderizar o painel.
// LOADING usa o skeleton; os demais estados bloqueados mostram o motivo real.

const SCREENS = Object.freeze({
  LOAD_FAILED: {
    tone: 'error',
    title: 'Não foi possível carregar os dados desta tela.',
    detail: 'Verifique sua conexão e tente novamente.',
    retryLabel: 'Tentar novamente'
  },
  RECOVERY_REQUIRED: {
    tone: 'error',
    title: 'Os dados do escritório precisam de recuperação.',
    detail: 'A gravação está bloqueada para proteger seu acervo. Peça ao administrador do escritório para restaurar um backup antes de continuar.',
    retryLabel: 'Verificar novamente'
  },
  FUTURE_SCHEMA_ERROR: {
    tone: 'error',
    title: 'Os dados foram gravados por uma versão mais nova do ATRIUM.',
    detail: 'Recarregue a página para usar a versão atual. A gravação fica bloqueada até lá, para não perder informações.',
    retryLabel: 'Verificar novamente'
  },
  IMPORT_CONFIRMATION_PENDING: {
    tone: 'warning',
    title: 'A importação dos dados deste navegador ainda não foi confirmada pelo servidor.',
    detail: 'Seus dados locais estão preservados. Tente novamente para concluir a importação.',
    retryLabel: 'Tentar novamente'
  }
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function isStateReadyForRender(status) {
  return status === 'READY' || status === 'NEW_INSTALL';
}

export function blockedStateScreen(status) {
  return SCREENS[status] || null;
}

/** `recovery`: o que quem administra pode abrir com o acervo bloqueado (`recoverySections`). */
export function renderBlockedStateScreen(status, { recovery = [], inConfiguration = false } = {}) {
  const screen = blockedStateScreen(status);
  if (!screen) return '';
  const canRestore = recovery.includes('backups');
  const place = canRestore ? 'Cópias de segurança' : 'Diagnóstico e Saúde';
  const detail = status === 'RECOVERY_REQUIRED' && canRestore
    ? 'A gravação está bloqueada para proteger seu acervo. Restaure uma cópia de segurança para continuar.'
    : screen.detail;
  const link = recovery.length && !inConfiguration
    ? `<button type="button" class="button ghost" data-view-link="configuration">Abrir ${place}</button>`
    : '';
  return `<div><strong>${escapeHtml(screen.title)}</strong> <span>${escapeHtml(detail)}</span></div>${link}<button type="button" class="button gold" data-retry-state-load>${escapeHtml(screen.retryLabel)}</button>`;
}

/**
 * Nova tentativa de carga decidida pelo status guardado no store, nunca pelo retorno de
 * Store.load(): nos estados bloqueados load() devolve undefined.
 * Resultado: 'ready' (painel liberado), 'blocked' (tela própria) ou 'failed' (falha de carga).
 * Exceção em load() nunca vira sucesso: sem carregar, o estado bloqueado ainda manda, e o
 * restante é falha de carga.
 */
export async function retryStateLoad(store, { onReady, onBlocked, onFailed } = {}) {
  let loadThrew = false;
  try {
    await store.load();
  } catch {
    loadThrew = true;
  }
  const status = store.stateStatus;
  if (!loadThrew && isStateReadyForRender(status)) {
    await onReady?.(status);
    return 'ready';
  }
  if (status !== 'LOAD_FAILED' && blockedStateScreen(status)) {
    await onBlocked?.(status, blockedStateScreen(status));
    return 'blocked';
  }
  await onFailed?.(status);
  return 'failed';
}
