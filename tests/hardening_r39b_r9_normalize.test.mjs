/**
 * Rodada 39B-R9 — REV39B-R8-OBS-04: a guarda de `normalize` da R8 segue os imports escritos por extenso. Esta cobre os
 * outros jeitos de o servidor carregar código ou arquivo de `js/`: `import()` com URL ou variável, `createRequire`,
 * `vm`, `Worker` e leitura do arquivo pelo nome. Cada uso conhecido está listado aqui com o motivo; um novo reprova até
 * alguém conferir se há texto normalizado sem limite.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { officeDefaultData } from '../lib/office/office-defaults.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = file => readFile(path.join(ROOT, file), 'utf8');

async function scriptsIn(folder) {
  const entries = await readdir(path.join(ROOT, folder), { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile() && /\.[cm]?js$/.test(entry.name)).map(entry => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
}

/**
 * Tira só as linhas inteiras de comentário. Tirar comentário no meio da linha exigiria entender aspas e expressões, e um
 * erro ali esconderia código: assim, na dúvida, a guarda acusa a mais.
 */
const withoutComments = source => source.split('\n').filter(line => !/^\s*(?:\/\/|\*(?:[\s/]|$)|\/\*(?:(?!\*\/).)*(?:\*\/\s*)?$)/.test(line)).join('\n');

/** Formas de carregar código que não aparecem como `import` com o caminho escrito por extenso. */
const LOADERS = {
  'import() sem caminho fixo': /(?<![\w$.])import\s*\(\s*(?!(['"`])[^'"`$\n]+\1\s*[,)])/g,
  createRequire: /\bcreateRequire\b|(?<![\w$.])require\s*\(\s*['"`]|\bgetBuiltinModule\b|['"]node:module['"]|(?:from|import)\s*\(?\s*['"]module['"]/g,
  vm: /['"](?:node:)?vm['"]/g,
  Worker: /\bnew\s+Worker\s*\(/g,
  'código em texto': /(?<![\w$.])eval\s*\(|\bnew\s+Function\s*\(/g,
  normalize: /\.\s*normalize\s*(?:\?\.\s*)?\(|\[\s*['"`]normalize['"`]\s*\]/g
};

/** `{ forma: quantidade }` dos carregamentos indiretos de um arquivo. */
function loadersOf(source) {
  const code = withoutComments(source);
  return Object.fromEntries(Object.entries(LOADERS).filter(([name]) => name !== 'normalize')
    .map(([name, pattern]) => [name, [...code.matchAll(pattern)].length]).filter(([, count]) => count));
}

/** Nomes de arquivo de `js/` escritos entre aspas, fora dos imports por extenso, que a guarda da R8 já segue. */
function screenFilesNamedIn(source, screenFiles) {
  const code = withoutComments(source).replace(/(?:^|[;\n])\s*(?:import|export)\s[^'"`;]*?(?:from\s+)?['"][^'"\n]+['"]/g, ';');
  return [...new Set([...code.matchAll(/(['"`])([^'"`\n]*\.[cm]?js)(?:[?#][^'"`\n]*)?\1/g)].map(([, , file]) => path.posix.basename(file)).filter(name => screenFiles.has(name)))].sort();
}

/** Carregamentos indiretos conferidos. Nenhum leva texto de pessoa, documento ou tribunal a um `normalize` sem limite. */
const REVIEWED_LOADERS = {
  // Caminhos fixos em constantes do próprio arquivo, conferidos abaixo: módulos de `lib/`.
  'lib/judicial/eproc/enrichment/public-search-runtime.mjs': { 'import() sem caminho fixo': 2 },
  // Executa `js/office-data.js` isolado. O arquivo normaliza sem limite, mas só os dados de fábrica dele: ver o teste próprio.
  'lib/office/office-defaults.mjs': { vm: 1 },
  // Só dá um prazo a uma função do próprio módulo; não executa arquivo nenhum.
  'lib/spreadsheet-matrix.mjs': { vm: 1 },
  // Executa o próprio arquivo, para encerrar a leitura quando o servidor termina.
  'lib/spreadsheet-process-watchdog.mjs': { Worker: 1 }
};

/** Arquivos de `js/` citados pelo nome. */
const REVIEWED_FILES = {
  'lib/office/office-defaults.mjs': ['office-data.js'],
  // `prompts-data.js` é lido como JSON e não executa. Os outros só estão na lista de arquivos que o navegador pode pedir.
  'server.mjs': ['auth.js', 'jsqr.js', 'office-data.js', 'portal.js', 'prompts-data.js', 'runtime-config.js', 'skills-data.js']
};

test('OBS-04: carregamento indireto de código no servidor só existe nos pontos conferidos', async () => {
  const screenFiles = new Set((await scriptsIn('js')).map(file => path.posix.basename(file)));
  const server = ['server.mjs', ...await scriptsIn('lib'), ...await scriptsIn('collector')];
  // Se a varredura quebrar, a lista encolhe e a guarda deixaria de valer sem aviso.
  assert.ok(server.length > 200 && screenFiles.size > 50, `${server.length} arquivos do servidor e ${screenFiles.size} da tela`);
  const loaders = {};
  const files = {};
  for (const file of server) {
    const source = await read(file);
    const found = loadersOf(source);
    if (Object.keys(found).length) loaders[file] = found;
    const named = screenFilesNamedIn(source, screenFiles);
    if (named.length) files[file] = named;
  }
  assert.deepEqual(loaders, REVIEWED_LOADERS);
  assert.deepEqual(files, REVIEWED_FILES);
});

test('OBS-04: os caminhos em constantes apontam para lib/, e não para js/', async () => {
  const { EPROC_PUBLIC_SEARCH_MODULE, EPROC_ASSISTED_TRANSPORT_MODULE } = await import('../lib/judicial/eproc/enrichment/public-search-runtime.mjs');
  for (const specifier of [EPROC_PUBLIC_SEARCH_MODULE, EPROC_ASSISTED_TRANSPORT_MODULE]) {
    assert.match(path.posix.join('lib/judicial/eproc/enrichment', specifier), /^lib\/judicial\/eproc\/public-search\//);
  }
});

test('OBS-04: os dados de fábrica não recebem texto de fora e devolvem só dados, sem função', async () => {
  const source = await read('js/office-data.js');
  // Um `normalize`, em uma função interna. Outro uso, ou essa função na saída, precisa de nova conferência.
  assert.equal([...withoutComments(source).matchAll(LOADERS.normalize)].length, 1);
  const loader = withoutComments(await read('lib/office/office-defaults.mjs'));
  assert.match(loader, /export function officeDefaultData\(\)/);
  assert.equal(loader.match(/\bexport\b/g).length, 1);
  assert.match(loader, /const sandbox = \{ module: \{ exports: \{\} \} \};/);
  const data = officeDefaultData();
  assert.ok(data.taskDefinitions.length > 0);
  // As funções do arquivo, entre elas a que normaliza, não chegam ao servidor.
  assert.deepEqual(data, JSON.parse(JSON.stringify(data)));
  assert.deepEqual(['deriveTaskArea', 'resolveTaskArea'].filter(name => name in data), []);
});

test('OBS-04: a guarda reconhece cada forma de carregar, e ignora comentário e import por extenso', () => {
  const screenFiles = new Set(['x.js', 'office-data.js']);
  for (const [source, expected, files] of [
    ["const m = await import(new URL('../js/core/x.js', import.meta.url));", { 'import() sem caminho fixo': 1 }, ['x.js']],
    ['const m = await import(target);', { 'import() sem caminho fixo': 1 }, []],
    ['const m = await import(`../js/${name}.js`);', { 'import() sem caminho fixo': 1 }, []],
    ["const m = await import('../js/' + name);", { 'import() sem caminho fixo': 1 }, []],
    ["import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nload('../js/core/x.js');", { createRequire: 3 }, ['x.js']],
    ["const x = require('../js/core/x.js');", { createRequire: 1 }, ['x.js']],
    ["import vm from 'node:vm';\nvm.runInThisContext(await readFile(path.join(ROOT, 'js', 'office-data.js'), 'utf8'));", { vm: 1 }, ['office-data.js']],
    ["const { Script } = await import('vm');", { vm: 1 }, []],
    ["new Worker(new URL('../js/core/x.js?v=1.2', import.meta.url));", { Worker: 1 }, ['x.js']],
    ['new Function(await readFile(file))();', { 'código em texto': 1 }, []],
    ["import { um } from '../js/core/x.js?v=1.2';\nexport { dois } from '../js/core/x.js';", {}, []],
    ["const m = await import('./outro.mjs');", {}, []],
    ["// import(target) e 'js/x.js'\n/** @param {import('playwright').Page} page, de js/x.js */\nconst url = 'https://example.test/a';", {}, []]
  ]) {
    assert.deepEqual(loadersOf(source), expected, source);
    assert.deepEqual(screenFilesNamedIn(source, screenFiles), files, source);
  }
});
