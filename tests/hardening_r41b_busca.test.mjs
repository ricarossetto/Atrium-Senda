/**
 * Rodada 41B — a busca e as listas de senhas: REV39B-R11-OBS-01 (telefone sem traço) e o caso simples de
 * REV39B-R11-OBS-03 (anotação de fila na linha de baixo do intervalo).
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { SEARCH_INDEX_VERSION } from '../lib/search-index.mjs';
import { hideSecrets } from '../lib/search-secrets.mjs';

const SECRET = 'Rubro@77';

test('REV39B-R11-OBS-01: telefone escrito de qualquer jeito não encerra a lista, e a senha seguinte fica oculta', () => {
  for (const phone of [
    'Osvaldo (51) 99999-8888', '51 99999-8888', 'Osvaldo 51999998888', 'Osvaldo +5551999998888', 'Osvaldo 5551999998888', 'Osvaldo 99999.8888',
    'Osvaldo 5133334444', 'fone 40040001', 'whatsapp 999998888', 'Celular: 99999 8888'
  ]) {
    for (const heading of ['Lista de senhas:', 'Senhas:\neproc: Abc@1234']) {
      const text = hideSecrets(`${heading}\n${phone}\ngov.br: ${SECRET}`);
      assert.ok(!text.includes(SECRET), `${phone}: ${text}`);
      assert.match(text, /gov\.br: \[oculto\]$/, phone);
    }
  }
});

test('REV39B-R11-OBS-01: a linha comum continua encerrando a lista, e texto fora dela não muda', () => {
  for (const line of ['Reunião marcada com o cliente na semana que vem', 'fone combinado com o cliente', 'Protocolo 123 do cartório central']) {
    const text = `Senhas:\neproc: Abc@1234\n${line}\nValor pago: R$ 100,00 em dinheiro`;
    assert.ok(hideSecrets(text).endsWith(`${line}\nValor pago: R$ 100,00 em dinheiro`), hideSecrets(text));
  }
  for (const text of ['Telefone do cliente: 51999998888', 'Processo 5000307-90.2026.8.21.0001 e fone 40040001', 'CPF 00000000000 conferido']) assert.equal(hideSecrets(text), text);
});

test('REV39B-R11-OBS-03: "Balcão", "Manhã" e "Preferencial" embaixo do intervalo de fila continuam na busca', () => {
  for (const label of ['Senhas do dia', 'Senhas disponíveis', 'Lista de senhas']) {
    for (const note of ['Balcão', 'Manhã', 'Preferencial', 'balcão', 'Distribuídas']) {
      const text = `${label}: 1000-1500\n${note}`;
      assert.equal(hideSecrets(text), text);
    }
    // A palavra que não é anotação de fila pode ser a senha, também depois de uma anotação.
    for (const secret of ['rubro', 'Balcão\nrubro', '7391-6284']) assert.match(hideSecrets(`${label}: 1000-1500\n${secret}`), /\[oculto\]$/, secret);
  }
});

test('REV39B-R11-OBS-01: o índice em memória é refeito com a regra nova', () => assert.ok(SEARCH_INDEX_VERSION >= 19));
