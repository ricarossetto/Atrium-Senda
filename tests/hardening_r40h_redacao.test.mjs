/** Rodada 40H — senha entre aspas, depois de seta ou de dica, e nome de campo no relato de erro: REV40G-OBS-05. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';

const LEAKS = [
  ['senha do gov.br: inválida "Abc 123"', 'senha do gov.br: inválida "[removido]"'],
  ['senha do gov.br: inválida "Abc 123" na tela', 'senha do gov.br: inválida "[removido]" na tela'],
  ["senha do gov.br: inválida 'Abc 123' depois", "senha do gov.br: inválida '[removido]' depois"],
  ['senha do gov.br: inválida "Abc 123', 'senha do gov.br: inválida "[removido]'],
  ['senha do gov.br: inválida «Abc 123»', 'senha do gov.br: inválida [removido]'],
  ['senha do gov.br: inválida „Abc 123“', 'senha do gov.br: inválida [removido]'],
  ['senha do gov.br: não confere: "minha Senha1 forte"', 'senha do gov.br: não confere: "[removido]"'],
  // Seta e dica entre a situação e a senha.
  ['senha do gov.br incorreta → Abc12345', 'senha do gov.br incorreta → [removido]'],
  ['senha incorreta -> Abc12345', 'senha incorreta -> [removido]'],
  ['senha do gov.br incorreta => "Abc 123"', 'senha do gov.br incorreta => "[removido]"'],
  ['senha do gov.br errada, tente Abc12345', 'senha do gov.br errada, tente [removido]'],
  ['senha do gov.br errada, tente "Abc 123"', 'senha do gov.br errada, tente "[removido]"'],
  ['senha do gov.br recusada, tentar com a senha Abc12345', 'senha do gov.br recusada, tentar com a senha [removido]'],
  ['senha inválida, a correta é Abc12345.', 'senha inválida, a correta é [removido].'],
  ['senha do PJe expirada; nova: Abc12345', 'senha do PJe expirada; nova: [removido]'],
  // Aspas curvas de qualquer lado, com espaço dentro.
  ['senha: „Abc 123“', 'senha: [removido]'], ['senha: „Abc 123” fim', 'senha: [removido] fim'], ['senha: “Abc 123” fim', 'senha: [removido] fim'], ['senha do gov.br: ‚Abc 123‘ fim', 'senha do gov.br: [removido] fim'], ['senha: “Abc 123', 'senha: [removido]'],
  // Palavras de erro juntas não são um erro conhecido.
  ['senha do gov.br: DataKeyError', 'senha do gov.br: [removido]'], ['senha do PJe - DataKeyError', 'senha do PJe - [removido]'], ['senha do gov.br: LoginSessionTokenError', 'senha do gov.br: [removido]'],
  // A chave de um portal continua sendo senha, e a que tem número também.
  ['chave do gov.br inválida: minhaChave', 'chave do gov.br inválida: [removido]'], ['chave inválida: Abc12345', 'chave inválida: [removido]'], ['chave inválida: "Abc 123"', 'chave inválida: "[removido]"'], ['senha inválida: deadlineMode', 'senha inválida: [removido]']
];
const KEPT = [
  'chave inválida: deadlineMode', 'chave inválida: "deadlineMode"', 'chave desconhecida "sourcePortalId"', "chave desconhecida 'source_portal_id'", 'chave não encontrada: node_modules/x', 'chave ausente: settings.deadlineMode', 'chaves desconhecidas: sourcePortalId',
  'senha do gov.br: inválida ERR_AUTH_401', 'senha do gov.br: inválida (ERR_AUTH_401)', 'token inválido: ERR_TOKEN_EXPIRED_2',
  'senha do gov.br: inválida "tente novamente"', 'senha do gov.br: inválida "erro 401"', 'senha do gov.br incorreta → tente novamente', 'senha do gov.br errada, tente de novo em 5 minutos', 'senha expirada; nova senha obrigatória', 'senha inválida, a correta é obrigatória', 'senha do PJe vencida "em 26/12/2026"',
  'token inválido: Unexpected token < in JSON', 'senha do gov.br: KeyError', 'senha do PJe - ConnectionRefusedError', 'senha do gov.br: QuotaExceededError', 'senha do PJe - TimeoutException', 'DataKeyError ao abrir'
];

test('REV40G-OBS-05: a senha sai inteira do relato, e o nome do campo e o código do erro continuam', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `redigir de novo não muda: ${expected}`);
    assert.equal(redact(`Falha ao entrar.\n${input}\nFim do relato`), `Falha ao entrar.\n${expected}\nFim do relato`);
  }
  for (const input of KEPT) {
    assert.equal(redact(input), input);
    assert.equal(redact(`Falha.\n${input}\nFim`), `Falha.\n${input}\nFim`);
  }
  assert.equal(serverRedact, redact, 'o servidor usa a mesma função da tela');
});

test('REV40G-OBS-05: redigir de novo não muda combinações dos formatos novos', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, 'senha', 'chave', 'do', 'gov.br', '"', "'", '„', '“', '”', '‚', '‘', '«', '»', ':', ';', ' - ', '->', '→', 'tente', 'a correta é', 'inválida', 'não confere', 'Abc12345', 'Abc 123', 'deadlineMode', 'ERR_AUTH_401', 'DataKeyError', '[removido]', '\n'];
  let seed = 4009;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 4096) % max; };
  for (let round = 0; round < 4000; round += 1) {
    const input = Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
  }
});

test('REV40G-OBS-05: texto repetido não trava a tela', () => {
  for (const unit of ['senha inválida "', "senha inválida 'a ", 'senha inválida "Abc 1" ', 'senha inválida → ', 'senha errada, tente ', 'senha errada, tente com a senha ', 'senha errada; nova: ', 'senha: „', 'senha: “a ', 'senha: ‚a ', '„', 'chave inválida: a.', 'chave inválida: "a_', 'senha x: ERR_', 'senha x: DataKeyError ', 'senha errada, a ']) {
    const text = unit.repeat(Math.ceil(60_000 / unit.length));
    const start = performance.now();
    redact(text);
    assert.ok(performance.now() - start < 2_000, `${JSON.stringify(unit)}: ${(performance.now() - start).toFixed(0)} ms`);
  }
});
