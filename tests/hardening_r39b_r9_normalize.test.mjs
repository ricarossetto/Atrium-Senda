/**
 * Rodada 39B-R9 — REV39B-R8-OBS-04: a guarda de `normalize` da R8 segue os imports escritos por extenso. Esta cobre os
 * outros jeitos de o servidor carregar código ou arquivo de `js/`: `import()` com URL ou variável, `createRequire`,
 * `vm`, `Worker` e leitura do arquivo pelo nome. Cada uso conhecido está listado aqui com o motivo; um novo reprova até
 * alguém conferir se há texto normalizado sem limite.
 *
 * R10 (REV39B-R9-OBS-03): a guarda também acusa o nome do arquivo em `export const`, `Worker` com outro nome, `eval` e
 * `Function` sem `new`, comentário entre `import` e o parêntese, `import` de `data:` e processo que executa outro arquivo.
 *
 * R11 (REV39B-R10-OBS-05): e a função `normalize` usada sem chamar pelo ponto (`String.prototype.normalize.call(…)`,
 * `const { normalize } = ''`, `Reflect.get(…, 'normalize')`), e os módulos do Node que executam código (`node:inspector`,
 * `node:repl`, `run` de `node:test`, `node:wasi`), extensão nativa e opção do Node passada pelo ambiente.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { officeDefaultData } from '../lib/office/office-defaults.mjs';
import { gap, NORMALIZE_USE, withoutComments } from './normalize-guard.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = file => readFile(path.join(ROOT, file), 'utf8');

async function scriptsIn(folder) {
  const entries = await readdir(path.join(ROOT, folder), { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile() && /\.[cm]?js$/.test(entry.name)).map(entry => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
}

const REMOTE = '(?:data|blob|https?|file):';

/** Formas de carregar código que não aparecem como `import` com o caminho escrito por extenso. */
const LOADERS = {
  'import() sem caminho fixo': new RegExp(String.raw`(?<![\w$.])import${gap('a')}(?:\.${gap('b')}(?:defer|source)${gap('c')})?\(${gap('d')}(?!(['"${'`'}])(?!${REMOTE})[^'"${'`'}$\n]+\5\s*[,)])`, 'g'),
  'import de endereço': new RegExp(String.raw`(?:\bfrom|(?<![\w$.])import)\s*['"]${REMOTE}`, 'g'),
  createRequire: /\bcreateRequire\b|(?<![\w$.])require\s*\(\s*['"`]|\bgetBuiltinModule\b|['"]node:module['"]|(?:from|import)\s*\(?\s*['"]module['"]/g,
  vm: /['"`](?:node:)?vm['"`]/g,
  // O módulo conta também: `Worker` pode vir com outro nome.
  Worker: /['"`](?:node:)?worker_threads['"`]|\bnew\s+(?:[\w$]+\s*\.\s*)*Worker\b/g,
  // `eval` e `Function` como valor, chamados ou não: "(0, eval)(…)", "const run = eval;".
  'código em texto': /(?<![\w$/'"`-])(?:eval|Function)(?=\s*(?:[(),;\]}]|\?\.|\.(?!m?js\b)|$))|\.\s*constructor\s*(?:\?\.\s*)?\(|\[\s*['"`](?:eval|Function|constructor)['"`]\s*\]/gm,
  'outro processo': /['"`](?:node:)?(?:child_process|cluster)['"`]/g,
  // Dentro de um arquivo já conferido, outro uso do Node também precisa de conferência.
  'outro Node': /\bfork\b|\bprocess\s*(?:\?\.|\.)\s*execPath\b|['"`]node(?:\.exe)?['"`]|['"`]--(?:import|require|eval|loader|experimental-loader)\b/g,
  // `node:test` só existe com o prefixo; "test" sozinho é um texto comum.
  'módulo que executa código': /['"`](?:(?:node:)?(?:inspector(?:\/promises)?|repl|wasi)|node:test(?:\/reporters)?)['"`]/g,
  'código nativo ou opção do Node': /\bprocess\s*(?:\?\.|\.)\s*(?:dlopen|binding|_linkedBinding)\b|\bNODE_OPTIONS\b|\b(?:loadExtension|enableLoadExtension|allowExtension)\b/g,
  // Qualquer uso da função, chamada ou não. `path.normalize` trata caminho de arquivo, e não texto.
  normalize: NORMALIZE_USE
};

/** `{ forma: quantidade }` dos carregamentos indiretos de um arquivo. */
function loadersOf(source) {
  const code = withoutComments(source);
  return Object.fromEntries(Object.entries(LOADERS)
    .map(([name, pattern]) => [name, [...code.matchAll(pattern)].length]).filter(([, count]) => count));
}

/** Nomes de arquivo de `js/` escritos entre aspas, fora dos imports por extenso, que a guarda da R8 já segue. */
function screenFilesNamedIn(source, screenFiles) {
  // Só sai o que a guarda da R8 segue: `import … from`, `export … from` e `import '…'`. `export const X = '…'` fica.
  const code = withoutComments(source).replace(/(?:^|[;\n])\s*(?:(?:import|export)\s[^'"`;=()]*?\sfrom\s+|import\s+)['"][^'"\n]+['"]/g, ';');
  return [...new Set([...code.matchAll(/(['"`])([^'"`\n]*\.[cm]?js)(?:[?#][^'"`\n]*)?\1/g)].map(([, , file]) => path.posix.basename(file)).filter(name => screenFiles.has(name)))].sort();
}

/** Carregamentos indiretos e usos de `normalize` conferidos. Nenhum leva texto de pessoa, documento ou tribunal a um `normalize` sem limite. */
const REVIEWED_LOADERS = {
  // `spawn` roda `powershell.exe`, `openssl` e, nas duas vezes com o Node, `collector/agent.mjs`, que esta guarda também lê.
  'server.mjs': { 'outro processo': 1, 'outro Node': 2 },
  // Programas de fora, sem código do ATRIUM: `pdftotext`, `pdftoppm`, `tesseract`, PowerShell, OpenSSL e `git`.
  'lib/calc/cnis-ocr.mjs': { 'outro processo': 1 },
  'lib/documents/document-intelligence.mjs': { 'outro processo': 1 },
  'lib/judicial-intelligence/document-intelligence/extraction.mjs': { 'outro processo': 1 },
  'lib/judicial-intelligence/security/privacy-audit.mjs': { 'outro processo': 1 },
  'lib/judicial/a1-sandbox.mjs': { 'outro processo': 1 },
  // O próprio limite de acentos.
  'lib/bounded-normalize.mjs': { normalize: 1 },
  // Roda dentro da página do tribunal, sem poder importar nada; não usa o servidor.
  'collector/adapters/eproc-full-capture.mjs': { normalize: 1 },
  // O leitor do INPI, em Python.
  'lib/inpi/inpi-service.mjs': { 'outro processo': 1 },
  // O programa de linha de comando do modelo de IA, configurado por quem instala.
  // `normalize` ali é uma função do próprio arquivo, recebida como opção em dois pontos, que confere o formato do que está gravado.
  'lib/http/ai-classifier-routes.mjs': { 'outro processo': 1, normalize: 2 },
  'lib/jev-beta/client.mjs': { 'outro processo': 1 },
  // Conferência pedida no terminal: executa arquivos de `tests/`, em lista fixa, e não atende ninguém.
  'lib/judicial-intelligence/security/workspace-isolation-audit.mjs': { 'outro processo': 1, 'outro Node': 1 },
  // `fork` de `lib/spreadsheet-process-child.mjs`, com a vigia abaixo em `--import`: caminhos conferidos no teste próprio.
  'lib/spreadsheet-process.mjs': { 'outro processo': 1, 'outro Node': 4 },
  // Caminhos fixos em constantes do próprio arquivo, conferidos abaixo: módulos de `lib/`.
  'lib/judicial/eproc/enrichment/public-search-runtime.mjs': { 'import() sem caminho fixo': 2 },
  // Executa `js/office-data.js` isolado. O arquivo normaliza sem limite, mas só os dados de fábrica dele: ver o teste próprio.
  'lib/office/office-defaults.mjs': { vm: 1 },
  // Só dá um prazo a uma função do próprio módulo; não executa arquivo nenhum.
  'lib/spreadsheet-matrix.mjs': { vm: 1 },
  // Executa o próprio arquivo, para encerrar a leitura quando o servidor termina.
  'lib/spreadsheet-process-watchdog.mjs': { Worker: 2 }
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

test('OBS-03 (R10): os arquivos executados em outro processo são de lib/ e de collector/', async () => {
  const server = await read('server.mjs');
  assert.match(server, /^const COLLECTOR_AGENT_FILE = path\.join\(ROOT, 'collector', 'agent\.mjs'\);$/m);
  assert.equal(server.match(/spawn\(process\.execPath, \[COLLECTOR_AGENT_FILE\], \{/g).length, server.match(/process\.execPath/g).length);
  const reader = await read('lib/spreadsheet-process.mjs');
  for (const [name, file] of [['CHILD_FILE', 'spreadsheet-process-child.mjs'], ['WATCHDOG', 'spreadsheet-process-watchdog.mjs']]) {
    assert.match(reader, new RegExp(`^const ${name} = [^\\n]*new URL\\('\\./${file.replace('.', '\\.')}', import\\.meta\\.url\\)`, 'm'));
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
    // R10: formas que a guarda da R9 aceitava.
    ["export const FILE = '../js/office-data.js';", {}, ['office-data.js']],
    ["export default '../js/office-data.js';", {}, ['office-data.js']],
    ["import x from './a.mjs'\nexport const FILE = '../js/office-data.js'", {}, ['office-data.js']],
    ["import{ um }from'../js/core/x.js';", {}, ['x.js']],
    ["import wt from 'node:worker_threads';\nnew wt.Worker(file);", { Worker: 2 }, []],
    ["import { Worker as Line } from 'worker_threads';\nnew Line(file);", { Worker: 1 }, []],
    ['(0, eval)(text);', { 'código em texto': 1 }, []],
    ['const run = eval;\nrun(text);', { 'código em texto': 1 }, []],
    ["globalThis['eval'](text);", { 'código em texto': 1 }, []],
    ['globalThis.eval(text);', { 'código em texto': 1 }, []],
    ['Function(text)();', { 'código em texto': 1 }, []],
    ['const Build = Function\nBuild(text)();', { 'código em texto': 1 }, []],
    ['(async () => {}).constructor(text)();', { 'código em texto': 1 }, []],
    ['const m = await import/* */(target);', { 'import() sem caminho fixo': 1 }, []],
    ['const m = await import // nota\n(target);', { 'import() sem caminho fixo': 1 }, []],
    ['const m = await import(/* nota */ target);', { 'import() sem caminho fixo': 1 }, []],
    ['const m = await import.defer(target);', { 'import() sem caminho fixo': 1 }, []],
    ["const m = await import('data:text/javascript,export default 1');", { 'import() sem caminho fixo': 1 }, []],
    ["import x from 'data:text/javascript,export default 1';", { 'import de endereço': 1 }, []],
    ["import { fork } from 'node:child_process';\nfork(target);", { 'outro processo': 1, 'outro Node': 2 }, []],
    ["import * as processes from 'child_process';\nprocesses.spawn(process.execPath, [target]);", { 'outro processo': 1, 'outro Node': 1 }, []],
    ["run('node', ['--import', target]);", { 'outro Node': 2 }, []],
    // Fecha o comentário e continua com código, ou só parece comentário.
    ['/* nota */ await import(target);', { 'import() sem caminho fixo': 1 }, []],
    ['/*\n * nota\n */ await import(target);', { 'import() sem caminho fixo': 1 }, []],
    ['const total = 2\n  * eval(text);', { 'código em texto': 1 }, []],
    // R11: a função usada sem o ponto e o parêntese juntos, e os módulos que executam código.
    ["String.prototype.normalize.call(text, 'NFD');", { normalize: 1 }, []],
    ["''.normalize.apply(text, ['NFD']);", { normalize: 1 }, []],
    ["const form = text.normalize;\nform.call(text, 'NFD');", { normalize: 1 }, []],
    ["const { normalize } = String.prototype;\nnormalize.call(text, 'NFD');", { normalize: 1 }, []],
    ["const { trim, normalize: form } = '';", { normalize: 1 }, []],
    ["const {\n  trim,\n  normalize = null\n} = '';", { normalize: 1 }, []],
    ["const run = ({ normalize: form }) => form.call(text, 'NFD');", { normalize: 1 }, []],
    ["for (const { normalize: form } of [text]) form.call(text);", { normalize: 1 }, []],
    ["Reflect.get(String.prototype, 'normalize').call(text, 'NFD');", { normalize: 1 }, []],
    ["text['normalize']('NFD');", { normalize: 1 }, []],
    ["text?.normalize?.('NFD');", { normalize: 1 }, []],
    ["text./* nota */normalize('NFD');", { normalize: 1 }, []],
    ["text\n  .normalize(form);", { normalize: 1 }, []],
    ["import { Session } from 'node:inspector';", { 'módulo que executa código': 1 }, []],
    ["import inspector from 'node:inspector/promises';", { 'módulo que executa código': 1 }, []],
    ["const repl = await import('repl');", { 'módulo que executa código': 1 }, []],
    ["import { run } from 'node:test';\nrun({ files: [target] });", { 'módulo que executa código': 1 }, []],
    ["import { WASI } from 'node:wasi';", { 'módulo que executa código': 1 }, []],
    ["process.dlopen(module, file);", { 'código nativo ou opção do Node': 1 }, []],
    ["const env = { ...process.env, NODE_OPTIONS: options };", { 'código nativo ou opção do Node': 1 }, []],
    ["database.loadExtension(file);", { 'código nativo ou opção do Node': 1 }, []],
    // Uso comum, sem falso positivo.
    ["import { normalize, other } from './identity.mjs';\nexport { normalize } from './identity.mjs';\nconst name = normalize(value);", {}, []],
    ["const store = { load, normalize: normalizeTaskStore, prune };\nif (check({ normalize: normalizeTaskStore })) save();", {}, []],
    ["path.normalize(file);\npath.posix.normalize(file);\nconst normalized = normalizeBounded(text, 'NFC');", {}, []],
    ["const kind = 'test';\nconst label = 'inspeção';\nif (/replica/.test(kind)) run();", {}, []],
    ["// text.normalize('NFD')\n/**\n * String.prototype.normalize.call(text)\n */\nconst size = 1;", {}, []],
    ["const m = await import( './outro.mjs' );", {}, []],
    ["const m = await import(/* nota */ './outro.mjs');", {}, []],
    ["import { scoreRow } from './eval.mjs';\nconst kind = 'eval-case';\nconst type = x.constructor.name; // Function returning array", {}, []],
    ["/*\n * import(target)\n *\n * new Worker(x), eval(y) e 'js/x.js'\n */\nclass A { constructor(x) { super(x); } }", {}, []],
    ["typeof x === 'function' && x instanceof Object", {}, []],
    ['new Function(await readFile(file))();', { 'código em texto': 1 }, []],
    ["import { um } from '../js/core/x.js?v=1.2';\nexport { dois } from '../js/core/x.js';", {}, []],
    ["const m = await import('./outro.mjs');", {}, []],
    ["// import(target) e 'js/x.js'\n/** @param {import('playwright').Page} page, de js/x.js */\nconst url = 'https://example.test/a';", {}, []]
  ]) {
    assert.deepEqual(loadersOf(source), expected, source);
    assert.deepEqual(screenFilesNamedIn(source, screenFiles), files, source);
  }
});
