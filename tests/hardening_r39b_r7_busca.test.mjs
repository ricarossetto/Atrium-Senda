/**
 * Rodada 39B-R7 — REV39B-R6-OBS-03, OBS-04 e OBS-07: lista numerada com traço ou letra, senha com marca de lista,
 * "a seguinte: …", par de números e senha ativa ficam ocultos; dever de guarda, negação, quantidade por extenso e
 * correção monetária continuam localizáveis; e a máscara não deixa parêntese ou colchete sem par.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { hideSecrets } from '../lib/search-secrets.mjs';
import { assertCases } from './search-secrets-cases.mjs';

/** Confere o texto mascarado, e que ocultar de novo não muda nada. */
function assertHidden(cases) {
  for (const [text, expected] of cases) {
    assert.equal(hideSecrets(text), expected, text);
    assert.equal(hideSecrets(expected), expected, `de novo: ${expected}`);
  }
}

test('OBS-03: em lista numerada com traço, letra ou parênteses, toda linha é ocultada e o marcador continua', () => assertHidden([
  ['Senhas:\n1 - pardal\n2 - rubro', 'Senhas:\n1 - [oculto]\n2 - [oculto]'],
  ['Senhas:\n1- pardal\n2- rubro\n3- cavalo azul', 'Senhas:\n1- [oculto]\n2- [oculto]\n3- [oculto]'],
  ['Senhas:\n1 – pardal\n10 — rubro negro', 'Senhas:\n1 – [oculto]\n10 — [oculto]'],
  ['Senhas:\na) pardal\nb) rubro', 'Senhas:\na) [oculto]\nb) [oculto]'],
  ['Senhas:\na - pardal\nb. rubro', 'Senhas:\na - [oculto]\nb. [oculto]'],
  ['Senhas:\n(1) pardal\n(b) rubro', 'Senhas:\n(1) [oculto]\n(b) [oculto]'],
  ['Senhas:\n1º pardal\n2ª rubro', 'Senhas:\n1º [oculto]\n2ª [oculto]'],
  ['Senhas:\nI - pardal\nII - rubro', 'Senhas:\nI - [oculto]\nII - [oculto]'],
  ['Senhas:\n- 1. pardal\n- 2. rubro', 'Senhas:\n- 1. [oculto]\n- 2. [oculto]'],
  ['Senhas:\n1 - eproc: pardal\n2 - gov.br - rubro', 'Senhas:\n1 - eproc: [oculto]\n2 - gov.br - [oculto]'],
  ['Senhas: 1 - pardal\n2 - rubro', 'Senhas: 1 - [oculto]\n2 - [oculto]'],
  ['Seguem as senhas:\na) pardal\nb) rubro\n\nPerito Osvaldo', 'Seguem as senhas:\na) [oculto]\nb) [oculto]\n\nPerito Osvaldo'],
  ['Senhas:\n1 - Abc123\n2 - ligar para Osvaldo', 'Senhas:\n1 - [oculto]\n2 - ligar para Osvaldo'],
  ['Senhas:\n1 - 5001234-56.2024.4.04.7100', 'Senhas:\n1 - 5001234-56.2024.4.04.7100'],
  ['Pedidos:\n1 - gratuidade\na) senha bancária: fraude', 'Pedidos:\n1 - gratuidade\na) senha bancária: fraude']
]));

test('OBS-03: a senha com marca de lista na linha de baixo é ocultada, e a marca continua', () => assertHidden([
  ['Senha Nubank:\n- Abc123', 'Senha Nubank:\n- [oculto]'],
  ['Senha Nubank:\r\n• 4821', 'Senha Nubank:\r\n• [oculto]'],
  ['Senha Nubank: - Abc123', 'Senha Nubank: - [oculto]'],
  ['Senha Nubank:\n     - Abc123', 'Senha Nubank:\n     - [oculto]'],
  ['Senha Nubank:\n1. Abc123', 'Senha Nubank:\n1. [oculto]'],
  ['Senha:\n- pardal', 'Senha:\n- [oculto]'],
  ['Senha:\n1) pardal', 'Senha:\n1) [oculto]'],
  ['Token do robô:\n- xyz123 para Osvaldo', 'Token do robô:\n- [oculto] para Osvaldo'],
  ['Senha:\n- "a, b" fim', 'Senha:\n- [oculto] fim'],
  ['Senha bancária:\n- fraude contra Leopoldina', 'Senha bancária:\n- fraude contra Leopoldina'],
  ['Senha:\n- ligar para Osvaldo', 'Senha:\n- ligar para Osvaldo']
]));

test('OBS-03: "a seguinte: …" anuncia a senha, a não ser que a frase anuncie outra coisa', () => assertHidden([
  ['Senha é a seguinte: pardal', 'Senha é a seguinte: [oculto]'],
  ['A senha é a seguinte: rubro negro', 'A senha é a seguinte: [oculto]'],
  ['Informo que a senha é a seguinte: pardal; perito Osvaldo', 'Informo que a senha é a seguinte: [oculto]; perito Osvaldo'],
  ['Senha INSS é a seguinte: pardal', 'Senha INSS é a seguinte: [oculto]'],
  ['Senha do portal é a seguinte: pardal', 'Senha do portal é a seguinte: [oculto]'],
  ['As senhas são as seguintes: pardal, Abc123', 'As senhas são as seguintes: [oculto], [oculto]'],
  ['As senhas são as seguintes:\n1 - pardal\n2 - rubro', 'As senhas são as seguintes:\n1 - [oculto]\n2 - [oculto]'],
  ['Senha é esta: pardal', 'Senha é esta: [oculto]'],
  ['A regra da senha é a seguinte: não pode ser compartilhada', 'A regra da senha é a seguinte: não pode ser compartilhada'],
  ['A tese sobre a senha é a seguinte: o banco responde', 'A tese sobre a senha é a seguinte: o banco responde'],
  ['A tese sobre senha bancária é a seguinte: fraude', 'A tese sobre senha bancária é a seguinte: fraude'],
  ['A questão central da senha é esta: o banco responde', 'A questão central da senha é esta: o banco responde'],
  ['A regra da senha é a seguinte: Abc123', 'A regra da senha é a seguinte: [oculto]'],
  ['Senha é a mesma: obrigatória', 'Senha é a mesma: obrigatória']
]));

test('OBS-03: dois números com barra e senha ativa ou inativa ficam ocultos; número com ano, não', () => assertHidden([
  ['Senha banco: 1234/5678', 'Senha banco: [oculto]'],
  ['Senha banco: 1234 ativa', 'Senha banco: [oculto]'],
  ['Senha banco: 4821 inativa; perito Osvaldo', 'Senha banco: [oculto]; perito Osvaldo'],
  ['Senha bancária: 1234/2020', 'Senha bancária: 1234/2020'],
  ['Senha processo: 1234/5678', 'Senha processo: 1234/5678'],
  ['Senha bancária: 1234/5678 ações', 'Senha bancária: 1234/5678 ações'],
  ['Senha bancária: 1234 ativas', 'Senha bancária: 1234 ativas']
]));

test('OBS-04: dever de guarda e negação são assunto; a frase que entrega a senha continua ocultada', () => assertCases([
  ['dever de guardar as senhas: obrigação do correntista', [], ['obrigação', 'correntista']],
  ['O correntista deve guardar as senhas: obrigação contratual', [], ['obrigação', 'contratual']],
  ['não são as senhas: elemento essencial da fraude', [], ['elemento', 'essencial']],
  ['Nem estas são as senhas: prova de Osvaldo', [], ['prova', 'osvaldo']],
  ['O alvo do golpe são as senhas: fraude contra Leopoldina', [], ['fraude', 'leopoldina']],
  ['dever de anotar as senhas: risco do correntista', [], ['risco', 'correntista']],
  ['Dever de guardar as senhas: Abc123', ['abc123'], ['dever']],
  ['Seguem as senhas: pardal', ['pardal'], ['seguem']],
  ['Logins e senhas: maria / pardal', ['maria', 'pardal'], ['logins']],
  ['Estas são as senhas: pardal', ['pardal'], ['estas']],
  ['Cliente ligou, são as senhas: pardal', ['pardal'], ['cliente']],
  ['Anotar as senhas: pardal', ['pardal'], ['anotar']],
  ['Guarde a senha INSS: pardal', ['pardal'], ['inss']]
]));

test('OBS-04: quantidade por extenso e correção monetária continuam; a anotação da senha, não', () => assertCases([
  ['Senha bancária: 1234 (mil) ações', [], ['1234', 'ações']],
  ['Senha bancária: 1234 (mil duzentos e trinta e quatro) correntistas', [], ['1234', 'correntistas']],
  ['Senha bancária: 1234 (hum mil, duzentos e trinta e quatro) correntistas', [], ['1234', 'correntistas']],
  ['Senha bancária: 1234 atualizado pelo IPCA', [], ['1234', 'ipca']],
  ['Senha bancária: 1234 atualizada pela SELIC', [], ['1234', 'selic']],
  ['Senha bancária: 1234 atualizado até 2024', [], ['1234', '2024']],
  ['Senha bancária: 4821 corrigido com juros', [], ['4821', 'juros']],
  ['Senha bancária: 1234 clientes lesados', [], ['1234', 'lesados']],
  ['Senha Nubank: 4821 atualizada hoje', ['4821'], ['nubank']],
  ['Senha Nubank: 4821 alterada pelo cliente', ['4821'], ['nubank']],
  ['Senha banco: 1234 (Benedito)', ['1234'], ['banco']],
  ['Senha banco: 1234 (cliente mil)', ['1234'], ['banco']],
  ['Senha banco: 1234 (um dois três quatro)', ['1234'], ['banco']],
  ['Senha INSS Benedito: 010180 ok', ['010180'], ['inss', 'benedito']]
]));

test('OBS-07: a máscara leva junto o parêntese ou colchete que fecha o valor e não deixa sinal sem par', () => assertHidden([
  ['Senha é : pardal', 'Senha é : [oculto]'],
  ['Senhas são : pardal', 'Senhas são : [oculto]'],
  ['Senha banco: 1234 (Benedito)', 'Senha banco: [oculto]'],
  ['Senha banco: 1234 (Benedito) e perito Osvaldo', 'Senha banco: [oculto] e perito Osvaldo'],
  ['Senha banco: 1234 (Benedito, esposa)', 'Senha banco: [oculto] (…, esposa)'],
  ['Senha: (pardal)', 'Senha: [oculto]'],
  ['Senha: [pardal]', 'Senha: [oculto]'],
  ['Senha: pardal [nova] ok', 'Senha: [oculto] ok'],
  ['token: abc123 (robô) e Osvaldo', 'token: [oculto] e Osvaldo'],
  ['Senhas: (Abc123, Xyz789), Osvaldo', 'Senhas: [oculto], [oculto], Osvaldo'],
  ['Senhas: pardal (INSS, conta) e Osvaldo', 'Senhas: [oculto] (…, conta) e Osvaldo'],
  ['1) Senha banco: 1234 (Benedito)', '1) Senha banco: [oculto]'],
  ['Nota (senha: a)b; perito Osvaldo', 'Nota (senha: [oculto]); perito Osvaldo'],
  ['a) senha: pardal (nova) b) perito Osvaldo', 'a) senha: [oculto] b) perito Osvaldo']
]));

test('OBS-07: parênteses e colchetes do texto comum, com ou sem par, ficam como estavam', () => {
  assertHidden([
    ['Cliente (senha: pardal) e perito Osvaldo', 'Cliente (senha: [oculto]) e perito Osvaldo'],
    ['Acesso [senha INSS: pardal], ver anexo (fls. 10)', 'Acesso [senha INSS: [oculto]], ver anexo (fls. 10)'],
    ['a) senha: pardal', 'a) senha: [oculto]'],
    ['Senha é pardal]', 'Senha é [oculto]]'],
    ['Senha (gov.br): Abc123', 'Senha (gov.br): [oculto]'],
    ['Senha (Abc123).', 'Senha ([oculto]).'],
    ['Laudo (fls. 2) e senha: pardal\nPedido a) dano (moral)', 'Laudo (fls. 2) e senha: [oculto]\nPedido a) dano (moral)']
  ]);
  for (const text of ['a) dano moral; b) dano material (art. 14)', 'Contrato [sem data] (cópia', 'Senha bancária (golpe) e perícia]']) assert.equal(hideSecrets(text), text);
});

test('OBS-07: refazer o par de milhares de parênteses não acumula', () => {
  for (const [name, text] of Object.entries({
    'abertos antes': `${'('.repeat(40_000)}senha: ${'a)'.repeat(40_000)}b`,
    'fechados depois': `senha: a${'('.repeat(40_000)}, ${')'.repeat(40_000)}`,
    'vários ocultos': '(senha: a)b; '.repeat(6_000)
  })) {
    let ms = Infinity;
    for (let attempt = 0; attempt < 4 && ms >= 250; attempt += 1) {
      const startedAt = performance.now();
      hideSecrets(text);
      ms = Math.min(ms, performance.now() - startedAt);
      if (ms > 750) break;
    }
    assert.ok(ms < 250, `${name}: ${Math.round(ms)} ms`);
  }
});

test('OBS-03, OBS-04 e OBS-07: sinais repetidos nas formas novas são percorridos em tempo proporcional', () => {
  const labels = ['senhas:\n', 'senha nubank:\n- ', 'senha é a seguinte: ', 'senhas são as seguintes:\n1 - ', 'senha banco: 1234 (', 'senha banco: 1234/', 'são as senhas: ', 'senha é ', 'senha:'];
  const units = ['1 - ', 'a) ', '- ', '(', ')', '[', ']', '()', ')(', 'mil ', '(mil ', ' :', 'a seguinte', '1234/', ' ', '\n', 'a (b, ', 'senha: a (b, c) '];
  for (const label of labels) {
    for (const unit of units) {
      for (const ending of ['', '!', ')', '[oculto]']) {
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
