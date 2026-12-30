/** Planilhas sintéticas dos testes da rodada 39B-R3: legítimas, alteradas à mão e contêineres OLE montados setor a setor. */

import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';

export const CONTACTS = [['Nome', 'Telefone'], ['Cliente Teste', '51999999999']];
export const CNIS = [['Competência', 'Remuneração'], ['01/2024', '1.500,00'], ['02/2024', '1.600,00']];
/** Teto da suíte para uma recusa ou uma espera de `/api/health`; a folga cobre máquina carregada. */
export const MAX_BLOCK_MS = 1_500;

export function workbookBuffer(rows, bookType = 'xlsx', options = {}) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Dados');
  return Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType, compression: true, ...options }));
}

/** Troca ou cria partes do XLSX, como faria um arquivo editado à mão. */
export function withParts(buffer, parts) {
  const container = XLSX.CFB.read(buffer, { type: 'buffer' });
  for (const [name, edit] of Object.entries(parts)) {
    const entry = XLSX.CFB.find(container, name);
    const content = Buffer.from(typeof edit === 'function' ? edit(entry ? Buffer.from(entry.content).toString('utf8') : '') : edit);
    if (entry) {
      entry.content = content;
      entry.size = content.length;
    } else {
      XLSX.CFB.utils.cfb_add(container, name, content);
    }
  }
  return Buffer.from(XLSX.CFB.write(container, { type: 'buffer', fileType: 'zip', compression: true }));
}

const SECTOR = 512;
const END = -2;

function directoryEntry(name, type, { child = -1, start = END, size = 0 } = {}) {
  const entry = Buffer.alloc(128);
  entry.write(name, 0, 'utf16le');
  entry.writeUInt16LE((name.length + 1) * 2, 64);
  entry[66] = type;
  entry.writeInt32LE(-1, 68);
  entry.writeInt32LE(-1, 72);
  entry.writeInt32LE(child, 76);
  entry.writeInt32LE(start, 116);
  entry.writeUInt32LE(size, 120);
  return entry;
}

/**
 * Contêiner OLE com a pasta de trabalho `stream` em setores seguidos e `extra` setores no fim.
 * `link(next, setores)` altera a tabela que diz qual setor vem depois de cada um.
 */
export function oleFile(stream, { extra = 0, link = () => {} } = {}) {
  const body = Buffer.concat([stream, Buffer.alloc(Math.max(0, 4_096 - stream.length))]);
  const streamSectors = Math.ceil(body.length / SECTOR);
  let tables = 1;
  while (tables * 128 < tables + 1 + streamSectors + extra) tables += 1;
  assert.ok(tables <= 109, 'a prova cabe nos endereços do cabeçalho');
  const directory = tables;
  const first = tables + 1;
  const next = new Int32Array(tables * 128).fill(-1);
  next.fill(-3, 0, tables);
  next[directory] = END;
  for (let index = 0; index < streamSectors; index += 1) next[first + index] = index === streamSectors - 1 ? END : first + index + 1;
  link(next, { directory, first, last: first + streamSectors - 1, extra: first + streamSectors });

  const header = Buffer.alloc(SECTOR, 0xff);
  header.fill(0, 0, 76);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(header);
  header.writeUInt16LE(0x3e, 24);
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(tables, 44);
  header.writeInt32LE(directory, 48);
  header.writeUInt32LE(4_096, 56);
  header.writeInt32LE(END, 60);
  header.writeInt32LE(END, 68);
  for (let index = 0; index < tables; index += 1) header.writeInt32LE(index, 76 + index * 4);
  const entries = Buffer.concat([directoryEntry('Root Entry', 5, { child: 1 }), directoryEntry('Workbook', 2, { start: first, size: body.length }), Buffer.alloc(256)]);
  const filled = Buffer.alloc(streamSectors * SECTOR);
  body.copy(filled);
  return Buffer.concat([header, Buffer.from(next.buffer), entries, filled, Buffer.alloc(extra * SECTOR)]);
}

/** Só os registros da pasta de trabalho, sem o contêiner. */
export function workbookRecords(rows) {
  const container = XLSX.CFB.read(workbookBuffer(rows, 'xls'), { type: 'buffer' });
  return Buffer.from(XLSX.CFB.find(container, '/Workbook').content);
}

/** O último setor da pasta de trabalho aponta de volta para o primeiro. */
export const cyclicOle = rows => oleFile(workbookRecords(rows), { link: (next, { first, last }) => { next[last] = first; } });

/** `heads` cadeias que terminam no mesmo trecho de `tail` setores. */
export const fanOle = (rows, heads, tail) => oleFile(workbookRecords(rows), {
  extra: heads + tail,
  link: (next, { extra }) => {
    for (let index = 0; index < tail; index += 1) next[extra + index] = index === tail - 1 ? END : extra + index + 1;
    for (let index = 0; index < heads; index += 1) next[extra + tail + index] = extra;
  }
});

/** Repete até três vezes antes de reprovar: a carga da máquina não pode decidir o resultado. */
export function assertRefusedQuickly(label, read, matches) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 3 && ms >= MAX_BLOCK_MS; attempt += 1) {
    const startedAt = performance.now();
    assert.throws(read, matches, label);
    ms = Math.min(ms, performance.now() - startedAt);
  }
  assert.ok(ms < MAX_BLOCK_MS, `${label} levou ${Math.round(ms)} ms`);
}

export const refusedWith = pattern => error => error.statusCode === 400 && /^SPREADSHEET_/.test(error.code) && pattern.test(error.message);
