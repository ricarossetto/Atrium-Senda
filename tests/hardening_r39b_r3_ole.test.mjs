/**
 * Rodada 39B-R3 — REV39B-R2-BLK-01: o contêiner OLE de um XLS nunca custa mais que o seu tamanho.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e pequenos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as XLSX from 'xlsx';

import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { readWorkbookStream } from '../lib/spreadsheet-cfb.mjs';
import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { CNIS, CONTACTS, assertRefusedQuickly, cyclicOle, fanOle, oleFile, refusedWith, workbookBuffer, workbookRecords } from './spreadsheet-fixtures.mjs';

const MALFORMED = /registros internos inválidos/;

test('REV39B-R2-BLK-01: cadeia de setores em círculo é recusada nas duas leituras', () => {
  const casos = {
    'a planilha volta ao começo': cyclicOle,
    'setor que aponta para si mesmo': rows => oleFile(workbookRecords(rows), { link: (next, { first }) => { next[first] = first; } }),
    'diretório em círculo': rows => oleFile(workbookRecords(rows), { link: (next, { directory }) => { next[directory] = directory; } }),
    'círculo fora da planilha': rows => oleFile(workbookRecords(rows), { extra: 2, link: (next, { extra }) => { next[extra] = extra + 1; next[extra + 1] = extra; } }),
    'tabela de endereços em círculo': rows => {
      const file = oleFile(workbookRecords(rows), { extra: 1 });
      const extra = file.length / 512 - 2;
      file.writeInt32LE(extra, 68);
      file.writeUInt32LE(0x7fffffff, 72);
      file.fill(0xff, file.length - 512);
      file.writeInt32LE(extra, file.length - 4);
      return file;
    }
  };
  for (const [label, build] of Object.entries(casos)) {
    const contacts = build(CONTACTS);
    assert.ok(contacts.length < 12_000, `${label}: o arquivo da prova é pequeno`);
    assertRefusedQuickly(label, () => readFirstSheet(contacts, { filename: 'contatos.xls' }), refusedWith(MALFORMED));
    const base64 = build(CNIS).toString('base64');
    assertRefusedQuickly(`CNIS com ${label}`, () => parseCnisPlanilha({ base64, filename: 'cnis.xls' }), error => error.name === 'CnisExtratoError' && MALFORMED.test(error.message));
  }
});

test('REV39B-R2-BLK-01: cadeias que terminam no mesmo trecho são recusadas sem multiplicar a memória', () => {
  for (const [heads, tail] of [[2, 1], [200, 200], [300, 300]]) {
    const file = fanOle(CONTACTS, heads, tail);
    const before = process.memoryUsage().arrayBuffers;
    assertRefusedQuickly(`leque ${heads} × ${tail}`, () => readFirstSheet(file, { filename: 'a.xls' }), refusedWith(MALFORMED));
    const grown = process.memoryUsage().arrayBuffers - before;
    assert.ok(grown < file.length * 4 + 1_000_000, `leque ${heads} × ${tail} reservou ${grown} bytes para um arquivo de ${file.length}`);
  }
});

test('REV39B-R2-BLK-01: contêiner truncado ou com endereço inexistente é recusado, sem erro interno', () => {
  const records = workbookRecords(CONTACTS);
  const casos = {
    'só a assinatura': Buffer.from('d0cf11e0a1b11ae1', 'hex'),
    'só o cabeçalho': oleFile(records).subarray(0, 512),
    'próximo setor fora do arquivo': oleFile(records, { link: (next, { first }) => { next[first] = 1_000_000; } }),
    'diretório fora do arquivo': (() => { const file = oleFile(records); file.writeInt32LE(1_000_000, 48); return file; })(),
    'parte ligada a si mesma no diretório': (() => { const file = oleFile(records); file.writeInt32LE(1, 512 * 2 + 128 + 68); return file; })()
  };
  for (const [label, file] of Object.entries(casos)) {
    assertRefusedQuickly(label, () => readFirstSheet(file, { filename: 'a.xls' }), refusedWith(MALFORMED));
  }
  const other = oleFile(records);
  other.write('Outra', 512 * 2 + 128, 'utf16le');
  assert.throws(() => readFirstSheet(other, { filename: 'a.xls' }), refusedWith(/formato não aceito/));
});

test('REV39B-R2-BLK-01: XLS legítimo entrega os mesmos registros que a biblioteca leria', () => {
  const rows = count => Array.from({ length: count }, (_, index) => [`Cliente Teste ${index}`, index]);
  const container = stream => {
    const file = XLSX.CFB.utils.cfb_new();
    XLSX.CFB.utils.cfb_add(file, '/Workbook', stream);
    return Buffer.from(XLSX.CFB.write(file, { type: 'buffer' }));
  };
  const extended = 'tabela de endereços além do cabeçalho (mais de 7 MB)';
  const files = {
    'planilha pequena, no trecho de setores pequenos': container(workbookRecords(CONTACTS).subarray(0, 3_000)),
    'planilha média': workbookBuffer(rows(3_000), 'xls'),
    [extended]: container(Buffer.from(Uint32Array.from({ length: 1_900_000 }, (_, index) => index).buffer)),
    BIFF5: workbookBuffer(CONTACTS, 'biff5'),
    'relatório do eproc higienizado': readFileSync(new URL('./fixtures/wave_d/RelatorioProcessos_sanitized.xls', import.meta.url)),
    'citação do eproc higienizada': readFileSync(new URL('./fixtures/wave_d/citacaoIntimacao_sanitized.xls', import.meta.url))
  };
  for (const [label, file] of Object.entries(files)) {
    const read = XLSX.CFB.read(file, { type: 'buffer' });
    const expected = XLSX.CFB.find(read, '/Workbook') || XLSX.CFB.find(read, '/Book');
    assert.ok(expected.content.length > 0, label);
    assert.ok(readWorkbookStream(Buffer.from(file)).equals(Buffer.from(expected.content)), label);
  }
  assert.ok(files[extended].readInt32LE(68) >= 0);
  assert.deepEqual(readFirstSheet(oleFile(workbookRecords(CONTACTS)), { filename: 'a.xls' }).matrix, CONTACTS);
  // Uma planilha incorporada em outra traz a própria "Workbook" em um nível abaixo; vale a principal.
  const nested = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(nested, '/MBD001/Workbook', workbookRecords([['incorporada']]));
  XLSX.CFB.utils.cfb_add(nested, '/Workbook', workbookRecords(CONTACTS));
  assert.deepEqual(readFirstSheet(Buffer.from(XLSX.CFB.write(nested, { type: 'buffer' })), { filename: 'a.xls' }).matrix, CONTACTS);
});
