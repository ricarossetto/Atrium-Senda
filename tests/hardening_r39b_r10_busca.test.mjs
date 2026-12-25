/**
 * Rodada 39B-R10 — REV39B-R9-BLK-01: a senha anotada na mesma linha de um telefone com DDD fica oculta, e o telefone
 * sozinho na linha continua localizável.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SEARCH_INDEX_VERSION } from '../lib/search-index.mjs';
import { hideSecrets } from '../lib/search-secrets.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';
import { assertCases } from './search-secrets-cases.mjs';

/** Confere o texto mascarado, e que ocultar de novo não muda nada. */
function assertHidden(cases) {
  for (const [text, expected] of cases) {
    assert.equal(hideSecrets(text), expected, text);
    assert.equal(hideSecrets(expected), expected, `de novo: ${expected}`);
  }
}
const assertVisible = texts => assertHidden(texts.map(text => [text, text]));
const PHONE = '(51) 99999-8888';

test('BLK-01: na lista de senhas, a linha com telefone e DDD não mostra a senha', async () => {
  assertHidden([
    [`Senhas:\nINSS: pardal77\ngov.br: Abc123, celular ${PHONE}`, `Senhas:\nINSS: [oculto]\ngov.br: [oculto], celular ${PHONE}`],
    [`Senhas:\npardal\n1. Abc123 ${PHONE}`, 'Senhas:\n[oculto]\n1. [oculto]'],
    [`Senhas:\npardal\nGmail: Rubro@77 cel ${PHONE}`, 'Senhas:\n[oculto]\nGmail: [oculto]'],
    [`Senhas:\npardal\nBradesco: 4821 ${PHONE}`, `Senhas:\n[oculto]\nBradesco: [oculto] ${PHONE}`],
    [`Login/Senha:\nmaria / abc123\nosvaldo / Rubro@77 ${PHONE}`, `Login/Senha:\n[oculto] / [oculto]\nosvaldo / [oculto] ${PHONE}`]
  ]);
  await assertCases([
    [`Senhas:\nINSS: pardal77\ngov.br: Abc123, celular ${PHONE}`, ['pardal77', 'abc123'], ['celular', '99999-8888']],
    [`Senhas:\npardal\n1. Abc123 ${PHONE}`, ['pardal', 'abc123'], ['senhas']],
    [`Senhas:\npardal\nBradesco: 4821 ${PHONE}`, ['4821'], ['bradesco', '99999-8888']]
  ]);
});

test('BLK-01: o lugar do telefone na linha, o nome dele e o começo da lista não mudam o resultado', () => assertHidden([
  [`Senhas:\npardal\n${PHONE} - Abc123`, 'Senhas:\n[oculto]\n(51) [oculto] - [oculto]'],
  [`Senhas:\npardal\n${PHONE} Abc123`, 'Senhas:\n[oculto]\n(51) [oculto]'],
  [`Senhas:\npardal\nAbc123, ${PHONE}, 4821`, `Senhas:\n[oculto]\n[oculto], ${PHONE}, [oculto]`],
  [`Senhas:\npardal\ngov.br: cavalo azul ${PHONE}`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  [`Senhas:\npardal\ngov.br: "cavalo azul" ${PHONE}`, `Senhas:\n[oculto]\ngov.br: [oculto] ${PHONE}`],
  [`Senhas são as seguintes\npardal\ngov.br: Abc123 ${PHONE}`, 'Senhas são as seguintes\n[oculto]\ngov.br: [oculto]'],
  // "fone" e "telefone" também anunciam número que não é senha: não valem para a senha escrita antes deles.
  [`Senhas:\npardal\ngov.br: Abc123 fone ${PHONE}`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  [`Senhas:\npardal\ngov.br: 482133 telefone ${PHONE}`, 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  [`Senhas:\npardal\nAbc123 tel. ${PHONE}`, `Senhas:\n[oculto]\n[oculto] tel. ${PHONE}`],
  ['Senhas:\npardal\ngov.br: Abc123 telefone 4004-0001', 'Senhas:\n[oculto]\ngov.br: [oculto]'],
  // A primeira senha na mesma linha do rótulo.
  [`Senhas: pardal\ngov.br: Abc123, celular ${PHONE}`, `Senhas: [oculto]\ngov.br: [oculto], celular ${PHONE}`],
  [`Senhas: pardal\n2. Abc123 ${PHONE}`, 'Senhas: [oculto]\n2. [oculto]'],
  [`Senhas: pardal\nrubro77 ${PHONE}\n1. ligar para Osvaldo ${PHONE}`, `Senhas: [oculto]\n[oculto] ${PHONE}\n1. ligar para Osvaldo ${PHONE}`]
]));

test('BLK-01: a linha que só tem telefone continua localizável e não encerra a lista', async () => {
  for (const line of [
    '(51) 3333-4444', `${PHONE} (51) 3333-4444`, `${PHONE} / (51) 3333-4444`, `1. ${PHONE}`, `1. telefone ${PHONE}`, `WhatsApp: ${PHONE}`, `Telefone do Osvaldo: ${PHONE}`,
    `Osvaldo ${PHONE}`, `${PHONE} Osvaldo`, `1. ligar para Osvaldo ${PHONE}`, `gov.br: protocolo 123456, fone ${PHONE}`
  ]) assertHidden([[`Senhas:\npardal\n${line}\n- rubro`, `Senhas:\n[oculto]\n${line}\n- [oculto]`]]);
  assertHidden([[`Senhas: pardal; ${PHONE}`, `Senhas: [oculto]; ${PHONE}`]]);
  assertVisible([`Contatos:\nOsvaldo: ${PHONE}\nBradesco: 4004-0001`]);
  await assertCases([
    ['Senhas:\npardal\n(51) 3333-4444\n- rubro', ['pardal', 'rubro'], ['3333-4444']],
    ['Senhas: pardal; WhatsApp do cliente (51) 99999-8888', ['pardal'], ['whatsapp', '99999-8888']]
  ]);
});

test('BLK-01: pela rota real, o titular localiza o telefone e não vê a senha que o estagiário anotou ao lado', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const { state, revision } = await (await fetch(`${server.baseUrl}/api/state`, { headers: intern })).json();
    const text = `Senhas:\nINSS: pardal77\ngov.br: Rubro#2026, celular ${PHONE}`;
    const task = { id: 'acessos', title: 'Acessos do cliente', notes: text, description: text };
    const saved = await postJson(`${server.baseUrl}/api/state`, { state: { ...state, tasks: [...(state?.tasks || []), task] }, revision }, intern);
    assert.equal(saved.status, 200, await saved.text());
    const search = async query => {
      const response = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent(query)}`, { headers: owner });
      assert.equal(response.status, 200);
      return (await response.json()).results;
    };
    for (const secret of ['Rubro#2026', 'rubro', 'pardal77']) assert.deepEqual(await search(secret), [], secret);
    for (const query of ['99999-8888', 'celular', 'Acessos do cliente']) {
      const results = await search(query);
      assert.deepEqual(results.map(item => item.id), ['acessos'], query);
      assert.doesNotMatch(JSON.stringify(results), /rubro|2026|pardal/i);
    }
    assert.match(JSON.stringify(await search('99999-8888')), /gov\.br: \[oculto\], celular \(51\) 99999-8888/);
  } finally {
    await server.stop();
  }
});

test('BLK-01: o índice em memória é refeito com as regras novas', () => assert.ok(SEARCH_INDEX_VERSION >= 16));
