/**
 * ATRIUM — Leitura limitada de corpo HTTP para proteção contra respostas excessivas.
 */

export const DEFAULT_MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

function tooLargeError(maxBytes, label = 'resposta HTTP') {
  const err = new Error(`Tamanho da ${label} excedeu o limite permitido (${maxBytes} bytes).`);
  err.code = 'RESPONSE_TOO_LARGE';
  return err;
}

export async function readResponseTextWithLimit(response, { maxBytes = DEFAULT_MAX_HTTP_BODY_BYTES, label = 'resposta HTTP' } = {}) {
  const limit = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_HTTP_BODY_BYTES);
  const contentLengthHeader = response?.headers?.get?.('content-length');
  if (contentLengthHeader != null && contentLengthHeader !== '') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > limit) {
      await response.body?.cancel?.().catch?.(() => {});
      throw tooLargeError(limit, label);
    }
  }

  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > limit) {
            await reader.cancel().catch(() => {});
            throw tooLargeError(limit, label);
          }
          text += decoder.decode(value, { stream: true });
        }
      }
      text += decoder.decode();
      return text;
    } catch (error) {
      if (error?.code === 'RESPONSE_TOO_LARGE') throw error;
      await reader.cancel().catch(() => {});
      throw error;
    }
  }

  if (typeof response?.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(String(text || ''), 'utf8') > limit) {
      throw tooLargeError(limit, label);
    }
    return text;
  }

  return '';
}

export async function readResponseJsonWithLimit(response, options = {}) {
  const limit = Math.max(1024, Number(options.maxBytes) || DEFAULT_MAX_HTTP_BODY_BYTES);
  if (response?.body && typeof response.body.getReader === 'function') {
    const text = await readResponseTextWithLimit(response, options);
    return JSON.parse(text);
  }
  if (typeof response?.text === 'function') {
    const text = await readResponseTextWithLimit(response, options);
    return JSON.parse(text);
  }
  if (typeof response?.json === 'function') {
    const parsed = await response.json();
    if (parsed !== null && parsed !== undefined) {
      const serialized = JSON.stringify(parsed);
      if (serialized && Buffer.byteLength(serialized, 'utf8') > limit) {
        throw tooLargeError(limit, options.label);
      }
    }
    return parsed;
  }
  return null;
}

export function wrapResponseWithBodyLimit(response, { maxBytes = DEFAULT_MAX_HTTP_BODY_BYTES, label = 'resposta HTTP' } = {}) {
  if (!response || typeof response !== 'object') return response;
  return new Proxy(response, {
    get(target, prop) {
      if (prop === 'text' && typeof target.text === 'function') {
        return () => readResponseTextWithLimit(target, { maxBytes, label });
      }
      if (prop === 'json' && typeof target.json === 'function') {
        return () => readResponseJsonWithLimit(target, { maxBytes, label });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}
