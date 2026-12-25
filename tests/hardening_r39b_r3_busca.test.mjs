/**
 * Rodada 39B-R3 — REV39B-R2-OBS-02: a busca oculta a senha escrita com traço, com "é" ou com o nome
 * do lugar no meio, e continua achando as palavras comuns que aparecem perto de "senha".
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SearchIndex } from '../lib/search-index.mjs';

/** `[texto, partes que somem, partes que continuam localizáveis]` */
async function assertCases(cases) {
  const index = new SearchIndex({ defaultPrompts: [], now: () => '2026-12-25T12:00:00.000Z' });
  await index.ensure({ revision: 'r1', state: { tasks: cases.map(([description], position) => ({ id: `caso-${position}`, title: `Registro ${position}`, description })) } });
  for (const [position, [text, hidden, kept]] of cases.entries()) {
    const found = query => index.search(query).some(item => item.id === `caso-${position}`);
    const shown = JSON.stringify(index.search(`Registro ${position}`)).toLowerCase();
    for (const part of hidden) {
      assert.equal(found(part), false, `“${part}” não pode ser localizado em: ${text}`);
      assert.ok(!shown.includes(part.toLowerCase()), `“${part}” não pode aparecer no resultado de: ${text}`);
    }
    for (const part of kept) assert.equal(found(part), true, `“${part}” precisa ser localizado em: ${text}`);
  }
}

test('REV39B-R2-OBS-02: os formatos apontados na revisão ficam ocultos', () => assertCases([
  ['Senha - abcd efgh', ['abcd', 'efgh'], ['senha']],
  ['senha do portal: Abc 123', ['abc', '123'], ['senha do portal']],
  ['senha é Abc123', ['abc123'], ['senha']],
  ['pin: 1234', ['1234'], ['pin']]
]));

test('REV39B-R2-OBS-02: variações de separador, lugar e rótulo', () => assertCases([
  ['Acesso ao eproc, senha – verde limão; perito Osvaldo', ['verde', 'limão'], ['eproc', 'osvaldo']],
  ['Nova senha - rubro negro\nligar para Leopoldina', ['rubro', 'negro'], ['leopoldina']],
  ['A senha do cliente no portal do INSS é Gr@mpo77 e o perito é Osvaldo', ['gr@mpo77'], ['inss', 'osvaldo']],
  ['A senha dele é cavalo99, falar com Benedito', ['cavalo99'], ['benedito']],
  ['senha é pardal', ['pardal'], ['senha']],
  ['Senha de acesso ao Meu INSS = Tobias#9 (cliente Jade)', ['tobias#9'], ['meu inss']],
  ['senha (gov.br): tom bo raso', ['raso'], ['gov.br']],
  ['password for portal - Zx9!qq', ['zx9!qq'], ['password']],
  ['PIN do certificado: 4821, validade em março', ['4821'], ['certificado', 'março']],
  ['PIN - 7391 | cartório de Gramado', ['7391'], ['gramado']],
  ['Token - 5932-77', ['5932-77'], ['token']],
  ['token do portal: JBSW YEDP para o cliente Topázio', ['jbsw', 'yedp'], ['topázio']],
  ['Trocar senha - Xy77zz', ['xy77zz'], ['trocar']]
]));

test('REV39B-R2-OBS-02: palavras comuns perto de "senha" continuam localizáveis', () => assertCases([
  ['Redefinir senha - ligar para Leopoldina', [], ['ligar', 'leopoldina']],
  ['A senha é obrigatória para o portal Ametista', [], ['obrigatória', 'ametista']],
  ['A senha é pessoal e intransferível', [], ['pessoal', 'intransferível']],
  ['A senha é de uso do perito Osvaldo', [], ['osvaldo']],
  ['A senha é enviada por e-mail ao cliente Benedito', [], ['enviada', 'benedito']],
  ['Cliente perdeu a senha do portal e pediu segunda via', [], ['segunda via']],
  ['Token A3 - certificado da advogada Jade', [], ['certificado', 'jade']],
  ['Token - certificado vencido', [], ['certificado', 'vencido']],
  ['Atendimento por senha no fórum às 14:30 com Tobias', [], ['14:30', 'tobias']],
  ['Senha do portal em https://exemplo.test/ajuda', [], ['exemplo.test']],
  ['Pedido ao INPI - marca Topázio', [], ['topázio']],
  ['Opinião do perito: favorável', [], ['favorável']],
  ['Prazo - contestação da ré', [], ['contestação']]
]));

test('REV39B-R2-OBS-02: texto longo e repetitivo não prende a indexação', async () => {
  const texts = ['senha do '.repeat(20_000), `senha${' de a'.repeat(30_000)}`, `senha ${'('.repeat(100_000)}`, `senha${' '.repeat(100_000)}-`, 'pin é '.repeat(30_000)];
  const startedAt = performance.now();
  await assertCases(texts.map(text => [text, [], []]));
  const ms = performance.now() - startedAt;
  assert.ok(ms < 1_500, `a indexação levou ${Math.round(ms)} ms`);
});
