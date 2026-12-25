/**
 * Rodada 39B-R4 — REV39B-R3-OBS-05 e OBS-08: arquivo ilegível recebe mensagem clara em português, e as marcas
 * sem fim têm teto com qualquer conteúdo antes delas.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e pequenos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { CNIS, assertRefusedQuickly, refusedWith, withParts, workbookBuffer } from './spreadsheet-fixtures.mjs';

const MARKUP = /marcações incompletas ou em excesso/;
const UNSUPPORTED = /formato deste arquivo não é aceito/;
const marks = '<tr '.repeat(25_000);
const read = (buffer, filename = 'a.xlsx') => () => readFirstSheet(buffer, { filename });

test('OBS-08: o que vem antes da primeira marca não dispensa o teto', () => {
  for (const before of ['x', '\u00a0', '\u200b', '\u0001', '> ', 'texto antes ']) {
    for (const part of ['/xl/x.xml', '/xl/sharedStrings.xml', '/xl/worksheets/sheet1.xml', '/xl/drawings/vmlDrawing1.vml', '/xl/_rels/workbook.xml.rels']) {
      assertRefusedQuickly(`${JSON.stringify(before)} em ${part}`, read(withParts(workbookBuffer(CNIS), { [part]: `${before}${marks}` })), refusedWith(MARKUP));
    }
  }
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`x${marks}`, 'utf16le')]);
  assertRefusedQuickly('UTF-16', read(withParts(workbookBuffer(CNIS), { '/xl/x.xml': utf16 })), refusedWith(MARKUP));
  for (const html of [`<html>${marks}`, `<table><tr><td>a</td></tr>${marks}</table>`]) {
    assertRefusedQuickly('HTML depois de espaço fixo', read(Buffer.concat([Buffer.from([0xa0]), Buffer.from(html)]), 'a.xls'), refusedWith(MARKUP));
  }
});

test('OBS-08: parte binária só é dispensada do teto se a planilha não a usar como texto', () => {
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const image = '/xl/media/image1.png';
  const override = (type, name) => xml => xml.replace('</Types>', `<Override note=">" ContentType="application/vnd.${type}" PartName="${name}"/></Types>`);
  const cases = {
    'textos declarados em uma imagem': { '/[Content_Types].xml': override('openxmlformats-officedocument.spreadsheetml.sharedStrings+xml', image) },
    'estilos declarados em uma imagem': { '/[Content_Types].xml': override('ms-excel.styles', image) },
    'folha apontada para uma imagem': { '/xl/_rels/workbook.xml.rels': xml => xml.replace(/worksheets\/sheet1\.xml/, 'media/image1.png') },
    'comentários apontados para uma imagem': { '/xl/worksheets/_rels/sheet1.xml.rels': `<Relationships><Relationship Id="r1" Type="${REL}/comments" Target="../media/image1.png"/></Relationships>` }
  };
  for (const [label, parts] of Object.entries(cases)) {
    assertRefusedQuickly(label, read(withParts(workbookBuffer(CNIS), { [image]: `x${marks}`, ...parts })), refusedWith(UNSUPPORTED));
  }
});

test('OBS-08: imagem, macro e objeto incorporado legítimos continuam aceitos', () => {
  let seed = 11;
  const bytes = Buffer.from(Uint8Array.from({ length: 2_000_000 }, () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) >> 16));
  const file = withParts(workbookBuffer(CNIS), {
    '/xl/media/image1.png': bytes,
    '/xl/vbaProject.bin': bytes.subarray(0, 900_000),
    '/xl/embeddings/oleObject1.bin': bytes.subarray(900_000),
    '/xl/printerSettings/printerSettings1.bin': 'x',
    '/[Content_Types].xml': xml => xml.replace('</Types>', '<Default Extension="png" ContentType="image/png"/><Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/><Override PartName="/xl/printerSettings/printerSettings1.bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"/></Types>'),
    '/xl/worksheets/_rels/sheet1.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>'
  });
  assert.deepEqual(read(file)().matrix, CNIS);
});

test('OBS-05: arquivo que a biblioteca não consegue ler recebe orientação em português', async () => {
  const xml = body => Buffer.from(`<?xml version="1.0"?><Workbook xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${body}</Workbook>`);
  const files = {
    'XML 2003 com fim de folha sem começo': xml('</Worksheet>'),
    'XML 2003 cortado': xml('<Worksheet ss:Name="A"><Table><Row></Table></Row>'),
    'HTML sem tabela': Buffer.from('<html><body><p>Sessão encerrada</p></body></html>'),
    'HTML com tabela sem fim': Buffer.from('<html><table><tr><td>a</td></tr></html>'),
    'XLSX sem a pasta de trabalho': withParts(workbookBuffer(CNIS), { '/[Content_Types].xml': '<Types xmlns="http://example.test/outro"></Types>' })
  };
  for (const [label, file] of Object.entries(files)) {
    const base64 = file.toString('base64');
    for (const [reader, attempt] of [['importação', async () => parseUploadedSpreadsheet({ filename: 'a.xls', base64 })], ['CNIS', async () => parseCnisPlanilha({ filename: 'a.xls', base64 })]]) {
      await assert.rejects(attempt, error => {
        assert.match(error.message, /^(?:Não foi possível ler a planilha|O arquivo não tem nenhuma tabela)/, `${label} (${reader}): ${error.message}`);
        assert.doesNotMatch(error.message, /undefined|invalid|could not|unknown|cannot|error/i, label);
        assert.equal(reader === 'CNIS' || error.statusCode === 400, true, label);
        return true;
      });
    }
  }
  await assert.rejects(async () => parseUploadedSpreadsheet({ filename: 'a.xls', base64: files['HTML sem tabela'].toString('base64') }), /nenhuma tabela para ler\. Se ele abre/);
});
