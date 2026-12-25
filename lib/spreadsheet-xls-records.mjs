/**
 * Conferência do XLS binário (BIFF), registro a registro, antes de entregá-lo ao leitor.
 *
 * Alguns registros de poucos bytes mandam o leitor percorrer uma faixa inteira ou montar uma
 * lista de 65 mil itens. A leitura do ATRIUM só precisa de células, textos, formatos e links:
 * o resto é desligado aqui, e o que fica tem o custo conferido.
 */
import * as xlsxModule from 'xlsx';
import { SPREADSHEET_LIMITS, refuseSpreadsheet, spreadsheetLimitMessage } from './spreadsheet-guard.mjs';

const XLSX = xlsxModule.default || xlsxModule;

const HLINK = 0x01b8;
const HLINK_TOOLTIP = 0x0800;
const PASSWORD = 0x002f;
const SHARED_STRINGS = 0x00fc;
const FORMAT = 0x041e;
const BIFF2_FORMAT = 0x001e;
/**
 * Onde cada registro declara a quantidade de caracteres: `[posição, bytes]`. Se o registro acaba
 * antes disso, o leitor soma caracteres sem parar até esgotar a memória.
 */
const TEXT_LENGTH = new Map([
  [0x0204, [6, 2]], [0x00d6, [6, 2]], [0x0207, [0, 2]], [FORMAT, [2, 2]],
  [0x0004, [7, 1]], [0x0007, [0, 1]], [BIFF2_FORMAT, [0, 1]], [0x0085, [6, 1]]
]);
/** Início de parte: diz a versão do BIFF e, por ela, onde fica o tamanho da fórmula: `[posição, bytes]`. */
const FORMULA_LENGTH = new Map([[0x0009, [16, 1]], [0x0209, [16, 2]], [0x0409, [16, 2]], [0x0809, [20, 2]]]);
const FORMULA_TYPES = new Set([0x0006, 0x0206, 0x0406]);
const BOF_BIFF5_OR_8 = 0x0809;
const BOF_BIFF4 = 0x0409;
const CONTINUE_TYPES = new Set([0x003c, 0x043c, 0x0812, 0x0875, 0x087f]);
/** Link para arquivo do computador: não é usado e declara quantas pastas o leitor deve voltar. */
const FILE_LINK = Buffer.from('0303000000000000c000000000000046', 'hex');
/** Registro "Template", que o leitor pula sem interpretar. */
const IGNORED = 0x0060;
const NEEDED = new Set([
  ...FORMULA_LENGTH.keys(), 0x000a, // início e fim de cada parte
  0x0042, 0x0022, // codificação e sistema de datas
  0x0043, 0x0243, 0x0443, 0x00e0, // formatos
  0x0000, 0x0200, // dimensão
  0x0002, 0x0003, 0x0005, 0x00bd, 0x00fd, 0x0203, 0x0205, 0x027e, // células
  ...FORMULA_TYPES, ...TEXT_LENGTH.keys(), SHARED_STRINGS, HLINK
]);
// O Excel aceita cerca de 4 mil formatos; nas versões antigas o leitor compara cada um com todos os anteriores.
const MAX_FORMATS = 4_096;
/** O leitor procura cada caractere do texto compartilhado na lista de pedaços em que ele foi gravado. */
const MAX_TEXT_LOOKUPS = 10_000_000_000;

const malformed = () => refuseSpreadsheet('A planilha tem registros internos inválidos e não foi processada. Abra-a no programa de planilhas, salve como XLSX e envie de novo.', 'SPREADSHEET_MALFORMED');
const protectedOrOther = () => refuseSpreadsheet('O arquivo XLS está protegido por senha ou foi gravado em um formato não aceito. Remova a senha, salve como XLSX e envie de novo.', 'SPREADSHEET_UNSUPPORTED_FORMAT');

/** Mesmo teto e mesma recusa para o XLSX e o XLS. */
export function assertLinkedCells(linked) {
  if (linked <= SPREADSHEET_LIMITS.linkedCells) return;
  throw refuseSpreadsheet(`A planilha tem links sobre mais de ${SPREADSHEET_LIMITS.linkedCells.toLocaleString('pt-BR')} células e não foi processada. Remova os links aplicados a linhas ou colunas inteiras, salve e envie de novo.`, 'SPREADSHEET_TOO_LARGE');
}

function workbookStream(buffer) {
  if (buffer[0] === 0x09) return buffer;
  const container = XLSX.CFB.read(buffer, { type: 'buffer' });
  const stream = XLSX.CFB.find(container, '/Workbook') || XLSX.CFB.find(container, '/Book');
  // Sem essa parte o arquivo é de outro programa (Quattro Pro, Works) ou um XLSX cifrado.
  if (!stream?.content || stream.content[0] !== 0x09 || stream.content[1] > 0x08) throw protectedOrOther();
  return stream.content;
}

/** Cada linha com link vira uma volta do leitor; faixa invertida ainda custa uma por linha. */
function linkedArea(stream, at) {
  const [firstRow, lastRow, firstColumn, lastColumn] = [0, 2, 4, 6].map(offset => stream.readUInt16LE(at + offset));
  return Math.max(lastRow - firstRow + 1, 0) * Math.max(lastColumn - firstColumn + 1, 1);
}

/**
 * Percorre os textos compartilhados como o leitor. `parts` são o registro e as continuações; em
 * cada uma, o texto partido recomeça com um byte que diz a largura do caractere.
 */
function assertSharedStrings(parts) {
  const content = Buffer.concat(parts);
  const boundaries = [];
  let size = 0;
  for (const part of parts) boundaries.push(size += part.length);
  if (size < 8) throw malformed();
  if (size * parts.length > MAX_TEXT_LOOKUPS) {
    throw refuseSpreadsheet('A planilha tem texto demais para o formato XLS e não foi processada. Salve como XLSX e envie de novo.', 'SPREADSHEET_TOO_LARGE');
  }
  const total = content.readUInt32LE(4);
  let at = 8;
  let next = 0;
  for (let index = 0; index < total && at < size; index += 1) {
    if (at + 3 > size) throw malformed();
    let characters = content.readUInt16LE(at);
    const flags = content[at + 2];
    let width = 1 + (flags & 1);
    let trailing = 0;
    at += 3;
    if (flags & 0x08) {
      if (at + 2 > size) throw malformed();
      trailing += 4 * content.readUInt16LE(at);
      at += 2;
    }
    if (flags & 0x04) {
      if (at + 4 > size) throw malformed();
      trailing += content.readUInt32LE(at);
      at += 4;
    }
    while (characters > 0) {
      while (boundaries[next] < at) next += 1;
      if (at >= size) throw malformed();
      if (boundaries[next] === at) {
        width = content[at] ? 2 : 1;
        at += 1;
        continue;
      }
      const available = boundaries[next] - at;
      if (available % width) throw malformed();
      const taken = Math.min(characters, available / width);
      characters -= taken;
      at += taken * width;
    }
    at += trailing;
  }
}

/** Devolve a parte da pasta de trabalho pronta para o leitor, só com os registros necessários. */
export function prepareXlsWorkbook(buffer) {
  const stream = Buffer.from(workbookStream(buffer));
  const firstPart = stream.length < 8 ? 0 : stream.readUInt16LE(0);
  const [formulaLengthAt, formulaLengthBytes] = FORMULA_LENGTH.get(firstPart) || [];
  if (formulaLengthAt === undefined) throw malformed();
  // No BIFF8 o tamanho do texto de um formato tem dois bytes; antes dele, um.
  const isBiff8 = firstPart === BOF_BIFF5_OR_8 && stream.readUInt16LE(4) !== 0x0500;
  let linked = 0;
  let formats = 0;
  let sharedTables = 0;
  let current = null;

  // O registro e as suas continuações formam um conteúdo só: a conferência espera todas elas.
  const closeCurrent = () => {
    if (!current) return;
    if (current.characters > current.bytes) throw malformed();
    if (current.type === SHARED_STRINGS) assertSharedStrings(current.parts);
    if (current.type === HLINK && (current.continued || current.parts[0].includes(FILE_LINK))) stream.writeUInt16LE(IGNORED, current.at);
  };

  for (let at = 0; at + 4 <= stream.length;) {
    const type = stream.readUInt16LE(at);
    const length = stream.readUInt16LE(at + 2);
    const body = at + 4;
    const end = body + length;
    const holds = (offset, bytes) => offset + bytes <= length && end <= stream.length;
    if (CONTINUE_TYPES.has(type)) {
      if (current?.type === SHARED_STRINGS) {
        // As outras variantes de continuação têm cabeçalho próprio e não servem para texto.
        if (type !== 0x003c) throw malformed();
        current.parts.push(stream.subarray(body, end));
      }
      if (current) {
        current.bytes += length;
        current.continued = true;
      }
      if (!current?.needed || current.type === HLINK) stream.writeUInt16LE(IGNORED, at);
      at = end;
      continue;
    }
    closeCurrent();
    current = { type, at, needed: NEEDED.has(type), bytes: length, characters: 0, continued: false, parts: [stream.subarray(body, end)] };
    if (type === PASSWORD) throw protectedOrOther();
    if (type === HLINK || type === HLINK_TOOLTIP) {
      const reference = type === HLINK ? 0 : 2;
      if (!holds(reference, 8)) throw malformed();
      linked += linkedArea(stream, body + reference);
      assertLinkedCells(linked);
    } else if (type === FORMAT || type === BIFF2_FORMAT) {
      formats += 1;
      if (formats > MAX_FORMATS) throw refuseSpreadsheet(spreadsheetLimitMessage(MAX_FORMATS, 'formatos de número'), 'SPREADSHEET_TOO_LARGE');
    } else if (type === SHARED_STRINGS) {
      sharedTables += 1;
      if (sharedTables > 1) throw malformed();
    } else if (FORMULA_TYPES.has(type)) {
      // Só o valor gravado é usado. Zerado o tamanho, a fórmula não é interpretada.
      if (!holds(formulaLengthAt, formulaLengthBytes)) throw malformed();
      stream.writeUIntLE(0, body + formulaLengthAt, formulaLengthBytes);
    } else if (FORMULA_LENGTH.has(type)) {
      // Uma parte de outra versão mudaria a posição dos campos no meio do arquivo.
      const version = holds(0, 2) ? stream.readUInt16LE(body) : 0;
      const kind = holds(2, 2) ? stream.readUInt16LE(body + 2) : 0;
      if (type !== firstPart || (type === BOF_BIFF5_OR_8 && version < 0x0500 && (version !== 0 || kind === 0x0010))) throw malformed();
    }
    const text = TEXT_LENGTH.get(type);
    if (text) {
      const shorter = (type === FORMAT && !isBiff8) || (type === 0x0085 && firstPart === BOF_BIFF4);
      const [offset, bytes] = shorter ? [type === FORMAT ? 2 : 0, 1] : text;
      if (!holds(offset, bytes)) throw malformed();
      current.characters = stream.readUIntLE(body + offset, bytes);
      if (type === FORMAT && current.characters > SPREADSHEET_LIMITS.formatLength) throw malformed();
    }
    if (!current.needed) stream.writeUInt16LE(IGNORED, at);
    at = end;
  }
  closeCurrent();
  return stream;
}
