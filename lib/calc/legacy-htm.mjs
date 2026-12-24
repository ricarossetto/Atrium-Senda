/**
 * Leitura e reconstrução de planilhas .htm legadas.
 *
 * A leitura percorre o documento uma única vez, da esquerda para a direita, com
 * as regras de tokenização do HTML5. Nenhuma expressão recomeça a busca a cada
 * tag, então o custo é proporcional ao tamanho do arquivo.
 *
 * A saída é sempre remontada a partir dos tokens com listas de tags e atributos
 * permitidos. Nada da marcação original é copiado: o texto é escapado e cada
 * atributo é validado e reescrito entre aspas.
 */

const MARKUP_START = /<[a-z!?/]/gi;
const NAME_END = /[\t\n\f\r />]/g;
const ATTR_NAME_END = /[\t\n\f\r />=]/g;
const ATTR_SPACE_END = /[^\t\n\f\r ]/g;
const ATTR_SEPARATOR_END = /[^\t\n\f\r /]/g;
const UNQUOTED_VALUE_END = /[\t\n\f\r >]/g;

// Conteúdo descartado junto com a tag.
const DROPPED_CONTENT_TAGS = new Set(['script', 'style', 'iframe', 'object', 'svg', 'math', 'frameset', 'template', 'noembed', 'noframes', 'xmp', 'applet']);
// Conteúdo lido como texto puro (sem tags) até o fechamento.
const TEXT_ONLY_TAGS = new Set(['title', 'textarea']);

const ALLOWED_TAGS = new Set([
  'html', 'head', 'body', 'div', 'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'strike',
  'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot',
  'tr', 'th', 'td', 'caption', 'colgroup', 'col', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'small',
  'big', 'sup', 'sub', 'font', 'center', 'address', 'a'
]);
const VOID_TAGS = new Set(['br', 'hr', 'col']);

const GLOBAL_ATTRS = new Set(['align', 'valign', 'dir', 'lang', 'bgcolor', 'width', 'height', 'id']);
const TAG_ATTRS = Object.freeze({
  table: new Set(['border', 'cellpadding', 'cellspacing', 'bordercolor']),
  td: new Set(['colspan', 'rowspan', 'nowrap']),
  th: new Set(['colspan', 'rowspan', 'nowrap', 'scope']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  font: new Set(['color', 'face', 'size']),
  hr: new Set(['size', 'color', 'noshade']),
  body: new Set(['text', 'link', 'vlink']),
  a: new Set(['href', 'name'])
});
const PLAIN_ATTR_VALUE = /^[\p{L}\p{N}#%.,:_ -]{0,120}$/u;

const STYLE_PROPERTIES = new Set([
  'color', 'background', 'background-color', 'text-align', 'vertical-align', 'text-decoration', 'text-indent',
  'text-transform', 'white-space', 'line-height', 'letter-spacing', 'font', 'font-family', 'font-size',
  'font-style', 'font-weight', 'width', 'height', 'border', 'border-top', 'border-right', 'border-bottom',
  'border-left', 'border-color', 'border-style', 'border-width', 'border-collapse', 'border-spacing',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin', 'margin-top',
  'margin-right', 'margin-bottom', 'margin-left'
]);
const STYLE_VALUE = /^(?:[\p{L}\p{N}#%.,'!+ -]|rgba?\([\d.,% ]{1,60}\)){1,200}$/iu;
const MAX_STYLE_LENGTH = 4_000;

const NAMED_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', tab: '\t', newline: '\n', colon: ':',
  sol: '/', bsol: '\\', lpar: '(', rpar: ')', commat: '@', semi: ';', num: '#', period: '.', comma: ',',
  quest: '?', equals: '=', percnt: '%', excl: '!', lowbar: '_', hyphen: '-'
});

function decodeEntitiesOnce(value) {
  return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]{2,8}));?/gi, (match, hex, dec, name) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

// Para decidir se um valor é seguro, desfaz também a codificação repetida.
function decodeForInspection(value) {
  let decoded = String(value || '');
  for (let pass = 0; pass < 3; pass += 1) {
    const next = decodeEntitiesOnce(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function escapeText(value) {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(value) {
  return value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const NO_ATTRIBUTES = new Map();

function searchFrom(regex, source, index) {
  regex.lastIndex = index;
  const match = regex.exec(source);
  return match ? match.index : -1;
}

/** Lê os atributos a partir de `index`; devolve `end: -1` quando a tag não fecha. */
function readAttributes(source, index) {
  if (source[index] === '>') return { attributes: NO_ATTRIBUTES, end: index };
  const attributes = new Map();
  let cursor = index;
  for (;;) {
    cursor = searchFrom(ATTR_SEPARATOR_END, source, cursor);
    if (cursor === -1) return { attributes, end: -1 };
    if (source[cursor] === '>') return { attributes, end: cursor };

    // No HTML5, um "=" no início faz parte do nome do atributo.
    const nameEnd = searchFrom(ATTR_NAME_END, source, source[cursor] === '=' ? cursor + 1 : cursor);
    if (nameEnd === -1) return { attributes, end: -1 };
    const name = source.slice(cursor, nameEnd).toLowerCase();
    let value = null;

    cursor = searchFrom(ATTR_SPACE_END, source, nameEnd);
    if (cursor === -1) return { attributes, end: -1 };
    if (source[cursor] === '=') {
      cursor = searchFrom(ATTR_SPACE_END, source, cursor + 1);
      if (cursor === -1) return { attributes, end: -1 };
      const quote = source[cursor];
      if (quote === '"' || quote === "'") {
        const close = source.indexOf(quote, cursor + 1);
        if (close === -1) return { attributes, end: -1 };
        value = source.slice(cursor + 1, close);
        cursor = close + 1;
      } else {
        const close = searchFrom(UNQUOTED_VALUE_END, source, cursor);
        if (close === -1) return { attributes, end: -1 };
        value = source.slice(cursor, close);
        cursor = close;
      }
    }
    // Atributo repetido: vale o primeiro, como no HTML5.
    if (!attributes.has(name)) attributes.set(name, value);
  }
}

function readComment(source, start) {
  const body = start + 4;
  if (source.startsWith('>', body)) return body + 1;
  if (source.startsWith('->', body)) return body + 2;
  const close = searchFrom(/--!?>/g, source, body);
  if (close === -1) return source.length;
  return close + (source[close + 2] === '!' ? 4 : 3);
}

/**
 * Percorre o documento e chama `visit` para cada token:
 * `{ type: 'text', value }`, `{ type: 'open', name, attributes }`,
 * `{ type: 'close', name }`, `{ type: 'textOnly', name, value }`,
 * `{ type: 'doctype' }` ou `{ type: 'dropped', name? }`.
 */
export function readLegacyHtm(source, visit) {
  const html = String(source || '');
  // Quando um fechamento não existe daqui em diante, também não existirá depois:
  // guardar essa resposta evita varrer o restante do arquivo a cada nova tag.
  const missingClosers = new Set();
  const findCloser = (name, index) => {
    if (missingClosers.has(name)) return null;
    const start = searchFrom(new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi'), html, index);
    if (start === -1) {
      missingClosers.add(name);
      return null;
    }
    const gt = html.indexOf('>', start);
    return { start, end: gt === -1 ? html.length : gt + 1 };
  };

  let cursor = 0;
  while (cursor < html.length) {
    // "<" que não inicia tag, declaração nem comentário é texto comum.
    const lt = searchFrom(MARKUP_START, html, cursor);
    if (lt === -1) {
      visit({ type: 'text', value: html.slice(cursor) });
      return;
    }
    if (lt > cursor) visit({ type: 'text', value: html.slice(cursor, lt) });

    const next = html[lt + 1];
    const closing = next === '/';
    const nameStart = lt + (closing ? 2 : 1);
    const first = html.charCodeAt(nameStart) | 32;
    if (!(first >= 97 && first <= 122)) {
      if (html.startsWith('<!--', lt)) {
        cursor = readComment(html, lt);
        visit({ type: 'dropped' });
      } else {
        const gt = html.indexOf('>', nameStart);
        const isDoctype = next === '!' && /^doctype/i.test(html.slice(lt + 2, lt + 9));
        cursor = gt === -1 ? html.length : gt + 1;
        visit({ type: isDoctype ? 'doctype' : 'dropped' });
      }
      continue;
    }

    const nameEnd = searchFrom(NAME_END, html, nameStart);
    if (nameEnd === -1) return;
    const { attributes, end } = readAttributes(html, nameEnd);
    // Tag que não fecha até o fim do arquivo é descartada, como no navegador.
    if (end === -1) return;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    cursor = end + 1;

    if (closing) {
      visit({ type: 'close', name });
      continue;
    }
    if (DROPPED_CONTENT_TAGS.has(name) || TEXT_ONLY_TAGS.has(name)) {
      const closer = findCloser(name, cursor);
      if (closer && TEXT_ONLY_TAGS.has(name)) {
        visit({ type: 'textOnly', name, value: html.slice(cursor, closer.start) });
      } else {
        visit({ type: 'dropped', name });
      }
      if (closer) cursor = closer.end;
      continue;
    }
    visit({ type: 'open', name, attributes });
  }
}

function isSafeUrl(rawValue) {
  const compact = decodeForInspection(rawValue).replace(/[\u0000-\u0020\u007f-\u00a0]+/g, '').toLowerCase();
  if (/^(?:https?:|mailto:|#)/.test(compact)) return true;
  // Endereço relativo: não pode ter esquema nem entidade não reconhecida antes do caminho.
  return !/[:&\\]/.test(compact.split(/[/?#]/, 1)[0]);
}

function safeStyle(rawValue) {
  if (rawValue.length > MAX_STYLE_LENGTH) return '';
  const decoded = decodeForInspection(rawValue);
  if (/[\\@<>{}]|\/\*/.test(decoded)) return '';
  const declarations = [];
  for (const declaration of decoded.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon === -1) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim().replace(/"/g, "'");
    if (STYLE_PROPERTIES.has(property) && STYLE_VALUE.test(value)) declarations.push(`${property}:${value}`);
  }
  return declarations.join(';');
}

function rebuildAttributes(name, attributes) {
  const allowed = TAG_ATTRS[name];
  let output = '';
  for (const [attribute, rawValue] of attributes) {
    if (attribute === 'style') {
      const style = rawValue ? safeStyle(rawValue) : '';
      if (style) output += ` style="${escapeAttribute(style)}"`;
      continue;
    }
    if (!GLOBAL_ATTRS.has(attribute) && !allowed?.has(attribute)) continue;
    if (rawValue === null) {
      output += ` ${attribute}`;
    } else if (attribute === 'href') {
      output += ` href="${isSafeUrl(rawValue) ? escapeAttribute(rawValue) : '#'}"`;
    } else if (PLAIN_ATTR_VALUE.test(rawValue)) {
      output += ` ${attribute}="${rawValue}"`;
    }
  }
  return output;
}

// O arquivo baixado é sempre gravado em UTF-8, então o charset é normalizado.
function rebuildMeta(attributes) {
  if (attributes.has('http-equiv')) {
    const equiv = decodeForInspection(attributes.get('http-equiv')).trim().toLowerCase();
    const content = decodeForInspection(attributes.get('content')).trim();
    return equiv === 'content-type' && /^text\/html\s*(?:;\s*charset=[\w.:-]{1,40}\s*)?$/i.test(content)
      ? '<meta http-equiv="Content-Type" content="text/html; charset=utf-8">'
      : '';
  }
  return attributes.get('charset') ? '<meta charset="utf-8">' : '';
}

// Conteúdo que a pessoa vê no arquivo e que não existe na saída remontada.
const EMBEDDED_TAGS = new Set(['img', 'svg', 'object', 'applet', 'embed', 'iframe', 'canvas']);
const UNSEEN_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset']);
const MAX_DROPPED_SAMPLES = 3;

function countDropped(token, dropped) {
  const { name, attributes } = token;
  if (EMBEDDED_TAGS.has(name)) dropped.images += 1;
  if (token.type !== 'open') return;
  if (name === 'select') dropped.selects += 1;
  if (name !== 'input') return;
  const type = String(attributes.get('type') || 'text').trim().toLowerCase();
  if (type === 'image') dropped.images += 1;
  if (type === 'image' || UNSEEN_INPUT_TYPES.has(type)) return;
  if (type === 'checkbox' || type === 'radio') {
    if (attributes.has('checked')) dropped.fields += 1;
    return;
  }
  const value = plainText(decodeEntitiesOnce(String(attributes.get('value') || '')));
  if (!value) return;
  dropped.fields += 1;
  if (type !== 'password' && dropped.samples.length < MAX_DROPPED_SAMPLES) dropped.samples.push(value.slice(0, 40));
}

/**
 * Remonta o documento somente com tags e atributos permitidos. `dropped`, quando informado,
 * recebe a contagem do conteúdo visível que ficou de fora (ver `createDroppedHtmReport`).
 */
export function rebuildSafeHtm(source, dropped = null) {
  const output = [];
  readLegacyHtm(source, token => {
    if (dropped && (token.type === 'open' || token.type === 'dropped')) countDropped(token, dropped);
    if (token.type === 'text') {
      output.push(escapeText(token.value));
    } else if (token.type === 'doctype') {
      output.push('<!DOCTYPE html>');
    } else if (token.type === 'textOnly') {
      const text = escapeText(token.value);
      output.push(token.name === 'title' ? `<title>${text}</title>` : text);
    } else if (token.type === 'open') {
      if (token.name === 'meta') output.push(rebuildMeta(token.attributes));
      else if (ALLOWED_TAGS.has(token.name)) output.push(`<${token.name}${rebuildAttributes(token.name, token.attributes)}>`);
    } else if (token.type === 'close' && ALLOWED_TAGS.has(token.name) && !VOID_TAGS.has(token.name)) {
      output.push(`</${token.name}>`);
    }
  });
  return output.join('');
}

/** Campos preenchidos, listas de opções e imagens que não passam para a saída remontada. */
export const createDroppedHtmReport = () => ({ fields: 0, selects: 0, images: 0, samples: [] });

function plainText(value) {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Extrai o título e as linhas das tabelas (somente células com texto). */
export function extractLegacyHtmTables(source) {
  let title = null;
  const rows = [];
  // Cada tabela aninhada tem a própria linha corrente.
  const outerTables = [];
  let row = null;
  let cell = null;

  const closeCell = () => {
    if (cell && row) {
      const text = plainText(cell.join(' '));
      if (text) row.push(text);
    }
    cell = null;
  };
  const closeRow = () => {
    closeCell();
    if (row?.length) rows.push(row);
    row = null;
  };
  const closeTable = () => {
    closeRow();
    if (outerTables.length) ({ row, cell } = outerTables.pop());
  };

  readLegacyHtm(source, token => {
    if (token.type === 'text') {
      if (cell) cell.push(token.value);
    } else if (token.type === 'textOnly') {
      if (token.name === 'title') title ??= plainText(token.value);
      else if (cell) cell.push(token.value);
    } else if (token.type === 'open') {
      if (token.name === 'table') {
        outerTables.push({ row, cell });
        row = null;
        cell = null;
      } else if (token.name === 'tr') {
        closeRow();
        row = [];
      } else if ((token.name === 'td' || token.name === 'th') && row) {
        closeCell();
        cell = [];
      }
    } else if (token.type === 'close') {
      if (token.name === 'td' || token.name === 'th') closeCell();
      else if (token.name === 'tr') closeRow();
      else if (token.name === 'table') closeTable();
    }
  });
  closeRow();
  while (outerTables.length) closeTable();
  return { title, rows };
}
