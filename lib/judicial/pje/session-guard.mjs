/**
 * ATRIUM — Guarda de sessão dos coletores PJe (somente leitura).
 *
 * Quando a sessão expira, o PJe redireciona para o login (Keycloak/PDPJ, gov.br
 * ou a tela de login do próprio PJe). Sem esta guarda, o coletor seguia clicando
 * numa página de login e degradava em silêncio para LOAD_TIMEOUT ou lista vazia.
 * A verificação só lê `page.url()`: nenhuma ação é feita na página.
 */

const LOGIN_HOSTS = Object.freeze(['sso.cloud.pje.jus.br', 'sso.acesso.gov.br']);
const LOGIN_PATH_RE = Object.freeze([
  /\/auth\/realms\/[^/]+\/(?:protocol\/openid-connect\/auth|login-actions\/)/i,
  /\/login\.seam$/i,
  /\/keycloak\//i
]);

export function isPjeLoginRedirectUrl(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (LOGIN_HOSTS.some(item => host === item || host.endsWith(`.${item}`))) return true;
  return LOGIN_PATH_RE.some(pattern => pattern.test(url.pathname));
}

export class PjeSessionExpiredError extends Error {
  constructor(stage = '') {
    super('A sessão do PJe expirou durante a coleta e o portal voltou para a tela de login. Nada foi gravado; a coleta deve ser repetida após nova autenticação.');
    this.name = 'PjeSessionExpiredError';
    this.code = 'PJE_SESSION_EXPIRED';
    this.errorCode = 'PJE-SESSION-EXPIRED';
    this.stage = String(stage || '');
  }
}

/** Lança PjeSessionExpiredError se a página atual for a tela de login. */
export function assertPjeSessionActive(page, stage = '') {
  let current = '';
  try {
    current = typeof page?.url === 'function' ? page.url() : '';
  } catch {
    current = '';
  }
  if (isPjeLoginRedirectUrl(current)) throw new PjeSessionExpiredError(stage);
}
