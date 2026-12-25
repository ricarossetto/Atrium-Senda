/**
 * Rodada 39B-R4 — REV39B-R3-OBS-01: resposta grande não ocupa o servidor. O processo separado devolve
 * o JSON pronto, com teto de tamanho, e o servidor só o repassa.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e de tamanho moderado.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { readCnisSpreadsheet, readImportedSpreadsheetJson } from '../lib/spreadsheet-process.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';
import { CNIS, CONTACTS, workbookBuffer } from './spreadsheet-fixtures.mjs';

const upload = (rows, filename = 'c.xlsx') => ({ filename, base64: workbookBuffer(rows, 'xlsx', { bookSST: true }).toString('base64') });
/** Alvo desta rodada para `/api/health` durante uma resposta grande; o teto dos demais testes é 1,5 s. */
const MAX_HEALTH_MS = 750;

/** Texto guardado uma vez no arquivo e repetido em processos, contatos e tarefas. */
const repeated = (rows, length) => [['Processo', 'Autor', 'Tarefa'], ...Array.from({ length: rows }, (_, index) => [`500${String(index).padStart(7, '0')}`, `Cliente Teste ${index % 50} ${'x'.repeat(length)}`, `Tarefa Teste ${'y'.repeat(length)}`])];

test('OBS-01: a resposta chega pronta em bytes, com o mesmo conteúdo da leitura em objeto', async () => {
  const input = upload(CONTACTS);
  const body = await readImportedSpreadsheetJson(input);
  assert.ok(Buffer.isBuffer(body));
  const { contacts: [contact], ...rest } = JSON.parse(body);
  assert.deepEqual({ name: contact.name, mobile: contact.mobile, ok: rest.ok, totalRows: rest.totalRows, processes: rest.processes, tasks: rest.tasks }, { name: 'Cliente Teste', mobile: '51999999999', ok: true, totalRows: 1, processes: [], tasks: [] });
});

test('OBS-01: resultado acima do teto de tamanho é recusado com orientação, antes de ser enviado', async () => {
  const input = upload(repeated(2_000, 200));
  const size = (await readImportedSpreadsheetJson(input)).length;
  assert.ok(size > 2 * 1024 * 1024, 'a prova multiplica o texto do arquivo');
  const refusal = { statusCode: 400, code: 'SPREADSHEET_TOO_LARGE', message: /gera mais de 1 MB de dados para conferência e não foi processada\. Divida/ };
  await assert.rejects(readImportedSpreadsheetJson(input, { responseBytes: 1024 * 1024 }), refusal);
  assert.equal((await readImportedSpreadsheetJson(input, { responseBytes: size + 1024 })).length > 0, true);
  // No CNIS o teto é menor, e o aviso repete o CNPJ de cada linha duplicada.
  const cnis = [['Competência', 'Remuneração', 'CNPJ'], ...Array.from({ length: 300 }, () => ['01/2024', '1.500,00', '1'.repeat(20_000)])];
  await assert.rejects(readCnisSpreadsheet(upload(cnis)), { name: 'Error', statusCode: 400, message: /gera mais de 4 MB/ });
});

test('OBS-01: nas rotas, resposta grande sai com /api/health livre e o CNIS em texto tem o mesmo resultado', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const importUrl = `${server.baseUrl}/api/import/spreadsheet`;
    const cnisUrl = `${server.baseUrl}/api/calc/cnis/importar`;

    // 0,8 MB de arquivo viram mais de 25 MB de resposta.
    const large = upload(repeated(20_000, 300));
    let longest = Infinity;
    for (let attempt = 0; attempt < 3 && longest >= MAX_HEALTH_MS; attempt += 1) {
      let done = false;
      const answer = postJson(importUrl, large, owner).then(async res => ({ status: res.status, text: await res.text() })).finally(() => { done = true; });
      let worst = 0;
      while (!done) {
        const startedAt = performance.now();
        assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
        worst = Math.max(worst, performance.now() - startedAt);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const { status, text } = await answer;
      assert.equal(status, 200, text.slice(0, 300));
      assert.ok(text.length > 25_000_000, `a resposta tem ${text.length} bytes`);
      const body = JSON.parse(text);
      assert.deepEqual([body.ok, body.processes.length, body.tasks.length, body.contacts.length], [true, 20_000, 20_000, 50]);
      longest = Math.min(longest, worst);
    }
    if (process.env.R39B_R4_MEDIDAS) console.log(`resposta grande: /api/health até ${Math.round(longest)} ms`);
    assert.ok(longest < MAX_HEALTH_MS, `/api/health esperou ${Math.round(longest)} ms`);

    // A planilha enviada como texto também é lida fora do servidor, com a mesma resposta.
    const text = await postJson(cnisUrl, { content: CNIS.map(row => row.join(';')).join('\n') }, intern);
    assert.equal(text.status, 200);
    const { modo, oficial, resumo } = await text.json();
    assert.deepEqual({ modo, oficial, competencias: resumo.competencias }, { modo: 'planilha', oficial: false, competencias: 2 });
  } finally {
    await server.stop();
  }
});
