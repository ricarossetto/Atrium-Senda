/** Rodada 40C — detalhe de fonte não identifica termo privado em nenhum formato: REV40B-OBS-05. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { neutralizeSourceDetails } from '../lib/office/monitoring-scope.mjs';
import { postJson } from './helpers.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';

const CNJ = '5007777-12.2099.8.21.0001';
const DIGITS = CNJ.replace(/\D/g, '');
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const MEMBER_CNJ = '5002222-20.2099.8.21.0001';
const TOKEN = 'token-coletor-sintetico-r40c';
const personal = owner => [
  { id: 'termo-processo', type: 'process', name: 'Processo acompanhado', processNumber: DIGITS, active: true, scope: 'private', privateOwnerUserId: owner },
  { id: 'termo-oab', type: 'oab', name: 'Advogada Particular', registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP', active: true, scope: 'private', privateOwnerUserId: owner }
];
const OFFICE_TERM = { id: 'termo-escritorio', type: 'oab', name: 'Advogada Teste', registration: 'OAB/RS 111222', oabNumber: '111222', oabUf: 'RS', active: true, scope: 'office' };
const FORMATS = [
  'OAB/SP 777888', 'OAB SP 777888', 'OAB-SP 777.888', 'OAB/SP nº 777888', 'oab sp 777888', 'OAB 777888/SP', 'OAB nº 777.888 SP', 'OAB: 777888', '777888/SP', '777.888/SP', '777888-A/SP', 'SP 777888', 'inscrição 777888',
  CNJ, `processo ${CNJ}`, `processo nº ${CNJ}`, DIGITS, `processo ${DIGITS}`, CNJ.replace(/[.-]/g, ' '), CNJ.slice(0, 15)
];
const leaks = text => /5007777|777\.?888/.test(text);
const clean = (detail, state, id = 'djen-cnj') => neutralizeSourceDetails([{ id, detail }], state)[0].detail;

test('REV40B-OBS-05: todos os formatos de OAB e de CNJ saem, em qualquer fonte', () => {
  const state = { terms: [OFFICE_TERM, ...personal('dona')], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }, { id: 'q', number: MEMBER_CNJ, scope: 'private', privateOwnerUserId: 'dona' }] };
  for (const id of ['djen-cnj', 'datajud-cnj', 'datajud', 'eproc', 'domicilio', 'inpi']) {
    for (const format of FORMATS) {
      const detail = clean(`Falha em ${format}: HTTP 400`, state, id);
      assert.equal(leaks(detail), false, `${id}: ${format} → ${detail}`);
      assert.match(detail, /^Falha em .*: HTTP 400$/, 'o motivo continua');
    }
    // O termo já removido também não é mostrado quando o formato diz que é OAB ou processo.
    for (const format of ['OAB SP 777888', '777888/SP', CNJ, MEMBER_CNJ]) assert.equal(clean(`Falha em ${format}: HTTP 400`, { terms: [OFFICE_TERM] }, id), 'Falha em termo monitorado: HTTP 400', `${id}: ${format}`);
  }
});

test('REV40B-OBS-05: o que é do escritório, quantidades e datas continuam no detalhe', () => {
  const state = { terms: [OFFICE_TERM, ...personal('dona')], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }] };
  for (const kept of [
    'OAB/RS 111222: coleta parcial', 'OAB RS 111.222: coleta parcial', '111222/RS: coleta parcial', 'OAB 111222: coleta parcial', `Aviso DataJud: processo ${OFFICE_CNJ} sem resposta`,
    '123456 publicações lidas; 1234567 no total', '3/5 processos localizados; 12 atualizados; 2 falhas (rede)', 'Última leitura em 26/12/2026 às 10:30', 'gravado em 20261226103000', 'se 12345 registros mudarem', 'processo 1/3 lido'
  ]) assert.equal(clean(kept, state, 'datajud-cnj'), kept);
  assert.equal(clean('processo 912345678 sem resposta', state, 'inpi'), 'processo 912345678 sem resposta', 'número do INPI não é termo de publicação');
  assert.equal(clean('OAB/RS 777888 e OAB 777888', { terms: [...personal('dona'), { ...OFFICE_TERM, oabNumber: '777888', registration: 'OAB/RS 777888' }] }), 'OAB/RS 777888 e monitoramento privado', 'sem a UF, a dúvida fica com o termo privado');
  assert.deepEqual([neutralizeSourceDetails(undefined, state), neutralizeSourceDetails([null, { id: 'x' }], null)], [undefined, [null, { id: 'x' }]]);
  const start = performance.now();
  for (const unit of ['OAB ', '1', '111.', '1234567-', 'processo 1', '777888 ']) clean(unit.repeat(5_000), state);
  assert.ok(performance.now() - start < 2_000);
});

test('REV40B-OBS-05: pelas rotas, detalhe do coletor em qualquer fonte não identifica o termo privado', async () => {
  const { context, people } = await officeWithMembers(['associada', 'estagiario', 'operacoes'], { env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  try {
    const { associada, estagiario, operacoes, titular } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(...personal(associada.id)); });
    const detail = `Falhas: ${[...FORMATS, 'OAB/RS 111222'].join(' | ')}`;
    const sources = ['djen-cnj', 'datajud-cnj', 'eproc'].map(id => ({ id, name: id, status: 'attention', detail, lastCheck: '2026-12-26T10:00:00.000Z' }));
    const res = await postJson(context.url('/api/ingest'), { events: [], tasks: [], intimations: [], processes: [], contacts: [], sources }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(res.status, 200, await res.clone().text());
    await titular.save(state => { state.sources = sources; });
    for (const person of [titular, estagiario, operacoes]) {
      let shown = 0;
      for (const route of ['/api/state', '/api/events', '/api/sync/status', '/api/integrations/judicial', '/api/system/diagnostic']) {
        const answer = await (await person.get(route)).text();
        assert.equal(leaks(answer), false, `${person.name} em ${route}`);
        if (answer.includes('monitoramento privado') && answer.includes('OAB/RS 111222')) shown += 1;
      }
      assert.ok(shown >= 2, `${person.name}: o detalhe do escritório continua visível`);
    }
  } finally {
    await context.end();
  }
});
