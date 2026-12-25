/**
 * Rodada 39B-R10 — REV39B-R9-BLK-01: a senha anotada na mesma linha de um telefone com DDD fica oculta, e o telefone
 * sozinho na linha continua localizável. OBS-01: frase que imita etapa de roteiro e senha depois do item na mesma linha
 * ficam ocultas; intervalo de senhas de fila e valor corrigido até ontem ou até esta data continuam localizáveis.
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
const PHONE = '(51) 99999-8888';

test('BLK-01: na lista de senhas, a linha com telefone e DDD não mostra a senha', async () => {
  assertHidden([
    [`Senhas:\nINSS: pardal77\ngov.br: Abc123, celular ${PHONE}`, `Senhas:\nINSS: [oculto]\ngov.br: [oculto], celular ${PHONE}`],
    [`Senhas:\npardal\n1. Abc123 ${PHONE}`, 'Senhas:\n[oculto]\n1. [oculto]'],
    [`Senhas:\npardal\nGmail: Rubro@77 cel ${PHONE}`, 'Senhas:\n[oculto]\nGmail: [oculto]'],
    [`Senhas:\npardal\nBradesco: 4821 ${PHONE}`, `Senhas:\n[oculto]\nBradesco: [oculto] ${PHONE}`],
    [`Login/Senha:\nmaria / abc123\nosvaldo / Rubro@77 ${PHONE}`, `Login/Senha:\n[oculto] / [oculto]\nosvaldo / [oculto] ${PHONE}`]
  ]);
  await assertCases([
    [`Senhas:\nINSS: pardal77\ngov.br: Abc123, celular ${PHONE}`, ['pardal77', 'abc123'], ['celular', '99999-8888']],
    [`Senhas:\npardal\n1. Abc123 ${PHONE}`, ['pardal', 'abc123'], ['senhas']],
    [`Senhas:\npardal\nBradesco: 4821 ${PHONE}`, ['4821'], ['bradesco', '99999-8888']]
  ]);
});

test('BLK-01: o lugar do telefone na linha, o nome dele e o começo da lista não mudam o resultado', () => assertHidden([
  [`Senhas:\npardal\n${PHONE} - Abc123`, 'Senhas:\n[oculto]\n(51) [oculto] - [oculto]'],
  [`Senhas:\npardal\n${PHONE} Abc123`, 'Senhas:\n[oculto]\n(51) [oculto]'],
  [`Senhas:\npardal\nAbc123, ${PHONE}, 4821`, `Senhas:\n[oculto]\n[oculto], ${PHONE}, [oculto]`],
  [`Senhas:\npardal\ngov.br: cavalo azul ${PHONE}`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  [`Senhas:\npardal\ngov.br: "cavalo azul" ${PHONE}`, `Senhas:\n[oculto]\ngov.br: [oculto] ${PHONE}`],
  [`Senhas são as seguintes\npardal\ngov.br: Abc123 ${PHONE}`, 'Senhas são as seguintes\n[oculto]\ngov.br: [oculto]'],
  // "fone" e "telefone" também anunciam número que não é senha: não valem para a senha escrita antes deles.
  [`Senhas:\npardal\ngov.br: Abc123 fone ${PHONE}`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  [`Senhas:\npardal\ngov.br: 482133 telefone ${PHONE}`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  [`Senhas:\npardal\nAbc123 tel. ${PHONE}`, `Senhas:\n[oculto]\n[oculto] tel. ${PHONE}`],
  ['Senhas:\npardal\ngov.br: Abc123 telefone 4004-0001', 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  // A primeira senha na mesma linha do rótulo.
  [`Senhas: pardal\ngov.br: Abc123, celular ${PHONE}`, `Senhas: [oculto]\ngov.br: [oculto], celular ${PHONE}`],
  [`Senhas: pardal\n2. Abc123 ${PHONE}`, 'Senhas: [oculto]\n2. [oculto]'],
  [`Senhas: pardal\nrubro77 ${PHONE}\n1. ligar para Osvaldo ${PHONE}`, `Senhas: [oculto]\n[oculto] ${PHONE}\n1. ligar para Osvaldo ${PHONE}`]
]));

test('BLK-01: a linha que só tem telefone continua localizável e não encerra a lista', async () => {
  for (const line of [
    '(51) 3333-4444', `${PHONE} (51) 3333-4444`, `${PHONE} / (51) 3333-4444`, `1. ${PHONE}`, `1. telefone ${PHONE}`, `WhatsApp: ${PHONE}`, `Telefone do Osvaldo: ${PHONE}`,
    `Osvaldo ${PHONE}`, `${PHONE} Osvaldo`, `1. ligar para Osvaldo ${PHONE}`, `gov.br: protocolo 123456, fone ${PHONE}`
  ]) assertHidden([[`Senhas:\npardal\n${line}\n- rubro`, `Senhas:\n[oculto]\n${line}\n- [oculto]`]]);
  assertHidden([[`Senhas: pardal; ${PHONE}`, `Senhas: [oculto]; ${PHONE}`]]);
  assertVisible([`Contatos:\nOsvaldo: ${PHONE}\nBradesco: 4004-0001`]);
  await assertCases([
    ['Senhas:\npardal\n(51) 3333-4444\n- rubro', ['pardal', 'rubro'], ['3333-4444']],
    ['Senhas: pardal; WhatsApp do cliente (51) 99999-8888', ['pardal'], ['whatsapp', '99999-8888']]
  ]);
});

test('BLK-01: pela rota real, o titular localiza o telefone e não vê a senha que o estagiário anotou ao lado', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const { state, revision } = await (await fetch(`${server.baseUrl}/api/state`, { headers: intern })).json();
    const text = `Senhas:\nINSS: pardal77\ngov.br: Rubro#2026, celular ${PHONE}`;
    const task = { id: 'acessos', title: 'Acessos do cliente', notes: text, description: text };
    const saved = await postJson(`${server.baseUrl}/api/state`, { state: { ...state, tasks: [...(state?.tasks || []), task] }, revision }, intern);
    assert.equal(saved.status, 200, await saved.text());
    const search = async query => {
      const response = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent(query)}`, { headers: owner });
      assert.equal(response.status, 200);
      return (await response.json()).results;
    };
    for (const secret of ['Rubro#2026', 'rubro', 'pardal77']) assert.deepEqual(await search(secret), [], secret);
    for (const query of ['99999-8888', 'celular', 'Acessos do cliente']) {
      const results = await search(query);
      assert.deepEqual(results.map(item => item.id), ['acessos'], query);
      assert.doesNotMatch(JSON.stringify(results), /rubro|2026|pardal/i);
    }
    assert.match(JSON.stringify(await search('99999-8888')), /gov\.br: \[oculto\], celular \(51\) 99999-8888/);
  } finally {
    await server.stop();
  }
});

test('OBS-01: depois de traço ou seta, só a etapa conhecida é de roteiro; o resto pode ser a senha', () => {
  assertHidden([
    ['Senha - acesso de cavalo azul', 'Senha - [oculto]'],
    ['Senha - confirmação por pardal', 'Senha - [oculto]'],
    ['Senha - validação de cavalo azul', 'Senha - [oculto]'],
    ['Senha - código enviado por pardal', 'Senha - [oculto]'],
    ['Senha \u2192 código do Benedito', 'Senha \u2192 [oculto]'],
    ['Senha -> acesso de cavalo azul', 'Senha -> [oculto]'],
    ['Senha - acesso de Abc123', 'Senha - [oculto]'],
    ['Senha - código do portal Abc123', 'Senha - [oculto]']
  ]);
  assertVisible([
    'Senha - confirmação por SMS', 'Senha - código enviado por e-mail', 'Senha - código enviado ao cliente', 'Senha - código recebido no celular', 'Senha - login no portal', 'Senha - acesso ao sistema',
    'Senha - acesso de terceiros', 'Senha - validação em duas etapas', 'Senha - confirmação de identidade', 'Senha - validação por meio do aplicativo', 'Senha - token',
    'Fluxo: senha \u2192 código por SMS \u2192 acesso', 'Senha \u2192 autenticação por biometria', 'Passo 1: senha - passo 2: token'
  ]);
});

test('OBS-01: texto jurídico comum depois de traço continua localizável', () => assertVisible([
  'Fraude bancária e senha - acesso indevido por terceiros', 'Fornecimento da senha - responsabilidade do banco', 'Golpe com senha bancária - dever de segurança', 'Tema 466 e uso de senha - fortuito interno',
  'Redefinir senha - ligar para o cliente', 'Senha - obrigatória para o acesso', 'Senha bancária - responsabilidade objetiva', 'Vazamento de senhas - dano moral presumido'
]));

test('OBS-01: o número do item e o nome do acesso na mesma linha não são a senha', () => {
  assertHidden([
    ['Senha --> 1. Abc123', 'Senha --> 1. [oculto]'],
    ['Senha >> INSS - Abc123', 'Senha >> INSS - [oculto]'],
    ['Senha -> 1. Abc123', 'Senha -> 1. [oculto]'],
    ['Senha: 1. Abc123', 'Senha: 1. [oculto]'],
    ['Senha: eproc - Abc123', 'Senha: eproc - [oculto]'],
    ['Senha: 1. 482133', 'Senha: 1. [oculto]'],
    ['Senha: 1. 482133, falar com Osvaldo', 'Senha: 1. [oculto], falar com Osvaldo'],
    ['Senha bancária: 1. Abc123', 'Senha bancária: 1. [oculto]'],
    ['token -> INSS - Abc123 do Osvaldo', 'token -> INSS - [oculto] do Osvaldo'],
    // Depois de seta, também a senha só de letras.
    ['Senha --> 1. pardal', 'Senha --> 1. [oculto]'],
    ['Senha >> INSS - cavalo azul', 'Senha >> INSS - [oculto]'],
    // E a que vem depois do nome de quem acessa.
    ['Senha >> INSS / Abc123', 'Senha >> [oculto] / [oculto]'],
    ['Senha --> 2) Osvaldo Abc123 rubro77, falar com o perito', 'Senha --> [oculto]) Osvaldo [oculto], falar com o perito']
  ]);
  // O item que traz texto não some.
  for (const [text, kept] of [
    ['Senha: a) responsabilidade do banco; b) dano moral', 'responsabilidade do banco; b) dano moral'], ['Senha: 1. trocar a cada mês', 'trocar a cada mês'], ['Senha: 1. 1234 clientes lesados', '1234 clientes lesados'],
    ['Senha \u2192 1. informar CPF', 'informar CPF'], ['Senha \u2192 2. token', 'token']
  ]) assert.ok(hideSecrets(text).endsWith(kept), hideSecrets(text));
});

test('OBS-01: o intervalo redondo é de senhas de fila; o par que não é redondo pode ser de senhas', () => {
  assertVisible([
    'Senhas disponíveis: 1000-1500', 'Senhas do dia: 1000-1500', 'Lista de senhas: 1000-1500', 'Senhas disponíveis: 1001-1500 no balcão', 'Senhas do dia: 1000-1500 por dia', 'Senhas do dia: 1-80',
    'Senhas do dia: 1000-1500, distribuídas pela manhã', 'Senhas de hoje: 1000-1500', 'Senhas para atendimento: 1000-1500'
  ]);
  assertHidden([
    ['Senhas disponíveis: 1234-5678', 'Senhas disponíveis: [oculto]'],
    ['Senhas do dia: 1234-5678', 'Senhas do dia: [oculto]'],
    ['Lista de senhas: 1234-5678', 'Lista de senhas: [oculto]'],
    ['Senhas do dia: 1500-1000', 'Senhas do dia: [oculto]'],
    ['Senhas do dia: pardal', 'Senhas do dia: [oculto]'],
    ['Senhas do dia: 1000-1500, Abc123', 'Senhas do dia: 1000-1500, [oculto]'],
    ['Senhas do dia: 1000-1500\nAbc123\n- rubro77', 'Senhas do dia: 1000-1500\n[oculto]\n- [oculto]'],
    ['Senhas do dia:\n1000-1500\nOsvaldo: Abc123\n1. rubro77 do balcão', 'Senhas do dia:\n1000-1500\nOsvaldo: [oculto]\n1. [oculto]'],
    ['Lista de senhas: 1000-1500\n1. Abc123 (51) 99999-8888', 'Lista de senhas: 1000-1500\n1. [oculto]'],
    ['Senhas disponíveis: 1000-1500\nfalar com Osvaldo', 'Senhas disponíveis: 1000-1500\nfalar com Osvaldo'],
    // Sem palavra de fila, o par é de senhas, ainda que redondo.
    ['Senhas: 1000-1500', 'Senhas: [oculto]'],
    ['Senhas INSS: 1000-1500', 'Senhas INSS: [oculto]'],
    ['Senha do dia: 1000-1500', 'Senha do dia: [oculto]']
  ]);
});

test('OBS-01: valor atualizado até ontem ou até esta data é quantia; a senha atualizada, não', () => {
  assertVisible([
    'Senha bancária: 1234 atualizado até ontem', 'Senha bancária: 1234 atualizado até anteontem', 'Senha bancária: 1234 atualizado até esta data', 'Senha bancária: 1234 atualizado até essa data', 'Senha bancária: 1234 atualizado até este mês',
    'Senha bancária: 1234 atualizado até hoje', 'Senha bancária: 1234 atualizado até a data do pagamento', 'Senha bancária: 1234 atualizado até o dia do depósito'
  ]);
  assertHidden([
    ['Senha Nubank: 4821 atualizada até dezembro', 'Senha Nubank: [oculto]'],
    ['Senha Nubank: 4821 atualizada até ontem', 'Senha Nubank: [oculto]'],
    ['Senha Nubank: 4821 atualizada até esta data', 'Senha Nubank: [oculto]'],
    ['PIN Nubank: 4821 atualizado até ontem', 'PIN Nubank: [oculto]'],
    ['Senha INSS: 4821 atualizado até esta data', 'Senha INSS: [oculto]'],
    ['Senha bancária: 1234-5678 atualizado até ontem', 'Senha bancária: [oculto]']
  ]);
});

test('OBS-01: depois de "a senha é a seguinte -", a frase inteira some, e a especificação declara isso', async () => {
  assertHidden([
    ['A senha é a seguinte - pardal', 'A senha é a seguinte - [oculto]'],
    ['A senha é a seguinte - cavalo azul', 'A senha é a seguinte - [oculto]'],
    ['A senha é a seguinte - O réu sustenta que o banco falhou no dever de segurança', 'A senha é a seguinte - [oculto]'],
    ['A senha é a seguinte verificação', 'A senha é a seguinte [oculto]']
  ]);
  const spec = await readFile(new URL('../specs/full-text-search.md', import.meta.url), 'utf8');
  assert.match(spec, /pode ser ocultado sem ser segredo a frase inteira depois de “a senha é a seguinte -”[^\n]*“verificação”, “dificuldade”, “chave”/);
});

test('BLK-01 e OBS-01: o índice em memória é refeito com as regras novas', () => assert.ok(SEARCH_INDEX_VERSION >= 16));
