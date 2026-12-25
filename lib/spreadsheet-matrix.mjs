/**
 * Leitura única de planilha enviada por pessoa ou por portal.
 *
 * `sheet_to_json` cria uma posição para cada célula da área declarada, mesmo vazia: uma
 * célula perdida em XFD1000 faz um arquivo de 8 KB virar 16 milhões de posições, na linha
 * de execução que atende todos os escritórios. Por isso o teto é conferido antes, em duas
 * etapas: no conteúdo do arquivo, antes de abrir, e na área declarada, antes de converter.
 * Links sobre faixas, listas declaradas e textos malformados também custam muito mais que o
 * tamanho do arquivo e são recusados na primeira etapa.
 */
import vm from 'node:vm';
import * as xlsxModule from 'xlsx';
import {
  SPREADSHEET_LIMITS, assertSafeSpreadsheetBuffer, isZipContainerBuffer, refuseSpreadsheet as refuse, spreadsheetLimitMessage as limitMessage
} from './spreadsheet-guard.mjs';
import { assertComments, assertHtmlRepetition, assertRowCount, assertXml2003Repetition, attributeValues } from './spreadsheet-repetition.mjs';
import { assertLinkedCells, prepareXlsWorkbook } from './spreadsheet-xls-records.mjs';

const XLSX = xlsxModule.default || xlsxModule;

const OLE_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const UNSUPPORTED_MESSAGE = 'O formato deste arquivo não é aceito. Abra-o no programa de planilhas e salve como XLSX, XLS ou CSV.';
const MAX_RELACOES_DE_COMENTARIOS = 4;
const MAX_SEPARADORES = SPREADSHEET_LIMITS.cells * 4;
/** Última barreira, para um caminho lento ainda não conhecido: a maior planilha aceita abre em bem menos tempo. */
const MAX_LEITURA_MS = 30_000;
/** ODF, Numbers e XLSB: o leitor escolhe o formato pelo nome destas partes, mesmo com o resto de um XLSX. */
const OTHER_CONTAINER = /\.iwa$|(?:^|\/)workbook\.bin$|\/worksheets\/[^/]*\.bin$|(?:^|\/)META-INF\/manifest\.xml$|(?:^|\/)objectdata\.xml$/i;
const MALFORMED_MARKUP = 'A planilha tem marcações incompletas ou em excesso e não foi processada. Abra-a no programa de planilhas, salve como XLSX e envie de novo.';
const MALFORMED_MESSAGE = 'A planilha tem textos internos malformados e não foi processada. Abra-a no programa de planilhas, salve como XLSX e envie de novo.';
/** Marcas (`<nome`) por arquivo. A maior planilha aceita usa cerca de 8 por célula. */
const MAX_MARCAS = SPREADSHEET_LIMITS.cells * 16;
/** Marcas sem `>`: um texto pode ter um "<" solto, mas o leitor procura o fim de cada uma no resto do arquivo. */
const MAX_MARCAS_ABERTAS = 1_000;

const LT = 0x3c;
const GT = 0x3e;
const COLON = 0x3a;
const SPACES = new Set([0x20, 0x09, 0x0a, 0x0d, 0x00]);

/** Fim do nome da tag: espaço, `/`, `:`, `<` ou `>`. */
function isTagNameByte(byte) {
  return byte > 0x20 && byte !== 0x2f && byte !== COLON && byte !== LT && byte !== GT;
}

/** Só o conteúdo que começa por uma marca é XML ou HTML: em uma imagem, `<` é um byte qualquer. */
function startsWithTag(buffer) {
  let at = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  while (SPACES.has(buffer[at])) at += 1;
  return buffer[at] === LT;
}

/**
 * Conta células, linhas, textos, tabelas e comentários do XML ou HTML, em uma passada. O custo é
 * proporcional ao tamanho: o próximo `>` é procurado uma vez, e não de novo a cada marca aberta.
 */
function scanMarkup(buffer) {
  const found = { cells: 0, strings: 0, rows: 0, lastRow: 0, tables: 0, comments: 0 };
  const isMarkup = startsWithTag(buffer);
  let rowNumber = 0;
  let tags = 0;
  let unclosed = 0;
  let close = -1;
  for (let i = buffer.indexOf(LT); i >= 0;) {
    const next = buffer.indexOf(LT, i + 1);
    const limit = next < 0 ? buffer.length : next;
    const isClosing = buffer[i + 1] === 0x2f;
    let start = i + (isClosing ? 2 : 1);
    let end = start;
    while (end < limit && isTagNameByte(buffer[end])) end += 1;
    if (buffer[end] === COLON) {
      start = end + 1;
      end = start;
      while (end < limit && isTagNameByte(buffer[end])) end += 1;
    }
    i = next;
    if (end === start) continue;
    if (isClosing) {
      // O leitor separa os comentários pelo fim de cada um, com qualquer coisa antes de "comment".
      if (end - start >= 7 && buffer.latin1Slice(end - 7, end).toLowerCase() === 'comment') found.comments += 1;
      continue;
    }

    tags += 1;
    if (close < end) {
      close = buffer.indexOf(GT, end);
      if (close < 0) close = Infinity;
    }
    if (close > limit) unclosed += 1;
    if (tags > MAX_MARCAS || (isMarkup && unclosed > MAX_MARCAS_ABERTAS)) throw refuse(MALFORMED_MARKUP, 'SPREADSHEET_MALFORMED');

    const length = end - start;
    if (length > 6) continue;
    const name = buffer.latin1Slice(start, end).toLowerCase();
    if (name === 'c' || name === 'td' || name === 'th' || name === 'cell') {
      found.cells += 1;
      if (found.cells > SPREADSHEET_LIMITS.cells) break;
    } else if (name === 'si') found.strings += 1;
    else if (name === 'table') found.tables += 1;
    else if (name === 'person') found.comments += 1;
    else if (name === 'row' || name === 'tr') {
      found.rows += 1;
      const attributes = buffer.latin1Slice(end, Math.min(close, limit, end + 400));
      const declared = Number(/\sr=["'](\d+)["']/.exec(attributes)?.[1]);
      rowNumber = Number.isFinite(declared) && declared > 0 ? declared : rowNumber + 1;
      if (rowNumber > found.lastRow) found.lastRow = rowNumber;
    }
  }
  return found;
}

/**
 * Bytes que o leitor vai interpretar: ele converte UTF-16 antes de procurar as tags. No sentido
 * inverso (big-endian), procura a marca um byte depois do lugar certo; a conta segue o que ele faz.
 */
function decodeMarkup(content) {
  if (content[0] === 0xff && content[1] === 0xfe) return Buffer.from(content.subarray(2).toString('utf16le'), 'utf8');
  if (content[1] !== 0xfe || content[2] !== 0xff) return content;
  const units = Buffer.from(content.subarray(2, content.length - (content.length % 2)));
  return Buffer.from(units.swap16().toString('utf16le'), 'utf8');
}

/** Posições que o leitor percorre para uma referência como `A1:XFD100`. */
function referenceArea(reference) {
  const [, startColumn, startRow, isRange, endColumn, endRow] = /^([A-Z]*)(\d*)(:?)([A-Z]*)(\d*)/.exec(reference);
  if (!isRange) return 1;
  const column = letters => [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
  const rows = Number(endRow) - Number(startRow) + 1;
  const columns = column(endColumn) - column(startColumn) + 1;
  return Math.max(rows, 0) * Math.max(columns, 1);
}

function countLinkedCells(content) {
  if (content.indexOf('hyperlink ') < 0) return 0;
  let total = 0;
  for (const [tag] of content.toString('latin1').matchAll(/<(?:\w+:)?hyperlink [^<>]*>/g)) {
    total += Math.max(1, ...attributeValues(Buffer.from(tag, 'latin1').toString('utf8'), 'ref').map(referenceArea));
  }
  return total;
}

/**
 * O leitor resolve `<![CDATA[` por recursão, relendo o texto a cada nível. Fora de ordem, sem fim
 * ou com uma tag de fechamento dentro, 9 KB custam segundos.
 */
function assertPlainCdata(content) {
  let end = 0;
  for (;;) {
    const open = content.indexOf('<![CDATA[', end);
    const close = content.indexOf(']]>', end);
    if (open < 0 && close < 0) return;
    if (open < 0 || close < open || content.subarray(open, close).includes('</')) {
      throw refuse(MALFORMED_MESSAGE, 'SPREADSHEET_MALFORMED');
    }
    end = close + 3;
  }
}

function assertFormatLength(content) {
  if (content.indexOf('ormat') < 0) return;
  for (const [, value] of content.toString('latin1').matchAll(/\b(?:formatCode|Format)\s*=\s*("[^"]*|'[^']*)/gi)) {
    if (value.length > SPREADSHEET_LIMITS.formatLength && value.replace(/&[^;]{1,8};/g, ' ').length - 1 > SPREADSHEET_LIMITS.formatLength) throw refuse(MALFORMED_MESSAGE, 'SPREADSHEET_MALFORMED');
  }
}

/**
 * A folha pode ser trocada por uma binária só pela relação, com qualquer nome de arquivo. E cada
 * relação de comentários manda ler a parte outra vez; uma folha tem no máximo duas.
 */
function assertRelationships(content) {
  let comments = 0;
  for (const [tag] of content.toString('latin1').matchAll(/<(?:\w+:)?Relationship\b[^<>]*>/g)) {
    const text = Buffer.from(tag, 'latin1').toString('utf8');
    const types = attributeValues(text, 'type').filter(Boolean);
    if (types.some(type => /comments?$/i.test(type))) comments += 1;
    if (comments > MAX_RELACOES_DE_COMENTARIOS) throw refuse(MALFORMED_MARKUP, 'SPREADSHEET_MALFORMED');
    if (types.length && !types.some(type => /sheet$/i.test(type))) continue;
    if (attributeValues(text, 'target').some(target => /[&]|\.bin$/i.test(target))) throw refuse(UNSUPPORTED_MESSAGE, 'SPREADSHEET_UNSUPPORTED_FORMAT');
  }
}

function assertMarkupWithinLimits(found) {
  if (found.cells > SPREADSHEET_LIMITS.cells || found.strings > SPREADSHEET_LIMITS.cells) {
    throw refuse(limitMessage(SPREADSHEET_LIMITS.cells, 'células'), 'SPREADSHEET_TOO_LARGE');
  }
}

function countByte(buffer, byte) {
  let total = 0;
  for (let i = buffer.indexOf(byte); i >= 0; i = buffer.indexOf(byte, i + 1)) total += 1;
  return total;
}

/**
 * Arquivo sem contêiner (HTML, XML 2003 ou texto salvo como .xls). SYLK, DIF, dBase, Lotus,
 * RTF e OpenDocument têm registros curtos que mandam repetir milhões de linhas ou colunas.
 */
function inspectTextSpreadsheet(buffer, rows) {
  let content = buffer;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) content = Buffer.from(buffer.subarray(2).toString('utf16le'), 'latin1');
  else if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) content = buffer.subarray(3);

  const head = content.subarray(0, 4);
  const looksBinary = head.some(byte => byte < 0x20 && ![0x09, 0x0a, 0x0d].includes(byte)) || (head[2] <= 12 && head[3] <= 31);
  const opening = content.toString('latin1', 0, 1024).trimStart();
  const unquoted = opening.replace(/".*?"/g, '');
  const sylk = /^ID[^\r\n]*[\r\n]+(?:ID|NN|[BCEFOPW])(?:;|[\r\n]|$)/.test(opening);
  if (looksBinary || sylk || /^(?:TABL|\{\\rt|socialcalc:version:)/.test(opening)) {
    throw refuse(UNSUPPORTED_MESSAGE, 'SPREADSHEET_UNSUPPORTED_FORMAT');
  }

  // O leitor trata como texto separado o arquivo que começa com "<" mas traz separador antes do primeiro ">".
  const position = character => unquoted.indexOf(character) & 1023;
  if (!opening.startsWith('<') || position('>') > Math.min(position(','), position(';'))) {
    if ([0x3b, 0x2c, 0x09, 0x7c].some(separator => countByte(content, separator) > MAX_SEPARADORES)) {
      throw refuse(limitMessage(SPREADSHEET_LIMITS.cells, 'células'), 'SPREADSHEET_TOO_LARGE');
    }
    return { lastRow: countByte(content, 0x0a) + countByte(content, 0x0d) + 1 };
  }

  const isHtml = /<(?:html|table|head|meta|script|style|div)/i.test(unquoted) && !/<\?xml/i.test(unquoted);
  // O leitor retira os comentários antes de procurar as tags.
  let text = content.toString('latin1');
  if (text.includes('<!--')) {
    text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    content = Buffer.from(text, 'latin1');
  }
  if (!isHtml) assertPlainCdata(content);
  assertFormatLength(content);
  if (/<(?:office:|[^\s<>:/]*:?(?:document(?:-content)?|uof)[\s>])/i.test(text)) {
    throw refuse(UNSUPPORTED_MESSAGE, 'SPREADSHEET_UNSUPPORTED_FORMAT');
  }
  const found = scanMarkup(content);
  assertMarkupWithinLimits(found);
  assertComments(found.comments);
  if (isHtml) assertHtmlRepetition(text, found);
  else assertXml2003Repetition(text);
  if (found.tables === 1) assertRowCount(found.rows, rows);
  return found;
}

/**
 * Confere o conteúdo antes de entregar o arquivo ao leitor. Devolve os bytes a abrir e a maior
 * linha encontrada (`null` no XLS binário). `allSheets`: as células de todas as folhas somam no teto.
 */
function inspectContent(buffer, { allSheets = false, rows, ...guardOptions }) {
  if (!isZipContainerBuffer(buffer)) {
    assertSafeSpreadsheetBuffer(buffer, guardOptions);
    if (buffer.subarray(0, 8).equals(OLE_SIGNATURE) || (buffer[0] === 0x09 && buffer[1] <= 0x08)) return { data: prepareXlsWorkbook(buffer), lastRow: null };
    return { data: buffer, ...inspectTextSpreadsheet(buffer, rows) };
  }
  let lastRow = 0;
  let cells = 0;
  let linkedCells = 0;
  let comments = 0;
  const rowsBySheet = [];
  let isOpenXml = false;
  let isOtherContainer = false;
  assertSafeSpreadsheetBuffer(buffer, {
    ...guardOptions,
    onEntry(name, content) {
      if (/^\[Content_Types\]\.xml$/i.test(name)) isOpenXml = true;
      if (OTHER_CONTAINER.test(name)) isOtherContainer = true;
      const markup = decodeMarkup(content);
      const found = scanMarkup(markup);
      assertMarkupWithinLimits(found);
      assertPlainCdata(markup);
      assertFormatLength(markup);
      if (/\.rels$/i.test(name)) assertRelationships(markup);
      cells += found.cells;
      if (allSheets) assertMarkupWithinLimits({ cells });
      linkedCells += countLinkedCells(markup);
      assertLinkedCells(linkedCells);
      comments += found.comments;
      assertComments(comments);
      if (found.rows) rowsBySheet.push(found.rows);
      lastRow = Math.max(lastRow, found.lastRow);
    }
  });
  if (!isOpenXml || isOtherContainer) throw refuse(UNSUPPORTED_MESSAGE, 'SPREADSHEET_UNSUPPORTED_FORMAT');
  // Com mais de uma folha, só a abertura diz qual é a primeira.
  if (rowsBySheet.length === 1) assertRowCount(rowsBySheet[0], rows);
  return { data: buffer, lastRow };
}

/** Recusa a folha cuja área declarada passe do teto. Precisa rodar antes de qualquer conversão. */
export function assertSheetWithinLimits(sheet, { rows = SPREADSHEET_LIMITS.rows, cells = SPREADSHEET_LIMITS.cells } = {}) {
  const reference = sheet?.['!fullref'] || sheet?.['!ref'];
  if (!reference) return;
  const range = XLSX.utils.decode_range(reference);
  const rowCount = range.e.r - range.s.r + 1;
  const columnCount = range.e.c - range.s.c + 1;
  const lastCell = XLSX.utils.encode_cell(range.e);
  if (!(rowCount <= rows)) throw refuse(limitMessage(rows, 'linhas', lastCell), 'SPREADSHEET_TOO_LARGE');
  if (!(rowCount * columnCount <= cells)) throw refuse(limitMessage(cells, 'células', lastCell), 'SPREADSHEET_TOO_LARGE');
}

function openWorkbook(input, { filename, requireZipForXlsx, rows, allSheets = false, readOptions = {} }) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const { data, lastRow } = inspectContent(buffer, { filename, requireZipForXlsx, allSheets, rows });
  const read = () => XLSX.read(data, {
    ...readOptions,
    type: 'buffer',
    ...(allSheets ? {} : { sheets: 0 }),
    // Sem fórmulas: só o valor gravado interessa, e fórmula matricial custa uma comparação por célula.
    cellFormula: false,
    // Nem o texto formatado: quem importa usa o valor, e aplicar o formato custa mais que ler a célula.
    cellText: false,
    // Acima do teto a leitura não pode cortar linhas em silêncio: a folha é lida inteira (o
    // conteúdo já foi limitado acima) para a área verdadeira ser conferida e recusada.
    ...(lastRow === null || lastRow <= rows ? { sheetRows: rows + 1 } : {})
  });
  try {
    return vm.runInNewContext('read()', { read }, { timeout: MAX_LEITURA_MS });
  } catch (error) {
    if (error?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    throw refuse('A leitura da planilha demorou demais e foi interrompida. Divida o conteúdo em arquivos menores e envie de novo.', 'SPREADSHEET_TOO_SLOW');
  }
}

/** Um texto guardado uma vez pode ser usado por todas as células: 300 KB viram gigabytes na resposta. */
function assertMatrixText(matrix) {
  let characters = 0;
  for (const row of matrix) for (const value of row) if (typeof value === 'string') characters += value.length;
  if (characters > SPREADSHEET_LIMITS.uncompressedBytes) throw refuse(limitMessage(SPREADSHEET_LIMITS.uncompressedBytes, 'caracteres'), 'SPREADSHEET_TOO_LARGE');
}

/**
 * Lê a primeira folha: `{ sheet, matrix }`, ou `null` quando o arquivo não tem folha.
 * Toda rota ou coletor que recebe planilha de fora passa por aqui ou por `readAllSheets`.
 */
export function readFirstSheet(input, { filename = '', requireZipForXlsx = false, limits = {}, readOptions = {}, jsonOptions = {} } = {}) {
  const rows = limits.rows ?? SPREADSHEET_LIMITS.rows;
  const cells = limits.cells ?? SPREADSHEET_LIMITS.cells;
  const workbook = openWorkbook(input, { filename, requireZipForXlsx, rows, readOptions });
  if (!workbook.SheetNames[0]) return null;
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  assertSheetWithinLimits(sheet, { rows, cells });
  const matrix = XLSX.utils.sheet_to_json(sheet, { ...jsonOptions, header: 1, defval: '' });
  assertMatrixText(matrix);
  return { sheet, matrix };
}

/** Lê todas as folhas como listas de registros, com a primeira linha de cabeçalho: `{ [nome]: registros }`. */
export function readAllSheets(input, { filename = '', requireZipForXlsx = false } = {}) {
  const workbook = openWorkbook(input, { filename, requireZipForXlsx, rows: SPREADSHEET_LIMITS.rows, allSheets: true });
  const sheets = workbook.SheetNames.map(name => [name, workbook.Sheets[name]]);
  for (const [, sheet] of sheets) assertSheetWithinLimits(sheet);
  return Object.fromEntries(sheets.map(([name, sheet]) => [name, XLSX.utils.sheet_to_json(sheet)]));
}
