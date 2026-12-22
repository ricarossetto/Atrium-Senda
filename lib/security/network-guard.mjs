import https from 'node:https';
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

function parseIpv6Words(normalized) {
  const withoutZone = normalized.split('%')[0];
  let parts = withoutZone.split('::');
  if (parts.length > 2) return null;
  const parseSide = (side, isRight) => {
    if (!side) return [];
    const tokens = side.split(':');
    const words = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || (!isRight && parts.length === 2)) return null;
        if (isIP(token) !== 4) return null;
        const octets = token.split('.').map(Number);
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        const parsed = Number.parseInt(token, 16);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) return null;
        words.push(parsed);
      }
    }
    return words;
  };
  const left = parseSide(parts[0], false);
  const right = parts.length === 2 ? parseSide(parts[1], true) : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const fill = 8 - (left.length + right.length);
  if (fill < 1) return null;
  return [...left, ...new Array(fill).fill(0), ...right];
}

function wordsToIpv4(highWord, lowWord) {
  return `${(highWord >> 8) & 0xff}.${highWord & 0xff}.${(lowWord >> 8) & 0xff}.${lowWord & 0xff}`;
}

export function isPrivateNetworkAddress(address = '') {
  const normalized = String(address).trim().toLowerCase().split('%')[0].replace(/^\[|\]$/g, '');
  if (isIP(normalized) === 4) {
    const [a, b, c] = normalized.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113);
  }
  if (isIP(normalized) === 6) {
    const w = parseIpv6Words(normalized);
    if (!w) return true;
    const prefixZero96 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0;
    const ipv4Mapped = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff;
    const siit = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0;
    if (prefixZero96) {
      if (w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true; // :: and ::1
      return isPrivateNetworkAddress(wordsToIpv4(w[6], w[7])); // IPv4-compatible ::/96
    }
    if (ipv4Mapped || siit) return isPrivateNetworkAddress(wordsToIpv4(w[6], w[7]));
    if (w[0] === 0x0064 && w[1] === 0xff9b && ((w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) || w[2] === 0x0001)) return true; // NAT64
    if (w[0] === 0x2002) return isPrivateNetworkAddress(wordsToIpv4(w[1], w[2])); // 6to4
    if (w[0] === 0x2001 && (w[1] === 0x0000 || w[1] === 0x0db8)) return true; // Teredo / Docs
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true; // Discard 100::/64
    if ((w[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0) return true; // Link-local / Site-local
    if ((w[0] & 0xff00) === 0xff00) return true; // Multicast
    return false;
  }
  return true;
}

const BLOCKED_REBINDING_SUFFIXES = Object.freeze([
  '.nip.io',
  '.xip.io',
  '.sslip.io',
  '.lvh.me',
  '.localtest.me',
  '.local',
  '.internal'
]);

export function isLocalhostName(host = '') {
  const normalized = String(host).trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  return normalized === 'localhost'
    || normalized === 'localhost.localdomain'
    || normalized.endsWith('.localhost');
}

export function isBlockedRebindingHostname(host = '') {
  const normalized = String(host).trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!normalized) return true;
  if (isLocalhostName(normalized) || normalized === 'metadata.google.internal') return true;
  return BLOCKED_REBINDING_SUFFIXES.some(suffix => normalized === suffix.slice(1) || normalized.endsWith(suffix));
}

export async function assertPublicDnsHostname(hostname, { lookupImpl = dnsLookup, context = 'url' } = {}) {
  const cleanHost = String(hostname || '').trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!cleanHost || isBlockedRebindingHostname(cleanHost)) {
    const error = new Error(`Host bloqueado em ${context}: ${cleanHost || '(vazio)'}.`);
    error.code = 'BLOCKED_HOST';
    throw error;
  }
  if (isIP(cleanHost)) {
    if (isPrivateNetworkAddress(cleanHost)) {
      const error = new Error(`Host de rede privada bloqueado em ${context}: ${cleanHost}.`);
      error.code = 'BLOCKED_HOST';
      throw error;
    }
    return [cleanHost];
  }
  const records = await lookupImpl(cleanHost, { all: true });
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (!list.length) {
    const error = new Error(`Não foi possível resolver o host em ${context}: ${cleanHost}.`);
    error.code = 'UNREACHABLE';
    throw error;
  }
  const addresses = [];
  for (const entry of list) {
    const address = typeof entry === 'string' ? entry : String(entry?.address || '').trim();
    if (!address || isPrivateNetworkAddress(address)) {
      const error = new Error(`Host resolveu para endereço de rede privada em ${context}: ${cleanHost}.`);
      error.code = 'BLOCKED_HOST';
      throw error;
    }
    addresses.push(address);
  }
  return addresses;
}

export function pruneRateLimitWindows(windows, now = Date.now(), windowMs = 60_000, maxEntries = 1000) {
  if (!(windows instanceof Map) || windows.size < maxEntries) return 0;
  let removed = 0;
  for (const [key, bucket] of windows.entries()) {
    if (!bucket || now - Number(bucket.startedAt || 0) >= windowMs) {
      windows.delete(key);
      removed += 1;
    }
  }
  if (windows.size >= maxEntries) {
    const overflow = windows.size - maxEntries + 1;
    let evicted = 0;
    for (const key of windows.keys()) {
      windows.delete(key);
      removed += 1;
      evicted += 1;
      if (evicted >= overflow) break;
    }
  }
  return removed;
}

export async function readLimitedResponseText(response, maxBytes) {
  const contentLength = Number(response?.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response?.body?.cancel?.().catch(() => {});
    throw Object.assign(
      new Error(`Resposta excedeu o limite seguro (${maxBytes} bytes).`),
      { code: 'RESPONSE_TOO_LARGE', statusCode: 502 }
    );
  }
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = typeof response?.text === 'function'
      ? await response.text()
      : (typeof response?.json === 'function' ? JSON.stringify(await response.json()) : '');
    const normalized = String(text ?? '');
    if (Buffer.byteLength(normalized, 'utf8') > maxBytes) {
      throw Object.assign(
        new Error(`Resposta excedeu o limite seguro (${maxBytes} bytes).`),
        { code: 'RESPONSE_TOO_LARGE', statusCode: 502 }
      );
    }
    return normalized;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(
          new Error(`Resposta excedeu o limite seguro (${maxBytes} bytes).`),
          { code: 'RESPONSE_TOO_LARGE', statusCode: 502 }
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createPinnedHttpsFetch(pinnedAddress, { maxResponseBytes = 4 * 1024 * 1024, context = 'https-request', requestImpl = https.request } = {}) {
  const address = typeof pinnedAddress === 'string'
    ? pinnedAddress.trim().replace(/^\[|\]$/g, '')
    : String(pinnedAddress?.address || '').trim().replace(/^\[|\]$/g, '');
  const family = isIP(address);
  if (!family) {
    throw Object.assign(new Error(`Endereço IP inválido para pinning em ${context}.`), { code: 'BLOCKED_HOST' });
  }
  return (targetUrl, init = {}) => new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(String(targetUrl || ''));
    } catch {
      return reject(Object.assign(new Error(`URL inválida em ${context}.`), { code: 'INVALID_URL' }));
    }
    if (url.protocol !== 'https:') {
      return reject(Object.assign(new Error(`Somente HTTPS é permitido em ${context}.`), { code: 'INVALID_URL' }));
    }
    if (init.signal?.aborted) {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      return reject(err);
    }
    const bodyText = init.body === undefined || init.body === null ? '' : String(init.body);
    const headers = { ...(init.headers || {}), Host: url.host };
    if (bodyText && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = Buffer.byteLength(bodyText, 'utf8');
    }
    let settled = false;
    const onAbort = () => {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      request.destroy(err);
    };
    const cleanupSignal = () => init.signal?.removeEventListener?.('abort', onAbort);
    const request = requestImpl({
      protocol: 'https:',
      hostname: address,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: init.method || 'POST',
      headers,
      servername: url.hostname.replace(/^\[|\]$/g, ''),
      family,
      lookup: (_h, _o, cb) => cb(null, address, family)
    }, response => {
      const status = Number(response.statusCode || 0);
      if (status >= 300 && status < 400) {
        response.destroy();
        cleanupSignal();
        settled = true;
        return reject(Object.assign(new Error(`Redirecionamento não permitido em ${context}.`), { code: 'REDIRECT_BLOCKED' }));
      }
      const chunks = [];
      let total = 0;
      response.on('data', chunk => {
        const buf = Buffer.from(chunk);
        total += buf.length;
        if (total > maxResponseBytes) {
          response.destroy(Object.assign(
            new Error(`Resposta excedeu o limite seguro (${maxResponseBytes} bytes).`),
            { code: 'RESPONSE_TOO_LARGE', statusCode: 502 }
          ));
          return;
        }
        chunks.push(buf);
      });
      response.once('end', () => {
        cleanupSignal();
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString('utf8');
        const rawHeaders = response.headers || {};
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: {
            get(name) {
              const value = rawHeaders[String(name || '').toLowerCase()];
              return Array.isArray(value) ? value.join(', ') : (value ?? null);
            }
          },
          text: async () => text,
          json: async () => JSON.parse(text)
        });
      });
      response.once('error', error => {
        cleanupSignal();
        if (settled) return;
        settled = true;
        reject(error);
      });
    });
    if (init.signal) init.signal.addEventListener('abort', onAbort, { once: true });
    request.once('error', error => {
      cleanupSignal();
      if (settled) return;
      settled = true;
      reject(error);
    });
    if (bodyText) request.write(bodyText);
    request.end();
  });
}
