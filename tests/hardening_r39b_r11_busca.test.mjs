/**
 * Rodada 39B-R11 — REV39B-R10-OBS-01: o intervalo de senhas de fila vale só para o trecho dele. O par de senhas que vem
 * depois, na mesma linha, e a palavra anotada ao lado ou embaixo ficam ocultos.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SEARCH_INDEX_VERSION } from '../lib/search-index.mjs';
import { hideSecrets } from '../lib/search-secrets.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';
import { assertCases } from './search-secrets-cases.mjs';

/** Confere o texto mascarado, e que ocultar de novo não muda nada. */
function assertHidden(cases) {
  for (const [text, expected] of cases) {
    assert.equal(hideSecrets(text), expected, text);
    assert.equal(hideSecrets(expected), expected, `de novo: ${expected}`);
  }
}
const assertVisible = texts => assertHidden(texts.map(text => [text, text]));

test('OBS-01: depois do intervalo de fila, o par de senhas na mesma linha fica oculto', async () => {
  assertHidden([
    ['Lista de senhas: 1000-1500, gov.br: 7391-6284', 'Lista de senhas: 1000-1500, [oculto]'],
    ['Senhas do dia: 1000-1500, 7391-6284', 'Senhas do dia: 1000-1500, [oculto]'],
    ['Senhas disponíveis: 1000-1500 / 7391-6284', 'Senhas disponíveis: 1000-1500 / [oculto]'],
    ['Senhas disponíveis: 1000-1500; 1. 7391-6284', 'Senhas disponíveis: 1000-1500; 1. [oculto]'],
    ['Senhas do dia: 1000-1500, 2000-2500, 7391-6284', 'Senhas do dia: 1000-1500, 2000-2500, [oculto]'],
    ['Senhas do dia: 1000-1500 (manhã), 7391-6284 (Osvaldo)', 'Senhas do dia: 1000-1500 (manhã), [oculto]'],
    ['Senhas do dia:\n1000-1500, 7391-6284\n- rubro', 'Senhas do dia:\n1000-1500, [oculto]\n- [oculto]'],
    // Sem separador, não há como separar o intervalo da senha.
    ['Senhas do dia: 1000-1500 7391-6284', 'Senhas do dia: [oculto]'],
    ['Senhas do dia: 1000-1500 e 7391-6284', 'Senhas do dia: [oculto]'],
    // Senha com letra ou símbolo já ficava oculta.
    ['Senhas do dia: 1000-1500, Abc123', 'Senhas do dia: 1000-1500, [oculto]'],
    ['Lista de senhas: 1234-5678, 1000-1500', 'Lista de senhas: [oculto], [oculto]'],
    // Até em senhas emitidas, o par com o nome do acesso é senha.
    ['Senhas emitidas: 1000-1500, gov.br: 7391-6284', 'Senhas emitidas: 1000-1500, [oculto]']
  ]);
  await assertCases([
    ['Lista de senhas: 1000-1500, gov.br: 7391-6284', ['7391-6284', '7391'], ['1000-1500']],
    ['Senhas do dia: 1000-1500, 7391-6284', ['7391-6284', '6284'], ['1000-1500']],
    ['Senhas disponíveis: 1000-1500 / 7391-6284', ['7391-6284'], ['1000-1500', 'disponíveis']]
  ]);
});

test('OBS-01: a palavra ao lado do intervalo ou sozinha embaixo dele pode ser a senha', async () => {
  assertHidden([
    ['Senhas do dia: 1000-1500 rubro', 'Senhas do dia: [oculto]'],
    ['Senhas do dia:\n1000-1500 rubro', 'Senhas do dia:\n[oculto]'],
    ['Senhas do dia:\n1000-1500 rubro\nrubro', 'Senhas do dia:\n[oculto]\n[oculto]'],
    ['Senhas do dia: 1000-1500 rubro\nrubro', 'Senhas do dia: [oculto]\n[oculto]'],
    ['Senhas do dia: 1000-1500\nrubro', 'Senhas do dia: 1000-1500\n[oculto]'],
    ['Senhas do dia: 1000-1500\n7391-6284', 'Senhas do dia: 1000-1500\n[oculto]']
  ]);
  await assertCases([['Senhas do dia: 1000-1500\nrubro', ['rubro'], ['1000-1500']], ['Senhas do dia:\n1000-1500 rubro', ['rubro'], ['senhas']]]);
});

test('OBS-01: intervalo redondo com a anotação de fila continua localizável', () => assertVisible([
  'Senhas do dia: 1000-1500', 'Senhas do dia: 1000-1500, 2000-2500', 'Senhas do dia: 1000-1500 e 2000-2500', 'Senhas do dia: 1000-1500 (manhã), 2000-2500 (tarde)', 'Senhas do dia: 1000-1500 manhã, 2000-2500 tarde',
  'Senhas disponíveis: 1000-1500 no balcão', 'Lista de senhas: 1000-1500 até o meio-dia', 'Senhas do dia: 1000-1500 distribuídas pela manhã', 'Senhas do dia: 1000-1500 preferenciais', 'Senhas do dia: 1000-1500\nfalar com Osvaldo',
  // Nestas, a frase só fala de fila: qualquer par é intervalo.
  'Senhas emitidas: 1000-1500, 1501-1733', 'Distribuição de senhas: 1000-1500, 1501-1733', 'Senhas emitidas: 1000-1500, INSS 2000-2500', 'Senhas emitidas: 1000-1500 Benedito\nBenedito'
]));

test('OBS-01: pela rota real, o titular não acha o par de senhas anotado depois do intervalo', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const { state, revision } = await (await fetch(`${server.baseUrl}/api/state`, { headers: intern })).json();
    const tasks = ['Lista de senhas: 1000-1500, gov.br: 7391-6284', 'Senhas do dia: 1000-1500, 7391-6284', 'Senhas disponíveis: 1000-1500 / 7391-6284', 'Senhas do dia: 1000-1500\nrubro']
      .map((text, index) => ({ id: `fila-${index}`, title: `Atendimento ${index}`, notes: text, description: text }));
    const saved = await postJson(`${server.baseUrl}/api/state`, { state: { ...state, tasks: [...(state?.tasks || []), ...tasks] }, revision }, intern);
    assert.equal(saved.status, 200, await saved.text());
    const search = async query => {
      const response = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent(query)}`, { headers: owner });
      assert.equal(response.status, 200);
      return (await response.json()).results;
    };
    for (const secret of ['7391-6284', '7391', '6284', 'rubro']) assert.deepEqual(await search(secret), [], secret);
    const found = await search('1000-1500');
    assert.deepEqual(found.map(item => item.id).sort(), tasks.map(task => task.id));
    assert.doesNotMatch(JSON.stringify(found), /7391|6284|rubro/);
  } finally {
    await server.stop();
  }
});

test('OBS-01: o índice em memória é refeito com as regras novas', () => assert.ok(SEARCH_INDEX_VERSION >= 17));
