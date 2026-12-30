/** Rodada 40I — REV40H-OBS-07: OAB particular ligada por "E", vírgula e "e", "ou" ou entidade de HTML no detalhe das fontes. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { neutralizeSourceDetails } from '../lib/office/monitoring-scope.mjs';

const SOURCES = ['djen-cnj', 'datajud-cnj', 'eproc', 'coletor', 'domicilio', 'inpi'];
const term = (number, more) => ({ id: `t-${number}`, name: 'Advogada Teste', oabUf: 'SP', oabNumber: number, active: true, ...more });
const state = { terms: [term('777888', { scope: 'private', privateOwnerUserId: 'dona' }), term('111222', { scope: 'office' })], processes: [] };
const clean = (detail, id = 'djen-cnj') => neutralizeSourceDetails([{ id, detail }], state)[0].detail;
const FORMATS = ['777 E 888', '777, e 888', '777, E 888', '777; e 888', '777 ou 888', '777 OU 888', '777, ou 888', '777 e/ou 888', '777 &amp; 888', '777&amp;888', '777&nbsp;888', '777 &#38; 888', '777 &#x26; 888', '777 ou\n888', '777,\ne 888', '(777 ou 888)', 'OAB 777 ou 888', 'OAB/SP 777 E 888', '777 e 888/SP'];

test('REV40H-OBS-07: a OAB particular sai em todos os formatos, e os outros números continuam', () => {
  for (const id of SOURCES) {
    for (const format of FORMATS) {
      const detail = clean(`Falha em ${format}: HTTP 400`, id);
      assert.match(detail, /^Falha em .*(?:monitoramento privado|termo monitorado).*: HTTP 400$/, `${id}: ${JSON.stringify(format)} → ${detail}`);
      assert.doesNotMatch(detail, /777|888/, `${id}: ${format}`);
      assert.equal(clean(detail, id), detail, 'aplicar de novo não muda');
    }
    for (const kept of ['777 ou 889', '111 ou 222', '111 &amp; 222', '777 ou 888 registros lidos', 'limite 777 ou 888', '777 em 888', '777 eu 888', '777 ouro 888', '777 e outros 888', '1777 ou 888', '777 ou 8881', '777 &amp; x 888']) assert.equal(clean(kept, id), kept, `${id}: ${kept}`);
  }
});

test('REV40H-OBS-07: detalhe repetitivo não atrasa a leitura', () => {
  const start = performance.now();
  for (const unit of ['777 E ', '777, e ', '777 ou ', '777 &amp; ', '777&', '777 &#', '777 ou 888 ', '777 e/']) clean(`${unit.repeat(5_000)}123`);
  assert.ok(performance.now() - start < 2_000, `${(performance.now() - start).toFixed(0)} ms`);
});
