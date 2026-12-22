/**
 * ATRIUM Sovereign Judicial Connectivity — Eproc Document Metadata Parser
 *
 * Generic, zero-DOM-dependency HTML parser for document metadata listings
 * across the eproc family.
 */

function cleanText(value) {
  return String(value || '')
    .replace(/<[^<>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s{2,}|[^\S ]/g, ' ')
    .trim();
}

const DOC_HREF_RE = /(?:acao=acessar_documento|acao=processo_documento|acao=arvore_documento|id_documento=|num_documento=|download)/i;

const HREF_NAMED_ENTITIES = Object.freeze({
  colon: ':',
  tab: '\t',
  newline: '\n',
  amp: '&',
  sol: '/',
  bsol: '\\',
  quest: '?',
  num: '#',
  lpar: '(',
  rpar: ')',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' '
});

function decodeHrefEntities(value) {
  let current = String(value || '');
  for (let i = 0; i < 4; i += 1) {
    const next = current
      .replace(/&#(\d+);?|&#x([0-9a-f]+);?/gi, (_, dec, hex) => {
        const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
        if (!Number.isFinite(code) || code < 0 || code > 0x10FFFF) return '';
        return String.fromCodePoint(code);
      })
      .replace(/&([a-z]+);?/gi, (full, name) => {
        const replacement = HREF_NAMED_ENTITIES[name.toLowerCase()];
        return replacement !== undefined ? replacement : full;
      });
    if (next === current) break;
    current = next;
  }
  return current;
}

function isSafeEprocHref(rawHref) {
  const raw = String(rawHref || '').trim();
  if (!raw) return false;
  const normalized = decodeHrefEntities(raw).replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!normalized || normalized.includes('\\') || /^\/\//.test(normalized)) return false;
  const beforeDelimiter = normalized.split(/[/?#]/, 1)[0];
  if (beforeDelimiter.includes(':')) {
    return /^https:\/\/[^/?#]+/i.test(normalized);
  }
  const pathPart = normalized.split(/[?#]/, 1)[0];
  return /^(?:\/[a-z0-9_./%-]*|[a-z0-9_.-]+(?:\/[a-z0-9_./%-]*)*)$/i.test(pathPart);
}

function extractDocumentAnchorLinks(html) {
  const results = [];
  if (!html.includes('</a>') && !html.includes('</A>')) return results;

  const openRe = /<a\b[^<>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^<>]*>/gi;
  const closeRe = /<\/a>/gi;
  let nextClose = -1;
  let match;
  while ((match = openRe.exec(html)) !== null) {
    const rawHref = match[1] ?? match[2] ?? '';
    if (!rawHref || !isSafeEprocHref(rawHref) || !DOC_HREF_RE.test(rawHref)) continue;

    const bodyStart = match.index + match[0].length;
    if (nextClose < bodyStart) {
      closeRe.lastIndex = bodyStart;
      const closeMatch = closeRe.exec(html);
      if (!closeMatch) break;
      nextClose = closeMatch.index;
    }

    const fullTag = html.slice(match.index, nextClose + 4);
    results.push({ rawHref, fullTag });
    openRe.lastIndex = nextClose + 4;
  }
  return results;
}

export function parseEprocDocuments(html) {
  if (!html || typeof html !== 'string') return [];
  const documents = [];
  const seenIds = new Set();

  // 1. Matches links with acao=acessar_documento or doc= or id_documento= (linear two-stage scan)
  const linkMatches = extractDocumentAnchorLinks(html);

  for (const { rawHref, fullTag: aTag } of linkMatches) {
    const href = rawHref.replace(/&amp;/g, '&');
    const title = cleanText(aTag) || 'Documento';

    // Ignore tree overview or general listing/report links without specific document reference
    if (/(?:arvore_documento_listar|processo_documento_listar)/i.test(href) && !/[?&](?:doc|id_documento|num_documento)=/i.test(href)) continue;

    const idParamMatch = href.match(/[?&](?:id_documento|num_documento|doc|id)=([a-zA-Z0-9_-]+)/i);
    const docId = idParamMatch ? idParamMatch[1] : null;

    if (docId && seenIds.has(docId)) continue;
    if (docId) seenIds.add(docId);

    const isPdf = /\.pdf\b|tipo=pdf/i.test(href) || /\.pdf\b/i.test(title);

    documents.push({
      id: docId || `doc_${documents.length + 1}`,
      title,
      type: isPdf ? 'PDF' : 'ANEXO',
      accessUrl: href,
      availability: /sigilo|restrito|bloqueado/i.test(aTag) ? 'restricted' : 'available'
    });
  }

  // 2. If no anchor links found, check for document badges/codes in table cells (e.g. INIC1, DEC2)
  if (documents.length === 0) {
    const docBadges = html.match(/<td>\s*([A-Z]{3,8}\d{1,4})\s*<\/td>/gi) || [];
    for (const badge of docBadges) {
      const codeMatch = badge.match(/>\s*([A-Z0-9_-]{3,20})\s*</);
      if (codeMatch && !/^(?:CPF|CNPJ|OAB|SIM|NAO|NÃO)$/i.test(codeMatch[1])) {
        const docId = codeMatch[1];
        if (!seenIds.has(docId)) {
          seenIds.add(docId);
          documents.push({
            id: docId,
            title: docId,
            type: 'ANEXO',
            accessUrl: null,
            availability: 'available'
          });
        }
      }
    }
  }

  return documents;
}
