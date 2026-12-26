import { UI_MODE_CHANGE_EVENT } from './mode.js?v=3.5.0';

const SECTION_GROUPS = Object.freeze([
  Object.freeze({ label: 'Estrutura', keys: Object.freeze(['taskDefinitions', 'actionGroups', 'actionTypes', 'stages', 'origins']) }),
  Object.freeze({ label: 'Equipe', keys: Object.freeze(['office', 'users', 'goals']) }),
  Object.freeze({ label: 'Fluxo', keys: Object.freeze(['inboxSections', 'notificationAssignments']) }),
  Object.freeze({ label: 'Sistema', keys: Object.freeze(['integrations', 'registry', 'diagnostic', 'backups', 'experimental']) })
]);

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',');

export function createConfigurationAdminPresenter({
  documentRef = globalThis.document,
  onOpenOfficeIdentity = () => {},
  onCloseOfficeIdentity = () => {}
} = {}) {
  let initialized = false;
  let lastFocusedElement = null;
  let previousBodyOverflow = '';
  let recoveryOnly = false;

  const byId = id => documentRef?.getElementById(id);
  const isV2 = () => documentRef?.documentElement?.dataset?.ui === 'v2';
  const officeBackdrop = () => byId('officeSetupBackdrop');
  const officeDialog = () => officeBackdrop()?.querySelector('[role="dialog"]');
  const visibleFocusable = () => [...(officeDialog()?.querySelectorAll(FOCUSABLE_SELECTOR) || [])]
    .filter(element => !element.hidden && element.getClientRects().length > 0);

  function identityEntry() {
    const button = documentRef.createElement('button');
    button.type = 'button';
    button.id = 'openOfficeIdentityFromConfiguration';
    button.className = 'configuration-identity-entry';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'officeSetupDialog');
    button.innerHTML = `
      <span class="configuration-identity-mark" aria-hidden="true">A</span>
      <span><strong>Identidade do Escritório</strong><small>Marca, responsável e sede</small></span>
      <span class="configuration-entry-arrow" aria-hidden="true"><svg class="atrium-icon" aria-hidden="true" focusable="false"><use href="assets/icons/atrium-ui-icons.svg?v=3.5.0#atrium-icon-chevron-right"></use></svg></span>`;
    button.addEventListener('click', () => onOpenOfficeIdentity());
    return button;
  }

  function groupNavigation(activeSection) {
    const navigation = byId('configurationTabs');
    if (!navigation || !isV2()) return false;
    const buttons = new Map(
      [...navigation.querySelectorAll('button[data-config-section]')]
        .map(button => [button.dataset.configSection, button])
    );
    // Com o acervo bloqueado, só as seções que ajudam na recuperação têm o que mostrar.
    navigation.replaceChildren(...(recoveryOnly ? [] : [identityEntry()]));
    navigation.setAttribute('role', 'navigation');
    navigation.setAttribute('aria-label', 'Seções administrativas');

    for (const group of SECTION_GROUPS) {
      if (recoveryOnly && !group.keys.some(key => buttons.has(key))) continue;
      const container = documentRef.createElement('div');
      container.className = 'configuration-nav-group';
      const heading = documentRef.createElement('p');
      heading.className = 'configuration-nav-heading';
      heading.textContent = group.label;
      container.append(heading);
      for (const key of group.keys) {
        const button = buttons.get(key);
        if (!button) continue;
        button.type = 'button';
        const selected = key === activeSection;
        button.setAttribute('aria-current', selected ? 'page' : 'false');
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
        container.append(button);
      }
      if (group.label === 'Sistema' && !recoveryOnly) {
        const auditButton = documentRef.createElement('button');
        auditButton.type = 'button';
        auditButton.dataset.viewLink = 'audit';
        auditButton.className = 'configuration-audit-entry';
        auditButton.textContent = 'Alertas e auditoria';
        container.append(auditButton);
      }
      navigation.append(container);
    }
    return true;
  }

  function handleOfficeKeydown(event) {
    if (!isV2() || officeBackdrop()?.classList.contains('hidden')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCloseOfficeIdentity();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = visibleFocusable();
    if (!focusable.length) {
      event.preventDefault();
      officeDialog()?.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && documentRef.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && documentRef.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return Object.freeze({
    init() {
      if (initialized) return false;
      initialized = true;
      officeBackdrop()?.addEventListener('keydown', handleOfficeKeydown);
      documentRef?.addEventListener?.(UI_MODE_CHANGE_EVENT, event => {
        if (event.detail?.mode === 'v2') groupNavigation(byId('configurationTabs')?.querySelector('.active')?.dataset.configSection);
      });
      return true;
    },

    sync({ section = 'taskDefinitions', recovery = false } = {}) {
      recoveryOnly = recovery;
      if (!isV2()) return false;
      groupNavigation(section);
      const search = byId('configurationSearch');
      search?.setAttribute('aria-label', 'Buscar na configuração ativa');
      const list = byId('configurationList');
      list?.setAttribute('role', 'list');
      list?.setAttribute('aria-label', `Registros de ${byId('configurationHeading')?.textContent || 'configuração'}`);
      return true;
    },

    openOfficeIdentity() {
      if (!isV2()) return false;
      lastFocusedElement = documentRef.activeElement;
      previousBodyOverflow = documentRef.body?.style?.overflow || '';
      byId('appShell')?.setAttribute('inert', '');
      if (documentRef.body) documentRef.body.style.overflow = 'hidden';
      const dialog = officeDialog();
      dialog?.setAttribute('tabindex', '-1');
      const preferred = byId('officeInputName');
      (preferred?.getClientRects().length ? preferred : visibleFocusable()[0] || dialog)?.focus();
      return true;
    },

    closeOfficeIdentity() {
      if (!isV2()) return false;
      byId('appShell')?.removeAttribute('inert');
      if (documentRef.body) documentRef.body.style.overflow = previousBodyOverflow;
      const target = lastFocusedElement;
      lastFocusedElement = null;
      const isVisibleFocusable = element => {
        if (!element || !element.isConnected || element === documentRef.body || element === documentRef.documentElement) return false;
        if (typeof element.focus !== 'function') return false;
        if (!element.getClientRects?.().length) return false;
        const style = globalThis.getComputedStyle?.(element);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none')) return false;
        const sidebar = element.closest?.('.sidebar');
        const menuToggle = byId('menuToggle');
        const mobileDrawerMode = Boolean(menuToggle && menuToggle.getClientRects?.().length > 0 && globalThis.getComputedStyle?.(menuToggle)?.display !== 'none');
        if (sidebar && mobileDrawerMode && !sidebar.classList.contains('open') && documentRef.documentElement?.getAttribute('data-v2-nav-open') !== 'true') {
          return false;
        }
        const rect = element.getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) return false;
        const vw = globalThis.innerWidth || 0;
        const vh = globalThis.innerHeight || 0;
        if (vw > 0 && (rect.right <= 0 || rect.left >= vw)) return false;
        if (vh > 0 && (rect.bottom <= 0 || rect.top >= vh)) return false;
        return true;
      };
      const candidates = [
        target,
        byId('menuToggle'),
        documentRef.querySelector?.('.sidebar-office'),
        byId('appMain')
      ];
      const destination = candidates.find(isVisibleFocusable);
      destination?.focus();
      return true;
    }
  });
}
