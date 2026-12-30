/**
 * Rodada 39B-R4 — REV39B-R3-OBS-04: a busca oculta a senha nas formas comuns de anotação e continua
 * achando a providência escrita ao lado da palavra "senha".
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { hideSecrets } from '../lib/search-secrets.mjs';
import { assertCases } from './search-secrets-cases.mjs';

test('OBS-04: os formatos apontados na revisão ficam ocultos', () => assertCases([
  ['Senha eproc: Abc123', ['abc123'], ['senha eproc']],
  ['Senha INSS: Abc123', ['abc123'], ['senha inss']],
  ['senha gov.br: Abc123', ['abc123'], ['gov.br']],
  ['Senha Gmail - Abc123', ['abc123'], ['gmail']],
  ['senha é: Abc123', ['abc123'], ['senha']],
  ['Senhas: Abc123', ['abc123'], ['senhas']],
  ['Login/Senha: maria / Abc123', ['maria', 'abc123'], ['login']],
  ['Senha Abc123', ['abc123'], ['senha']],
  ['PIN 4821', ['4821'], ['pin']],
  ['senha é a mesma do eproc: Abc123', ['abc123'], ['mesma do eproc']]
]));

test('OBS-04: a providência apontada na revisão e outras parecidas continuam localizáveis', () => assertCases([
  ['Cliente esqueceu a senha do portal: ligar para Leopoldina', [], ['ligar', 'leopoldina']],
  ['Senha - reunião com Leopoldina', [], ['reunião', 'leopoldina']],
  ['Esqueceu a senha: ligar para Leopoldina', [], ['leopoldina']],
  ['Senha eproc: aguardando o cliente Benedito', [], ['benedito']],
  ['Senha do portal - consulta marcada com Osvaldo', [], ['consulta', 'osvaldo']],
  ['Senha - cliente não lembra, avisar Osvaldo', [], ['lembra', 'osvaldo']],
  ['Senha alterada: cliente Benedito ciente', [], ['benedito']],
  ['Login e senha: enviar para Leopoldina', [], ['leopoldina']],
  ['Senhas vencidas - avisar Benedito', [], ['benedito']],
  ['Recuperar senha do INSS: agendar atendimento com Leopoldina', [], ['leopoldina']],
  ['Token A3: certificado da advogada Jade', [], ['certificado', 'jade']]
]));

test('OBS-04: variações de lugar, plural, par de acesso e valor sem separador', () => assertCases([
  ['Senha Meu INSS: rubro negro', ['rubro', 'negro'], ['meu inss']],
  ['Senha eproc do TRF4: tom bo raso; perito Osvaldo', ['raso'], ['trf4', 'osvaldo']],
  ['Senha do eproc é: pardal', ['pardal'], ['eproc']],
  ['Senhas: eproc Abc123, gov.br Xyz789; perito Osvaldo', ['abc123', 'xyz789'], ['osvaldo']],
  ['Senhas - eproc Abc123, INSS Xyz789, falar com Benedito', ['abc123', 'xyz789'], ['benedito']],
  ['Senhas: “verde, limão”, Abc123', ['verde', 'limão', 'abc123'], ['senhas']],
  ['Login e senha: maria.silva - Abc123, perito Osvaldo', ['maria.silva', 'abc123'], ['osvaldo']],
  ['Usuário/senha: maria Abc123', ['maria', 'abc123'], ['usuário']],
  ['Senha/Login: Abc123 / maria', ['abc123', 'maria'], ['login']],
  ['Senha do portal Abc123 do cliente Osvaldo', ['abc123'], ['portal', 'osvaldo']],
  ['senha alterada para Abc@123', ['abc@123'], ['alterada']],
  ['PIN do certificado 4821', ['4821'], ['certificado']],
  ['senha nova 482190', ['482190'], ['nova']],
  ['A senha que o cliente passou: Abc123', ['abc123'], ['cliente passou']],
  ['senha é a mesma do eproc: 482190', ['482190'], ['mesma do eproc']],
  ['Esqueceu a senha: ligar e informar Abc123', ['abc123'], ['esqueceu']]
]));

test('OBS-04: data, processo, e-mail, telefone e sigla perto de "senha" não são confundidos com ela', () => assertCases([
  ['Senha do processo 5001234-56.2024.4.04.7100', [], ['5001234-56.2024.4.04.7100']],
  ['Cliente trocou a senha em 12/03/2026 com Osvaldo', [], ['12/03/2026', 'osvaldo']],
  ['Senha renovada em 2026', [], ['2026']],
  ['Cliente pediu senha às 14h30', [], ['14h30']],
  ['Senha 2ª via solicitada', [], ['2ª via']],
  ['senha enviada para cliente@example.test', [], ['cliente@example.test']],
  ['Cliente sem senha, ligar 51999990000', [], ['51999990000']],
  ['Senha TRF4 vencida', [], ['trf4']],
  ['Retirar senha 45 no balcão', [], ['45', 'balcão']],
  ['A senha está correta!', [], ['correta']],
  ['Ele desenha Projeto2 bem', [], ['projeto2']]
]));

test('OBS-04: ocultar de novo um texto já ocultado não muda nada', () => {
  for (const text of ['Senhas: eproc Abc123, gov.br Xyz789; perito', 'Login/Senha: maria / Abc123 - ligar', 'Senha Abc123 Xyz789', 'senha é a mesma do eproc: Abc123 (ver)']) {
    const hidden = hideSecrets(text);
    assert.match(hidden, /\[oculto\]/);
    assert.equal(hideSecrets(hidden), hidden);
  }
});

test('OBS-04: texto longo e repetitivo não prende a indexação', () => {
  const size = 200_000;
  const patterns = ['senha do ', 'senhas ', 'senha a b c d ', 'login e senha ', 'senhas: a, ', 'pin de a de b ', 'senha é ', 'senha abc123 ', 'senha (a '];
  const texts = [...patterns.map(pattern => pattern.repeat(size / pattern.length)), `senhas: ${', '.repeat(size / 2)}`, `senha ${'a'.repeat(size)}`, `login${' '.repeat(size)}`, `senhas: "${'a'.repeat(size)}`];
  for (const text of texts) {
    let ms = Infinity;
    for (let attempt = 0; attempt < 3 && ms >= 750; attempt += 1) {
      const startedAt = performance.now();
      hideSecrets(text);
      ms = Math.min(ms, performance.now() - startedAt);
    }
    assert.ok(ms < 750, `“${text.slice(0, 20)}…” levou ${Math.round(ms)} ms`);
  }
});
