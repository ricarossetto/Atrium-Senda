/**
 * ATRIUM — Captura do Domicílio Eletrônico pela Central de Comunicações (servidor)
 *
 * Depois do login (máquina PDPJ de eproc/PJe), a Central de Comunicações do portal
 * expõe uma API **same-origin** (`/api/v1/comunicacao`) autenticada por `Bearer`
 * anexado pela própria página. Este módulo:
 *  1. abre `/central-comunicacoes`, dispensa a navegação guiada e dispara a busca
 *     do Domicílio Eletrônico, capturando a requisição real (Bearer + base);
 *  2. repete a consulta na janela pedida (`djen=false`), paginando quando preciso;
 *  3. devolve os itens **com o texto integral** (`texto`) para normalização.
 *
 * Somente leitura: nada é marcado como lido, nenhuma ciência é dada e nenhuma
 * escrita acontece no portal.
 */

import { plural } from '../../plural.mjs';
import { sanitizeDomicilioError } from './domicilio-errors.mjs';

export const DOMICILIO_CENTRAL_PATH = '/central-comunicacoes';
export const DOMICILIO_CENTRAL_API = '/api/v1/comunicacao';
export const DOMICILIO_TAB_API = '/api/v1/domicilio-eletronico/comunicacao';
// O portal expõe dois endpoints de consulta: o da aba Domicílio
// (`/api/v1/domicilio-eletronico/comunicacao?dataInicio&dataFim` em ISO) e o da
// busca unificada (`/api/v1/comunicacao?...&djen=false`). Os dois servem.
const API_MATCH_RE = /\/api\/v1\/(?:domicilio-eletronico\/)?comunicacao(\?|$)/;

// Origens em que a Central de Comunicações pode receber o Bearer capturado.
// Qualquer outra origem, protocolo diferente de https: ou URL com credenciais
// embutidas é recusada antes de guardar a URL ou reenviar o Authorization.
export const DOMICILIO_ALLOWED_API_ORIGINS = Object.freeze([
  'https://portaldeservicos.pdpj.jus.br',
  'https://gateway.cloud.pje.jus.br'
]);
const DEFAULT_PORTAL_ORIGIN = DOMICILIO_ALLOWED_API_ORIGINS[0];

/** Devolve a URL validada (objeto URL) ou null quando a origem não é permitida. */
export function allowedDomicilioApiUrl(value, allowedOrigins = DOMICILIO_ALLOWED_API_ORIGINS) {
  let url;
  try { url = new URL(String(value || '')); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return allowedOrigins.includes(url.origin) ? url : null;
}

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function reportedTotal(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/**
 * @param {object} page página autenticada (Playwright)
 * @param {object} options
 * @param {string} options.ufOab UF da OAB do escritório (ex.: RS)
 * @param {string} options.numeroOab número da OAB (somente dígitos)
 * @param {string} options.dataInicio AAAA-MM-DD
 * @param {string} options.dataFim AAAA-MM-DD
 */
export async function captureDomicilioFromPortal(page, {
  ufOab,
  numeroOab,
  dataInicio,
  dataFim,
  maxPages = 20,
  requestTimeoutMs = 20_000,
  onProgress = () => {}
} = {}) {
  const uf = String(ufOab || '').trim().toUpperCase();
  const numero = digits(numeroOab);
  if (!uf || !numero) {
    return { status: 'failed', items: [], error: { code: 'DOMICILIO_OAB_MISSING', message: 'Informe a OAB (UF e número) do escritório para consultar a Central de Comunicações.' } };
  }

  const captured = { url: null, auth: null };
  const listener = request => {
    try {
      const url = request.url();
      if (!API_MATCH_RE.test(url)) return;
      // Requisição vinda de redirecionamento não é aproveitada: o Bearer só segue
      // para a origem que a própria página chamou diretamente.
      if (typeof request.redirectedFrom === 'function' && request.redirectedFrom()) return;
      if (!allowedDomicilioApiUrl(url)) return;
      captured.url = url;
      captured.auth = request.headers()?.authorization || captured.auth;
    } catch {
      // requisição já finalizada: ignora
    }
  };
  page.on?.('request', listener);

  try {
    onProgress({ phase: 'central', action: 'Abrindo a Central de Comunicações do Domicílio Eletrônico...' });
    const base = allowedDomicilioApiUrl(page.url?.()) || new URL(DEFAULT_PORTAL_ORIGIN);
    await page.goto(`${base.origin}${DOMICILIO_CENTRAL_PATH}`, { waitUntil: 'commit', timeout: 90_000 }).catch(() => {});
    await page.waitForTimeout(8_000);

    // Navegação guiada ("Pular") pode cobrir os filtros.
    const skip = page.getByRole('button', { name: 'Pular' }).first();
    if (await skip.count().catch(() => 0)) {
      await skip.click().catch(() => {});
      await page.waitForTimeout(1_200);
    }
    const tab = page.getByText('Domicílio Eletrônico', { exact: true }).first();
    if (await tab.count().catch(() => 0)) {
      await tab.click().catch(() => {});
      await page.waitForTimeout(2_000);
    }
    for (let attempt = 1; attempt <= 2 && !captured.url; attempt += 1) {
      const buscar = page.getByRole('button', { name: /Buscar/ }).first();
      if (await buscar.count().catch(() => 0)) await buscar.click().catch(() => {});
      await page.waitForTimeout(attempt === 1 ? 12_000 : 8_000);
    }
    const capturedUrl = allowedDomicilioApiUrl(captured.url);
    if (!capturedUrl || !captured.auth) {
      return {
        status: 'failed',
        items: [],
        error: {
          code: 'DOMICILIO_CENTRAL_UNAVAILABLE',
          message: 'A Central de Comunicações não expôs a consulta autenticada nesta execução. Nada foi lido.'
        }
      };
    }

    const apiBase = capturedUrl.origin + capturedUrl.pathname;
    const isTabApi = capturedUrl.pathname.includes(DOMICILIO_TAB_API);
    const collected = [];
    const seen = new Set();
    let total = null;
    let partial = false;
    let partialStatus = 0;
    let complete = false;
    let incompleteMessage = '';
    const limit = Math.max(1, Number(maxPages) || 20);
    for (let pagina = 0; pagina < limit; pagina += 1) {
      const params = new URL(capturedUrl.href).searchParams;
      if (isTabApi) {
        params.set('dataInicio', `${dataInicio}T00:00:00Z`);
        params.set('dataFim', `${dataFim}T23:59:59Z`);
      } else {
        params.set('numeroProcesso', '');
        params.set('ufOab', uf);
        params.set('numeroOab', numero);
        params.set('dataDisponibilizacaoInicio', String(dataInicio));
        params.set('dataDisponibilizacaoFim', String(dataFim));
        params.set('djen', 'false');
      }
      params.delete('pagina');
      if (isTabApi) {
        if (pagina > 0) params.set('pagina', String(pagina));
      } else {
        params.set('pagina', String(pagina + 1));
      }
      const requestUrl = allowedDomicilioApiUrl(`${apiBase}?${params.toString()}`);
      if (!requestUrl) {
        return { status: 'failed', items: [], error: { code: 'DOMICILIO_CENTRAL_ORIGIN_BLOCKED', message: 'A consulta da Central de Comunicações apontou para uma origem não permitida. Nada foi lido.' } };
      }
      // `redirect: 'error'` recusa qualquer redirecionamento, para o Bearer nunca
      // seguir a outra origem.
      const payload = await page.evaluate(async ({ url, auth, timeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetch(url, { credentials: 'include', redirect: 'error', headers: { accept: 'application/json', authorization: auth }, signal: controller.signal });
          const json = await response.json().catch(() => null);
          return { status: response.status, json };
        } catch (error) {
          return { status: 0 };
        } finally {
          clearTimeout(timer);
        }
      }, { url: requestUrl.href, auth: captured.auth, timeoutMs: requestTimeoutMs });

      if (payload.status !== 200 || !payload.json) {
        if (pagina > 0) {
          partial = true;
          partialStatus = payload.status || 0;
          break;
        }
        if (pagina === 0) {
          return {
            status: 'failed',
            items: [],
            error: sanitizeDomicilioError({ code: 'DOMICILIO_CENTRAL_HTTP', statusCode: payload.status })
          };
        }
        break;
      }
      const dados = payload.json?.dadosResposta;
      const items = Array.isArray(dados?.items) ? dados.items
        : (Array.isArray(dados?.comunicacoes) ? dados.comunicacoes
          : (Array.isArray(dados) ? dados : null));
      if (!items) {
        const error = { code: 'DOMICILIO_CENTRAL_RESPONSE_INVALID', message: 'A Central de Comunicações retornou uma lista em formato inesperado. Janela mantida para nova tentativa.' };
        if (pagina === 0) return { status: 'failed', items: [], error };
        partial = true;
        incompleteMessage = error.message;
        break;
      }
      total = reportedTotal(Object.hasOwn(dados, 'count') ? dados.count : payload.json?.count);
      const nextPageReported = [dados, payload.json].some(info =>
        info?.hasNext === true || info?.hasNextPage === true || info?.hasMore === true || info?.last === false
        || (reportedTotal(info?.nextPage) !== null && Number(info.nextPage) > pagina)
        || (reportedTotal(info?.totalPages) !== null && Number(info.totalPages) > pagina + 1));
      let added = 0;
      for (const item of items) {
        const key = String(item?.numeroComunicacao || item?.hash || `${item?.numero_processo}|${item?.datadisponibilizacao}`);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        collected.push(item);
        added += 1;
      }
      if (total !== null && collected.length >= total) {
        complete = collected.length === total && !nextPageReported;
        break;
      }
      if (items.length === 0) { complete = total === null && !nextPageReported; break; }
      if (added === 0) break;
    }

    if (!complete && !partial) {
      partial = true;
      incompleteMessage = 'A paginação da Central de Comunicações não terminou. Janela mantida para nova tentativa.';
    }
    onProgress({ phase: 'capture', action: `${collected.length} ${plural(collected.length, 'comunicação', 'comunicações')} ${plural(collected.length, 'lida', 'lidas')} na Central (janela ${dataInicio} a ${dataFim}).` });
    if (partial) {
      onProgress({ phase: 'capture', action: `Leitura parcial na Central: ${collected.length} ${plural(collected.length, 'comunicação', 'comunicações')} ${plural(collected.length, 'lida', 'lidas')}. ${incompleteMessage || `Falha HTTP ${partialStatus || 'sem resposta'}.`}` });
      return {
        status: 'partial',
        items: collected,
        total,
        api: apiBase,
        error: {
          code: 'DOMICILIO_CENTRAL_PARTIAL',
          message: incompleteMessage || `A Central de Comunicações respondeu ${partialStatus || 'sem resposta'} durante a paginação. Janela mantida para nova tentativa.`
        }
      };
    }
    return { status: 'ok', items: collected, total, api: apiBase };
  } catch (error) {
    return { status: 'failed', items: [], error: sanitizeDomicilioError({ code: 'DOMICILIO_CENTRAL_ERROR' }) };
  } finally {
    page.off?.('request', listener);
  }
}

/**
 * Converte o item da Central para o contrato do normalizador, preservando o
 * **texto integral** declarado pela fonte.
 */
export function mapPortalItemToDomicilio(item) {
  const processo = item?.numeroprocessocommascara || item?.numero_processo || '';
  return {
    numeroComunicacao: item?.numeroComunicacao || item?.hash || '',
    numeroProcesso: digits(processo),
    tribunalOrigem: item?.siglaTribunal || item?.tribunal || '',
    tipoComunicacao: item?.tipoDocumento || item?.nomeClasse || 'Comunicação',
    tipoIntimacao: item?.tipoDocumento || '',
    dataComunicacao: item?.datadisponibilizacao || item?.dataDisponibilizacao || '',
    prazo: item?.prazo ?? '',
    dataFinalCiencia: item?.dataFinalCiencia ?? '',
    texto: item?.texto || '',
    meioEnvio: item?.meio || item?.meiocompleto || '',
    link: item?.link || '',
    hash: item?.hash || '',
    destinatarios: item?.destinatarios || null,
    representantes: Array.isArray(item?.destinatarioadvogados) ? item.destinatarioadvogados : []
  };
}
