import { MAX_CARACTERES_LINHA, MAX_CARACTERES_TEXTO_CNIS, acharMilharComEspaco, acharValor, avisosDeLeitura, comoEscrito, ficouDeFora, lerLinhaCnis, normalizarValorMonetario, prepararLinha, temCompetenciaMalEscrita } from './cnis.mjs';
import { periodsInRange } from './calendar.mjs';
import { plural } from '../plural.mjs';
import { normalizeBounded } from '../bounded-normalize.mjs';

export class CnisExtratoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CnisExtratoError';
  }
}

const CNPJ_RE = /\b(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})\b/;
const DATA_RE = /\b(\d{2})\/(\d{2})\/(\d{4})\b/g;
const COMPETENCIA_RE = /\b(0[1-9]|1[0-2])[\/](\d{4})\b/;
const COMPETENCIAS_RE = new RegExp(COMPETENCIA_RE, 'g');
const INDICADOR_RE = /\b([A-Z]{2,12}(?:-[A-Z0-9]{2,12})*)\b/g;
const INDICADORES_IGNORADOS = new Set(['CNPJ', 'NIT', 'PIS', 'PASEP', 'CPF', 'RG', 'UF', 'SIM', 'NAO', 'NB', 'DIB', 'DCB', 'DID', 'DER', 'RMI', 'DV', 'IDENT', 'EMPREGADOR', 'BENEFICIO', 'REMUNERACAO', 'COMPETENCIA', 'TOTAL']);

function semAcento(valor) {
  return normalizeBounded(String(valor ?? ''), 'NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function datasDaLinha(linha) {
  const datas = [];
  for (const match of linha.matchAll(DATA_RE)) {
    datas.push(`${match[3]}-${match[2]}-${match[1]}`);
  }
  return datas;
}

function competenciaIso(mes, ano) {
  return `${ano}-${mes}`;
}

const competenciaBr = iso => `${iso.slice(5)}/${iso.slice(0, 4)}`;

function detectarSecao(linha) {
  const alvo = semAcento(linha);
  if (/relacoes previdenciarias/.test(alvo)) return 'vinculos';
  if (/remuneracoes/.test(alvo)) return 'remuneracoes';
  if (/beneficios/.test(alvo)) return 'beneficios';
  if (/dados cadastrais|identificacao do segurado/.test(alvo)) return 'cadastro';
  return null;
}

function nomeEmpregador(linha, cnpj) {
  const semCnpj = linha.replace(cnpj, ' ').replace(/\s{2,}/g, ' ').trim();
  const semRotulo = semCnpj.replace(/^cnpj[:\s-]*/i, '').trim();
  const semDatas = semRotulo.replace(DATA_RE, ' ').replace(/\s{2,}/g, ' ').trim();
  // A busca só começa no início de uma sequência de separadores: o custo segue o tamanho da linha.
  return semDatas.replace(/(?<![;|])[;|]+$/, '').trim();
}

function extrairIndicadores(linha, valor) {
  const semValor = valor ? linha.replace(valor, ' ') : linha;
  const indicadores = [];
  for (const match of semValor.matchAll(INDICADOR_RE)) {
    const codigo = match[1];
    if (!INDICADORES_IGNORADOS.has(codigo)) indicadores.push(codigo);
  }
  return [...new Set(indicadores)];
}

export function consolidarCnis({ vinculos, beneficios = [], avisos = [], origem = 'texto', linhasDeFora = 0 }) {
  const todasCompetencias = [];
  const avisosConsolidados = [...avisos];
  vinculos.forEach((vinculo, indice) => {
    vinculo.competencias.sort((a, b) => (a.competencia < b.competencia ? -1 : 1));
    const vistos = new Set();
    vinculo.competencias = vinculo.competencias.filter(item => {
      if (vistos.has(item.competencia)) {
        avisosConsolidados.push(`Competência duplicada ${competenciaBr(item.competencia)} no vínculo ${vinculo.cnpj || indice + 1}; mantida uma ocorrência.`);
        return false;
      }
      vistos.add(item.competencia);
      todasCompetencias.push({ ...item, vinculoIndex: indice });
      return true;
    });
  });

  const porCompetencia = new Map();
  for (const item of todasCompetencias) {
    if (!porCompetencia.has(item.competencia)) porCompetencia.set(item.competencia, new Set());
    porCompetencia.get(item.competencia).add(item.vinculoIndex);
  }
  const concomitancias = [...porCompetencia.entries()]
    .filter(([, indices]) => indices.size > 1)
    .map(([competencia, indices]) => ({ competencia, vinculos: [...indices] }));

  const lacunas = [];
  if (todasCompetencias.length > 0) {
    const periodos = todasCompetencias.map(item => item.competencia).sort();
    const presentes = new Set(periodos);
    const [anoIni, mesIni] = periodos[0].split('-').map(Number);
    const [anoFim, mesFim] = periodos[periodos.length - 1].split('-').map(Number);
    const mesesJanela = (anoFim - anoIni) * 12 + (mesFim - mesIni) + 1;
    if (mesesJanela <= 720) {
      const janela = periodsInRange(periodos[0], periodos[periodos.length - 1]);
      for (const periodo of janela) {
        if (!presentes.has(periodo)) lacunas.push(periodo);
      }
    } else {
      avisosConsolidados.push('Janela de competências acima de 60 anos; lacunas não foram detalhadas.');
    }
  }

  const indicadores = todasCompetencias.flatMap(item =>
    (item.indicadores || []).map(codigo => ({ codigo, competencia: item.competencia, vinculoIndex: item.vinculoIndex })));

  if (origem === 'ocr') {
    avisosConsolidados.unshift('Leitura por OCR: confira cada competência e remuneração antes de aplicar.');
  }
  if (indicadores.length > 0) {
    avisosConsolidados.push(`${indicadores.length} ${plural(indicadores.length, 'indicador de pendência encontrado', 'indicadores de pendência encontrados')}; a conferência é manual e nenhum período é corrigido automaticamente.`);
  }
  if (concomitancias.length > 0) {
    avisosConsolidados.push(`${concomitancias.length} ${plural(concomitancias.length, 'competência', 'competências')} ${plural(concomitancias.length, 'concomitante', 'concomitantes')} entre vínculos; confira antes de somar tempo.`);
  }
  if (lacunas.length > 0) {
    avisosConsolidados.push(`${lacunas.length} ${plural(lacunas.length, 'mês', 'meses')} sem contribuição na janela; confira se há período a regularizar.`);
  }
  if (todasCompetencias.length === 0) {
    throw new CnisExtratoError(['Nenhuma competência com remuneração foi reconhecida no documento.', ...avisos.filter(aviso => /^(?:Competência|Remuneração negativa|Linha com) /.test(aviso)).slice(0, 1)].join(' '));
  }

  return {
    modo: origem,
    vinculos,
    beneficios,
    competencias: todasCompetencias.sort((a, b) => (a.competencia < b.competencia ? -1 : 1)),
    indicadores,
    lacunas,
    concomitancias,
    resumo: {
      vinculos: vinculos.length,
      competencias: todasCompetencias.length,
      beneficios: beneficios.length,
      indicadores: indicadores.length,
      lacunas: lacunas.length,
      concomitancias: concomitancias.length,
      primeiraCompetencia: todasCompetencias.map(item => item.competencia).sort()[0],
      ultimaCompetencia: todasCompetencias.map(item => item.competencia).sort().pop()
    },
    linhasDeFora,
    avisos: avisosConsolidados
  };
}

export function parseCnisExtrato(texto, options = {}) {
  if (typeof texto !== 'string' || !texto.trim()) throw new CnisExtratoError('Texto do CNIS vazio.');
  if (texto.length > MAX_CARACTERES_TEXTO_CNIS) throw new CnisExtratoError('Texto do CNIS excede o limite de 800 mil caracteres.');
  const todasLinhas = texto.split(/\r?\n/).map(linha => linha.trim()).filter(Boolean);
  const linhas = todasLinhas.filter(linha => linha.length <= MAX_CARACTERES_LINHA);
  const linhasLongas = todasLinhas.length - linhas.length;
  const vinculos = [];
  const vinculoPorCnpj = new Map();
  const beneficios = [];
  const avisos = [];
  let secao = null;
  let vinculoAtual = null;
  let competenciasSemVinculo = 0;
  let linhasDeFora = linhasLongas;
  const foraDaLeitura = { descartadas: [], negativas: [], ambiguas: [], semValor: [], sobras: [], contribuicoes: [] };

  const garantirVinculo = () => {
    if (!vinculoAtual) {
      vinculoAtual = { cnpj: null, empregador: 'Vínculo não identificado no texto', tipoFiliacao: null, inicio: null, fim: null, competencias: [] };
      vinculos.push(vinculoAtual);
    }
    return vinculoAtual;
  };

  for (const linha of linhas) {
    const novaSecao = detectarSecao(linha);
    if (novaSecao) {
      secao = novaSecao;
      continue;
    }
    const cnpjMatch = linha.match(CNPJ_RE);
    if (cnpjMatch && secao !== 'beneficios') {
      const cnpjNumeros = cnpjMatch[1].replace(/[^\d]/g, '');
      const datas = datasDaLinha(linha);
      const existente = vinculoPorCnpj.get(cnpjNumeros);
      if (existente) {
        vinculoAtual = existente;
        if (!existente.inicio && datas[0]) existente.inicio = datas[0];
        if (!existente.fim && datas[1]) existente.fim = datas[1];
        continue;
      }
      vinculoAtual = {
        cnpj: cnpjNumeros,
        empregador: nomeEmpregador(linha, cnpjMatch[1]) || 'Empregador sem nome legível',
        tipoFiliacao: null,
        inicio: datas[0] || null,
        fim: datas[1] || null,
        competencias: []
      };
      vinculos.push(vinculoAtual);
      vinculoPorCnpj.set(cnpjNumeros, vinculoAtual);
      if (datas.length === 0) avisos.push(`Vínculo ${vinculoAtual.cnpj} sem datas legíveis; confira no extrato.`);
      continue;
    }
    if (secao !== 'beneficios' && (COMPETENCIA_RE.test(linha) || temCompetenciaMalEscrita(linha))) {
      const leitura = lerLinhaCnis(linha, { competencias: COMPETENCIAS_RE, virgulaPrimeiro: true });
      const { lidas, descartadas, semValor, ambigua } = leitura;
      foraDaLeitura.descartadas.push(...descartadas);
      foraDaLeitura.sobras.push(...leitura.sobras);
      foraDaLeitura.contribuicoes.push(...leitura.contribuicoes);
      if (ambigua) foraDaLeitura.ambiguas.push({ competencias: ambigua, causa: leitura.causa });
      // Fora da lista de remunerações, competência sozinha é só uma referência no texto.
      const faltantes = secao === 'remuneracoes' || lidas.length + descartadas.length > 0 ? semValor : [];
      foraDaLeitura.semValor.push(...faltantes);
      if (ficouDeFora({ ...leitura, semValor: faltantes })) linhasDeFora += 1;
      for (const { competencia, valor, trecho } of lidas) {
        const compIso = competenciaIso(competencia.slice(0, 2), competencia.slice(3));
        if (valor.startsWith('-')) {
          foraDaLeitura.negativas.push({ competencia, valor });
          continue;
        }
        const salario = normalizarValorMonetario(valor);
        if (Number(salario) <= 0) {
          avisos.push(`Remuneração zerada ou não positiva (${valor}) na competência ${competencia} ignorada; confira no extrato.`);
          continue;
        }
        const alvo = garantirVinculo();
        if (!alvo.cnpj) competenciasSemVinculo += 1;
        alvo.competencias.push({ competencia: compIso, salario, indicadores: extrairIndicadores(trecho, valor) });
      }
      continue;
    }
    if (secao === 'beneficios') {
      const numeroMatch = linha.match(/\b(\d{3}\.\d{3}\.\d{3}-\d)\b/);
      const datas = datasDaLinha(linha);
      const preparada = prepararLinha(linha);
      const valor = acharValor(preparada, true);
      const semLeitura = valor ? null : acharMilharComEspaco(preparada);
      if (numeroMatch || datas.length > 0) {
        let valorBeneficio = null;
        if (semLeitura) avisos.push(`Valor (${comoEscrito(semLeitura)}) na seção de benefícios não reconhecido; confira no extrato.`);
        if (valor) {
          if (valor.startsWith('-')) {
            avisos.push(`Valor negativo (${valor}) na seção de benefícios ignorado; confira no extrato.`);
          } else {
            valorBeneficio = normalizarValorMonetario(valor);
          }
        }
        beneficios.push({
          numero: numeroMatch ? numeroMatch[1] : null,
          inicio: datas[0] || null,
          fim: datas[1] || null,
          valor: valorBeneficio,
          linha: linha.slice(0, 160)
        });
      }
    }
  }

  const avisosExtras = avisosDeLeitura(foraDaLeitura);
  if (linhasLongas > 0) {
    avisosExtras.push(`${linhasLongas} ${plural(linhasLongas, 'linha longa demais foi ignorada', 'linhas longas demais foram ignoradas')}; confira se o texto manteve as quebras de linha do extrato.`);
  }
  if (competenciasSemVinculo > 0) {
    avisosExtras.push(`${competenciasSemVinculo} ${plural(competenciasSemVinculo, 'competência sem vínculo identificado foi agrupada', 'competências sem vínculo identificado foram agrupadas')} em "Vínculo não identificado".`);
  }
  return consolidarCnis({
    vinculos,
    beneficios,
    avisos: [...avisos, ...avisosExtras],
    linhasDeFora,
    origem: options.origem === 'ocr' ? 'ocr' : 'texto'
  });
}
