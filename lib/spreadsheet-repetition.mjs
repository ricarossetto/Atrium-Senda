/**
 * Atributos que mandam o leitor repetir ou percorrer algo, no XML 2003 e no HTML salvos como .xls.
 *
 * Um arquivo de 300 bytes pode pedir 4 bilhões de colunas, um estilo que herda de si mesmo ou uma
 * célula mesclada que devolve o leitor à posição anterior. Os três ocupariam o leitor sem fim.
 */
import { refuseSpreadsheet, spreadsheetLimitMessage } from './spreadsheet-guard.mjs';

/** Tamanho máximo de uma folha no Excel. */
const MAX_COLUMNS = 16_384;
const MAX_ROWS = 1_048_576;
/** Definições de coluna somadas em todas as tabelas do arquivo: cada uma vira um objeto. */
const MAX_COLUMN_DEFINITIONS = 200_000;
/** No Excel um estilo herda só do estilo nomeado. A folga cobre outros programas. */
const MAX_STYLE_DEPTH = 8;
const MAX_NUMBER_FORMATS = 65_536;
const MAX_TABLES = 10_000;
const MAX_COMMENTS = 10_000;
/** O leitor de HTML compara cada célula com cada célula mesclada; o produto é o custo real. */
const MAX_MERGE_COMPARISONS = 200_000_000;

const tooManyRepetitions = () => refuseSpreadsheet('A planilha tem células mescladas ou colunas repetidas demais e não foi processada. Salve como XLSX e envie de novo.', 'SPREADSHEET_TOO_LARGE');
const invalidRepetition = () => refuseSpreadsheet('A planilha tem posições, mesclas ou estilos inválidos e não foi processada. Abra-a no programa de planilhas, salve como XLSX e envie de novo.', 'SPREADSHEET_MALFORMED');

/** Valores de um atributo com qualquer prefixo, como o leitor os encontra. */
export function attributeValues(tag, name) {
  const values = [];
  for (const [, attribute, quoted] of tag.matchAll(/\s([^"\s?>/]+)\s*=\s*("[^"]*"|'[^']*'|[^'">\s]+)/g)) {
    if (attribute.slice(attribute.indexOf(':') + 1).split('_')[0].toLowerCase() === name) values.push(quoted.replace(/^["']|["']$/g, ''));
  }
  return values;
}

/** Número inteiro entre `minimum` e `maximum`; o leitor aceitaria também negativo, infinito e notação científica. */
function wholeNumber(value, minimum, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) throw invalidRepetition();
  if (number > maximum) throw tooManyRepetitions();
  return number;
}

// Mesma forma de marca que o leitor do XML 2003 reconhece; só interessam estas, e com atributos.
const XML_2003_TAG = /<(?:[^\s?><!/:"]*:)?(column|cell|row|style|table|numberformat)(?=[\s/>])((?:\s+[^<>=?"'\s]+="[^"]*?")*)\s*\/?>/gi;
const XML_2003_ATTRIBUTE = /\b(Index|Span|ID|Parent)=(?:"([^"]*)"|'([^']*)')/g;

function assertStyleDepth(parents) {
  for (const start of parents.keys()) {
    let depth = 0;
    for (let id = start; parents.has(id); id = parents.get(id)) {
      depth += 1;
      if (depth > MAX_STYLE_DEPTH) throw invalidRepetition();
    }
  }
}

/** XML 2003: posições e repetições de coluna, herança de estilos e formatos de número. */
export function assertXml2003Repetition(text) {
  const parents = new Map();
  let columns = 0;
  let definitions = 0;
  let formats = 0;
  for (const [, rawName, attributes] of text.matchAll(XML_2003_TAG)) {
    const name = rawName.toLowerCase();
    if (name === 'table') {
      columns = 0;
      continue;
    }
    if (name === 'numberformat') {
      formats += 1;
      if (formats > MAX_NUMBER_FORMATS) throw tooManyRepetitions();
      continue;
    }
    const values = {};
    if (attributes) for (const [, attribute, double, single] of attributes.matchAll(XML_2003_ATTRIBUTE)) {
      const value = double ?? single;
      // Repetido com outro valor, o leitor escolheria um; a conferência não adivinha qual.
      if (values[attribute] !== undefined && values[attribute] !== value) throw invalidRepetition();
      values[attribute] = value;
    }
    if (name === 'style') {
      if (values.Parent === undefined) continue;
      // Sem identificador, o leitor guarda o estilo com o nome "undefined", o mesmo da célula sem estilo.
      const id = values.ID ?? 'undefined';
      if (parents.has(id) && parents.get(id) !== values.Parent) throw invalidRepetition();
      parents.set(id, values.Parent);
      continue;
    }
    const index = values.Index === undefined ? 0 : wholeNumber(values.Index, 1, name === 'row' ? MAX_ROWS : MAX_COLUMNS);
    if (name !== 'column') continue;
    const span = values.Span === undefined ? 0 : wholeNumber(values.Span, 0, MAX_COLUMNS);
    columns = (index || columns + 1) + span;
    definitions += 1 + span;
    if (columns > MAX_COLUMNS || definitions > MAX_COLUMN_DEFINITIONS) throw tooManyRepetitions();
  }
  assertStyleDepth(parents);
}

/** `colspan` e `rowspan` como o leitor os converte; texto que não é número (`100%`) ele ignora. */
function spanValues(tag, name, maximum) {
  const numbers = attributeValues(tag, name).filter(Boolean).map(Number).filter(number => !Number.isNaN(number));
  for (const number of numbers) {
    if (number < 0) throw invalidRepetition();
    if (number > maximum) throw tooManyRepetitions();
  }
  return numbers;
}

/** HTML: tabelas demais e mesclas com tamanho impossível ou caras de percorrer. */
export function assertHtmlRepetition(text, { cells, rows, tables }) {
  if (tables > MAX_TABLES) throw tooManyRepetitions();
  let merged = 0;
  let coveredRows = 0;
  let end = 0;
  for (const { index } of text.matchAll(/(?:col|row)span/gi)) {
    if (index < end) continue;
    // O leitor lê os atributos de tudo o que vier entre um ">" e o seguinte.
    const start = text.lastIndexOf('>', index) + 1;
    end = text.indexOf('>', index);
    if (end < 0) end = text.length;
    const tag = text.slice(Math.max(start - 1, 0), end);
    const columnSpans = spanValues(tag, 'colspan', MAX_COLUMNS);
    const rowSpan = Math.max(1, ...spanValues(tag, 'rowspan', MAX_ROWS));
    // Mescla vertical sem largura não avança a coluna, e o leitor não sai do lugar.
    if (rowSpan > 1 && columnSpans.some(value => value < 1)) throw invalidRepetition();
    if (rowSpan === 1 && !columnSpans.some(value => value > 1)) continue;
    merged += 1;
    coveredRows += Math.min(rowSpan - 1, rows);
  }
  // A cada linha coberta por uma mescla vertical, o leitor recomeça a comparação do início.
  if (merged * (cells + coveredRows) > MAX_MERGE_COMPARISONS) throw tooManyRepetitions();
}

/** Comentários e autores: para cada comentário, o leitor percorre os anteriores da mesma célula e todos os autores. */
export function assertComments(comments) {
  if (comments <= MAX_COMMENTS) return;
  throw refuseSpreadsheet(`A planilha tem mais de ${MAX_COMMENTS.toLocaleString('pt-BR')} comentários e não foi processada. Remova os comentários, salve e envie de novo.`, 'SPREADSHEET_TOO_LARGE');
}

/** Linhas além do teto já contadas no arquivo: não é preciso abrir para recusar. */
export function assertRowCount(rows, limit) {
  if (rows <= limit) return;
  throw refuseSpreadsheet(spreadsheetLimitMessage(limit, 'linhas'), 'SPREADSHEET_TOO_LARGE');
}

