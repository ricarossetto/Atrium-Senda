/** Rodada 40J — REV40I-OBS-04: siglas do domínio em nome de campo e colchete que sobrava depois das reticências. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';

const FIELDS = ['tabelaINSS', 'dadosRGPS', 'valorTRF', 'idTRT', 'codigoIBGE', 'guiaDARF', 'xmlNFSe', 'inssBeneficio', 'saldoFGTS', 'orgaoTJ', 'numeroCTPS', 'deadlineMode', 'apiURLBase'];
const RANDOM = ['abcDEFghiJKL', 'xkcdQwrtzPlm', 'aBcDeFgHiJ', 'inssXKQZabc', 'Abc12345', 'tabelaINSS9x'];
const DOTS = [
  ['senha errada...Abc12345', 'senha errada...[removido]'], ['senha errada..Abc12345', 'senha errada..[removido]'], ['senha errada…Abc12345', 'senha errada…[removido]'], ['senha errada... Abc12345', 'senha errada... [removido]'],
  ['(senha errada...Abc12345)', '(senha errada...[removido])'], ['senha inválida...Abc12345.', 'senha inválida...[removido].'], ['senha do gov.br errada...Abc12345', 'senha do gov.br errada...[removido]'], ['token expirado...Abc12345 no login', 'token expirado...[removido] no login'],
  // O que vem antes do trecho já removido também pode ser senha.
  ['senha Abc12345[removido]', 'senha [removido]']
];

test('REV40I-OBS-04: o nome do campo com sigla do domínio continua legível, e o que parece senha sai', () => {
  for (const name of FIELDS) for (const text of [`chave inválida: ${name}`, `chave desconhecida "${name}"`, `chave ausente: dados.${name}`]) assert.equal(redact(text), text);
  for (const value of RANDOM) assert.equal(redact(`chave inválida: ${value}`), 'chave inválida: [removido]', value);
});

test('REV40I-OBS-04: a senha depois das reticências sai sem deixar colchete sobrando', () => {
  for (const [input, expected] of DOTS) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `redigir de novo não muda: ${expected}`);
    assert.equal(redact(`Falha.\n${input}\nFim`), `Falha.\n${expected}\nFim`, input);
  }
});

test('REV40I-OBS-04: combinações com reticências não mostram a senha, não sobram colchetes e não mudam de novo', () => {
  const pieces = ['senha', 'token', 'chave', 'errada', 'inválida', 'expirado', '...', '..', '…', ':', ' ', ' ', '[removido]', 'Abc12345', 'tente', '\n', '.', 'tabelaINSS', 'do gov.br'];
  let seed = 4011;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 4096) % max; };
  for (let round = 0; round < 6000; round += 1) {
    const input = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join('');
    const once = redact(input);
    assert.equal(redact(once), once, JSON.stringify(input));
    if (!input.includes('[')) assert.equal(once.replace(/\[[^\]\n]*removid[ao]\]/g, '').includes(']'), false, JSON.stringify({ input, once }));
  }
  for (const state of ['errada', 'inválida', 'expirada']) for (const dots of ['...', '..', '…', '... ', '…  ']) for (const name of ['senha', 'senha do PJe', 'token']) for (const end of ['', '.', ')', ' no login']) {
    const once = redact(`${name} ${state}${dots}Abc12345${end}`);
    assert.equal(once.includes('Abc12345') || once.replaceAll('[removido]', '').includes(']'), false, once);
  }
});
