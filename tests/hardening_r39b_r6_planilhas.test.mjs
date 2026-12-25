/**
 * Rodada 39B-R6 — REV39B-R5-OBS-05: declaração de tipo ou de relação com aspa solta, ou de outro jeito fora do
 * padrão, não escapa mais da conferência. As planilhas legítimas, com aspas simples ou duplas, continuam aceitas.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e pequenos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';

import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { CNIS, assertRefusedQuickly, refusedWith, withParts, workbookBuffer } from './spreadsheet-fixtures.mjs';

const UNSUPPORTED = /formato deste arquivo não é aceito/;
const MALFORMED = /textos internos malformados/;
const EITHER = /formato deste arquivo não é aceito|textos internos malformados/;
const OPEN_XML = 'application/vnd.openxmlformats-officedocument.';
const STYLES = `${OPEN_XML}spreadsheetml.styles+xml`;
const image = `x${'<tr '.repeat(25_000)}`;

const read = buffer => () => readFirstSheet(buffer, { filename: 'a.xlsx' });
const withDeclaration = (tag, parts = {}) => withParts(workbookBuffer(CNIS), { '/xl/a.png': image, ...parts, '/[Content_Types].xml': xml => xml.replace('</Types>', `${tag}</Types>`) });
const withRelationship = change => withParts(workbookBuffer(CNIS), { '/xl/media/a.png': image, '/xl/_rels/workbook.xml.rels': change });

test('OBS-05: imagem declarada como estilo, texto ou comentário com aspa solta é recusada', () => {
  for (const type of ['styles', 'sharedStrings', 'comments', 'worksheet', 'sheet.main']) {
    const declared = `${OPEN_XML}spreadsheetml.${type}+xml`;
    for (const tag of [
      `<Override PartName="/xl/a.png" 'x:ContentType="${declared}"/>`,
      `<Override 'x:PartName="/xl/a.png" ContentType="${declared}"/>`,
      `<Override PartName='/xl/a.png' 'x:ContentType='${declared}'/>`,
      `<Override 'x:ContentType="${declared}" PartName="/xl/a.png"></Override>`
    ]) assertRefusedQuickly(tag, read(withDeclaration(tag)), refusedWith(MALFORMED));
  }
});

test('OBS-05: sem aspas, com nome estranho ou com a tag aberta também é recusada', () => {
  for (const tag of [
    `<Override PartName=/xl/a.png ContentType=${STYLES}/>`,
    `<Override PartName="/xl/a.png"ContentType="${STYLES}"/>`,
    `<Override PartName="/xl/a.png" =x:ContentType="${STYLES}"/>`,
    `<Override PartName="/xl/a.png" "ContentType="${STYLES}"/>`,
    `<:Override PartName="/xl/a.png" 'x:ContentType="${STYLES}"/>`,
    `<x:Override PartName="/xl/a.png" 'x:ContentType="${STYLES}"/>`,
    `<Override PartName="/xl/a.png" ContentType="${STYLES}"`,
    `<Override\u00a0PartName="/xl/a.png" ContentType="${STYLES}"/>`
  ]) assertRefusedQuickly(tag, read(withDeclaration(tag)), refusedWith(EITHER));
});

test('OBS-05: aspas trocadas, ordem invertida, atributo repetido e prefixo são conferidos', () => {
  for (const tag of [
    `<Override ContentType='${STYLES}' PartName='/xl/a.png'/>`,
    `<Override\n\tContentType = "${STYLES}"\r\n PartName = '/xl/a.png' />`,
    `<Override PartName="/xl/styles.xml" PartName="/xl/a.png" ContentType="${STYLES}"/>`,
    `<Override PartName="/xl/a.png" ContentType="image/png" ContentType="${STYLES}"/>`,
    `<Override PartName="/xl/a.png" ContentType="${STYLES}" ContentType="image/png"/>`,
    `<Override x:PartName="/xl/a.png" y:ContentType="${STYLES}"/>`,
    `<:Override PartName="/xl/a.png" ContentType="${STYLES}"/>`,
    `<Override PartName="/xl/a.png" Extra="a > b" ContentType="${STYLES}"/>`
  ]) assertRefusedQuickly(tag, read(withDeclaration(tag)), refusedWith(UNSUPPORTED));
});

test('OBS-05: a relação com aspa solta também é recusada', () => {
  for (const change of [
    xml => xml.replace('Target="worksheets/sheet1.xml"', `'x:Target="media/a.png"`),
    xml => xml.replace(/<Relationship ([^>]*)Type="([^"]*worksheet)"/, `<Relationship $1'x:Type="$2"`),
    xml => xml.replace('Target="worksheets/sheet1.xml"', 'Target=media/a.png')
  ]) assertRefusedQuickly('relação', read(withRelationship(change)), refusedWith(EITHER));
  assertRefusedQuickly('imagem', read(withRelationship(xml => xml.replace('Target="worksheets/sheet1.xml"', `Target='media/a.png'`))), refusedWith(UNSUPPORTED));
});

test('OBS-05: tudo o que o leitor entende como declaração de estilo passa pela conferência', () => {
  // Pedaços combinados de todas as formas: se o leitor chega à imagem, a conferência precisa recusar o arquivo.
  const names = ['', "'x:", 'x:', "'", '='];
  const quotes = ['"', "'", ''];
  const spaces = [' ', '\n', '\t', '  '];
  let understood = 0;
  for (const first of names) for (const second of names) for (const q1 of quotes) for (const q2 of quotes) for (const space of spaces) {
    const tag = `<Override${space}${first}PartName=${q1}/xl/a.png${q1}${space}${second}ContentType=${q2}${STYLES}${q2}/>`;
    const file = withDeclaration(tag, { '/xl/a.png': 'x' });
    const parsed = XLSX.read(file, { type: 'buffer' });
    if (!parsed.Directory?.styles?.includes('/xl/a.png')) continue;
    understood += 1;
    assert.throws(read(file), refusedWith(EITHER), tag);
  }
  assert.ok(understood >= 20, `o leitor entendeu ${understood} formas`);
});

test('OBS-05: declarações legítimas continuam aceitas, com aspas simples ou duplas', () => {
  const bytes = Buffer.from([0, 0x3c, 0x74, 0x72, 0x20, 0xff, 0x26, 0x3c]);
  for (const [tag, name, content] of [
    [`<Override PartName='/xl/attachedToolbars.bin' ContentType='application/vnd.ms-excel.attachedToolbars'/>`, '/xl/attachedToolbars.bin', bytes],
    ['<Override ContentType="image/svg+xml" PartName="/xl/media/image1.svg" />', '/xl/media/image1.svg', '<svg/>'],
    ['<Override PartName="/docProps/a.psmdcp" ContentType="application/vnd.openxmlformats-package.core-properties+xml"></Override>', '/docProps/a.psmdcp', '<a/>'],
    [`<Override\r\n  PartName="/xl/textos&amp;notas.xml"\r\n  ContentType="${OPEN_XML}spreadsheetml.sharedStrings+xml"\r\n/>`, '/xl/textos&amp;notas.xml', '<sst/>'],
    [`<Override PartName="/xl/d'água.png" ContentType="image/png"/>`, "/xl/d'água.png", bytes],
    [`<Override PartName="/xl/calcChain.xml" ContentType="${OPEN_XML}spreadsheetml.calcChain+xml"/>`, '/xl/calcChain.xml', '<calcChain/>']
  ]) assert.deepEqual(read(withDeclaration(tag, { '/xl/a.png': bytes, [name]: content }))().matrix, CNIS, tag);
  const singleQuotes = xml => xml.replaceAll('"', "'");
  assert.deepEqual(read(withParts(workbookBuffer(CNIS), { '/[Content_Types].xml': singleQuotes, '/xl/_rels/workbook.xml.rels': singleQuotes, '/_rels/.rels': singleQuotes }))().matrix, CNIS);
});

test('OBS-05: conferir declarações incompletas em quantidade custa milissegundos', () => {
  for (const unit of ['<Override ', '<Override a="', "<Override a='b' ", '<Override a="b"c', '<Override = = ']) {
    assertRefusedQuickly(unit, read(withDeclaration(unit.repeat(900))), refusedWith(MALFORMED));
  }
});
