/**
 * Rodada 39B-R2 — REV39B-BLK-01, OBS-06 e OBS-08: nenhum conteúdo repetido, faixa ou tamanho
 * declarado dentro de uma planilha pequena paralisa o servidor ou esgota a memória.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { parseEprocProcessReportXls } from '../lib/judicial/eproc/importers/spreadsheet-importer.mjs';
import { readPjeInventoryXls } from '../lib/judicial/pje/report/pje-report.mjs';
import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { postJson, startTestServer } from './helpers.mjs';

// Antes da correção, as mesmas entradas levavam de 2 s a mais de 45 s; a folga cobre máquina carregada.
const MAX_BLOCK_MS = 1_500;
const CONTACTS = [['Nome', 'Telefone'], ['Cliente Teste', '51999999999']];
const CNIS = [['Competência', 'Remuneração'], ['01/2024', '1.500,00'], ['02/2024', '1.600,00']];

function workbookBuffer(rows, bookType = 'xlsx', options = {}) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, Array.isArray(rows) ? XLSX.utils.aoa_to_sheet(rows) : rows, 'Dados');
  return Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType, compression: true, ...options }));
}

/** Troca ou cria uma parte do XLSX, como faria um arquivo editado à mão. */
function withPart(buffer, name, edit) {
  const container = XLSX.CFB.read(buffer, { type: 'buffer' });
  const entry = XLSX.CFB.find(container, name);
  const content = Buffer.from(edit(entry ? Buffer.from(entry.content) : Buffer.alloc(0)));
  if (entry) {
    entry.content = content;
    entry.size = content.length;
  } else {
    XLSX.CFB.utils.cfb_add(container, name, content);
  }
  return Buffer.from(XLSX.CFB.write(container, { type: 'buffer', fileType: 'zip', compression: true }));
}

const SHEET = '/xl/worksheets/sheet1.xml';
const withSheet = (buffer, edit) => withPart(buffer, SHEET, content => edit(content.toString('utf8')));
const withLinks = (rows, links) => withSheet(workbookBuffer(rows), xml => xml.replace('</sheetData>', `</sheetData><hyperlinks>${links}</hyperlinks>`));
const withLink = (rows, ref) => withLinks(rows, `<hyperlink ref="${ref}" location="x"/>`);
const withText = value => withSheet(workbookBuffer(CONTACTS), xml => xml.replace('</row></sheetData>', `<c r="C2" t="str"><v>${value}</v></c></row></sheetData>`));
/** Texto que não comprime: a folga da razão de compressão do ZIP não esconde o caso. */
const noise = length => Array.from({ length }, (_, index) => ((index * 7919 + (index >> 3) * 104729) % 36).toString(36)).join('');

function record(type, ...parts) {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(4);
  header.writeUInt16LE(type, 0);
  header.writeUInt16LE(body.length, 2);
  return Buffer.concat([header, body]);
}

function words(...values) {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => buffer.writeUInt16LE(value, index * 2));
  return buffer;
}

/** Acrescenta registros ao fim da folha de um XLS binário. */
function withRecords(rows, ...records) {
  const container = XLSX.CFB.read(workbookBuffer(rows, 'xls'), { type: 'buffer' });
  const entry = XLSX.CFB.find(container, '/Workbook');
  const stream = Buffer.from(entry.content);
  const end = stream.lastIndexOf(Buffer.from([0x0a, 0, 0, 0]));
  entry.content = Buffer.concat([stream.subarray(0, end), ...records, stream.subarray(end)]);
  entry.size = entry.content.length;
  return Buffer.from(XLSX.CFB.write(container, { type: 'buffer', fileType: 'cfb' }));
}

const area = (rows, columns) => words(0, rows - 1, 0, columns - 1);
const LINK_BODY = Buffer.concat([Buffer.alloc(16), Buffer.from([2, 0, 0, 0, 0, 0, 0, 0])]);
const hlink = (rows, columns) => record(0x01b8, area(rows, columns), LINK_BODY);
const tooltip = (rows, columns) => record(0x0800, words(0x0800), area(rows, columns), words(0x41, 0));

const OWNER_PASSWORD = 'Senha-Titular-R39B-2026!';
const INTERN_PASSWORD = 'Senha-Estagio-R39B-2026!';

/** Cadastra um estagiário pela tela do escritório, ativa e entra, como no uso real. */
async function internSession(server, owner) {
  const username = 'estagio.r39r2';
  let res = await postJson(`${server.baseUrl}/api/auth/register`, { username, displayName: 'Estagiário Teste', email: `${username}@example.test`, password: INTERN_PASSWORD, officeRoleId: 'intern' }, owner);
  const registration = await res.json();
  assert.equal(res.status, 200, JSON.stringify(registration));
  res = await postJson(`${server.baseUrl}/api/auth/register/verify`, { setupToken: registration.setupToken, skipMfa: true });
  assert.equal(res.status, 200);
  const { users } = await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: owner })).json();
  res = await postJson(`${server.baseUrl}/api/auth/users/manage`, { userId: users.find(user => user.username === username).id, status: 'active', password: OWNER_PASSWORD }, owner);
  assert.equal(res.status, 200);
  res = await postJson(`${server.baseUrl}/api/auth/login`, { username, password: INTERN_PASSWORD });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': body.csrfToken };
}

/** Repete até três vezes antes de reprovar: a carga da máquina não pode decidir o resultado. */
function assertRefusedQuickly(label, read, matches) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 3 && ms >= MAX_BLOCK_MS; attempt += 1) {
    const startedAt = performance.now();
    assert.throws(read, matches, label);
    ms = Math.min(ms, performance.now() - startedAt);
  }
  assert.ok(ms < MAX_BLOCK_MS, `${label} levou ${Math.round(ms)} ms`);
}

const refusedWith = pattern => error => error.statusCode === 400 && /^SPREADSHEET_/.test(error.code) && pattern.test(error.message);
const LINKS = /links sobre mais de 200\.000 células.*Remova os links aplicados a linhas ou colunas inteiras/;

test('REV39B-BLK-01: link sobre faixa grande é recusado antes de abrir, no XLSX e no XLS, nas duas leituras', () => {
  const casos = Object.fromEntries(['A1:XFD60', 'A1:XFD100', 'A1:XFD200', 'A1:XFD500', 'A1:XFD1048576'].map(ref => [`XLSX ${ref}`, rows => withLink(rows, ref)]));
  casos['XLSX com várias faixas'] = rows => withLinks(rows, '<hyperlink ref="A1:XFD10" location="x"/>'.repeat(20));
  casos['XLSX com prefixo, aspas simples e outra ordem'] = rows => withLinks(rows, "<x:hyperlink location='x' x:ref='A1:XFD100'/>");
  casos['XLS HLink 10.000 × 256'] = rows => withRecords(rows, hlink(10_000, 256));
  casos['XLS HLink 65.536 × 256'] = rows => withRecords(rows, hlink(65_536, 256));
  casos['XLS HLink 65.536 × 65.536'] = rows => withRecords(rows, hlink(65_536, 65_536));
  casos['XLS HLinkTooltip 10.000 × 256'] = rows => withRecords(rows, tooltip(10_000, 256));
  for (const [label, build] of Object.entries(casos)) {
    const contacts = build(CONTACTS);
    assert.ok(contacts.length < 12_000, `${label}: o arquivo da prova é pequeno`);
    assertRefusedQuickly(label, () => readFirstSheet(contacts, { filename: 'contatos.xls' }), refusedWith(LINKS));
    const base64 = build(CNIS).toString('base64');
    assertRefusedQuickly(`CNIS com ${label}`, () => parseCnisPlanilha({ base64, filename: 'cnis.xls' }), error => error.name === 'CnisExtratoError' && LINKS.test(error.message));
  }
  // A faixa pode ficar em uma continuação do registro, onde só o leitor a juntaria.
  assertRefusedQuickly('XLS com faixa em Continue', () => readFirstSheet(withRecords(CONTACTS, record(0x01b8), record(0x003c, area(10_000, 256), LINK_BODY)), { filename: 'a.xls' }), refusedWith(/registros internos inválidos/));
  assertRefusedQuickly('relatório do eproc', () => parseEprocProcessReportXls(withRecords(CONTACTS, hlink(65_536, 256)), { portalId: 'eproc-teste' }), refusedWith(LINKS));
});

test('REV39B-BLK-01: planilha legítima com links continua aceita, com o endereço preservado', () => {
  const rows = [['Nome', 'Página'], ...Array.from({ length: 5_000 }, (_, index) => [`Cliente Teste ${index}`, `p${index}`])];
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  for (let index = 2; index <= 5_001; index += 1) sheet[`B${index}`].l = { Target: `https://example.test/p/${index}`, Tooltip: 'Abrir' };
  for (const bookType of ['xlsx', 'xls']) {
    const { sheet: lida, matrix } = readFirstSheet(workbookBuffer(sheet, bookType), { filename: `links.${bookType}` });
    assert.equal(matrix.length, 5_001, bookType);
    assert.deepEqual(matrix[5_000], ['Cliente Teste 4999', 'p4999'], bookType);
    assert.equal(lida.B5001.l.Target, 'https://example.test/p/5001', bookType);
  }
  // Coluna inteira do XLS e linhas inteiras do XLSX ficam abaixo do teto.
  assert.equal(readFirstSheet(withRecords(CONTACTS, hlink(65_536, 1)), { filename: 'a.xls' }).matrix.length, 2);
  assert.equal(readFirstSheet(withLink(CONTACTS, 'A1:XFD10'), { filename: 'a.xlsx' }).matrix.length, 2);
  // Link para arquivo do computador é descartado sem impedir a leitura.
  const fileLink = record(0x01b8, area(1, 1), Buffer.alloc(16), Buffer.from([2, 0, 0, 0, 1, 0, 0, 0]), Buffer.from('0303000000000000c000000000000046', 'hex'), words(65_535));
  assert.deepEqual(readFirstSheet(withRecords(CONTACTS, ...Array(500).fill(fileLink)), { filename: 'a.xls' }).matrix[1], ['Cliente Teste', '51999999999']);
});

test('REV39B-OBS-06: conteúdo em UTF-16 é contado antes de abrir', () => {
  // O leitor só reconhece o big-endian quando a marca vem um byte depois; `shifted` reproduz isso.
  const utf16 = (buffer, name = SHEET, shifted = false) => withPart(buffer, name, content => {
    const units = Buffer.from(content.toString('utf8'), 'utf16le');
    return Buffer.concat([Buffer.from(shifted ? [0, 0xfe, 0xff, 0] : [0xff, 0xfe]), shifted ? units.swap16() : units]);
  });
  const dense = withSheet(workbookBuffer(CONTACTS), xml => xml.replace(/<dimension[^>]*>/, '').replace(/<sheetData>[\s\S]*<\/sheetData>/,
    `<sheetData>${`<row>${'<c><v>1</v></c>'.repeat(1_000)}</row>`.repeat(960)}</sheetData>`));
  for (const shifted of [false, true]) {
    assertRefusedQuickly('960 mil células em UTF-16', () => readFirstSheet(utf16(dense, SHEET, shifted), { filename: 'a.xlsx' }), refusedWith(/500\.000 células/));
    assertRefusedQuickly('link em UTF-16', () => readFirstSheet(utf16(withLink(CONTACTS, 'A1:XFD100'), SHEET, shifted), { filename: 'a.xlsx' }), refusedWith(LINKS));
    assert.deepEqual(readFirstSheet(utf16(workbookBuffer(CONTACTS), SHEET, shifted), { filename: 'a.xlsx' }).matrix, CONTACTS);
  }
  const strings = withPart(workbookBuffer(CONTACTS, 'xlsx', { bookSST: true }), '/xl/sharedStrings.xml', content => content.toString('utf8').replace('</sst>', `${'<si><t>x</t></si>'.repeat(600_000)}</sst>`));
  assertRefusedQuickly('textos compartilhados em UTF-16', () => readFirstSheet(utf16(strings, '/xl/sharedStrings.xml'), { filename: 'a.xlsx' }), refusedWith(/500\.000 células/));
  // Fora do ZIP ele aproveita só o byte baixo de cada caractere: "ļ" (U+013C) vira "<" ao reler o texto.
  const disguised = `<?xml version="1.0"?><Workbook>${'ļCell/>'.repeat(600_000)}</Workbook>`;
  assertRefusedQuickly('tag disfarçada', () => readFirstSheet(Buffer.from(`\ufeff${disguised}`, 'utf16le'), { filename: 'a.xls' }), refusedWith(/500\.000 células/));
});

test('REV39B-BLK-01: outros conteúdos pequenos com custo desproporcional são recusados antes de abrir', () => {
  const xlsb = XLSX.CFB.read(workbookBuffer(CONTACTS, 'xlsb'), { type: 'buffer' });
  const binarySheet = Buffer.from(XLSX.CFB.find(xlsb, '/xl/worksheets/sheet1.bin').content);
  const asBinary = target => withPart(withPart(workbookBuffer(CONTACTS), '/xl/outra.bin', () => binarySheet), '/xl/_rels/workbook.xml.rels', content => content.toString('utf8').replace('worksheets/sheet1.xml', target));
  const ods = [['/META-INF/manifest.xml', '<manifest/>'], ['/styles.xml', '<a/>'], ['/content.xml', '<a/>']]
    .reduce((buffer, [name, content]) => withPart(buffer, name, () => content), workbookBuffer(CONTACTS));
  const longFormat = withPart(workbookBuffer(CONTACTS), '/xl/styles.xml', () => `<styleSheet><numFmts count="1"><numFmt numFmtId="200" formatCode="0${'\\a'.repeat(800)}"/></numFmts></styleSheet>`);
  const casos = {
    'CDATA sem fim': withText(`${noise(100_000)}<![CDATA[`),
    'CDATA fechado antes de abrir': withText(`${']]>'.repeat(2_000)}${noise(50_000)}<![CDATA[x]]>`),
    'CDATA que esconde o fim da célula': withText(`${noise(50_000)}<![CDATA[</v>]]>`),
    'CDATA no XML 2003': Buffer.from(workbookBuffer(CONTACTS, 'xlml').toString().replace('Cliente Teste', `${'a'.repeat(200_000)}<![CDATA[`)),
    'folha binária por relação': asBinary('outra.bin'),
    'folha binária com endereço codificado': asBinary('outra.b&#105;n'),
    'ODF dentro de um XLSX': ods,
    'formato de número gigante': longFormat,
    'texto separado que começa com "<"': Buffer.from(`<a${','.repeat(3_000_000)}>`),
    'XLS com texto declarado maior que o registro': withRecords(CONTACTS, ...Array(500).fill(record(0x0204, words(1, 0, 0, 65_535), Buffer.alloc(1)))),
    'XLS com texto declarado e Continue vazio': withRecords(CONTACTS, ...Array(500).fill(Buffer.concat([record(0x0204, words(1, 0, 0, 65_535), Buffer.alloc(1)), record(0x003c)]))),
    'XLS com formatos demais': withRecords(CONTACTS, ...Array(5_000).fill(record(0x041e, words(200, 1), Buffer.from([0, 0x30])))),
    'BIFF2 com formatos demais': Buffer.concat([record(0x0009, words(2, 0x10)), ...Array.from({ length: 60_000 }, (_, index) => record(0x001e, Buffer.from([String(index).length]), Buffer.from(String(index)))), record(0x000a)]),
    'XLS partido em pedaços minúsculos': withRecords(CONTACTS, record(0x00fc, words(1, 0, 1, 0, 60_000), Buffer.alloc(1)), ...Array(60_000).fill(record(0x003c, Buffer.from([0, 97])))),
    'XLS com duas tabelas de textos': withRecords(CONTACTS, ...Array(2).fill(record(0x00fc, words(0, 0, 0, 0))))
  };
  for (const [label, buffer] of Object.entries(casos)) {
    assertRefusedQuickly(label, () => readFirstSheet(buffer, { filename: 'arquivo.xls' }), refusedWith(/não (?:foi processada|é aceito)/));
  }
  // Registros que a leitura não usa são desligados: mescla, paleta e cabeçalhos com lista declarada.
  const ignored = withRecords(CONTACTS, ...Array(5_000).fill(Buffer.concat([record(0x00e5, words(65_535)), record(0x0092, words(65_535))])));
  const startedAt = performance.now();
  assert.deepEqual(readFirstSheet(ignored, { filename: 'a.xls' }).matrix, CONTACTS);
  assert.ok(performance.now() - startedAt < MAX_BLOCK_MS * 2);
});

test('REV39B-BLK-01: registro curto demais é recusado, em vez de somar caracteres até esgotar a memória', () => {
  // O leitor lia um tamanho inválido no fim do registro e nunca parava. Um arquivo de 20 bytes derrubava o processo.
  const start = record(0x0009, words(2, 0x10));
  const casos = {
    'texto do BIFF2': Buffer.concat([start, record(0x0007), record(0x000a)]),
    'texto com formatação': withRecords(CONTACTS, record(0x00d6, words(1, 0, 0))),
    'texto simples': withRecords(CONTACTS, record(0x0204, words(1, 0, 0))),
    'resultado de fórmula': withRecords(CONTACTS, record(0x0207)),
    fórmula: withRecords(CONTACTS, record(0x0006, Buffer.alloc(20))),
    formato: withRecords(CONTACTS, record(0x041e, words(1))),
    'tabela de textos com um byte sobrando': withRecords(CONTACTS, record(0x00fc, words(2, 0, 2, 0, 1), Buffer.from([0, 97, 0]))),
    'parte de outra versão': withRecords(CONTACTS, start)
  };
  for (const [label, buffer] of Object.entries(casos)) {
    assertRefusedQuickly(label, () => readFirstSheet(buffer, { filename: 'a.xls' }), refusedWith(/registros internos inválidos/));
  }
  assertRefusedQuickly('XLS com senha', () => readFirstSheet(withRecords(CONTACTS, record(0x002f, words(1))), { filename: 'a.xls' }), refusedWith(/protegido por senha/));
});

test('REV39B-BLK-01: texto guardado uma vez e usado por milhares de células tem o total limitado', () => {
  const shared = withSheet(workbookBuffer([['x'.repeat(32_000)]], 'xlsx', { bookSST: true }), xml => xml.replace(/<dimension[^>]*>/, '')
    .replace(/<sheetData>[\s\S]*<\/sheetData>/, `<sheetData>${'<row><c t="s"><v>0</v></c></row>'.repeat(10_000)}</sheetData>`));
  assert.ok(shared.length < 200_000);
  assert.throws(() => readFirstSheet(shared, { filename: 'a.xlsx' }), refusedWith(/67\.108\.864 caracteres/));
});

test('REV39B-BLK-01: o conteúdo conferido no ZIP é o mesmo que o leitor abre', () => {
  const plain = workbookBuffer(CONTACTS, 'xlsx', { compression: false });
  assert.deepEqual(readFirstSheet(plain, { filename: 'a.xlsx' }).matrix, CONTACTS);
  const end = plain.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  const central = plain.readUInt32LE(end + 16);
  const local = plain.readUInt32LE(central + 42);
  const altered = {
    'quantidade de partes diferente nos dois campos': copy => copy.writeUInt16LE(copy.readUInt16LE(end + 8) + 1, end + 8),
    'nome diferente no cabeçalho local': copy => copy.write('y', local + 30),
    'tamanho local maior, com descritor': copy => {
      for (const at of [local + 6, central + 8]) copy.writeUInt16LE(copy.readUInt16LE(at) | 0x08, at);
      copy.writeUInt32LE(copy.readUInt32LE(local + 18) + 500, local + 18);
    }
  };
  for (const [label, change] of Object.entries(altered)) {
    const copy = Buffer.from(plain);
    change(copy);
    assert.throws(() => readFirstSheet(copy, { filename: 'a.xlsx' }), error => error.statusCode === 400 && /estrutura ZIP inválida/.test(error.message), label);
  }
  // Segundo registro final nos últimos 21 bytes: o leitor usaria este, e a conferência, o primeiro.
  const second = Buffer.concat([plain, plain.subarray(end, end + 20)]);
  assert.throws(() => readFirstSheet(second, { filename: 'a.xlsx' }), /estrutura ZIP inválida/);
});

test('REV39B-OBS-08: o inventário do PJe usa a mesma conferência, somando as folhas', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r39b-r2-pje-'));
  const file = path.join(directory, 'inventario.xlsx');
  try {
    for (const [buffer, expected] of [
      [withLink(CONTACTS, 'A1:XFD1048576'), LINKS],
      [withText(`${noise(50_000)}<![CDATA[`), /textos internos malformados/]
    ]) {
      await writeFile(file, buffer);
      await assert.rejects(readPjeInventoryXls(file), refusedWith(expected));
    }
    const workbook = XLSX.utils.book_new();
    for (const name of ['A', 'B', 'C']) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(Array.from({ length: 1_000 }, () => Array(200).fill(1))), name);
    await writeFile(file, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true }));
    await assert.rejects(readPjeInventoryXls(file), refusedWith(/500\.000 células/));

    const legit = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(legit, XLSX.utils.aoa_to_sheet(CONTACTS), 'Acervo');
    XLSX.utils.book_append_sheet(legit, XLSX.utils.aoa_to_sheet([['Processo'], ['5000001-00.2026.4.04.7100']]), 'Expedientes');
    await writeFile(file, XLSX.write(legit, { type: 'buffer', bookType: 'xlsx' }));
    assert.deepEqual(await readPjeInventoryXls(file), { Acervo: [{ Nome: 'Cliente Teste', Telefone: '51999999999' }], Expedientes: [{ Processo: '5000001-00.2026.4.04.7100' }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('REV39B-BLK-01: o servidor recusa e continua respondendo a /api/health, também para o estágio', async () => {
  const server = await startTestServer();
  try {
    let res = await postJson(`${server.baseUrl}/api/auth/setup`, { username: 'titular.r39r2', displayName: 'Advogada Teste', email: 'titular.r39r2@example.test', password: OWNER_PASSWORD });
    const setup = await res.json();
    res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, skipMfa: true });
    const owner = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await res.json()).csrfToken };
    const intern = await internSession(server, owner);

    const rows = [['Nome', 'Telefone'], ...Array.from({ length: 5_000 }, (_, index) => [`Cliente Teste ${index}`, `5199${String(index).padStart(7, '0')}`])];
    const spreadsheet = (buffer, filename) => ({ filename, base64: buffer.toString('base64') });
    const envios = [
      ['/api/import/spreadsheet', owner, spreadsheet(withLink(CONTACTS, 'A1:XFD100'), 'c.xlsx'), 400, LINKS],
      ['/api/import/spreadsheet', owner, spreadsheet(withLink(CONTACTS, 'A1:XFD1048576'), 'c.xlsx'), 400, LINKS],
      ['/api/import/spreadsheet', owner, spreadsheet(withRecords(CONTACTS, hlink(10_000, 256)), 'c.xls'), 400, LINKS],
      ['/api/import/spreadsheet', owner, spreadsheet(withRecords(CONTACTS, record(0x0207)), 'c.xls'), 400, /registros internos inválidos/],
      ['/api/calc/cnis/importar', intern, spreadsheet(withLink(CNIS, 'A1:XFD60'), 'c.xlsx'), 400, LINKS],
      ['/api/calc/cnis/importar', intern, spreadsheet(withRecords(CNIS, hlink(65_536, 256)), 'c.xls'), 400, LINKS],
      ['/api/calc/cnis/importar', intern, spreadsheet(workbookBuffer(CNIS), 'c.xlsx'), 200, null],
      ['/api/import/spreadsheet', owner, spreadsheet(workbookBuffer(rows), 'c.xlsx'), 200, null]
    ];
    for (const [route, headers, body, status, message] of envios) {
      let worst = Infinity;
      for (let attempt = 0; attempt < 3 && worst >= MAX_BLOCK_MS; attempt += 1) {
        let done = false;
        const upload = postJson(`${server.baseUrl}${route}`, body, headers).finally(() => { done = true; });
        let longest = 0;
        while (!done) {
          const startedAt = performance.now();
          assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
          longest = Math.max(longest, performance.now() - startedAt);
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const answer = await upload;
        const payload = await answer.json();
        assert.equal(answer.status, status, `${route}: ${JSON.stringify(payload).slice(0, 300)}`);
        if (message) assert.match(payload.message, message);
        worst = Math.min(worst, longest);
      }
      assert.ok(worst < MAX_BLOCK_MS, `${route}: /api/health esperou ${Math.round(worst)} ms`);
    }
  } finally {
    await server.stop();
  }
});
