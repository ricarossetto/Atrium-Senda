import { publicClientAddress } from './client-address.mjs';
import { pruneRateLimitWindows } from '../security/network-guard.mjs';
export function createRegistryHttpHandler({ service, cpfProvider = null, readJson = null, assertAuthenticated, json } = {}) {
  if (!service || typeof assertAuthenticated !== 'function' || typeof json !== 'function') {
    throw new TypeError('Dependências das rotas de inteligência cadastral são obrigatórias.');
  }
  const requestWindows = new Map();
  return async function handleRegistryRequest(req, res, url) {
    if (!url.pathname.startsWith('/api/registry/')) return false;
    // Consulta paga de CPF: só por POST com CSRF, para nenhum link, pré-carregamento
    // ou repetição do navegador gerar cobrança sem o clique da pessoa.
    if (url.pathname === '/api/registry/cpf' && req.method === 'POST') {
      const session = assertAuthenticated(req, true);
      enforceRateLimit(requestWindows, req, res);
      if (!cpfProvider || typeof readJson !== 'function') {
        json(res, 409, { message: 'A consulta de CPF não está disponível neste servidor.' });
        return true;
      }
      const body = await readJson(req, 4_096);
      const result = await cpfProvider.lookup(body?.value, { workspaceId: session?.workspaceId });
      json(res, 200, { ...result, usage: await cpfProvider.status(session?.workspaceId) });
      return true;
    }
    if (url.pathname === '/api/registry/cpf/status' && req.method === 'GET') {
      const session = assertAuthenticated(req);
      json(res, 200, cpfProvider ? await cpfProvider.status(session?.workspaceId) : { configured: false });
      return true;
    }
    if (req.method !== 'GET') return false;
    assertAuthenticated(req);
    enforceRateLimit(requestWindows, req, res);
    if (url.pathname === '/api/registry/status') {
      json(res, 200, service.status());
      return true;
    }
    if (url.pathname === '/api/registry/document/validate') {
      json(res, 200, service.validateDocument(url.searchParams.get('value')));
      return true;
    }
    if (url.pathname === '/api/registry/cnpj') {
      json(res, 200, await service.lookupCnpj(url.searchParams.get('value')));
      return true;
    }
    if (url.pathname === '/api/registry/cep') {
      json(res, 200, await service.lookupCep(url.searchParams.get('value')));
      return true;
    }
    if (url.pathname === '/api/registry/banks') {
      json(res, 200, await service.searchBanks(url.searchParams.get('query') || ''));
      return true;
    }
    const providerMatch = url.pathname.match(/^\/api\/registry\/providers\/([a-z0-9-]+)\/test$/);
    if (providerMatch) {
      json(res, 200, await service.testProvider(providerMatch[1]));
      return true;
    }
    json(res, 404, { message: 'Recurso de inteligência cadastral não encontrado.' });
    return true;
  };
}

function enforceRateLimit(windows, req, res) {
  const key = publicClientAddress(req) || 'local';
  const now = Date.now();
  pruneRateLimitWindows(windows, now, 60_000, 1000);
  const current = windows.get(key);
  const bucket = !current || now - current.startedAt >= 60_000 ? { startedAt: now, count: 0 } : current;
  bucket.count += 1;
  windows.set(key, bucket);
  if (bucket.count > 60) {
    res.setHeader?.('Retry-After', '60');
    throw Object.assign(new Error('Limite temporário de consultas cadastrais atingido.'), { statusCode: 429 });
  }
}
