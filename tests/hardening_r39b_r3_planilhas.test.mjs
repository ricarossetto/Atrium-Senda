/**
 * Rodada 39B-R3 — REV39B-R2-BLK-02 a BLK-04: nenhuma marca, repetição ou referência dentro de uma
 * planilha pequena custa mais que o tamanho do arquivo.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e pequenos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { CNIS, CONTACTS, assertRefusedQuickly, refusedWith, withParts, workbookBuffer } from './spreadsheet-fixtures.mjs';

const MARKUP = /marcações incompletas ou em excesso/;

/** A mesma recusa vale para a importação e para o CNIS. */
function assertBothRefuse(label, buffer, pattern) {
  assertRefusedQuickly(label, () => readFirstSheet(buffer, { filename: 'arquivo.xls' }), refusedWith(pattern));
  assertRefusedQuickly(`CNIS com ${label}`, () => parseCnisPlanilha({ base64: buffer.toString('base64'), filename: 'cnis.xls' }), error => error.name === 'CnisExtratoError' && pattern.test(error.message));
}

test('REV39B-R2-BLK-03: marcas sem fim em uma parte do ZIP são recusadas, mesmo que a planilha não a use', () => {
  for (const megabytes of [1, 2]) {
    const marks = '<tr '.repeat(megabytes * 262_144);
    for (const [name, content] of Object.entries({
      '/xl/x.xml': marks,
      '/xl/sharedStrings.xml': marks,
      '/xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet><sheetData>${marks}`,
      '/docProps/app.xml': `\ufeff  ${marks.replaceAll('tr', 'x:row')}`
    })) {
      const file = withParts(workbookBuffer(CNIS), { [name]: content });
      assert.ok(file.length < 150_000, `${name}: o arquivo da prova é pequeno`);
      assertBothRefuse(`${megabytes} MB de "<tr " em ${name}`, file, MARKUP);
    }
  }
});

test('REV39B-R2-BLK-04: HTML e XML com marcas sem fim são recusados em tempo proporcional ao tamanho', () => {
  for (const kilobytes of [400, 1_500]) {
    const marks = '<tr '.repeat(kilobytes * 256);
    assertBothRefuse(`HTML de ${kilobytes} KB sem tabela`, Buffer.from(`<html>${marks}`), MARKUP);
    assertBothRefuse(`HTML de ${kilobytes} KB com tabela`, Buffer.from(`<table>${marks}</table>`), MARKUP);
    assertBothRefuse(`XML 2003 de ${kilobytes} KB`, Buffer.from(`<?xml version="1.0"?><Workbook>${marks.replaceAll('tr', 'Row')}</Workbook>`), MARKUP);
  }
});

test('REV39B-R2-BLK-03/04: "<" solto em texto e imagem dentro do arquivo não impedem a leitura', () => {
  const loose = [['Nome', 'Nota'], ['Cliente Teste', 'valor <b e c>d']];
  const html = `<table><tr><td>Nome</td><td>Nota</td></tr>${'<tr><td>Cliente Teste</td><td>a <b 1 < 2</td></tr>'.repeat(300)}</table>`;
  assert.equal(readFirstSheet(Buffer.from(html), { filename: 'a.xls' }).matrix.length, 301);
  // Bytes quaisquer de uma foto formam milhares de "<" seguidos de letra.
  let seed = 7;
  const picture = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(Uint8Array.from({ length: 3_000_000 }, () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) >> 16))]);
  assert.deepEqual(readFirstSheet(withParts(workbookBuffer(loose), { '/xl/media/image1.png': picture }), { filename: 'a.xlsx' }).matrix, loose);
});
