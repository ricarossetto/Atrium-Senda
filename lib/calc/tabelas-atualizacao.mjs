import { parseDec, add, mul, div, min, toCents, fromCents, toFixedString } from './decimal.mjs';
import { assertPeriodValue, monthAfter } from './calendar.mjs';
import { INPC_MENSAL, INPC_FONTE } from './dados/inpc-mensal.mjs';
import { IGPDI_MENSAL, IGPDI_FONTE } from './dados/igpdi-mensal.mjs';
import { IPCR_MENSAL, IPCR_FONTE } from './dados/ipcr-mensal.mjs';
import { SALARIO_MINIMO_HISTORICO, SALARIO_MINIMO_FONTE } from './dados/salario-minimo.mjs';
import { TETOS_CONTRIBUICAO, TETOS_FONTE } from './dados/tetos-contribuicao.mjs';

export const PERFIS_CORRECAO = Object.freeze({
  'trf3-v1': Object.freeze({
    id: 'trf3-v1',
    nome: 'TRF3 / Prévius (IPC-R → INPC → IGP-DI → INPC)',
    faixas: Object.freeze([
      Object.freeze({ inicio: '1994-07', fim: '1995-06', serie: 'IPC-R' }),
      Object.freeze({ inicio: '1995-07', fim: '1996-03', serie: 'INPC' }),
      Object.freeze({ inicio: '1996-04', fim: '2004-01', serie: 'IGP-DI' }),
      Object.freeze({ inicio: '2004-02', fim: null, serie: 'INPC' })
    ])
  }),
  inpc: Object.freeze({
    id: 'inpc',
    nome: 'INPC integral (série 188 BCB/IBGE)',
    faixas: Object.freeze([
      Object.freeze({ inicio: '1994-07', fim: null, serie: 'INPC' })
    ])
  })
});

const MAPAS_SERIES = Object.freeze({
  INPC: { mapa: new Map(INPC_MENSAL.map((item) => [item.competencia, item.taxa])), ultima: INPC_MENSAL.at(-1)?.competencia || null, fonte: INPC_FONTE },
  'IGP-DI': { mapa: new Map(IGPDI_MENSAL.map((item) => [item.competencia, item.taxa])), ultima: IGPDI_MENSAL.at(-1)?.competencia || null, fonte: IGPDI_FONTE },
  'IPC-R': { mapa: new Map(IPCR_MENSAL.map((item) => [item.competencia, item.taxa])), ultima: IPCR_MENSAL.at(-1)?.competencia || null, fonte: IPCR_FONTE }
});

export class AtualizacaoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AtualizacaoError';
  }
}

export function tetoVigente(competencia) {
  assertPeriodValue(competencia, 'competência');
  let vigente = null;
  for (const item of TETOS_CONTRIBUICAO) {
    if (item.competencia <= competencia) vigente = item;
    else break;
  }
  if (!vigente) throw new AtualizacaoError(`Sem teto de contribuição cadastrado para ${competencia}.`);
  return { competencia: vigente.competencia, teto: vigente.teto, fonte: TETOS_FONTE };
}

export function salarioMinimoVigente(competencia) {
  assertPeriodValue(competencia, 'competência');
  let vigente = null;
  for (const item of SALARIO_MINIMO_HISTORICO) {
    if (item.competencia <= competencia) vigente = item;
    else break;
  }
  if (!vigente) throw new AtualizacaoError(`Sem salário mínimo cadastrado para ${competencia}.`);
  return { competencia: vigente.competencia, valor: vigente.valor, fonte: SALARIO_MINIMO_FONTE };
}

export function serieDoPerfil(perfilId, competencia) {
  assertPeriodValue(competencia, 'competência');
  const perfil = PERFIS_CORRECAO[perfilId];
  if (!perfil) throw new AtualizacaoError(`Perfil de correção desconhecido: ${perfilId}.`);
  for (const faixa of perfil.faixas) {
    if (competencia >= faixa.inicio && (!faixa.fim || competencia <= faixa.fim)) {
      return faixa.serie;
    }
  }
  throw new AtualizacaoError(`Perfil ${perfilId} sem faixa de série configurada para ${competencia}.`);
}

const FATOR_PERFIL_CACHE = new Map();

export function fatorAtualizacaoPerfil(competencia, referencia, options = {}) {
  assertPeriodValue(competencia, 'competência');
  assertPeriodValue(referencia, 'competência de referência');
  if (competencia > referencia) {
    throw new AtualizacaoError(`Competência ${competencia} é posterior à referência ${referencia}.`);
  }
  const perfilId = options.perfil || options.perfilCorrecao || 'trf3-v1';
  const parcial = options.parcial !== false;
  const serieRef = serieDoPerfil(perfilId, referencia);
  const ultimaSerie = MAPAS_SERIES[serieRef]?.ultima || MAPAS_SERIES.INPC.ultima;
  let limite = referencia;
  let limiteAplicado = null;
  if (parcial && ultimaSerie && referencia > ultimaSerie) {
    limite = ultimaSerie;
    limiteAplicado = ultimaSerie;
  }
  if (competencia > limite) {
    return {
      fator: parseDec('1'),
      indice: '1.000000',
      meses: 0,
      perfil: perfilId,
      seriesUsadas: [serieRef],
      substituicoesInpc: [],
      limiteAplicado,
      parcial: Boolean(limiteAplicado),
      fonte: MAPAS_SERIES[serieRef]?.fonte || INPC_FONTE
    };
  }
  const cacheKey = `${perfilId}|${competencia}|${limite}`;
  const cached = FATOR_PERFIL_CACHE.get(cacheKey);
  if (cached) {
    return {
      ...cached,
      seriesUsadas: [...cached.seriesUsadas],
      substituicoesInpc: [...cached.substituicoesInpc],
      limiteAplicado,
      parcial: Boolean(limiteAplicado)
    };
  }
  let fator = parseDec('1');
  let meses = 0;
  let cursor = competencia;
  const seriesUsadas = [];
  const substituicoesInpc = [];
  while (cursor <= limite) {
    const seriePerfil = serieDoPerfil(perfilId, cursor);
    let serieUsada = seriePerfil;
    let taxa = MAPAS_SERIES[seriePerfil]?.mapa.get(cursor);
    if (taxa === undefined && seriePerfil !== 'INPC') {
      taxa = MAPAS_SERIES.INPC.mapa.get(cursor);
      if (taxa !== undefined) {
        serieUsada = 'INPC';
        substituicoesInpc.push(`${cursor}: ${seriePerfil}→INPC`);
      }
    }
    if (taxa === undefined) {
      throw new AtualizacaoError(`Série ${seriePerfil} sem valor para ${cursor}.`);
    }
    if (!seriesUsadas.includes(serieUsada)) seriesUsadas.push(serieUsada);
    fator = mul(fator, add(parseDec('1'), div(parseDec(taxa), parseDec('100'))));
    meses += 1;
    cursor = monthAfter(cursor);
  }
  const baseResult = {
    fator,
    indice: toFixedString(fator, 6),
    meses,
    perfil: perfilId,
    seriesUsadas,
    substituicoesInpc,
    fonte: `${PERFIS_CORRECAO[perfilId].nome} — ${INPC_FONTE}`
  };
  if (FATOR_PERFIL_CACHE.size < 25_000) {
    FATOR_PERFIL_CACHE.set(cacheKey, baseResult);
  }
  return {
    ...baseResult,
    seriesUsadas: [...seriesUsadas],
    substituicoesInpc: [...substituicoesInpc],
    limiteAplicado,
    parcial: Boolean(limiteAplicado)
  };
}

export function fatorAtualizacao(competencia, referencia, options = {}) {
  assertPeriodValue(competencia, 'competência');
  assertPeriodValue(referencia, 'competência de referência');
  if (competencia > referencia) {
    throw new AtualizacaoError(`Competência ${competencia} é posterior à referência ${referencia}.`);
  }
  if (options.perfil || options.perfilCorrecao) {
    return fatorAtualizacaoPerfil(competencia, referencia, options);
  }
  const serie = options.serie || INPC_MENSAL;
  const porMes = new Map(serie.map(item => [item.competencia, item.taxa]));
  let fator = parseDec('1');
  let meses = 0;
  let cursor = competencia;
  while (cursor <= referencia) {
    const taxa = porMes.get(cursor);
    if (taxa === undefined) throw new AtualizacaoError(`Série de atualização sem valor para ${cursor}.`);
    fator = mul(fator, add(parseDec('1'), div(parseDec(taxa), parseDec('100'))));
    meses += 1;
    cursor = monthAfter(cursor);
  }
  return { fator, indice: toFixedString(fator, 6), meses, fonte: options.fonte || INPC_FONTE };
}

export function corrigirSalario(competencia, salarioNominal, referencia, options = {}) {
  const salario = parseDec(salarioNominal);
  if (salario < 0n) throw new AtualizacaoError('Salário de contribuição não pode ser negativo.');
  const { teto } = tetoVigente(competencia);
  const considerado = min(salario, parseDec(teto));
  const atualizacao = fatorAtualizacao(competencia, referencia, options);
  const { fator, indice, fonte } = atualizacao;
  const corrigido = mul(considerado, fator);
  return {
    competencia,
    salarioNominal: toFixedString(salario, 2),
    teto,
    considerado: toFixedString(considerado, 2),
    indice,
    corrigido: toFixedString(fromCents(toCents(corrigido)), 2),
    corrigidoDec: corrigido,
    fonte,
    ...(atualizacao.perfil ? { perfil: atualizacao.perfil, limiteAplicado: atualizacao.limiteAplicado, parcial: atualizacao.parcial } : {})
  };
}

export function fontesAtualizacao() {
  return {
    tetos: TETOS_FONTE,
    inpc: INPC_FONTE,
    igpdi: IGPDI_FONTE,
    ipcr: IPCR_FONTE,
    salarioMinimo: SALARIO_MINIMO_FONTE
  };
}
