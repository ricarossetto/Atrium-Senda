/** Rodada 40C — formatos que ainda passavam pela remoção de dados: REV40B-OBS-03. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { isBareCnpj, maskTaxIds } from '../js/core/tax-id-mask.js';
import { redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';

const SECRET = 'S3gr3do-R40C';
const LEAKS = [
  ['empresa 11222333000181 sem cadastro', 'empresa [CNPJ removido] sem cadastro'],
  ['empresa 11 222 333 0001 81 sem cadastro', 'empresa [CNPJ removido] sem cadastro'],
  ['cliente 529 982 247 25 sem cadastro', 'cliente [CPF removido] sem cadastro'],
  ['cliente 529982247-25 sem cadastro', 'cliente [CPF removido] sem cadastro'],
  [`a senha do usuário é ${SECRET}.`, 'a senha do usuário é [removido].'],
  [`a senha do usuário do portal era ${SECRET}`, 'a senha do usuário do portal era [removido]'],
  [`chave de acesso do processo: ${SECRET} fim`, 'chave de acesso do processo: [removido] fim'],
  ['chave de acesso do processo: somenteletras fim', 'chave de acesso do processo: [removido] fim'],
  [`senha do certificado = "${SECRET} com espaço"`, 'senha do certificado = "[removido]"'],
  [`<password>${SECRET} com espaço</password>`, '<password>[removido]</password>'],
  [`<wsse:Password Type="Text">${SECRET}</wsse:Password><n>1</n>`, '<wsse:Password Type="Text">[removido]</wsse:Password><n>1</n>'],
  [`&lt;senha&gt;${SECRET}&lt;/senha&gt;`, '&lt;senha&gt;[removido]&lt;/senha&gt;'],
  [`curl -u usuario:${SECRET} https://exemplo.test`, 'curl -u usuario:[removido] https://exemplo.test'],
  [`curl -s --user "usuario:${SECRET} com espaço" https://exemplo.test`, 'curl -s --user "usuario:[removido]" https://exemplo.test'],
  ['PIN: 1234', 'PIN: [removido]'],
  ['o PIN 123456 foi recusado', 'o PIN [removido] foi recusado'],
  [`grant_type=code&code_verifier=${SECRET}`, 'grant_type=code&code_verifier: [removido]'],
  [`Usuário\nfulana\nSenha\n${SECRET}\nEntrar`, 'Usuário\nfulana\nSenha\n[removido]\nEntrar'],
  [`Senha:\n${SECRET}\nEntrar`, 'Senha: [removido]\nEntrar'],
  [`{"senha":"primeira linha\n${SECRET}","ok":true}`, '{"senha":"[removido]","ok":true}'],
  [`senha='primeira\n${SECRET}'`, "senha='[removido]'"]
];
const KEPT = [
  'a senha do usuário é inválida', 'a chave do registro é obrigatória', 'Senha\nEntrar', 'Token\n    at f (app.js:1:2)', 'use <token> no cabeçalho', '<tokens/>',
  'docker run -u 1000:1000 imagem', 'curl -s https://exemplo.test/a:b', '{"pinned":true}', 'erro ao mapear o ponto: 12', 'gravado em 20261226103000', 'faixas 100 200 300 40', 'verificador de código expirado'
];

test('REV40B-OBS-03: o relato remove os formatos apontados e preserva o texto útil', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `redigir de novo não muda: ${expected}`);
  }
  for (const input of KEPT) assert.equal(redact(input), input);
  assert.equal(serverRedact, redact, 'o servidor usa a mesma função da tela');
});

test('REV40B-OBS-03: valor com quebra de linha sai inteiro, e aspas que não fecham não levam o resto do texto', () => {
  assert.equal(redact('senha: "abc\ncampo: "valor útil"\nfim'), 'senha: "[removido]\ncampo: "valor útil"\nfim');
  assert.equal(redact(`senha: "${'x'.repeat(400)}\nlinha útil"`), 'senha: "[removido]"', 'aspas que fecham: sai tudo o que está dentro');
});

test('REV40B-OBS-03: a auditoria mascara CPF e CNPJ em todos os formatos, sem tocar em outros números', () => {
  for (const cpf of ['529.982.247-25', '52998224725', '529 982 247 25', '529 982 247-25', '529982247-25', '529.982.24725']) assert.equal(maskTaxIds(`Cliente ${cpf}, ativo`), 'Cliente 529.***.***-25, ativo', cpf);
  for (const cnpj of ['11.222.333/0001-81', '11222333000181', '11222333/0001-81', '11 222 333 0001 81', '11 222 333/0001-81']) assert.equal(maskTaxIds(`Cliente ${cnpj}, ativo`), 'Cliente 11.***.***/****-81, ativo', cnpj);
  assert.equal(maskTaxIds('CNPJ 11222333000199'), 'CNPJ 11.***.***/****-99', 'com o nome ao lado, nem o dígito errado passa');
  for (const kept of ['20261226103000', '11222333000180', '5001111-10.2099.8.21.0001', '50011111020998210001', '100 200 300 40', '11 222 333 0001 82', 'R$ 1.234.567,89', '51999998888', '1122233300018177', 'faixa 1-529982247-25-9']) assert.equal(maskTaxIds(kept), kept);
  for (const text of ['529 982 247 25 e 11222333000181', 'CNPJ: 11 222 333 0001 81']) assert.equal(maskTaxIds(maskTaxIds(text)), maskTaxIds(text));
  assert.deepEqual(['11222333000181', '11222333000180', '00000000000000', '1122233300018'].map(isBareCnpj), [true, false, false, false]);
});

test('REV40B-OBS-03: redigir de novo não muda combinações dos formatos novos, e texto repetido não trava', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, '"', "'", '`', '<senha>', '</senha>', ':', '=', 'senha', 'pin', 'curl', '-u', '\n'];
  let seed = 403;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
  for (let round = 0; round < 3000; round += 1) {
    const input = Array.from({ length: 1 + next(5) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
    assert.equal(maskTaxIds(maskTaxIds(input)), maskTaxIds(input));
  }
  for (const unit of ['senha do a ', 'senha: "', '<token>', 'curl -u ', 'senha\n', '111 222 333 ', "pin: 'a\n", '<senha a']) {
    const start = performance.now();
    redact(unit.repeat(Math.ceil(60_000 / unit.length)));
    assert.ok(performance.now() - start < 2_000, `${JSON.stringify(unit)}: ${(performance.now() - start).toFixed(0)} ms`);
  }
});
