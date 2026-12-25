/**
 * Rodada 39B-R5 — REV39B-R4-OBS-02, OBS-03 e OBS-04: a busca deixa de ocultar texto jurídico comum perto de
 * "senha", oculta as formas de anotar que ainda apareciam e só reconhece providência com palavra de ligação.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { hideSecrets } from '../lib/search-secrets.mjs';
import { assertCases } from './search-secrets-cases.mjs';

test('OBS-02: os textos jurídicos apontados na revisão continuam localizáveis', () => assertCases([
  ['Ajuizar ação sobre senha bancária: fraude contra Leopoldina', [], ['fraude', 'leopoldina']],
  ['tema: senha bancária - responsabilidade do Banco Azul', [], ['responsabilidade', 'banco azul']],
  ['transações com senha pessoal REsp 1633785/SP', [], ['1633785/sp']],
  ['Senha processo: 5001234-56.2024.4.04.7100', [], ['5001234-56.2024.4.04.7100']],
  ['Token A3 validade: 12/03/2027', [], ['12/03/2027']],
  ['Falta senha INSS: Benedito ficou de mandar', [], ['benedito', 'mandar']]
]));

test('OBS-02: outros textos sobre senha, processo, julgado e data também continuam', () => assertCases([
  ['Senha eletrônica: validade jurídica da assinatura', [], ['jurídica', 'assinatura']],
  ['Senha cartão - compras contestadas por Leopoldina', [], ['contestadas', 'leopoldina']],
  ['Senhas bancárias: golpe do motoboy', [], ['motoboy']],
  ['Compartilhamento de senhas: dever de guarda do correntista', [], ['guarda', 'correntista']],
  ['Senha bancária: Tema 1061/STJ', [], ['1061/stj']],
  ['saques com senha CDC/2002 e REsp 1.633.785/SP', [], ['cdc/2002', '1.633.785/sp']],
  ['Senha bancária: 1234 clientes lesados', [], ['1234', 'lesados']],
  ['Senha do processo: 5001234-56.2024.4.04.7100', [], ['5001234-56.2024.4.04.7100']],
  ['Senha: 50012345620244047100', [], ['50012345620244047100']],
  ['Senha processo: 5001234', [], ['5001234']],
  ['Vencimento da senha: 12/03/2027', [], ['12/03/2027']],
  ['Validade do token: 12/03/2027', [], ['12/03/2027']],
  ['Token A3 validade: mar/2027', [], ['mar/2027']],
  ['Senha INSS - 12/03/2027', [], ['12/03/2027']],
  ['Senha OAB/RS 000000', [], ['000000']],
  ['Tema: senha INSS: fraude contra Leopoldina', [], ['leopoldina']]
]));

test('OBS-02: lugar conhecido, ou valor com cara de senha, continua oculto', () => assertCases([
  ['Senha Meu INSS: rubro negro', ['rubro', 'negro'], ['meu inss']],
  ['- Senha Gmail: pardal', ['pardal'], ['gmail']],
  ['Cliente Benedito, senha gov.br: pardal', ['pardal'], ['benedito', 'gov.br']],
  ['Senha certificado digital: pardal', ['pardal'], ['certificado digital']],
  ['PIN certificado A3: 1234', ['1234'], ['a3']],
  ['Token eproc: abc123', ['abc123'], ['eproc']],
  ['Falta senha INSS: Abc123', ['abc123'], ['falta', 'inss']],
  ['Senha bancária: Abc123', ['abc123'], ['bancária']],
  ['Senha processo: Abc123', ['abc123'], ['processo']],
  ['senha pessoal Abc123', ['abc123'], ['pessoal']],
  ['Senha cartório: a1b2', ['a1b2'], ['cartório']],
  ['Senha do cliente Benedito: pardal', ['pardal'], ['benedito']],
  ['Senha: 12/03/1980', ['12/03/1980'], ['senha']],
  ['Senha: 5001234-56.2024.4.04.7100 Abc123', ['abc123'], ['senha']]
]));

test('OBS-03: oito algarismos, chave de API e lugar com parênteses ficam ocultos', () => assertCases([
  ['Senha 12345678', ['12345678'], ['senha']],
  ['Senha do INSS 01011980', ['01011980'], ['inss']],
  ['Senha do Meu INSS 01011980', ['01011980'], ['meu inss']],
  ['chave de API: xyz123', ['xyz123'], ['chave de api']],
  ['Chave da API do Gemini: xyz123 para o cliente Topázio', ['xyz123'], ['gemini', 'topázio']],
  ['chave API = xyz123', ['xyz123'], ['chave api']],
  ['Senha do Meu INSS (cliente) - Abc123', ['abc123'], ['meu inss', 'cliente']],
  ['Senha do cliente (gov.br): pardal', ['pardal'], ['gov.br']],
  ['Senha (cliente) do Meu INSS: pardal', ['pardal'], ['meu inss']],
  ['Senha do Meu INSS (cliente) 01011980', ['01011980'], ['meu inss']],
  ['Chave de acesso da nota: 4321 0987', [], ['4321 0987']],
  ['Cliente sem senha, telefone 32215566', [], ['32215566']]
]));

test('OBS-03: na lista com uma senha por linha, todas ficam ocultas, e o texto seguinte continua', () => assertCases([
  ['Senhas:\nAbc123\nXyz789\npardal\n\nPerito Osvaldo', ['abc123', 'xyz789', 'pardal'], ['osvaldo']],
  ['Senhas:\r\nAbc123\r\nXyz789\r\nLigar para Osvaldo', ['abc123', 'xyz789'], ['ligar', 'osvaldo']],
  ['Senhas do cliente:\n- eproc: Abc123\n- gov.br: rubro negro\n- INSS 01011980\nPerito Osvaldo', ['abc123', 'rubro', '01011980'], ['gov.br', 'inss', 'osvaldo']],
  ['Senhas:\n1) Abc123\n2) Xyz789\nProcesso 5001234-56.2024.4.04.7100', ['abc123', 'xyz789'], ['5001234-56.2024.4.04.7100']],
  ['Senhas: Abc123\nXyz789\nProtocolo KLM98765 do INSS', ['abc123', 'xyz789'], ['klm98765', 'inss']],
  ['Login e senha:\nmaria\nAbc123\nPerito Osvaldo', ['maria', 'abc123'], ['osvaldo']],
  ['Senhas:\nAbc123\nSenha INSS: ligar para Benedito', ['abc123'], ['benedito']]
]));

test('OBS-04: sem palavra de ligação, a frase depois de "senha" é ocultada', () => assertCases([
  ['Senha: consulta azul 99', ['consulta', 'azul'], ['senha']],
  ['Senha: urgente a1b2', ['urgente', 'a1b2'], ['senha']],
  ['Senha do portal: buscar cavalo azul', ['buscar', 'cavalo'], ['portal']],
  ['password: criar mundo novo', ['criar', 'mundo'], ['password']],
  ['Senha - consulta azul 99', ['azul'], ['senha']],
  ['Login e senha: consulta azul', ['azul'], ['login']],
  ['Senha: ligar para Leopoldina e informar a1b2', ['a1b2'], ['senha']],
  ['Senha: enviar para cliente 01011980', ['01011980'], ['senha']]
]));

test('OBS-04: providência com palavra de ligação continua localizável', () => assertCases([
  ['Cliente esqueceu a senha do portal: ligar para Leopoldina', [], ['ligar', 'leopoldina']],
  ['Senha - reunião com Leopoldina', [], ['reunião', 'leopoldina']],
  ['Senha: ligar para 32215566', [], ['32215566']],
  ['Senha: consulta com Osvaldo às 14h30', [], ['osvaldo', '14h30']],
  ['Senha INSS: pedir ao cliente Benedito', [], ['benedito']],
  ['Senha eproc: aguardando cliente Benedito', [], ['benedito']],
  ['Senha: cliente não lembra', [], ['lembra']]
]));

test('ocultar de novo um texto já ocultado não muda nada, e lista longa não prende a indexação', () => {
  for (const text of ['Senhas:\nAbc123\n- gov.br: rubro negro\nligar', 'chave de API: xyz123 (ver)', 'Senha do Meu INSS (cliente) - Abc123', 'Senha INSS 01011980']) {
    const hidden = hideSecrets(text);
    assert.match(hidden, /\[oculto\]/);
    assert.equal(hideSecrets(hidden), hidden);
  }
  const size = 200_000;
  const patterns = ['senhas:\n', 'senhas:\nabc123\n', 'login e senha:\nabcd\n', 'senha (a) de ', 'senha certificado digital ', 'senha gov.br (a) ', 'chave de api ', 'senha: ligar para ', 'Tema 1'];
  const texts = [...patterns.map(pattern => pattern.repeat(size / pattern.length)), `senhas:\n${'abc123\n'.repeat(size / 7)}`, `senhas:\n${'inss '.repeat(size / 5)}`, `senha inss: ${'1.'.repeat(size / 2)}/`];
  for (const text of texts) {
    let ms = Infinity;
    for (let attempt = 0; attempt < 3 && ms >= 750; attempt += 1) {
      const startedAt = performance.now();
      hideSecrets(text);
      ms = Math.min(ms, performance.now() - startedAt);
    }
    assert.ok(ms < 750, `“${text.slice(0, 20)}…” levou ${Math.round(ms)} ms`);
  }
});
