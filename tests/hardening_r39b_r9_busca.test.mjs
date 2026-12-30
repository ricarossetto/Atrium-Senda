/**
 * Rodada 39B-R9 — REV39B-R8-OBS-01 e OBS-02: telefone e intervalo com traço, valor corrigido, "a seguinte questão" e
 * passo de um roteiro continuam localizáveis; o par de números que é senha, as marcas de lista novas e a senha na linha
 * de baixo do anúncio ficam ocultos.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SEARCH_INDEX_VERSION } from '../lib/search-index.mjs';
import { hideSecrets } from '../lib/search-secrets.mjs';
import { assertCases } from './search-secrets-cases.mjs';

/** Confere o texto mascarado, e que ocultar de novo não muda nada. */
function assertHidden(cases) {
  for (const [text, expected] of cases) {
    assert.equal(hideSecrets(text), expected, text);
    assert.equal(hideSecrets(expected), expected, `de novo: ${expected}`);
  }
}
const assertVisible = texts => assertHidden(texts.map(text => [text, text]));

test('OBS-01: telefone com traço na lista de senhas continua localizável, e a senha, não', async () => {
  await assertCases([
    ['Senhas: pardal; WhatsApp do cliente (51) 99999-8888', ['pardal'], ['whatsapp', '99999-8888']],
    ['Login/Senha: maria / abc123, telefone (51) 3333-4444 falar com Osvaldo', ['maria', 'abc123'], ['3333-4444', 'osvaldo']],
    ['Senhas de acesso: pedir ao suporte, fone 4004-0001', [], ['suporte', '4004-0001']]
  ]);
  assertHidden([
    ['Senhas: pardal; (51) 99999-8888', 'Senhas: [oculto]; (51) 99999-8888'],
    ['Senhas: pardal; 51 99999-8888', 'Senhas: [oculto]; 51 99999-8888'],
    ['Senhas: pardal; telefone - 4004-0001', 'Senhas: [oculto]; telefone - 4004-0001'],
    ['Senhas: pardal, fones 4004-0001 / 4004-0002; rubro, 1234-5678', 'Senhas: [oculto], fones 4004-0001 / 4004-0002; rubro, [oculto]'],
    ['Senhas:\npardal\n(51) 3333-4444\n- rubro', 'Senhas:\n[oculto]\n(51) 3333-4444\n- [oculto]'],
    ['Senhas:\n1. pardal\n2. rubro, fone 4004-0001', 'Senhas:\n1. [oculto]\n2. [oculto], fone 4004-0001']
  ]);
});

test('OBS-01: intervalo de senhas de atendimento continua localizável', () => assertVisible([
  'Senhas emitidas: 1000-1500', 'Senhas emitidas: 1000-1500 por dia', 'Distribuição de senhas: 1000-1500 por dia', 'Distribuição de senhas: 1000-1500',
  'Senhas distribuídas no fórum: 1000-1500', 'Fila de senhas: 1000-1500', 'Senhas bancárias: 1234-5678 ações'
]));

test('OBS-01: o par de números que é senha continua oculto', () => assertHidden([
  ['Senha banco: 1234-5678', 'Senha banco: [oculto]'],
  ['Senha banco: 1234/5678', 'Senha banco: [oculto]'],
  ['Senhas banco: 1234-5678', 'Senhas banco: [oculto]'],
  ['Senhas: pardal, 1234-5678', 'Senhas: [oculto], [oculto]'],
  ['Senhas: 1234-5678, 8765-4321', 'Senhas: [oculto], [oculto]'],
  ['Senhas: pardal, 1234-5678 (Benedito)', 'Senhas: [oculto], [oculto]'],
  ['Senhas: pardal, 1234-5678 e 8765-4321', 'Senhas: [oculto], [oculto]'],
  ['Senhas: pardal, eproc 1234-5678', 'Senhas: [oculto], [oculto]'],
  ['O cliente informou as senhas: 1234-5678', 'O cliente informou as senhas: [oculto]'],
  ['Login/Senha: 1234-5678 / 8765-4321', 'Login/Senha: [oculto] / [oculto]'],
  // Só o plural é senha de fila: a emitida no singular pode ser a do acesso.
  ['Emissão de senha banco: 1234-5678', 'Emissão de senha banco: [oculto]']
]));

test('OBS-02: valor corrigido até hoje, até a data ou até o pagamento é quantia; a senha atualizada, não', () => {
  assertVisible([
    'Senha bancária: 1234 atualizado até hoje', 'Senha bancária: 1234 atualizado até a data do pagamento', 'Senha bancária: 1234 atualizado até o efetivo pagamento',
    'Senha bancária: 1234 atualizada até a data do pagamento', 'Senha bancária: 1234 atualizado até a presente data', 'Senha bancária: 1234 atualizado até o dia do depósito'
  ]);
  assertHidden([
    ['Senha Nubank: 4821 atualizada até dezembro', 'Senha Nubank: [oculto]'],
    ['Senha Nubank: 4821 atualizada até hoje', 'Senha Nubank: [oculto]'],
    ['PIN Nubank: 4821 atualizado até dezembro', 'PIN Nubank: [oculto]'],
    ['PIN Nubank: 4821 atualizado até hoje', 'PIN Nubank: [oculto]'],
    ['Senha INSS: 4821 atualizado até hoje', 'Senha INSS: [oculto]']
  ]);
});

test('OBS-02: a palavra que completa "a seguinte" é da frase; as outras são a senha', () => {
  assertVisible([
    'a senha é a seguinte questão', 'a senha é a seguinte prova', 'A senha é a seguinte barreira.', 'Senhas são as seguintes provas', 'A senha é o seguinte ponto',
    'A senha é a seguinte\nquestão', 'A senha é a seguinte\netapa do processo', 'Senhas são as seguintes\nobrigações do correntista'
  ]);
  assertHidden([
    ['Senha é a seguinte pardal', 'Senha é a seguinte [oculto]'],
    ['A senha é a seguinte: pardal', 'A senha é a seguinte: [oculto]'],
    ['A senha é a seguinte: questão', 'A senha é a seguinte: [oculto]'],
    ['A senha é a seguinte - prova', 'A senha é a seguinte - [oculto]'],
    ['A senha é a seguinte prova123', 'A senha é a seguinte [oculto]']
  ]);
});

test('OBS-02: o passo seguinte de um roteiro não é a senha', () => {
  assertVisible([
    'Passo 1: senha \u2192 passo 2: token', 'Passo 1: senha -> passo 2: token', 'Passo 1: senha - passo 2: token', 'Passo 1: senhas \u2192 passo 2: token', 'Passo 1: senhas -> passo 2: token',
    'Fluxo: senha \u2192 código por SMS \u2192 acesso', 'Senha INSS \u2192 etapa 2: biometria', 'Passo 1: senha >> passo 2: token'
  ]);
  assertHidden([
    ['senha \u2192 pardal', 'senha \u2192 [oculto]'],
    ['Passo 1: senha -> Abc123', 'Passo 1: senha -> [oculto]'],
    ['Senha -> token Abc123', 'Senha -> [oculto]'],
    ['Senha - acesso pardal', 'Senha - [oculto]'],
    ['Senha: passo 2', 'Senha: [oculto]']
  ]);
});

test('OBS-02: as marcas de lista novas não são a senha, e toda linha é ocultada', () => {
  for (const marker of ['>>', '-->', '==>', '\u21d2', '~', '\u2605', '#', '#2', '#2.', '{2}', '{b}']) {
    assertHidden([
      [`Senhas:\npardal\n${marker} rubro`, `Senhas:\n[oculto]\n${marker} [oculto]`],
      [`Senhas:\n${marker} pardal\n${marker} rubro`, `Senhas:\n${marker} [oculto]\n${marker} [oculto]`],
      [`Senha Nubank:\n${marker} Abc123`, `Senha Nubank:\n${marker} [oculto]`]
    ]);
  }
  assertHidden([
    ['Senhas:\n1 - pardal\n#2 rubro negro\n{3} cavalo azul', 'Senhas:\n1 - [oculto]\n#2 [oculto]\n{3} [oculto]'],
    ['Senhas:\neproc --> pardal\ngov.br >> rubro negro', 'Senhas:\neproc --> [oculto]\ngov.br >> [oculto]'],
    ['Senhas:\n#Abc123\n~x1y2z3', 'Senhas:\n[oculto]\n[oculto]'],
    ['Senha --> pardal', 'Senha --> [oculto]'],
    ['Senha >> pardal', 'Senha >> [oculto]'],
    ['Senhas são as seguintes >> rubro negro', 'Senhas são as seguintes >> [oculto]'],
    ['Senhas:\npardal\n>> ligar para Osvaldo', 'Senhas:\n[oculto]\n>> ligar para Osvaldo']
  ]);
  // Item vazio não encerra a lista.
  assertHidden([
    ['Senhas:\n-\n- pardal', 'Senhas:\n-\n- [oculto]'],
    ['Senhas: -\n2. Abc123', 'Senhas: -\n2. [oculto]'],
    ['Senhas:\npardal\n-\n- rubro', 'Senhas:\n[oculto]\n-\n- [oculto]']
  ]);
  assertVisible(['Senha:\n-', 'Senhas:\n>>', 'Pedidos:\n>> gratuidade\n#2 senha bancária: fraude']);
});

test('OBS-02: a senha na linha de baixo de "a seguinte", com ou sem traço, fica oculta', () => assertHidden([
  ['A senha é a seguinte\npardal', 'A senha é a seguinte\n[oculto]'],
  ['A senha é a seguinte\n\npardal', 'A senha é a seguinte\n\n[oculto]'],
  ['A senha é a seguinte\r\npardal', 'A senha é a seguinte\r\n[oculto]'],
  ['A senha é a seguinte\n- pardal', 'A senha é a seguinte\n- [oculto]'],
  ['A senha será a seguinte\npardal\nPerito Osvaldo', 'A senha será a seguinte\n[oculto]\nPerito Osvaldo'],
  ['A senha é a seguinte\nAbc123 do Osvaldo', 'A senha é a seguinte\n[oculto] do Osvaldo'],
  ['A senha é a seguinte -\ncavalo azul', 'A senha é a seguinte -\n[oculto]'],
  ['Senha é a seguinte \u2192\npardal', 'Senha é a seguinte \u2192\n[oculto]'],
  ['Senhas são as seguintes -\npardal\nrubro', 'Senhas são as seguintes -\n[oculto]\n[oculto]'],
  ['Senhas são as seguintes\npardal\nrubro', 'Senhas são as seguintes\n[oculto]\n[oculto]'],
  ['Senhas são as seguintes\n1. cavalo azul\n2. rubro negro', 'Senhas são as seguintes\n1. [oculto]\n2. [oculto]'],
  ['Senhas são as seguintes\neproc: pardal\ngov.br: rubro', 'Senhas são as seguintes\neproc: [oculto]\ngov.br: [oculto]'],
  ['Senhas são as seguintes -\nligar para Osvaldo', 'Senhas são as seguintes -\nligar para Osvaldo'],
  ['As regras das senhas são as seguintes\n1. troca periódica', 'As regras das senhas são as seguintes\n1. troca periódica'],
  ['A senha é a seguinte\n2024 foi o ano da fraude', 'A senha é a seguinte\n2024 foi o ano da fraude'],
  ['A senha é a seguinte - ', 'A senha é a seguinte - ']
]));

test('OBS-01 e OBS-02: o índice em memória é refeito com as regras novas', () => assert.ok(SEARCH_INDEX_VERSION >= 15));
