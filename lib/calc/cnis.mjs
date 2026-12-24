import { plural } from '../plural.mjs';
export class CnisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CnisError';
  }
}

const PERIODO_RE = /\b(0[1-9]|1[0-2])[\/-](\d{4})\b/;
// Dígitos limitados e início fora de outro número: sem isso, uma sequência longa
// de dígitos faz a expressão recomeçar a busca a cada posição da linha. Com ponto decimal,
// o número precisa acabar ali: "1.500" não é 1,50 e "1234.567,89" não é 1234,56.
const VALOR_RE = /(?<!\d)(?<!\d\.)(\d{1,3}(?:\.\d{3}){1,4},\d{2}|\d{1,12},\d{2}|\d{1,12}\.\d{2}(?!\d|[.,]\d))/;
/** Linhas reais do extrato têm poucas centenas de caracteres. */
export const MAX_CARACTERES_LINHA = 2_000;
const MAX_CARACTERES = 400_000;
const MAX_COMPETENCIAS = 600;
const MAX_VALORES_INFORMADOS = 20;

// CNPJ, NIT e outros números com traço ou barra não são valores. As duas primeiras buscas só
// começam no início de um número. A terceira começa uma vez, no início do trecho, e cada espaço
// só cabe em um pedaço dela: com dois pedaços vizinhos aceitando espaços, uma linha só de espaços
// custaria o quadrado do tamanho.
const NUMERO_DE_DOCUMENTO_RE = /(?<![\d.])[\d.]+[/-]\d[\d./-]*/g;
const NUMERO_COM_SEPARADOR_RE = /(?<!\d)-?\d+(?:[.,]+\d+)+/;
const INTEIRO_LOGO_DEPOIS_RE = /^[^\p{L}\p{N}]*?(?:R\$\s*)?(-?\d{3,})(?!\d)/u;

// Data completa (dd/mm/aaaa) não é competência: "10/12/2026" traz "12/2026" dentro dela.
const DATA_COMPLETA_RE = /(?<![\d.,/-])\d{1,2}([/.-])\d{1,2}\1\d{4}(?!\d)/g;
// Norma citada: "Lei nº 9.876, de 11/1999", "Portaria 12/2020", "EC 103/2019". O número só pode
// vir logo depois, separado por ligações conhecidas, e valor com centavos nunca é número de norma.
const LIGACAO_DE_NORMA = String.raw`(?:[\s.,:ºª°/-]|n[ºo°ª]?|n[úu]mero|complementar|federal|estadual|municipal|constitucional|ordin[áa]ria|delegada|conjunta|interministerial|presidencial|inss|pres|mps|mpas|mtp|mf|me|d[aeo]){0,12}`;
const NORMA_CITADA_RE = new RegExp(
  String.raw`\b(?:(?:lei|decreto(?:-lei)?|emenda|medida provis[óo]ria|portaria|instru[çc][ãa]o normativa|resolu[çc][ãa]o|s[úu]mula|tema|artigo)\b${LIGACAO_DE_NORMA}|(?:lc|ec|mp|in)\b[\s.nº°ª]{0,6}(?=\d[\d.]*\/\d))`
  + String.raw`(?!\d[\d.]*,\d{2}(?!\d))(\d[\d.]*(?:\/\d{2,4})?)(?:,?\s{1,3}de\s{1,3}(?:\d{1,2}\/)?(?:19|20)\d{2}(?!\d))?`, 'giu');
const FORMA_DE_COMPETENCIA_RE = /^(?:0[1-9]|1[0-2])\/\d{4}$/;
const apagar = trecho => ' '.repeat(trecho.length);

/** Apaga, sem mudar as posições, o que não é competência nem remuneração. */
function semReferencias(linha) {
  let citaNorma = false;
  const texto = linha.replace(DATA_COMPLETA_RE, apagar).replace(NORMA_CITADA_RE, (trecho, numero) => {
    citaNorma = true;
    // "Portaria 12/2020" e o empregador "MP" em "MP 01/2020 1.500" têm a mesma forma: fica para o valor decidir.
    return FORMA_DE_COMPETENCIA_RE.test(numero) ? trecho : apagar(trecho);
  });
  return { texto, citaNorma };
}

/**
 * Competência de uma linha sem remuneração em formato aceito, com o número que tem cara de valor
 * (`02/2020 1234.567,89`, `02/2020 1.500`) ou `valor: null`. Nada é adivinhado: serve ao aviso.
 * Data completa e norma citada não são competência, e a linha que só traz isso devolve `null`.
 */
export function valorNaoReconhecido(linha) {
  const { texto, citaNorma } = semReferencias(linha);
  const periodo = texto.match(PERIODO_RE);
  if (!periodo) return null;
  const depois = texto.slice(periodo.index + periodo[0].length).replace(NUMERO_DE_DOCUMENTO_RE, ' ');
  const antes = texto.slice(0, periodo.index).replace(NUMERO_DE_DOCUMENTO_RE, ' ');
  const achado = depois.match(NUMERO_COM_SEPARADOR_RE)?.[0]
    ?? depois.match(INTEIRO_LOGO_DEPOIS_RE)?.[1]
    ?? antes.match(NUMERO_COM_SEPARADOR_RE)?.[0];
  if (!achado && citaNorma) return null;
  return { competencia: `${periodo[1]}/${periodo[2]}`, valor: achado?.slice(0, 40) ?? null };
}

/** Um aviso por valor descartado, com teto para arquivos inteiros fora do formato. */
export function avisosDeValorDescartado(descartados) {
  const avisos = descartados.slice(0, MAX_VALORES_INFORMADOS).map(({ competencia, valor }) =>
    `Competência ${competencia}: o valor "${valor}" não foi reconhecido e ficou de fora. Confira no extrato e inclua à mão, no formato 1.500,00.`);
  const restantes = descartados.length - avisos.length;
  if (restantes > 0) avisos.push(`Mais ${restantes} ${plural(restantes, 'valor ficou', 'valores ficaram')} de fora pelo mesmo motivo.`);
  return avisos;
}

export function normalizarValorMonetario(valor) {
  const raw = String(valor ?? '').replace(/R\$\s*/i, '').trim();
  if (/^\d{1,3}(\.\d{3})*,\d{2}$/.test(raw)) return raw.replaceAll('.', '').replace(',', '.');
  if (/^\d+,\d{2}$/.test(raw)) return raw.replace(',', '.');
  if (/^\d+\.\d{2}$/.test(raw)) return raw;
  throw new CnisError(`Valor monetário não reconhecido: ${valor}.`);
}

export function parseCnisText(text) {
  if (typeof text !== 'string' || !text.trim()) throw new CnisError('Cole o texto do CNIS para importar.');
  if (text.length > MAX_CARACTERES) throw new CnisError('Texto do CNIS excede o limite de 400 mil caracteres.');
  const competencias = [];
  const vistas = new Set();
  const descartados = [];
  let ignoradas = 0;
  let duplicadas = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.length > MAX_CARACTERES_LINHA || /^(total|soma|base|subtotal)/i.test(line)) {
      ignoradas += 1;
      continue;
    }
    const periodo = line.match(PERIODO_RE);
    const valor = line.match(VALOR_RE);
    if (!periodo || !valor) {
      ignoradas += 1;
      const descartado = valor ? null : valorNaoReconhecido(line);
      if (descartado?.valor) descartados.push(descartado);
      continue;
    }
    const competencia = `${periodo[2]}-${periodo[1]}`;
    let salario;
    try {
      salario = normalizarValorMonetario(valor[1]);
    } catch (error) {
      ignoradas += 1;
      continue;
    }
    if (!Number(salario) || Number(salario) <= 0) {
      ignoradas += 1;
      continue;
    }
    if (competencias.length >= MAX_COMPETENCIAS) {
      throw new CnisError(`O CNIS excede ${MAX_COMPETENCIAS} competências; divida a importação por período.`);
    }
    if (vistas.has(competencia)) {
      duplicadas += 1;
      continue;
    }
    vistas.add(competencia);
    competencias.push({ competencia, salario });
  }
  if (competencias.length === 0) {
    throw new CnisError('Nenhuma competência com remuneração foi reconhecida; cole as linhas do extrato com mês/ano e valor.' + (descartados.length ? ` ${avisosDeValorDescartado(descartados)[0]}` : ''));
  }
  competencias.sort((a, b) => (a.competencia < b.competencia ? -1 : a.competencia > b.competencia ? 1 : 0));
  const avisos = [
    'Extração assistida: confira cada competência e remuneração no extrato original antes de calcular.',
    'Os valores do CNIS são nominais; corrija os salários para a data de referência antes do cálculo.',
    'Indicadores de pendência não alteram a competência importada e continuam exigindo conferência manual.'
  ];
  if (ignoradas > 0) avisos.push(`${ignoradas} ${plural(ignoradas, 'linha', 'linhas')} sem competência ou remuneração ${plural(ignoradas, 'foi ignorada', 'foram ignoradas')}.`);
  avisos.push(...avisosDeValorDescartado(descartados));
  if (duplicadas > 0) avisos.push(`${duplicadas} ${plural(duplicadas, 'competência', 'competências')} ${plural(duplicadas, 'duplicada', 'duplicadas')} ${plural(duplicadas, 'foi mantida', 'foram mantidas')} apenas uma vez.`);
  return {
    competencias,
    resumo: { reconhecidas: competencias.length, ignoradas, duplicadas },
    avisos
  };
}
