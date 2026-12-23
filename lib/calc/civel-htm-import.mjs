import { parseDec, toFixedString } from './decimal.mjs';
import { plural } from '../plural.mjs';
import { partsFromIso } from './calendar.mjs';

export class HtmImportCivelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HtmImportCivelError';
  }
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeBrDateToIso(text) {
  const m = /\b(\d{2})\/(\d{2})\/(\d{4})\b/.exec(text);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  try {
    partsFromIso(iso);
    return iso;
  } catch {
    return null;
  }
}

function extractMoneyCandidate(text) {
  const m = /-?(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})/.exec(text);
  if (!m) return null;
  try {
    const normalized = m[1].replace(/\./g, '').replace(',', '.');
    const dec = parseDec(normalized);
    const absDec = dec < 0n ? -dec : dec;
    if (absDec <= 0n) return null;
    return toFixedString(absDec, 2);
  } catch {
    return null;
  }
}

/**
 * Audita e repara arquivos .htm/.html salvos de planilhas legadas (incluindo links
 * http:// quebrados em arquivos anteriores a 01/06/2023) e extrai itens tabulares
 * com data e valor para reimportação limpa na planilha cível do ATRIUM.
 */
export function auditLegacyHtmSheet(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
    throw new HtmImportCivelError('Informe o conteúdo HTML da planilha para análise.');
  }
  const avisos = [];
  const httpMatches = rawHtml.match(/http:\/\//gi) || [];
  const detectedHttpLegacyUrls = httpMatches.length;
  const affectedByPre2023SslBug = detectedHttpLegacyUrls > 0;

  if (affectedByPre2023SslBug) {
    avisos.push(
      `Detectadas ${detectedHttpLegacyUrls} ${plural(detectedHttpLegacyUrls, 'referência', 'referências')} "http://" legadas (arquivos salvos antes de 01/06/2023). O HTML reparado converte automaticamente para "https://".`
    );
  }

  const charsetMatch = /charset=([a-zA-Z0-9_-]+)/i.exec(rawHtml);
  const detectedCharsetHint = charsetMatch ? charsetMatch[1].toLowerCase() : null;
  if (rawHtml.includes('Ã¡') || rawHtml.includes('Ã§') || rawHtml.includes('Ã©')) {
    avisos.push('Possível divergência de acentuação (UTF-8 vs ISO-8859-1) detectada; confira as descrições antes de usar.');
  }

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml);
  const pageTitle = titleMatch ? stripTags(titleMatch[1]) : 'Planilha importada';

  const summaryRows = [];
  const extractedItems = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRegex.exec(rawHtml)) !== null) {
    const rowHtml = trMatch[1];
    const cells = [];
    const cellRegex = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      const cleaned = stripTags(cellMatch[1]);
      if (cleaned) cells.push(cleaned);
    }

    if (cells.length === 2 && cells[0].length <= 80 && cells[1].length <= 80) {
      summaryRows.push({ rotulo: cells[0], valor: cells[1] });
    }

    if (cells.length >= 3) {
      const joined = cells.join(' | ');
      const isoDate = normalizeBrDateToIso(joined);
      const amount = extractMoneyCandidate(joined);
      if (isoDate && amount) {
        const isTotalLine = /\b(total|subtotal|consolidado|l[ií]quido)\b/i.test(cells[0]);
        if (!isTotalLine) {
          const isCusta = /custa|despesa/i.test(joined);
          const isAmort = /amortiza|pagamento|abati|cr[eé]dito|desconto/i.test(joined);
          const descricao = cells.find(c => !normalizeBrDateToIso(c) && !extractMoneyCandidate(c))
            || `Parcela ${extractedItems.length + 1}`;
          extractedItems.push({
            id: `htm-${extractedItems.length + 1}`,
            especie: isCusta ? 'custas' : isAmort ? 'amortizacao' : 'debito',
            descricao: descricao.slice(0, 120),
            data: isoDate,
            valor: amount,
            jurosDe: isoDate
          });
        }
      }
    }
  }

  if (extractedItems.length === 0) {
    avisos.push('Nenhuma linha de parcela com Data (DD/MM/AAAA) e Valor (0,00) reconhecida automaticamente nas tabelas deste HTML.');
  }

  const upgradedHtml = affectedByPre2023SslBug ? rawHtml.replace(/http:\/\//gi, 'https://') : rawHtml;
  const repairedHtml = sanitizeRepairedLegacyHtm(upgradedHtml);

  return {
    modalidade: 'auditoria_htm',
    pageTitle,
    detectedCharsetHint,
    detectedHttpLegacyUrls,
    affectedByPre2023SslBug,
    summaryRows: summaryRows.slice(0, 25),
    extractedItems,
    avisos,
    repairedHtml
  };
}

const URL_ATTRS_NEUTRALIZE_HASH = new Set(['href', 'action', 'formaction']);
const URL_ATTRS_REMOVE_IF_UNSAFE = new Set(['xlink:href', 'src', 'data']);
const SAFE_URL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const BLOCKED_ACTIVE_OPEN_TAGS = new Set(['script', 'style', 'link', 'iframe', 'object', 'embed', 'svg', 'math', 'base', 'frameset', 'frame']);

function decodeHtmlEntitiesForSchemeCheck(value) {
  let decoded = String(value || '');
  for (let pass = 0; pass < 3; pass += 1) {
    const next = decoded
      .replace(/&#x([0-9a-f]+);?/gi, (_match, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      })
      .replace(/&#(\d+);?/g, (_match, dec) => {
        const code = parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      })
      .replace(/&colon;/gi, ':')
      .replace(/&tab;/gi, '\t')
      .replace(/&newline;/gi, '\n')
      .replace(/&lpar;/gi, '(')
      .replace(/&rpar;/gi, ')')
      .replace(/&bsol;/gi, '\\')
      .replace(/&commat;/gi, '@')
      .replace(/&amp;/gi, '&');
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function isSafeLegacyHtmUrl(rawValue) {
  const decoded = decodeHtmlEntitiesForSchemeCheck(rawValue);
  // Remove controles ASCII/C1 e espaços antes de inspecionar o esquema (ex.: java\tscript:)
  const compact = decoded.replace(/[\u0000-\u0020\u007f-\u009f]+/g, '').toLowerCase();
  if (!compact || compact.startsWith('#') || compact.startsWith('/') || compact.startsWith('./') || compact.startsWith('../')) {
    return true;
  }
  if (compact.startsWith('javascript:') || compact.startsWith('vbscript:') || compact.startsWith('data:')) {
    return false;
  }
  const schemeMatch = compact.match(/^([a-z][a-z0-9+.-]*:)/);
  if (!schemeMatch) return true;
  return SAFE_URL_SCHEMES.has(schemeMatch[1]);
}

function sanitizeOpenTagAttributes(tagName, attrSource, selfClosing) {
  const lowerTag = String(tagName || '').toLowerCase();
  if (BLOCKED_ACTIVE_OPEN_TAGS.has(lowerTag)) {
    return '';
  }

  const cleanAttrs = [];
  const seenAttrs = new Set();
  const metaHttpEquivs = [];
  const metaContents = [];
  let i = 0;
  const len = attrSource.length;

  while (i < len) {
    // Pula espaços e barras usadas como separadores de atributo (ex.: <img/onerror=...>)
    while (i < len && /[\s/]/.test(attrSource[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>"']/.test(attrSource[i])) i += 1;
    const rawName = attrSource.slice(nameStart, i);
    if (!rawName) {
      i += 1;
      continue;
    }

    while (i < len && /\s/.test(attrSource[i])) i += 1;
    let hasValue = false;
    let quote = '';
    let rawValue = '';

    if (i < len && attrSource[i] === '=') {
      hasValue = true;
      i += 1;
      while (i < len && /\s/.test(attrSource[i])) i += 1;
      if (i < len && (attrSource[i] === '"' || attrSource[i] === "'")) {
        quote = attrSource[i];
        i += 1;
        const valStart = i;
        while (i < len && attrSource[i] !== quote) i += 1;
        rawValue = attrSource.slice(valStart, i);
        if (i < len && attrSource[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(attrSource[i])) i += 1;
        rawValue = attrSource.slice(valStart, i);
      }
    }

    const lowerName = rawName.toLowerCase();

    // Em <meta>, registra TODAS as ocorrências de http-equiv e content antes do descarte first-wins
    if (lowerTag === 'meta') {
      if (lowerName === 'http-equiv') metaHttpEquivs.push(hasValue ? rawValue : '');
      else if (lowerName === 'content') metaContents.push(hasValue ? rawValue : '');
    }

    // Regra HTML5 first-wins: descarta atributos duplicados na reconstrução da tag
    if (seenAttrs.has(lowerName)) {
      continue;
    }
    seenAttrs.add(lowerName);

    // Descarta qualquer manipulador de evento inline e srcdoc
    if (/^on[a-z0-9_-]*$/.test(lowerName) || lowerName === 'srcdoc') {
      continue;
    }

    if (lowerName === 'style' && hasValue) {
      const cssUnescaped = decodeHtmlEntitiesForSchemeCheck(rawValue).replace(
        /\\([0-9a-fA-F]{1,6})\s?|\\([\s\S])/g,
        (_, hex, ch) => {
          if (hex) {
            const cp = parseInt(hex, 16);
            return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
          }
          return ch || '';
        }
      );
      const decodedStyle = cssUnescaped
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/[\u0000-\u0020\u007f-\u009f]+/g, '')
        .toLowerCase();
      if (/(?:url\(|expression\(|javascript:|vbscript:|behavior:|@import|-moz-binding)/.test(decodedStyle)) {
        continue;
      }
    }

    if (hasValue && (URL_ATTRS_NEUTRALIZE_HASH.has(lowerName) || URL_ATTRS_REMOVE_IF_UNSAFE.has(lowerName))) {
      if (!isSafeLegacyHtmUrl(rawValue)) {
        if (URL_ATTRS_NEUTRALIZE_HASH.has(lowerName)) {
          cleanAttrs.push(`${rawName}="#"`);
        }
        continue;
      }
    }

    if (!hasValue) {
      cleanAttrs.push(rawName);
    } else if (quote) {
      cleanAttrs.push(`${rawName}=${quote}${rawValue}${quote}`);
    } else {
      cleanAttrs.push(`${rawName}=${rawValue}`);
    }
  }

  if (lowerTag === 'meta') {
    if (metaHttpEquivs.length > 1 || metaContents.length > 1) {
      return '';
    }
    for (const rawEquiv of metaHttpEquivs) {
      const decodedEquiv = decodeHtmlEntitiesForSchemeCheck(rawEquiv)
        .replace(/[\u0000-\u0020\u007f-\u009f]+/g, '')
        .toLowerCase();
      if (!decodedEquiv || decodedEquiv.includes('refresh') || decodedEquiv !== 'content-type') {
        return '';
      }
    }
    for (const rawContent of metaContents) {
      const decodedRaw = decodeHtmlEntitiesForSchemeCheck(rawContent);
      const decodedCompact = decodedRaw
        .replace(/[\u0000-\u0020\u007f-\u009f]+/g, '')
        .toLowerCase();
      if (
        decodedCompact.includes('url=')
        || /(?:javascript:|data:|vbscript:|https?:)/.test(decodedCompact)
        || /^\s*\d+\s*;/.test(decodedRaw)
        || /^\d+;/.test(decodedCompact)
      ) {
        return '';
      }
    }
  }

  const attrsPart = cleanAttrs.length ? ` ${cleanAttrs.join(' ')}` : '';
  return `<${tagName}${attrsPart}${selfClosing ? ' /' : ''}>`;
}

function sanitizeTagsInHtml(html) {
  let out = '';
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    // Preserva comentários, declarações (<!DOCTYPE ...>) e tags de fechamento (</...>)
    const nextChar = html[lt + 1] || '';
    if (!/[a-zA-Z]/.test(nextChar)) {
      const gt = html.indexOf('>', lt + 1);
      if (gt === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, gt + 1);
      i = gt + 1;
      continue;
    }

    // Lê nome da tag de abertura
    let cursor = lt + 1;
    while (cursor < len && /[a-zA-Z0-9:_-]/.test(html[cursor])) cursor += 1;
    const tagName = html.slice(lt + 1, cursor);

    // Encontra o '>' de fechamento respeitando aspas de atributo
    let quote = '';
    let gt = -1;
    for (let j = cursor; j < len; j += 1) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = j;
        break;
      }
    }

    if (gt === -1) {
      out += html.slice(lt);
      break;
    }

    let inner = html.slice(cursor, gt);
    const trimmedRight = inner.trimEnd();
    const selfClosing = trimmedRight.endsWith('/') && !trimmedRight.endsWith('=/');
    if (selfClosing) {
      inner = trimmedRight.slice(0, -1);
    }

    out += sanitizeOpenTagAttributes(tagName, inner, selfClosing);
    i = gt + 1;
  }

  return out;
}

function stripActiveBlocks(html) {
  let clean = html;
  clean = clean.replace(/<(script|style|iframe|object|svg|math|frameset)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  clean = clean.replace(/<\/?(?:script|style|link|iframe|object|embed|svg|math|base|frameset|frame)\b[^>]*>/gi, '');
  return clean;
}

function sanitizeRepairedLegacyHtm(html) {
  let clean = String(html || '');
  for (let pass = 0; pass < 10; pass += 1) {
    const prev = clean;
    clean = stripActiveBlocks(clean);
    clean = sanitizeTagsInHtml(clean);
    if (clean === prev) break;
  }
  return clean;
}
