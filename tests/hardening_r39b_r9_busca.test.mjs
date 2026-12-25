/**
 * Rodada 39B-R9 — REV39B-R8-OBS-01: telefone e intervalo com traço depois de "senhas:" continuam localizáveis;
 * o par de números que é senha continua oculto.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SEARCH_INDEX_VERSION } from '../lib/search-index.mjs';
import { hideSecrets } from '../lib/search-secrets.mjs';
import { assertCases } from './search-secrets-cases.mjs';

/** Confere o texto mascarado, e que ocultar de novo não muda nada. */
function assertHidden(cases) {
  for (const [text, expected] of cases) {
    assert.equal(hideSecrets(text), expected, text);
    assert.equal(hideSecrets(expected), expected, `de novo: ${expected}`);
  }
}
const assertVisible = texts => assertHidden(texts.map(text => [text, text]));

test('OBS-01: telefone com traço na lista de senhas continua localizável, e a senha, não', async () => {
  await assertCases([
    ['Senhas: pardal; WhatsApp do cliente (51) 99999-8888', ['pardal'], ['whatsapp', '99999-8888']],
    ['Login/Senha: maria / abc123, telefone (51) 3333-4444 falar com Osvaldo', ['maria', 'abc123'], ['3333-4444', 'osvaldo']],
    ['Senhas de acesso: pedir ao suporte, fone 4004-0001', [], ['suporte', '4004-0001']]
  ]);
  assertHidden([
    ['Senhas: pardal; (51) 99999-8888', 'Senhas: [oculto]; (51) 99999-8888'],
    ['Senhas: pardal; 51 99999-8888', 'Senhas: [oculto]; 51 99999-8888'],
    ['Senhas: pardal; telefone - 4004-0001', 'Senhas: [oculto]; telefone - 4004-0001'],
    ['Senhas: pardal, fones 4004-0001 / 4004-0002; rubro, 1234-5678', 'Senhas: [oculto], fones 4004-0001 / 4004-0002; rubro, [oculto]'],
    ['Senhas:\npardal\n(51) 3333-4444\n- rubro', 'Senhas:\n[oculto]\n(51) 3333-4444\n- [oculto]'],
    ['Senhas:\n1. pardal\n2. rubro, fone 4004-0001', 'Senhas:\n1. [oculto]\n2. [oculto], fone 4004-0001']
  ]);
});

test('OBS-01: intervalo de senhas de atendimento continua localizável', () => assertVisible([
  'Senhas emitidas: 1000-1500', 'Senhas emitidas: 1000-1500 por dia', 'Distribuição de senhas: 1000-1500 por dia', 'Distribuição de senhas: 1000-1500',
  'Senhas distribuídas no fórum: 1000-1500', 'Fila de senhas: 1000-1500', 'Senhas bancárias: 1234-5678 ações'
]));

test('OBS-01: o par de números que é senha continua oculto', () => assertHidden([
  ['Senha banco: 1234-5678', 'Senha banco: [oculto]'],
  ['Senha banco: 1234/5678', 'Senha banco: [oculto]'],
  ['Senhas banco: 1234-5678', 'Senhas banco: [oculto]'],
  ['Senhas: pardal, 1234-5678', 'Senhas: [oculto], [oculto]'],
  ['Senhas: 1234-5678, 8765-4321', 'Senhas: [oculto], [oculto]'],
  ['Senhas: pardal, 1234-5678 (Benedito)', 'Senhas: [oculto], [oculto]'],
  ['Senhas: pardal, 1234-5678 e 8765-4321', 'Senhas: [oculto], [oculto]'],
  ['Senhas: pardal, eproc 1234-5678', 'Senhas: [oculto], [oculto]'],
  ['O cliente informou as senhas: 1234-5678', 'O cliente informou as senhas: [oculto]'],
  ['Login/Senha: 1234-5678 / 8765-4321', 'Login/Senha: [oculto] / [oculto]'],
  // Só o plural é senha de fila: a emitida no singular pode ser a do acesso.
  ['Emissão de senha banco: 1234-5678', 'Emissão de senha banco: [oculto]']
]));

test('OBS-01: o índice em memória é refeito com as regras novas', () => assert.ok(SEARCH_INDEX_VERSION >= 15));
