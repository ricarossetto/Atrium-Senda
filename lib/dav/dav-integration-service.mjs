import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { isPrivateNetworkAddress } from '../security/network-guard.mjs';

export const DAV_INTEGRATION_TYPES = Object.freeze(['webdav', 'caldav', 'carddav']);
export const DAV_MATURITY = 'experimental';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_METHODS = new Set(['OPTIONS', 'PROPFIND', 'GET', 'PUT']);

function davError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeType(value) {
  const type = String(value || '').trim().toLowerCase();
  if (!DAV_INTEGRATION_TYPES.includes(type)) throw davError(400, 'Tipo de integração DAV inválido.');
  return type;
}

function isPrivateAddress(address = '') {
  return isPrivateNetworkAddress(address);
}

function closeResponseBody(body) {
  if (!body) return;
  if (typeof body.destroy === 'function') body.destroy();
  else if (typeof body.cancel === 'function') Promise.resolve(body.cancel()).catch(() => {});
}

async function readLimitedResponse(response, limit) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > limit) {
    closeResponseBody(response.body);
    throw davError(413, 'A resposta DAV excede o limite permitido.');
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body || []) {
      size += chunk.length;
      if (size > limit) {
        closeResponseBody(response.body);
        throw davError(413, 'A resposta DAV excede o limite permitido.');
      }
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (error?.statusCode) throw error;
    throw davError(502, 'Não foi possível alcançar o endpoint DAV.');
  }
  return Buffer.concat(chunks);
}

function normalizeBasePrefix(pathname) {
  const raw = String(pathname || '/');
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function hasUnsafePathCharsOrSegments(pathname) {
  if (/%2f|%5c|%00|\\/i.test(pathname) || pathname.includes('\x00')) return true;
  const segments = pathname.split('/');
  return segments.some(seg => {
    const normalized = seg.trim().toLowerCase();
    return normalized === '.' || normalized === '..';
  });
}

function isWithinBasePath(targetUrl, baseUrl) {
  if (targetUrl.origin !== baseUrl.origin) return false;
  const basePrefix = normalizeBasePrefix(baseUrl.pathname);
  const baseExact = basePrefix.length > 1 ? basePrefix.slice(0, -1) : '/';
  const targetPath = String(targetUrl.pathname || '/');

  let currentTarget = targetPath;
  let currentBasePrefix = basePrefix;
  let currentBaseExact = baseExact;

  if (hasUnsafePathCharsOrSegments(currentTarget)) return false;
  if (!(currentTarget === currentBaseExact || currentTarget.startsWith(currentBasePrefix))) return false;

  const MAX_DECODE_PASSES = 5;
  let stabilized = false;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let nextTarget;
    let nextBasePrefix;
    let nextBaseExact;
    try {
      nextTarget = decodeURIComponent(currentTarget);
      nextBasePrefix = decodeURIComponent(currentBasePrefix);
      nextBaseExact = decodeURIComponent(currentBaseExact);
    } catch {
      return false;
    }
    if (hasUnsafePathCharsOrSegments(nextTarget)) return false;
    if (!(nextTarget === nextBaseExact || nextTarget.startsWith(nextBasePrefix))) return false;
    if (nextTarget === currentTarget) {
      stabilized = true;
      break;
    }
    currentTarget = nextTarget;
    currentBasePrefix = nextBasePrefix;
    currentBaseExact = nextBaseExact;
  }

  return stabilized;
}

function decodeUtf32(buf, littleEndian) {
  const usable = buf.length - (buf.length % 4);
  const chars = [];
  for (let i = 0; i < usable; i += 4) {
    const cp = littleEndian ? buf.readUInt32LE(i) : buf.readUInt32BE(i);
    if (cp >= 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
      chars.push(String.fromCodePoint(cp));
    }
  }
  return chars.join('');
}

function stripNullBytesAscii(binary) {
  const buf = Buffer.isBuffer(binary) ? binary : Buffer.from(binary || '');
  const out = Buffer.allocUnsafe(buf.length);
  let n = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b !== 0x00) {
      out[n] = b;
      n += 1;
    }
  }
  return out.subarray(0, n).toString('latin1');
}

function decodeXmlForSecurityCheck(binary) {
  const buf = Buffer.isBuffer(binary) ? binary : Buffer.from(binary || '');
  // BOMs UTF-32 devem ser verificados ANTES de UTF-16 (UTF-32LE começa com FF FE 00 00)
  if (buf.length >= 4) {
    if (buf[0] === 0xFF && buf[1] === 0xFE && buf[2] === 0x00 && buf[3] === 0x00) {
      return decodeUtf32(buf.subarray(4), true);
    }
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xFE && buf[3] === 0xFF) {
      return decodeUtf32(buf.subarray(4), false);
    }
  }
  if (buf.length >= 2) {
    // BOM UTF-16LE (FF FE)
    if (buf[0] === 0xFF && buf[1] === 0xFE) {
      return buf.subarray(2).toString('utf16le');
    }
    // BOM UTF-16BE (FE FF)
    if (buf[0] === 0xFE && buf[1] === 0xFF) {
      const swapped = Buffer.from(buf.subarray(2));
      if (swapped.length % 2 === 1) swapped.subarray(0, swapped.length - 1).swap16();
      else swapped.swap16();
      return swapped.toString('utf16le');
    }
  }
  return buf.toString('utf8');
}

function containsForbiddenXmlDirective(binary) {
  const pattern = /<!DOCTYPE|<!ENTITY/i;
  if (pattern.test(decodeXmlForSecurityCheck(binary))) return true;
  if (pattern.test(binary.toString('utf8'))) return true;
  if (pattern.test(stripNullBytesAscii(binary))) return true;
  return false;
}

export class DavIntegrationService {
  constructor({
    dataDirectory,
    securityManager,
    workspaceId = '',
    fetchFn = globalThis.fetch,
    lookupFn = lookup,
    allowLocalTestEndpoints = false,
    responseLimit = 2_000_000,
    timeoutMs = 15_000,
    redirectLimit = 3
  } = {}) {
    if (!dataDirectory || !securityManager?.encrypt || !securityManager?.decrypt || typeof fetchFn !== 'function') {
      throw new Error('DavIntegrationService exige diretório, SecurityManager e fetch.');
    }
    this.file = path.join(dataDirectory, 'dav-integrations.json');
    this.dataDirectory = dataDirectory;
    this.workspaceId = String(workspaceId || path.basename(String(dataDirectory)) || 'default').trim() || 'default';
    this.security = securityManager;
    this.fetch = fetchFn;
    this.lookup = lookupFn;
    this.allowLocalTestEndpoints = allowLocalTestEndpoints === true;
    this.responseLimit = Math.max(1_024, Number(responseLimit) || 2_000_000);
    this.timeoutMs = Math.max(1_000, Number(timeoutMs) || 15_000);
    this.redirectLimit = Math.min(5, Math.max(0, Number(redirectLimit) || 0));
  }

  _aad() {
    return `dav:${this.workspaceId}`;
  }

  async init() {
    await mkdir(this.dataDirectory, { recursive: true });
  }

  defaultState() {
    return { version: 1, connections: {} };
  }

  async readRawState() {
    try {
      if (!existsSync(this.file)) return this.defaultState();
      const envelope = JSON.parse(await readFile(this.file, 'utf8'));
      if (envelope?.version !== 1 || envelope?.algorithm !== 'aes-256-gcm' || !envelope?.encrypted) throw new Error('envelope');
      let decrypted;
      try {
        decrypted = this.security.decrypt(envelope.encrypted, { aad: this._aad() });
      } catch (aadError) {
        if (envelope.aadBound === true) throw aadError;
        // Fallback retrocompatível para arquivos legados sem AAD (re-cifrado com AAD na próxima gravação).
        decrypted = this.security.decrypt(envelope.encrypted);
      }
      const state = JSON.parse(decrypted);
      return { ...this.defaultState(), ...state, connections: state?.connections || {} };
    } catch (error) {
      if (existsSync(this.file)) throw new Error('Falha ao abrir as configurações DAV cifradas.', { cause: error });
      return this.defaultState();
    }
  }

  async saveRawState(state) {
    await this.init();
    const envelope = {
      version: 1,
      algorithm: 'aes-256-gcm',
      aadBound: true,
      updatedAt: new Date().toISOString(),
      encrypted: this.security.encrypt(JSON.stringify(state), { aad: this._aad() })
    };
    const temporary = `${this.file}.tmp-${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(temporary, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }

  async resolveAndValidateUrl(value) {
    let url;
    try { url = new URL(String(value || '').trim()); }
    catch { throw davError(400, 'Informe uma URL DAV válida.'); }
    if (url.username || url.password) throw davError(400, 'A URL DAV não pode conter credenciais embutidas.');
    const isLocalTest = this.allowLocalTestEndpoints && url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname.replace(/^\[|\]$/g, ''));
    if (url.protocol !== 'https:' && !isLocalTest) throw davError(400, 'Integrações DAV exigem HTTPS.');
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if (!hostname) throw davError(400, 'Host DAV inválido.');
    let addresses;
    try {
      addresses = isIP(hostname)
        ? [{ address: hostname, family: isIP(hostname) }]
        : await this.lookup(hostname, { all: true, verbatim: true });
    } catch { throw davError(400, 'Não foi possível resolver o host DAV.'); }
    if (!addresses.length || (!isLocalTest && addresses.some(entry => isPrivateAddress(entry.address)))) {
      throw davError(400, 'O endpoint DAV deve usar endereço público seguro.');
    }
    url.hash = '';
    return {
      url,
      addresses: addresses.map(entry => ({
        address: entry.address,
        family: entry.family || isIP(entry.address) || 4
      }))
    };
  }

  async validateUrl(value) {
    return (await this.resolveAndValidateUrl(value)).url;
  }

  _pinnedTransport(url, addresses, { method, headers, body, signal }) {
    const transport = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const pinnedLookup = (_hostname, options, cb) => {
      if (typeof options === 'function') {
        cb = options;
        options = {};
      }
      const list = addresses.map(entry => ({ address: entry.address, family: entry.family || isIP(entry.address) || 4 }));
      if (options?.all) return cb(null, list);
      const chosen = list.find(entry => !options?.family || entry.family === options.family) || list[0];
      return cb(null, chosen.address, chosen.family);
    };
    return new Promise((resolve, reject) => {
      const req = transport.request(url, {
        method,
        headers,
        lookup: pinnedLookup,
        ...(url.protocol === 'https:' && !isIP(hostname) ? { servername: hostname } : {}),
        signal
      }, res => {
        const resHeaders = new Headers();
        for (const [key, val] of Object.entries(res.headers || {})) {
          if (val === undefined) continue;
          if (Array.isArray(val)) for (const item of val) resHeaders.append(key, item);
          else resHeaders.set(key, String(val));
        }
        const status = Number(res.statusCode || 0);
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: resHeaders,
          body: res
        });
      });
      req.on('error', reject);
      if (body !== undefined && body !== null) {
        req.end(body);
      } else {
        req.end();
      }
    });
  }

  async configure(typeValue, { baseUrl, username, password } = {}) {
    const type = normalizeType(typeValue);
    const url = await this.validateUrl(baseUrl);
    const normalizedUsername = String(username || '').trim();
    if (!normalizedUsername) throw davError(400, 'Informe o usuário DAV.');
    const state = await this.readRawState();
    const previous = state.connections[type];
    const effectivePassword = String(password ?? '') || previous?.password || '';
    if (!effectivePassword) throw davError(400, 'Informe a senha DAV.');
    state.connections[type] = {
      type,
      baseUrl: url.toString(),
      username: normalizedUsername,
      password: effectivePassword,
      configuredAt: previous?.configuredAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastProbeAt: null,
      lastProbeOk: null,
      lastStatus: 'configured_unverified'
    };
    await this.saveRawState(state);
    return this.getPublicStatus(type);
  }

  async getPublicStatus(typeValue) {
    const type = normalizeType(typeValue);
    const connection = (await this.readRawState()).connections[type];
    if (!connection) return { type, maturity: DAV_MATURITY, configured: false, verified: false, status: 'not_configured' };
    const url = new URL(connection.baseUrl);
    return {
      type,
      maturity: DAV_MATURITY,
      configured: true,
      verified: false,
      status: connection.lastStatus || 'configured_unverified',
      endpoint: `${url.origin}${url.pathname}`,
      usernameConfigured: Boolean(connection.username),
      lastProbeAt: connection.lastProbeAt || null,
      lastProbeOk: connection.lastProbeOk === true
    };
  }

  async probe(typeValue) {
    const type = normalizeType(typeValue);
    const state = await this.readRawState();
    const connection = state.connections[type];
    if (!connection) throw davError(400, 'Integração DAV não configurada.');
    let ok = false;
    try {
      const response = await this.request(type, '', {
        method: 'PROPFIND',
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
        expectXml: true
      });
      ok = response.status === 200 || response.status === 207;
    } catch {
      ok = false;
    }
    connection.lastProbeAt = new Date().toISOString();
    connection.lastProbeOk = ok;
    connection.lastStatus = ok ? 'endpoint_responded_unverified' : 'probe_failed';
    await this.saveRawState(state);
    return this.getPublicStatus(type);
  }

  async propfind(type, relativePath = '', { depth = '1' } = {}) {
    return this.request(type, relativePath, {
      method: 'PROPFIND',
      headers: { Depth: depth === '0' ? '0' : '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:allprop/></d:propfind>',
      expectXml: true
    });
  }

  async getResource(type, relativePath) {
    return this.request(type, relativePath, { method: 'GET' });
  }

  async putResource(type, relativePath, binary, { contentType = 'application/octet-stream' } = {}) {
    if (!Buffer.isBuffer(binary)) throw new TypeError('Transferência DAV exige Buffer.');
    return this.request(type, relativePath, { method: 'PUT', headers: { 'Content-Type': contentType }, body: binary });
  }

  async request(typeValue, relativePath, { method = 'GET', headers = {}, body, expectXml = false } = {}) {
    const type = normalizeType(typeValue);
    const normalizedMethod = String(method).toUpperCase();
    if (!ALLOWED_METHODS.has(normalizedMethod)) throw davError(405, 'Método DAV não permitido nesta foundation.');
    const connection = (await this.readRawState()).connections[type];
    if (!connection) throw davError(400, 'Integração DAV não configurada.');
    const base = await this.validateUrl(connection.baseUrl);
    const candidateUrl = new URL(String(relativePath || '').replace(/^\/+/, ''), base);
    if (!isWithinBasePath(candidateUrl, base)) throw davError(400, 'Recurso DAV fora da origem ou caminho configurado.');
    let resolved = await this.resolveAndValidateUrl(candidateUrl.toString());
    let url = resolved.url;
    let addresses = resolved.addresses;
    if (!isWithinBasePath(url, base)) throw davError(400, 'Recurso DAV fora da origem ou caminho configurado.');
    const authorization = `Basic ${Buffer.from(`${connection.username}:${connection.password}`, 'utf8').toString('base64')}`;

    for (let redirects = 0; redirects <= this.redirectLimit; redirects += 1) {
      let response;
      const requestHeaders = { ...headers, Authorization: authorization, 'User-Agent': 'ATRIUM-DAV/1.0' };
      const signal = AbortSignal.timeout(this.timeoutMs);
      try {
        response = this.fetch === globalThis.fetch
          ? await this._pinnedTransport(url, addresses, { method: normalizedMethod, headers: requestHeaders, body, signal })
          : await this.fetch(url, {
              method: normalizedMethod,
              headers: requestHeaders,
              body,
              redirect: 'manual',
              signal
            });
      } catch {
        throw davError(502, 'Não foi possível alcançar o endpoint DAV.');
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        if (typeof response.body?.resume === 'function') response.body.resume();
        if (redirects === this.redirectLimit) throw davError(400, 'O endpoint DAV excedeu o limite de redirecionamentos.');
        const location = response.headers.get('location');
        if (!location) throw davError(400, 'O endpoint DAV retornou redirecionamento inválido.');
        const redirectedUrl = new URL(location, url);
        if (!isWithinBasePath(redirectedUrl, base)) throw davError(400, 'Redirecionamento DAV fora da origem ou caminho configurado foi bloqueado.');
        const redirected = await this.resolveAndValidateUrl(redirectedUrl.toString());
        if (!isWithinBasePath(redirected.url, base)) throw davError(400, 'Redirecionamento DAV fora da origem ou caminho configurado foi bloqueado.');
        url = redirected.url;
        addresses = redirected.addresses;
        continue;
      }
      const binary = await readLimitedResponse(response, this.responseLimit);
      if (expectXml && containsForbiddenXmlDirective(binary)) {
        throw davError(400, 'Resposta XML DAV insegura ou não suportada.');
      }
      return { ok: response.ok, status: response.status, headers: response.headers, binary };
    }
    throw davError(502, 'Não foi possível concluir a operação DAV.');
  }
}
