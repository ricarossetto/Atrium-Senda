/**
 * Leitura única de planilha enviada por pessoa ou por portal.
 *
 * `sheet_to_json` cria uma posição para cada célula da área declarada, mesmo vazia: uma
 * célula perdida em XFD1000 faz um arquivo de 8 KB virar 16 milhões de posições, na linha
 * de execução que atende todos os escritórios. Por isso o teto é conferido antes, em duas
 * etapas: no conteúdo do arquivo, antes de abrir, e na área declarada, antes de converter.
 */
import * as xlsxModule from 'xlsx';
import { SPREADSHEET_LIMITS, assertSafeSpreadsheetBuffer, isZipContainerBuffer } from './spreadsheet-guard.mjs';

const XLSX = xlsxModule.default || xlsxModule;

const OLE_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const UNSUPPORTED_MESSAGE = 'O formato deste arquivo não é aceito. Abra-o no programa de planilhas e salve como XLSX, XLS ou CSV.';
const MAX_SEPARADORES = SPREADSHEET_LIMITS.cells * 4;
const MAX_COLUNAS_REPETIDAS = 16_384;
/** O leitor de HTML compara cada célula com cada célula mesclada; o produto é o custo real. */
const MAX_COMPARACOES_MESCLADAS = 200_000_000;
const CELL_TAGS = new Set(['c', 'td', 'th', 'cell']);
const ROW_TAGS = new Set(['row', 'tr']);

const LT = 0x3c;
const GT = 0x3e;
const COLON = 0x3a;

function refuse(message, code) {
  return Object.assign(new Error(message), { statusCode: 400, code });
}

function limitMessage(count, unit, lastCell = '') {
  const area = lastCell
    ? ` A área em uso vai até a célula ${lastCell}. Se houver células perdidas fora da tabela, exclua essas linhas e colunas, salve e envie de novo.`
    : ' Divida o conteúdo em arquivos menores e envie de novo.';
  return `A planilha tem mais de ${count.toLocaleString('pt-BR')} ${unit} e não foi processada.${area}`;
}

/** Fim do nome da tag: espaço, `/`, `:`, `<` ou `>`. */
function isTagNameByte(byte) {
  return byte > 0x20 && byte !== 0x2f && byte !== COLON && byte !== LT && byte !== GT;
}

/** Conta células, textos compartilhados e a maior linha do XML ou HTML, em uma passada. */
function scanMarkup(buffer) {
  const found = { cells: 0, strings: 0, lastRow: 0 };
  let rowNumber = 0;
  for (let i = buffer.indexOf(LT); i >= 0 && i < buffer.length; i = buffer.indexOf(LT, i)) {
    i += 1;
    let start = i;
    while (i < buffer.length && isTagNameByte(buffer[i])) i += 1;
    if (buffer[i] === COLON) {
      i += 1;
      start = i;
      while (i < buffer.length && isTagNameByte(buffer[i])) i += 1;
    }
    if (i - start === 0 || i - start > 4) continue;
    const name = buffer.latin1Slice(start, i).toLowerCase();
    if (CELL_TAGS.has(name)) found.cells += 1;
    else if (name === 'si') found.strings += 1;
    else if (ROW_TAGS.has(name)) {
      const end = buffer.indexOf(GT, i);
      const attributes = buffer.latin1Slice(i, end < 0 ? Math.min(buffer.length, i + 400) : Math.min(end, i + 400));
      const declared = Number(/\sr=["'](\d+)["']/.exec(attributes)?.[1]);
      rowNumber = Number.isFinite(declared) && declared > 0 ? declared : rowNumber + 1;
      if (rowNumber > found.lastRow) found.lastRow = rowNumber;
    }
  }
  return found;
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
function inspectTextSpreadsheet(buffer) {
  let content = buffer;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) content = Buffer.from(buffer.subarray(2).toString('utf16le'), 'utf8');
  else if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) content = buffer.subarray(3);

  const head = content.subarray(0, 4);
  const looksBinary = head.some(byte => byte < 0x20 && ![0x09, 0x0a, 0x0d].includes(byte)) || (head[2] <= 12 && head[3] <= 31);
  const opening = content.toString('latin1', 0, 1024).trimStart();
  const sylk = /^ID[^\r\n]*[\r\n]+(?:ID|NN|[BCEFOPW])(?:;|[\r\n]|$)/.test(opening);
  if (looksBinary || sylk || /^(?:TABL|\{\\rt|socialcalc:version:)/.test(opening)) {
    throw refuse(UNSUPPORTED_MESSAGE, 'SPREADSHEET_UNSUPPORTED_FORMAT');
  }

  if (!opening.startsWith('<')) {
    if ([0x3b, 0x2c, 0x09, 0x7c].some(separator => countByte(content, separator) > MAX_SEPARADORES)) {
      throw refuse(limitMessage(SPREADSHEET_LIMITS.cells, 'células'), 'SPREADSHEET_TOO_LARGE');
    }
    return { lastRow: countByte(content, 0x0a) + countByte(content, 0x0d) + 1 };
  }

  const text = content.toString('latin1');
  if (/<(?:office:|[^\s<>:/]*:?(?:document(?:-content)?|uof)[\s>])/i.test(text)) {
    throw refuse(UNSUPPORTED_MESSAGE, 'SPREADSHEET_UNSUPPORTED_FORMAT');
  }
  const found = scanMarkup(content);
  assertMarkupWithinLimits(found);
  let merged = 0;
  for (const _match of text.matchAll(/\b(?:col|row)span\s*=/gi)) merged += 1;
  let repeatedColumns = 0;
  for (const [, value] of text.matchAll(/\bSpan\s*=\s*["']([^"']*)["']/g)) repeatedColumns += Number(value) || 0;
  if (merged * found.cells > MAX_COMPARACOES_MESCLADAS || repeatedColumns > MAX_COLUNAS_REPETIDAS) {
    throw refuse('A planilha tem células mescladas ou colunas repetidas demais e não foi processada. Salve como XLSX e envie de novo.', 'SPREADSHEET_TOO_LARGE');
  }
  return found;
}

/** Confere o conteúdo antes de entregar o arquivo ao leitor. Devolve a maior linha encontrada, ou `null` no XLS binário. */
function inspectContent(buffer, guardOptions) {
  if (!isZipContainerBuffer(buffer)) {
    assertSafeSpreadsheetBuffer(buffer, guardOptions);
    if (buffer.subarray(0, 8).equals(OLE_SIGNATURE) || (buffer[0] === 0x09 && buffer[1] <= 0x08)) return { lastRow: null };
    return inspectTextSpreadsheet(buffer);
  }
  let lastRow = 0;
  let isOpenXml = false;
  let isOtherContainer = false;
  assertSafeSpreadsheetBuffer(buffer, {
    ...guardOptions,
    onEntry(name, content) {
      if (/^\[Content_Types\]\.xml$/i.test(name)) isOpenXml = true;
      if (/\.iwa$|(?:^|\/)workbook\.bin$|\/worksheets\/[^/]*\.bin$/i.test(name)) isOtherContainer = true;
      const found = scanMarkup(content);
      assertMarkupWithinLimits(found);
      lastRow = Math.max(lastRow, found.lastRow);
    }
  });
  if (!isOpenXml || isOtherContainer) throw refuse(UNSUPPORTED_MESSAGE, 'SPREADSHEET_UNSUPPORTED_FORMAT');
  return { lastRow };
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

/**
 * Lê a primeira folha: `{ sheet, matrix }`, ou `null` quando o arquivo não tem folha.
 * Toda rota ou coletor que recebe planilha de fora passa por aqui.
 */
export function readFirstSheet(input, { filename = '', requireZipForXlsx = false, limits = {}, readOptions = {}, jsonOptions = {} } = {}) {
  const rows = limits.rows ?? SPREADSHEET_LIMITS.rows;
  const cells = limits.cells ?? SPREADSHEET_LIMITS.cells;
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const { lastRow } = inspectContent(buffer, { filename, requireZipForXlsx });
  const workbook = XLSX.read(buffer, {
    ...readOptions,
    type: 'buffer',
    sheets: 0,
    // Sem fórmulas: só o valor gravado interessa, e fórmula matricial custa uma comparação por célula.
    cellFormula: false,
    // Acima do teto a leitura não pode cortar linhas em silêncio: a folha é lida inteira (o
    // conteúdo já foi limitado acima) para a área verdadeira ser conferida e recusada.
    ...(lastRow === null || lastRow <= rows ? { sheetRows: rows + 1 } : {})
  });
  if (!workbook.SheetNames[0]) return null;
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  assertSheetWithinLimits(sheet, { rows, cells });
  return { sheet, matrix: XLSX.utils.sheet_to_json(sheet, { ...jsonOptions, header: 1, defval: '' }) };
}
