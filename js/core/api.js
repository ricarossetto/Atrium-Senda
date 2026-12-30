function authenticatedRequest(path, options) {
  const auth = globalThis.KellerAuth;
  if (!auth?.secureFetch) throw new Error('Authenticated API is not ready.');
  return auth.secureFetch(path, options);
}

export function fetchState() {
  return authenticatedRequest('/api/state', { headers: { Accept: 'application/json' } });
}

export function importLegacyState(legacyState) {
  return authenticatedRequest('/api/state/import-legacy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ legacyState })
  });
}

/**
 * `changedIntimations`: publicações que mudaram nesta tela desde a última gravação. Quando vem,
 * a lista completa não viaja — o servidor já a tem, e ela é a maior parte do acervo.
 */
export function persistState(state, revision, { changedIntimations = null } = {}) {
  // Coleções server-authoritative não viajam no flush: o servidor restaura `documents`
  // e `communications` do estado consolidado (`saveClientAppState`) e enviá-las de volta só
  // inflava o corpo — o acervo documental cresce e o flush precisa continuar leve.
  const { documents, communications, ...clientState } = state && typeof state === 'object' ? state : {};
  if (changedIntimations) delete clientState.intimations;
  return authenticatedRequest('/api/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: clientState, revision, ...(changedIntimations ? { changedIntimations } : {}) })
  });
}

export async function searchContent(query, limit = 24) {
  const params = new URLSearchParams({ q: String(query || ''), limit: String(limit) });
  const response = await authenticatedRequest(`/api/search?${params.toString()}`, {
    headers: { Accept: 'application/json' }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || 'A busca global não pôde ser concluída.');
  return Array.isArray(payload.results) ? payload.results : [];
}

export const CONNECTION_FAILURE_MESSAGE = 'Sem conexão com o ATRIUM. Confira sua internet e tente de novo.';

/**
 * O navegador rejeita o pedido com TypeError e texto em inglês quando não alcança o servidor.
 * Aqui a falha ganha a mensagem do ATRIUM; os demais erros seguem como vieram.
 */
export async function reachServer(request) {
  try {
    return await request;
  } catch (cause) {
    throw cause instanceof TypeError ? new Error(CONNECTION_FAILURE_MESSAGE, { cause }) : cause;
  }
}
