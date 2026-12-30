/**
 * Pré-carregado no servidor de teste (NODE_OPTIONS=--import): nenhuma requisição sai da máquina.
 * O DJEN responde o que estiver em R40B_DJEN_FILE (`fail` ou `ok`); o resto da rede externa falha.
 */
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const LOCAL = /^(?:localhost|127\.[\d.]+|::1|\[::1\]|0\.0\.0\.0)$/;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (LOCAL.test(url.hostname)) return realFetch(input, init);
  if (url.hostname === 'comunicaapi.pje.jus.br' && process.env.R40B_DJEN_FILE) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const mode = readFileSync(process.env.R40B_DJEN_FILE, 'utf8').trim();
    return mode === 'ok'
      ? new Response(JSON.stringify({ status: 'success', count: 0, items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : new Response('{}', { status: 400 });
  }
  throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('rede externa bloqueada no teste'), { code: 'ENETUNREACH' }) });
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function blocked(...args) {
  const first = Array.isArray(args[0]) ? args[0] : args;
  const target = first[0] && typeof first[0] === 'object' ? first[0] : { host: typeof first[1] === 'string' ? first[1] : '' };
  if (!target.path && target.host && !LOCAL.test(target.host)) {
    process.nextTick(() => this.destroy(Object.assign(new Error('rede externa bloqueada no teste'), { code: 'ENETUNREACH' })));
    return this;
  }
  return connect.apply(this, args);
};
syncBuiltinESMExports();
