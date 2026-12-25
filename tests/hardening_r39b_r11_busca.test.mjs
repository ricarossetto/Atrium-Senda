/**
 * Rodada 39B-R11 — REV39B-R10-OBS-01: o intervalo de senhas de fila vale só para o trecho dele. O par de senhas que vem
 * depois, na mesma linha, e a palavra anotada ao lado ou embaixo ficam ocultos. OBS-02: o telefone na primeira linha não
 * encerra a lista de senhas. OBS-03: a senha depois de parêntese, de item com o nome de quem acessa, na linha de baixo de
 * "Senhas: …" e embaixo de "Senhas →" fica oculta; texto comum, etapa de roteiro e número de documento continuam.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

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
    const tasks = ['Lista de senhas:\nOsvaldo (51) 99999-8888, ficha 1000-1500\ngov.br: Verde@55', 'Lista de senhas: 1000-1500, gov.br: 7391-6284', 'Senhas do dia: 1000-1500, 7391-6284', 'Senhas disponíveis: 1000-1500 / 7391-6284', 'Senhas do dia: 1000-1500\nrubro']
      .map((text, index) => ({ id: `fila-${index}`, title: `Atendimento ${index}`, notes: text, description: text }));
    const saved = await postJson(`${server.baseUrl}/api/state`, { state: { ...state, tasks: [...(state?.tasks || []), ...tasks] }, revision }, intern);
    assert.equal(saved.status, 200, await saved.text());
    const search = async query => {
      const response = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent(query)}`, { headers: owner });
      assert.equal(response.status, 200);
      return (await response.json()).results;
    };
    for (const secret of ['7391-6284', '7391', '6284', 'rubro', 'Verde@55']) assert.deepEqual(await search(secret), [], secret);
    const found = await search('1000-1500');
    assert.deepEqual(found.map(item => item.id).sort(), tasks.map(task => task.id));
    assert.doesNotMatch(JSON.stringify(found), /7391|6284|rubro|verde/i);
  } finally {
    await server.stop();
  }
});

const PHONE = '(51) 99999-8888';

test('OBS-02: o telefone na primeira linha não encerra a lista, e a senha seguinte fica oculta', async () => {
  assertHidden([
    [`Lista de senhas:\nOsvaldo ${PHONE}\ngov.br: Rubro@77`, `Lista de senhas:\nOsvaldo ${PHONE}\ngov.br: [oculto]`],
    [`Senhas:\nligar para Osvaldo ${PHONE}\ngov.br: Rubro@77`, `Senhas:\nligar para Osvaldo ${PHONE}\ngov.br: [oculto]`],
    // Sem sinal de que a primeira linha não é a senha, ela some inteira.
    [`Senhas:\nOsvaldo ${PHONE}\ngov.br: Rubro@77`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
    [`Lista de senhas: Osvaldo ${PHONE}\ngov.br: Rubro@77`, `Lista de senhas: Osvaldo ${PHONE}\ngov.br: [oculto]`],
    [`Senhas alteradas:\nligar para Osvaldo ${PHONE}\n2. Rubro@77`, `Senhas alteradas:\nligar para Osvaldo ${PHONE}\n2. [oculto]`],
    [`Login/Senha:\nligar para Osvaldo ${PHONE}\nmaria / Rubro@77`, `Login/Senha:\nligar para Osvaldo ${PHONE}\nmaria / [oculto]`],
    // Vários telefones, telefone sem parênteses e senha só de letras.
    [`Senhas:\nligar para Osvaldo ${PHONE}\n(51) 3333-4444\n- rubro`, `Senhas:\nligar para Osvaldo ${PHONE}\n(51) 3333-4444\n- [oculto]`],
    ['Senhas:\nligar para Osvaldo 51 99999-8888\ngov.br: Rubro@77', 'Senhas:\nligar para Osvaldo 51 99999-8888\ngov.br: [oculto]'],
    ['Senhas:\npardal\nligar para Osvaldo 51 99999-8888\n- rubro', 'Senhas:\n[oculto]\nligar para Osvaldo 51 99999-8888\n- [oculto]'],
    // A senha na mesma linha do telefone (R10) continua oculta.
    [`Senhas:\nligar para Osvaldo ${PHONE}\ngov.br: Abc123, celular ${PHONE}`, `Senhas:\nligar para Osvaldo ${PHONE}\ngov.br: [oculto], celular ${PHONE}`]
  ]);
  await assertCases([
    [`Lista de senhas:\nOsvaldo ${PHONE}\ngov.br: Rubro@77`, ['rubro'], ['osvaldo', '99999-8888', 'gov.br']],
    [`Senhas:\nligar para Osvaldo ${PHONE}\ngov.br: Rubro@77`, ['rubro'], ['osvaldo', '99999-8888']],
    [`Senhas:\nOsvaldo ${PHONE}\ngov.br: Rubro@77`, ['rubro'], ['gov.br']]
  ]);
});

test('OBS-02: a chave já ocultada também não encerra a lista', () => assertHidden([
  [`Senhas:\nsk-${'a1'.repeat(12)}\ngov.br: Rubro@77`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  [`Senhas:\npardal\nOsvaldo sk-${'a1'.repeat(12)}\ngov.br: Rubro@77`, 'Senhas:\n[oculto]\nOsvaldo [oculto]\ngov.br: [oculto]']
]));

test('OBS-02: depois do telefone, o texto que não é da lista continua localizável', () => assertVisible([
  `Lista de senhas:\nOsvaldo ${PHONE}\nReunião com o perito`, `Ação sobre senhas: ligar para ${PHONE}\nO banco falhou no dever de segurança`, `Senhas:\nligar para Osvaldo ${PHONE}\n\ngov.br: Abc123 no contrato`,
  `Contatos:\nOsvaldo ${PHONE}\nBradesco: 4004-0001`
]));

test('OBS-03: o parêntese no meio da frase não separa a senha do rótulo', () => {
  assertHidden([
    ['Senha - confirmação por (2) Rubro@77', 'Senha - [oculto] [oculto]'],
    ['Senha - código do (portal) Rubro@77', 'Senha - [oculto] [oculto]'],
    ['Senha - código do [portal] Rubro@77', 'Senha - [oculto] [oculto]'],
    ['Senha - confirmação por (2) e (3) Rubro@77', 'Senha - [oculto] e (3) [oculto]'],
    ['Senha: eproc (portal) Rubro@77', 'Senha: [oculto] [oculto]'],
    ['Senha >> (portal) 4821', 'Senha >> [oculto] [oculto]'],
    // O número depois do DDD é telefone.
    ['Senha: Osvaldo (51) 99998888', 'Senha: [oculto] 99998888']
  ]);
  assertVisible([
    'Senha - confirmação por SMS', 'Senha - acesso de terceiros', 'Senha - código enviado por SMS (portal) ao cliente', 'Fornecimento da senha - responsabilidade do banco (Súmula 479) reconhecida',
    'Vazamento de senha - acesso (indevido) ao sistema'
  ]);
});

test('OBS-03: depois do item e do nome de quem acessa, a senha fica oculta, também a só de números', async () => {
  for (const [text, expected] of [
    ['Senha --> 1. Bradesco 7391', 'Senha --> [oculto]. Bradesco [oculto]'],
    ['Senha --> 2) Osvaldo: 7391, falar com o perito', 'Senha --> [oculto]) Osvaldo: [oculto], falar com o perito'],
    ['Senha >> INSS / 7391', 'Senha >> [oculto] / [oculto]'],
    ['Senha: 1. Bradesco 7391', 'Senha: [oculto]. Bradesco [oculto]'],
    ['Senha: 1. Osvaldo Rubro@77', 'Senha: [oculto]. Osvaldo [oculto]'],
    ['Senha - a) Bradesco 7391', 'Senha - a) Bradesco [oculto]'],
    ['Senha - gov.br: ab#cd | Bradesco: Rubro@77', 'Senha - gov.br: [oculto] | Bradesco: [oculto]'],
    ['Senha -> INSS: Abc123. Bradesco: 4821', 'Senha -> INSS: [oculto]. Bradesco: [oculto]'],
    ['Senha - a) 7391-6284 / Rubro@77', 'Senha - a) [oculto] / [oculto]'],
    ['Senha - confirmação por 2) Rubro@77', 'Senha - [oculto]) [oculto]']
  ]) assert.equal(hideSecrets(text), expected, text);
  // Número de documento, quantidade, providência e telefone continuam. O número do item some, como antes.
  for (const [text, kept] of [
    ['Senha --> 1. Processo 7391', 'Processo 7391'], ['Senha --> 1. Tema 1061 do STJ', 'Tema 1061 do STJ'], ['Senha --> 1. Bradesco 7391 clientes lesados', '7391 clientes lesados'],
    ['Senha \u2192 1. informar 1234 ao cliente', 'informar 1234 ao cliente'], ['Senha --> 1. saldo de 1500', 'saldo de 1500'], ['Senha --> 1. fone 40040001', 'fone 40040001'],
    ['Senha: a) cláusula do contrato CT2024X', 'cláusula do contrato CT2024X']
  ]) assert.ok(hideSecrets(text).endsWith(kept), hideSecrets(text));
  await assertCases([['Senha --> 1. Bradesco 7391', ['7391'], ['bradesco']], ['Senha --> 1. Processo 7391', [], ['7391']]]);
});

test('OBS-03: embaixo de "Senhas: pardal", o nome seguido de senha é da lista', async () => {
  assertHidden([
    ['Senhas: pardal\nOsvaldo Rubro@77', 'Senhas: [oculto]\nOsvaldo [oculto]'],
    ['Senhas: pardal\nOsvaldo / Rubro@77', 'Senhas: [oculto]\nOsvaldo / [oculto]'],
    ['Senhas: pardal\nBradesco: 4821', 'Senhas: [oculto]\nBradesco: [oculto]'],
    ['Senhas: pardal\nBradesco 4821\nOsvaldo / Rubro@77\ngov.br: Abc123', 'Senhas: [oculto]\nBradesco [oculto]\nOsvaldo / [oculto]\ngov.br: [oculto]'],
    ['Senhas: pardal\nBanco Teste: 4821 atualizada ontem\nOsvaldo -> Rubro@77 (esposa)', 'Senhas: [oculto]\nBanco Teste: [oculto] atualizada ontem\nOsvaldo -> [oculto] (esposa)'],
    ['Senhas: pardal\n- a do Osvaldo: Rubro@77 / Verde@55', 'Senhas: [oculto]\n- a do Osvaldo: [oculto] / [oculto]'],
    ['Senhas: pardal\n2. Osvaldo: maria / Rubro@77', 'Senhas: [oculto]\n2. Osvaldo: maria / [oculto]'],
    ['Senhas: pardal\nBradesco: 4821, falar com Osvaldo', 'Senhas: [oculto]\nBradesco: [oculto], falar com Osvaldo']
  ]);
  for (const line of [
    'Osvaldo comprou 1500 cotas', 'Benedito 1234 clientes lesados', 'O valor: 1500', 'Saldo da conta: 1500', 'Rua Andradas 1234', 'Audiência 1430', 'Reunião na sala B1204', 'Contrato CT2024-15', 'Lei 8078', 'OAB/RS 000000',
    'REsp 1633785/SP do Bradesco', 'Osvaldo nasceu em 12/03/1980', 'Osvaldo osvaldo@example.test', 'O cliente comprou um celular A5420 ontem', 'Processo 5000307-90.2026.8.21.0001', 'falar com o perito Osvaldo'
  ]) assertHidden([[`Senhas: pardal\n${line}`, `Senhas: [oculto]\n${line}`]]);
  await assertCases([['Senhas: pardal\nOsvaldo / Rubro@77\nBradesco: 4821', ['rubro', '4821'], ['osvaldo', 'bradesco']], ['Senhas: pardal\nOsvaldo comprou 1500 cotas', [], ['1500']]]);
});

test('OBS-03: seta ou traço no fim da linha anuncia a senha que vem embaixo', async () => {
  assertHidden([
    ['Senhas \u2192\npardal\n- rubro\ngov.br: Rubro@77', 'Senhas \u2192\n[oculto]\n- [oculto]\ngov.br: [oculto]'],
    ['Senhas -\npardal\n- rubro', 'Senhas -\n[oculto]\n- [oculto]'],
    ['Senhas >>\n1. pardal\n2. rubro', 'Senhas >>\n1. [oculto]\n2. [oculto]'],
    ['Senhas INSS –\n\npardal', 'Senhas INSS –\n\n[oculto]'],
    ['Login/Senha \u2192\nmaria / Rubro@77', 'Login/Senha \u2192\n[oculto] / [oculto]'],
    ['Senha \u2192\nRubro@77', 'Senha \u2192\n[oculto]'],
    ['Senha INSS -\r\n- pardal', 'Senha INSS -\r\n- [oculto]'],
    ['Esqueci as senhas -\nAbc123', 'Esqueci as senhas -\n[oculto]']
  ]);
  assertVisible([
    'Senhas -\nligar para o cliente', 'Senha \u2192\ncódigo por SMS', 'Troca de senha -\nO banco falhou', 'Bloqueio de senhas -\nresponsabilidade do banco', 'Redefinir a senha -\nBenedito ligou ontem', 'a senha-\nmestra', 'Senhas -\n\n\npardal'
  ]);
  await assertCases([['Senhas \u2192\npardal\ngov.br: Rubro@77', ['pardal', 'rubro'], ['gov.br']]]);
});

test('OBS-03: ocultar de novo pode tirar mais uma palavra, mas não traz senha de volta; a busca oculta uma vez só', async () => {
  // O nome antes de "[oculto]" pode ser uma senha de letras: na dúvida, some. Está declarado na especificação.
  assert.equal(hideSecrets('Senha \u2192 a) Bradesco Rubro@77'), 'Senha \u2192 a) Bradesco [oculto]');
  assert.equal(hideSecrets('Senha \u2192 a) Bradesco [oculto]'), 'Senha \u2192 a) [oculto]');
  const labels = ['Senha \u2192 ', 'Senha: ', 'Senhas: ', 'Senhas -\n', 'Lista de senhas: 1000-1500, '];
  const items = ['', '1. ', 'a) ', 'Osvaldo ', 'gov.br: ', '(portal) '];
  const secrets = ['Rubro@77', 'Abc123', 'ab#cd'];
  for (const label of labels) for (const item of items) for (const first of secrets) for (const second of secrets.filter(secret => secret !== first)) {
    const once = hideSecrets(`${label}${item}${first}\nOsvaldo / ${second}`);
    const twice = hideSecrets(once);
    for (const secret of [first, second]) assert.ok(!twice.includes(secret) || once.includes(secret), once);
    assert.ok(!once.includes(first), once);
  }
  // Cada campo passa por uma chamada, no texto original.
  const source = await readFile(new URL('../lib/search-index.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/\bhideSecrets\(/g).length, 2);
});

test('OBS-01: o índice em memória é refeito com as regras novas', () => assert.ok(SEARCH_INDEX_VERSION >= 17));
