/**
 * Rodada 39B-R8 — REV39B-R7-OBS-04: a guarda contra `normalize` sem limite alcança também os módulos de `js/` que o
 * servidor carrega. Eles são os mesmos da tela e não podem importar `lib/`; por isso, quem normaliza ali só pode ser
 * chamado por um ponto conhecido, que limita os acentos antes ou não passa pela normalização.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos de até 40 mil caracteres.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findStrongDuplicateIndexes, pickKeeperIndex } from '../js/core/contact-identity.js';
import { applyClientLinks } from '../lib/contacts/client-links.mjs';
import { releaseReservedClients } from '../lib/office/reserved-client.mjs';
import { NORMALIZE_USE, withoutComments } from './normalize-guard.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = file => readFile(path.join(ROOT, file), 'utf8');

/**
 * Módulos de `js/` que normalizam texto e são carregados pelo servidor: quem importa o quê. Uma função nova, ou um
 * arquivo novo que os use, reprova aqui até alguém conferir se o texto chega com os acentos limitados.
 */
const REVIEWED = {
  // Os nomes chegam limitados por `applyClientLinks`. As outras duas funções não normalizam.
  'js/core/client-reconciliation.js': {
    'lib/contacts/client-links.mjs': ['applyClientReconciliation'],
    // O nome é comparado por `normalizeContactName`, de `lib/contacts/auto-link.mjs`, que limita os acentos.
    'lib/office/reserved-client.mjs': ['isKnownClientName'],
    'server.mjs': ['isKnownClientName', 'normalizeProcessNumber']
  },
  // Comparam só documento, escopo e campos preenchidos. `normalizeContactName` fica para a tela e os scripts de terminal.
  // A planilha usa só a comparação de documento e o aviso sobre ele; o nome dela, também em `namesSharingDocument`, passa
  // por `comparableName`, que limita os acentos.
  'js/core/contact-identity.js': {
    'collector/adapters/datajud.mjs': ['findStrongDuplicateIndexes', 'pickKeeperIndex'],
    'lib/spreadsheet-import.mjs': ['isFillerDocument', 'namesSharingDocument', 'normalizeContactDocument', 'sharedDocumentNotice']
  },
  // `nameKeys` corta os acentos antes, e `imitatesLatin` só compara palavras já sem acento.
  'js/core/task-model-name.js': { 'lib/tasks/task-catalog-guard.mjs': ['MAX_TASK_MODEL_NAME', 'taskModelNameKey', 'taskModelNameKeys', 'visibleTaskModelName'] }
};

const IMPORT = /(?:^|[;\n])\s*(?:import|export)\s+(?:([^'"`;]*?)\s+from\s+)?['"]([^'"\n]+)['"]|\bimport\(\s*['"`]([^'"`\n]+)['"`]/g;

/** Módulos do repositório importados por um arquivo: `[caminho, nomes]`. */
function importsOf(file, source) {
  return [...source.matchAll(IMPORT)].map(([, names = '*', fixed, dynamic]) => [fixed || dynamic, names])
    .filter(([specifier]) => specifier.startsWith('.'))
    .map(([specifier, names]) => [
      path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier.replace(/[?#].*$/, ''))),
      (/\{([^}]*)\}/.exec(names)?.[1] ?? names).split(',').map(name => name.trim().split(/\s+as\s+/)[0]).filter(Boolean)
    ]);
}

/** Tudo o que o servidor carrega: `server.mjs`, `lib/`, `collector/` e o que eles alcançam em `js/`. */
async function serverModules() {
  const queue = ['server.mjs'];
  for (const folder of ['lib', 'collector']) {
    for (const entry of await readdir(path.join(ROOT, folder), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.m?js$/.test(entry.name)) queue.push(path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
    }
  }
  const modules = new Map();
  while (queue.length) {
    const file = queue.pop();
    if (modules.has(file)) continue;
    const source = await read(file);
    const imports = importsOf(file, source);
    modules.set(file, { source, imports });
    queue.push(...imports.map(([target]) => target).filter(target => target.startsWith('js/')));
  }
  return modules;
}

test('OBS-04: módulo de js/ carregado pelo servidor só normaliza texto pelos pontos conferidos', async () => {
  const modules = await serverModules();
  const shared = [...modules.keys()].filter(file => file.startsWith('js/'));
  // Se a leitura dos imports quebrar, a lista encolhe e a guarda deixaria de valer sem aviso.
  for (const file of [...Object.keys(REVIEWED), 'js/core/cnj.js', 'js/core/routes.js', 'js/core/recurrence.js', 'js/core/suspension-calendar.js', 'js/core/publication-task-treatment.js']) {
    assert.ok(shared.includes(file), `${file} não foi encontrado entre os módulos do servidor`);
  }
  // Qualquer forma de usar, chamada ou não, inclusive com a forma em uma variável.
  const normalizing = shared.filter(file => withoutComments(modules.get(file).source).match(NORMALIZE_USE));
  assert.deepEqual(normalizing.sort(), Object.keys(REVIEWED).sort());
  const uses = {};
  for (const [file, { imports }] of modules) {
    for (const [target, names] of imports) if (REVIEWED[target]) ((uses[target] ??= {})[file] ??= []).push(...names);
  }
  for (const users of Object.values(uses)) for (const names of Object.values(users)) names.sort();
  assert.deepEqual(uses, REVIEWED);
});

test('OBS-04: a leitura dos imports reconhece as formas usadas no repositório', () => {
  assert.deepEqual(importsOf('lib/a/b.mjs', [
    "import { um, dois as outro } from '../../js/core/x.js?v=1.2';", "import {\n  tres,\n  quatro\n} from '../c.mjs';", "import tudo from './d.mjs';",
    "export { cinco } from './e.mjs';", "import './f.mjs';", "const g = await import('./g.mjs');", "import fs from 'node:fs';"
  ].join('\n')), [
    ['js/core/x.js', ['um', 'dois']], ['lib/c.mjs', ['tres', 'quatro']], ['lib/a/d.mjs', ['tudo']], ['lib/a/e.mjs', ['cinco']], ['lib/a/f.mjs', ['*']], ['lib/a/g.mjs', ['*']]
  ]);
});

/** Menor tempo entre as tentativas; para quando uma fica dentro do limite ou passa tanto dele que repetir não muda nada. */
function fastest(run, limit) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 4 && ms >= limit; attempt += 1) {
    const startedAt = performance.now();
    run();
    ms = Math.min(ms, performance.now() - startedAt);
    if (ms > limit * 4) break;
  }
  return ms;
}
const accents = '\u0301\u0316'.repeat(10_000);
const number = '5000307-90.2026.8.21.0001';

test('OBS-04: contato com 20 mil acentos no nome não para o servidor ao vincular clientes nem ao procurar repetidos', () => {
  const contacts = [...Array.from({ length: 5 }, (_, index) => ({ id: `c${index}`, name: `Cliente ${index}${accents}`, contactRole: 'cliente' })), { id: 'certo', name: 'Cliente Teste', contactRole: 'cliente' }];
  let state;
  const ms = fastest(() => {
    state = { contacts, processes: [{ id: 'p1', number, client: '' }], tasks: [{ id: 't1', process: number }] };
    assert.deepEqual(applyClientLinks(state, [{ processNumber: number, clientName: 'Cliente  Teste', confidence: 0.95 }]), { linkedProcesses: 1, updatedRecords: 2 });
  }, 150);
  assert.ok(ms < 150, `vincular levou ${Math.round(ms)} ms`);
  assert.deepEqual([state.processes[0].client, state.processes[0].contactId, state.tasks[0].client], ['Cliente Teste', 'certo', 'Cliente Teste']);
  assert.equal(state.contacts, contacts);

  const duplicates = fastest(() => {
    findStrongDuplicateIndexes(contacts, { ...contacts[0], document: '000.000.000-00' });
    pickKeeperIndex(contacts, contacts.map((_, index) => index));
  }, 150);
  assert.ok(duplicates < 150, `procurar repetidos levou ${Math.round(duplicates)} ms`);
});

test('REV40F-BLK-01: contato particular com 20 mil acentos no nome não para o servidor no reparo da coleta', () => {
  const mine = { scope: 'private', privateOwnerUserId: 'dona' };
  const contacts = Array.from({ length: 5 }, (_, index) => ({ id: `c${index}`, name: `Cliente ${index}${accents}`, contactRole: 'cliente', relatedProcessNumbers: [number], ...mine }));
  let state;
  const ms = fastest(() => {
    state = { contacts, processes: [{ id: 'p1', number, client: contacts[0].name, contactId: 'c0', scope: 'office' }], tasks: [{ id: 't1', externalId: 'eproc:1', process: number, client: contacts[1].name, scope: 'office' }] };
    assert.equal(releaseReservedClients(state, [number]), 2);
  }, 150);
  assert.ok(ms < 150, `reparar levou ${Math.round(ms)} ms`);
  assert.deepEqual([state.processes[0].client, state.processes[0].contactId, state.tasks[0].client], ['', '', '']);
});

test('OBS-04: com nomes comuns, o vínculo pelo servidor é o mesmo do módulo da tela', () => {
  const build = () => ({
    contacts: [{ id: 'c1', name: 'Áurea Conceição', contactRole: 'cliente' }, { id: 'c2', name: 'Perito Osvaldo', contactRole: 'terceiro' }, { id: 'c3' }],
    processes: [{ id: 'p1', number, client: 'Cliente não informado' }]
  });
  const link = { processNumber: number, clientName: 'AUREA CONCEICAO', contactId: 'c1', confidence: 0.97 };
  const state = build();
  assert.deepEqual(applyClientLinks(state, [link]), { linkedProcesses: 1, updatedRecords: 1 });
  assert.equal(state.processes[0].client, 'Áurea Conceição');
  for (const refused of [{ ...link, clientName: 'Perito Osvaldo', contactId: 'c2' }, { ...link, clientName: 'Pessoa Inventada', contactId: undefined }, { ...link, confidence: 0.5 }, { processNumber: number }, null]) {
    assert.deepEqual(applyClientLinks(build(), [refused]), { linkedProcesses: 0, updatedRecords: 0 });
  }
  assert.deepEqual(applyClientLinks({ processes: [] }, []), { linkedProcesses: 0, updatedRecords: 0 });
});
