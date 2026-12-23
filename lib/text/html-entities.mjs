/**
 * Decodificação de entidades HTML para o teor de publicações no servidor
 * (e-mail, texto puro e leitura de fontes que entregam HTML).
 *
 * Cobre o conjunto Latin-1, pontuação e símbolos usados nos portais
 * judiciais. Entidades desconhecidas são preservadas, nunca descartadas.
 */

const ENTITY_MAP = Object.freeze({
  quot: '"', amp: '&', apos: "'", lt: '<', gt: '>', nbsp: ' ',
  iexcl: '¡', cent: '¢', pound: '£', curren: '¤', yen: '¥', brvbar: '¦', sect: '§', uml: '¨',
  copy: '©', ordf: 'ª', laquo: '«', not: '¬', shy: '­', reg: '®', macr: '¯', deg: '°',
  plusmn: '±', sup2: '²', sup3: '³', acute: '´', micro: 'µ', para: '¶', middot: '·',
  cedil: '¸', sup1: '¹', ordm: 'º', raquo: '»', frac14: '¼', frac12: '½', frac34: '¾',
  iquest: '¿', Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å',
  AElig: 'Æ', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë', Igrave: 'Ì',
  Iacute: 'Í', Icirc: 'Î', Iuml: 'Ï', ETH: 'Ð', Ntilde: 'Ñ', Ograve: 'Ò', Oacute: 'Ó',
  Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', times: '×', Oslash: 'Ø', Ugrave: 'Ù', Uacute: 'Ú',
  Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý', THORN: 'Þ', szlig: 'ß', agrave: 'à', aacute: 'á',
  acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç', egrave: 'è',
  eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï',
  eth: 'ð', ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö',
  divide: '÷', oslash: 'ø', ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý',
  thorn: 'þ', yuml: 'ÿ', OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ',
  fnof: 'ƒ', circ: 'ˆ', tilde: '˜', ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '‌',
  zwj: '‍', lrm: '‎', rlm: '‏', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’',
  sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', dagger: '†', Dagger: '‡', bull: '•',
  hellip: '…', permil: '‰', prime: '′', Prime: '″', lsaquo: '‹', rsaquo: '›', oline: '‾',
  frasl: '⁄', euro: '€', trade: '™', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔',
  crarr: '↵', lArr: '⇐', uArr: '⇑', rArr: '⇒', dArr: '⇓', hArr: '⇔', forall: '∀', part: '∂',
  exist: '∃', empty: '∅', nabla: '∇', isin: '∈', notin: '∉', ni: '∋', prod: '∏', sum: '∑',
  minus: '−', lowast: '∗', radic: '√', prop: '∝', infin: '∞', ang: '∠', and: '∧', or: '∨',
  cap: '∩', cup: '∪', int: '∫', there4: '∴', sim: '∼', cong: '≅', asymp: '≈', ne: '≠',
  equiv: '≡', le: '≤', ge: '≥', sub: '⊂', sup: '⊃', nsub: '⊄', sube: '⊆', supe: '⊇',
  oplus: '⊕', otimes: '⊗', perp: '⊥', sdot: '⋅', lceil: '⌈', rceil: '⌉', lfloor: '⌊',
  rfloor: '⌋', lang: '〈', rang: '〉', loz: '◊', spades: '♠', clubs: '♣', hearts: '♥',
  diams: '♦'
});

export function decodeHtmlEntities(value) {
  let text = String(value ?? '');
  if (!text.includes('&')) return text;
  for (let pass = 0; pass < 2; pass += 1) {
    const before = text;
    text = text
      .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
        try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return match; }
      })
      .replace(/&#(\d+);/g, (match, decimal) => {
        try { return String.fromCodePoint(Number(decimal)); } catch { return match; }
      })
      .replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (match, name) => ENTITY_MAP[name] ?? match);
    if (text === before) break;
  }
  return text;
}

const IGNORED_BLOCK_TAGS = ['script', 'style', 'head'];

function isTagNameBoundary(ch) {
  return !ch || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function findTagOpenEnd(text, startIndex) {
  const len = text.length;
  let quote = '';
  for (let i = startIndex; i < len; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function stripIgnoredHtmlBlocks(input) {
  const lower = input.toLowerCase();
  const len = input.length;
  let out = '';
  let pos = 0;

  while (pos < len) {
    const lt = lower.indexOf('<', pos);
    if (lt === -1) {
      out += input.slice(pos);
      break;
    }

    let j = lt + 1;
    while (j < len && (lower[j] === ' ' || lower[j] === '\t' || lower[j] === '\n' || lower[j] === '\r' || lower[j] === '\f')) {
      j += 1;
    }

    let matchedTag = '';
    for (const tag of IGNORED_BLOCK_TAGS) {
      if (lower.startsWith(tag, j) && isTagNameBoundary(lower[j + tag.length])) {
        matchedTag = tag;
        break;
      }
    }

    if (!matchedTag) {
      out += input.slice(pos, lt + 1);
      pos = lt + 1;
      continue;
    }

    out += input.slice(pos, lt);
    const openGt = findTagOpenEnd(lower, j + matchedTag.length);
    if (openGt === -1) {
      out += ' ';
      break;
    }

    let closeSearch = openGt + 1;
    let closedEnd = -1;
    while (closeSearch < len) {
      const closeStart = lower.indexOf('</', closeSearch);
      if (closeStart === -1) break;
      let k = closeStart + 2;
      while (k < len && (lower[k] === ' ' || lower[k] === '\t' || lower[k] === '\n' || lower[k] === '\r' || lower[k] === '\f')) {
        k += 1;
      }
      if (lower.startsWith(matchedTag, k)) {
        let m = k + matchedTag.length;
        while (m < len && (lower[m] === ' ' || lower[m] === '\t' || lower[m] === '\n' || lower[m] === '\r' || lower[m] === '\f')) {
          m += 1;
        }
        if (m < len && lower[m] === '>') {
          closedEnd = m + 1;
          break;
        }
      }
      closeSearch = closeStart + 2;
    }

    out += ' ';
    if (closedEnd === -1) break;
    pos = closedEnd;
  }

  return out;
}

export function stripHtmlToText(value) {
  let text = String(value ?? '');
  if (!text) return '';
  text = stripIgnoredHtmlBlocks(text);
  text = text.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  text = text.replace(/<\s*\/\s*(p|div|li|tr|h[1-6]|blockquote|section|article)\s*>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  text = decodeHtmlEntities(text);
  return text
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .replace(/ *\n */g, '\n')
    .trim();
}
