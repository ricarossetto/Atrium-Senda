/**
 * Rodada 39B-R7 — REV39B-R6-OBS-01: acentos repetidos não param o servidor, na leitura do CNIS nem em nenhum outro
 * texto de pessoa, documento ou tribunal. O texto comum continua normalizado como antes.
 *
 * O custo só dispara quando os acentos são de tipos diferentes e se alternam: o sistema precisa pôr todos em ordem.
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos de até 100 mil caracteres.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { limitMarks, normalizeBounded } from '../lib/bounded-normalize.mjs';
import { parseCnisExtrato } from '../lib/calc/cnis-extrato.mjs';
import { analisarPdfCnis, avaliarQualidadeTexto } from '../lib/calc/cnis-pdf.mjs';
import { normalizeContactName } from '../lib/contacts/auto-link.mjs';
import { normalizeDocumentFilename, sanitizeDocumentFilename } from '../lib/documents/document-service.mjs';
import { normalizePjeActionText } from '../lib/judicial/pje/safety.mjs';
import { normalizeIdentityText } from '../lib/publications/intimation-identity.mjs';
import { sourceActLabel } from '../lib/publications/source-deadline-consolidation.mjs';
import { normalizeMemberKey } from '../lib/tasks/task-assignees.mjs';
import { protectTaskDefinitions } from '../lib/tasks/task-catalog-guard.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { NORMALIZE_USE, withoutComments } from './normalize-guard.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const accents = size => '\u0301\u0316'.repeat(size / 2);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Menor tempo entre as tentativas; para quando uma fica dentro do limite ou passa tanto dele que repetir não muda nada. */
async function fastest(run, limit) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 4 && ms >= limit; attempt += 1) {
    const startedAt = performance.now();
    await run();
    ms = Math.min(ms, performance.now() - startedAt);
    if (ms > limit * 4) break;
  }
  return ms;
}

/** PDF de uma página cuja fonte declara, em ToUnicode, que "a" é o acento agudo e "b" é o grave inferior. */
function pdfWithAccents(size) {
  const content = `BT /F1 12 Tf 20 700 Td (${'ab'.repeat(size / 2)}) Tj ET`;
  const map = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Teste def /CMapType 2 def\n1 begincodespacerange <00> <FF> endcodespacerange\n2 beginbfchar <61> <0301> <62> <0316> endbfchar\nendcmap end end';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>',
    `<< /Length ${map.length} >>\nstream\n${map}\nendstream`
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${file}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`, 'latin1');
}

test('OBS-01: pela rota real, o texto do CNIS com 40 e com 100 mil acentos não para o servidor', async () => {
  const server = await startTestServer();
  try {
    const { intern } = await signInOwnerAndIntern(server);
    const limit = 300;
    for (const size of [40_000, 100_000]) {
      let worst = Infinity;
      for (let attempt = 0; attempt < 3 && worst >= limit; attempt += 1) {
        let isOver = false;
        const parsed = postJson(`${server.baseUrl}/api/calc/cnis/parse`, { content: `a${accents(size)}\n01/2024 1.234,56` }, intern).finally(() => { isOver = true; });
        let round = 0;
        while (!isOver) {
          const startedAt = performance.now();
          assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
          round = Math.max(round, performance.now() - startedAt);
          await pause(5);
        }
        const response = await parsed;
        assert.ok(response.status < 500, `resposta ${response.status}`);
        worst = Math.min(worst, round);
        if (worst > limit * 2) break;
      }
      assert.ok(worst < limit, `com ${size} acentos, /api/health esperou ${Math.round(worst)} ms`);
    }
  } finally {
    await server.stop();
  }
});

test('OBS-01: PDF pequeno com 40 mil acentos é avaliado em milissegundos', async () => {
  const text = accents(40_000);
  const ms = await fastest(() => avaliarQualidadeTexto(text), 100);
  assert.ok(ms < 100, `a avaliação do texto levou ${Math.round(ms)} ms`);

  const pdf = pdfWithAccents(40_000);
  let analysis;
  const pdfMs = await fastest(async () => { analysis = await analisarPdfCnis(pdf); }, 600);
  assert.ok(analysis.qualidade.metricas.caracteres >= 40_000, `o PDF de teste só trouxe ${analysis.qualidade.metricas.caracteres} caracteres`);
  assert.ok(pdfMs < 600, `a leitura do PDF levou ${Math.round(pdfMs)} ms`);
});

test('OBS-01: contatos, documentos, publicações, equipe e catálogo também são normalizados em tempo proporcional', async () => {
  const text = `Benedito${accents(40_000)}`;
  const definition = name => ({ name, area: 'Judicial' });
  for (const [name, run] of Object.entries({
    'nome de contato': () => normalizeContactName(text),
    'nome de arquivo': () => normalizeDocumentFilename(text),
    'arquivo recebido': () => sanitizeDocumentFilename(`${text}.pdf`),
    'arquivo com katakana estreito': () => normalizeDocumentFilename('\uff76\uff9e\u0301'.repeat(2) + '\uff9e\u0301'.repeat(20_000)),
    publicação: () => normalizeIdentityText(text),
    'ato da publicação': () => sourceActLabel({ intimation: { event: text } }),
    'ação do PJe': () => normalizePjeActionText(text),
    'pessoa da equipe': () => normalizeMemberKey(text),
    'modelo de tarefa': () => protectTaskDefinitions([definition(text)], [definition(text), definition('Elaborar réplica')]),
    'linhas do CNIS': () => { try { parseCnisExtrato(Array(20).fill(`a${accents(1_900)}`).join('\n')); } catch (error) { assert.equal(error.name, 'CnisExtratoError'); } }
  })) {
    const ms = await fastest(run, 120);
    assert.ok(ms < 120, `${name}: ${Math.round(ms)} ms`);
  }
});

test('OBS-01: texto comum, com acentos juntos ou separados, dá o mesmo resultado de antes', () => {
  const samples = [
    'Ação de Revisão — benefício nº 123.456, Áurea Conceição Müller', 'Competência;Remuneração', 'remuneracao\u0303 o\u0302nus', 'e\u0301\u0302\u0316 três acentos',
    'Tiếng Việt, ελληνικά, доверенность, 李, עִבְרִית, ภาษาไทย, हिन्दी', 'ガラス', '①½ﬁ ª º', '', `z${'\u0301'.repeat(30)}`, 'a\u0344b'
  ];
  for (const text of samples) for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD']) assert.equal(normalizeBounded(text, form), text.normalize(form), `${form} ${text}`);
  assert.equal(limitMarks(`z${'\u0301'.repeat(31)}b`), `z${'\u0301'.repeat(30)}b`);

  assert.equal(normalizeContactName('  Áurea   Conceição  '), 'aurea conceicao');
  assert.equal(normalizeMemberKey('João Müller'), 'joao muller');
  assert.equal(sanitizeDocumentFilename('Petição ﬁnal.pdf'), 'Petição final.pdf');
  assert.equal(avaliarQualidadeTexto(`Relações previdenciárias da empresa. Remuneração 01/2024 1.234,56. ${'Competência do vínculo do segurado. '.repeat(20)}`).utilizavel, true);
});

test('OBS-01: pela rota real, o cabeçalho acentuado de uma tabela colada continua reconhecido', async () => {
  const server = await startTestServer();
  try {
    const { intern } = await signInOwnerAndIntern(server);
    const response = await postJson(`${server.baseUrl}/api/calc/cnis/parse`, { filename: 'cnis.csv', content: 'COMPETE\u0302NCIA;Remuneração\n01/2024;1.234,56\n02/2024;2.000,00' }, intern);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).resumo.competencias, 2);
  } finally {
    await server.stop();
  }
});

/** Roda dentro da página do tribunal, sem poder importar nada; não usa o servidor. */
const IN_PAGE = 'collector/adapters/eproc-full-capture.mjs';
/** `lib/bounded-normalize.mjs` é o próprio limite. O classificador recebe uma função do próprio módulo com o nome `normalize`. */
const REVIEWED_USES = { [IN_PAGE]: 1, 'lib/bounded-normalize.mjs': 1, 'lib/http/ai-classifier-routes.mjs': 2 };

test('OBS-01: nenhum módulo do servidor normaliza texto sem o limite', async () => {
  const files = ['server.mjs'];
  for (const folder of ['lib', 'collector']) {
    for (const entry of await readdir(path.join(ROOT, folder), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) files.push(path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
    }
  }
  assert.ok(files.length > 100, `só ${files.length} módulos encontrados`);
  // Qualquer uso, e não só a chamada com a forma escrita: `String.prototype.normalize.call(texto, 'NFD')` também conta.
  const uses = {};
  for (const file of files) {
    const count = withoutComments(await readFile(path.join(ROOT, file), 'utf8')).match(NORMALIZE_USE)?.length;
    if (count) uses[file] = count;
  }
  assert.deepEqual(uses, REVIEWED_USES);
});
