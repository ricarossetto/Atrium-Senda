/**
 * ATRIUM Sovereign Judicial Connectivity — Eproc Movements & Events Parser
 *
 * Generic, zero-DOM-dependency HTML parser for process movement timeline
 * across the eproc family.
 */

import { formatStrictIsoDateTime } from '../../../core/strict-date.mjs';

const DATE_TIME_REGEX = /(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/;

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
  const decoded = decodeHrefEntities(raw).replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!decoded || decoded.includes('\\') || /^\/\//.test(decoded)) return false;
  const beforeDelimiter = decoded.split(/[/?#]/, 1)[0];
  if (beforeDelimiter.includes(':')) {
    return /^https:\/\/[^/?#]+/i.test(decoded);
  }
  const pathPart = decoded.split(/[?#]/, 1)[0];
  return /^(?:\/[a-z0-9_./%-]*|[a-z0-9_.-]+(?:\/[a-z0-9_./%-]*)*)$/i.test(pathPart);
}

function cleanText(value) {
  let text = String(value || '');
  if (text.includes('<')) text = text.replace(/<[^<>]+>/g, ' ');
  if (text.includes('&')) {
    text = text
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
  }
  return text.replace(/\s{2,}|[^\S ]/g, ' ').trim();
}

function parseBrDateToIso(dateStr) {
  if (!dateStr) return null;
  const m = String(dateStr).match(DATE_TIME_REGEX);
  if (!m) return null;
  const [_, day, month, year, hours = '12', minutes = '00', seconds = '00'] = m;
  const formatted = formatStrictIsoDateTime(year, month, day, hours, minutes, seconds);
  return formatted ? `${formatted}-03:00` : null;
}

export function parseEprocMovements(html) {
  if (!html || typeof html !== 'string') return [];
  const movements = [];

  // Target table#tblEventos if present (standard eproc events table)
  const tblMatch = html.match(/<table[^>]+id=["']tblEventos["'][^>]*>([\s\S]*?)<\/table>/i);
  const targetHtml = tblMatch ? tblMatch[1] : html;

  const trMatches = targetHtml.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];

  // Check header row for column mapping
  let colDocsIdx = -1;
  let colUserIdx = -1;
  const headerRowMatch = targetHtml.match(/<tr[^>]*>[\s\S]*?<th[\s\S]*?<\/tr>/i);
  if (headerRowMatch) {
    const thCells = (headerRowMatch[0].match(/<th[^>]*>[\s\S]*?<\/th>/gi) || []).map(cleanText);
    thCells.forEach((h, idx) => {
      if (/Documento/i.test(h)) colDocsIdx = idx;
      else if (/Usu[aá]rio/i.test(h)) colUserIdx = idx;
    });
  }

  for (const tr of trMatches) {
    if (tr.includes('<th') && !tr.includes('<td')) continue;

    const rawCells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
    if (rawCells.length < 3) continue;

    const cells = rawCells.map(cleanText);

    // First cell sequence number: e.g. "18", "18&nbsp;"
    const seqMatch = cells[0].match(/^\d+/);
    if (!seqMatch) continue;

    const sequence = Number(seqMatch[0]);
    const rawDate = cells[1] || '';
    const occurredAt = parseBrDateToIso(rawDate);

    // Clean inline tooltip scripts and handlers from description
    const descRaw = rawCells[2]
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/if\s*\(window\.carregarTooltip[\s\S]*?}\s*}\s*}/gi, '');
    const description = cleanText(descRaw);

    const user = colUserIdx > -1 ? (cells[colUserIdx] || '') : (cells.length > 4 ? cells[3] : '');

    // Extract any document links attached to this event row (linear two-stage scan)
    const docLinks = [];
    const trLower = tr.toLowerCase();
    let nextClose = trLower.indexOf('</a>', 0);
    if (nextClose !== -1) {
      const aOpenRe = /<a\b[^<>]*>/gi;
      let aMatch;
      while ((aMatch = aOpenRe.exec(tr)) !== null) {
        const openTag = aMatch[0];
        const bodyStart = aMatch.index + openTag.length;
        if (nextClose < bodyStart) {
          nextClose = trLower.indexOf('</a>', bodyStart);
          if (nextClose === -1) break;
        }
        const hrefMatch = openTag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        const rawHref = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? '') : '';
        if (!rawHref || !isSafeEprocHref(rawHref) || !/(?:documento|anexo|download|processo_documento|acessar_documento)/i.test(rawHref)) continue;
        const body = tr.slice(bodyStart, nextClose);
        docLinks.push({
          url: rawHref.replace(/&amp;/g, '&'),
          title: cleanText(body) || 'Documento'
        });
        aOpenRe.lastIndex = nextClose + 4;
      }
    }

    // If no anchor matches but a document column exists with text codes (e.g. INIC1, DEC2)
    if (docLinks.length === 0 && colDocsIdx > -1 && cells[colDocsIdx]) {
      const docCode = cells[colDocsIdx].trim();
      if (docCode && docCode.length <= 30 && !/nenhum/i.test(docCode)) {
        docLinks.push({
          url: null,
          title: docCode
        });
      }
    }

    movements.push({
      sequence,
      rawDate,
      occurredAt,
      description,
      user,
      documents: docLinks
    });
  }

  return movements.sort((a, b) => b.sequence - a.sequence);
}
