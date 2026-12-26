/** Rodada 40F — frases com senha que ainda passavam no relato de erro, e texto útil removido a mais: REV40E-OBS-06. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';

const SECRET = 'S3gr3do-R40F';
const LEAKS = [
  // Os cinco formatos da revisão.
  [`senha do "gov.br": ${SECRET}`, 'senha do "gov.br": [removido]'],
  [`senhas do gov.br: ${SECRET}`, 'senhas do gov.br: [removido]'],
  [`chave do gov.br - ${SECRET}`, 'chave do gov.br - [removido]'],
  [`senha do gov.br -> ${SECRET}`, 'senha do gov.br -> [removido]'],
  [`senha do gov.br => ${SECRET}`, 'senha do gov.br => [removido]'],
  // Só letras: a frase inteira com o separador basta.
  ['senha do "gov.br": somenteletras', 'senha do "gov.br": [removido]'],
  ['senhas do gov.br: somenteletras fim', 'senhas do gov.br: [removido] fim'],
  ['senha do gov.br -> somenteletras', 'senha do gov.br -> [removido]'],
  ['senha do gov.br => somenteletras', 'senha do gov.br => [removido]'],
  // Variações próximas.
  [`senha do 'PJe' - ${SECRET}`, "senha do 'PJe' - [removido]"],
  [`senha do \u201cgov.br\u201d: ${SECRET}`, 'senha do \u201cgov.br\u201d: [removido]'],
  [`senha do "portal do advogado" é ${SECRET}`, 'senha do "portal do advogado" é [removido]'],
  [`senha do gov.br \u2192 ${SECRET}`, 'senha do gov.br \u2192 [removido]'],
  [`senha -> ${SECRET}`, 'senha -> [removido]'],
  [`senha do gov.br -> "${SECRET} x"`, 'senha do gov.br -> "[removido]"'],
  [`as senhas do PJe são ${SECRET}`, 'as senhas do PJe são [removido]'],
  [`chaves do gov.br: ${SECRET}`, 'chaves do gov.br: [removido]'],
  [`chave do certificado A1 \u2013 ${SECRET}`, 'chave do certificado A1 \u2013 [removido]'],
  [`tokens do PJe - ${SECRET}`, 'tokens do PJe - [removido]'],
  // Palavra que só parece situação ou nome de erro continua sendo senha.
  ['senha do gov.br: inválida123', 'senha do gov.br: [removido]'],
  ['senha do gov.br: terror', 'senha do gov.br: [removido]'],
  ['senha do gov.br: amado', 'senha do gov.br: [removido]'],
  ['senha do PJe - MeuError1', 'senha do PJe - [removido]']
];
const KEPT = [
  'senha do PJe - TypeError: x is undefined', 'senha do PJe - HTTP/401', 'senha do PJe - HTTP/1.1 401', 'senha do PJe - TJ/RS', 'senha do portal - TRF4/SC fora do ar', 'senha do gov.br: inválida',
  'senha do gov.br: Inválida.', 'senha do gov.br -> inválida', 'senha do gov.br => expirada', 'senha do "gov.br": incorreta', 'senhas do gov.br: vencidas', 'senha do gov.br: não informada', 'senha do gov.br: não confere',
  'senha do gov.br: TypeError: x is undefined', 'senha do gov.br: HTTP/401', 'chave do registro A1 - inválida', 'chave do processo - 26/12/2026', 'chave do PJe - TypeError: falha', 'senha -> tela de login', 'Conta \u2192 Senha \u2192 Alterar',
  'as senhas do gov.br são obrigatórias', 'as chaves do cofre foram conferidas'
];

test('REV40E-OBS-06: as frases apontadas saem do relato, e a situação, o erro e o tribunal continuam', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `redigir de novo não muda: ${expected}`);
    assert.equal(redact(`Falha ao entrar.\n${input}\nFim do relato`), `Falha ao entrar.\n${expected}\nFim do relato`);
  }
  for (const input of KEPT) assert.equal(redact(input), input);
  assert.equal(serverRedact, redact, 'o servidor usa a mesma função da tela');
});

test('REV40E-OBS-06: redigir de novo não muda combinações dos formatos novos', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, 'senha', 'senhas', 'chave', 'do', '"gov.br"', "'PJe'", '->', '=>', '\u2192', ' - ', ':', '=', 'são', 'inválida', 'não', 'TypeError', 'HTTP/401', 'TJ/RS', '"', "'", '[removido]', '\n'];
  let seed = 4007;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
  for (let round = 0; round < 3000; round += 1) {
    const input = Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
  }
});

test('REV40E-OBS-06: texto repetido não trava a tela', () => {
  for (const unit of ['senha do "gov.br" ', 'senha do "a b c d" ', 'senha "', 'senha do "', 'senhas do x ', 'chave do a ', 'senha -> ', 'senha => ', 'senha do x - TypeError ', 'senha do x: não ', "chave '"]) {
    const text = unit.repeat(Math.ceil(60_000 / unit.length));
    const start = performance.now();
    redact(text);
    assert.ok(performance.now() - start < 2_000, `${JSON.stringify(unit)}: ${(performance.now() - start).toFixed(0)} ms`);
  }
});
