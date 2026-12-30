/**
 * Rodada 39B-R6 — REV39B-R5-OBS-01, OBS-02 e OBS-03: a busca volta a ocultar "senha é: …", a senha de números com
 * anotação ao lado, a lista numerada desde a primeira linha, o plural que entrega senhas, dois acessos juntos e a
 * senha escrita depois do CPF. O texto jurídico comum continua localizável.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { hideSecrets } from '../lib/search-secrets.mjs';
import { assertCases } from './search-secrets-cases.mjs';

test('OBS-01: depois de "senha é:" qualquer valor fica oculto', () => assertCases([
  ['Senha é: pardal', ['pardal'], ['senha']],
  ['A senha é: rubro negro', ['rubro', 'negro'], ['senha']],
  ['Senha INSS é: pardal', ['pardal'], ['inss']],
  ['Senha eh: pardal', ['pardal'], ['senha']],
  ['Senha e\u0301: pardal', ['pardal'], ['senha']],
  ['Senha é é: pardal', ['pardal'], ['senha']],
  ['As senhas são: pardal, a1b2c', ['pardal', 'a1b2c'], ['senhas']],
  ['Senha do portal é: pardal; perito Osvaldo', ['pardal'], ['portal', 'osvaldo']]
]));

test('OBS-01: nome que não é acesso continua sendo o assunto do texto', () => assertCases([
  ['Senha bancária é: responsabilidade do Banco Azul', [], ['responsabilidade', 'banco azul']],
  ['Senha bancária: fraude contra Leopoldina', [], ['fraude', 'leopoldina']],
  ['A senha é pessoal e intransferível', [], ['pessoal', 'intransferível']],
  ['As senhas são pessoais, conforme Osvaldo', [], ['pessoais', 'osvaldo']],
  ['transações com senha pessoal REsp 1633785/SP', [], ['1633785/sp']],
  ['Senha São Paulo: atendimento com Osvaldo', [], ['são paulo', 'osvaldo']],
  ['Senha é: ligar para Leopoldina', [], ['ligar', 'leopoldina']]
]));

test('OBS-02: senha de números com anotação ao lado fica oculta', () => assertCases([
  ['Senha banco: 1234 (Benedito)', ['1234'], ['banco']],
  ['Senha Nubank: 4821 atualizada hoje', ['4821'], ['nubank']],
  ['Senha cartão: 1234 5678', ['1234', '5678'], ['cartão']],
  ['Senha INSS Benedito: 010180 ok', ['010180'], ['inss', 'benedito']],
  ['Senha Nubank - 4821 nova', ['4821'], ['nubank']],
  ['Senha banco: 1234 5678 (conta conjunta)', ['1234', '5678'], ['banco']],
  ['Senha banco: 4821 desde março; perito Osvaldo', ['4821'], ['osvaldo']]
]));

test('OBS-02: quantidade, ano e número de documento depois de outra palavra continuam', () => assertCases([
  ['Senha bancária: 1234 clientes lesados', [], ['1234', 'lesados']],
  ['Senha bancária: 4821 novas ações', [], ['4821', 'ações']],
  ['Senha bancária: 1234 atualizadas pelo banco', [], ['1234', 'atualizadas']],
  ['Senha bancária: 2024 atualizada', [], ['2024']],
  ['Senha processo: 5001234 atualizada', [], ['5001234']],
  ['Senha protocolo: 48217 (balcão)', [], ['48217', 'balcão']]
]));

test('OBS-03: lista numerada, com traço ou com o nome do acesso fica oculta desde a primeira linha', () => assertCases([
  ['Senhas:\n1. pardal\n2. rubro\n3) cavalo azul', ['pardal', 'rubro', 'cavalo', 'azul'], ['senhas']],
  ['Senhas:\neproc - pardal\ngov.br - rubro negro\nPerito Osvaldo', ['pardal', 'rubro', 'negro'], ['eproc', 'gov.br', 'osvaldo']],
  ['Senhas:\n- eproc - pardal\n- INSS: cavalo', ['pardal', 'cavalo'], ['eproc', 'inss']],
  ['Senhas do cliente:\n1) eproc: pardal\n2) gov.br: rubro negro', ['pardal', 'rubro'], ['eproc', 'gov.br']],
  ['Senhas:\n- pardal\n- rubro', ['pardal', 'rubro'], ['senhas']],
  ['Senhas:\nINSS pardal\nportal', ['pardal'], ['inss', 'portal']],
  ['Senhas: eproc - pardal', ['pardal'], ['eproc']],
  ['Senhas:\nmaster\npardal', ['master', 'pardal'], ['senhas']],
  ['Senhas:\n1. Abc123\n2. ligar para Osvaldo', ['abc123'], ['ligar', 'osvaldo']],
  ['Senhas:\n1. ligar para Osvaldo', [], ['ligar', 'osvaldo']],
  ['Senhas:\n1. 5001234-56.2024.4.04.7100', [], ['5001234-56.2024.4.04.7100']]
]));

test('OBS-03: o plural que entrega senhas é ocultado, e o plural como assunto não', () => assertCases([
  ['Seguem as senhas: pardal', ['pardal'], ['seguem']],
  ['Seguem abaixo as senhas:\npardal\nrubro\n\nPerito Osvaldo', ['pardal', 'rubro'], ['osvaldo']],
  ['Estas são as senhas: pardal', ['pardal'], ['estas']],
  ['Logins e senhas: maria / pardal', ['maria', 'pardal'], ['logins']],
  ['Seguem os logins e senhas: maria / pardal', ['maria', 'pardal'], ['logins']],
  ['Usuários e senhas:\nmaria\nAbc123', ['maria', 'abc123'], ['usuários']],
  ['Segue senha INSS: pardal', ['pardal'], ['inss']],
  ['Seguem as senhas: ligar para Benedito', [], ['ligar', 'benedito']],
  ['Compartilhamento de senhas: dever de guarda do correntista', [], ['guarda', 'correntista']],
  ['Compartilhamento de logins e senhas: dever de guarda', [], ['dever', 'guarda']],
  ['O cliente forneceu as senhas: culpa exclusiva', [], ['culpa', 'exclusiva']],
  ['Seguem julgados sobre senhas: golpe do motoboy', [], ['motoboy']]
]));

test('OBS-03: dois acessos juntos e a senha escrita depois do CPF ficam ocultos', () => assertCases([
  ['Senha INSS e gov.br: pardal', ['pardal'], ['inss', 'gov.br']],
  ['Senha eproc/PJe: pardal', ['pardal'], ['eproc/pje']],
  ['Senha Meu INSS e gov.br: rubro negro', ['rubro', 'negro'], ['meu inss']],
  ['Senha eproc, PJe e INSS - pardal', ['pardal'], ['eproc', 'pje', 'inss']],
  ['CPF 000.000.000-00 senha gov.br: pardal', ['pardal'], ['000.000.000-00', 'gov.br']],
  ['Cliente Teste, CPF: 000.000.000-00 e senha INSS: rubro negro', ['rubro', 'negro'], ['cliente teste', '000.000.000-00']],
  ['cliente@example.test senha Gmail: pardal', ['pardal'], ['cliente@example.test']],
  ['Login: maria senha eproc: pardal', ['pardal'], ['eproc']],
  ['Falta senha INSS e gov.br: Benedito ficou de mandar', [], ['benedito', 'mandar']],
  ['Tema: senha INSS e gov.br: fraude contra Leopoldina', [], ['fraude', 'leopoldina']],
  ['Senha bancária/cartão: fraude contra Leopoldina', [], ['fraude', 'leopoldina']],
  ['Tema 1061 senha INSS: fraude contra Leopoldina', [], ['fraude', 'leopoldina']],
  ['processo 5001234-56.2024.4.04.7100 senha INSS: fraude', [], ['5001234-56.2024.4.04.7100', 'fraude']],
  ['usuário lesado senha INSS: fraude contra Leopoldina', [], ['fraude', 'leopoldina']]
]));

test('o rótulo do item continua no texto, e ocultar de novo não muda nada', () => {
  for (const [text, expected] of [
    ['Senhas:\n1. pardal\n2. rubro', 'Senhas:\n1. [oculto]\n2. [oculto]'],
    ['Senhas:\neproc - pardal\ngov.br - rubro', 'Senhas:\neproc - [oculto]\ngov.br - [oculto]'],
    ['Senhas:\n- pardal\n- rubro', 'Senhas:\n- [oculto]\n- [oculto]'],
    ['Senha INSS e gov.br: pardal; fim', 'Senha INSS e gov.br: [oculto]; fim'],
    ['Senha é: pardal', 'Senha é: [oculto]']
  ]) {
    assert.equal(hideSecrets(text), expected);
    assert.equal(hideSecrets(expected), expected);
  }
});
