/**
 * Rodada 39B-R3 — REV39B-R2-BLK-02 a BLK-04: nenhuma marca, repetição ou referência dentro de uma
 * planilha pequena custa mais que o tamanho do arquivo.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e pequenos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { CNIS, CONTACTS, MAX_BLOCK_MS, assertRefusedQuickly, refusedWith, withParts, workbookBuffer } from './spreadsheet-fixtures.mjs';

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

const xml2003 = (table, { styles = '', rows = [['Competência', 'Remuneração'], ['01/2024', '1.500,00']], cell = '' } = {}) => Buffer.from(
  `<?xml version="1.0"?><Workbook xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${styles}<Worksheet ss:Name="A"><Table>${table}`
  + `${rows.map(row => `<Row>${row.map(value => `<Cell${cell}><Data ss:Type="String">${value}</Data></Cell>`).join('')}</Row>`).join('')}</Table></Worksheet></Workbook>`
);
const REPEATED = /colunas repetidas demais/;
const INVALID = /posições, mesclas ou estilos inválidos/;

test('REV39B-R2-BLK-02: posição e repetição impossíveis no XML 2003 são recusadas antes de abrir', () => {
  const casos = {
    'coluna na posição 4.294.967.295': ['<Column ss:Index="4294967295"/>', REPEATED],
    'coluna na posição 5.000.000': ['<Column ss:Index="5000000"/>', REPEATED],
    'coluna em posição infinita': ['<Column ss:Index="1e999"/>', INVALID],
    'célula em posição infinita': ['<Row><Cell ss:Index="Infinity"><Data ss:Type="String">x</Data></Cell></Row>', INVALID],
    'repetições que se anulam na soma': ['<Column ss:Span="-900000000"/><Column ss:Span="900000000"/>', INVALID],
    'repetição enorme antes da negativa': ['<Column ss:Span="900000000"/><Column ss:Span="-900000000"/>', REPEATED],
    'repetições pequenas em muitas colunas': ['<Column ss:Span="10000"/>'.repeat(2), REPEATED],
    'repetições em muitas tabelas': [`${'<Column ss:Span="16000"/></Table><Table>'.repeat(20)}`, REPEATED],
    'mesmo atributo com dois valores': ['<Column Span="1" ss:Span="900000000"/>', INVALID]
  };
  for (const [label, [table, pattern]] of Object.entries(casos)) {
    const file = xml2003(table);
    assert.ok(file.length < 2_000, `${label}: o arquivo da prova é pequeno`);
    assertBothRefuse(label, file, pattern);
  }
});

test('REV39B-R2-BLK-02: estilo que herda de si mesmo é recusado antes de abrir', () => {
  const chain = length => Array.from({ length }, (_, index) => `<Style ss:ID="s${index}" ss:Parent="s${index + 1}"></Style>`).join('');
  const casos = {
    'dele mesmo': ['<Style ss:ID="a" ss:Parent="a"></Style>', 'a'],
    'de outro que herda dele': ['<Style ss:ID="a" ss:Parent="b"></Style><Style ss:ID="b" ss:Parent="a"></Style>', 'a'],
    'sem identificador': ['<Style ss:Parent="undefined"></Style>', 'undefined'],
    'redefinido depois': ['<Style ss:ID="a" ss:Parent="b"></Style><Style ss:ID="b"></Style><Style ss:ID="a" ss:Parent="a"></Style>', 'a'],
    'cadeia longa': [chain(2_000), 's0']
  };
  for (const [label, [styles, id]] of Object.entries(casos)) {
    assertBothRefuse(`estilo ${label}`, xml2003('', { styles: `<Styles>${styles}</Styles>`, cell: ` ss:StyleID="${id}"` }), INVALID);
  }
});

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const THREADED_REL = 'http://schemas.microsoft.com/office/2017/10/relationships/threadedComment';
const relationships = items => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([type, target], index) => `<Relationship Id="r${index}" Type="${type}" Target="${target}"/>`).join('')}</Relationships>`;
const commentsPart = count => `<comments><authors><author>A</author></authors><commentList>${'<comment ref="A1" authorId="0"><text><t>x</t></text></comment>'.repeat(count)}</commentList></comments>`;
const threadedPart = count => `<ThreadedComments>${'<threadedComment ref="A1" personId="p" id="i"><text>x</text></threadedComment>'.repeat(count)}</ThreadedComments>`;
const withComments = (rows, comments, threaded = 0) => withParts(workbookBuffer(rows), {
  '/xl/comments1.xml': commentsPart(comments),
  '/xl/threadedComments/threadedComment1.xml': threadedPart(threaded),
  '/xl/worksheets/_rels/sheet1.xml.rels': relationships([[`${REL}/comments`, '../comments1.xml'], [THREADED_REL, '../threadedComments/threadedComment1.xml']])
});

test('REV39B-R2-BLK-02: comentários demais, simples ou encadeados, são recusados antes de abrir', () => {
  const COMMENTS = /mais de 10\.000 comentários.*Remova os comentários/;
  assertBothRefuse('10.001 comentários', withComments(CNIS, 10_001), COMMENTS);
  assertBothRefuse('comentários e respostas somados', withComments(CNIS, 6_000, 6_000), COMMENTS);
  const people = withParts(withComments(CNIS, 0, 5_000), { '/xl/persons/person.xml': `<personList>${'<person displayName="A" id="x"/>'.repeat(6_000)}</personList>` });
  assertBothRefuse('autores demais', people, COMMENTS);
  // Nomes que só mudam na caixa apontam para a mesma parte, lida outra vez a cada relação.
  const repeated = withParts(withComments(CNIS, 5_000), { '/xl/worksheets/_rels/sheet1.xml.rels': relationships(['comments1', 'Comments1', 'COMMENTS1', 'cOmments1', 'coMments1'].map(name => [`${REL}/comments`, `../${name}.xml`])) });
  assertBothRefuse('mesma parte de comentários repetida', repeated, MARKUP);
});

test('REV39B-R2-BLK-02: mescla que prende o leitor de HTML e linhas além do teto são recusadas antes de abrir', () => {
  const table = body => Buffer.from(`<table>${body}</table>`);
  const casos = {
    'mescla vertical sem largura': [table('<tr><td rowspan="3" colspan="0">a</td></tr><tr><td>b</td></tr>'), INVALID],
    'mescla com largura negativa': [table('<tr><td>x</td><td rowspan="3" colspan="-1">a</td></tr><tr><td>b</td></tr>'), INVALID],
    'mescla com largura infinita': [table('<tr><td colspan="1e999">a</td><td>b</td></tr>'), REPEATED],
    'mesclas verticais que recomeçam a comparação': [table(`<tr>${'<td rowspan="9999">a</td>'.repeat(1_000)}</tr>${'<tr><td>b</td></tr>'.repeat(1_000)}`), REPEATED],
    'tabelas demais': [Buffer.from('<table></table>'.repeat(10_001)), REPEATED]
  };
  for (const [label, [file, pattern]] of Object.entries(casos)) assertBothRefuse(label, file, pattern);
  const rows = Array.from({ length: 50_002 }, (_, index) => [index]);
  assertBothRefuse('XLSX com 50.002 linhas', workbookBuffer(rows), /mais de (?:50|5)\.000 linhas.*Divida/);
  assertBothRefuse('HTML com 50.002 linhas', table('<tr><td>a</td></tr>'.repeat(50_002)), /mais de (?:50|5)\.000 linhas.*Divida/);
});

test('REV39B-R2-BLK-02: colunas, estilos, comentários e mesclas legítimos continuam aceitos', () => {
  const legit = xml2003('<Column ss:Index="3" ss:Width="80"/><Column ss:Span="10"/><Column ss:Index="16384"/>', {
    styles: '<Styles><Style ss:ID="Default" ss:Name="Normal"><NumberFormat/></Style><Style ss:ID="s1" ss:Parent="Default"><NumberFormat ss:Format="Fixed"/></Style></Styles>',
    rows: CONTACTS, cell: ' ss:StyleID="s1"'
  });
  assert.deepEqual(readFirstSheet(legit, { filename: 'a.xls' }).matrix, CONTACTS);
  // Muitas folhas com colunas definidas não se somam como se fossem uma só.
  const sheets = Buffer.from(legit.toString().replace('</Workbook>', `${'<Worksheet ss:Name="B"><Table><Column ss:Span="9000"/></Table></Worksheet>'.repeat(5)}</Workbook>`));
  assert.deepEqual(readFirstSheet(sheets, { filename: 'a.xls' }).matrix, CONTACTS);
  assert.deepEqual(readFirstSheet(withComments(CONTACTS, 2_000, 2_000), { filename: 'a.xlsx' }).matrix, CONTACTS);
  const report = `<table><tr><td colspan="100%">Relatório</td><td colspan="0"></td></tr><tr><th rowspan="2">Grupo</th><th colspan="2">Dados</th></tr>${'<tr><td rowspan=2>g</td><td>1</td><td>2</td></tr><tr><td>3</td><td colspan="">4</td></tr>'.repeat(1_000)}</table>`;
  assert.equal(readFirstSheet(Buffer.from(report), { filename: 'a.xls' }).matrix.length, 2_002);
});

test('REV39B-R2-OBS-03: conteúdo em UTF-16 é conferido com o mesmo resultado do UTF-8, sem decodificar o texto inteiro', () => {
  const utf16 = text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  const sheet = '/xl/worksheets/sheet1.xml';
  const file = edit => withParts(workbookBuffer(CONTACTS), { [sheet]: xml => utf16(edit(xml)) });
  const names = [['Nome', 'Nota'], ['João Ação', '日本語 „aspas“ ļ']];
  assert.deepEqual(readFirstSheet(withParts(workbookBuffer(names, 'xlsx', { bookSST: true }), { '/xl/sharedStrings.xml': utf16 }), { filename: 'a.xlsx' }).matrix, names);
  // Um espaço fora do Latin-1 também separa atributos para o leitor.
  const link = file(xml => xml.replace('</sheetData>', '</sheetData><hyperlinks><hyperlink \u3000ref="A1:XFD100" location="x"/></hyperlinks>'));
  assertRefusedQuickly('link com espaço largo', () => readFirstSheet(link, { filename: 'a.xlsx' }), refusedWith(/links sobre mais de 200\.000 células/));
  assertRefusedQuickly('marcas sem fim em UTF-16', () => readFirstSheet(file(() => `<sheetData>${'<tr '.repeat(262_144)}`), { filename: 'a.xlsx' }), refusedWith(MARKUP));
  const dense = file(() => `<worksheet><sheetData>${`<row>${'<c><v>1</v></c>'.repeat(1_000)}</row>`.repeat(960)}</sheetData></worksheet>`);
  assertRefusedQuickly('960 mil células em UTF-16', () => readFirstSheet(dense, { filename: 'a.xlsx' }), refusedWith(/500\.000 células/));
});

test('REV39B-R2-BLK-02: planilha com milhares de colunas não procura o cabeçalho de novo a cada linha', async () => {
  const headers = ['Cliente', 'Telefone', ...Array.from({ length: 16_000 }, (_, index) => `Campo Extra ${index}`)];
  const content = [headers.join(';'), ...Array.from({ length: 25 }, (_, index) => `Cliente Teste ${index};5199${index}`)].join('\n');
  let ms = Infinity;
  for (let attempt = 0; attempt < 3 && ms >= MAX_BLOCK_MS; attempt += 1) {
    const startedAt = performance.now();
    const { contacts } = await parseUploadedSpreadsheet({ filename: 'largo.csv', content });
    ms = Math.min(ms, performance.now() - startedAt);
    assert.equal(contacts.length, 25);
    assert.equal(contacts[24].mobile, '519924');
  }
  assert.ok(ms < MAX_BLOCK_MS, `a separação levou ${Math.round(ms)} ms`);
});
