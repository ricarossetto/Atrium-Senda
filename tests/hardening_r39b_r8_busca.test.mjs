/**
 * Rodada 39B-R8 — REV39B-R7-OBS-01 e OBS-05: "pode anotar", "favor guardar", "guardar a senha INSS", "4821 atualizada
 * até…", "a senha será a seguinte", o anúncio com traço ou sem sinal, as marcas "->", "=", ">", "+", "▪" e "[2]" e o par
 * "1234-5678" ficam ocultos. O dever de guarda, a negação e a correção monetária continuam localizáveis.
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
/** O trecho depois do último sinal é a senha. */
const isHiddenAfter = (text, secret = 'pardal') => assertHidden([[text, text.replace(secret, '[oculto]')]]);

test('OBS-01: a frase que manda anotar ou guardar entrega a senha', async () => {
  for (const text of [
    'Pode anotar a senha INSS: pardal', 'Pode anotar as senhas: pardal', 'Podem anotar as senhas: pardal', 'Lembrar de anotar a senha INSS: pardal',
    'Lembre-se de anotar as senhas: pardal', 'Não esquecer de anotar a senha INSS: pardal', 'Gostaria de anotar as senhas: pardal',
    'Por favor guarde a senha INSS: pardal', 'Favor, guarde as senhas: pardal', 'Favor guardar as senhas: pardal', 'Favor guardar a senha gov.br: pardal',
    'Por gentileza, guardar a senha gov.br: pardal', 'Peço que guarde as senhas: pardal',
    'Guardar a senha INSS: pardal', 'Guardar as senhas INSS: pardal', '- Guardar a senha INSS: pardal', 'Cliente ligou, guarde a senha INSS: pardal',
    'Pode guardar a senha INSS: pardal', 'Lembrar de guardar a senha INSS: pardal', 'Guarde as senhas: pardal', '- Guarde as senhas: pardal'
  ]) isHiddenAfter(text);
  await assertCases([
    ['Pode anotar a senha INSS: pardal', ['pardal'], ['anotar', 'inss']],
    ['Favor guardar a senha gov.br: pardal', ['pardal'], ['favor', 'gov']]
  ]);
});

test('OBS-01: dever de guarda, negação e "guardar as senhas" sem o acesso continuam localizáveis', () => assertCases([
  ['dever de guardar as senhas: obrigação do correntista', [], ['obrigação', 'correntista']],
  ['O correntista deve guardar as senhas: obrigação contratual', [], ['obrigação', 'contratual']],
  ['Cabe ao segurado guardar a senha INSS: obrigação legal', [], ['obrigação', 'legal']],
  ['O correntista não pode esquecer de guardar as senhas: obrigação contratual', [], ['obrigação', 'contratual']],
  ['É preciso que o correntista guarde as senhas: obrigação contratual', [], ['obrigação', 'contratual']],
  ['dever de anotar as senhas: risco do correntista', [], ['risco', 'correntista']],
  ['Fraude ocorrida sem anotar as senhas: risco do banco', [], ['risco', 'banco']],
  ['Responsável por anotar as senhas: gerente Osvaldo', [], ['gerente', 'osvaldo']],
  ['não são as senhas: elemento essencial da fraude', [], ['elemento', 'essencial']],
  // Limite declarado: sem o nome do acesso, não há como separar a senha do dever de guarda.
  ['Guardar as senhas: obrigação do correntista', [], ['obrigação', 'correntista']],
  ['Guardar as senhas: pardal', [], ['pardal']],
  ['Dever de guardar as senhas: Abc123', ['abc123'], ['dever']]
]));

test('OBS-01: "atualizada até" é situação da senha; "atualizado pelo IPCA" e "atualizado até 2024" são valor', () => assertCases([
  ['Senha Nubank: 4821 atualizada até dezembro', ['4821'], ['nubank']],
  ['Senha Nubank: 4821 atualizada até 2027', ['4821'], ['nubank']],
  ['PIN Nubank: 4821 atualizado até dezembro', ['4821'], ['nubank']],
  ['Senha bancária: 1234 atualizado pelo IPCA', [], ['1234', 'ipca']],
  ['Senha bancária: 1234 atualizada pela SELIC', [], ['1234', 'selic']],
  ['Senha bancária: 1234 atualizado até 2024', [], ['1234', '2024']],
  ['Senha bancária: 1234 atualizado até 12/2024', [], ['1234', '12/2024']],
  ['Senha bancária: 1234 atualizado até dezembro de 2024', [], ['1234', 'dezembro']]
]));

test('OBS-05: o anúncio vale no futuro, com "o seguinte", com traço e sem sinal', () => {
  for (const text of [
    'A senha será a seguinte: pardal', 'A senha será: pardal', 'As senhas serão as seguintes: pardal', 'A senha ficou a seguinte: pardal',
    'A senha é o seguinte: pardal', 'Senha é a seguinte pardal', 'Senha é a seguinte - pardal', 'Senha é a seguinte -> pardal', 'Senha é esta - pardal',
    'Senha INSS é a seguinte – pardal', 'Senha INSS é a seguinte pardal', 'Senhas são as seguintes pardal'
  ]) isHiddenAfter(text);
  assertHidden([
    ['Senhas são as seguintes - pardal, Abc123', 'Senhas são as seguintes - [oculto], [oculto]'],
    ['Senha é a seguinte - cavalo azul; perito Osvaldo', 'Senha é a seguinte - [oculto]; perito Osvaldo'],
    ['Senha é a seguinte Abc123 do Osvaldo', 'Senha é a seguinte [oculto] do Osvaldo']
  ]);
  for (const text of [
    'A senha será bloqueada pelo banco', 'A senha será responsabilidade do banco', 'As senhas serão a causa: fraude', 'A senha ficou exposta na agência',
    'A senha é a seguinte etapa do processo', 'Senhas são as seguintes obrigações do correntista', 'A tese sobre senha é a seguinte questão',
    'A regra da senha é o seguinte: não pode ser compartilhada', 'A regra da senha é a seguinte - não pode ser compartilhada',
    'A tese sobre a senha é o seguinte: o banco responde', 'A senha é a seguinte.', 'A senha é a seguinte -'
  ]) assert.equal(hideSecrets(text), text);
});

test('OBS-05: seta, "=", ">", "+", marcador e número entre colchetes não são a senha, e toda linha é ocultada', () => {
  for (const marker of ['->', '=>', '\u2192', '=', '>', '+', '\u25aa', '\u25cf', '-', '*']) {
    assertHidden([
      [`Senhas:\n${marker} pardal\n${marker} rubro`, `Senhas:\n${marker} [oculto]\n${marker} [oculto]`],
      [`Senhas:\n1 - pardal\n${marker} rubro`, `Senhas:\n1 - [oculto]\n${marker} [oculto]`],
      [`Senha Nubank:\n${marker} Abc123`, `Senha Nubank:\n${marker} [oculto]`]
    ]);
  }
  assertHidden([
    ['Senhas:\n[1] pardal\n[2] rubro negro', 'Senhas:\n[1] [oculto]\n[2] [oculto]'],
    ['Senhas:\n[x] pardal\n[ ] rubro', 'Senhas:\n[x] [oculto]\n[ ] [oculto]'],
    ['Senha:\n[1] pardal', 'Senha:\n[1] [oculto]'],
    ['Senhas:\neproc -> pardal\ngov.br > rubro negro', 'Senhas:\neproc -> [oculto]\ngov.br > [oculto]'],
    ['Senhas:\n+Abc123\n=x1y2z3', 'Senhas:\n[oculto]\n[oculto]'],
    ['Senha INSS -> pardal', 'Senha INSS -> [oculto]'],
    ['Cliente informou a senha -> pardal', 'Cliente informou a senha -> [oculto]'],
    ['Senha INSS \u2192 pardal', 'Senha INSS \u2192 [oculto]'],
    ['Cliente esqueceu a senha \u2192 enviar o link', 'Cliente esqueceu a senha \u2192 enviar o link'],
    ['Cliente esqueceu a senha \u2192 formulário do portal', 'Cliente esqueceu a senha \u2192 formulário do portal'],
    ['Senhas:\n-> Abc123\n-> ligar para Osvaldo', 'Senhas:\n-> [oculto]\n-> ligar para Osvaldo'],
    ['Pedidos:\n-> gratuidade\n[1] senha bancária: fraude', 'Pedidos:\n-> gratuidade\n[1] senha bancária: fraude'],
    ['Senha bancária -> fraude contra Leopoldina', 'Senha bancária -> fraude contra Leopoldina']
  ]);
});

test('OBS-05: dois números com traço ficam ocultos; número com ano, processo e quantidade, não', () => assertHidden([
  ['Senha banco: 1234-5678', 'Senha banco: [oculto]'],
  ['Senha banco: 1234-5678 (Benedito)', 'Senha banco: [oculto]'],
  ['Senhas: pardal, 1234-5678', 'Senhas: [oculto], [oculto]'],
  ['Senha bancária: 1234-2020', 'Senha bancária: 1234-2020'],
  ['Senha bancária: 1234-5678 ações', 'Senha bancária: 1234-5678 ações'],
  ['Senha processo: 1234-5678', 'Senha processo: 1234-5678']
]));

test('OBS-01 e OBS-05: as formas novas repetidas são percorridas em tempo proporcional', () => {
  const labels = ['senhas:\n', 'senha nubank:\n-> ', 'senha é a seguinte ', 'senha é a seguinte - ', 'senha será a seguinte: ', 'favor guardar as senhas: ', 'pode anotar a senha inss: ', 'senha nubank: 4821 atualizado até ', 'senha banco: 1234-', 'senha ->', ''];
  const units = ['-> ', '= ', '> ', '+ ', '\u25aa ', '[2] ', '[', '\n-> ', '\n[2] a', 'favor ', 'lembrar de ', 'guardar as ', 'senha é a seguinte ', 'senha será ', 'a seguinte ', '1234-', 'senha -> ', 'favor guardar a senha inss: a\n', 'pode anotar as '];
  for (const label of labels) {
    for (const unit of units) {
      for (const ending of ['', '!', '[oculto]']) {
        const text = label + unit.repeat(20_000 / unit.length) + ending;
        let ms = Infinity;
        for (let attempt = 0; attempt < 4 && ms >= 200; attempt += 1) {
          const startedAt = performance.now();
          hideSecrets(text);
          ms = Math.min(ms, performance.now() - startedAt);
          if (ms > 600) break;
        }
        assert.ok(ms < 200, `${JSON.stringify(label + unit)}… ${JSON.stringify(ending)} levou ${Math.round(ms)} ms`);
      }
    }
  }
});

test('OBS-01 e OBS-05: o índice em memória é refeito com as regras novas', () => assert.ok(SEARCH_INDEX_VERSION >= 14));
