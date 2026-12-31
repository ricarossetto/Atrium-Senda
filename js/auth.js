(() => {
  'use strict';

  const state = { authenticated: false, configured: false, csrfToken: null, setupToken: null, workspaceSetupToken: null, resetToken: null, pendingUser: null, user: null, workspace: null, workspaceRegistrationEnabled: true, setupMfaRequired: false, profileAvatarDraft: '', profileSnapshot: '', profileBusy: false, mfaBusy: false, profileTrigger: null };
  let pendingSetupSession = null;
  let runtimeSessionKey = null;
  let registrationStep = 0;
  // Conta (0) → Escritório (1).
  const LAST_REGISTER_STEP = 1;
  let registrationInFlight = false;
  let registrationLocks = [];
  const byId = id => document.getElementById(id);
  const resolveApiUrl = value => {
    const url = String(value || '');
    if (!url.startsWith('/api/')) return url;
    const base = String(globalThis.ATRIUM_CONFIG?.apiBaseUrl || '').trim().replace(/\/$/, '');
    return base ? `${base}${url}` : url;
  };

  // Mesmo texto de `js/core/api.js`: este arquivo é um script comum e não importa módulos.
  const CONNECTION_FAILURE_MESSAGE = 'Sem conexão com o ATRIUM. Confira sua internet e tente de novo.';

  /**
   * Sem alcançar o servidor, o navegador recusa o pedido com um texto em inglês, que as telas repetiam. A falha
   * continua sendo `TypeError`, para quem separa falha de rede dos demais erros.
   */
  async function reach(url, options) {
    try {
      return await fetch(resolveApiUrl(url), options);
    } catch (cause) {
      throw cause instanceof TypeError ? new TypeError(CONNECTION_FAILURE_MESSAGE, { cause }) : cause;
    }
  }

  const AUTH_SYNC_STORAGE_KEY = 'atrium:auth-event';
  const AUTH_SYNC_CHANNEL = 'atrium-auth';
  const authTabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let authBroadcastChannel = null;
  let authSyncBound = false;
  let lastHandledAuthEventNonce = '';

  function broadcastAuthEvent(type) {
    const payload = {
      type,
      ts: Date.now(),
      nonce: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      source: authTabId
    };
    try {
      globalThis.localStorage?.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(payload));
    } catch { /* storage restrito ou indisponível */ }
    if (authBroadcastChannel) {
      try { authBroadcastChannel.postMessage(payload); } catch { /* canal fechado ou indisponível */ }
    }
  }

  const AUTH_MODAL_BACKDROP_IDS = [
    'profileSettingsBackdrop',
    'mfaEnrollBackdrop',
    'workspaceFactoryResetBackdrop'
  ];

  function syncAppShellInert() {
    const shell = byId('appShell');
    if (!shell) return;
    const shellVisible = !shell.classList.contains('hidden');
    const hasOpenModal = AUTH_MODAL_BACKDROP_IDS.some(id => {
      const el = byId(id);
      return Boolean(el && !el.classList.contains('hidden'));
    });
    if (shellVisible && hasOpenModal) shell.setAttribute('inert', '');
    else shell.removeAttribute('inert');
  }

  function closeAllAuthModals() {
    try { Auth.closeMfaModal({ force: true }); } catch { /* modal já fechado */ }
    try { Auth.closeWorkspaceFactoryReset(); } catch { /* modal já fechado */ }
    try { Auth.closeProfile({ force: true }); } catch { /* modal já fechado */ }
    byId('appShell')?.removeAttribute('inert');
  }

  /** Avisa a aplicação que a sessão acabou e devolve os minutos de cronômetro que não foram gravados. */
  function announceSessionEnd(eventName) {
    const detail = { unsavedMinutes: 0 };
    window.dispatchEvent(new CustomEvent(eventName, { detail }));
    return Number(detail.unsavedMinutes) || 0;
  }

  function unsavedTimeNotice(minutes) {
    return `O tempo do cronômetro (${minutes} min) não foi salvo. Anote e lance na tarefa depois de entrar.`;
  }

  /**
   * `flush()` também devolve `false` quando o servidor já concluiu a operação e só falta atualizar
   * a tela. Alteração por gravar é a que difere do último estado confirmado; sem como comparar,
   * vale a cautela.
   */
  function hasUnsavedChanges(store) {
    if (typeof store?.persistenceFingerprint !== 'function' || store.persistedFingerprint == null) return true;
    return store.persistenceFingerprint() !== store.persistedFingerprint;
  }

  /** Fim da sessão, com ou sem perda, na tela de entrada: o aviso pode nascer abaixo da dobra, então a tela rola até ele. */
  function sessionEndFeedback(message, type = 'error') {
    Auth.feedback(message, type);
    byId('authFeedback')?.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
  }

  function handleRemoteAuthEvent(payload) {
    if (!payload || payload.type !== 'logout') return;
    if (payload.source && payload.source === authTabId) return;
    if (payload.nonce && payload.nonce === lastHandledAuthEventNonce) return;
    if (payload.nonce) lastHandledAuthEventNonce = payload.nonce;
    const shellVisible = Boolean(byId('appShell') && !byId('appShell').classList.contains('hidden'));
    const wasActive = state.authenticated || shellVisible;
    clearSessionIdentity();
    try { sessionStorage.clear(); } catch { /* storage indisponível */ }
    if (!wasActive) return;
    closeAllAuthModals();
    try { globalThis.history.replaceState({}, '', '/login'); } catch { /* histórico indisponível */ }
    Auth.show('authLoginForm');
    const unsavedMinutes = announceSessionEnd('keller:logged-out');
    if (unsavedMinutes) sessionEndFeedback(`Sessão encerrada em outra aba. ${unsavedTimeNotice(unsavedMinutes)}`);
    else sessionEndFeedback('Sessão encerrada em outra aba.', 'info');
  }

  function bindCrossTabAuthSync() {
    if (authSyncBound) return;
    authSyncBound = true;
    window.addEventListener('storage', event => {
      if (event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) return;
      try {
        handleRemoteAuthEvent(JSON.parse(event.newValue));
      } catch { /* payload inválido */ }
    });
    if (typeof globalThis.BroadcastChannel === 'function') {
      try {
        authBroadcastChannel = new globalThis.BroadcastChannel(AUTH_SYNC_CHANNEL);
        authBroadcastChannel.addEventListener('message', event => handleRemoteAuthEvent(event.data));
      } catch {
        authBroadcastChannel = null;
      }
    }
  }

  /** A escolha do onboarding é a autoridade: sem monitoramento automático, não há busca de primeiro acesso. */
  function initialSyncAllowedFor(user) {
    return user?.judicialMonitoringEnabled === true;
  }

  function queueInitialSyncFor(user) {
    if (!initialSyncAllowedFor(user)) {
      sessionStorage.removeItem('atrium_initial_sync_pending');
      return false;
    }
    sessionStorage.setItem('atrium_initial_sync_pending', 'true');
    return true;
  }

  const Auth = {
    get authenticated() { return state.authenticated; },
    get csrfToken() { return state.csrfToken; },
    get currentUser() { return state.user || state.pendingUser; },
    get currentWorkspace() { return state.workspace ? Object.freeze({ ...state.workspace }) : null; },
    get trustedDevice() { return Boolean(state.trustedDevice); },
    async init() {
      this.bind();
      try {
        const status = await request('/api/auth/status');
        state.configured = status.configured;
        state.workspaceRegistrationEnabled = status.workspaceRegistrationEnabled !== false;
        state.setupMfaRequired = Boolean(status.setupMfaRequired);
        byId('authTabRegister')?.classList.toggle('hidden', !state.workspaceRegistrationEnabled);
        byId('skipMfaButton')?.classList.toggle('hidden', state.setupMfaRequired);
        const rawResetToken = new URLSearchParams(globalThis.location.search).get('reset')
          || new URLSearchParams(String(globalThis.location.hash || '').replace(/^#/, '')).get('reset');
        if (rawResetToken) {
          state.resetToken = rawResetToken;
          const cleanResetUrl = new URL(globalThis.location.href);
          cleanResetUrl.searchParams.delete('reset');
          cleanResetUrl.hash = '';
          globalThis.history.replaceState({}, '', cleanResetUrl);
          this.show('authResetForm');
          this.feedback('Informe sua nova senha para concluir a recuperação.', 'info');
          byId('authResetForm').elements.password.focus();
          return;
        }
        if (status.authenticated) {
          try { validateSessionIdentity(status, status.user); }
          catch (error) {
            clearSessionIdentity();
            this.show('authLoginForm'); this.feedback(error.message, 'error');
            return;
          }
          state.csrfToken = status.csrfToken; state.trustedDevice = Boolean(status.trustedDevice); state.user = status.user; state.workspace = status.workspace;
          this.enter(status.user);
        } else {
          state.workspace = null;
          const pathname = String(globalThis.location.pathname || '').toLowerCase();
          const urlParams = new URLSearchParams(globalThis.location.search);
          const hash = String(globalThis.location.hash || '').toLowerCase();
          const isDiscoverRoute = pathname.includes('/discover') || pathname.includes('/landing') || urlParams.has('discover') || hash.includes('discover');
          const landing = byId('landingPage');
          if (isDiscoverRoute && landing && status.configured) {
            landing.classList.remove('hidden');
            byId('authGate')?.classList.add('hidden');
            byId('appShell')?.classList.add('hidden');
            this.prepareSteps(status.configured ? 'authLoginForm' : 'authSetupForm');
          } else {
            if (landing) landing.classList.add('hidden');
            this.show(status.configured ? (urlParams.get('auth') === 'register' || hash.includes('register') ? 'authRegisterForm' : 'authLoginForm') : 'authSetupForm');
          }
        }
      } catch (error) {
        clearSessionIdentity();
        this.show('authLoading'); this.feedback(error.message || 'Não foi possível validar a proteção.', 'error');
      }
    },
    bind() {
      bindCrossTabAuthSync();
      byId('authSetupForm').addEventListener('submit', event => this.setup(event));
      const setupOab = byId('authSetupForm')?.elements?.oab;
      const setupOabUf = byId('authSetupForm')?.elements?.oabUf;
      const setupMonitoringToggle = byId('authSetupForm')?.elements?.enableMonitoring;
      const setupMonitoringContinue = byId('authMonitoringContinue');
      const setupMonitoringDecisionHint = byId('authMonitoringDecisionHint');
      byId('authSetupNext').addEventListener('click', () => {
        const form = byId('authSetupForm');
        if (!form.reportValidity()) return;
        if (form.elements.password.value !== form.elements.confirmPassword.value) return this.feedback('As senhas não coincidem.', 'error');
        this.feedback('');
        byId('authIdentityStep').hidden = true;
        byId('authMonitoringStep').hidden = false;
        setupOab.focus();
      });
      byId('authSetupBack').addEventListener('click', () => {
        byId('authMonitoringStep').hidden = true;
        byId('authIdentityStep').hidden = false;
        byId('authSetupForm').elements.displayName.focus();
      });
      const updateMonitoringChoice = () => {
        const hasOab = Boolean(setupOab.value.trim());
        const hasUf = Boolean(setupOabUf.value);
        const ready = hasOab && hasUf;
        byId('authMonitoringChoice').hidden = !ready;
        if (!ready) setupMonitoringToggle.checked = false;
        const monitoringEnabled = ready && setupMonitoringToggle.checked;
        setupMonitoringContinue.textContent = monitoringEnabled
          ? 'Ativar monitoramento e continuar'
          : 'Continuar sem monitoramento';
        setupMonitoringDecisionHint.textContent = hasOab !== hasUf
          ? 'Complete o número e a UF da OAB ou limpe os campos para continuar sem monitoramento.'
          : monitoringEnabled
            ? 'A primeira busca começa automaticamente depois que você entrar.'
            : ready
              ? 'Sua OAB será salva, mas nenhuma busca automática será iniciada.'
              : 'Você poderá ativar o monitoramento depois em Fontes monitoradas.';
      };
      setupOab.addEventListener('input', updateMonitoringChoice);
      setupOabUf.addEventListener('change', updateMonitoringChoice);
      setupMonitoringToggle.addEventListener('change', updateMonitoringChoice);
      updateMonitoringChoice();
      byId('authTotpSetupForm').addEventListener('submit', event => this.verifySetup(event));
      byId('authLoginForm').addEventListener('submit', event => this.login(event));
      byId('authRegisterForm')?.addEventListener('submit', event => this.register(event));
      byId('authRegisterBack')?.addEventListener('click', () => {
        if (!registrationInFlight) this.showRegistrationStep(Math.max(0, registrationStep - 1));
      });
      byId('authRegisterForm')?.addEventListener('input', event => {
        if (registrationInFlight) return;
        byId('authRegisterForm').elements.confirmPassword.setCustomValidity('');
        if (event.target?.name === 'email') this.toggleRegisterDuplicate(false);
        if (event.target?.name === 'password') this.updateRegisterPasswordRules();
      });
      this.updateRegisterPasswordRules();
      byId('authGate')?.addEventListener('click', event => {
        if (!registrationInFlight) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
      byId('authGate')?.addEventListener('submit', event => {
        if (!registrationInFlight) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
      const setTabActive = (activeTabId) => {
        ['authTabLogin', 'authTabRegister'].forEach(tabId => {
          const tab = byId(tabId);
          if (!tab) return;
          const isActive = tabId === activeTabId;
          tab.classList.toggle('active', isActive);
          tab.setAttribute('aria-selected', String(isActive));
        });
      };

      byId('authTabLogin')?.addEventListener('click', () => {
        setTabActive('authTabLogin');
        this.show('authLoginForm');
      });
      byId('authTabRegister')?.addEventListener('click', () => {
        if (!state.workspaceRegistrationEnabled) return;
        setTabActive('authTabRegister');
        this.show('authRegisterForm');
      });
      byId('authBackToLoginLink')?.addEventListener('click', (event) => {
        event.preventDefault();
        byId('authTabLogin')?.click();
      });
      byId('authForgotPassLink')?.addEventListener('click', (event) => {
        event.preventDefault();
        this.feedback('');
        this.show('authForgotForm');
        byId('authForgotForm').elements.identifier.focus();
      });
      byId('authRegisterDuplicateLogin')?.addEventListener('click', () => {
        const email = byId('authRegisterForm').elements.email.value.trim();
        this.toggleRegisterDuplicate(false);
        byId('authTabLogin')?.click();
        const username = byId('authLoginForm')?.elements.username;
        if (username && email) { username.value = email; byId('authLoginForm').elements.password.focus(); }
      });
      byId('authRegisterDuplicateReset')?.addEventListener('click', () => {
        const email = byId('authRegisterForm').elements.email.value.trim();
        this.toggleRegisterDuplicate(false);
        this.feedback('');
        this.show('authForgotForm');
        const identifier = byId('authForgotForm').elements.identifier;
        if (email) identifier.value = email;
        identifier.focus();
      });
      byId('authActivateAccountLink')?.addEventListener('click', () => {
        this.feedback('');
        this.show('authActivateForm');
        byId('authActivateForm')?.elements.setupToken?.focus();
      });
      byId('authActivateBackBtn')?.addEventListener('click', () => {
        this.feedback('');
        this.show('authLoginForm');
        byId('authLoginForm').elements.username.focus();
      });
      byId('authActivateForm')?.addEventListener('submit', async event => {
        event.preventDefault();
        this.feedback('');
        const form = new FormData(event.currentTarget);
        try {
          const result = await request('/api/auth/register/verify', {
            method: 'POST',
            body: { setupToken: String(form.get('setupToken') || '').trim(), code: String(form.get('code') || '').trim() }
          });
          event.currentTarget.reset();
          this.show('authLoginForm');
          this.feedback(result.message || 'Conta ativa. Entre com seu usuário e senha.', result.status === 'pending_approval' ? 'info' : 'success');
          byId('authLoginForm').elements.username.focus();
        } catch (error) {
          this.feedback(error.message || 'Não foi possível ativar a conta.', 'error');
        }
      });
      byId('authForgotForm')?.addEventListener('submit', event => this.requestPasswordReset(event));
      byId('authResetForm')?.addEventListener('submit', event => this.completePasswordReset(event));
      byId('authForgotBackBtn')?.addEventListener('click', () => {
        this.feedback('');
        this.show('authLoginForm');
        byId('authLoginForm').elements.username.focus();
      });
      byId('authResetBackBtn')?.addEventListener('click', () => {
        state.resetToken = null;
        this.feedback('');
        this.show('authForgotForm');
        byId('authForgotForm').elements.identifier.focus();
      });
      // "Novo escritório" leva à aba de cadastro na primeira etapa.
      byId('skipMfaButton')?.addEventListener('click', async () => {
        this.feedback('');
        try {
          if (state.workspaceSetupToken) {
            const result = await request('/api/auth/workspaces/register/verify', { method: 'POST', body: { setupToken: state.workspaceSetupToken, skipMfa: true } });
            state.workspaceSetupToken = null;
            queueInitialSyncFor(result.user);
            sessionStorage.setItem('atrium_pending_product_tour', 'true');
            completeWorkspaceSession(result);
            return;
          }
          if (state.setupToken) {
            const result = await request('/api/auth/setup/verify', { method: 'POST', body: { setupToken: state.setupToken, skipMfa: true } });
            state.setupToken = null;
            queueInitialSyncFor(result.user);
            await completeSetupSession(result);
            return;
          }
        } catch (error) { clearSessionIdentity(); this.feedback(error.message, 'error'); }
      });
      byId('copyRecoveryCodes').addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(byId('authRecoveryCodes').textContent); this.feedback('Códigos copiados. Guarde-os fora deste computador.', 'success'); }
        catch { this.feedback('Não foi possível copiar automaticamente. Selecione e copie os códigos.', 'error'); }
      });
      byId('finishRecovery').addEventListener('click', async () => {
        const button = byId('finishRecovery');
        if (button.disabled) return;
        button.disabled = true;
        try {
          if (pendingSetupSession) {
            const user = await refreshSessionWorkspace(pendingSetupSession.user);
            state.csrfToken = pendingSetupSession.csrfToken;
            state.pendingUser = user;
            pendingSetupSession = null;
          }
          const user = state.pendingUser;
          byId('authRecoveryCodes').textContent = '';
          this.enter(user);
        } catch (error) {
          pendingSetupSession = null;
          clearSessionIdentity();
          byId('authRecoveryCodes').textContent = '';
          this.show('authLoginForm'); this.feedback(error.message, 'error');
        } finally { button.disabled = false; }
      });
      byId('logoutButton')?.addEventListener('click', () => this.logout());
      byId('v2UtilitiesLogout')?.addEventListener('click', () => {
        byId('v2UtilitiesMenu')?.removeAttribute('open');
        this.logout();
      });
      byId('sidebarLogoutButton')?.addEventListener('click', () => {
        document.querySelector('.sidebar')?.classList.remove('open');
        document.documentElement.removeAttribute('data-v2-nav-open');
        this.logout();
      });
      document.addEventListener('click', event => {
        const target = event.target?.closest?.('[data-action="logout"]');
        if (target) {
          event.preventDefault();
          this.logout();
        }
      });
      byId('profileButton')?.addEventListener('click', () => { this.openProfile(); this.refreshMfaStatus(); });
      byId('profileSettingsClose')?.addEventListener('click', () => this.closeProfile());
      byId('profileSettingsCancel')?.addEventListener('click', () => this.closeProfile());
      byId('profileSettingsBackdrop')?.addEventListener('click', event => {
        if (event.target === byId('profileSettingsBackdrop')) this.closeProfile();
      });
      document.addEventListener('keydown', event => {
        if (event.defaultPrevented) return;
        const mfaBackdrop = byId('mfaEnrollBackdrop');
        const mfaOpen = Boolean(mfaBackdrop && !mfaBackdrop.classList.contains('hidden'));
        const profileBackdrop = byId('profileSettingsBackdrop');
        const profileOpen = Boolean(profileBackdrop && !profileBackdrop.classList.contains('hidden'));
        if (event.key === 'Escape') {
          if (mfaOpen) {
            event.preventDefault();
            if (!state.mfaBusy) this.closeMfaModal();
            return;
          }
          if (!profileOpen) return;
          event.preventDefault();
          if (!state.profileBusy) this.closeProfile();
          return;
        }
        if (event.key === 'Tab' && profileOpen && !mfaOpen) {
          const modal = profileBackdrop.querySelector('.profile-settings-modal') || profileBackdrop;
          const focusableSelector = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
          const focusable = [...modal.querySelectorAll(focusableSelector)]
            .filter(element => element.getClientRects().length > 0);
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable.at(-1);
          if (!focusable.includes(document.activeElement)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }
      });
      byId('profileSettingsForm')?.addEventListener('submit', event => this.saveProfile(event));
      byId('profilePhotoInput')?.addEventListener('change', event => this.readProfilePhoto(event));
      byId('profilePhotoRemove')?.addEventListener('click', () => {
        state.profileAvatarDraft = '';
        this.renderProfileAvatar('', byId('profileSettingsPreviewImage'), byId('profileSettingsPreviewInitials'));
      });
      byId('btnProfileReset')?.addEventListener('click', () => this.resetProfile());
      byId('btnProfilePasswordChange')?.addEventListener('click', () => this.changePassword());
      byId('btnProfileMfaEnable')?.addEventListener('click', () => this.openMfaEnroll());
      byId('btnProfileMfaDisable')?.addEventListener('click', () => this.openMfaDisable());
      byId('mfaEnrollClose')?.addEventListener('click', () => this.closeMfaModal());
      byId('mfaEnrollCancel')?.addEventListener('click', () => this.closeMfaModal());
      byId('mfaEnrollBackdrop')?.addEventListener('click', event => {
        if (event.target === byId('mfaEnrollBackdrop')) this.closeMfaModal();
      });
      byId('mfaEnrollConfirm')?.addEventListener('click', () => this.confirmMfaModal());
      byId('btnProfileDelete')?.addEventListener('click', () => this.deleteProfile());
      byId('btnWorkspaceFactoryReset')?.addEventListener('click', () => this.openWorkspaceFactoryReset());
      byId('workspaceFactoryResetClose')?.addEventListener('click', () => this.closeWorkspaceFactoryReset());
      byId('workspaceFactoryResetCancel')?.addEventListener('click', () => this.closeWorkspaceFactoryReset());
      byId('workspaceFactoryResetBackdrop')?.addEventListener('click', event => {
        if (event.target === byId('workspaceFactoryResetBackdrop')) this.closeWorkspaceFactoryReset();
      });
      byId('workspaceFactoryResetToken')?.addEventListener('input', () => this.updateWorkspaceFactoryResetSubmit());
      byId('workspaceFactoryResetPassword')?.addEventListener('input', () => this.updateWorkspaceFactoryResetSubmit());
      byId('workspaceFactoryResetForm')?.addEventListener('submit', event => this.submitWorkspaceFactoryReset(event));
    },
    show(id) {
      if (registrationInFlight) return;
      document.querySelectorAll('.auth-step').forEach(element => element.classList.toggle('active', element.id === id));
      const standalone = ['authLoading', 'authSetupForm', 'authTotpSetupForm', 'authRecoveryStep', 'authForgotForm', 'authResetForm'].includes(id);
      const tabs = byId('authTabs');
      if (tabs) {
        tabs.classList.toggle('hidden', standalone);
      }
      const footer = byId('authCardFooter');
      if (footer) {
        footer.classList.toggle('hidden', standalone);
      }
      byId('authTabLogin')?.classList.toggle('active', id === 'authLoginForm');
      byId('authTabLogin')?.setAttribute('aria-selected', String(id === 'authLoginForm'));
      byId('authTabRegister')?.classList.toggle('active', id === 'authRegisterForm');
      byId('authTabRegister')?.setAttribute('aria-selected', String(id === 'authRegisterForm'));
      const landing = byId('landingPage');
      if (landing) landing.classList.add('hidden');
      byId('authGate').classList.remove('hidden'); byId('appShell').classList.add('hidden');
      state.authenticated = false;
    },
    prepareSteps(id) {
      if (registrationInFlight) return;
      document.querySelectorAll('.auth-step').forEach(element => element.classList.toggle('active', element.id === id));
      const standalone = ['authLoading', 'authSetupForm', 'authTotpSetupForm', 'authRecoveryStep', 'authForgotForm', 'authResetForm'].includes(id);
      const tabs = byId('authTabs');
      if (tabs) {
        tabs.classList.toggle('hidden', standalone);
      }
      byId('authTabLogin')?.classList.toggle('active', id === 'authLoginForm');
      byId('authTabLogin')?.setAttribute('aria-selected', String(id === 'authLoginForm'));
      byId('authTabRegister')?.classList.toggle('active', id === 'authRegisterForm');
      byId('authTabRegister')?.setAttribute('aria-selected', String(id === 'authRegisterForm'));
    },
    showLanding() {
      if (registrationInFlight) return;
      const landing = byId('landingPage');
      if (landing) {
        document.documentElement.dataset.route = 'discover';
        if (globalThis.history?.pushState) {
          globalThis.history.pushState(null, '', '/discover');
        }
        landing.classList.remove('hidden');
        byId('authGate')?.classList.add('hidden');
        byId('appShell')?.classList.add('hidden');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        this.show('authLoginForm');
      }
    },
    showLogin() {
      if (registrationInFlight) return;
      document.documentElement.dataset.route = 'app';
      if (globalThis.history?.pushState) {
        globalThis.history.pushState(null, '', '/');
      }
      this.show('authLoginForm');
    },
    showRegister() {
      if (registrationInFlight) return;
      document.documentElement.dataset.route = 'app';
      if (globalThis.history?.pushState) {
        globalThis.history.pushState(null, '', '/?auth=register');
      }
      this.show('authRegisterForm');
    },

    async requestPasswordReset(event) {
      event.preventDefault();
      this.feedback('');
      const formElement = event.currentTarget;
      const form = new FormData(formElement);
      this.busy(formElement, true);
      this.feedback('Solicitando link seguro…', 'info');
      try {
        const result = await request('/api/auth/password/forgot', { method: 'POST', body: { identifier: form.get('identifier') } });
        this.feedback(result.message || 'Verifique seu e-mail para continuar a redefinição.', 'success');
      } catch (error) {
        this.feedback(error.message, 'error');
      } finally {
        this.busy(formElement, false);
      }
    },
    async completePasswordReset(event) {
      event.preventDefault();
      const formElement = event.currentTarget;
      const form = new FormData(formElement);
      if (form.get('password') !== form.get('confirmPassword')) return this.feedback('As senhas não coincidem.', 'error');
      if (!state.resetToken) {
        this.show('authForgotForm');
        return this.feedback('Solicite um novo link de redefinição de senha.', 'error');
      }
      this.busy(formElement, true);
      try {
        const result = await request('/api/auth/password/reset', { method: 'POST', body: { token: state.resetToken, password: form.get('password') } });
        state.resetToken = null;
        formElement.reset();
        this.show('authLoginForm');
        this.feedback(result.message || 'Senha redefinida com sucesso. Entre com a nova senha.', 'success');
        byId('authLoginForm').elements.username.focus();
      } catch (error) {
        this.feedback(error.message, 'error');
      } finally {
        this.busy(formElement, false);
      }
    },
    async changePassword() {
      const currentPassword = byId('profileCurrentPassword')?.value || '';
      const newPassword = byId('profileNewPassword')?.value || '';
      const confirmation = byId('profileNewPasswordConfirm')?.value || '';
      const code = byId('profilePasswordCode')?.value || '';
      if (!currentPassword) return this.profilePasswordFeedback('Informe sua senha atual para confirmar a alteração.', 'error');
      if (newPassword.length < 10 || newPassword.length > 128) return this.profilePasswordFeedback('A nova senha deve ter entre 10 e 128 caracteres.', 'error');
      if (newPassword !== confirmation) return this.profilePasswordFeedback('A confirmação da nova senha não confere.', 'error');
      if (newPassword === currentPassword) return this.profilePasswordFeedback('A nova senha deve ser diferente da senha atual.', 'error');
      const button = byId('btnProfilePasswordChange');
      if (button) button.disabled = true;
      state.profileBusy = true;
      this.profilePasswordFeedback('Atualizando senha…');
      try {
        const response = await this.secureFetch('/api/auth/password/change', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ currentPassword, newPassword, code })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.message || 'Não foi possível alterar a senha.');
        if (payload.csrfToken) state.csrfToken = payload.csrfToken;
        state.trustedDevice = false;
        if (payload.user) this.applyProfile(payload.user);
        ['profileCurrentPassword', 'profileNewPassword', 'profileNewPasswordConfirm', 'profilePasswordCode'].forEach(id => {
          const input = byId(id);
          if (input) input.value = '';
        });
        this.profilePasswordFeedback('Senha alterada. As demais sessões e navegadores confiáveis foram desconectados.', 'success');
      } catch (error) {
        this.profilePasswordFeedback(error.message, 'error');
      } finally {
        state.profileBusy = false;
        if (button) button.disabled = false;
      }
    },
    profilePasswordFeedback(message, type = '') {
      const element = byId('profilePasswordFeedback');
      if (!element) return;
      element.textContent = message || '';
      element.className = `profile-settings-feedback ${message ? '' : 'hidden'} ${type}`.trim();
    },
    async refreshMfaStatus() {
      const status = byId('profileMfaStatus');
      if (!status) return;
      try {
        const response = await this.secureFetch('/api/auth/mfa/status', { headers: { Accept: 'application/json' } });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.message || 'Não foi possível verificar o 2FA.');
        const enabled = payload.mfaEnabled === true;
        status.textContent = enabled ? 'Ativa nesta conta.' : 'Inativa. Ative para exigir o código do autenticador no login.';
        byId('btnProfileMfaEnable')?.classList.toggle('hidden', enabled);
        byId('btnProfileMfaDisable')?.classList.toggle('hidden', !enabled);
      } catch {
        status.textContent = 'Não foi possível verificar o 2FA agora.';
      }
    },
    mfaFeedback(message, type = '') {
      const element = byId('mfaEnrollFeedback');
      if (!element) return;
      element.textContent = message || '';
      element.className = `profile-settings-feedback ${message ? '' : 'hidden'} ${type}`.trim();
    },
    async openMfaEnroll() {
      this.mfaMode = 'enable';
      this.mfaFeedback('');
      byId('mfaRecoveryBox')?.classList.add('hidden');
      byId('mfaEnrollQr')?.removeAttribute('src');
      const secret = byId('mfaEnrollSecret');
      if (secret) secret.textContent = '';
      const confirm = byId('mfaEnrollConfirm');
      if (confirm) confirm.textContent = 'Confirmar e ativar';
      try {
        const response = await this.secureFetch('/api/auth/mfa/enroll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: '{}'
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.message || 'Não foi possível iniciar a ativação do 2FA.');
        const qr = byId('mfaEnrollQr');
        if (qr && payload.qrCode) qr.src = payload.qrCode;
        if (secret) secret.textContent = payload.manualSecret || '';
        byId('mfaEnrollBackdrop')?.classList.remove('hidden');
        syncAppShellInert();
        byId('mfaEnrollPassword')?.focus();
      } catch (error) {
        this.mfaFeedback(error.message, 'error');
      }
    },
    openMfaDisable() {
      this.mfaMode = 'disable';
      this.mfaFeedback('');
      byId('mfaRecoveryBox')?.classList.add('hidden');
      byId('mfaEnrollQr')?.removeAttribute('src');
      const secret = byId('mfaEnrollSecret');
      if (secret) secret.textContent = '';
      const confirm = byId('mfaEnrollConfirm');
      if (confirm) confirm.textContent = 'Confirmar e desativar';
      byId('mfaEnrollBackdrop')?.classList.remove('hidden');
      syncAppShellInert();
      byId('mfaEnrollPassword')?.focus();
    },
    closeMfaModal({ force = false } = {}) {
      if (!force && state.mfaBusy) return;
      byId('mfaEnrollBackdrop')?.classList.add('hidden');
      ['mfaEnrollPassword', 'mfaEnrollCode'].forEach(id => {
        const input = byId(id);
        if (input) input.value = '';
      });
      syncAppShellInert();
    },
    async confirmMfaModal() {
      if (this.mfaMode === 'done') {
        this.closeMfaModal({ force: true });
        this.mfaMode = 'enable';
        return;
      }
      const password = byId('mfaEnrollPassword')?.value || '';
      const code = byId('mfaEnrollCode')?.value || '';
      if (!password) return this.mfaFeedback('Informe sua senha para confirmar.', 'error');
      const button = byId('mfaEnrollConfirm');
      if (button) button.disabled = true;
      state.mfaBusy = true;
      this.mfaFeedback('Confirmando…');
      try {
        const enabling = this.mfaMode !== 'disable';
        const response = await this.secureFetch(enabling ? '/api/auth/mfa/enable' : '/api/auth/mfa/disable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ password, code })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.message || 'Não foi possível concluir agora.');
        if (payload.csrfToken) state.csrfToken = payload.csrfToken;
        if (enabling && Array.isArray(payload.recoveryCodes)) {
          const list = byId('mfaRecoveryList');
          if (list) {
            list.innerHTML = payload.recoveryCodes
              .map(value => `<code>${String(value).replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[character]))}</code>`)
              .join('');
          }
          byId('mfaRecoveryBox')?.classList.remove('hidden');
          this.mfaFeedback('Proteção ativada. Guarde os códigos de recuperação.', 'success');
          if (button) button.textContent = 'Concluir';
          this.mfaMode = 'done';
          this.refreshMfaStatus();
          return;
        }
        this.mfaFeedback(enabling ? 'Proteção ativada.' : 'Proteção desativada.', 'success');
        this.closeMfaModal({ force: true });
        this.refreshMfaStatus();
      } catch (error) {
        this.mfaFeedback(error.message, 'error');
      } finally {
        state.mfaBusy = false;
        if (button) button.disabled = false;
      }
    },
    showRegistrationStep(step, focus = true) {
      if (registrationInFlight) return;
      registrationStep = step;
      const form = byId('authRegisterForm');
      form.querySelectorAll('[data-register-step]').forEach(element => {
        element.hidden = Number(element.dataset.registerStep) !== step;
      });
      form.querySelectorAll('.auth-register-progress li').forEach((element, index) => {
        if (index === step) element.setAttribute('aria-current', 'step');
        else element.removeAttribute('aria-current');
      });
      byId('authRegisterBack').hidden = step === 0;
      byId('authRegisterNext').textContent = step === LAST_REGISTER_STEP ? 'Criar escritório' : 'Continuar';
      if (focus) {
        const panel = form.querySelector(`[data-register-step="${step}"]`);
        (panel.querySelector('[aria-checked="true"]') || panel.querySelector('input, select, button'))?.focus();
      }
    },
    // Mesma regra do servidor (lib/security.mjs, validatePassword): 10 a 128 caracteres e
    // ao menos três grupos entre minúsculas, maiúsculas, números e símbolos. O servidor
    // continua sendo a autoridade; aqui a regra só aparece antes do erro.
    toggleRegisterDuplicate(visible) {
      const box = byId('authRegisterDuplicate');
      if (box) box.hidden = !visible;
    },
    updateRegisterPasswordRules() {
      const form = byId('authRegisterForm');
      const password = form?.elements.password;
      if (!password) return;
      const value = password.value;
      const lengthOk = value.length >= 10 && value.length <= 128;
      const groups = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(expression => expression.test(value)).length;
      const groupsOk = groups >= 3;
      form.querySelector('[data-password-rule="length"]')?.setAttribute('data-met', String(lengthOk));
      form.querySelector('[data-password-rule="groups"]')?.setAttribute('data-met', String(groupsOk));
      password.setCustomValidity(!value || (lengthOk && groupsOk) ? '' : (!lengthOk ? 'A senha deve ter entre 10 e 128 caracteres.' : 'Combine ao menos três grupos: minúsculas, maiúsculas, números e símbolos.'));
    },
    validateRegistration(allSteps = false) {
      const form = byId('authRegisterForm');
      this.updateRegisterPasswordRules();
      const confirmation = form.elements.confirmPassword;
      confirmation.setCustomValidity(form.elements.password.value !== confirmation.value ? 'As senhas não coincidem.' : '');
      const fields = allSteps ? [...form.elements] : [...form.querySelector(`[data-register-step="${registrationStep}"]`).querySelectorAll('input, select')];
      const invalid = fields.find(element => element.willValidate && !element.validity.valid);
      if (!invalid) return true;
      this.showRegistrationStep(Number(invalid.closest('[data-register-step]').dataset.registerStep), false);
      this.feedback(invalid.validationMessage, 'error');
      invalid.focus();
      invalid.reportValidity();
      return false;
    },
    registrationBusy(active) {
      registrationInFlight = active;
      byId('authRegisterForm').setAttribute('aria-busy', String(active));
      if (active) {
        registrationLocks = [...byId('authGate').querySelectorAll('input, select, button')].map(element => [element, element.disabled]);
        registrationLocks.forEach(([element]) => { element.disabled = true; });
        byId('authGate').querySelectorAll('a').forEach(element => element.setAttribute('aria-disabled', 'true'));
      } else {
        registrationLocks.forEach(([element, disabled]) => { element.disabled = disabled; });
        registrationLocks = [];
        byId('authGate').querySelectorAll('a').forEach(element => element.removeAttribute('aria-disabled'));
      }
    },
    async register(event) {
      event.preventDefault();
      if (registrationInFlight) return;
      const formElement = byId('authRegisterForm');
      if (!formElement.classList.contains('active')) return;
      this.feedback('');
      this.toggleRegisterDuplicate(false);
      if (!this.validateRegistration(registrationStep >= 1)) return;
      if (registrationStep < LAST_REGISTER_STEP) {
        this.showRegistrationStep(registrationStep + 1);
        return;
      }
      const form = new FormData(formElement);
      const focusTarget = document.activeElement;
      const submittedStep = registrationStep;
      let failed = false;
      this.registrationBusy(true);
      try {
        const result = await request('/api/auth/workspaces/register', {
          method: 'POST',
          body: {
            workspaceName: form.get('workspaceName'),
            displayName: form.get('displayName'),
            email: form.get('email'),
            ...(form.get('username') ? { username: form.get('username') } : {}),
            password: form.get('password'),
            oab: form.get('oab') || '',
            oabUf: form.get('oabUf') || '',
            enableMonitoring: form.get('enableMonitoring') === 'on' || form.get('enableMonitoring') === 'true'
          }
        });
        // A proteção em duas etapas é opcional e fica para depois, em Configurações:
        // o cadastro termina aqui e o escritório entra direto.
        const created = await request('/api/auth/workspaces/register/verify', { method: 'POST', body: { setupToken: result.setupToken, skipMfa: true } });
        formElement.reset();
        formElement.elements.confirmPassword.setCustomValidity('');
        this.registrationBusy(false);
        this.showRegistrationStep(0, false);
        queueInitialSyncFor(created.user);
        sessionStorage.setItem('atrium_pending_product_tour', 'true');
        completeWorkspaceSession(created);
      } catch (error) {
        failed = true;
        this.feedback(error.message, 'error');
        this.toggleRegisterDuplicate(Number(error?.statusCode) === 409);
      } finally {
        if (registrationInFlight) this.registrationBusy(false);
        if (failed && byId('authRegisterForm') === formElement && formElement.classList.contains('active') && registrationStep === submittedStep && formElement.querySelector(`[data-register-step="${submittedStep}"]`)?.getClientRects().length && formElement.contains(focusTarget) && !focusTarget.disabled && focusTarget.getClientRects().length) {
          focusTarget.focus();
        }
      }
    },
    async setup(event) {
      event.preventDefault(); this.feedback('');
      const formElement = event.currentTarget;
      const form = new FormData(formElement);
      if (form.get('password') !== form.get('confirmPassword')) return this.feedback('As senhas não coincidem.', 'error');
      if (!byId('authIdentityStep').hidden) { byId('authSetupNext').click(); return; }
      const hasOab = Boolean(String(form.get('oab') || '').trim());
      const hasOabUf = Boolean(form.get('oabUf'));
      if (hasOab !== hasOabUf) return this.feedback('Complete o número e a UF da OAB ou limpe os dois campos para continuar sem monitoramento.', 'error');
      const monitor = form.get('enableMonitoring') === 'on';
      if (monitor && (!String(form.get('oab') || '').trim() || !form.get('oabUf'))) return this.feedback('Informe a OAB e a UF para ativar o monitoramento.', 'error');
      this.busy(formElement, true);
      try {
        const result = await request('/api/auth/setup', { method: 'POST', body: {
          username: form.get('username'),
          workspaceName: form.get('workspaceName'),
          displayName: form.get('displayName'),
          email: form.get('email'),
          oab: form.get('oab'),
          oabUf: form.get('oabUf'),
          enableMonitoring: monitor,
          password: form.get('password')
        } });
        state.setupToken = result.setupToken; byId('authQrCode').src = result.qrCode; byId('authManualSecret').textContent = result.manualSecret;
        formElement.reset(); this.show('authTotpSetupForm'); byId('authTotpSetupForm').elements.code.focus();
      } catch (error) { this.feedback(error.message, 'error'); }
      finally { this.busy(formElement, false); }
    },
    async verifySetup(event) {
      event.preventDefault(); this.feedback(''); const formElement = event.currentTarget; const form = new FormData(formElement); this.busy(formElement, true);
      try {
        if (state.workspaceSetupToken) {
          const result = await request('/api/auth/workspaces/register/verify', { method: 'POST', body: { setupToken: state.workspaceSetupToken, code: form.get('code') } });
          state.workspaceSetupToken = null;
          queueInitialSyncFor(result.user);
          localStorage.setItem('atrium_tour_seen', 'true');
          if (!result.recoveryCodes?.length) sessionStorage.setItem('atrium_pending_a1_onboarding', 'true');
          completeWorkspaceSession(result);
          return;
        }
        const result = await request('/api/auth/setup/verify', { method: 'POST', body: { setupToken: state.setupToken, code: form.get('code') } });
        state.setupToken = null;
        queueInitialSyncFor(result.user);
        sessionStorage.setItem('atrium_pending_product_tour', 'true');
        await completeSetupSession(result);
      } catch (error) { clearSessionIdentity(); this.feedback(error.message, 'error'); }
      finally { this.busy(formElement, false); }
    },
    async login(event) {
      event.preventDefault(); this.feedback(''); const formElement = event.currentTarget; const form = new FormData(formElement); this.busy(formElement, true);
      try {
        clearSessionIdentity();
        const result = await request('/api/auth/login', { method: 'POST', body: Object.fromEntries(form.entries()) });
        const user = await refreshSessionWorkspace(result.user);
        pendingSetupSession = null;
        state.csrfToken = result.csrfToken; state.trustedDevice = Boolean(result.trustedDevice); formElement.reset(); this.enter(user);
      } catch (error) {
        clearSessionIdentity();
        this.show('authLoginForm'); this.feedback(error.message, 'error');
      }
      finally { this.busy(formElement, false); }
    },
    enter(user) {
      try { validateSessionIdentity({ authenticated: true, user, workspace: state.workspace }, user); }
      catch (error) { clearSessionIdentity(); this.show('authLoginForm'); throw error; }
      const sessionKey = JSON.stringify([user?.workspaceId, user?.id || user?.username, user?.role]);
      if (runtimeSessionKey !== null && runtimeSessionKey !== sessionKey) {
        this.show('authLoading');
        globalThis.location.reload();
        return;
      }
      runtimeSessionKey = sessionKey;
      state.authenticated = true; state.pendingUser = null; state.user = user;
      this.prepareSteps('authLoginForm');
      byId('authGate').classList.add('hidden');
      const landing = byId('landingPage');
      if (landing) landing.classList.add('hidden');
      byId('appShell').classList.remove('hidden');
      byId('appShell').removeAttribute('inert');
      syncAppShellInert();
      this.feedback('');
      this.applyProfile(user);
      window.dispatchEvent(new CustomEvent('keller:authenticated', { detail: user }));
    },
    applyProfile(user) {
      if (!user) return;
      state.user = { ...(state.user || {}), ...user };
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.dataset.officeRole = String(state.user.officeRoleId || '');
      }
      // Chip compacto: primeiro nome + papel curto (nome longo sempre truncava
      // no topbar). Identidade completa no tooltip e no modal de perfil.
      const displayName = user.displayName || user.username || 'Usuário';
      const firstName = String(displayName).trim().split(/\s+/)[0] || 'Usuário';
      const fullRole = ({ master_admin: 'Advogado(a) Titular', admin: 'Administrador(a)', collaborator: 'Colaborador(a)' })[user.role] || 'Usuário(a)';
      const shortRole = ({ master_admin: 'Advogado', admin: 'Administrador', collaborator: 'Colaborador' })[user.role] || 'Usuário';
      const strong = document.querySelector('.profile-copy strong');
      if (strong) strong.textContent = firstName;
      const small = document.querySelector('.profile-copy small');
      if (small) small.textContent = shortRole;
      const profileButton = byId('profileButton');
      if (profileButton) {
        profileButton.title = `${displayName} · ${fullRole}`;
        profileButton.setAttribute('title', `Meu perfil: ${displayName}`);
      }
      this.renderProfileAvatar(user.avatar || '', byId('profileAvatarImage'), document.querySelector('.profile-initials'));
    },
    initials(name = state.user?.displayName || state.user?.username || 'AT') {
      return String(name).trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase() || 'AT';
    },
    renderProfileAvatar(source, image, initialsElement) {
      const hasPhoto = /^data:image\/(?:png|jpeg|webp);base64,/i.test(String(source || ''));
      if (image) {
        image.hidden = !hasPhoto;
        if (hasPhoto) image.src = source;
        else image.removeAttribute('src');
      }
      if (initialsElement) {
        initialsElement.hidden = hasPhoto;
        initialsElement.textContent = this.initials();
      }
    },
    openProfile() {
      const user = state.user || {};
      const backdrop = byId('profileSettingsBackdrop');
      const wasClosed = !backdrop || backdrop.classList.contains('hidden');
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (wasClosed && (!active || !backdrop?.contains(active))) {
        state.profileTrigger = active || byId('profileButton');
      }
      byId('profileDisplayName').value = user.displayName || '';
      byId('profileEmail').value = user.email || '';
      byId('profilePhone').value = user.phone || '';
      if (byId('profileEmailCurrentPassword')) byId('profileEmailCurrentPassword').value = '';
      if (byId('profileEmailMfaCode')) byId('profileEmailMfaCode').value = '';
      state.profileAvatarDraft = user.avatar || '';
      this.renderProfileAvatar(state.profileAvatarDraft, byId('profileSettingsPreviewImage'), byId('profileSettingsPreviewInitials'));
      byId('btnWorkspaceFactoryReset')?.classList.toggle('hidden', user.role !== 'master_admin');

      this.secureFetch('/api/user/notification-preferences')
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then(data => {
          const normalizePrefCadence = p => {
            if (!p || !p.enabled || p.cadence === 'DISABLED') return 'DISABLED';
            return ['BULLETINS', 'IMMEDIATE', 'SYNC_DIGEST', 'DAILY'].includes(p.cadence) ? 'BULLETINS' : 'DISABLED';
          };
          if (data && Array.isArray(data.preferences)) {
            for (const p of data.preferences) {
              if (p.event_type === 'PUBLICATION_NEW' && byId('userPrefPublicationCadence')) {
                byId('userPrefPublicationCadence').value = normalizePrefCadence(p);
              }
              if (p.event_type === 'DEADLINE_CRITICAL' && byId('userPrefDeadlineCadence')) {
                byId('userPrefDeadlineCadence').value = normalizePrefCadence(p);
              }
              if (p.event_type === 'HEARING_NEW' && byId('userPrefHearingCadence')) {
                byId('userPrefHearingCadence').value = normalizePrefCadence(p);
              }
            }
          }
        }).catch(error => {
          window.console?.warn?.('Não foi possível carregar as preferências de notificação.', error?.message || error);
        });

      state.profileSnapshot = this.profileFormSnapshot();
      byId('profileSettingsFeedback')?.classList.add('hidden');
      byId('profileSettingsBackdrop')?.classList.remove('hidden');
      syncAppShellInert();
      document.body.classList.add('profile-settings-open');
      queueMicrotask(() => byId('profileDisplayName')?.focus());
    },
    openWorkspaceFactoryReset() {
      if (state.user?.role !== 'master_admin') return;
      byId('workspaceFactoryResetForm')?.reset();
      byId('workspaceFactoryResetFeedback')?.classList.add('hidden');
      this.updateWorkspaceFactoryResetSubmit();
      byId('workspaceFactoryResetBackdrop')?.classList.remove('hidden');
      this.closeProfile({ force: true });
      syncAppShellInert();
      queueMicrotask(() => byId('workspaceFactoryResetPassword')?.focus());
    },
    closeWorkspaceFactoryReset() {
      byId('workspaceFactoryResetBackdrop')?.classList.add('hidden');
      byId('workspaceFactoryResetForm')?.reset();
      this.updateWorkspaceFactoryResetSubmit();
      syncAppShellInert();
    },
    updateWorkspaceFactoryResetSubmit() {
      const confirmed = byId('workspaceFactoryResetToken')?.value === 'ZERAR_ESCRITORIO';
      const hasPassword = Boolean(byId('workspaceFactoryResetPassword')?.value);
      if (byId('workspaceFactoryResetSubmit')) byId('workspaceFactoryResetSubmit').disabled = !(confirmed && hasPassword);
    },
    async submitWorkspaceFactoryReset(event) {
      event.preventDefault();
      if (state.user?.role !== 'master_admin') return;
      const submit = byId('workspaceFactoryResetSubmit');
      const feedback = byId('workspaceFactoryResetFeedback');
      submit.disabled = true;
      if (feedback) { feedback.textContent = 'Redefinindo o escritório com proteção de rollback…'; feedback.classList.remove('hidden'); }
      try {
        const response = await this.secureFetch('/api/admin/workspace/factory-reset', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            workspaceId: state.user.workspaceId,
            password: byId('workspaceFactoryResetPassword')?.value || '',
            code: byId('workspaceFactoryResetCode')?.value || '',
            confirmationToken: byId('workspaceFactoryResetToken')?.value || ''
          })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.message || 'Não foi possível redefinir o escritório.');
        if (feedback) feedback.textContent = 'Escritório redefinido. Recarregando o onboarding inicial…';
        window.setTimeout(() => window.location.reload(), 500);
      } catch (error) {
        if (feedback) feedback.textContent = error.message;
        this.updateWorkspaceFactoryResetSubmit();
      }
    },
    profileFormSnapshot() {
      return JSON.stringify({
        displayName: byId('profileDisplayName')?.value || '',
        email: byId('profileEmail')?.value || '',
        phone: byId('profilePhone')?.value || '',
        avatar: state.profileAvatarDraft || ''
      });
    },
    // Espelha a decisão do backend: trocar ou limpar um e-mail existente exige
    // step-up; nome, telefone e foto continuam sem confirmação adicional.
    profileEmailChanged() {
      const current = String(state.user?.email || '').trim().toLowerCase();
      const next = String(byId('profileEmail')?.value || '').trim().toLowerCase();
      return Boolean(current) && next !== current;
    },
    closeProfile({ force = false } = {}) {
      const backdrop = byId('profileSettingsBackdrop');
      if (!backdrop || backdrop.classList.contains('hidden')) return true;
      if (!force && state.profileBusy) return false;
      if (!force && state.profileSnapshot && this.profileFormSnapshot() !== state.profileSnapshot
        && !window.confirm('Há alterações não salvas no perfil. Deseja realmente fechar?')) return false;
      backdrop.classList.add('hidden');
      document.body.classList.remove('profile-settings-open');
      syncAppShellInert();
      const trigger = state.profileTrigger?.isConnected ? state.profileTrigger : byId('profileButton');
      state.profileTrigger = null;
      trigger?.focus?.();
      return true;
    },
    async readProfilePhoto(event) {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 512 * 1024) {
        return this.profileFeedback('Use uma imagem PNG, JPEG ou WebP de até 512 KB.', 'error');
      }
      const source = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Não foi possível ler a imagem.'));
        reader.readAsDataURL(file);
      }).catch(error => { this.profileFeedback(error.message, 'error'); return ''; });
      if (!source) return;
      state.profileAvatarDraft = source;
      this.renderProfileAvatar(source, byId('profileSettingsPreviewImage'), byId('profileSettingsPreviewInitials'));
      this.profileFeedback('Foto pronta para ser salva.', 'success');
    },
    // Traz o bloco de confirmação de identidade para a área visível e foca o
    // campo de senha dele. Deve rodar depois que busy() reabilita os controles:
    // campo desabilitado não recebe foco e deixa o foco no BODY, além de manter
    // a rolagem presa em outra seção do modal.
    focusProfileReauthField() {
      const block = byId('profileEmailReauthBlock');
      const field = byId('profileEmailCurrentPassword');
      if (!field) return;
      if (block) {
        block.hidden = false;
        block.classList?.remove('hidden');
        if (typeof block.scrollIntoView === 'function') {
          block.scrollIntoView({ block: 'center', behavior: 'auto' });
        }
      }
      field.focus({ preventScroll: true });
    },
    async saveProfile(event) {
      event.preventDefault();
      const form = event.currentTarget;
      let reauthFocus = false;
      state.profileBusy = true;
      this.busy(form, true);
      this.profileFeedback('Salvando…');
      try {
        const emailChanged = this.profileEmailChanged();
        const body = {
          displayName: byId('profileDisplayName').value,
          email: byId('profileEmail').value,
          phone: byId('profilePhone').value,
          avatar: state.profileAvatarDraft
        };
        if (emailChanged) {
          body.currentPassword = byId('profileEmailCurrentPassword')?.value || '';
          body.mfaCode = byId('profileEmailMfaCode')?.value || '';
        }
        const response = await this.secureFetch('/api/auth/profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          const reauthHeader = typeof response.headers?.get === 'function' && response.headers.get('x-atrium-reauth') === 'required';
          if (response.status === 403 && (payload?.code === 'REAUTH_REQUIRED' || reauthHeader)) {
            this.profileFeedback('Para alterar o e-mail, confirme sua senha atual e, se a proteção em duas etapas estiver ativa, informe o código do autenticador.', 'error');
            reauthFocus = true;
            return;
          }
          throw new Error(payload.message || 'Não foi possível salvar o perfil.');
        }
        this.applyProfile(payload.user);

        const pubCad = byId('userPrefPublicationCadence')?.value;
        const dlnCad = byId('userPrefDeadlineCadence')?.value;
        const hrgCad = byId('userPrefHearingCadence')?.value;
        if (pubCad || dlnCad || hrgCad) {
          const prefs = [];
          if (pubCad) prefs.push({ eventType: 'PUBLICATION_NEW', cadence: pubCad, enabled: pubCad !== 'DISABLED' });
          if (dlnCad) prefs.push({ eventType: 'DEADLINE_CRITICAL', cadence: dlnCad, enabled: dlnCad !== 'DISABLED' });
          if (hrgCad) prefs.push({ eventType: 'HEARING_NEW', cadence: hrgCad, enabled: hrgCad !== 'DISABLED' });
          const preferencesResponse = await this.secureFetch('/api/user/notification-preferences', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ preferences: prefs })
          });
          if (!preferencesResponse.ok) {
            const preferenceError = await preferencesResponse.json().catch(() => ({}));
            throw new Error(preferenceError.message || 'O perfil foi salvo, mas as preferências de notificação não foram confirmadas.');
          }
        }

        if (emailChanged) {
          if (byId('profileEmailCurrentPassword')) byId('profileEmailCurrentPassword').value = '';
          if (byId('profileEmailMfaCode')) byId('profileEmailMfaCode').value = '';
        }
        state.profileSnapshot = this.profileFormSnapshot();
        this.profileFeedback('Perfil atualizado com sucesso.', 'success');
        window.dispatchEvent(new CustomEvent('keller:profile-updated', { detail: payload.user }));
        window.setTimeout(() => this.closeProfile({ force: true }), 450);
      } catch (error) {
        this.profileFeedback(error.message, 'error');
      } finally {
        state.profileBusy = false;
        this.busy(form, false);
        if (reauthFocus) this.focusProfileReauthField();
      }
    },
    async resetProfile() {
      if (!window.confirm('Deseja realmente redefinir as preferências e foto do seu perfil para os padrões iniciais?')) return;
      state.profileBusy = true;
      this.profileFeedback('Redefinindo…');
      try {
        const response = await this.secureFetch('/api/auth/profile/reset', {
          method: 'POST',
          headers: { Accept: 'application/json' }
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.message || 'Não foi possível redefinir o perfil.');
        state.profileAvatarDraft = '';
        this.applyProfile(payload.user);
        this.openProfile();
        this.profileFeedback('Perfil redefinido com sucesso.', 'success');
        window.dispatchEvent(new CustomEvent('keller:profile-updated', { detail: payload.user }));
      } catch (error) {
        this.profileFeedback(error.message, 'error');
      } finally {
        state.profileBusy = false;
      }
    },
    async deleteProfile() {
      const isMaster = state.user?.role === 'master_admin';
      const promptMsg = isMaster
        ? 'ATENÇÃO: Você é o Administrador titular deste escritório. Excluir este perfil apagará seu acesso e, caso não haja outros administradores, reinicializará as credenciais do sistema.\n\nDeseja realmente prosseguir com a exclusão?'
        : 'ATENÇÃO: Deseja realmente excluir permanentemente seu perfil de acesso? Esta ação não pode ser desfeita.';
      if (!window.confirm(promptMsg)) return;
      // A exclusão é irreversível: o backend exige reautenticação. Reaproveita o
      // mesmo bloco de confirmação do modal (senha atual + código, quando o 2FA
      // está ativo) em vez de abrir outra camada sobre o perfil já aberto.
      const password = byId('profileEmailCurrentPassword')?.value || '';
      const code = byId('profileEmailMfaCode')?.value || '';
      state.profileBusy = true;
      this.profileFeedback('Excluindo perfil…');
      try {
        const response = await this.secureFetch('/api/auth/profile/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ password, code })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          const reauthHeader = typeof response.headers?.get === 'function' && response.headers.get('x-atrium-reauth') === 'required';
          if (response.status === 403 && (payload?.code === 'REAUTH_REQUIRED' || reauthHeader)) {
            this.profileFeedback('Para excluir o perfil, confirme sua senha atual e, se a proteção em duas etapas estiver ativa, informe o código do autenticador no bloco de confirmação.', 'error');
            this.focusProfileReauthField();
            return;
          }
          throw new Error(payload.message || 'Não foi possível excluir o perfil.');
        }
        clearSessionIdentity();
        sessionStorage.clear();
        broadcastAuthEvent('logout');
        closeAllAuthModals();
        try { globalThis.history.replaceState({}, '', '/login'); } catch { /* histórico indisponível */ }
        window.dispatchEvent(new CustomEvent('keller:logged-out'));
        this.show('authLoginForm');
        this.feedback('Perfil excluído com sucesso.', 'success');
      } catch (error) {
        this.profileFeedback(error.message, 'error');
      } finally {
        state.profileBusy = false;
      }
    },
    profileFeedback(message, type = '') {
      const element = byId('profileSettingsFeedback');
      if (!element) return;
      element.textContent = message || '';
      element.className = `profile-settings-feedback ${message ? '' : 'hidden'} ${type}`.trim();
    },
    async logout() {
      // Com a sessão ainda válida: o cronômetro grava antes de o estado ser limpo.
      let timeSheet = null;
      try { timeSheet = await window.KellerCentral?.App?.stopTimeSheet?.({ endingSession: true }); } catch { /* o encerramento segue e o aviso cobre a perda */ }
      const store = window.KellerCentral?.Store;
      // Com o estado bloqueado (falha de carga, recuperação) não havia edição para perder.
      const stateWasEditable = ['READY', 'NEW_INSTALL'].includes(store?.stateStatus);
      const flushed = store?.flush ? await store.flush() : true;
      const lostChanges = flushed !== true && stateWasEditable && hasUnsavedChanges(store);
      try { await this.secureFetch('/api/auth/logout', { method: 'POST' }); } catch { /* a sessão será encerrada localmente mesmo assim */ }
      state.authenticated = false; state.csrfToken = null; state.trustedDevice = false; state.workspace = null; state.user = null; state.pendingUser = null; sessionStorage.clear();
      if (typeof document !== 'undefined' && document.documentElement) {
        delete document.documentElement.dataset.officeRole;
      }
      broadcastAuthEvent('logout');
      closeAllAuthModals();
      // A tela de login tem URL oficial em /login; mantém o endereço coerente ao sair.
      try { globalThis.history.replaceState({}, '', '/login'); } catch { /* histórico indisponível */ }
      this.show('authLoginForm');
      const reported = announceSessionEnd('keller:logged-out');
      // Sem tarefa para receber o tempo, ou com a sessão já vencida, só o cronômetro sabe o que faltou.
      const missed = timeSheet && !timeSheet.saved && (!timeSheet.recorded || flushed !== true) ? timeSheet.minutes : 0;
      const unsavedMinutes = Math.max(reported, missed);
      if (unsavedMinutes) sessionEndFeedback(`Sessão encerrada. ${unsavedTimeNotice(unsavedMinutes)}`);
      else if (lostChanges) sessionEndFeedback('Sessão encerrada. As últimas alterações não foram salvas no servidor.');
      else sessionEndFeedback('Sessão encerrada com segurança.', 'success');
    },
    async secureFetch(url, options = {}) {
      const method = String(options.method || 'GET').toUpperCase();
      const headers = new Headers(options.headers || {});
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && state.csrfToken) headers.set('X-CSRF-Token', state.csrfToken);
      const send = () => reach(url, { ...options, headers, credentials: 'include' });
      let response = await send();
      // Um deploy reinicia o servidor e pode invalidar o token em memória desta aba.
      // Em vez de exigir recarregar a página, renova o token e repete a mutação uma vez.
      if (response.status === 403 && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const payload = await response.clone().json().catch(() => ({}));
        const message = String(payload.message || '').toLowerCase();
        if (message.includes('seguran') || message.includes('csrf')) {
          try {
            const statusResponse = await fetch(resolveApiUrl('/api/auth/status'), { credentials: 'include', cache: 'no-store' });
            if (statusResponse.ok) {
              const status = await statusResponse.json();
              if (status?.csrfToken && status.csrfToken !== state.csrfToken) {
                state.csrfToken = status.csrfToken;
                headers.set('X-CSRF-Token', state.csrfToken);
                response = await send();
              }
            }
          } catch { /* mantém a resposta original quando a renovação não é possível */ }
        }
      }
      if (response.status === 401) {
        const wasAuthenticated = state.authenticated;
        clearSessionIdentity();
        if (wasAuthenticated && !registrationInFlight) {
          broadcastAuthEvent('logout');
          closeAllAuthModals();
          this.show('authLoginForm');
          const unsavedMinutes = announceSessionEnd('keller:auth-expired');
          if (unsavedMinutes) sessionEndFeedback(`Sessão expirada. ${unsavedTimeNotice(unsavedMinutes)}`);
        }
      }
      return response;
    },
    busy(form, active) {
      form.querySelectorAll('input, button').forEach(element => { element.disabled = active; });
    },
    feedback(message, type = '') {
      const registrationActive = byId('authRegisterForm')?.classList.contains('active');
      const element = byId(registrationActive ? 'authRegisterFeedback' : 'authFeedback');
      const other = byId(registrationActive ? 'authFeedback' : 'authRegisterFeedback');
      if (other) { other.textContent = ''; other.className = 'auth-feedback hidden'; }
      element.textContent = message || ''; element.className = `auth-feedback ${message ? '' : 'hidden'} ${type}`.trim();
    }
  };

  function clearSessionIdentity() {
    state.authenticated = false; state.workspace = null; state.user = null; state.pendingUser = null; state.csrfToken = null; state.trustedDevice = false;
    if (typeof document !== 'undefined' && document.documentElement) {
      delete document.documentElement.dataset.officeRole;
    }
  }

  function completeWorkspaceSession(result) {
    clearSessionIdentity();
    byId('authManualSecret').textContent = ''; byId('authQrCode').removeAttribute('src');
    byId('authTotpSetupForm').reset();
    const hasRecoveryCodes = Boolean(result.recoveryCodes?.length);
    byId('authRecoveryCodes').textContent = (result.recoveryCodes || []).join('\n');
    Auth.show(hasRecoveryCodes ? 'authRecoveryStep' : 'authLoading');
    try {
      validateSessionIdentity({ authenticated: true, user: result.user, workspace: result.workspace }, result.user);
      state.csrfToken = result.csrfToken; state.pendingUser = result.user; state.workspace = result.workspace;
      if (!hasRecoveryCodes) Auth.enter(result.user);
    } catch (error) {
      clearSessionIdentity();
      if (!hasRecoveryCodes) Auth.show('authLoginForm');
      Auth.feedback(error.message, 'error');
    }
  }

  async function completeSetupSession(result) {
    clearSessionIdentity();
    pendingSetupSession = { user: result.user, csrfToken: result.csrfToken };
    state.pendingUser = result.user; state.csrfToken = result.csrfToken;
    byId('authManualSecret').textContent = ''; byId('authQrCode').removeAttribute('src');
    byId('authTotpSetupForm').reset();
    const hasRecoveryCodes = Boolean(result.recoveryCodes?.length);
    byId('authRecoveryCodes').textContent = (result.recoveryCodes || []).join('\n');
    Auth.show(hasRecoveryCodes ? 'authRecoveryStep' : 'authLoading');
    byId('finishRecovery').disabled = true;
    try {
      const user = await refreshSessionWorkspace(result.user);
      state.pendingUser = user;
      if (!hasRecoveryCodes) {
        pendingSetupSession = null;
        Auth.enter(user);
      }
    } catch (error) {
      clearSessionIdentity();
      if (!hasRecoveryCodes) {
        pendingSetupSession = null;
        Auth.show('authLoginForm');
      }
      Auth.feedback(error.message, 'error');
    } finally { byId('finishRecovery').disabled = false; }
  }

  function validateSessionIdentity(status, user) {
    if (!status.authenticated || !status.user?.username || !user?.username
      || status.user.username !== user.username || !status.workspace?.id
      || status.workspace.id !== status.user.workspaceId || status.workspace.id !== user.workspaceId
      || ((status.user.id != null || user.id != null) && status.user.id !== user.id)) {
      throw new Error('Não foi possível validar o escritório da sessão. Entre novamente.');
    }
  }

  async function refreshSessionWorkspace(user) {
    state.workspace = null;
    const status = await request('/api/auth/status');
    validateSessionIdentity(status, user);
    state.workspace = status.workspace;
    return status.user;
  }

  async function request(url, { method = 'GET', body } = {}) {
    const response = await reach(url, { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(payload.message || 'Operação não concluída.'), { statusCode: response.status });
    return payload;
  }

  window.AtriumAuth = Auth;
  // Alias de compatibilidade (AGENTS 9): consumidores legados e mocks de teste
  // seguem funcionando — mesmo objeto.
  window.KellerAuth = window.AtriumAuth;
// Balões do sistema ficam abaixo do botão que descrevem, sem cobri-lo e dentro da tela.
// Login, site e campo de senha têm posição própria no CSS.
function placeTooltip(trigger, tip) {
  if (tip.closest('.auth-topbar-actions, .password-input-wrap, .landing-nav-actions')) return;
  const margin = 8;
  const box = trigger.getBoundingClientRect();
  Object.assign(tip.style, { position: 'fixed', right: 'auto', bottom: 'auto', left: '0px', top: '0px' });
  const origin = tip.getBoundingClientRect();
  const left = Math.min(Math.max(box.left + (box.width - origin.width) / 2, margin), window.innerWidth - origin.width - margin);
  tip.style.left = `${left - origin.left}px`;
  tip.style.top = `${box.bottom + 6 - origin.top}px`;
}

function installTooltipHints(root = document) {
  root.querySelectorAll('[aria-describedby][role="button"], button[aria-describedby]').forEach(trigger => {
    if (trigger.dataset.tooltipReady === 'true') return;
    trigger.dataset.tooltipReady = 'true';
    const ids = String(trigger.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    const tip = ids.map(id => document.getElementById(id)).find(node => node?.getAttribute('role') === 'tooltip');
    if (!tip) return;
    const show = () => { placeTooltip(trigger, tip); tip.dataset.open = 'true'; };
    const hide = () => { delete tip.dataset.open; };
    trigger.addEventListener('mouseenter', show);
    trigger.addEventListener('mouseleave', hide);
    trigger.addEventListener('focus', show);
    trigger.addEventListener('blur', hide);
    trigger.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
  });
}

function passwordToggleIcon(visible) {
  const script = [...document.scripts].find(item => /\/auth\.js(?:\?|$)/.test(item.src || ''));
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'atrium-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `assets/icons/atrium-ui-icons.svg?v=3.5.0#atrium-icon-${visible ? 'eye-off' : 'eye'}`);
  svg.appendChild(use);
  return svg;
}

function installPasswordToggles(root = document) {
  root.querySelectorAll('input[type="password"]:not([data-password-toggle-ready])').forEach(input => {
    input.dataset.passwordToggleReady = 'true';
    const wrapper = document.createElement('span'); wrapper.className = 'password-input-wrap';
    input.parentNode.insertBefore(wrapper, input); wrapper.appendChild(input);
    const tooltipId = `passwordToggleTip-${Math.random().toString(36).slice(2, 10)}`;
    const tooltip = document.createElement('span');
    tooltip.className = 'ui-tooltip'; tooltip.id = tooltipId; tooltip.setAttribute('role', 'tooltip');
    tooltip.textContent = 'Mostrar ou ocultar a senha digitada';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'password-toggle'; button.setAttribute('aria-label', 'Mostrar conteúdo'); button.setAttribute('aria-pressed', 'false'); button.setAttribute('aria-describedby', tooltipId); button.appendChild(passwordToggleIcon(false));
    const resetToggle = () => {
      input.type = 'password';
      button.setAttribute('aria-label', 'Mostrar conteúdo');
      button.setAttribute('aria-pressed', 'false');
      button.classList.remove('visible');
      button.replaceChildren(passwordToggleIcon(false));
    };
    button.addEventListener('click', () => {
    const visible = input.type === 'text'; input.type = visible ? 'password' : 'text';
    button.setAttribute('aria-label', visible ? 'Mostrar conteúdo' : 'Ocultar conteúdo'); button.setAttribute('aria-pressed', String(!visible)); button.classList.toggle('visible', !visible);
    button.replaceChildren(passwordToggleIcon(!visible));
    });
    input.form?.addEventListener('reset', resetToggle);
    wrapper.appendChild(button);
    wrapper.appendChild(tooltip);
  });
}
document.addEventListener('DOMContentLoaded', () => {
  installPasswordToggles();
  installTooltipHints();
  const pendingAuthRoots = new Set();
  let authFlushScheduled = false;
  const flushAuthObservers = () => {
    authFlushScheduled = false;
    const roots = [...pendingAuthRoots];
    pendingAuthRoots.clear();
    const rootSet = new Set(roots);
    for (const node of roots) {
      if (!node.isConnected) continue;
      let ancestorQueued = false;
      for (let p = node.parentElement; p; p = p.parentElement) {
        if (rootSet.has(p)) { ancestorQueued = true; break; }
      }
      if (ancestorQueued) continue;
      const target = node.childElementCount === 0 ? (node.parentElement || node) : node;
      installPasswordToggles(target);
      installTooltipHints(target);
    }
  };
  new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.childElementCount === 0 && node.tagName !== 'INPUT' && !(node.tagName === 'BUTTON' && node.hasAttribute('aria-describedby')) && !node.hasAttribute('aria-describedby')) continue;
        pendingAuthRoots.add(node);
      }
    }
    if (pendingAuthRoots.size && !authFlushScheduled) {
      authFlushScheduled = true;
      queueMicrotask(flushAuthObservers);
    }
  }).observe(document.body, { childList: true, subtree: true });
  Auth.init();
});
})();
