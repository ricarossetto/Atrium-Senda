/**
 * Rodada 39B-R5 — REV39B-R4-OBS-01: a planilha legítima com partes incomuns é aceita, e a parte dispensada
 * da conta de marcas continua sem poder se passar por folha, texto, estilo ou comentário.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e pequenos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { CNIS, CONTACTS, assertRefusedQuickly, refusedWith, withParts, workbookBuffer } from './spreadsheet-fixtures.mjs';

const MARKUP = /marcações incompletas ou em excesso/;
const UNSUPPORTED = /formato deste arquivo não é aceito/;
const OPEN_XML = 'application/vnd.openxmlformats-officedocument.';
const EXCEL = 'application/vnd.ms-excel.';
const PACKAGE = 'application/vnd.openxmlformats-package.';
const marks = '<tr '.repeat(25_000);
const bytes = Buffer.from([0, 0x3c, 0x74, 0x72, 0x20, 0xff, 0x26, 0x3c]);
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
const coreProperties = '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"><cp:revision>2</cp:revision></cp:coreProperties>';

const read = buffer => () => readFirstSheet(buffer, { filename: 'a.xlsx' });
const override = (type, name) => xml => xml.replace('</Types>', `<Override PartName="${name}" ContentType="${type}"/></Types>`);
const withOverride = (type, name, content = bytes) => withParts(workbookBuffer(CNIS), { [name]: content, '/[Content_Types].xml': override(type, name) });

test('OBS-01: partes incomuns que o leitor não abre como planilha são aceitas', () => {
  const cases = [
    [`${EXCEL}attachedToolbars`, '/xl/attachedToolbars.bin'],
    ['image/svg+xml', '/xl/media/image1.svg', svg],
    [`${PACKAGE}core-properties+xml`, '/package/services/metadata/core-properties/0a1b2c.psmdcp', coreProperties],
    [`${OPEN_XML}customXmlProperties+xml`, '/customXml/item&1.xml', '<a/>'],
    [`${OPEN_XML}spreadsheetml.sharedStrings+xml`, '/xl/textos&amp;notas.xml', '<sst/>'],
    [`${EXCEL}wsSortMap`, '/xl/worksheetsSortMap1.bin'],
    [`${EXCEL}pivotCacheRecords`, '/xl/pivotCache/pivotCacheRecords1.bin'],
    [`${EXCEL}controlproperties+xml`, '/xl/ctrlProps/a&b.dat', '<a/>'],
    ['application/vnd.ms-office.activeX+xml', '/xl/activeX/activeX1.dat', '<a/>']
  ];
  for (const [type, name, content] of cases) assert.deepEqual(read(withOverride(type, name, content))().matrix, CNIS, `${type} em ${name}`);
});

test('OBS-01: a importação completa aceita a planilha com barra de ferramentas, SVG e propriedades', async () => {
  const file = withParts(workbookBuffer(CONTACTS), {
    '/xl/attachedToolbars.bin': bytes,
    '/xl/media/image1.svg': svg,
    '/docProps/a.psmdcp': coreProperties,
    '/[Content_Types].xml': xml => [
      [`${EXCEL}attachedToolbars`, '/xl/attachedToolbars.bin'], ['image/svg+xml', '/xl/media/image1.svg'], [`${PACKAGE}core-properties+xml`, '/docProps/a.psmdcp']
    ].reduce((text, [type, name]) => override(type, name)(text), xml)
  });
  const { contacts } = await parseUploadedSpreadsheet({ filename: 'contatos.xlsx', base64: file.toString('base64') });
  assert.deepEqual(contacts.map(contact => contact.name), ['Cliente Teste']);
});

test('OBS-01: folha com "&" no nome do arquivo é lida', () => {
  const file = withParts(workbookBuffer(CNIS), {
    '/xl/worksheets/a&b.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData></worksheet>',
    '/xl/_rels/workbook.xml.rels': xml => xml.replace('worksheets/sheet1.xml', 'worksheets/a&b.xml')
  });
  assert.deepEqual(read(file)().matrix, [[7]]);
});

test('OBS-01: imagem, macro e nome disfarçado continuam recusados quando declarados como parte da planilha', () => {
  const types = [
    ...['sheet.main', 'template.main', 'worksheet', 'chartsheet', 'dialogsheet', 'sharedStrings', 'styles', 'comments', 'sheetMetadata'].map(type => `${OPEN_XML}spreadsheetml.${type}+xml`),
    ...['worksheet', 'macrosheet', 'macrosheet+xml', 'sharedStrings', 'styles', 'comments', 'threadedcomments+xml', 'person+xml', 'sheet.macroEnabled.main+xml', 'sheet.binary.macroEnabled.main'].map(type => EXCEL + type),
    `${OPEN_XML}theme+xml`, `${OPEN_XML}custom-properties+xml`, `${OPEN_XML}extended-properties+xml`, `${PACKAGE}core-properties+xml`
  ];
  for (const type of types) {
    for (const name of ['/xl/media/image1.png', '/xl/vbaProject.bin']) {
      assertRefusedQuickly(`${type} em ${name}`, read(withOverride(type, name, `x${marks}`)), refusedWith(UNSUPPORTED));
    }
  }
  const styles = `${EXCEL}styles`;
  for (const name of ['/xl/a.xml&#46;png', '/xl/a.png&#46;xml&#46;png', '/xl/semextensao', '/xl/a.xml/', '/xl/a.xml.svg', '/xl/a&amp;b.png']) {
    assertRefusedQuickly(name, read(withParts(workbookBuffer(CNIS), { '/[Content_Types].xml': override(styles, name) })), refusedWith(UNSUPPORTED));
  }
  const target = name => read(withParts(workbookBuffer(CNIS), { '/xl/_rels/workbook.xml.rels': xml => xml.replace('worksheets/sheet1.xml', name) }));
  for (const name of ['worksheets/sheet1.bi&#110;', 'media/a&amp;b.png', 'worksheets/sheet1.xml&#46;bin']) assertRefusedQuickly(name, target(name), refusedWith(UNSUPPORTED));
});

test('OBS-01: a parte aceita com nome novo segue o teto de marcas sem fim', () => {
  assertRefusedQuickly('propriedades', read(withOverride(`${PACKAGE}core-properties+xml`, '/docProps/a.psmdcp', `x${marks}`)), refusedWith(MARKUP));
  assertRefusedQuickly('SVG', read(withOverride('image/svg+xml', '/xl/media/image1.svg', `<svg>${marks}`)), refusedWith(MARKUP));
  assertRefusedQuickly('textos com "&" no nome', read(withOverride(`${EXCEL}sharedStrings`, '/xl/a&b.xml', `x${marks}`)), refusedWith(MARKUP));
});
