/** Rodada 40D — formatos de OAB e de CNJ que ainda passavam no detalhe das fontes: REV40C-OBS-05. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { neutralizeSourceDetails } from '../lib/office/monitoring-scope.mjs';
import { postJson } from './helpers.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';

const CNJ = '5007777-12.2099.8.21.0001';
const DIGITS = CNJ.replace(/\D/g, '');
const DOTTED = '5007777.12.2099.8.21.0001';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const TOKEN = 'token-coletor-sintetico-r40d';
const SOURCES = ['djen-cnj', 'datajud-cnj', 'datajud', 'eproc', 'coletor', 'domicilio', 'inpi'];
const OFFICE_TERM = { id: 'termo-escritorio', type: 'oab', name: 'Advogada Teste', registration: 'OAB/RS 111222', oabNumber: '111222', oabUf: 'RS', active: true, scope: 'office' };
const personal = owner => [
  { id: 'termo-processo', type: 'process', name: 'Processo acompanhado', processNumber: DIGITS, active: true, scope: 'private', privateOwnerUserId: owner },
  { id: 'termo-oab', type: 'oab', name: 'Advogada Particular', registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP', active: true, scope: 'private', privateOwnerUserId: owner }
];
const OAB_FORMATS = ['777888-SP', '777888 - SP', '777.888-SP', 'SP-777888', 'SP - 777.888', 'SP/777888', 'SP777888', '777888-sp', 'sp-777888', '777888-A-SP', 'inscrição-777888', '777888/Advogada'];
const CNJ_FORMATS = [DOTTED, `processo ${DOTTED}`, DOTTED.replaceAll('.', '-'), DOTTED.replaceAll('.', '\t'), DOTTED.slice(0, 13), CNJ];
const leaks = text => /5007777|777\.?888/.test(text);
const clean = (detail, state, id = 'djen-cnj') => neutralizeSourceDetails([{ id, detail }], state)[0].detail;

test('REV40C-OBS-05: OAB com traço ou UF na frente e CNJ só com pontos saem, em qualquer fonte', () => {
  const state = { terms: [OFFICE_TERM, ...personal('dona')], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }] };
  for (const id of SOURCES) {
    for (const format of [...OAB_FORMATS, ...CNJ_FORMATS]) {
      const detail = clean(`Falha em ${format}: HTTP 400`, state, id);
      assert.equal(leaks(detail), false, `${id}: ${format} → ${detail}`);
      assert.match(detail, /^Falha em .*(?:monitoramento privado|termo monitorado).*: HTTP 400$/, 'o motivo continua');
    }
    assert.equal(clean('Falha em 777888-SP: HTTP 400', state, id), 'Falha em monitoramento privado: HTTP 400', 'a UF sai junto');
    // Termo já removido: o formato ainda diz que é OAB ou processo.
    for (const format of ['777888-SP', 'SP-777888', DOTTED]) assert.equal(clean(`Coleta de ${format}: HTTP 400`, { terms: [OFFICE_TERM] }, id), 'Coleta de termo monitorado: HTTP 400', `${id}: ${format}`);
  }
});

test('REV40C-OBS-05: erro com UF, número do escritório, protocolo e quantidade continuam no detalhe', () => {
  const state = { terms: [OFFICE_TERM, ...personal('dona')], processes: [{ id: 'p', number: OFFICE_CNJ, scope: 'office' }] };
  for (const id of SOURCES) {
    for (const kept of [
      'erro 500/PR', 'erro 500-PR: tente de novo', 'HTTP 5000/SP', 'edital 2026/RS', 'lote 404/SC', 'TJ-RS 2026', 'RS-2026', 'PR 12345 registros', 'se 12345 registros mudarem', '3/5 processos; 12 atualizados',
      '111222-RS: coleta parcial', 'RS-111222: coleta parcial', 'RS111222: coleta parcial', `processo ${OFFICE_CNJ.replace('-', '.')} sem resposta`, `processo ${OFFICE_CNJ} sem resposta`,
      'protocolo 1234567.89', 'leitura em 26/12/2026 10:30, 1234567 bytes', 'versão 3.6.1-r40d'
    ]) assert.equal(clean(kept, state, id), kept, id);
  }
  // Se 500/PR for mesmo a inscrição particular de alguém, o número não aparece.
  const short = { terms: [{ ...personal('dona')[1], registration: 'OAB/PR 500', oabNumber: '500', oabUf: 'PR' }] };
  assert.equal(clean('consulta 500/PR recusada', short), 'consulta monitoramento privado recusada');
  const start = performance.now();
  for (const unit of ['SP-', '777888-', '5007777.', '5007777 12 ', 'SP 1.', '1/', 'erro ', '     ']) clean(`${unit.repeat(5_000)}123`, state);
  assert.ok(performance.now() - start < 2_000);
});

test('REV40C-OBS-05: pelas rotas, nenhum perfil da equipe lê os formatos novos, e o do escritório continua', async () => {
  const { context, people } = await officeWithMembers(['associada', 'gestor', 'estagiario'], { env: offlineEnv({ COLLECTOR_INGEST_TOKEN: TOKEN }) });
  try {
    const { associada, gestor, estagiario, titular } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(...personal(associada.id)); });
    const detail = `erro 500/PR | ${[...OAB_FORMATS, ...CNJ_FORMATS, '111222-RS'].join(' | ')}`;
    const sources = SOURCES.slice(0, 4).map(id => ({ id, name: id, status: 'attention', detail, lastCheck: '2026-12-26T10:00:00.000Z' }));
    const res = await postJson(context.url('/api/ingest'), { sources }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(res.status, 200, await res.clone().text());
    await titular.save(state => { state.sources = sources; });
    for (const person of [titular, gestor, estagiario]) {
      let shown = 0;
      for (const route of ['/api/state', '/api/events', '/api/sync/status', '/api/integrations/judicial', '/api/system/diagnostic']) {
        const answer = await (await person.get(route)).text();
        assert.equal(leaks(answer), false, `${person.name} em ${route}`);
        if (answer.includes('erro 500/PR') && answer.includes('111222-RS')) shown += 1;
      }
      assert.ok(shown >= 2, `${person.name}: o detalhe do escritório continua visível`);
    }
  } finally {
    await context.end();
  }
});
