/**
 * Rodada 39B — R39A-P1-01: planilha pequena não paralisa o servidor.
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
import { parseEprocDeadlinesXls, parseEprocProcessReportXls } from '../lib/judicial/eproc/importers/spreadsheet-importer.mjs';
import { readPjeInventoryXls } from '../lib/judicial/pje/report/pje-report.mjs';
import { SPREADSHEET_LIMITS } from '../lib/spreadsheet-guard.mjs';
import { readFirstSheet } from '../lib/spreadsheet-matrix.mjs';
import { postJson, startTestServer } from './helpers.mjs';

// Antes da correção, as mesmas entradas levavam de 2 a 40 s; a folga cobre máquina carregada.
const MAX_BLOCK_MS = 1_500;

function menorDeTres(run) {
  let ms = Infinity;
  for (let i = 0; i < 3 && ms >= MAX_BLOCK_MS; i += 1) {
    const startedAt = performance.now();
    run();
    ms = Math.min(ms, performance.now() - startedAt);
  }
  return ms;
}

function workbookBuffer(rows, bookType = 'xlsx', extraSheets = []) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Dados');
  extraSheets.forEach((sheet, index) => XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(sheet), `Extra${index + 1}`));
  return Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType, compression: true }));
}

/** Troca o XML da primeira folha, como faria um arquivo editado à mão. */
function withSheetXml(buffer, edit) {
  const container = XLSX.CFB.read(buffer, { type: 'buffer' });
  const entry = XLSX.CFB.find(container, '/xl/worksheets/sheet1.xml');
  entry.content = Buffer.from(edit(Buffer.from(entry.content).toString('utf8')), 'utf8');
  entry.size = entry.content.length;
  return Buffer.from(XLSX.CFB.write(container, { type: 'buffer', fileType: 'zip', compression: true }));
}

/** Reprodução do relatório: planilha comum com uma célula perdida no fim da folha. */
function withLostCell(rows, address, { dimension = true } = {}) {
  const row = XLSX.utils.decode_cell(address).r + 1;
  return withSheetXml(workbookBuffer(rows), xml => {
    const declared = dimension
      ? xml.replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="A1:${address}"/>`)
      : xml.replace(/<dimension ref="[^"]*"\/>/, '');
    return declared.replace('</sheetData>', `<row r="${row}"><c r="${address}"><v>1</v></c></row></sheetData>`);
  });
}

const CONTACTS = [['Nome', 'Telefone'], ['Cliente Teste', '51999999999']];
const CNIS = [['Competência', 'Remuneração'], ['01/2024', '1.500,00'], ['02/2024', '1.600,00']];

test('R39A-P1-01: área declarada acima do teto é recusada antes da conversão, nas duas leituras', () => {
  for (const address of ['XFD1000', 'XFD200', 'J100000', 'XFD1048576']) {
    for (const dimension of [true, false]) {
      const label = `${address}${dimension ? '' : ' sem dimensão declarada'}`;
      const contacts = withLostCell(CONTACTS, address, { dimension });
      assert.ok(contacts.length < 20_000, `${label}: o arquivo da prova é pequeno`);
      const ms = menorDeTres(() => assert.throws(
        () => readFirstSheet(contacts, { filename: 'contatos.xlsx', requireZipForXlsx: true }),
        error => error.statusCode === 400 && error.message.includes(`até a célula ${address}`) && /exclua essas linhas e colunas/.test(error.message),
        label
      ));
      assert.ok(ms < MAX_BLOCK_MS, `${label} levou ${Math.round(ms)} ms`);

      const cnis = withLostCell(CNIS, address, { dimension });
      const cnisMs = menorDeTres(() => assert.throws(
        () => parseCnisPlanilha({ base64: cnis.toString('base64'), filename: 'cnis.xlsx' }),
        error => error.name === 'CnisExtratoError' && /5\.000 linhas|250\.000 células/.test(error.message),
        label
      ));
      assert.ok(cnisMs < MAX_BLOCK_MS, `CNIS com ${label} levou ${Math.round(cnisMs)} ms`);
    }
  }
});

test('R39A-P1-01: célula perdida dentro do teto não perde conteúdo e linha além do teto nunca some em silêncio', () => {
  const inside = readFirstSheet(withLostCell(CONTACTS, 'B900'), { filename: 'a.xlsx' }).matrix;
  assert.equal(inside.length, 900);
  assert.deepEqual(inside[1], ['Cliente Teste', '51999999999']);
  assert.equal(inside[899][1], 1);
  assert.throws(() => readFirstSheet(withLostCell(CONTACTS, 'B50001', { dimension: false }), { filename: 'a.xlsx' }), /mais de 50\.000 linhas/);
  assert.equal(readFirstSheet(withLostCell(CONTACTS, 'B50000', { dimension: false }), { filename: 'a.xlsx' }).matrix.length, 50_000);
});

test('R39A-P1-01: planilha legítima mantém a leitura, inclusive com outras folhas, datas e fórmulas com valor', () => {
  const rows = Array.from({ length: 5_000 }, (_, index) => [`Cliente Teste ${index}`, index, `anotação ${index}`]);
  const { matrix } = readFirstSheet(workbookBuffer([['Nome', 'Número', 'Nota'], ...rows], 'xlsx', [[['outra'], ['folha']]]), { filename: 'grande.xlsx' });
  assert.equal(matrix.length, 5_001);
  assert.deepEqual(matrix[5_000], ['Cliente Teste 4999', 4_999, 'anotação 4999']);

  const formula = withSheetXml(workbookBuffer([['Total'], [1]]), xml => xml.replace('<c r="A2"><v>1</v></c>', '<c r="A2"><f>40+2</f><v>42</v></c>'));
  assert.deepEqual(readFirstSheet(formula, { filename: 'f.xlsx' }).matrix, [['Total'], [42]]);

  const planilha = parseCnisPlanilha({ base64: workbookBuffer(CNIS).toString('base64'), filename: 'cnis.xlsx' });
  assert.equal(planilha.resumo.competencias, 2);
  for (const bookType of ['xls', 'biff5', 'xlml', 'html', 'csv', 'txt']) {
    const lida = readFirstSheet(workbookBuffer(CONTACTS, bookType), { filename: 'contatos.xls' }).matrix;
    assert.equal(lida[1][0], 'Cliente Teste', bookType);
    assert.equal(String(lida[1][1]), '51999999999', bookType);
  }
  // "ID" no início é cabeçalho comum e também a assinatura do formato SYLK.
  assert.deepEqual(readFirstSheet(Buffer.from('ID;Nome\n1;Cliente Teste\n'), { filename: 'a.xls' }).matrix, [['ID', 'Nome'], [1, 'Cliente Teste']]);
});

test('R39A-P1-01: conteúdo denso ou formato que manda repetir células é recusado antes de abrir', () => {
  const dense = withSheetXml(workbookBuffer(CONTACTS), xml => xml.replace(/<dimension[^>]*>/, '').replace(/<sheetData>[\s\S]*<\/sheetData>/,
    `<sheetData>${`<row>${'<c><v>1</v></c>'.repeat(1_000)}</row>`.repeat(600)}</sheetData>`));
  assert.ok(dense.length < 1_000_000);
  const casos = {
    'XLSX com 600 mil células': dense,
    'XML com coluna repetida': Buffer.from('<?xml version="1.0"?><Workbook xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="A"><Table><Column ss:Span="900000000"/><Row><Cell><Data ss:Type="String">x</Data></Cell></Row></Table></Worksheet></Workbook>'),
    'HTML com coluna enorme': Buffer.from('<table><tr><td>a</td><td colspan="900000000">b</td><td>c</td></tr></table>'),
    'HTML com mesclas demais': Buffer.from(`<table><tr>${'<td colspan=2>1</td>'.repeat(60_000)}</tr></table>`),
    SYLK: Buffer.from('ID;PWXL;N;E\nC;Y900000000;X1;K1\nE\n'),
    DIF: Buffer.from('TABLE\n0,1\n"EXCEL"\nVECTORS\n0,900000000\n""\n'),
    ODS: workbookBuffer(CONTACTS, 'ods'),
    'ODS em XML': workbookBuffer(CONTACTS, 'fods'),
    XLSB: workbookBuffer(CONTACTS, 'xlsb'),
    dBase: workbookBuffer(CONTACTS, 'dbf'),
    'texto só com separadores': Buffer.from(';'.repeat(3_000_000))
  };
  for (const [label, buffer] of Object.entries(casos)) {
    const ms = menorDeTres(() => assert.throws(
      () => readFirstSheet(buffer, { filename: 'arquivo.xls' }),
      error => error.statusCode === 400 && /^SPREADSHEET_/.test(error.code) && /[.]$/.test(error.message),
      label
    ));
    assert.ok(ms < MAX_BLOCK_MS, `${label} levou ${Math.round(ms)} ms`);
  }
});

test('R39A-P1-01: relatórios XLS do eproc e o inventário do PJe passam pela mesma conferência', async () => {
  const inflated = workbookBuffer([['Número Processo', 'Classe', 'Autor', 'Evento'], ['5000001-00.2026.4.04.7100', 'Ação', 'Parte Teste', 'x']], 'xls');
  // Registro DIMENSIONS (0x0200) do BIFF8: última linha e última coluna declaradas.
  const at = inflated.indexOf(Buffer.from([0x00, 0x02, 0x0e, 0x00]));
  assert.ok(at > 0, 'a planilha da prova declara a dimensão');
  inflated.writeUInt32LE(65_536, at + 8);
  inflated.writeUInt16LE(256, at + 14);
  for (const parse of [parseEprocProcessReportXls, parseEprocDeadlinesXls]) {
    const ms = menorDeTres(() => assert.throws(() => parse(inflated, { portalId: 'eproc-teste' }), error => error.code === 'SPREADSHEET_TOO_LARGE'));
    assert.ok(ms < MAX_BLOCK_MS, `${parse.name} levou ${Math.round(ms)} ms`);
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r39b-pje-'));
  try {
    const file = path.join(directory, 'inventario.xlsx');
    await writeFile(file, withLostCell(CONTACTS, 'XFD1000'));
    await assert.rejects(readPjeInventoryXls(file), error => error.code === 'SPREADSHEET_TOO_LARGE');
    await writeFile(file, workbookBuffer(CONTACTS));
    assert.equal((await readPjeInventoryXls(file)).Dados.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('R39A-P1-01: o servidor recusa a planilha e continua respondendo a /api/health', async () => {
  const server = await startTestServer();
  try {
    let res = await postJson(`${server.baseUrl}/api/auth/setup`, { username: 'titular.r39', displayName: 'Advogada Teste', email: 'titular.r39@example.test', password: 'Senha-Titular-R39B-2026!' });
    const setup = await res.json();
    res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, skipMfa: true });
    const headers = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await res.json()).csrfToken };

    const envios = [
      ['/api/import/spreadsheet', { filename: 'c.xlsx', base64: withLostCell(CONTACTS, 'XFD1000').toString('base64') }, 400, /500\.000 células/],
      ['/api/import/spreadsheet', { filename: 'c.xlsx', base64: withLostCell(CONTACTS, 'J100000').toString('base64') }, 400, /50\.000 linhas/],
      ['/api/import/spreadsheet', { filename: 'c.csv', content: `a;b\n${';'.repeat(1_200_000)}` }, 400, /500\.000 células/],
      ['/api/calc/cnis/importar', { filename: 'c.xlsx', base64: withLostCell(CNIS, 'XFD200').toString('base64') }, 400, /células/],
      ['/api/import/spreadsheet', { filename: 'c.xlsx', base64: workbookBuffer(CONTACTS).toString('base64') }, 200, null]
    ];
    for (const [route, body, status, message] of envios) {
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
        else assert.equal(payload.contacts.length, 1);
        worst = Math.min(worst, longest);
      }
      assert.ok(worst < MAX_BLOCK_MS, `${route}: /api/health esperou ${Math.round(worst)} ms`);
    }
    assert.equal(SPREADSHEET_LIMITS.rows, 50_000);
  } finally {
    await server.stop();
  }
});
