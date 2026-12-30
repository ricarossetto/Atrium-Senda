/** Rodada 40G — aspas angulares, senha depois da situação e senha parecida com código no relato de erro: REV40F-OBS-05. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';

const LEAKS = [
  ['senha do «gov.br»: X', 'senha do «gov.br»: [removido]'],
  ['senha do «gov.br»: somenteletras fim', 'senha do «gov.br»: [removido] fim'],
  ['senha do « portal do advogado » é Abc12345', 'senha do « portal do advogado » é [removido]'],
  ['senha do „gov.br“: somenteletras', 'senha do „gov.br“: [removido]'],
  ['senha: «Abc 123» fim', 'senha: [removido] fim'],
  // A situação da senha e, logo depois, a própria senha.
  ['senha do gov.br: inválida Abc12345', 'senha do gov.br: inválida [removido]'],
  ['senha do gov.br: inválida, Abc12345.', 'senha do gov.br: inválida, [removido].'],
  ['senha do gov.br: inválida (Abc12345)', 'senha do gov.br: inválida ([removido])'],
  ['senha do gov.br: não confere - Abc12345', 'senha do gov.br: não confere - [removido]'],
  ['senha do gov.br -> expirada "Abc12345"', 'senha do gov.br -> expirada "[removido]"'],
  ['senhas do PJe: recusadas SenhaForte', 'senhas do PJe: recusadas [removido]'],
  ['senha do PJe inválida abc@forte', 'senha do PJe inválida [removido]'],
  ['senha: inválida Abc12345', 'senha: [removido] [removido]'],
  // Só parecem código de erro.
  ['senha do gov.br: MinhaSenhaError', 'senha do gov.br: [removido]'],
  ['senha do PJe - MinhaSenhaError', 'senha do PJe - [removido]'],
  ['senha do gov.br: SENHA/XYZ', 'senha do gov.br: [removido]'],
  ['senha do PJe - SENHA/XYZ', 'senha do PJe - [removido]'],
  ['senha do gov.br: HTTP/1234', 'senha do gov.br: [removido]'],
  ['senha do PJe - HTTP/1234', 'senha do PJe - [removido]'],
  ['senha do gov.br: HTTP/999', 'senha do gov.br: [removido]']
];
const KEPT = [
  'senha do gov.br: inválida', 'senha do «gov.br»: inválida', 'senha do gov.br: inválida. Tente de novo.', 'senha do gov.br: inválida em 26/12/2026', 'senha do gov.br: inválida 26/12/2026', 'senha do gov.br: inválida HTTP/401',
  'senha do gov.br: inválida TRF4/SC', 'senha do gov.br: inválida. TypeError: falha', 'senha do gov.br: expirada 401', 'senha do gov.br: inválida no eProc', 'senha do gov.br: não informada na tela',
  'senha do gov.br: TypeError', 'senha do gov.br: InvalidStateError', 'senha do PJe - JSONDecodeError: falha', 'senha do PJe - NullPointerException', 'senha do gov.br: HTTP/401', 'senha do PJe - HTTP/2 503', 'senha do PJe - HTTP/1.1 401',
  'senha do PJe - TJ/RS', 'senha do PJe - TRF4/SC', 'senha do PJe - eproc/TJRS', 'senha do PJe - PJe/TRT4',
  // Limite declarado: seta depois da palavra sozinha pode ser o caminho até uma tela; só sai o que tem forma de credencial.
  'senha -> abacate', 'senha -> tela de login'
];

test('REV40F-OBS-05: a senha sai do relato, e a situação, o erro e o tribunal continuam', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `redigir de novo não muda: ${expected}`);
    assert.equal(redact(`Falha ao entrar.\n${input}\nFim do relato`), `Falha ao entrar.\n${expected}\nFim do relato`);
  }
  for (const input of KEPT) assert.equal(redact(input), input);
  assert.equal(serverRedact, redact, 'o servidor usa a mesma função da tela');
});

test('REV40F-OBS-05: redigir de novo não muda combinações dos formatos novos', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, 'senha', 'do', '«gov.br»', '«', '»', '„', '“', ':', ' - ', '->', 'inválida', 'não confere', 'Abc12345', '(', ')', 'MinhaSenhaError', 'TypeError', 'HTTP/1234', '[removido]', '\n'];
  let seed = 4008;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 4096) % max; };
  for (let round = 0; round < 3000; round += 1) {
    const input = Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
  }
});

test('REV40F-OBS-05: texto repetido não trava a tela', () => {
  for (const unit of ['senha do «gov.br» ', 'senha do «a b c d» ', 'senha «', 'senha do «', 'senha do x: inválida ', 'senha inválida ', 'senha do x: não confere - ', 'senha do x - SENHA/', 'senha do x: DataDataData ', 'DataData', '«']) {
    const text = unit.repeat(Math.ceil(60_000 / unit.length));
    const start = performance.now();
    redact(text);
    assert.ok(performance.now() - start < 2_000, `${JSON.stringify(unit)}: ${(performance.now() - start).toFixed(0)} ms`);
  }
});
