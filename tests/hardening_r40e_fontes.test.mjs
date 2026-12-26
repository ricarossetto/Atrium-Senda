/** Rodada 40E — separadores de CNJ e de OAB que ainda passavam no detalhe das fontes, e lote ocultado a mais: REV40D-OBS-07. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { neutralizeSourceDetails } from '../lib/office/monitoring-scope.mjs';
import { postJson } from './helpers.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';

const CNJ = '5007777-12.2099.8.21.0001';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const TOKEN = 'token-coletor-sintetico-r40e';
const SOURCES = ['djen-cnj', 'datajud-cnj', 'datajud', 'eproc', 'coletor', 'domicilio', 'inpi'];
const OFFICE_TERM = { id: 'termo-escritorio', type: 'oab', name: 'Advogada Teste', registration: 'OAB/RS 111222', oabNumber: '111222', oabUf: 'RS', active: true, scope: 'office' };
const personal = owner => [
  { id: 'termo-processo', type: 'process', name: 'Processo acompanhado', processNumber: CNJ.replace(/\D/g, ''), active: true, scope: 'private', privateOwnerUserId: owner },
  { id: 'termo-oab', type: 'oab', name: 'Advogada Particular', registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP', active: true, scope: 'private', privateOwnerUserId: owner }
];
const DASHES = ['_', '\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2212'];
const CNJ_FORMATS = [
  ...DASHES.map(dash => CNJ.replace('-', dash)), CNJ.replace(/[-.]/g, '_'), CNJ.replace('-', ' - '), CNJ.replace('-', ' \u2013 '),
  `processo ${CNJ.replace('-', '_')}`, `processo nº ${CNJ.replace('-', '\u2013')}`,
  // Cortado no meio pelo limite de tamanho do detalhe.
  CNJ.replace('-', '\u2013').slice(0, 10), CNJ.replace('-', '_').slice(0, 15), `processo ${CNJ.replace('-', '_').slice(0, 9)}`
];
const TAGGED_OAB = ['OAB 777 888', 'OAB/SP 777 888', 'OAB nº 777 888', 'OAB 777 888/SP', '777 888/SP', '777 888 - SP', 'SP-777 888', '777888\u2013SP', 'OAB\u2013SP 777888', 'OAB 777\u00a0888'];
const LOOSE_OAB = ['777 888', 'inscrição 777 888', '777\u00a0888', '12 777 888', '777_888', 'SP 777 888', '777-888', '777  888'];
const leaks = text => /5007777|777[\s._-]{0,3}888/.test(text);
const clean = (detail, state, id = 'djen-cnj') => neutralizeSourceDetails([{ id, detail }], state)[0].detail;

test('REV40D-OBS-07: CNJ com sublinhado ou traço longo e OAB com espaço saem, em qualquer fonte', () => {
  const state = { terms: [OFFICE_TERM, ...personal('dona')], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }] };
  for (const id of SOURCES) {
    for (const format of [...CNJ_FORMATS, ...TAGGED_OAB, ...LOOSE_OAB]) {
      const detail = clean(`Falha em ${format}: HTTP 400`, state, id);
      // O CNJ cortado do INPI fica como estava: lá, número de processo tem nove dígitos.
      if (id === 'inpi' && format === CNJ_FORMATS.at(-1)) continue;
      assert.equal(leaks(detail), false, `${id}: ${format} → ${detail}`);
      assert.match(detail, /^Falha em .*(?:monitoramento privado|termo monitorado): HTTP 400$/, format);
    }
    // Termo já removido: o formato ainda diz que é processo ou OAB.
    for (const format of [CNJ.replace('-', '_'), CNJ.replace('-', '\u2013'), 'OAB 777 888', '777 888/SP']) assert.equal(clean(`Coleta de ${format}: HTTP 400`, { terms: [OFFICE_TERM] }, id), 'Coleta de termo monitorado: HTTP 400', `${id}: ${format}`);
  }
});

test('REV40D-OBS-07: lote, protocolo, erro com UF, valor, data e número do escritório continuam', () => {
  const state = { terms: [OFFICE_TERM, ...personal('dona')], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }] };
  for (const id of SOURCES) {
    for (const kept of [
      'lote 12345-SP', 'lote 12345/SP recusado', 'Lote nº 12345-SP', 'lote: 1234567-SP', 'protocolo 123456-RS', 'arquivo 12345/PR', 'erro 500/PR', 'edital 2026/RS', 'HTTP 5000/SP', 'tentativa 2 500/PR',
      'lote_1234567_12', 'arquivo 1234567_12.xml', 'intervalo 1234567 \u2013 12', '12 345 registros lidos', '1 234 567 bytes', 'das 10 às 100 200 vezes', 'leitura em 26/12/2026 10:30', 'valor R$ 12 345,67',
      'OAB/RS 111 222: coleta parcial', '111 222/RS: coleta parcial', '111222\u2013RS: coleta parcial', `processo ${OFFICE_CNJ.replace('-', '_')} sem resposta`, `processo ${OFFICE_CNJ.replace('-', '\u2013')} sem resposta`
    ]) assert.equal(clean(kept, state, id), kept, id);
  }
  // O limite declarado: sem a palavra OAB nem rótulo de outro número, 4 a 7 dígitos com UF ainda parecem inscrição.
  assert.equal(clean('coleta 12345-SP', state), 'coleta termo monitorado');
  // Se o número do lote for o da inscrição particular de alguém, ele não aparece.
  assert.equal(clean('lote 777888-SP', state), 'lote monitoramento privado');
  assert.equal(clean('tentativa 2 500/PR', { terms: [{ ...personal('dona')[1], registration: 'OAB/PR 500', oabNumber: '500', oabUf: 'PR' }] }), 'tentativa monitoramento privado');
  // A inscrição igual do escritório continua à mostra quando a UF é a dela.
  const same = { terms: [{ ...OFFICE_TERM, registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP' }, ...personal('dona')] };
  assert.equal(clean('OAB/SP 777 888: coleta parcial', same), 'OAB/SP 777 888: coleta parcial');
  const start = performance.now();
  for (const unit of ['777 ', '777 888 ', 'SP-777 ', '5007777_', '5007777 \u2013 12 ', '5007777_12_', '1 ', 'OAB 1 ', 'lote ', '\u2013']) clean(`${unit.repeat(5_000)}123`, state);
  assert.ok(performance.now() - start < 2_000, `${(performance.now() - start).toFixed(0)} ms`);
});

test('REV40D-OBS-07: pelas rotas, nenhum perfil da equipe lê os formatos novos, e o lote continua', async () => {
  const { context, people } = await officeWithMembers(['associada', 'gestor', 'estagiario'], { env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  try {
    const { associada, gestor, estagiario, titular } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(...personal(associada.id)); });
    const detail = `lote 12345-SP | ${[...CNJ_FORMATS, ...TAGGED_OAB, ...LOOSE_OAB, 'OAB/RS 111 222'].join(' | ')}`;
    const sources = SOURCES.slice(0, 4).map(id => ({ id, name: id, status: 'attention', detail, lastCheck: '2026-12-26T10:00:00.000Z' }));
    const res = await postJson(context.url('/api/ingest'), { sources }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(res.status, 200, await res.clone().text());
    await titular.save(state => { state.sources = sources; });
    for (const person of [titular, gestor, estagiario]) {
      let shown = 0;
      for (const route of ['/api/state', '/api/events', '/api/sync/status', '/api/integrations/judicial', '/api/system/diagnostic']) {
        const answer = await (await person.get(route)).text();
        assert.equal(leaks(answer), false, `${person.name} em ${route}`);
        if (answer.includes('lote 12345-SP')) shown += 1;
      }
      assert.ok(shown >= 2, `${person.name}: o detalhe do escritório continua visível`);
    }
  } finally {
    await context.end();
  }
});
