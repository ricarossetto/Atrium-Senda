/**
 * Extrai a pasta de trabalho de um contêiner OLE (o invólucro do XLS) sem entregá-lo à biblioteca.
 *
 * O arquivo é dividido em setores, e uma tabela diz qual setor vem depois de cada um. A biblioteca
 * segue essa tabela sem conferir: um elo que volta para trás ocupa o servidor até acabar a memória,
 * e muitas cadeias que terminam no mesmo trecho fazem 1 MB virar mais de 1 GB. Aqui cada setor
 * pertence a uma só cadeia, como o formato exige, e o custo nunca passa do tamanho do arquivo.
 */
import { refuseSpreadsheet } from './spreadsheet-guard.mjs';

const SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const HEADER_BYTES = 512;
const HEADER_FAT_ADDRESSES = 109;
const END_OF_CHAIN = -2;
const MINI_SECTOR_BYTES = 64;
/** Conteúdo menor que isto fica no trecho de setores pequenos. */
const MINI_CUTOFF_BYTES = 4_096;
const ENTRY_BYTES = 128;
const STREAM = 2;
const ROOT = 5;

export const malformedXls = () => refuseSpreadsheet('A planilha tem registros internos inválidos e não foi processada. Abra-a no programa de planilhas, salve como XLSX e envie de novo.', 'SPREADSHEET_MALFORMED');

function readHeader(file) {
  if (file.length < HEADER_BYTES || !file.subarray(0, 8).equals(SIGNATURE)) throw malformedXls();
  const version = file.readUInt16LE(26);
  const shift = file.readUInt16LE(30);
  if (!((version === 3 && shift === 9) || (version === 4 && shift === 12)) || file.readUInt16LE(32) !== 6) throw malformedXls();
  const sectorBytes = 2 ** shift;
  return {
    sectorBytes,
    sectorCount: Math.max(0, Math.ceil(file.length / sectorBytes) - 1),
    directoryStart: file.readInt32LE(48),
    miniTableStart: file.readInt32LE(60),
    extraTableStart: file.readInt32LE(68)
  };
}

/** Para cada setor, o próximo da cadeia; negativo quando a cadeia acaba. */
function readSectorTable(file, { sectorBytes, sectorCount, extraTableStart }) {
  const sectorAt = index => file.subarray((index + 1) * sectorBytes, (index + 2) * sectorBytes);
  const addresses = [];
  for (let index = 0; index < HEADER_FAT_ADDRESSES; index += 1) {
    const address = file.readInt32LE(76 + index * 4);
    if (address < 0) break;
    addresses.push(address);
  }
  const seen = new Set();
  for (let index = extraTableStart; index >= 0 && index < sectorCount;) {
    if (seen.has(index)) throw malformedXls();
    seen.add(index);
    const sector = sectorAt(index);
    if (sector.length < sectorBytes) break;
    for (let at = 0; at < sectorBytes - 4; at += 4) {
      const address = sector.readInt32LE(at);
      if (address === END_OF_CHAIN) break;
      addresses.push(address);
    }
    index = sector.readInt32LE(sectorBytes - 4);
  }

  const next = new Int32Array(sectorCount).fill(END_OF_CHAIN);
  const perSector = sectorBytes / 4;
  for (let page = 0; page * perSector < sectorCount && page < addresses.length; page += 1) {
    if (addresses[page] < 0 || addresses[page] >= sectorCount) continue;
    const sector = sectorAt(addresses[page]);
    for (let index = 0; index < perSector && page * perSector + index < sectorCount && index * 4 + 4 <= sector.length; index += 1) {
      next[page * perSector + index] = sector.readInt32LE(index * 4);
    }
  }
  return next;
}

/** Recusa setor com dois anteriores (cadeias que se juntam) e cadeia que volta para si mesma. */
function assertSeparateChains(next) {
  const hasPrevious = new Uint8Array(next.length);
  for (const target of next) {
    if (target < 0 || target >= next.length) continue;
    if (hasPrevious[target]) throw malformedXls();
    hasPrevious[target] = 1;
  }
  const reached = new Uint8Array(next.length);
  for (let start = 0; start < next.length; start += 1) {
    if (hasPrevious[start]) continue;
    for (let sector = start; sector >= 0 && sector < next.length; sector = next[sector]) reached[sector] = 1;
  }
  // Quem tem anterior e não foi alcançado a partir de nenhum começo está em um círculo.
  if (reached.includes(0)) throw malformedXls();
}

/** Junta os trechos de uma cadeia, sem passar de `bytes`. */
function readChain(source, next, start, { unit, origin = 0, bytes = Infinity }) {
  const pieces = [];
  const seen = new Uint8Array(next.length);
  let total = 0;
  for (let index = start; index >= 0 && total < bytes; index = next[index]) {
    if (index >= next.length || seen[index]) throw malformedXls();
    seen[index] = 1;
    const piece = source.subarray(origin + index * unit, origin + (index + 1) * unit);
    pieces.push(piece);
    total += unit;
  }
  const content = Buffer.concat(pieces);
  return content.length > bytes ? content.subarray(0, bytes) : content;
}

function readEntry(directory, index) {
  const at = index * ENTRY_BYTES;
  const nameBytes = Math.min(directory.readUInt16LE(at + 64), 64);
  return {
    name: directory.toString('utf16le', at, at + Math.max(0, nameBytes - 2)).toLowerCase(),
    type: directory[at + 66],
    siblings: [directory.readInt32LE(at + 68), directory.readInt32LE(at + 72)],
    child: directory.readInt32LE(at + 76),
    start: directory.readInt32LE(at + 116),
    size: directory.readUInt32LE(at + 120)
  };
}

/** Partes no primeiro nível: uma planilha incorporada em outra tem a sua própria "Workbook" mais abaixo. */
function readTopEntries(directory) {
  const count = Math.floor(directory.length / ENTRY_BYTES);
  if (!count) throw malformedXls();
  const root = readEntry(directory, 0);
  if (root.type !== ROOT) throw malformedXls();
  const entries = [];
  const seen = new Set();
  const pending = [root.child];
  while (pending.length) {
    const index = pending.pop();
    if (index < 0) continue;
    if (index >= count || seen.has(index)) throw malformedXls();
    seen.add(index);
    const entry = readEntry(directory, index);
    entries.push(entry);
    pending.push(...entry.siblings);
  }
  return { root, entries };
}

/** Devolve a parte "Workbook" (ou "Book", nas versões antigas), ou `null` se o arquivo não tiver nenhuma. */
export function readWorkbookStream(file) {
  const header = readHeader(file);
  const next = readSectorTable(file, header);
  assertSeparateChains(next);
  const chain = (start, bytes) => readChain(file, next, start, { unit: header.sectorBytes, origin: header.sectorBytes, bytes });
  const { root, entries } = readTopEntries(chain(header.directoryStart));
  const find = name => entries.find(entry => entry.type === STREAM && entry.name === name);
  const entry = find('workbook') || find('book');
  if (!entry) return null;
  if (entry.size >= MINI_CUTOFF_BYTES) return chain(entry.start, entry.size);

  const table = chain(header.miniTableStart);
  const miniNext = new Int32Array(Math.floor(table.length / 4));
  for (let index = 0; index < miniNext.length; index += 1) miniNext[index] = table.readInt32LE(index * 4);
  return readChain(chain(root.start), miniNext, entry.start, { unit: MINI_SECTOR_BYTES, bytes: entry.size });
}
