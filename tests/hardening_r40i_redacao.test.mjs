/** Rodada 40I — REV40H-OBS-07: formatos de senha que ainda passavam no relato de erro e nome de campo ocultado à toa. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';

const LEAKS = [
  ['senha inválida “Minha Senha 9”', 'senha inválida [removido]'], ['senha inválida “Minha Senha 9” na tela', 'senha inválida [removido] na tela'], ['senha inválida: "minha senha 9"', 'senha inválida: "[removido]"'],
  // Aspas que abrem e não fecham.
  ['senha inválida: „Abc 123', 'senha inválida: [removido]'], ['senha inválida “Abc 123', 'senha inválida [removido]'], ['senha do gov.br inválida: «Abc 123', 'senha do gov.br inválida: [removido]'],
  // Senha sozinha na linha de baixo.
  ['senha inválida:\nAbc12345', 'senha inválida:\n[removido]'], ['senha do gov.br incorreta\nAbc12345', 'senha do gov.br incorreta\n[removido]'], ['senha do PJe: expirada.\n  Abc12345  ', 'senha do PJe: expirada.\n  [removido]'], ['senha inválida:\n"Abc 123"', 'senha inválida:\n"[removido]"'], ['senha inválida…\n„Abc 123“', 'senha inválida…\n[removido]'],
  // Reticências.
  ['senha errada… Abc12345', 'senha errada… [removido]'], ['senha errada... Abc12345', 'senha errada... [removido]'], ['senha errada…Abc12345', 'senha errada…[removido]'], ['senha do gov.br errada… tente "Abc 123"', 'senha do gov.br errada… tente "[removido]"'], ['senha errada! Abc12345', 'senha errada! [removido]'],
  // Sem número, mas sem forma de nome de campo.
  ['chave inválida: abcDEFghiJKL', 'chave inválida: [removido]'], ['chave inválida: "abcDEFghiJKL"', 'chave inválida: "[removido]"'], ['chave desconhecida: xkcdQwrtzPlm', 'chave desconhecida: [removido]'], ['chave inválida: aBcDeFgHiJ', 'chave inválida: [removido]'], ['chave inválida abcDEFghiJKL', 'chave inválida [removido]'], ['chave inválida: processos[0].x9K2', 'chave inválida: [removido]']
];
const KEPT = [
  'chave inválida: processos[0].cliente', 'chave inválida: "processos[0].cliente"', 'chave inválida: itens[0]', '(chave inválida: itens[0])', 'chave inválida: itens[].nome', "chave inválida: itens[0]['nome']", 'chave ausente: settings.items[12].userId', 'chave inválida processos[0].cliente',
  'chave inválida: deadlineMode', 'chave inválida deadlineMode', 'chave desconhecida "sourcePortalId"', 'chave inválida: apiURLBase', 'chave inválida: oabUF', 'chave inválida: exportarPDF', 'chave desconhecida: htmlTexto', 'chaves desconhecidas: userIDs',
  'senha inválida\nTypeError', 'senha inválida:\nlogin.mjs:12', 'senha do gov.br inválida\nHTTP/401', 'senha inválida\nTente novamente em 5 minutos', 'senha do PJe expirada\n26/12/2026', 'senha inválida:\nprocesso', 'senha inválida\nOAB 12345 não encontrada',
  'senha errada… tente novamente', 'senha errada... aguarde', 'senha inválida “tente de novo”', 'senha inválida “erro 9”', 'senha inválida "restam 2 tentativas"', 'senha bloqueada "faltam 3"', 'senha errada “mais 1 vez”', 'senha inválida: “tente de novo'
];

test('REV40H-OBS-07: os formatos que passavam saem, e o nome do campo e o aviso comum continuam', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected.trim(), JSON.stringify(input));
    assert.equal(redact(expected), expected.trim(), `redigir de novo não muda: ${expected}`);
    assert.equal(redact(`Falha ao entrar.\n${input}\nFim do relato`), `Falha ao entrar.\n${expected}${/ {2}$/.test(input) ? '  ' : ''}\nFim do relato`, JSON.stringify(input));
  }
  for (const input of KEPT) {
    assert.equal(redact(input), input, JSON.stringify(input));
    assert.equal(redact(`Falha.\n${input}\nFim`), `Falha.\n${input}\nFim`, JSON.stringify(input));
  }
  assert.equal(serverRedact, redact, 'o servidor usa a mesma função da tela');
});

test('REV40H-OBS-07: redigir de novo não muda combinações dos formatos novos', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, 'senha', 'chave', 'inválida', 'errada', '…', '...', ':', '\n', '"', '“', '”', '„', '«', '»', 'Abc12345', 'Minha Senha 9', 'abcDEFghiJKL', 'processos[0].cliente', '[', ']', '[removido]', 'tente', 'login.mjs:12'];
  let seed = 4010;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 4096) % max; };
  for (let round = 0; round < 4000; round += 1) {
    const input = Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
  }
});

test('REV40H-OBS-07: texto repetido não trava a tela', () => {
  for (const unit of ['senha errada…', 'senha errada... ', 'senha errada\n', 'senha errada:\n"a', 'senha errada “a ', 'senha inválida „', 'chave inválida: a[0]', 'chave inválida: aB', 'chave inválida: [', 'senha inválida “1 ', '…', '...']) {
    const text = unit.repeat(Math.ceil(40_000 / unit.length));
    const start = performance.now();
    redact(text);
    assert.ok(performance.now() - start < 2_000, `${JSON.stringify(unit)}: ${(performance.now() - start).toFixed(0)} ms`);
  }
});
