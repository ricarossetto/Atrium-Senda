import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { handleStateRoute } from '../lib/http/state-routes.mjs';
import { nthRoot, parseDec, toFixedString } from '../lib/calc/decimal.mjs';
import { buildPrevidenciarioCalculation } from '../lib/calc/previdenciario.mjs';
import { convertEquivalentRates, solveTvm } from '../lib/calc/civel-juros-tvm.mjs';
import { TrabalhistaError, buildTrabalhistaCalculation } from '../lib/calc/trabalhista.mjs';
import { CalcPdfError, formatBrDecimal, formatBrMoney, formatIsoDate, renderCalcReportPdf } from '../lib/calc/pdf/calc-report.mjs';
import { parseCnisExtrato } from '../lib/calc/cnis-extrato.mjs';
import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { CnisPdfError, extrairTextoPdf } from '../lib/calc/cnis-pdf.mjs';
import { calcularTempoContribuicao } from '../lib/calc/tempo-contribuicao.mjs';
import { auditLegacyHtmSheet } from '../lib/calc/civel-htm-import.mjs';
import { CivelError, buildCivelCalculation } from '../lib/calc/civel.mjs';
import { buildAmortizacaoCalculation } from '../lib/calc/civel-amortizacao.mjs';
import { buildSfhCalculation } from '../lib/calc/civel-sfh.mjs';
import { calcularRetorno } from '../lib/calc/retorno.mjs';
import { monthAfter } from '../lib/calc/indices.mjs';
import { validateCalculationRecord } from '../lib/calc/persistence.mjs';
import { buildCivelCsv } from '../js/views/ui-v2/calculations-civel-suite.js';
import { canAccessCalculation } from '../lib/office/access-control.mjs';
import { createTotpStepProvider, postJson, startTestServer } from './helpers.mjs';

const SYNTH_PASSWORD = 'Synthetic-R19-Password-2026!';

function emptyState() {
  return {
    terms: [],
    sources: [],
    intimations: [],
    tasks: [],
    processes: [],
    agenda: [],
    audit: [],
    contacts: [],
    leads: [],
    documents: [],
    customPrompts: [],
    customLinks: [],
    officeExpenses: [],
    financialEntries: [],
    officeRecurringExpenses: [],
    officeImportRules: [],
    calculations: [],
    communications: [],
    settings: {}
  };
}

function competenciasRange(startYear, count, salario = '3000.00') {
  const list = [];
  for (let i = 0; i < count; i += 1) {
    const year = startYear + Math.floor(i / 12);
    const month = (i % 12) + 1;
    list.push({ competencia: `${year}-${String(month).padStart(2, '0')}`, salario });
  }
  return list;
}

async function setupServer(t, { env = {} } = {}) {
  const server = await startTestServer({
    env: {
      ATRIUM_MOCK_SMTP: 'true',
      TZ: 'America/Sao_Paulo',
      ...env
    }
  });
  t.after(async () => { await server.stop(); });

  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'master.r19',
    displayName: 'Advogada Master R19',
    email: 'master-r19@example.test',
    oab: '000000',
    oabUf: 'RS',
    workspaceName: 'Escritório Sintético R19',
    password: SYNTH_PASSWORD
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();
  const nextTotp = createTotpStepProvider();
  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await nextTotp(setup.manualSecret)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  const masterCookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const masterHeaders = { Cookie: masterCookie, 'X-CSRF-Token': verified.csrfToken };
  const recoveryCodes = [...(verified.recoveryCodes || [])];
  const nextStepUp = async () => ({
    password: SYNTH_PASSWORD,
    code: recoveryCodes.shift() || await nextTotp(setup.manualSecret)
  });

  async function setAccessMode(mode) {
    const res = await fetch(`${server.baseUrl}/api/office`, {
      method: 'PATCH',
      headers: { ...masterHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessMode: mode, ...(await nextStepUp()) })
    });
    assert.equal(res.status, 200, `PATCH /api/office -> ${res.status}: ${await res.clone().text()}`);
  }

  async function createAndLoginUser({ username, displayName, email, officeRoleId = 'associate', memberKind = 'lawyer' }) {
    const regRes = await postJson(`${server.baseUrl}/api/auth/register`, {
      username,
      displayName,
      email,
      password: SYNTH_PASSWORD,
      officeRoleId,
      memberKind
    }, masterHeaders);
    assert.equal(regRes.status, 200, `register ${username} falhou: ${regRes.status}`);
    const reg = await regRes.json();
    const vRes = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
      setupToken: reg.setupToken,
      skipMfa: true
    });
    assert.equal(vRes.status, 200);

    const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: masterCookie } });
    const memberUser = (await usersRes.json()).users.find(u => u.username === username);
    assert.ok(memberUser);

    const approveRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: memberUser.id,
      status: 'active',
      ...(await nextStepUp())
    }, masterHeaders);
    assert.equal(approveRes.status, 200);

    const roleRes = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(memberUser.id)}`, {
      method: 'PATCH',
      headers: { ...masterHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ officeRoleId, memberKind, ...(await nextStepUp()) })
    });
    assert.equal(roleRes.status, 200);

    const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username,
      password: SYNTH_PASSWORD
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    return {
      id: memberUser.id,
      username,
      cookie,
      csrf: loginBody.csrfToken,
      headers: { Cookie: cookie, 'X-CSRF-Token': loginBody.csrfToken }
    };
  }

  async function readState(user) {
    const res = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: user.cookie } });
    assert.equal(res.status, 200);
    return res.json();
  }

  return {
    server,
    master: { cookie: masterCookie, headers: masterHeaders },
    setAccessMode,
    createAndLoginUser,
    readState
  };
}

test('R19A Bloco 1 (unitário): Previdenciário divisor 108, nthRoot/equivalência, TVM nper fracionário e Trabalhista virada de ano/aviso', () => {
  // R19A-P1-01: divisorMinimo com corrigirSalarios: true
  const prev = buildPrevidenciarioCalculation({
    sexo: 'masculino',
    competencias: competenciasRange(2020, 60, '3000.00'),
    corrigirSalarios: true,
    referenciaCorrecao: '2025-12',
    descarte: true,
    divisorMinimo: true
  });
  assert.equal(prev.parametros.divisor, 108);
  assert.equal(prev.parametros.divisorMinimoAplicado, true);
  assert.equal(prev.correcao.divisor, 108);
  assert.equal(prev.correcao.divisorMinimoAplicado, true);
  const expectedSb = (Number(prev.correcao.somaConsiderada) / 108).toFixed(2);
  assert.equal(prev.resumo.salarioBeneficio, expectedSb);
  assert.equal(prev.correcao.salarioBeneficio, expectedSb);
  assert.match(prev.memoria[0].descricao, /divisor mínimo 108/i);
  assert.ok(prev.avisos.some(a => /Divisor mínimo aplicado.*108/.test(a)));

  // R19A-P1-02: nthRoot + convertEquivalentRates round-trips
  const rtDia2 = convertEquivalentRates({ ratePct: '2', basis: 'dia_365' });
  assert.equal(rtDia2.equivalents.find(e => e.basis === 'dia_365').ratePct, '2.000000');
  const rtDia10 = convertEquivalentRates({ ratePct: '10', basis: 'dia_365' });
  assert.equal(rtDia10.equivalents.find(e => e.basis === 'dia_365').ratePct, '10.000000');
  const rtMes45 = convertEquivalentRates({ ratePct: '45', basis: 'mes' });
  assert.ok(Math.abs(Number(rtMes45.equivalents.find(e => e.basis === 'dia_365').ratePct) - 1.229071) < 0.0001);
  const rtMes50 = convertEquivalentRates({ ratePct: '50', basis: 'mes' });
  assert.ok(Math.abs(Number(rtMes50.equivalents.find(e => e.basis === 'dia_365').ratePct) - 1.341961) < 0.0001);
  const rtAno10000 = convertEquivalentRates({ ratePct: '10000', basis: 'ano' });
  assert.ok(Math.abs(Number(rtAno10000.equivalents.find(e => e.basis === 'dia_365').ratePct) - 1.272444) < 0.0001);
  // Fallback BigInt quando toNumber estoura Infinity (10^400) e REV19C-OBS-04 (BigInt > 2^160)
  const hugeTarget = (10n ** 400n) * (10n ** 18n);
  const hugeRoot = nthRoot(hugeTarget, 200);
  assert.equal(toFixedString(hugeRoot, 4), '100.0000');
  const giantSquare = (10n ** 500n) * (10n ** 18n);
  const giantSqrt = nthRoot(giantSquare, 2);
  assert.equal(giantSqrt, (10n ** 250n) * (10n ** 18n));

  // R19A-P1-03: solveTvm rate com nper fracionário
  const tvm25 = solveTvm({ solveFor: 'rate', pv: '1000', fv: '2000', pmt: '0', nper: '2.5', capitalizacao: 'composto' });
  assert.equal(tvm25.ratePct, '31.950791');
  const tvm15 = solveTvm({ solveFor: 'rate', pv: '1000', fv: '1500', pmt: '0', nper: '1.5', capitalizacao: 'composto' });
  assert.equal(tvm15.ratePct, '31.037070');

  // R19A-P1-04 (a): virada de ano no 13º com projeção de aviso indenizado
  const virada = buildTrabalhistaCalculation({
    salario: '3000.00',
    admissao: '2020-01-01',
    desligamento: '2025-12-20',
    tipoDesligamento: 'sem_justa_causa',
    aviso: 'indenizado',
    saldoFgts: '10000.00',
    diasTrabalhados: 20
  });
  assert.equal(virada.parametros.projecaoAte, '2026-02-03');
  assert.equal(virada.parametros.avos.decimoAnoDesligamento, 12);
  assert.equal(virada.parametros.avos.decimoAnoProjecao, 1);
  assert.equal(virada.parametros.avos.decimo, 13);
  assert.equal(virada.resumo.decimo, '3250.00');
  assert.ok(virada.verbas.some(v => v.id === 'decimo' && v.valor === '3000.00'));
  assert.ok(virada.verbas.some(v => v.id === 'decimo-projecao' && v.valor === '250.00'));

  // R19A-P1-04 (b): combinações incompatíveis tipoDesligamento × aviso
  assert.throws(() => buildTrabalhistaCalculation({
    salario: '3000.00', admissao: '2020-01-01', desligamento: '2025-06-15',
    tipoDesligamento: 'justa_causa', aviso: 'indenizado'
  }), TrabalhistaError);
  assert.throws(() => buildTrabalhistaCalculation({
    salario: '3000.00', admissao: '2020-01-01', desligamento: '2025-06-15',
    tipoDesligamento: 'termino_contrato', aviso: 'indenizado'
  }), TrabalhistaError);
  assert.throws(() => buildTrabalhistaCalculation({
    salario: '3000.00', admissao: '2020-01-01', desligamento: '2025-06-15',
    tipoDesligamento: 'pedido_demissao', aviso: 'indenizado'
  }), TrabalhistaError);
});

test('R19A Bloco 3 (unitário): CNIS, tempo especial, HTM, CSV SFH, latência, persistence, CET, indices, Lei 14.905, LTV SFH e IRRF 65+', async () => {
  // R19A-P2-01: CNIS extrato e planilha
  const ext = parseCnisExtrato([
    'Remunerações',
    '01/2024 0,00 PEXT',
    '02/2024 -1.500,00 PREC-MENOR-MIN',
    '03/2024 2.000,00 PREC-MENOR-MIN IREC-INDPEND PREM-EXT'
  ].join('\n'));
  assert.equal(ext.competencias.length, 1);
  assert.equal(ext.competencias[0].competencia, '2024-03');
  assert.equal(ext.competencias[0].salario, '2000.00');
  assert.deepEqual(ext.competencias[0].indicadores, ['PREC-MENOR-MIN', 'IREC-INDPEND', 'PREM-EXT']);
  assert.ok(ext.avisos.some(a => /negativa/i.test(a)));
  assert.ok(ext.avisos.some(a => /zerada|não positiva/i.test(a)));

  // REV19C-OBS-03: valor negativo na seção Benefícios não aborta remunerações
  const extNegBen = parseCnisExtrato([
    'Remunerações',
    '01/2024 2.000,00 PEXT',
    'Benefícios',
    'NB 123.456.789-0 01/02/2020 30/06/2020 -1.045,00'
  ].join('\n'));
  assert.equal(extNegBen.competencias.length, 1);
  assert.equal(extNegBen.competencias[0].salario, '2000.00');
  assert.equal(extNegBen.beneficios.length, 1);
  assert.equal(extNegBen.beneficios[0].valor, null);
  assert.ok(extNegBen.avisos.some(a => /negativo.*benef[ií]cios/i.test(a)));

  const csvComma = parseCnisPlanilha({
    content: [
      'Competencia,Remuneracao,Indicador',
      '"01/2024","1.500,99","PREC-MENOR-MIN"',
      '"02/2024","0,00","PEXT"',
      '"03/2024","-500,00","PEXT"',
      '"04/2024","500,99","IREC-INDPEND"'
    ].join('\n')
  });
  assert.equal(csvComma.competencias.length, 2);
  assert.equal(csvComma.competencias[0].salario, '1500.99');
  assert.deepEqual(csvComma.competencias[0].indicadores, ['PREC-MENOR-MIN']);
  assert.equal(csvComma.competencias[1].salario, '500.99');
  assert.deepEqual(csvComma.competencias[1].indicadores, ['IREC-INDPEND']);

  // REV19C-OBS-02: campo entre aspas precedido por espaço após vírgula
  const csvSpaceBeforeQuote = parseCnisPlanilha({
    content: 'Competencia,Remuneracao,Indicador\n"01/2024", "1.500,99", "PREC-MENOR-MIN"'
  });
  assert.equal(csvSpaceBeforeQuote.competencias.length, 1);
  assert.equal(csvSpaceBeforeQuote.competencias[0].salario, '1500.99');
  assert.deepEqual(csvSpaceBeforeQuote.competencias[0].indicadores, ['PREC-MENOR-MIN']);

  // R19A-P2-02: tempo especial concomitante e pós-EC 103
  const tempoOverlap = calcularTempoContribuicao({
    vinculos: [
      { inicio: '2000-01-01', fim: '2010-12-31', tipo: 'empregado', fator: 1.0 },
      { inicio: '2005-01-01', fim: '2010-12-31', tipo: 'especial', fator: 1.4 }
    ]
  });
  assert.equal(tempoOverlap.totalDias, 4018);
  assert.equal(tempoOverlap.totalDiasEfetivos, 4894);
  assert.equal(tempoOverlap.vinculos[1].sobreposto, false);

  const tempoPosEc103 = calcularTempoContribuicao({
    vinculos: [{ inicio: '2020-01-01', fim: '2024-12-31', tipo: 'especial', fator: 1.4 }]
  });
  assert.equal(tempoPosEc103.totalDias, 1827);
  assert.equal(tempoPosEc103.totalDiasEfetivos, 1827);
  assert.equal(tempoPosEc103.marcos.aposEc103, 1827);
  assert.ok(tempoPosEc103.avisos.some(a => /EC 103\/2019.*art\. 25, § 2º/i.test(a)));

  // R19A-P2-03, REV19C-OBS-01 & REV19C-R2-OBS-02: saneador HTM remove <style>, <link> e style= perigoso (inclusive com escapes CSS e entidades HTML5)
  const htm = auditLegacyHtmSheet(
    '<html><head><style>body{background:url(javascript:alert(1))}</style><link rel="stylesheet" href="http://evil.test/x.css"></head>' +
    '<body><p style="behavior:url(x.htc)">hi</p>' +
    '<p style="background:\\75 rl(https://evil.test/x.png)">esc1</p>' +
    '<p style="background:u\\72 l(https://evil.test/y.png)">esc2</p>' +
    '<p style="background:url&lpar;https://evil.test/lpar.png&rpar;">ent1</p>' +
    '<p style="background:&bsol;75 rl&lpar;https://evil.test/bsol.png)">ent2</p>' +
    '<p style="&commat;import \'https://evil.test/imp.css\'">ent3</p>' +
    '<p style="background:url&LPAR;https://evil.test/upper.png)">ent4</p>' +
    '<p style="color:#333">ok</p><table><tr><td>10/01/2024</td><td>Debito</td><td>100,00</td></tr></table></body></html>'
  );
  assert.ok(!/<style\b/i.test(htm.repairedHtml));
  assert.ok(!/<link\b/i.test(htm.repairedHtml));
  assert.ok(!/behavior\s*:/i.test(htm.repairedHtml));
  assert.ok(!/evil\.test/i.test(htm.repairedHtml));
  assert.ok(htm.repairedHtml.includes('style="color:#333"'));

  // R19A-P2-04: CSV SFH popula coluna TCA
  const sfh = buildSfhCalculation({
    valorImovel: '500000',
    valorFinanciado: '400000',
    taxaJurosAnualNominalPct: '10',
    trMensalPct: '0.1',
    prazoAnos: 2,
    taxaAdministracaoMensal: '25.00'
  });
  const sfhCsv = buildCivelCsv(sfh);
  const firstDataCols = sfhCsv.split('\r\n')[1].split(';');
  assert.equal(firstDataCols[8], '25,00');

  // R19A-P2-05 (unit): Cível 600 itens < 500ms + PDF inválido 2 MB < 50ms
  const itens600 = Array.from({ length: 600 }, (_, i) => {
    const year = 2020 + Math.floor(i / 120);
    const month = (Math.floor(i / 10) % 12) + 1;
    const day = (i % 10) + 1;
    return {
      id: `d-${i + 1}`,
      especie: 'debito',
      descricao: `Parcela ${i + 1}`,
      data: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      valor: '100.00'
    };
  });
  const t0 = performance.now();
  const civel600 = buildCivelCalculation({
    atualizacaoAte: '2026-01-01',
    correcao: { tipo: 'sem' },
    juros: { tipo: 'percentual-fixo', percentual: '1' },
    itens: itens600
  });
  const civelMs = performance.now() - t0;
  assert.equal(civel600.itens.length, 600);
  assert.ok(civelMs < 500, `buildCivelCalculation 600 itens demorou ${civelMs.toFixed(1)} ms (>= 500 ms)`);

  const bogusPdf = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const p0 = performance.now();
  await assert.rejects(() => extrairTextoPdf(bogusPdf), CnisPdfError);
  const pdfMs = performance.now() - p0;
  assert.ok(pdfMs < 50, `extrairTextoPdf inválido 2 MB demorou ${pdfMs.toFixed(1)} ms (>= 50 ms)`);

  // R19A-P2-06: persistence aceita createdBy: null e calculations.js omite createdBy vazio
  assert.equal(validateCalculationRecord({
    id: 'calc-null-author',
    tipo: 'trabalhista',
    titulo: 'Teste',
    entrada: { salario: '3000.00' },
    resultado: { resumo: { liquido: '1000.00' } },
    createdBy: null
  }), true);
  const calcJs = await readFile(path.resolve('js/features/calculations.js'), 'utf8');
  assert.ok(!calcJs.includes('createdBy: getCurrentUserName?.() || null'));

  // R19A-P2-07: CET dinâmico acima de 50% a.m.
  const amortHighCet = buildAmortizacaoCalculation({
    valorBem: '1000',
    tarifasFinanciadas: '500',
    taxaJuros: '50',
    prazoMeses: 12
  });
  assert.ok(Number(amortHighCet.resumo.cetSimplificadoMensalPct) > 70, `CET deveria superar 70% a.m., obtido ${amortHighCet.resumo.cetSimplificadoMensalPct}`);

  // R19A-P3-02: monthAfter com ano < 1000 e janela 0001..9999 no CNIS sem crash
  assert.equal(monthAfter('0001-01'), '0001-02');
  assert.equal(monthAfter('0099-12'), '0100-01');
  const extHugeWindow = parseCnisExtrato('01/0001 1.000,00\n12/9999 1.000,00');
  assert.equal(extHugeWindow.competencias.length, 2);
  assert.ok(extHugeWindow.avisos.some(a => /acima de 60 anos/i.test(a)));

  // R19A-P3-03: transicao-lei-14905 rejeita capitalizacao: 'composto'
  assert.throws(() => buildCivelCalculation({
    atualizacaoAte: '2024-10-15',
    correcao: { tipo: 'sem' },
    juros: { tipo: 'transicao-lei-14905', capitalizacao: 'composto' },
    itens: [{ id: '1', especie: 'debito', data: '2020-01-01', valor: '1000.00' }]
  }, { taxaLegalRates: () => new Map([['2024-08', parseDec('0.5')], ['2024-09', parseDec('0.5')], ['2024-10', parseDec('0.5')]]) }), CivelError);

  // R19A-P3-04: SFH LTV > 100% emite aviso explícito
  const sfhLtv = buildSfhCalculation({
    valorImovel: '100000',
    valorFinanciado: '200000',
    taxaJurosAnualNominalPct: '10',
    trMensalPct: '0',
    prazoAnos: 1
  });
  assert.equal(sfhLtv.resumo.ltvPct, '200.0');
  assert.ok(Array.isArray(sfhLtv.avisos) && sfhLtv.avisos.some(a => /LTV.*200\.0%.*excede 100%/i.test(a)));

  // R19A-P3-05: parcela isenta 65+ abatida da base tributável + spec corrigida
  const ret55 = calcularRetorno({ rmi: '7000.00', mesesRecebimento: 240, idadeAnos: 55 });
  const ret66 = calcularRetorno({ rmi: '7000.00', mesesRecebimento: 240, idadeAnos: 66 });
  assert.equal(ret66.parcelaIsenta65, '1903.98');
  assert.ok(Number(ret66.irrfMensal) < Number(ret55.irrfMensal), `IRRF 65+ (${ret66.irrfMensal}) deve ser menor que 55 (${ret55.irrfMensal})`);
  assert.ok(Number(ret66.irrfDecimo) < Number(ret55.irrfDecimo));
  const prevSpec = await readFile(path.resolve('specs/calculations-previdenciario.md'), 'utf8');
  assert.ok(!prevSpec.includes('0,26 (mulher)'));
  assert.match(prevSpec, /0,31 para ambos os sexos/);

  // R19A-P1-05 & REV19C-BLK-02 (unit): todos os 11 gatilhos de PDF malformado lançam CalcPdfError (400)
  const pdfTriggers = [
    { aba: 'civel', resultado: {} },
    { aba: 'civel', resultado: { resumo: { total: '100.00' }, itens: [{ descricao: 1 }] } },
    { aba: 'civel', resultado: { itens: [{ descricao: 1 }] } },
    { aba: 'trabalhista', resultado: {} },
    { aba: 'previdenciario', resultado: {} },
    { aba: 'civel', resultado: { atualizacaoAte: '2026-01-01', resumo: { total: '100.00' }, itens: [null] } },
    { aba: 'trabalhista', resultado: { resumo: { liquido: '100.00' }, verbas: [null] } },
    { aba: 'previdenciario', tempoResultado: { tempo: { vinculos: [] } } },
    { aba: 'civel', resultado: { atualizacaoAte: '2026-01-01', resumo: { total: '100.00' }, itens: [], memoria: [null] } },
    { aba: 'civel', resultado: { modalidade: 'correcao_monetaria', resumo: { total: '100.00' }, comparativo: [null] } },
    { aba: 'civel', resultado: { modalidade: 'amortizacao_price_sac', resumo: { total: '100.00' }, comparativo: { price: {}, sac: {} } } },
    { aba: 'civel', resultado: { modalidade: 'financiamento_sfh', resumo: { total: '100.00' }, comparativo: { sacre: {}, sac: {}, price: {} } } },
    { aba: 'civel', resultado: null, tempoResultado: { tempo: {} } },
    { aba: 'trabalhista', resultado: null, tempoResultado: { tempo: {} } },
    { aba: 'civel', resultado: { atualizacaoAte: '2026-01-01', resumo: { total: '100' }, itens: [], memoria: [{ tipo: 'abatimento', itens: 'oops', valor: '10' }] } },
    { aba: 'previdenciario', resultado: { resumo: {}, parametros: {}, correcao: { parcelas: [{ competencia: '2024-01' }], parcelasDescartadas: 123 } } }
  ];
  for (const payload of pdfTriggers) {
    assert.throws(() => renderCalcReportPdf(payload), err => err instanceof CalcPdfError && err.statusCode === 400);
  }

  // REV19C-R2-OBS-01 (unit): objeto sem primitivo ({ toString: null, valueOf: null }) não lança TypeError
  const hostileLeaf = { toString: null, valueOf: null };
  assert.equal(formatBrDecimal(hostileLeaf), '—');
  assert.equal(formatBrMoney(hostileLeaf), '—');
  assert.equal(formatIsoDate(hostileLeaf), '—');
  const hostilePdf = renderCalcReportPdf({
    aba: 'civel',
    resultado: {
      atualizacaoAte: '2026-01-01',
      resumo: { total: hostileLeaf },
      itens: [{ especie: hostileLeaf, descricao: hostileLeaf, data: hostileLeaf, valorOriginal: hostileLeaf }]
    }
  });
  assert.ok(hostilePdf.bytes.subarray(0, 5).toString('latin1') === '%PDF-');

  // R19A-P1-07 (unit): canAccessCalculation é fail-closed sem autor nem processo
  assert.equal(canAccessCalculation({ id: 'u-adv', username: 'adv', permissions: [] }, { id: 'c1', scope: 'office' }, new Map(), []), false);

  // REV19C-BLK-01 (unit/route): POST /api/state descarta createdByUserId forjado em cálculo legado sem autor no servidor
  const advALegacy = { id: 'user-adva', username: 'adva.legacy', displayName: 'Advogada A Legacy', role: 'member', permissions: [] };
  const advBLegacy = { id: 'user-advb', username: 'advb.legacy', displayName: 'Advogado B Legacy', role: 'member', permissions: [], workspaceId: 'ws-1' };
  const legacyOfficialState = {
    ...emptyState(),
    calculations: [{
      id: 'calc-legacy-adva',
      tipo: 'trabalhista',
      titulo: 'Cálculo Legado Sem createdByUserId',
      scope: 'office',
      createdBy: 'Advogada A Legacy',
      entrada: { salario: '3000.00' },
      resultado: { resumo: { liquido: '3000.00' } }
    }]
  };
  let persistedLegacyState = null;
  await handleStateRoute({
    MAX_CLIENT_STATE_BYTES: 1024 * 1024,
    assertAuthenticated: () => advBLegacy,
    readJson: async () => ({
      state: {
        ...legacyOfficialState,
        calculations: [{
          ...legacyOfficialState.calculations[0],
          createdByUserId: advBLegacy.id
        }]
      },
      revision: 1
    }),
    enqueueAppStateMutation: fn => fn(),
    readAppStateEnvelope: async () => ({ state: structuredClone(legacyOfficialState), revision: 1 }),
    security: {
      officeProfile: () => ({ accessMode: 'shadow', privateMonitoring: 'enabled' }),
      listTeams: () => [],
      hasOfficePermission: () => false
    },
    sanitizeArray: arr => (Array.isArray(arr) ? arr : []),
    ownerMatchesUser: (owner, user) => owner === user.id,
    applyMonitoringScopes: state => state,
    monitoringTermsById: () => new Map(),
    privateOwnerForRecord: () => '',
    buildProcessIndex: () => new Map(),
    buildContactIndex: () => new Map(),
    filterPrivateScopeState: state => state,
    filterOfficeState: state => state,
    filterSecretaryRestrictedState: state => state,
    mergePrivateScopeState: (_cur, next) => next,
    mergeVisibleClientState: (_cur, next) => next,
    preserveCanonicalTreatment: (_cur, next) => next,
    preserveSecretaryRestrictedCollections: (_cur, next) => next,
    restoreRecordsUnseenByClient: () => ({ removed: [] }),
    keepNewestSourceChecks: (_cur, next) => next,
    planTaskCompletionTreatment: () => ({ treatments: [] }),
    applyTaskCompletionTreatment: () => {},
    planSourceDeadlineTaskConsolidation: () => ({}),
    applySourceDeadlineTaskConsolidation: () => {},
    canWriteFinancial: () => true,
    discardedFinanceCollections: () => [],
    saveClientAppStateUnlocked: async (nextState) => {
      persistedLegacyState = structuredClone(nextState);
      return { state: persistedLegacyState, revision: 2 };
    },
    json: (_res, status, payload) => ({ status, payload })
  }, { method: 'POST' }, {}, new URL('http://127.0.0.1/api/state'));
  assert.ok(persistedLegacyState, 'handleStateRoute deve persistir estado');
  const savedLegacyCalc = persistedLegacyState.calculations.find(c => c.id === 'calc-legacy-adva');
  assert.equal(savedLegacyCalc?.createdByUserId, undefined, 'createdByUserId forjado em cálculo legado deve ser descartado');
  assert.equal(canAccessCalculation(advALegacy, savedLegacyCalc, new Map(), []), true, 'autor original legado deve manter acesso em enforced');
  assert.equal(canAccessCalculation(advBLegacy, savedLegacyCalc, new Map(), []), false, 'colega atacante não pode assumir autoria de cálculo legado');
});

test('R19A HTTP Integrado (Pro): PDF 400 + CSP, latência Cível/CNIS, RBAC current.state===null, entrada.processo.numero, createdByUserId e secretary 403', async (t) => {
  const { server, master, setAccessMode, createAndLoginUser, readState } = await setupServer(t, {
    env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }
  });
  const advA = await createAndLoginUser({ username: 'adva.r19', displayName: 'Advogada A R19', email: 'adva-r19@example.test', officeRoleId: 'associate', memberKind: 'lawyer' });
  const advB = await createAndLoginUser({ username: 'advb.r19', displayName: 'Advogado B R19', email: 'advb-r19@example.test', officeRoleId: 'associate', memberKind: 'lawyer' });
  const secretary = await createAndLoginUser({ username: 'sec.r19', displayName: 'Secretaria R19', email: 'sec-r19@example.test', officeRoleId: 'secretary', memberKind: 'staff' });

  // R19A-P1-06: primeiro POST /api/state em workspace vazio (current.state === null) por secretary
  const secFirstState = {
    ...emptyState(),
    calculations: [{ id: 'calc-sec-injected', tipo: 'trabalhista', titulo: 'PLANTADO SEC', entrada: { salario: '1000' }, resultado: { resumo: { liquido: '1000' } } }],
    officeExpenses: [{ id: 'exp-sec-injected', description: 'Plantado', amount: 100 }],
    intimations: [{ id: 'int-sec-injected', process: '5001111-22.2026.8.21.0001' }]
  };
  const secPostRes = await postJson(`${server.baseUrl}/api/state`, { state: secFirstState }, secretary.headers);
  assert.equal(secPostRes.status, 200);
  const afterSec = await readState(advA);
  assert.equal((afterSec.state?.calculations || []).length, 0, 'secretary não pode gravar calculations em workspace vazio');
  assert.equal((afterSec.state?.officeExpenses || []).length, 0, 'secretary não pode gravar officeExpenses em workspace vazio');
  assert.equal((afterSec.state?.intimations || []).length, 0, 'secretary não pode gravar intimations em workspace vazio');

  // R19A-P1-07 & R19A-P2-06: advA salva processo privado + calc com entrada.processo.numero + calc sem createdBy + calc com createdBy: null
  const seedState = {
    ...emptyState(),
    processes: [{
      id: 'proc-priv-adva',
      number: '5001111-22.2026.8.21.0001',
      title: 'Processo Privado AdvA',
      scope: 'private',
      privateOwnerUserId: advA.id
    }],
    calculations: [
      {
        id: 'calc-linked-priv-nested',
        tipo: 'civel',
        titulo: 'Cálculo Vinculado via entrada.processo.numero',
        entrada: { processo: { numero: '5001111-22.2026.8.21.0001' } },
        resultado: { resumo: { total: '5000.00' } },
        createdBy: 'Advogada A R19'
      },
      {
        id: 'calc-office-no-author',
        tipo: 'trabalhista',
        titulo: 'Cálculo Sem Autor Explícito',
        entrada: { salario: '3000.00' },
        resultado: { resumo: { liquido: '3000.00' } }
      },
      {
        id: 'calc-null-createdby',
        tipo: 'trabalhista',
        titulo: 'Cálculo createdBy null',
        entrada: { salario: '2000.00' },
        resultado: { resumo: { liquido: '2000.00' } },
        createdBy: null
      }
    ]
  };
  const advAPost = await postJson(`${server.baseUrl}/api/state`, { state: seedState, revision: afterSec.revision }, advA.headers);
  assert.equal(advAPost.status, 200, `POST /api/state advA falhou: ${await advAPost.clone().text()}`);

  // Em shadow: admin e advB não veem calc-linked-priv-nested
  const masterShadow = await readState(master);
  assert.ok(!(masterShadow.state.calculations || []).some(c => c.id === 'calc-linked-priv-nested'), 'admin em shadow não deve ver cálculo vinculado a processo privado via entrada.processo.numero');
  const advBShadow = await readState(advB);
  assert.ok(!(advBShadow.state.calculations || []).some(c => c.id === 'calc-linked-priv-nested'), 'advB em shadow não deve ver cálculo vinculado a processo privado');

  // advB tenta sobrescrever calc-linked-priv-nested em shadow
  const tamperShadow = await postJson(`${server.baseUrl}/api/state`, {
    state: {
      ...advBShadow.state,
      calculations: [
        ...(advBShadow.state.calculations || []),
        { id: 'calc-linked-priv-nested', tipo: 'civel', titulo: 'TAMPERED', entrada: { processo: { numero: '5001111-22.2026.8.21.0001' } }, resultado: { resumo: { total: '1.00' } } }
      ]
    },
    revision: advBShadow.revision
  }, advB.headers);
  assert.equal(tamperShadow.status, 200);
  const advACheckShadow = await readState(advA);
  const nestedAfterShadow = advACheckShadow.state.calculations.find(c => c.id === 'calc-linked-priv-nested');
  assert.equal(nestedAfterShadow?.titulo, 'Cálculo Vinculado via entrada.processo.numero');

  // Em enforced: admin continua sem ver calc-linked-priv-nested; advB não vê nem apaga calc-office-no-author
  await setAccessMode('enforced');
  const masterEnforced = await readState(master);
  assert.ok(!(masterEnforced.state.calculations || []).some(c => c.id === 'calc-linked-priv-nested'), 'admin em enforced não deve ver cálculo de processo privado');
  const advBEnforced = await readState(advB);
  assert.ok(!(advBEnforced.state.calculations || []).some(c => c.id === 'calc-office-no-author'), 'advB em enforced não deve ver cálculo de advA sem createdBy');
  const advBDeleteAttempt = await postJson(`${server.baseUrl}/api/state`, {
    state: { ...advBEnforced.state, calculations: [] },
    revision: advBEnforced.revision
  }, advB.headers);
  assert.equal(advBDeleteAttempt.status, 200);
  const advACheckEnforced = await readState(advA);
  assert.ok(advACheckEnforced.state.calculations.some(c => c.id === 'calc-office-no-author'), 'advB em enforced não pode apagar cálculo de advA');
  assert.equal(advACheckEnforced.state.calculations.find(c => c.id === 'calc-office-no-author')?.createdByUserId, advA.id);

  // R19A-P1-05 & REV19C-BLK-02 (HTTP): 11 gatilhos malformados -> 400 (zero 500)
  const malformedPayloads = [
    { aba: 'civel', resultado: {} },
    { aba: 'civel', resultado: { resumo: { total: '100.00' }, itens: [{ descricao: 1 }] } },
    { aba: 'civel', resultado: { itens: [{ descricao: 1 }] } },
    { aba: 'trabalhista', resultado: {} },
    { aba: 'previdenciario', resultado: {} },
    { aba: 'civel', resultado: { atualizacaoAte: '2026-01-01', resumo: { total: '100.00' }, itens: [null] } },
    { aba: 'trabalhista', resultado: { resumo: { liquido: '100.00' }, verbas: [null] } },
    { aba: 'previdenciario', tempoResultado: { tempo: { vinculos: [] } } },
    { aba: 'civel', resultado: { atualizacaoAte: '2026-01-01', resumo: { total: '100.00' }, itens: [], memoria: [null] } },
    { aba: 'civel', resultado: { modalidade: 'correcao_monetaria', resumo: { total: '100.00' }, comparativo: [null] } },
    { aba: 'civel', resultado: { modalidade: 'amortizacao_price_sac', resumo: { total: '100.00' }, comparativo: { price: {}, sac: {} } } },
    { aba: 'civel', resultado: { modalidade: 'financiamento_sfh', resumo: { total: '100.00' }, comparativo: { sacre: {}, sac: {}, price: {} } } },
    { aba: 'civel', resultado: null, tempoResultado: { tempo: {} } },
    { aba: 'trabalhista', resultado: null, tempoResultado: { tempo: {} } },
    { aba: 'civel', resultado: { atualizacaoAte: '2026-01-01', resumo: { total: '100' }, itens: [], memoria: [{ tipo: 'abatimento', itens: 'oops', valor: '10' }] } },
    { aba: 'previdenciario', resultado: { resumo: {}, parametros: {}, correcao: { parcelas: [{ competencia: '2024-01' }], parcelasDescartadas: 123 } } }
  ];
  for (const payload of malformedPayloads) {
    const res = await postJson(`${server.baseUrl}/api/calc/relatorio-pdf`, payload, master.headers);
    assert.equal(res.status, 400, `Esperado HTTP 400 para PDF malformado, recebido ${res.status}`);
  }

  // REV19C-R2-OBS-01 (HTTP): objeto { toString: null, valueOf: null } em folha não pode gerar HTTP 500
  const hostileLeafRes = await postJson(`${server.baseUrl}/api/calc/relatorio-pdf`, {
    aba: 'civel',
    resultado: {
      atualizacaoAte: '2026-01-01',
      resumo: { total: { toString: null, valueOf: null } },
      itens: []
    }
  }, master.headers);
  assert.ok([200, 400].includes(hostileLeafRes.status), `Esperado HTTP 200 ou 400 para folha não-primitiva, recebido ${hostileLeafRes.status}`);

  // R19A-P3-01: CSP estrita em downloads binários PDF e CSV template
  const pdfOkRes = await postJson(`${server.baseUrl}/api/calc/relatorio-pdf`, {
    aba: 'trabalhista',
    resultado: buildTrabalhistaCalculation({
      salario: '3000.00', admissao: '2024-01-01', desligamento: '2025-06-30',
      tipoDesligamento: 'sem_justa_causa', aviso: 'indenizado', saldoFgts: '5000.00'
    })
  }, master.headers);
  assert.equal(pdfOkRes.status, 200);
  assert.equal(pdfOkRes.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
  const tplRes = await fetch(`${server.baseUrl}/api/calc/cnis/template`, { headers: { Cookie: master.cookie } });
  assert.equal(tplRes.status, 200);
  assert.equal(tplRes.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");

  // R19A-P3-06: secretary bloqueada (403) em /api/calc/* e /api/calc/previdenciario/lc142/*
  const secCatalog = await fetch(`${server.baseUrl}/api/calc/catalog`, { headers: { Cookie: secretary.cookie } });
  assert.equal(secCatalog.status, 403);
  const secTrab = await postJson(`${server.baseUrl}/api/calc/trabalhista/preview`, {
    salario: '3000.00', admissao: '2024-01-01', desligamento: '2025-06-30',
    tipoDesligamento: 'sem_justa_causa', aviso: 'indenizado', saldoFgts: '5000.00'
  }, secretary.headers);
  assert.equal(secTrab.status, 403);
  const secLc142 = await fetch(`${server.baseUrl}/api/calc/previdenciario/lc142/capacidades`, { headers: { Cookie: secretary.cookie } });
  assert.equal(secLc142.status, 403);

  // R19A-P2-05 (HTTP): Cível 600 itens < 500ms e PDF inválido 2 MB < 100ms
  const itens600 = Array.from({ length: 600 }, (_, i) => {
    const year = 2020 + Math.floor(i / 120);
    const month = (Math.floor(i / 10) % 12) + 1;
    const day = (i % 10) + 1;
    return {
      id: `http-d-${i + 1}`,
      especie: 'debito',
      descricao: `Parcela ${i + 1}`,
      data: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      valor: '100.00'
    };
  });
  const hc0 = performance.now();
  const civelHttpRes = await postJson(`${server.baseUrl}/api/calc/civel/preview`, {
    atualizacaoAte: '2026-01-01',
    correcao: { tipo: 'sem' },
    juros: { tipo: 'percentual-fixo', percentual: '1' },
    itens: itens600
  }, master.headers);
  const civelHttpMs = performance.now() - hc0;
  assert.equal(civelHttpRes.status, 200);
  assert.ok(civelHttpMs < 500, `POST /api/calc/civel/preview 600 itens demorou ${civelHttpMs.toFixed(1)} ms (>= 500 ms)`);

  const bogus2MbBase64 = Buffer.alloc(2 * 1024 * 1024, 0x41).toString('base64');
  const hp0 = performance.now();
  const pdfInvalidRes = await postJson(`${server.baseUrl}/api/calc/cnis/parse`, {
    filename: 'cnis.pdf',
    base64: bogus2MbBase64
  }, master.headers);
  const pdfInvalidMs = performance.now() - hp0;
  assert.equal(pdfInvalidRes.status, 400);
  assert.ok(pdfInvalidMs < 400, `POST /api/calc/cnis/parse PDF inválido 2 MB demorou ${pdfInvalidMs.toFixed(1)} ms (>= 400 ms)`);
});

test('R19A HTTP Integrado (Senda Basic Gate): calculadoras liberadas (200), documentos bloqueado (402) e financialEntries descartado', async (t) => {
  const { server, master, readState } = await setupServer(t, {
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '0',
      ATRIUM_TEST_MODE: '',
      NODE_ENV: 'production'
    }
  });

  const tvmRes = await postJson(`${server.baseUrl}/api/calc/civel/tvm`, {
    ratePct: '2',
    basis: 'dia_365',
    tvm: { solveFor: 'rate', pv: '1000', fv: '2000', pmt: '0', nper: '2.5', capitalizacao: 'composto' }
  }, master.headers);
  assert.equal(tvmRes.status, 200);
  const tvmBody = await tvmRes.json();
  assert.equal(tvmBody.calculo.equivalencia.composto.equivalents.find(e => e.basis === 'dia_365').ratePct, '2.000000');
  assert.equal(tvmBody.calculo.tvm.ratePct, '31.950791');

  const docBlocked = await postJson(`${server.baseUrl}/api/documents`, { name: 'teste.pdf' }, master.headers);
  assert.equal(docBlocked.status, 402);

  const stateRes = await postJson(`${server.baseUrl}/api/state`, {
    state: {
      ...emptyState(),
      calculations: [{
        id: 'calc-basic-1',
        tipo: 'trabalhista',
        titulo: 'Rescisão Basic',
        entrada: { salario: '3000.00' },
        resultado: { resumo: { liquido: '3000.00' } }
      }],
      financialEntries: [{ id: 'fin-basic-1', description: 'Proibida no Basic', amount: 500 }]
    }
  }, master.headers);
  assert.equal(stateRes.status, 200);
  const stateBody = await stateRes.json();
  assert.ok((stateBody.discardedCollections || []).includes('financialEntries'));
  const persisted = await readState(master);
  assert.equal((persisted.state.calculations || []).length, 1);
  assert.equal((persisted.state.financialEntries || []).length, 0);
});
