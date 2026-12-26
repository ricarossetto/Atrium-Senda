/** Rodada 40D — formatos de senha e de CPF que ainda passavam pela remoção: REV40C-OBS-04. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { maskTaxIds } from '../js/core/tax-id-mask.js';
import { redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';

const SECRET = 'S3gr3do-R40D';
const LEAKS = [
  [`senha do certificado A1: ${SECRET}`, 'senha do certificado A1: [removido]'],
  ['senha do certificado A1: somenteletras fim', 'senha do certificado A1: [removido] fim'],
  [`a senha do certificado A1 é ${SECRET}`, 'a senha do certificado A1 é [removido]'],
  [`a senha do usuário é: ${SECRET}`, 'a senha do usuário é: [removido]'],
  ['a senha do usuário é: somenteletras', 'a senha do usuário é: [removido]'],
  [`a senha do usuario e ${SECRET}`, 'a senha do usuario e [removido]'],
  [`a senha dele é ${SECRET}.`, 'a senha dele é [removido].'],
  [`A SENHA DELA ERA: ${SECRET}`, 'A SENHA DELA ERA: [removido]'],
  [`senha nova: ${SECRET}`, 'senha nova: [removido]'],
  [`senha provisória: ${SECRET}`, 'senha provisória: [removido]'],
  [`senha provisoria ${SECRET}`, 'senha provisoria [removido]'],
  [`senha para o portal: "${SECRET} com espaço"`, 'senha para o portal: "[removido]"'],
  [`{"senha do usuário": "${SECRET}", "ok": true}`, '{"senha do usuário": "[removido]", "ok": true}'],
  [`{\\"senha nova\\":\\"${SECRET}\\"}`, '{\\"senha nova\\":\\"[removido]\\"}'],
  [`<input type="password" value="${SECRET}">`, '<input type="password" value="[removido]">'],
  [`<input value='${SECRET} > b' class="x" type='password'> fim`, "<input value='[removido]' class=\"x\" type='password'> fim"],
  [`<input type=password value=${SECRET}>`, '<input type=password value="[removido]">'],
  [`<input id="nova-senha" type="text" value="${SECRET}"/>`, '<input id="nova-senha" type="text" value="[removido]"/>'],
  [`&lt;input type=&quot;password&quot; value=&quot;${SECRET}&quot;&gt; ok`, '&lt;input type=&quot;password&quot; value=&quot;[removido]&quot;&gt; ok'],
  [`<key>${SECRET}</key>`, '<key>[removido]</key>'],
  [`verifier: ${SECRET}`, 'verifier: [removido]'],
  ['code_verifier=somenteletras', 'code_verifier: [removido]'],
  [`docker run imagem curl --user ana:${SECRET}`, 'docker run imagem curl --user ana:[removido]'],
  [`programa --user ana:${SECRET}`, 'programa --user ana:[removido]']
];
const KEPT = [
  'a senha do usuário é inválida', 'a senha do usuario e invalida', 'a senha dele expirou', 'senha nova obrigatória', 'senha provisória não enviada', 'a senha do certificado A1 está errada',
  'chave A1 expirada em 2026', 'chave do registro A1 inválida: 5', 'token do usuário expirado: 3',
  'docker run -u 1000:1000 imagem', 'docker run --user 1000:1000 imagem', 'git --user nome:grupo', 'verifier: ok', '{"verifier":"ok"}', '<key>nome</key>',
  '<input type="text" name="cliente" value="Cliente Teste">', '<input type="password" value="">', '<input type="password">',
  'protocolo 2026.0001234-5 de 26/12/2026 às 10:30', 'R$ 1.234.567,89', 'versão 3.6.1-r40d.1', 'faixas 100-200-300-40', '2026-12-26 10:30:00', 'linha 100\n200 300 40'
];

test('REV40C-OBS-04: o relato remove as frases, o JSON e o campo de senha apontados, e preserva o texto útil', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `redigir de novo não muda: ${expected}`);
  }
  for (const input of KEPT) assert.equal(redact(input), input);
  assert.equal(serverRedact, redact, 'o servidor usa a mesma função da tela');
});

test('REV40C-OBS-04: CPF e CNPJ com qualquer separador saem do relato e da auditoria', () => {
  const cpfs = ['529-982-247-25', '529982247 25', '529\t982\t247\t25', '529\u00a0982\u00a0247\u00a025', '529\u202f982\u202f247-25', '529.982.247 - 25', '529982247/25', '529.982.247\u201325'];
  const cnpjs = ['11-222-333-0001-81', '11\u00a0222\u00a0333/0001\u00a081', '11\t222\t333\t0001\t81', '11222333 0001 81'];
  for (const cpf of cpfs) {
    assert.equal(redact(`Cliente ${cpf}, ativo`), 'Cliente [CPF removido], ativo', JSON.stringify(cpf));
    assert.equal(maskTaxIds(`Cliente ${cpf}, ativo`), 'Cliente 529.***.***-25, ativo', JSON.stringify(cpf));
  }
  for (const cnpj of cnpjs) {
    assert.equal(redact(`Cliente ${cnpj}, ativo`), 'Cliente [CNPJ removido], ativo', JSON.stringify(cnpj));
    assert.equal(maskTaxIds(`Cliente ${cnpj}, ativo`), 'Cliente 11.***.***/****-81, ativo', JSON.stringify(cnpj));
  }
  for (const kept of ['529-982-247-26', '529982247 26', '529\n982\n247\n25', '100-200-300-40', '5001111-10.2099.8.21.0001', '26/12/2026 10:30', 'R$ 529.982,25', 'faixa 1-529-982-247-25-9']) assert.equal(maskTaxIds(kept), kept);
});

test('REV40C-OBS-04: redigir de novo não muda combinações dos formatos novos, e texto repetido não trava', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, '"', "'", '&quot;', '<input ', ' value=', ' type=password', '>', ':', 'senha', 'do', 'A1', 'é', 'nova', '529', ' ', '\u00a0', '-', '\n'];
  let seed = 404;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
  for (let round = 0; round < 3000; round += 1) {
    const input = Array.from({ length: 1 + next(6) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
    assert.equal(maskTaxIds(maskTaxIds(input)), maskTaxIds(input), input);
  }
  for (const unit of ['senha nova A1 do x ', 'senha do a é ', '<input "', '<input value=&quot;', "<input type=password value='", '<input ', '529 \u00a0-', '529   -   ', '11   .   ', ' --user a:b', 'git --user a:b ']) {
    const text = unit.repeat(Math.ceil(60_000 / unit.length));
    for (const run of [redact, maskTaxIds]) {
      const start = performance.now();
      run(text);
      assert.ok(performance.now() - start < 2_000, `${JSON.stringify(unit)}: ${(performance.now() - start).toFixed(0)} ms`);
    }
  }
});
