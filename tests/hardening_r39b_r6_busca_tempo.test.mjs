/**
 * Rodada 39B-R6 — REV39B-R5-BLK-01: ocultar senha custa o mesmo por caractere, qualquer que seja o texto. Uma
 * tarefa ou um PDF pequeno com pontuação repetida não pode parar o servidor.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos de até 40 mil caracteres por campo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SearchIndex, normalizeSearchText } from '../lib/search-index.mjs';
import { hideSecrets } from '../lib/search-secrets.mjs';

const LABELS = [
  'senha:', 'senha: ', 'senha inss: ', 'senha inss - ', 'senha do inss: ', 'senha - ', 'senha é ', 'senha é: ', 'senha ', 'senha banco: ',
  'token: ', 'token inss: ', 'token - ', 'chave de API: ', 'senhas:', 'senhas: ', 'senhas:\n', 'senhas:\n1. ', 'senhas são: ', 'senha eproc/PJe: ', 'cpf 000.000.000-00 senha gov.br: ', 'senhas - ', 'login e senha: ',
  'senha é a mesma do eproc: ', 'senha nubank: 1234 ', 'senha: ligar para ', ''
];
const UNITS = ['."', "'.", '.', ',', ';', ':', '“', '”', '’', '“a, ', '\\"', "\\'", '!', '?', ')', '(', ' ', '\n', ' \n', '\u0301\u0316'];
const ENDINGS = ['!', 'a', ' b', '[oculto]', ''];
const fill = (unit, size) => unit.repeat(Math.ceil(size / unit.length));

/** Menor tempo entre as tentativas. Para quando uma fica abaixo de `enough` ou passa tanto dele que repetir não muda nada. */
function fastest(run, enough) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 4 && ms >= enough; attempt += 1) {
    const startedAt = performance.now();
    run();
    ms = Math.min(ms, performance.now() - startedAt);
    if (enough && ms > enough * 3) break;
  }
  return ms;
}

test('BLK-01: 20 mil sinais repetidos depois de qualquer rótulo são percorridos em milissegundos', () => {
  for (const label of LABELS) {
    for (const unit of UNITS) {
      for (const ending of ENDINGS) {
        const text = label + fill(unit, 20_000) + ending;
        const ms = fastest(() => hideSecrets(text), 200);
        assert.ok(ms < 200, `${JSON.stringify(label + unit)}… ${JSON.stringify(ending)} levou ${Math.round(ms)} ms`);
      }
    }
  }
});

test('BLK-01: rótulo repetido com aspas que não fecham também não acumula', () => {
  for (const unit of ['senha: “a, ', 'senhas: “a, ', 'token: “a e ', 'senha:"', 'senha: “', 'senhas:\n“', 'senha é “a, ', 'senha (a', 'senha abc123 (', 'senha inss e ', 'senhas:\n1. a\n', 'seguem as senhas: “']) {
    const text = fill(unit, 40_000);
    const ms = fastest(() => hideSecrets(text), 400);
    assert.ok(ms < 400, `${JSON.stringify(unit)} levou ${Math.round(ms)} ms`);
  }
});

test('BLK-01: dobrar o texto não quadruplica o tempo', () => {
  for (const [label, unit, ending] of [
    ['senha inss: ', '."', '!'], ['senha inss - ', '."', '!'], ['token inss: ', '."', '!'], ['senha: ', "'.", '!'], ['senhas:', '“', ''],
    ['senhas:', '\\"', '!'], ['senha: ', '!', 'a'], ['senha:', '\n', ''], ['senha: ', ' ', '[oculto]'], ['senha: ligar para ', '\u0301\u0316', 'a']
  ]) {
    const run = size => {
      const text = label + fill(unit, size) + ending;
      return () => hideSecrets(text);
    };
    const small = fastest(run(10_000), 0);
    // Quatro vezes o tamanho: em custo proporcional, cerca de quatro vezes o tempo. No quadrado, dezesseis.
    const allowed = small * 9 + 15;
    const ms = fastest(run(40_000), allowed);
    assert.ok(ms < allowed, `${JSON.stringify(label + unit)}: ${small.toFixed(1)} ms com 10 mil caracteres e ${ms.toFixed(1)} ms com 40 mil`);
  }
});

test('BLK-01: tarefa e documento com esse conteúdo são indexados sem parar o servidor, e o resto segue localizável', async () => {
  const hostile = `senha inss: ${fill('."', 20_000)}!\nPerito Osvaldo`;
  const state = {
    tasks: [
      { id: 'hostil', title: 'Tarefa Teste', description: hostile },
      { id: 'aspas', title: 'Tarefa com aspas', description: `senhas: ${fill('“', 20_000)}\nPerita Leopoldina` },
      { id: 'acentos', title: 'Tarefa com acentos', description: `${fill('a\u0301\u0316', 1_000)} ${fill('\u0301\u0316', 20_000)}a Benedito` }
    ],
    documents: [{ id: 'pdf', name: 'laudo.pdf', ownerType: 'contact', ownerId: 'c1', intelligence: { ocr: { checksum: 'leitura-teste' } } }]
  };
  const create = () => new SearchIndex({ defaultPrompts: [], loadOcrText: async () => hostile, now: () => '2026-12-25T12:00:00.000Z' });
  let index;
  let ms = Infinity;
  for (let attempt = 0; attempt < 3 && ms >= 750; attempt += 1) {
    index = create();
    const startedAt = performance.now();
    await index.ensure({ revision: 'r1', state });
    ms = Math.min(ms, performance.now() - startedAt);
    if (ms > 2_250) break;
  }
  assert.ok(ms < 750, `a indexação levou ${Math.round(ms)} ms`);
  assert.deepEqual(index.search('perito osvaldo').map(item => item.id).sort(), ['hostil', 'pdf']);
  for (const [query, id] of [['leopoldina', 'aspas'], ['benedito', 'acentos']]) assert.ok(index.search(query).some(item => item.id === id), query);
});

test('BLK-01: aspas, escapes e pontuação continuam lidos como antes', () => {
  for (const [text, expected] of [
    ['senha: "a \\" b, c" fim', 'senha: [oculto] fim'],
    ["senha: 'a, b' e d", 'senha: [oculto] e d'],
    ['senha: “a, b” fim', 'senha: [oculto] fim'],
    ['senha: “a, b fim', 'senha: [oculto], b fim'],
    ['senhas: “a, b”, c1d2e. fim', 'senhas: [oculto], [oculto]. fim'],
    ['senhas: “a “b, c”, Abc123', 'senhas: [oculto], [oculto]'],
    ['Senha "Abc123".', 'Senha "[oculto]".'],
    ['Senha (Abc123!!).', 'Senha ([oculto]).'],
    ['senha: \n\n pardal', 'senha: \n\n [oculto]']
  ]) assert.equal(hideSecrets(text), expected);
});

test('BLK-01: a normalização da busca continua a mesma para acentos comuns', () => {
  assert.equal(normalizeSearchText('  Ação\tde  Revisão — Áurea '), 'acao de revisao — aurea');
  assert.equal(normalizeSearchText('a\u0301\u0316b'), 'ab');
});
