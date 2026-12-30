/** Rodada 40E — frases com senha e `docker login` que ainda passavam no relato de erro: REV40D-OBS-06. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';

const SECRET = 'S3gr3do-R40E';
const LEAKS = [
  // Os sete formatos da revisão.
  [`senha do gov.br: ${SECRET}`, 'senha do gov.br: [removido]'],
  [`senha do PJe - ${SECRET}`, 'senha do PJe - [removido]'],
  [`senha (provisória): ${SECRET}`, 'senha (provisória): [removido]'],
  [`senha da Dra. Teste: ${SECRET}`, 'senha da Dra. Teste: [removido]'],
  [`senha para acessar: ${SECRET}`, 'senha para acessar: [removido]'],
  [`senha do cofre judicial A1 é ${SECRET}`, 'senha do cofre judicial A1 é [removido]'],
  [`docker login -p ${SECRET}`, 'docker login -p [removido]'],
  // Só letras: com os dois-pontos, a frase basta.
  ['senha do gov.br: somenteletras fim', 'senha do gov.br: [removido] fim'],
  ['senha (provisória): somenteletras', 'senha (provisória): [removido]'],
  ['senha da Dra. Teste: somenteletras', 'senha da Dra. Teste: [removido]'],
  ['senha para acessar: somenteletras', 'senha para acessar: [removido]'],
  ['senha do certificado digital: somenteletras', 'senha do certificado digital: [removido]'],
  ['senha do cofre judicial A1: somenteletras', 'senha do cofre judicial A1: [removido]'],
  // Variações próximas.
  [`senha (gov.br): ${SECRET}`, 'senha (gov.br): [removido]'],
  ['senha (PJe): somenteletras', 'senha (PJe): [removido]'],
  [`senha do eproc/TJRS: ${SECRET}`, 'senha do eproc/TJRS: [removido]'],
  [`token do gov.br - ${SECRET}`, 'token do gov.br - [removido]'],
  [`senha (${SECRET})`, 'senha [removido])'],
  [`senha do pje.jus.br = ${SECRET}`, 'senha do pje.jus.br: [removido]'],
  [`Senha do gov.br é ${SECRET}.`, 'Senha do gov.br é [removido].'],
  [`senha (nova) ${SECRET}`, 'senha (nova) [removido]'],
  [`senha (de quem assina): ${SECRET}`, 'senha (de quem assina): [removido]'],
  [`senha do Dr. Fulano de Teste é ${SECRET}`, 'senha do Dr. Fulano de Teste é [removido]'],
  [`senha para acessar o eproc: ${SECRET}`, 'senha para acessar o eproc: [removido]'],
  [`senha para entrar no portal do advogado - ${SECRET}`, 'senha para entrar no portal do advogado - [removido]'],
  [`senha para usar o certificado - ${SECRET}`, 'senha para usar o certificado - [removido]'],
  [`senha do eproc \u2013 ${SECRET}`, 'senha do eproc \u2013 [removido]'],
  [`senha do eproc \u2014 "${SECRET}"`, 'senha do eproc \u2014 "[removido]"'],
  [`senha - ${SECRET}, tente de novo`, 'senha - [removido], tente de novo'],
  ['{"senha do gov.br": "abc def"}', '{"senha do gov.br": "[removido]"}'],
  [`docker login -u ana -p ${SECRET} registro.example.test`, 'docker login -u ana -p [removido] registro.example.test'],
  [`docker login -u ana --password "${SECRET} x" registro`, 'docker login -u ana --password "[removido]" registro'],
  ['podman login --password=somenteletras', 'podman login --password: [removido]'],
  [`sshpass -p ${SECRET} ssh ana@servidor`, 'sshpass -p [removido] ssh ana@servidor']
];
const KEPT = [
  'a senha do usuário é inválida', 'a senha do gov.br é inválida', 'senha do PJe - inválida', 'senha (provisória) inválida', 'senha (inválida): tente de novo', 'senha da Dra. Teste não confere', 'senha para acessar o portal expirou',
  'a senha do cofre judicial A1 é obrigatória', 'senha do gov.br não-informada', 'a senha do cofre judicial A1 foi alterada em 26/12/2026 às 10:30', 'senha alterada em: 26/12/2026', 'senha do PJe - 26/12/2026', 'senha do PJe - 5',
  'senha do portal do advogado - e-mail não confirmado', 'token do usuário expirado: 3', 'chave do registro A1 inválida: 5', 'senha do usuário bloqueada após tentativas: 12345',
  'docker run -u 1000:1000 imagem', 'docker run -p 8080:80 imagem', 'docker login registro.example.test', 'docker login --password-stdin', 'docker login; docker run -p 8080:80 imagem', 'docker login recusado: erro 500',
  'protocolo 2026.0001234-5 de 26/12/2026 às 10:30', 'valor da causa - R$ 1.234.567,89', 'versão 3.6.1-r40e.1'
];

test('REV40D-OBS-06: as frases e o comando apontados saem do relato, e o texto útil continua', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `redigir de novo não muda: ${expected}`);
    assert.equal(redact(`Falha ao entrar.\n${input}\nFim do relato`), `Falha ao entrar.\n${expected}\nFim do relato`);
  }
  for (const input of KEPT) assert.equal(redact(input), input);
  assert.equal(serverRedact, redact, 'o servidor usa a mesma função da tela');
});

test('REV40D-OBS-06: redigir de novo não muda combinações dos formatos novos, e texto repetido não trava', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, 'senha', 'do', 'gov.br', 'Dra.', '(provisória)', '(', ')', ' - ', ':', '=', 'é', 'A1', 'judicial', 'para', 'acessar', 'docker login', ' -p ', '"', "'", '[removido]', '\n'];
  let seed = 4006;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
  for (let round = 0; round < 3000; round += 1) {
    const input = Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
  }
  for (const unit of ['senha do gov.br ', 'senha da Dra. Teste ', 'senha (x) ', 'senha (', 'senha a.b.c.d ', 'senha do a judicial A1 ', 'senha para acessar o x ', 'dra. x ', 'senha - ', 'docker login ', 'docker login -u a ', 'sshpass -p ', 'a'.repeat(35)]) {
    const text = unit.repeat(Math.ceil(60_000 / unit.length));
    const start = performance.now();
    redact(text);
    assert.ok(performance.now() - start < 2_000, `${JSON.stringify(unit)}: ${(performance.now() - start).toFixed(0)} ms`);
  }
});
