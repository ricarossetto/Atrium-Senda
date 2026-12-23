/**
 * Barreiras da requisição antes de qualquer rota: `Host` conhecido, origem do navegador e
 * tipo do corpo JSON.
 *
 * Um site externo aberto no mesmo computador alcança o servidor local. Sem conferir o
 * `Host`, um domínio que passa a apontar para 127.0.0.1 (DNS rebinding) viraria "mesma
 * origem"; sem conferir `Origin`, um formulário externo dispararia rotas anteriores ao
 * login, que ainda não têm token CSRF.
 */
import { isIP } from 'node:net';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);
const WILDCARD_HOSTS = new Set(['', '0.0.0.0', '::']);
const HOST_PATTERN = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)\.?)(?::(\d{1,5}))?$/i;

function rejection(statusCode, message, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

/** `localhost:4173`, `[::1]:4173` ou `::1` → `{ hostname, port }`; malformado → null. */
export function parseHostHeader(value) {
  const text = String(value ?? '').trim();
  if (isIP(text) === 6) return { hostname: text.toLowerCase(), port: '' };
  const match = HOST_PATTERN.exec(text);
  if (!match) return null;
  if (match[1] !== undefined && isIP(match[1]) !== 6) return null;
  if (match[3] && (Number(match[3]) < 1 || Number(match[3]) > 65_535)) return null;
  return { hostname: (match[1] ?? match[2]).toLowerCase(), port: match[3] || '' };
}

function hostnameOfUrl(value) {
  try {
    return new URL(String(value).trim()).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

function splitList(value) {
  return String(value || '').split(',').map(item => item.trim()).filter(Boolean);
}

/**
 * @param {object} options
 * @param {string} options.bindHost endereço em que o servidor escuta (`HOST`)
 * @param {boolean} options.cloudMode modo nuvem, atrás de proxy
 * @param {Set<string>} options.allowedOrigins origens de `ATRIUM_FRONTEND_ORIGINS`
 */
export function createRequestGuard({ bindHost = '', cloudMode = false, allowedOrigins = new Set(), env = process.env } = {}) {
  const bound = String(bindHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  const wildcardBind = WILDCARD_HOSTS.has(bound);
  const publicHosts = [
    ...[env.ATRIUM_APP_URL, env.ATRIUM_BASE_URL].map(hostnameOfUrl),
    ...splitList(env.ATRIUM_ALLOWED_HOSTS).map(item => parseHostHeader(item)?.hostname || hostnameOfUrl(item))
  ].filter(Boolean);
  const knownHosts = new Set([...LOOPBACK_HOSTS, ...publicHosts, ...[...allowedOrigins].map(hostnameOfUrl).filter(Boolean)]);
  if (!wildcardBind) knownHosts.add(bound);
  // Na nuvem o endereço público pode não estar declarado em instalações existentes. O
  // risco de rebinding é do servidor local; ali a lista só vale quando foi configurada.
  const enforceHost = !cloudMode || publicHosts.length > 0;

  function hostAllowed(hostname) {
    if (!enforceHost || knownHosts.has(hostname)) return true;
    // Escutando em todas as interfaces (Docker, rede do escritório), o acesso por IP é
    // legítimo e não sofre rebinding, que depende de um nome de domínio.
    return wildcardBind && isIP(hostname) !== 0;
  }

  return {
    enforceHost,
    /** Lança 400 para `Host` malformado e 403 para `Host` desconhecido. */
    assertHost(req) {
      const raw = req.headers.host;
      if (raw === undefined) return;
      const parsed = parseHostHeader(raw);
      if (!parsed) throw rejection(400, 'Cabeçalho Host inválido.', 'INVALID_HOST');
      if (!hostAllowed(parsed.hostname)) {
        throw rejection(403, 'Endereço de acesso não autorizado. Inclua o domínio em ATRIUM_BASE_URL ou ATRIUM_ALLOWED_HOSTS.', 'HOST_NOT_ALLOWED');
      }
    },
    /** Recusa mutação iniciada por outro site, inclusive antes do login. */
    assertMutationOrigin(req) {
      if (!MUTATING_METHODS.has(req.method)) return;
      const origin = String(req.headers.origin || '').trim().replace(/\/$/, '');
      if (origin && allowedOrigins.has(origin)) return;
      const crossSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase() === 'cross-site';
      if (crossSite || (origin && !sameHost(origin, req.headers.host))) {
        throw rejection(403, 'Origem da requisição não autorizada.', 'ORIGIN_NOT_ALLOWED');
      }
    }
  };
}

// O esquema fica de fora: atrás de proxy TLS o navegador usa https e o servidor recebe http.
function sameHost(origin, hostHeader) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  const host = parseHostHeader(hostHeader);
  if (!host || url.hostname.replace(/^\[|\]$/g, '').toLowerCase() !== host.hostname) return false;
  const defaultPorts = new Set(['', '80', '443']);
  return url.port === host.port || (defaultPorts.has(url.port) && defaultPorts.has(host.port));
}

/** Corpo sem `application/json` escapa da consulta prévia de CORS; por isso é recusado. */
export function assertJsonContentType(req) {
  const type = String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(type)) return;
  throw rejection(415, 'Envie o conteúdo como application/json.', 'UNSUPPORTED_MEDIA_TYPE');
}
