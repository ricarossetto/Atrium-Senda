/** Rodada 40F — formatos de CNJ e de OAB que ainda passavam no detalhe das fontes, e medida ocultada a mais: REV40E-OBS-07. */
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
const CNJ_FORMATS = [CNJ.replace(/[-.]/g, ':'), CNJ.replace(/[-.]/g, ' : '), CNJ.replace('-', ':'), CNJ.replaceAll('.', ':'), CNJ.replace(/[-.]/g, ', '), `processo ${CNJ.replace(/[-.]/g, ':')}`, CNJ.replace(/[-.]/g, ':').slice(0, 15), `processo ${CNJ.replace(/[-.]/g, ':').slice(0, 10)}`];
const OAB_FORMATS = ['777, 888', '777/888', '777,888', '777 / 888', '777;888', '777:888', 'OAB 777, 888', 'OAB/SP 777/888', 'OAB nº 777,888', '777, 888/SP', '777/888-SP', 'SP 777/888', 'inscrição 777, 888'];
const leaks = text => /5007777|777[\s.,;:/_-]{0,3}888/.test(text);
const clean = (detail, state, id = 'djen-cnj') => neutralizeSourceDetails([{ id, detail }], state)[0].detail;
const stateWith = number => ({ terms: [OFFICE_TERM, ...personal('dona', number)], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }] });

test('REV40E-OBS-07: CNJ com dois-pontos e OAB com vírgula ou barra saem, em qualquer fonte', () => {
  for (const id of SOURCES) {
    for (const format of [...CNJ_FORMATS, ...OAB_FORMATS]) {
      const detail = clean(`Falha em ${format}: HTTP 400`, stateWith(), id);
      // No INPI, o número de processo cortado fica como estava: lá ele tem nove dígitos.
      if (id === 'inpi' && format === CNJ_FORMATS.at(-1)) continue;
      assert.equal(leaks(detail), false, `${id}: ${format} → ${detail}`);
      assert.match(detail, /^Falha em .*(?:monitoramento privado|termo monitorado): HTTP 400$/, format);
    }
  }
});

test('REV40E-OBS-07: medida e quantidade continuam, mesmo quando o número é o da inscrição particular', () => {
  const state = stateWith('12345');
  for (const id of SOURCES) {
    for (const kept of [
      'duração 12345 ms', 'duração 12.345 ms', 'duração 12 345 ms', 'duração: 12345ms', 'resposta em 12345 s', '12345 bytes lidos', '12345 KB', '12345 registros lidos', 'leitura de 12.345 registros', '12345 milissegundos',
      'erro 500/PR', 'edital 2026/RS', 'lote 54321-SP', 'das 10:20:30 às 11:20:30', 'páginas 777, 888', 'fração 777/888', `processo ${OFFICE_CNJ.replace(/[-.]/g, ':')} sem resposta`, 'OAB/RS 111.222: coleta parcial'
    ]) assert.equal(clean(kept, state, id), kept, `${id}: ${kept}`);
    // Fora de uma medida, o número continua saindo.
    for (const hidden of ['falha em 12345', 'inscrição 12345 ms', 'OAB 12345 registros', '12345/SP', '12.345', 'termo 12345 s', '12345 msg', '12345 horário']) assert.equal(/12\.?345/.test(clean(hidden, state, id)), false, `${id}: ${hidden}`);
  }
  assert.equal(clean('lote 12345-SP', stateWith()), 'lote 12345-SP');
  const start = performance.now();
  for (const unit of ['777, ', '777/888/', '777:', '5007777:12:', '5007777 : 12 : ', '777888 m', 'OAB 777, ']) clean(`${unit.repeat(5_000)}123`, stateWith());
  assert.ok(performance.now() - start < 2_000, `${(performance.now() - start).toFixed(0)} ms`);
});

test('REV40E-OBS-07: pelas rotas, nenhum perfil da equipe lê os formatos novos, e a duração continua', async () => {
  const { context, people } = await officeWithMembers(['associada', 'gestor', 'estagiario'], { env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  try {
    const { associada, gestor, estagiario, titular } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(...personal(associada.id)); });
    const detail = `duração 777888 ms | ${[...CNJ_FORMATS, ...OAB_FORMATS].join(' | ')}`;
    const sources = SOURCES.slice(0, 4).map(id => ({ id, name: id, status: 'attention', detail, lastCheck: '2026-12-26T10:00:00.000Z' }));
    const res = await postJson(context.url('/api/ingest'), { sources }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(res.status, 200, await res.clone().text());
    await titular.save(state => { state.sources = sources; });
    for (const person of [titular, gestor, estagiario]) {
      let shown = 0;
      for (const route of ['/api/state', '/api/events', '/api/sync/status', '/api/integrations/judicial', '/api/system/diagnostic']) {
        const answer = (await (await person.get(route)).text());
        if (answer.includes('duração 777888 ms')) shown += 1;
        assert.equal(leaks(answer.replaceAll('duração 777888 ms', '')), false, `${person.name} em ${route}`);
      }
      assert.ok(shown >= 2, `${person.name}: a duração continua visível`);
    }
  } finally {
    await context.end();
  }
});
