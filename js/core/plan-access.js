/**
 * ATRIUM — Leitura do plano do escritório no cliente para evitar chamadas automáticas
 * (GETs em segundo plano) a rotas exclusivas do Senda Pro quando o workspace está no
 * plano Basic. O gate autoritativo HTTP 402 continua integralmente no servidor.
 */

const planOverrides = {
  ai: null,
  classifier: null
};

export function setPlanFeatureIncluded(domain, included) {
  if (domain === 'ai' || domain === 'classifier') {
    planOverrides[domain] = typeof included === 'boolean' ? included : null;
  }
}

export function currentWorkspacePlan(windowRef = globalThis.window) {
  const auth = windowRef?.AtriumAuth || windowRef?.KellerAuth;
  return String(auth?.currentWorkspace?.plan || '').trim().toLowerCase();
}

export function isSendaBasicWorkspace(windowRef = globalThis.window) {
  return currentWorkspacePlan(windowRef) === 'basic';
}

export function isProFeatureIncluded(domain = 'ai', windowRef = globalThis.window) {
  if (domain === 'ai' && planOverrides.ai === false) return false;
  if (domain === 'classifier' && planOverrides.classifier === false) return false;
  if (isSendaBasicWorkspace(windowRef)) return false;
  return true;
}
