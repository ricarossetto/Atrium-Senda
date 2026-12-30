/** Rodada 40H — OAB particular ligada por "e" ou quebrada em duas linhas, CNJ cortado no segundo grupo e número que é medida no detalhe das fontes: REV40G-OBS-06. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { neutralizeSourceDetails } from '../lib/office/monitoring-scope.mjs';
import { postJson } from './helpers.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';
import { OFFICE_TERM, privateTerm, TOKEN } from './r40e-office.mjs';

const CNJ = '5007777-12.2099.8.21.0001';
const REGISTERED = '5003333-10.2099.8.21.0001';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const SOURCES = ['djen-cnj', 'datajud-cnj', 'eproc', 'coletor', 'domicilio', 'inpi'];
const personal = (owner, number) => [
  { id: 'termo-processo', type: 'process', name: 'Processo acompanhado', processNumber: CNJ.replace(/\D/g, ''), active: true, scope: 'private', privateOwnerUserId: owner },
  privateTerm(owner, number)
];
const stateWith = number => ({ terms: [OFFICE_TERM, ...personal('dona', number)], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }, { id: 'q', number: REGISTERED, scope: 'private', privateOwnerUserId: 'dona' }] });
const clean = (detail, state, id = 'djen-cnj') => neutralizeSourceDetails([{ id, detail }], state)[0].detail;
const OAB_FORMATS = ['777 e 888', '(777 e 888)', 'OAB 777 e 888', '777 e\n888', '777\n888', '777\r\n888', '777.\n888', '7778\n88', 'OAB/SP 777\n888', 'OAB 77\n7888/SP'];
const CNJ_FORMATS = ['5007777;12', 'processo 5007777;12', '5007777|12;', '5007777 12', '5007777,12', '5007777.12', '5007777;12;2099', '5007777;12;20', '5003333;10'];
const leaks = text => /500[37]{4}|77\s?7[^\p{L}\d]{0,3}(?:e\s)?8/u.test(text);

test('REV40G-OBS-06: a OAB e o CNJ particulares saem com "e", quebra de linha e corte no segundo grupo', () => {
  const state = stateWith();
  for (const id of SOURCES) {
    for (const format of [...OAB_FORMATS, ...CNJ_FORMATS]) {
      const detail = clean(`Falha em ${format}: HTTP 400`, state, id);
      assert.equal(leaks(detail), false, `${id}: ${JSON.stringify(format)} → ${detail}`);
      assert.match(detail, /^Falha em .*(?:monitoramento privado|termo monitorado).*: HTTP 400$/);
      assert.equal(clean(detail, state, id), detail, 'aplicar de novo não muda');
    }
    // Número do escritório, de ninguém ou que é quantidade continua.
    for (const kept of ['777 e 889', '111 e 222', '777\n889', 'total 777\nlidos 888', '777 e 888 registros lidos', '5001111;10', '5004444;12', '5007777;13 itens', '5007777;99 de outro']) assert.equal(clean(kept, state, id), kept, `${id}: ${kept}`);
  }
  // O mesmo número é também do escritório: não há o que esconder.
  const both = stateWith(); both.processes.push({ id: 'r', number: REGISTERED, scope: 'office' });
  assert.equal(clean('Falha em 5003333;10', both), 'Falha em 5003333;10');
});

test('REV40G-OBS-06: limite, lote, porta e tempo continuam, mesmo com o número da inscrição particular', () => {
  const state = stateWith('12345');
  for (const id of SOURCES) {
    for (const kept of ['timeout após 12345', 'timeout após 12345 ms', 'porta TCP 12345', 'porta TCP/IP: 12345', 'limite 12345', 'limite: 12345', 'limite de 12345 atingido', 'limite máximo 12345', 'lote 12345', 'lote nº 12345 recusado', 'lotes 12345', 'erro 500/PR', 'edital 2026/RS', 'lote 54321-SP']) {
      assert.equal(clean(kept, state, id), kept, `${id}: ${kept}`);
    }
    for (const hidden of ['limite da OAB 12345', 'lote da inscrição 12345', 'lote OAB/SP 12345', 'porta 12345/SP', 'sublimite 12345', 'falha em 12345', '12345 lote', '12\n345', 'timeout após OAB 12345']) {
      assert.equal(/12\s?345/.test(clean(hidden, state, id)), false, `${id}: ${hidden}`);
    }
  }
  assert.equal(clean('lote 12345-SP', stateWith()), 'lote 12345-SP');
  const start = performance.now();
  for (const unit of ['777 e ', '777\n', '777 e 888 e ', '7\n', '5007777;12;', '5007777;', '5007777 12 ', 'limite de do em ', 'porta TCP TCP ', 'lote 777888 ', '1\n2']) clean(`${unit.repeat(5_000)}123`, stateWith());
  assert.ok(performance.now() - start < 2_000, `${(performance.now() - start).toFixed(0)} ms`);
});

test('REV40G-OBS-06: pelas rotas, nenhum perfil da equipe lê os formatos novos, e o limite continua', async () => {
  const { context, people } = await officeWithMembers(['associada', 'gestor', 'estagiario'], { env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  try {
    const { associada, gestor, estagiario, titular } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(...personal(associada.id)); });
    const detail = `limite 777888 | ${[...CNJ_FORMATS.slice(0, -1), ...OAB_FORMATS].join(' / ')}`;
    const sources = SOURCES.slice(0, 4).map(id => ({ id, name: id, status: 'attention', detail, lastCheck: '2026-12-26T10:00:00.000Z' }));
    const res = await postJson(context.url('/api/ingest'), { sources }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(res.status, 200, await res.clone().text());
    await titular.save(state => { state.sources = sources; });
    for (const person of [titular, gestor, estagiario]) {
      let shown = 0;
      for (const route of ['/api/state', '/api/events', '/api/sync/status', '/api/integrations/judicial', '/api/system/diagnostic']) {
        const answer = (await (await person.get(route)).text()).replaceAll('\\n', '\n').replaceAll('\\r', '\r');
        if (answer.includes('limite 777888')) shown += 1;
        assert.equal(leaks(answer.replaceAll('limite 777888', '')), false, `${person.name} em ${route}`);
      }
      assert.ok(shown >= 2, `${person.name}: o limite continua visível`);
    }
  } finally {
    await context.end();
  }
});
