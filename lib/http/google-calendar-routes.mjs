/**
 * Rotas da ligação com o Google Agenda. Cada pessoa conecta e administra só a própria conta.
 * A volta do Google (`/callback`) é a única rota sem sessão; ela não liga nada sozinha.
 */
export const GOOGLE_CALENDAR_ROUTE_MISS = Symbol('google-calendar-route-miss');

const PREFIX = '/api/google-calendar';
const OAUTH_RATE_WINDOW_MS = 60_000;
const OAUTH_RATE_MAX_REQUESTS = 30;
const oauthRateWindows = new Map();

function enforceOAuthRateLimit(req, keySuffix, { max = OAUTH_RATE_MAX_REQUESTS, windowMs = OAUTH_RATE_WINDOW_MS, store = oauthRateWindows, clientAddress = null } = {}) {
  const now = Date.now();
  const resolvedIp = typeof clientAddress === 'function' ? clientAddress(req) : null;
  const ip = String(resolvedIp || req?.socket?.remoteAddress || 'local');
  const key = `${ip}:${keySuffix}`;
  if (store.size > 1_000) {
    for (const [k, entry] of store.entries()) {
      if (now >= entry.resetAt) store.delete(k);
    }
  }
  const bucket = store.get(key);
  if (!bucket || now >= bucket.resetAt) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  bucket.count += 1;
  if (bucket.count > max) {
    throw Object.assign(new Error('Muitas tentativas de conexão com o Google Agenda. Aguarde um minuto e tente novamente.'), { statusCode: 429 });
  }
}

export function isGoogleCalendarRoute(url) {
  return url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`);
}

function userIdOf(session) {
  return String(session.id || session.userId || session.username || '');
}

export async function handleGoogleCalendarRoute({ service, assertAuthenticated, json, readJson, appUrl, redirect, publicClientAddress = null, oauthRateLimit = null }, req, res, url) {
  const returnTo = result => redirect(res, `${appUrl}/sistema/integracoes?${new URLSearchParams(result)}`);
  const rateLimitOpts = { ...(oauthRateLimit || {}), clientAddress: publicClientAddress };

  if (req.method === 'GET' && url.pathname === `${PREFIX}/callback`) {
    enforceOAuthRateLimit(req, 'callback', rateLimitOpts);
    if (url.searchParams.get('error')) return returnTo({ googleAgenda: 'cancelado' });
    try {
      const conexao = await service.finishAuthorization({ state: url.searchParams.get('state'), code: url.searchParams.get('code') });
      return returnTo({ googleAgenda: 'confirmar', conexao });
    } catch {
      return returnTo({ googleAgenda: 'erro' });
    }
  }

  if (req.method === 'GET' && url.pathname === `${PREFIX}/status`) {
    const session = assertAuthenticated(req);
    return json(res, 200, await service.status(session.workspaceId, userIdOf(session)));
  }

  if (req.method === 'POST' && url.pathname === `${PREFIX}/connect`) {
    const session = assertAuthenticated(req, true);
    enforceOAuthRateLimit(req, `connect:${session.workspaceId}:${userIdOf(session)}`, rateLimitOpts);
    return json(res, 200, service.beginConnection({ workspaceId: session.workspaceId, userId: userIdOf(session), req }));
  }

  if (req.method === 'POST' && url.pathname === `${PREFIX}/confirm`) {
    const session = assertAuthenticated(req, true);
    const body = await readJson(req);
    return json(res, 200, await service.confirmConnection({ workspaceId: session.workspaceId, userId: userIdOf(session), connectionId: body?.connectionId }));
  }

  if (req.method === 'POST' && url.pathname === `${PREFIX}/settings`) {
    const session = assertAuthenticated(req, true);
    const body = await readJson(req);
    return json(res, 200, await service.updateSettings(session.workspaceId, userIdOf(session), { privacy: body?.privacy, taskScope: body?.taskScope }));
  }

  if (req.method === 'POST' && url.pathname === `${PREFIX}/sync`) {
    const session = assertAuthenticated(req, true);
    return json(res, 200, await service.syncNow(session.workspaceId, userIdOf(session)));
  }

  if (req.method === 'POST' && url.pathname === `${PREFIX}/disconnect`) {
    const session = assertAuthenticated(req, true);
    return json(res, 200, await service.disconnect(session.workspaceId, userIdOf(session)));
  }

  return GOOGLE_CALENDAR_ROUTE_MISS;
}
