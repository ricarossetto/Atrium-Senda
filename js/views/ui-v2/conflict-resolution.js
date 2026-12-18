// Modal de resolução de conflito de versão (P4).
// Oferece duas saídas explícitas: usar a versão do servidor ou manter as alterações locais e salvar novamente.

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));
}

export async function resolveStoreConflictUseServer(store) {
  clearTimeout(store.saveTimer);
  store.saveTimer = null;
  const prevPending = store.canonicalRefreshPending;
  const prevSourceRevision = store.canonicalRefreshSourceRevision;
  try {
    const loaded = await store.load();
    if (!loaded || store.stateStatus === 'LOAD_FAILED') {
      store.canonicalRefreshPending = prevPending;
      store.canonicalRefreshSourceRevision = prevSourceRevision;
      return { ok: false, message: 'Não foi possível carregar a versão do servidor agora.' };
    }
    store.canonicalRefreshPending = false;
    store.canonicalRefreshSourceRevision = null;
    return { ok: true, revision: store.revision };
  } catch {
    store.canonicalRefreshPending = prevPending;
    store.canonicalRefreshSourceRevision = prevSourceRevision;
    return { ok: false, message: 'Não foi possível carregar a versão do servidor agora.' };
  }
}

export async function resolveStoreConflictKeepLocal(store) {
  clearTimeout(store.saveTimer);
  store.saveTimer = null;
  if (store.canonicalRefreshPending) {
    return {
      ok: false,
      conflict: true,
      requiresServerReload: true,
      message: 'O servidor tem uma versão mais nova dos dados. Para não apagar o trabalho da equipe, use "Recarregar versão do servidor" (descarta as alterações deste aparelho) e refaça o que precisar.'
    };
  }
  const rebased = await store.rebaseOnServerState();
  if (!rebased && store.lastRebaseFailure === 'network') {
    // Sem resposta do servidor nada foi trocado nem gravado: as alterações locais continuam na tela.
    return {
      ok: false,
      network: true,
      message: 'Não foi possível falar com o servidor agora. Suas alterações continuam nesta tela; verifique a conexão e tente de novo.'
    };
  }
  if (!rebased) {
    if (store.lastRebaseFailure !== 'conflict') {
      return {
        ok: false,
        requiresServerReload: true,
        message: 'Não foi possível juntar suas alterações com as do servidor sem risco de perder dados. Use "Recarregar versão do servidor" (descarta as alterações deste aparelho) e refaça sua alteração.'
      };
    }
    return {
      ok: false,
      conflict: true,
      requiresServerReload: true,
      message: 'Suas alterações não foram salvas: outra pessoa alterou o mesmo registro. Para não apagar o trabalho da equipe, use "Recarregar versão do servidor" (descarta as alterações deste aparelho) e refaça sua alteração.'
    };
  }
  const saved = await store.flush();
  if (!saved) {
    if (store.lastFlush?.reason === 'conflict') {
      return {
        ok: false,
        conflict: true,
        requiresServerReload: true,
        message: 'Suas alterações não foram salvas: outra pessoa alterou o mesmo registro enquanto salvávamos. Use "Recarregar versão do servidor" (descarta as alterações deste aparelho) e refaça sua alteração.'
      };
    }
    return { ok: false, message: 'Não foi possível salvar suas alterações agora. Tente novamente.' };
  }
  store.canonicalRefreshPending = false;
  store.canonicalRefreshSourceRevision = null;
  return { ok: true, revision: store.revision };
}

export function createConflictResolutionController({
  documentRef = globalThis.document,
  onUseServer = async () => ({ ok: false }),
  onKeepLocal = async () => ({ ok: false }),
  onToast = () => {}
} = {}) {
  let backdropEl = null;
  let busy = false;
  let keydownHandler = null;
  let previouslyFocused = null;

  function close({ restoreFocus = true } = {}) {
    if (keydownHandler) {
      documentRef?.removeEventListener?.('keydown', keydownHandler);
      keydownHandler = null;
    }
    backdropEl?.remove();
    backdropEl = null;
    busy = false;
    if (restoreFocus && previouslyFocused?.isConnected) previouslyFocused.focus?.();
    previouslyFocused = null;
  }

  function setBusy(nextBusy, statusText = '') {
    busy = Boolean(nextBusy);
    if (!backdropEl) return;
    backdropEl.querySelectorAll('button').forEach(btn => {
      btn.disabled = busy;
    });
    const statusEl = backdropEl.querySelector('#conflictResolutionStatus');
    if (statusEl) {
      statusEl.textContent = statusText;
      statusEl.classList.toggle('hidden', !statusText);
    }
  }

  async function handleAction(kind) {
    if (busy) return;
    const isServer = kind === 'server';
    setBusy(true, isServer ? 'Carregando a versão mais recente do servidor…' : 'Juntando suas alterações e salvando…');
    try {
      const result = isServer ? await onUseServer() : await onKeepLocal();
      if (result?.ok) {
        close();
        onToast(
          isServer
            ? 'Versão do servidor carregada com sucesso.'
            : 'Suas alterações foram salvas.',
          'success'
        );
        return;
      }
      setBusy(false, result?.message || 'Não foi possível concluir a resolução agora. Tente novamente.');
      if (result?.requiresServerReload) {
        backdropEl?.querySelector('#btnConflictUseServer')?.focus?.();
      }
    } catch (error) {
      setBusy(false, error?.message || 'Não foi possível concluir a resolução agora. Tente novamente.');
    }
  }

  function open({ message = '' } = {}) {
    if (!documentRef?.body) return null;
    close({ restoreFocus: false });
    previouslyFocused = documentRef?.activeElement || null;

    const detailText = String(message || '').trim()
      || 'O mesmo dado foi alterado em outro lugar. Suas alterações continuam preservadas nesta tela.';

    const backdrop = documentRef.createElement('div');
    backdrop.id = 'conflictResolutionModalBackdrop';
    backdrop.className = 'v2-conflict-backdrop';
    backdrop.setAttribute('role', 'presentation');
    backdrop.innerHTML = `
      <div class="v2-conflict-dialog" role="dialog" aria-modal="true" aria-labelledby="conflictResolutionTitle" aria-describedby="conflictResolutionDesc">
        <div class="v2-conflict-header">
          <h3 id="conflictResolutionTitle">Resolver conflito de versão</h3>
          <button type="button" class="button ghost v2-conflict-close" id="btnConflictClose" aria-label="Fechar janela">Fechar</button>
        </div>
        <div class="v2-conflict-body">
          <p id="conflictResolutionDesc">${escapeHtml(detailText)}</p>
          <p class="v2-conflict-note">Escolha como deseja continuar. Nada será descartado sem a sua confirmação.</p>
          <p id="conflictResolutionStatus" class="v2-conflict-status hidden" role="status" aria-live="polite"></p>
        </div>
        <div class="v2-conflict-actions">
          <button type="button" class="button secondary" id="btnConflictUseServer">Recarregar versão do servidor (descarta as alterações deste aparelho)</button>
          <button type="button" class="button gold" id="btnConflictKeepLocal">Manter minhas alterações e salvar novamente</button>
        </div>
      </div>
    `;

    backdrop.addEventListener('click', event => {
      if (event.target === backdrop && !busy) close();
    });
    backdrop.querySelector('#btnConflictClose')?.addEventListener('click', () => {
      if (!busy) close();
    });
    backdrop.querySelector('#btnConflictUseServer')?.addEventListener('click', () => {
      void handleAction('server');
    });
    backdrop.querySelector('#btnConflictKeepLocal')?.addEventListener('click', () => {
      void handleAction('local');
    });

    keydownHandler = event => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== 'Tab' || !backdropEl) return;
      const focusable = Array.from(backdropEl.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'));
      if (!focusable.length) return;
      const active = documentRef?.activeElement;
      const inside = typeof backdropEl.contains === 'function' ? backdropEl.contains(active) : true;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (active === first || !inside)) {
        event.preventDefault();
        last.focus?.();
      } else if (!event.shiftKey && (active === last || !inside)) {
        event.preventDefault();
        first.focus?.();
      }
    };
    documentRef.addEventListener?.('keydown', keydownHandler);

    documentRef.body.appendChild(backdrop);
    backdropEl = backdrop;
    backdrop.querySelector('#btnConflictKeepLocal')?.focus?.();
    return backdrop;
  }

  return Object.freeze({
    open,
    close,
    get isOpen() { return Boolean(backdropEl?.isConnected); }
  });
}
