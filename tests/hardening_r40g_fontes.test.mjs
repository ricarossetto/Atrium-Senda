/** Rodada 40G — separadores que ainda deixavam passar o CNJ e a OAB particulares, e valor ocultado a mais no detalhe das fontes: REV40F-OBS-06. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { neutralizeSourceDetails } from '../lib/office/monitoring-scope.mjs';
import { postJson } from './helpers.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';
import { OFFICE_TERM, privateTerm, TOKEN } from './r40e-office.mjs';

const CNJ = '5007777-12.2099.8.21.0001';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const SOURCES = ['djen-cnj', 'datajud-cnj', 'eproc', 'coletor', 'domicilio', 'inpi'];
const personal = (owner, number) => [
  { id: 'termo-processo', type: 'process', name: 'Processo acompanhado', processNumber: CNJ.replace(/\D/g, ''), active: true, scope: 'private', privateOwnerUserId: owner },
  privateTerm(owner, number)
];
const joined = gap => CNJ.replace(/[-.]/g, gap);
const CNJ_FORMATS = [joined(';'), joined('|'), joined(' ; '), joined(' | '), joined(';').slice(0, 15), joined('|').slice(0, 15), `processo ${joined(';')}`];
const OAB_FORMATS = ['777|888', '777 | 888', '777+888', '(777)888', '(777) 888', '777888 linhas', '777|888/SP', 'SP 777+888', 'OAB 777|888', 'OAB/SP (777)888', 'inscrição 777+888'];
const leaks = text => /5007777|777[^\p{L}\d]{0,3}888/u.test(text);
const clean = (detail, state, id = 'djen-cnj') => neutralizeSourceDetails([{ id, detail }], state)[0].detail;
const stateWith = number => ({ terms: [OFFICE_TERM, ...personal('dona', number)], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }] });

test('REV40F-OBS-06: CNJ e OAB particulares saem com os separadores apontados, em qualquer fonte', () => {
  const state = stateWith();
  for (const id of SOURCES) {
    for (const format of [...CNJ_FORMATS, ...OAB_FORMATS]) {
      const detail = clean(`Falha em ${format}: HTTP 400`, state, id);
      assert.equal(leaks(detail), false, `${id}: ${format} → ${detail}`);
      assert.match(detail, /^Falha em .*(?:monitoramento privado|termo monitorado)(?: linhas)?: HTTP 400$/, format);
      assert.equal(clean(detail, state, id), detail, 'aplicar de novo não muda');
    }
    // O mesmo formato com número do escritório ou de ninguém continua.
    for (const kept of [`processo ${OFFICE_CNJ.replace(/[-.]/g, ';')} sem resposta`, `${OFFICE_CNJ.replace(/[-.]/g, '|')} lido`, 'páginas 111|222', '(111)222', '111+222 = 333', '111222 linhas']) assert.equal(clean(kept, state, id), kept, `${id}: ${kept}`);
  }
});

test('REV40F-OBS-06: timeout, porta e valor continuam, mesmo com o número da inscrição particular', () => {
  const state = stateWith('12345');
  for (const id of SOURCES) {
    for (const kept of [
      'timeout 12345', 'Timeout: 12345', 'timeout de 12345 ms', 'timeout=12345', 'porta 12345', 'porta: 12345 fechada', 'connect ECONNREFUSED 127.0.0.1:12345', 'localhost:12345 recusou a conexão',
      'valor 12,345', 'valor 12.345', 'valor 12345', 'valor de 12,345', 'valor R$ 12.345', 'R$ 12.345', '12,345 ms', 'duração 12345 ms', '12345 registros lidos'
    ]) assert.equal(clean(kept, state, id), kept, `${id}: ${kept}`);
    for (const hidden of ['falha em 12345', 'inscrição 12345 ms', 'OAB 12345 registros', 'valor da inscrição 12345', 'porta da OAB 12345', 'porta 12345/SP', 'timeout OAB/SP 12345', 'transporta 12345', '12|345', '12,345', '12345 linhas']) {
      assert.equal(/12[^\p{L}\d]?345/u.test(clean(hidden, state, id)), false, `${id}: ${hidden}`);
    }
  }
  const start = performance.now();
  for (const unit of ['777|', '777+888+', '(777)', '(777', '777888 ', '777888 linhas ', '5007777;12;', '5007777 | 12 | ', 'timeout ', 'porta 777888 ', 'valor ', '127.0.0.1:']) clean(`${unit.repeat(5_000)}123`, stateWith());
  assert.ok(performance.now() - start < 2_000, `${(performance.now() - start).toFixed(0)} ms`);
});

test('REV40F-OBS-06: pelas rotas, nenhum perfil da equipe lê os formatos novos, e a porta continua', async () => {
  const { context, people } = await officeWithMembers(['associada', 'gestor', 'estagiario'], { env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  try {
    const { associada, gestor, estagiario, titular } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(...personal(associada.id)); });
    const detail = `porta 777888 | ${[...CNJ_FORMATS, ...OAB_FORMATS].join(' / ')}`;
    const sources = SOURCES.slice(0, 4).map(id => ({ id, name: id, status: 'attention', detail, lastCheck: '2026-12-26T10:00:00.000Z' }));
    const res = await postJson(context.url('/api/ingest'), { sources }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(res.status, 200, await res.clone().text());
    await titular.save(state => { state.sources = sources; });
    for (const person of [titular, gestor, estagiario]) {
      let shown = 0;
      for (const route of ['/api/state', '/api/events', '/api/sync/status', '/api/integrations/judicial', '/api/system/diagnostic']) {
        const answer = await (await person.get(route)).text();
        if (answer.includes('porta 777888')) shown += 1;
        assert.equal(leaks(answer.replaceAll('porta 777888', '')), false, `${person.name} em ${route}`);
      }
      assert.ok(shown >= 2, `${person.name}: a porta continua visível`);
    }
  } finally {
    await context.end();
  }
});
