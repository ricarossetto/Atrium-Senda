import assert from 'node:assert/strict';
import { conferenceDeadline } from '../lib/core/deadline-conference.mjs';
import { AmortizacaoCivelError, buildAmortizacaoCalculation, buildSingleAmortization } from '../lib/calc/civel-amortizacao.mjs';
import { ReajusteCivelError, buildReajusteCalculation } from '../lib/calc/civel-reajuste.mjs';
import { CnisError, parseCnisText } from '../lib/calc/cnis.mjs';
import { createCalcHttpHandler } from '../lib/http/calc-routes.mjs';

// Rodada 57B — regressões de R57A-01 (suspensão longa sem corte silencioso),
// R57A-02 (inteiros estritos em cálculos) e R57A-06 (limite real de 800 mil no CNIS).
// Fixtures 100% sintéticas; nenhum navegador é aberto.

console.log('\n=== R57B: bordas de cálculo, datas e CNIS ===\n');

const LONG_SUSPENSION = [{ from: '2026-01-06', to: '2028-12-31' }];

// R57A-01: faixa longa não é truncada em 400 dias; bloqueio além da janela de busca falha explícito.
const insideLongSuspension = conferenceDeadline({
  startDate: '2027-03-01',
  days: 1,
  counting: 'calendar',
  direction: 'after',
  suspensions: LONG_SUSPENSION
});
assert.equal(insideLongSuspension.ok, false, 'Dia sabidamente suspenso em faixa longa não pode devolver proposedDate sem prorrogação.');
assert.equal(insideLongSuspension.reason, 'suspension-overflow');

// Perto do fim da faixa longa a conferência salta a faixa inteira por intervalo e calcula a data real.
const nearEndBusiness = conferenceDeadline({
  startDate: '2028-12-20',
  days: 1,
  counting: 'business',
  direction: 'after',
  suspensions: LONG_SUSPENSION
});
assert.equal(nearEndBusiness.ok, true);
assert.equal(nearEndBusiness.proposedDate, '2029-01-02');
assert.equal(nearEndBusiness.suspensionsApplied, 1091, 'Contagem de dias de suspensão cobre os três anos, sem teto de 400.');

const nearEndCalendar = conferenceDeadline({
  startDate: '2028-12-26',
  days: 1,
  counting: 'calendar',
  direction: 'after',
  suspensions: LONG_SUSPENSION
});
assert.equal(nearEndCalendar.ok, true);
assert.equal(nearEndCalendar.rawDate, '2028-12-27');
assert.equal(nearEndCalendar.proposedDate, '2029-01-02');
assert.equal(nearEndCalendar.prorrogated, true);

// Recesso do art. 220 coberto por suspensões nos primeiros 800 dias, e aberto depois deles (>800 dias).
const longRangeWithUncoveredRecess = conferenceDeadline({
  startDate: '2024-01-22',
  days: 365,
  counting: 'business',
  direction: 'after',
  suspensions: [
    { from: '2024-02-01', to: '2025-01-20' },
    { from: '2025-02-01', to: '2026-01-20' }
  ]
});
assert.equal(longRangeWithUncoveredRecess.ok, true);
assert.equal(longRangeWithUncoveredRecess.proposedDate, '2027-06-08');
assert.equal(longRangeWithUncoveredRecess.inLegalRecess, true, 'Recesso posterior a 800 dias precisa ser detectado.');

// Faixa válida que cruza anos continua funcionando e entradas inválidas seguem rejeitadas.
const yearCrossing = conferenceDeadline({
  startDate: '2026-12-20',
  days: 1,
  counting: 'calendar',
  direction: 'after',
  suspensions: [{ from: '2026-12-20', to: '2027-01-20' }]
});
assert.equal(yearCrossing.ok, true);
assert.equal(yearCrossing.proposedDate, '2027-01-21');
assert.equal(yearCrossing.prorrogated, true);
assert.equal(conferenceDeadline({
  startDate: '2026-12-18',
  days: 15,
  counting: 'business',
  suspensions: [{ from: '2027-01-20', to: '2026-12-20' }]
}).reason, 'invalid-suspension-range');
assert.equal(conferenceDeadline({
  startDate: '2026-12-18',
  days: 15,
  counting: 'business',
  suspensions: [{ from: '2026-02-31', to: '2026-03-05' }]
}).reason, 'invalid-suspension-range');

// R57A-02: inteiros estritos no módulo de conferência.
for (const invalidDays of [['1'], '0x2', true, false, '1e1', '12.9', '12.0', 5.9, null]) {
  const result = conferenceDeadline({ startDate: '2026-09-21', days: invalidDays });
  assert.equal(result.ok, false, `days=${JSON.stringify(invalidDays)} deveria ser rejeitado.`);
  assert.equal(result.reason, 'invalid-days');
}
assert.equal(conferenceDeadline({ startDate: '2026-09-21', days: '15' }).ok, true, 'String decimal inteira legítima continua aceita.');
assert.equal(conferenceDeadline({ startDate: '2026-09-21', days: 15 }).days, 15);

// R57A-02: prazoMeses e carência em amortização.
const invalidMonths = [true, false, '12.9', '0x2', '1e1', ['12'], 12.5, {}, null, undefined];
for (const invalid of invalidMonths) {
  assert.throws(
    () => buildSingleAmortization({ sistema: 'PRICE', valorBem: '10000', taxaJuros: '0', prazoMeses: invalid }),
    AmortizacaoCivelError,
    `prazoMeses=${JSON.stringify(invalid)} deveria ser rejeitado.`
  );
}
for (const invalid of [[ '1' ], '0x2', true, '1.5', 1.5]) {
  assert.throws(
    () => buildSingleAmortization({ sistema: 'PRICE', valorBem: '10000', taxaJuros: '0', prazoMeses: 12, carenciaMeses: invalid }),
    AmortizacaoCivelError,
    `carenciaMeses=${JSON.stringify(invalid)} deveria ser rejeitado.`
  );
}
assert.equal(buildSingleAmortization({ sistema: 'PRICE', valorBem: '10000', taxaJuros: '0', prazoMeses: 12 }).cronograma.length, 12);
assert.equal(buildSingleAmortization({ sistema: 'PRICE', valorBem: '10000', taxaJuros: '0', prazoMeses: '12' }).cronograma.length, 12);

// R57A-02: periodicidadeMeses em reajuste.
const REAJUSTE_ROWS = [
  ['2024-01', '0.50'], ['2024-02', '0.40'], ['2024-03', '0.30'], ['2024-04', '0.20'],
  ['2024-05', '0.25'], ['2024-06', '0.30'], ['2024-07', '0.35'], ['2024-08', '0.20'],
  ['2024-09', '0.15'], ['2024-10', '0.25'], ['2024-11', '0.30'], ['2024-12', '0.40']
].map(([period, value]) => ({ period, value }));
const reajusteBase = { valorInicial: '1000.00', competenciaInicio: '2024-01', competenciaFim: '2024-12', serie: 'IPCA' };
for (const invalid of [true, false, '12.9', '0x2', '1e1', ['2'], 2.5]) {
  assert.throws(
    () => buildReajusteCalculation({ ...reajusteBase, periodicidadeMeses: invalid }, { seriesRows: () => REAJUSTE_ROWS }),
    ReajusteCivelError,
    `periodicidadeMeses=${JSON.stringify(invalid)} deveria ser rejeitado.`
  );
}
assert.equal(buildReajusteCalculation({ ...reajusteBase, periodicidadeMeses: 2 }, { seriesRows: () => REAJUSTE_ROWS }).ciclos.length, 6);
assert.equal(buildReajusteCalculation({ ...reajusteBase, periodicidadeMeses: '2' }, { seriesRows: () => REAJUSTE_ROWS }).periodicidadeMeses, 2);

// R57A-06: o parser legado e a rota usam o mesmo limite real de 800 mil caracteres.
assert.throws(() => parseCnisText('x'.repeat(800_001)), error => error instanceof CnisError && /800 mil/.test(error.message), 'Mensagem do módulo deve citar 800 mil.');
assert.doesNotThrow(() => parseCnisText('01/2020 1.000,00\n' + ' '.repeat(500_000)));

// Rotas: mesmo contrato HTTP (400 para inválido, 200 para legítimo).
const handlerSource = {
  rows: async () => REAJUSTE_ROWS,
  taxaLegalRates: async () => new Map()
};
let nextBody = {};
const handler = createCalcHttpHandler({
  source: handlerSource,
  assertAuthenticated: (request, requireCsrf = false) => {
    if (requireCsrf && request.headers?.['x-csrf-token'] !== 'token-teste') {
      throw Object.assign(new Error('CSRF inválido.'), { statusCode: 403 });
    }
    return { username: 'teste', role: 'admin', workspaceId: 'ws-sintetico' };
  },
  readJson: async () => nextBody,
  json: (response, status, payload) => {
    response.statusCode = status;
    response.body = payload;
  }
});

async function postCalc(path, body) {
  nextBody = body;
  const response = {};
  try {
    await handler(
      { method: 'POST', headers: { 'x-csrf-token': 'token-teste' }, socket: { remoteAddress: '127.0.0.1' } },
      response,
      new URL(`http://localhost${path}`)
    );
    return { status: response.statusCode, body: response.body, error: null };
  } catch (error) {
    return { status: error.statusCode || 500, body: null, error };
  }
}

for (const invalidDays of [['1'], '0x2']) {
  const result = await postCalc('/api/calc/deadline/conference', {
    startDate: '2026-09-21',
    days: invalidDays,
    counting: 'business',
    direction: 'after'
  });
  assert.equal(result.status, 400, `HTTP days=${JSON.stringify(invalidDays)} deve retornar 400.`);
  assert.match(String(result.error?.message || ''), /1 a 365/);
}
const httpConferenceOk = await postCalc('/api/calc/deadline/conference', {
  startDate: '2026-09-21', days: 1, counting: 'business', direction: 'after'
});
assert.equal(httpConferenceOk.status, 200);
assert.equal(httpConferenceOk.body.conference.proposedDate, '2026-09-22');

const httpLongSuspension = await postCalc('/api/calc/deadline/conference', {
  startDate: '2027-03-01',
  days: 1,
  counting: 'calendar',
  direction: 'after',
  suspensions: LONG_SUSPENSION
});
assert.equal(httpLongSuspension.status, 400, 'Suspensão longa bloqueando além de 365 dias retorna 400 explícito.');
assert.match(String(httpLongSuspension.error?.message || ''), /suspens/i);
assert.match(String(httpLongSuspension.error?.message || ''), /365/);

for (const invalidPrazo of [true, '12.9']) {
  const result = await postCalc('/api/calc/civel/amortizacao', { valorBem: '10000', prazoMeses: invalidPrazo });
  assert.equal(result.status, 400, `HTTP prazoMeses=${JSON.stringify(invalidPrazo)} deve retornar 400.`);
}
for (const validPrazo of [12, '12']) {
  const result = await postCalc('/api/calc/civel/amortizacao', { valorBem: '10000', taxaJuros: '0', prazoMeses: validPrazo });
  assert.equal(result.status, 200, `HTTP prazoMeses=${JSON.stringify(validPrazo)} legítimo deve retornar 200.`);
  assert.equal(result.body.calculo.cronograma.length, 12);
}

for (const invalidPeriodicidade of [true, '12.9']) {
  const result = await postCalc('/api/calc/civel/reajuste', {
    valorInicial: '3000', serie: 'IPCA', competenciaInicio: '2024-01', competenciaFim: '2024-12', periodicidadeMeses: invalidPeriodicidade
  });
  assert.equal(result.status, 400, `HTTP periodicidadeMeses=${JSON.stringify(invalidPeriodicidade)} deve retornar 400.`);
}
for (const validPeriodicidade of [2, '2']) {
  const result = await postCalc('/api/calc/civel/reajuste', {
    valorInicial: '3000', serie: 'IPCA', competenciaInicio: '2024-01', competenciaFim: '2024-12', periodicidadeMeses: validPeriodicidade
  });
  assert.equal(result.status, 200, `HTTP periodicidadeMeses=${JSON.stringify(validPeriodicidade)} legítimo deve retornar 200.`);
  assert.equal(result.body.calculo.ciclos.length, 6);
}

const tooLargeCnis = await postCalc('/api/calc/cnis/parse', { texto: 'x'.repeat(800_001) });
assert.equal(tooLargeCnis.status, 400);
assert.match(String(tooLargeCnis.error?.message || ''), /800 mil/);
assert.doesNotMatch(String(tooLargeCnis.error?.message || ''), /400 mil/);

const tooLargeAmortResultShape = buildAmortizacaoCalculation({ sistema: 'COMPARATIVO', valorBem: '10000', taxaJuros: '0', prazoMeses: 2 });
assert.equal(tooLargeAmortResultShape.cronograma.length, 2);

console.log('[PASS] R57B: suspensão longa por intervalo, inteiros estritos e limite de 800 mil no CNIS.\n');
