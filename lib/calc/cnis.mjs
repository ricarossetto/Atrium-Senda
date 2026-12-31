import { plural } from '../plural.mjs';
export class CnisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CnisError';
  }
}

const COMPETENCIAS_RE = /\b(0[1-9]|1[0-2])[\/-](\d{4})\b/g;
// Formatos de valor aceitos: 1.500,00 · 1500,00 · 1500.00 · 1,500.00. Dígitos limitados e início
// fora de outro número: sem isso, uma sequência longa de dígitos faz a expressão recomeçar a busca
// a cada posição da linha. O número também precisa acabar ali: "1,500" e "1.500" não são 1,50,
// "1234,567" não é 1234,56 e "1234.567,89" não é 1234,56.
const VALOR = String.raw`(?:\d{1,3}(?:\.\d{3}){1,4},\d{2}|\d{1,3}(?:,\d{3}){1,4}\.\d{2}|\d{1,12}[.,]\d{2})(?!\d|[.,]\d)`;
// Marca, dentro da linha preparada, o espaço que separa o milhar ("1 500,00"). O caractere é de uso
// privado; se vier no texto, vira um caractere invisível antes da leitura. Com a marca, "500,00" deixa
// de ser lido como um valor sozinho.
const MARCA = '\ue000';
const INICIO_DE_VALOR = String.raw`(?<!\d)(?<!\d[.,])(?<!${MARCA}\.?)`;
const VALOR_RE = new RegExp(`(-?${INICIO_DE_VALOR}${VALOR})`);
const SO_VALOR_RE = new RegExp(`^-?${VALOR}$`);
// A busca pela vírgula vai só até o tamanho do maior valor aceito. Sem esse limite, cada dígito de
// "..1..1..1" percorreria o resto da linha, e o custo seria o quadrado do tamanho.
const VALOR_COM_VIRGULA_RE = new RegExp(String.raw`(-?${INICIO_DE_VALOR}(?=\d[\d.]{0,18},)${VALOR})`);
const CENTAVOS_COM_PONTO_RE = /^-?\d+\.\d{2}$/;
/** Linhas reais do extrato têm poucas centenas de caracteres. */
export const MAX_CARACTERES_LINHA = 2_000;
export const MAX_CARACTERES_TEXTO_CNIS = 800_000;
const MAX_COMPETENCIAS = 600;
const MAX_VALORES_INFORMADOS = 20;
const MAX_COMPETENCIAS_CITADAS = 10;

// CNPJ, NIT e outros números com traço ou barra não são valores. As duas primeiras buscas só
// começam no início de um número. As outras começam uma vez, no início do trecho, e cada espaço
// só cabe em um pedaço delas: com dois pedaços vizinhos aceitando espaços, uma linha só de espaços
// custaria o quadrado do tamanho.
const NUMERO_DE_DOCUMENTO_RE = /(?<![\d.])(?<!\d,)[\d.]+[/-]\d[\d./-]*/g;
const NUMERO_COM_SEPARADOR_RE = new RegExp(String.raw`(?<!\d)-?\d+(?:[.,${MARCA}]+\d+)+`);
const NUMERO_LOGO_DEPOIS_RE = new RegExp(String.raw`^[^\p{L}\p{N}]*?(?:R\$\s*)?(-?\d+(?:[.,${MARCA}]+\d+)+)`, 'u');
// Três algarismos colados a "LC" ou "EC" são da lei citada no indicador ("IREC-LC123", "PSC-MEN-SM-EC103"),
// não um número. Colados a outra palavra ("Rs123 456,78", "Valor123 456,78"), podem ser milhar.
const FIM_DE_INDICADOR = String.raw`(?<=(?<!\p{L})[LE]C)\d{3}(?!\d)`;
const NUMERO_SOLTO_RE = new RegExp(String.raw`\d[.,]+\d|(?<!\d)(?!${FIM_DE_INDICADOR})\d{3}`, 'u');
const INTEIRO_LOGO_DEPOIS_RE = /^[^\p{L}\p{N}]*?(?:R\$\s*)?(-?\d{3,})(?!\d)/u;

// Data completa (dd/mm/aaaa) não é competência: "10/12/2026" traz "12/2026" dentro dela.
// O hífen antes dela só a exclui quando vem de outro número: em "01/03/2018 -31/12/2019" é intervalo.
const DATA_COMPLETA_RE = /(?<![\d.,/]|(?<!\/\d{4})(?<=\d)-)\d{1,2}([/.-])\d{1,2}\1\d{4}(?!\d)/g;
// Norma citada: "Lei nº 9.876, de 11/1999", "Portaria 12/2020", "EC 103/2019". O número só pode
// vir logo depois, separado por ligações conhecidas. Não é número de norma o que tem formato de valor
// ("Lei 1500.00") nem o que segue depois de uma vírgula ("Lei 1,500"), salvo outra norma ("8.212,8.213/91").
// "Tema 5.10" fica com a norma: curto assim, é mais item que remuneração.
// Cada ligação tem uma só leitura ("nº" não é também "n" e "º"): com duas, as tentativas dobrariam a cada uma.
const LIGACAO_DE_NORMA = String.raw`(?:[\s.,:ºª°/-]|n(?:[ºo°ª]|(?![ºo°ª]))|n[úu]mero|complementar|federal|estadual|municipal|constitucional|ordin[áa]ria|delegada|conjunta|interministerial|presidencial|inss|pres|mps|mpas|mtp|mf|me|d[aeo]){0,12}`;
const NAO_E_VALOR = String.raw`(?!\d{1,3}\.?${MARCA})(?!(?!\d{1,2}\.\d{2}(?!\d))${VALOR}(?![/-]\d))(?!\d[\d.]*,(?!\d[\d.]*[/-]\d)\d)`;
const NORMA_CITADA_RE = new RegExp(
  String.raw`\b(?:(?:lei|decreto(?:-lei)?|emenda|medida provis[óo]ria|portaria|instru[çc][ãa]o normativa|resolu[çc][ãa]o|s[úu]mula|tema|artigo)\b${LIGACAO_DE_NORMA}|(?:lc|ec|mp|in)\b[\s.nº°ª]{0,6}(?=\d[\d.]*\/\d))`
  + String.raw`${NAO_E_VALOR}(\d[\d.]*(?:\/\d{2,4})?)(?:,?\s{1,3}de\s{1,3}(?:\d{1,2}\/)?(?:19|20)\d{2}(?!\d))?`, 'giu');
// "14.30" e "5.10" podem ser horário ou versão. Fora do lado de um mês/ano, só valem com "R$" antes.
// A hora vai até 23: "85.50" é valor.
const HORARIO_OU_VERSAO_RE = /(?<!R\$\s{0,40}-?)(?<![\d.,])(?:[01]?\d|2[0-3])\.\d{2}(?!\d|[.,]\d)/gi;
const FORMA_DE_COMPETENCIA_RE = /^(?:0[1-9]|1[0-2])\/\d{4}$/;
const INDICADOR_LOGO_DEPOIS_RE = /^[\s:;,(–-]{0,6}[A-Z]{2,12}(?:-[A-Z0-9]{2,12})+(?![A-Za-z])/;
const LIGADA_A_NORMA_RE = /(?<!\p{L})(?:pel[ao]|d[aeo]|n[ao]|à|ao?)\s{0,3}$/iu;
const MARCA_SOLTA_RE = new RegExp(`(?<![\\d.])${MARCA}`, 'g');
const apagar = trecho => ' '.repeat(trecho.length);

/** Apaga, sem mudar as posições, o que não é competência nem remuneração; `normas` traz onde começa cada citação. */
function semReferencias(linha) {
  const normas = [];
  const texto = linha.replace(DATA_COMPLETA_RE, apagar).replace(NORMA_CITADA_RE, (trecho, numero, posicao) => {
    normas.push(posicao);
    // "Portaria 12/2020" e o empregador "MP" em "MP 01/2020 1.500" têm a mesma forma: fica para o valor decidir.
    return FORMA_DE_COMPETENCIA_RE.test(numero) ? trecho : apagar(trecho);
  });
  // Em "Lei 9.876 954,00", o espaço marcado como milhar era o da norma, já apagada.
  return { texto: normas.length > 0 ? texto.replace(MARCA_SOLTA_RE, ' ') : texto, normas };
}

/**
 * Em linha que cita norma, diz se a competência sem valor é da lista de remunerações
 * ("02/2020 PREM-EXT EC 103/2019") ou só uma data no texto ("alterada em 11/1999 pela Lei 9.876").
 * É da lista quando vem seguida de indicador do CNIS, ou quando começa a linha e a norma aparece
 * depois, sem ligação direta com ela ("pela Lei", "vigência da EC").
 */
function competenciaDaLista(linha, periodo, normas) {
  const fim = periodo.index + periodo[0].length;
  if (INDICADOR_LOGO_DEPOIS_RE.test(linha.slice(fim, fim + 40))) return true;
  const norma = normas.find(posicao => posicao >= fim);
  return norma !== undefined && !/[\p{L}\p{N}]/u.test(linha.slice(0, periodo.index)) && !LIGADA_A_NORMA_RE.test(linha.slice(Math.max(fim, norma - 12), norma));
}

// Sinal de menos com qualquer traço que o PDF, a planilha ou o editor de texto usam. Vale colado ao
// valor, colado ao "R$" que começa uma célula ou abre aspas e entre o "R$" e o valor ("R$ - 1.000,00").
// Com espaço dos dois lados, ou emendado a letra, número, ponto ou fecho antes do "R$", o traço é
// separador: "02/2020 - 1.500,00", "02/2020-R$ 1.500,00". Antes de uma data ou de mês/ano, é
// intervalo: "01/03/2018 –31/12/2019". O alinhamento contábil põe vários espaços depois do "R$".
// "(-) 1.000,00" e "(- 1.000,00)" também são negativos. O hífen opcional (U+00AD), que alguns PDFs
// usam no lugar do hífen, é traço, e caractere que não aparece não separa o sinal do número.
// Logo depois de "02/", ele está dentro do mês/ano.
const INVISIVEIS = String.raw`\p{Cf}\x00-\x08\x0e-\x1f\x7f-\x9f\u034f\ufe00-\ufe0f`;
const TRACOS = String.raw`\-\u00ad\u2010-\u2015\u207b\u208b\u2212\ufe58\ufe63\uff0d`;
const TRACO = `[${TRACOS}]`;
const VAO = String.raw`[\s${INVISIVEIS}]{0,20}`;
const SINAL_NEGATIVO_RE = new RegExp(
  String.raw`(?:(?<![\p{L}\p{N}.)\]}%»›${TRACOS}]|(?<!\d)\d{1,2}\/)${TRACO}[${INVISIVEIS}]{0,4}(?:R\$${VAO})?|(?=${TRACO})(?<=R\$${VAO})${TRACO}${VAO}|\(${VAO}${TRACO}${VAO}(?:\)${VAO})?(?:R\$${VAO})?|${TRACO}[${INVISIVEIS}]{0,4}(?=${VALOR}))`
  + String.raw`(?=\d)(?!\d{1,2}([/.\-])\d{1,2}\1\d{4}(?!\d)|(?:0[1-9]|1[0-2])\/\d{4}(?!\d))`, 'giu');
const INTERVALO_RE = new RegExp(String.raw`^\s*(?:a|à|até|ate|${TRACO})\s*$`, 'i');

// "1 500,00", "1 234 567,89", "1. 500,00": pode ser milhar separado por espaço ou um código ao lado de
// "500,00", e não dá para saber. Dois espaços separam colunas, e milhar não começa com zero.
// O texto extraído do PDF traz um espaço só entre colunas: nele, o código ao lado deixa o valor de fora.
// Também valem o apóstrofo ("1'500,00"), as aspas simples e os acentos parecidos com ele ("1´500,00") e um espaço
// cercado de caracteres invisíveis.
const ESPACO_VISIVEL = String.raw` '\u0060\u00b4\u02bc\u2018\u2019\u201b\u2032\uff07\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000`;
const ESPACO_DE_MILHAR = String.raw`(?:[${INVISIVEIS}]{0,4}[${ESPACO_VISIVEL}][${INVISIVEIS}]{0,4}|[${INVISIVEIS}]{1,4})`;
// Também não dá para saber com ponto no meio da altura, marcador de lista, aspas duplas, sublinhado, trema, cedilha, til ou
// barra vertical, nem com vários sinais seguidos ("1´´500,00", "1` 500,00"). Aspas, acentos, sublinhado, trema e barra
// vertical também cercam colunas. Só cercam quando o mesmo tipo de sinal vem antes e logo depois do número:
// "|1|500,00|", "\"1\" 500,00". Em "\"1·500,00\"" e "|1_500,00|", o que cerca é outro, e o de dentro separa o milhar.
const ASPAS_DUPLAS = String.raw`"\u201c-\u201f\u2033\u2036\uff02`;
const ASPAS_SIMPLES_E_ACENTOS = String.raw`'\u0060\u00b4\u02bc\u2018-\u201b\u2032\uff07`;
const PONTOS_NO_MEIO = String.raw`\u00b7\u0387\u2022\u2024\u2027\u2219\u22c5\u30fb`;
const SINAL_DE_MILHAR = String.raw`[${ASPAS_DUPLAS}${ASPAS_SIMPLES_E_ACENTOS}${PONTOS_NO_MEIO}\u00a8\u00b8~\u02dc\u223c_]`;
const SINAIS_DE_MILHAR = String.raw`[${INVISIVEIS}]{0,4}(?:${SINAL_DE_MILHAR}(?:[ \u00a0]?${SINAL_DE_MILHAR}){0,9}[ \u00a0]?|[ \u00a0]${SINAL_DE_MILHAR}{1,10}|\|)[${INVISIVEIS}]{0,4}`;
const NUMERO_CERCADO = String.raw`(?=\d{1,3}[${INVISIVEIS}]{0,4}[ \u00a0]?[${ASPAS_DUPLAS}${ASPAS_SIMPLES_E_ACENTOS}_|\u00a8])(?:${[ASPAS_DUPLAS, ASPAS_SIMPLES_E_ACENTOS, '_', '|', String.raw`\u00a8`]
  .map(sinal => String.raw`(?<=[${sinal}]\s{0,20}(?:R\$\s{0,20})?-?)\d{1,3}[${INVISIVEIS}]{0,4}[ \u00a0]?[${sinal}]`).join('|')})`;
const milharCom = separador => String.raw`[1-9]\d{0,2}(?:(?:\.?${separador}\.?|[.,])\d{3}){1,4}[.,]\d{2}(?!\d|[.,]\d)`;
const MILHAR_COM_ESPACO_RE = new RegExp(
  String.raw`(?<![\d.,/]|(?<!(?<!\d)(?:0[1-9]|1[0-2])\/\d{3})[\p{L}\p{N}]-)(?!${FIM_DE_INDICADOR})(?:${milharCom(ESPACO_DE_MILHAR)}`
  + String.raw`|(?=\d{1,3}[^\d])(?!${NUMERO_CERCADO})${milharCom(`(?:${SINAIS_DE_MILHAR}|${ESPACO_DE_MILHAR})`)})`, 'gu');
const ESPACOS_DE_MILHAR_RE = new RegExp(`[${ESPACO_VISIVEL}${INVISIVEIS}|]|${SINAL_DE_MILHAR}`, 'gu');
const MILHAR_MARCADO = String.raw`-?\d{1,3}(?:[.,${MARCA}]+\d{3}){1,4}[.,]\d{2}`;
const MILHAR_MARCADO_RE = new RegExp(String.raw`(?<!\d)(?=-?[\d.,]*${MARCA})${MILHAR_MARCADO}`);

const semMarca = linha => linha.replaceAll(MARCA, '\u200b');

/** Deixa o sinal negativo colado ao número e marca o milhar separado por espaço, sem mudar as posições da linha. */
export const prepararLinha = linha => semMarca(linha).replace(SINAL_NEGATIVO_RE, trecho => `${' '.repeat(trecho.length - 1)}-`)
  .replace(MILHAR_COM_ESPACO_RE, numero => numero.replace(ESPACOS_DE_MILHAR_RE, MARCA));

const MARCAS_RE = new RegExp(`${MARCA}+`, 'g');

/** Número da linha preparada como se mostra à pessoa. */
export const comoEscrito = numero => numero.replace(MARCAS_RE, ' ');

/** Valor com o milhar separado por espaço, que não é lido, só avisado. */
export const acharMilharComEspaco = trecho => (trecho.includes(MARCA) ? trecho.match(MILHAR_MARCADO_RE)?.[0] : undefined);

const nomeDoPeriodo = periodo => periodo.escrita ?? `${periodo[1]}/${periodo[2]}`;
const temValor = leitura => Boolean(leitura.lido || leitura.descartado);
// Sem o sinal que a busca exige, não há o que apagar: nos trechos curtos entre um número e outro, é o comum.
const semDocumentos = trecho => (trecho.includes('/') || trecho.includes('-') ? trecho.replace(NUMERO_DE_DOCUMENTO_RE, apagar) : trecho);
const semHorarios = trecho => (trecho.includes('.') ? trecho.replace(HORARIO_OU_VERSAO_RE, apagar) : trecho);

const COM_CENTAVOS_RE = /\d[.,]\d{2}/;
/** Primeiro valor aceito do trecho, com o sinal colado a ele. */
export function acharValor(trecho, virgulaPrimeiro) {
  if (!COM_CENTAVOS_RE.test(trecho)) return undefined;
  return ((virgulaPrimeiro && trecho.match(VALOR_COM_VIRGULA_RE)) || trecho.match(VALOR_RE))?.[1];
}

/** Primeiro valor escrito no trecho, lido ou só avisado. */
const acharValorEscrito = trecho => acharValor(trecho) ?? acharMilharComEspaco(trecho);

const VALORES_RE = new RegExp(`${VALOR_RE.source}|${MILHAR_MARCADO_RE.source}`, 'g');
const SEGUE_PERCENTUAL_RE = /^\s?%/;
const PERCENTUAL_RE = /(?<![\d.,])\d{1,3}[.,]\d{1,4}\s?%/g;
const semPercentuais = trecho => trecho.replace(PERCENTUAL_RE, apagar);

/**
 * Valores aceitos do trecho além do que foi lido. Sobram quando a competência deles está mal escrita
 * ("2/2020", "O2/2020", "13/2020") ou quando a linha tem outra coluna de valor: sem o aviso, somem.
 * Zero, percentual e horário não são remuneração perdida.
 */
function sobrasDoTrecho(trecho, lido) {
  // O comum é não haver outro algarismo ao lado do valor lido.
  if (!/\d/.test(lido ? trecho.replace(lido, '') : trecho)) return [];
  const valores = [...semHorarios(trecho).matchAll(VALORES_RE)]
    .filter(([valor], indice, todos) => /[1-9]/.test(valor) && !SEGUE_PERCENTUAL_RE.test(trecho.slice(todos[indice].index + valor.length, todos[indice].index + valor.length + 2)))
    .map(([valor]) => valor);
  const usado = valores.indexOf(lido);
  return (usado < 0 ? valores : valores.toSpliced(usado, 1)).map(comoEscrito);
}

/** Remuneração do trecho que segue uma competência: `lido`, `descartado` (sem formato aceito) ou nada. */
function lerTrecho(trecho, virgulaPrimeiro) {
  if (!/\d/.test(trecho)) return {};
  const limpo = semDocumentos(trecho);
  const logoDepois = limpo.match(NUMERO_LOGO_DEPOIS_RE)?.[1];
  // O número colado à competência é o valor dela: se ele não está em formato aceito, um número
  // adiante na linha não entra no lugar. Em "03/2020.1.500,00" não dá para saber onde ele começa.
  if (logoDepois && (!SO_VALOR_RE.test(logoDepois) || /^\.\d/.test(limpo))) return { descartado: logoDepois, colado: true };
  if (logoDepois && !(virgulaPrimeiro && CENTAVOS_COM_PONTO_RE.test(logoDepois))) return { lido: logoDepois };
  const lido = acharValor(trecho, virgulaPrimeiro);
  if (lido) return { lido };
  const descartado = limpo.match(NUMERO_COM_SEPARADOR_RE)?.[0] ?? limpo.match(INTEIRO_LOGO_DEPOIS_RE)?.[1];
  return descartado ? { descartado } : {};
}

// Mês/ano mal escrito: "2/2020", "13/2020", "02 /2020", "O2/2020", "02/202O", "02\2020", "02/20200", "02/202",
// "002/2020", "2020/02", "2020/2", "2020-2", "02.2020", "02|2020", "02_2020", "02/20", "2/20", "O2/20", "13/20", "fev/2020",
// com outro traço ("02–2020") ou com caractere invisível dentro. "2/05" e "15/03" podem ser dia e mês, e não contam, salvo
// perto da competência da linha (`FORMA_CURTA_RE`). Só entra no lugar de uma competência; o que ele quer dizer não é
// adivinhado. Pedaço de data ou de número mais longo não conta, nem o que as palavras ao lado dizem ser outra coisa
// (`ehOutroNumero`).
const ZERO_OU_UM = String.raw`[\dOo\u041e\u043e\u039f\u03bfIil]`;
const PARECE_ALGARISMO = String.raw`[\dOo\u041e\u043e\u039f\u03bfIilQDZzSsB]`;
const BARRA = String.raw`[/\\\u2044\u2215\uff0f]`;
const TERMINA_AQUI = String.raw`(?![\p{L}\p{N}]|${BARRA}\d)`;
const NOME_DE_MES = 'jan(?:eiro)?|fev(?:ereiro)?|mar(?:ço|co)?|abr(?:il)?|mai(?:o)?|jun(?:ho)?|jul(?:ho)?|ago(?:sto)?|set(?:embro)?|out(?:ubro)?|nov(?:embro)?|dez(?:embro)?';
const COMECA_AQUI = String.raw`(?!(?:0[1-9]|1[0-2])\/\d{4}(?!\d))(?<![\p{L}\p{N}]|\d[/\\.,]|(?<!\/\d{4})(?<=\d)${TRACO})`;
const LETRA_O = String.raw`[Oo\u041e\u043e\u039f\u03bf]`;
const MAL_ESCRITA_RE = new RegExp(String.raw`(?=[\dOoIiLlQqBbCc\u041e\u043e\u039f\u03bfJjFfMmAaSsNnDd])${COMECA_AQUI}(?:`
  + [
    String.raw`(?:[QBDSC]\d${BARRA}|[QBD]\d${TRACO})(?=[^\d]{0,2}\d)${PARECE_ALGARISMO}{4}${TERMINA_AQUI}`,
    String.raw`(?:${LETRA_O}|[QDIl])\d${BARRA}\d{2}${TERMINA_AQUI}(?![.,-]\d|\s?%)`,
    String.raw`(?:0?[1-9]|1[0-2])[|_](?:19|20)\d{2}${TERMINA_AQUI}(?![.,]\d)`,
    String.raw`(?=\p{L}?\d|[OoIl]{2})(?:\d|${ZERO_OU_UM}${PARECE_ALGARISMO})(?:${BARRA}|${TRACO})(?=[^\d]{0,2}\d)${PARECE_ALGARISMO}{4}${TERMINA_AQUI}`,
    String.raw`(?:0?[1-9]|1[0-2])\s{0,2}${BARRA}\s{0,2}(?:19|20)\d{2}${TERMINA_AQUI}`,
    String.raw`(?:0[1-9]|1[0-2])${BARRA}(?:(?:19|20)\d{3}|19\d|20\d|[02]2\d)${TERMINA_AQUI}`,
    String.raw`0\d{2}${BARRA}(?:19|20)\d{2}${TERMINA_AQUI}`,
    String.raw`(?:19|20)\d{2}(?:${BARRA}|${TRACO})(?:0[1-9]|1[0-2])${TERMINA_AQUI}(?!${TRACO}\d)`,
    String.raw`(?:19|20)\d{2}(?:${BARRA}|${TRACO})[1-9]${TERMINA_AQUI}(?![.,]\d|${TRACO}\d)`,
    String.raw`(?:0[1-9]|1[0-2])\.(?:19|20)\d{2}${TERMINA_AQUI}(?![.,]\d)`,
    String.raw`(?:(?:0[1-9]|1[0-2])\/\d{2}|(?:[1-9]|00|1[3-9])\/(?:1[3-9]|2\d|[89]\d))${TERMINA_AQUI}(?![.,-]\d|\s?%)`,
    String.raw`(?:${NOME_DE_MES})(?:\.?(?:${BARRA}|${TRACO})|[. ])(?:(?:19|20)\d{2}|\d{2}(?<!\s\d{2}))${TERMINA_AQUI}(?![.,]\d)`
  ].join('|') + ')', 'giu');
// Formas curtas, que também podem ser faixa, data ou fração: "02-20", "2 /20", "20/2", "2/12", "2/2O". Só contam quando
// lidas como mês/ano caem de um a três meses antes ou depois de uma competência da linha, que é onde o valor passaria ao vizinho.
const FORMA_CURTA_RE = new RegExp(String.raw`(?=\d)${COMECA_AQUI}(?:`
  + [
    String.raw`(?:0?[1-9]|1[0-2])(?:${TRACO}|(?!\/)${BARRA}|\s{1,2}${BARRA}\s{0,2}|${BARRA}\s{1,2})\d{2}`,
    String.raw`(?:0?[1-9]|1[0-2])${BARRA}[12]${LETRA_O}`,
    String.raw`(?:1[3-9]|2\d|[89]\d)${BARRA}[1-9]`,
    String.raw`[1-9]${BARRA}(?:0\d|1[0-2])`
  ].join('|') + String.raw`)${TERMINA_AQUI}(?![.,]\d|${TRACO}\d|\s?%)`, 'gu');
const MESES_DE_VIZINHANCA = 3;
/** Mais que o tamanho da maior forma com barra ("setembro./2020"), com o que é olhado antes e depois dela. */
const ALCANCE_DA_FORMA = 24;
const MAX_BARRAS_VISTAS = 8;
// Indícios baratos, para não procurar a forma inteira em linha comum: a barra que sobra é vista à parte (`temFormaComBarra`).
const INDICIO_SEM_BARRA_RE = new RegExp(String.raw`[\\\u2044\u2215\uff0f]|(?<=\d)[|_]\d{4}|(?<=${PARECE_ALGARISMO})${TRACO}${PARECE_ALGARISMO}|(?<=\d)\.(?:19|20)\d{2}|(?<!\p{L})(?:${NOME_DE_MES})[. ${TRACOS}]{1,2}\d`, 'iu');
const LETRA_POR_ALGARISMO = { O: '0', '\u041e': '0', '\u039f': '0', Q: '0', D: '0', I: '1', L: '1', Z: '2', S: '5', B: '8' };
const BEM_ESCRITA_RE = new RegExp(String.raw`(?<![\p{L}\p{N}]|\d[/\\.,])(?:0[1-9]|1[0-2])\/\d{4}${TERMINA_AQUI}`, 'gu');
const COM_ALGARISMOS_TROCADOS_RE = new RegExp(String.raw`^.{1,2}(?:${BARRA}|${TRACO})(.{4})$`, 'u');
const INVISIVEIS_RE = new RegExp(`[${INVISIVEIS}]+`, 'gu');
const FOLHA_OU_GUIA_RE = /^(?:folhas?|guia)$/i;
const COM_BARRA_RE = new RegExp(BARRA, 'u');
// O comum: nada invisível, e nenhuma letra. Cada forma passa por aqui várias vezes, e uma linha pode ter centenas delas.
const SEM_INVISIVEL_RE = /^[\x20-\x7e\u2010-\u2015]*$/;
const SEM_LETRA_RE = /^[\d\s/\\\-.|_\u2010-\u2015]*$/;
const ANO_CURTO_COMUM_RE = /^(\d{1,2})\/(\d{1,2})$/;
const ANO_CURTO_RE = new RegExp(String.raw`^(.{1,2}?)\s*(?:${BARRA}|${TRACO})\s*(.{1,2})$`, 'u');
// Mês por extenso ou ano com mais de dois algarismos: o ano não é curto, e não é preciso decompor a forma.
const SEM_ANO_CURTO_RE = /^\p{L}{3}|[\p{L}\d]{3}$/u;
// O hífen opcional (U+00AD) é traço, e só ao lado da barra é um caractere que sobra.
const SO_CARACTERE_COMUM_RE = /^[\t\x20-\x7e\xa0-\xac\xae-\xff]*$/;
const INVISIVEL_DENTRO_RE = new RegExp(String.raw`(?!\u00ad)[${INVISIVEIS}]|\u00ad(?=${BARRA})|(?<=${BARRA})\u00ad`, 'gu');

const comAlgarismos = escrita => (SEM_LETRA_RE.test(escrita) ? escrita : escrita.replace(/\p{L}/gu, letra => LETRA_POR_ALGARISMO[letra.toUpperCase()] ?? letra));

/** Mês/ano com o traço à vista: sem barra, o hífen opcional (U+00AD) é o traço do mês/ano. */
const comTracoVisivel = escrita => (COM_BARRA_RE.test(escrita) ? escrita : escrita.replaceAll('\u00ad', '-'));
const comoSeVe = escrita => (SEM_INVISIVEL_RE.test(escrita) ? escrita : comTracoVisivel(escrita).replace(INVISIVEIS_RE, ''));

/** Como a competência mal escrita aparece no aviso: o caractere que não se vê é dito. */
const escritaNoAviso = escrita => (SEM_INVISIVEL_RE.test(escrita) ? escrita : `${comoSeVe(escrita)}${comoSeVe(escrita) === comTracoVisivel(escrita) ? '' : ' com caractere invisível'}`);

/** As duas partes de "02/20", "2-20", "O2/20" ou "20/2", já com algarismos no lugar das letras; `null` se o ano tem quatro. */
const partesComAnoCurto = escrita => (SEM_ANO_CURTO_RE.test(escrita) ? null : (escrita.match(ANO_CURTO_COMUM_RE) ?? comAlgarismos(comoSeVe(escrita)).match(ANO_CURTO_RE))?.slice(1) ?? null);

/** "5/1234" não lembra um mês/ano; "2/2020", "O2/202O" e "2/2109" lembram. */
function lembraCompetencia(escrita) {
  const trocados = comoSeVe(escrita).match(COM_ALGARISMOS_TROCADOS_RE)?.[1];
  const ano = trocados && comAlgarismos(trocados);
  return !ano || !anoImprovavel([escrita, '', ano]) || LEMBRA_ANO_RE.test(ano);
}

// Palavra logo antes do número: "parcela 02/12", "escala de revezamento 12/36", "nível 2/20". Entre os dois cabem
// ponto, dois-pontos ou um traço. O que cada grupo aceita está em `ehOutroNumero`.
const palavraAntes = (palavras, ligacao = String.raw`[\s.:]{0,3}(?:${TRACO}\s{0,3})?`) => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${palavras})${ligacao}$`, 'iu');
const ANTES_DE_NUMERACAO_RE = palavraAntes(String.raw`parc(?:elas?)?|presta(?:ção|cao|ções|coes)|quotas?|cotas?|item|dias`);
// Também numeração, mas "nível 02/20", com zero, pode ser o mês/ano ao lado de 01/2020.
const ANTES_DE_NUMERO_COMUM_RE = palavraAntes(String.raw`dias\s{1,3}(?:[úu]teis|corridos)|(?:dias\s{1,3})?trabalhad[oa]s?|empr[ée]stimos?|consignad[oa]s?|financiamentos?|seq(?:u[êe]ncia(?:l|is)?)?|classes?|n[íi]ve(?:l|is)|faixas?|quadros?`);
// "Lote 02/12" é numeração, mas "lote 02/20" e "em 02/20", ao lado de 01/2020, podem ser o mês seguinte.
const ANTES_DE_NUMERACAO_OU_MES_RE = palavraAntes(String.raw`em|lotes?|parc(?:elas?)?\.?\s{1,3}\d{1,3}\s{1,3}de`);
const ANTES_DE_IDENTIFICACAO_RE = palavraAntes(String.raw`turmas?|salas?|blocos?|quadras?|conjuntos?|semestres?|(?:ano|per[íi]odo)\s{1,3}letivo`);
const ANTES_DE_SEMESTRE_RE = palavraAntes(String.raw`turmas?|semestres?|(?:ano|per[íi]odo)\s{1,3}letivo`);
const LETRA_DE_SEMESTRE_RE = new RegExp(String.raw`^S(\d)${BARRA}(\d{4})$`, 'iu');
// "CNAE 6-15": com traço e sem zero, é código. Com barra ("código 2/20"), continua em dúvida.
const ANTES_DE_CODIGO_RE = palavraAntes('cnae|cbo|cid|c[óo]d(?:igo)?s?');
const LIGACAO_DE_ESCALA = String.raw`[\s.:]{0,3}(?:${TRACO}\s{0,3})?(?:de\s{1,3}(?:(?:revezamento|trabalho|plant[ãa]o)\s{1,3})?)?`;
const ANTES_DE_ESCALA_RE = palavraAntes('escala|jornada|turnos?|plant(?:ão|ao|ões|oes)', LIGACAO_DE_ESCALA);
const ANTES_DE_REGIME_RE = palavraAntes('regime', LIGACAO_DE_ESCALA);
const ESCALA_COMUM_RE = /^12\/(?:24|36|48|60|72)$/;
const ANTES_DE_DATA_RE = palavraAntes(String.raw`pag[oa]s?|pagamentos?|pa?gto|pg|quitad[oa]s?|vencimento|venc(?:to|e|ido|ida)?|vcto|datas?|dt|dia|recebid[oa]s?|recebimentos?|dep[óo]sitos?|depositad[oa]s?|creditad[oa]s?|cr[ée]ditos?`);
const ANTES_DE_DOZE_AVOS_RE = palavraAntes('(?:13[ºª°oa]?|d[ée]cimo\\s{1,3}terceiro)(?:\\s{1,3}sal(?:[áa]rio)?)?|proporciona(?:l|is)');
const ANTES_DE_ACORDO_RE = palavraAntes('(?:acordos?|conven(?:ção|cao|ções|coes)|diss[íi]dios?)\\s{1,3}coletiv[oa]s?(?:\\s{1,3}de\\s{1,3}trabalho)?|cct|act', String.raw`[\s.:]{0,3}(?:${TRACO}\s{0,3})?(?:n(?:[úu]mero|[ºo°]|(?![ºo°\p{L}]))[\s.:]{0,3})?`);
const DEPOIS_DE_FRACAO_RE = /^\s{0,3}avos(?!\p{L})/iu;
const DEPOIS_DE_DOZE_AVOS_RE = /^\s{0,3}(?:d[eo]\s{1,3})?13[ºª°oa](?![\p{L}\p{N}])/iu;
// "Emitido 2/2020 12345": o inteiro é número de documento.
// Sem competência na linha, não há valor a resgatar, e só as palavras mais claras calam o aviso.
const EXPLICA_SEM_COMPETENCIA_RE = palavraAntes(String.raw`(?:parc(?:elas?)?|presta(?:ção|cao|ções|coes)|quotas?|cotas?|item|dias?|em|lotes?|pag[oa]s?|pagamentos?|pa?gto|pg|quitad[oa]s?|vencimento|venc(?:to|e|ido|ida)?|vcto|datas?|dt|proporciona(?:l|is)|cct|act)|(?:escala|jornada|turnos?|regime|plant(?:ão|ao|ões|oes))(?:\s{1,3}de(?:\s{1,3}(?:revezamento|trabalho|plant[ãa]o))?)?|(?:13[º°o]?|d[ée]cimo\s{1,3}terceiro)(?:\s{1,3}sal[áa]rio)?|(?:acordos?|conven(?:ção|cao|ções|coes)|diss[íi]dios?)\s{1,3}coletiv[oa]s?(?:\s{1,3}de\s{1,3}trabalho)?`, String.raw`[\s.:]{0,3}`);
const ANTES_DE_EMISSAO_RE = palavraAntes('(?:emitid[oa]s?|emiss(?:ão|ao)|expedid[oa]s?|expedi(?:ção|cao)|impress[oa]s?)(?:\\s{1,3}em)?');
const ALCANCE_DO_CONTEXTO = 48;
// Inteiro que pode ser remuneração, com indicadores do CNIS entre ele e a competência ("2/2020 PREM 1500", "2/2020 (PREM): 1500") ou
// no começo da linha ("1500 2/2020"). Depois de outra palavra ("fl 1500", "NIT 12345"), não.
const ENTRE_INDICADORES = String.raw`[\s;,|:.()\[\]${TRACOS}]{1,6}`;
const INDICADORES = String.raw`(?:${ENTRE_INDICADORES}(?:P(?:EXT|REM|REC|VIN|ADM|RES|SC|VR|DT|RPPS)|I(?:REM|REC|EAN|LEI|GFIP|MEI|VIN)|A(?:EXT|VRC|CNISVR)|[A-Z]{2,12}(?:-[A-Z0-9]{2,12}){1,4})(?![\p{L}\p{N}\-])){1,4}`;
const INTEIRO_DE_VALOR = String.raw`(?:R\$\s{0,5})?(?!(?:19|20)\d{2}(?!\d))[1-9]\d{2,5}`;
const INTEIRO_DEPOIS_DE_INDICADOR_RE = new RegExp(String.raw`^${INDICADORES}${ENTRE_INDICADORES}${INTEIRO_DE_VALOR}(?![\p{L}\p{N}]|[.,/\-]\d|\s?%)`, 'u');
const INTEIRO_NO_COMECO_RE = new RegExp(String.raw`^\s{0,20}${INTEIRO_DE_VALOR}${INDICADORES.replace(/\{1,4\}$/, '{0,4}')}${ENTRE_INDICADORES}$`, 'u');
/** Tamanho do maior trecho que `INTEIRO_DEPOIS_DE_INDICADOR_RE` lê: quatro indicadores, os separadores, "R$" e o inteiro. */
const ALCANCE_DOS_INDICADORES = 320;
/** Pagamento costuma sair até três meses depois da competência; com atraso, até seis. */
const MESES_ATE_O_PAGAMENTO = 3;
const MESES_COM_ATRASO = 6;
/** Até essa distância da competência da linha, um número ao lado de "nível", "sala" ou "lote" pode ser outro mês. */
const MESES_EM_DUVIDA = 12;
/** "1/24" só é a parcela 1 de 24 quando a competência da linha está mais longe que isso de 01/2024. */
const MESES_ATE_A_PARCELA = 36;
const NOMES_DOS_MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

const antesDe = (texto, index) => texto.slice(Math.max(0, index - ALCANCE_DO_CONTEXTO), index);

/** Competências da linha em número de meses, sem repetição e em ordem: uma linha pode ter centenas, e a busca é por candidato. */
const mesesDaLinha = bemEscritas => [...new Set(bemEscritas.filter(periodo => !anoImprovavel(periodo)).map(periodo => Number(periodo[2]) * 12 + Number(periodo[1]) - 1))].sort((a, b) => a - b);

/** Meses até a competência mais próxima da linha, com ano de dois ou quatro algarismos: 0 no mesmo mês, `Infinity` se não é mês ou não há competência. */
function mesesAteCompetencia(mes, ano, meses) {
  if (mes < 1 || mes > 12 || meses.length === 0) return Number.POSITIVE_INFINITY;
  const procurado = (ano >= 1000 ? ano : ano < 30 ? 2000 + ano : 1900 + ano) * 12 + mes - 1;
  let inicio = 0;
  let fim = meses.length;
  while (inicio < fim) {
    const meio = (inicio + fim) >> 1;
    if (meses[meio] < procurado) inicio = meio + 1; else fim = meio;
  }
  return Math.min((meses[inicio] ?? Number.POSITIVE_INFINITY) - procurado, procurado - (meses[inicio - 1] ?? Number.NEGATIVE_INFINITY));
}

/** O mesmo para mês e ano de dois algarismos, em qualquer ordem: "20/2" também pode ser 02/2020. */
const distanciaComAnoCurto = (primeiro, segundo, meses) => (primeiro > 12 ? mesesAteCompetencia(segundo, primeiro, meses) : mesesAteCompetencia(primeiro, segundo, meses));

/** Mês e ano de uma forma com ano de quatro algarismos: "O2/2020", "2020/2", "fev/2020". */
function mesEAnoLongo(escrita) {
  const visivel = comoSeVe(escrita);
  const [primeiro, segundo] = comAlgarismos(visivel).split(/[^\p{L}\d]+/u);
  if (/^\p{L}{3}/u.test(visivel)) return [NOMES_DOS_MESES.indexOf(visivel.slice(0, 3).toLowerCase()) + 1, Number(segundo)];
  return primeiro.length === 4 ? [Number(segundo), Number(primeiro)] : [Number(primeiro), Number(segundo)];
}

const entreUmE = (limite, distancia) => distancia >= 1 && distancia <= limite;

/** "Turma 2020/1" e "S1/2020" ao lado de 02/2020 são o primeiro semestre, o mesmo da competência. Com zero ("2020/02"), é mês. */
const ehSemestreDaLinha = (semestre, ano, meses) => (semestre === 1 || semestre === 2) && meses.length > 0
  && meses.every(competencia => Math.floor(competencia / 6) === ano * 2 + semestre - 1);

/** "Pago 10/03" ao lado de 02/2020 é 10 de março; "pago 02/12" ao lado de 01/2020 pode ser fevereiro de 2012. */
function ehDataDePagamento(dia, mes, meses, ate) {
  if (dia < 1 || dia > 31 || mes < 1 || mes > 12) return false;
  for (const competencia of meses) if ((mes - 1 - competencia % 12 + 12) % 12 <= ate) return true;
  // Sem competência na linha, "pago 10/03" é a data.
  return meses.length === 0;
}

/** Diz se as palavras ao lado do que tem forma de mês/ano mostram que é outro número: parcela, escala, data, fração, acordo coletivo. */
function ehOutroNumero(texto, { index, 0: escrita, semInvisivel = escrita }, meses) {
  const antes = antesDe(texto, index);
  const comPalavra = /(?:[\p{L}ºª°]|13)[\s.:\-\u2010-\u2015\u2212]{0,8}$/u.test(antes) && (meses.length > 0 || EXPLICA_SEM_COMPETENCIA_RE.test(antes));
  if (comPalavra && ANTES_DE_ACORDO_RE.test(antes)) return true;
  const partes = partesComAnoCurto(semInvisivel);
  if (!partes) return ehOutroNumeroComAnoLongo(semInvisivel, comPalavra && ANTES_DE_IDENTIFICACAO_RE.test(antes), antes, meses);
  const [primeiro, segundo] = partes.map(Number);
  const comZero = partes[0].startsWith('0');
  const temZero = comZero || partes[1].startsWith('0');
  const distancia = () => distanciaComAnoCurto(primeiro, segundo, meses);
  // De um a doze meses da competência da linha, a dúvida continua; no mesmo mês, o valor é o mesmo de qualquer modo.
  const emDuvida = () => entreUmE(MESES_EM_DUVIDA, distancia());
  if (comPalavra) {
    if (ANTES_DE_NUMERACAO_RE.test(antes)) return true;
    if ((ANTES_DE_NUMERO_COMUM_RE.test(antes) || ANTES_DE_IDENTIFICACAO_RE.test(antes)) && !(temZero && emDuvida())) return true;
    if (ANTES_DE_NUMERACAO_OU_MES_RE.test(antes) && !emDuvida()) return true;
    if (!temZero && !COM_BARRA_RE.test(semInvisivel) && ANTES_DE_CODIGO_RE.test(antes)) return true;
    const escalaComum = ESCALA_COMUM_RE.test(partes.join('/'));
    // "02/20", com zero, não é escala; "10/14" é, mas "10/20" ao lado de 09/2020 pode ser o mês seguinte.
    // Sem competência na linha, não há valor a resgatar, e o aviso continua.
    if (ANTES_DE_ESCALA_RE.test(antes) && (escalaComum || !comZero && (primeiro < 10 || meses.length > 0 && !entreUmE(MESES_DE_VIZINHANCA, distancia())))) return true;
    if (ANTES_DE_REGIME_RE.test(antes) && (escalaComum || !comZero && meses.length > 0 && !emDuvida())) return true;
    if (ANTES_DE_DATA_RE.test(antes) && ehDataDePagamento(primeiro, segundo, meses, comZero || emDuvida() ? MESES_ATE_O_PAGAMENTO : MESES_COM_ATRASO)) return true;
    if (segundo === 12 && ANTES_DE_DOZE_AVOS_RE.test(antes)) return true;
  }
  const depois = texto.slice(index + escrita.length, index + escrita.length + 16);
  // Ao lado de "13º", só doze avos é fração: "02/20 13º" e "12/20 13º" são competência.
  if (DEPOIS_DE_FRACAO_RE.test(depois) || (segundo === 12 && DEPOIS_DE_DOZE_AVOS_RE.test(depois))) return true;
  // "1/24" sozinho, longe de 2024: parcela 1 de 24.
  return segundo === 24 && !comZero && primeiro <= 24 && meses.length > 0 && distancia() > MESES_ATE_A_PARCELA;
}

/** O mesmo com ano de quatro algarismos: "sala 2/2020", "turma 2020/1", "S1/2020". */
function ehOutroNumeroComAnoLongo(escrita, comIdentificacao, antes, meses) {
  const [, letra, anoDaLetra] = escrita.match(LETRA_DE_SEMESTRE_RE) ?? [];
  if (letra && ehSemestreDaLinha(Number(letra), Number(anoDaLetra), meses)) return true;
  if (!comIdentificacao) return false;
  const [mes, ano] = mesEAnoLongo(escrita);
  if (!entreUmE(MESES_EM_DUVIDA, mesesAteCompetencia(mes, ano, meses))) return true;
  return ANTES_DE_SEMESTRE_RE.test(antes) && !/^0|[^\d]0\d$/.test(escrita) && ehSemestreDaLinha(mes, ano, meses);
}

/** Tudo o que tem forma de mês/ano mal escrito; a forma curta, só perto de uma competência da linha. */
function acharFormas(texto, meses) {
  const formas = [...texto.matchAll(MAL_ESCRITA_RE)];
  if (meses.length === 0) return formas;
  for (const achada of texto.matchAll(FORMA_CURTA_RE)) {
    const distancia = distanciaComAnoCurto(...partesComAnoCurto(achada[0]).map(Number), meses);
    if (distancia >= 1 && distancia <= MESES_DE_VIZINHANCA) formas.push(achada);
  }
  return formas;
}

/**
 * Mês/ano, bem ou mal escrito, com caractere invisível dentro, em qualquer lugar e quantidade: é procurado no texto
 * sem esses caracteres, e a posição volta a ser a do texto original.
 */
function acharComInvisivel(texto, meses) {
  if (SO_CARACTERE_COMUM_RE.test(texto)) return [];
  const cortes = [...texto.matchAll(INVISIVEL_DENTRO_RE)].map(({ index }) => index);
  if (cortes.length === 0) return [];
  const limpo = texto.replace(INVISIVEL_DENTRO_RE, '');
  // Em ordem, para andar pelos cortes uma vez só.
  const formas = [...acharFormas(limpo, meses), ...limpo.matchAll(BEM_ESCRITA_RE)].sort((a, b) => a.index - b.index);
  const achadas = [];
  let pulados = 0;
  for (const { index, 0: trecho } of formas) {
    while (cortes[pulados] - pulados <= index) pulados += 1;
    let dentro = 0;
    while (cortes[pulados + dentro] - pulados - dentro < index + trecho.length) dentro += 1;
    // "02/20" e "1.500,00" separados só por um caractere invisível não formam "02/201".
    if (dentro === 0 || /^[.,]\d/.test(limpo.slice(index + trecho.length, index + trecho.length + 2))) continue;
    const inicio = index + pulados;
    achadas.push({ index: inicio, 0: texto.slice(inicio, inicio + trecho.length + dentro), semInvisivel: trecho });
  }
  return achadas;
}

/** Diz se a linha traz algo com forma de competência mal escrita. */
export const temCompetenciaMalEscrita = linha => semMarca(linha).search(MAL_ESCRITA_RE) >= 0 || acharComInvisivel(semMarca(linha), []).length > 0;

const fimDe = ({ index, 0: escrita }) => index + escrita.length;

/** Das marcas em ordem, tira as que passam por cima de outra das que mandam, também em ordem. */
function semSobrepostas(marcas, mandam) {
  let proxima = 0;
  return marcas.filter(marca => {
    while (proxima < mandam.length && fimDe(mandam[proxima]) <= marca.index) proxima += 1;
    return !(proxima < mandam.length && mandam[proxima].index < fimDe(marca));
  });
}

/** Fora da vida contributiva: "2109" é erro de digitação ou de reconhecimento, e não dá para saber de que ano. */
const anoImprovavel = periodo => Number(periodo[2]) < 1930 || Number(periodo[2]) > 2100;

// "Filial 02/0001", "Contrato nº 05/1234", "Fls. 01/0012 a 01/0015", "Tel. 11-3456-7890": a palavra
// antes do número diz que ele é de documento. É procurada só nos caracteres logo antes dele, sem
// passar por um valor nem por mês/ano: em "Folha 01/2020 1.000,00 02/1020", a palavra não é do segundo.
// As palavras são achadas uma vez por linha; procurá-las de novo antes de cada número dobrava o custo.
// Só "nº" pode vir colado ao número ("nº05/1234"). Como em LIGACAO_DE_NORMA, cada ligação tem uma só
// leitura: "nº" não é também "n" e "º".
const VALOR_OU_MES_ANO = String.raw`(?<!\d)(?:${INICIO_DE_VALOR}${VALOR}|(?:0[1-9]|1[0-2])[/-](?:19[3-9]|2[0-2]\d|02\d)\d(?!\d))`;
const PALAVRA_DE_DOCUMENTO_RE = /(?<![\p{L}\p{N}])(?:(?:filia(?:l|is)|matriz|estabelecimento|contratos?|folhas?|fls?|p[áa]g(?:ina)?s?|livro|telefones?|tels?|fones?|celular|cel|fax|processos?|proc|protocolo|matr[íi]cula|registro|requerimento|inscri[çc][ãa]o|of[íi]cio|guia|nota fiscal|nf|ctps|s[ée]rie|documento|doc)(?![\p{L}\p{N}])|n[º°](?!\p{L}))/giu;
const LIGACAO_ATE_O_NUMERO_RE = new RegExp(
  String.raw`^(?:(?!${VALOR_OU_MES_ANO})(?:[\s\d.,:;()/#ºª°\-]|n(?:[ºo°]|[úu]mero|(?![ºo°]))|social|de trabalho|[ae](?!\p{L}))){0,24}$`, 'iu');
// O comum: só espaço e pontuação entre a palavra e o número ("fl. 01/0012"). Resolve sem a busca acima, que é cara.
const SO_SINAIS_ATE_O_NUMERO_RE = /^[\s.,:;()#-]{0,24}$/;
const ALCANCE_DA_PALAVRA = 40;
const LEMBRA_ANO_RE = /^(?:2[12]|02)\d{2}$/;

const semAnoPossivel = periodo => anoImprovavel(periodo) && !LEMBRA_ANO_RE.test(periodo[2]);

/**
 * Números `MM/NNNN` de documento entre os da linha. Se lembra um ano (`21xx`, `22xx`, `02xx`), é
 * tratado como erro de digitação. Basta a palavra mais próxima: uma ligação não passa por outra
 * palavra, salvo "nº", que também é ligação. Números e palavras estão em ordem, e a busca só avança.
 */
const numerosDeDocumento = (texto, numeros) => depoisDePalavraDeDocumento(texto, numeros.filter(semAnoPossivel));

/** Dos números dados, os que vêm logo depois de uma palavra de documento. */
function depoisDePalavraDeDocumento(texto, candidatos, vale = () => true) {
  if (candidatos.length === 0) return [];
  const palavras = [...texto.matchAll(PALAVRA_DE_DOCUMENTO_RE)];
  let proxima = 0;
  let palavra;
  return candidatos.filter(({ index }) => {
    for (; proxima < palavras.length && palavras[proxima].index < index; proxima += 1) {
      const fim = palavras[proxima].index + palavras[proxima][0].length;
      if (fim === index) return true;
      // Colado a outro número ("nº12 05/1234"), "nº" é dele, e vale a palavra anterior.
      if (!(texto[fim] >= '0' && texto[fim] <= '9')) palavra = palavras[proxima];
    }
    if (!palavra || index - palavra.index > ALCANCE_DA_PALAVRA) return false;
    const ligacao = texto.slice(palavra.index + palavra[0].length, index);
    return vale(palavra[0], ligacao) && (SO_SINAIS_ATE_O_NUMERO_RE.test(ligacao) || LIGACAO_ATE_O_NUMERO_RE.test(ligacao));
  });
}

/** Mês/ano da linha. Com mais de um, número de documento (`123.45678.01-2345`, `Filial 02/0001`) não conta. */
function encontrarPeriodos(texto, competencias) {
  const todos = [...texto.matchAll(competencias)];
  if (todos.length < 2) return { periodos: todos, documentos: [], todos };
  const datas = todos.filter(({ index }) => texto[index - 1] !== '.' || !/\d/.test(texto[index - 2] ?? ''));
  const documentos = numerosDeDocumento(texto, datas);
  const deDocumento = new Set(documentos);
  const periodos = datas.filter(periodo => !deDocumento.has(periodo));
  return periodos.every(semAnoPossivel) ? { periodos: todos, documentos: [], todos } : { periodos, documentos, todos };
}

/**
 * Diz se alguma barra fora das competências bem escritas pode ser de um mês/ano mal escrito. Procurar as formas só em volta
 * dela custa bem menos que procurá-las na linha toda, e o comum é não haver nenhuma. Com muitas, a linha toda sai mais barata.
 */
function temFormaComBarra(texto, bemEscritas) {
  let proxima = 0;
  let vistas = 0;
  for (let barra = texto.indexOf('/'); barra >= 0; barra = texto.indexOf('/', barra + 1)) {
    while (proxima < bemEscritas.length && fimDe(bemEscritas[proxima]) <= barra) proxima += 1;
    if (proxima < bemEscritas.length && bemEscritas[proxima].index <= barra) continue;
    vistas += 1;
    if (vistas > MAX_BARRAS_VISTAS) return true;
    const emVolta = texto.slice(Math.max(0, barra - ALCANCE_DA_FORMA), barra + ALCANCE_DA_FORMA);
    if (emVolta.search(MAL_ESCRITA_RE) >= 0 || emVolta.search(FORMA_CURTA_RE) >= 0) return true;
  }
  return false;
}

/**
 * Competências mal escritas da linha. Depois de palavra de documento ("contrato 5/2019"), o número é de
 * documento, menos depois de "folha" e "guia", que também acompanham mês de pagamento, e quando já há outro
 * número entre os dois ("fl 3 2/2020").
 */
function encontrarMalEscritas(texto, bemEscritas) {
  const nenhuma = { malEscritas: [], documentos: [] };
  if (SO_CARACTERE_COMUM_RE.test(texto) && !INDICIO_SEM_BARRA_RE.test(texto) && !temFormaComBarra(texto, bemEscritas)) return nenhuma;
  const meses = mesesDaLinha(bemEscritas);
  const vale = achada => lembraCompetencia(achada.semInvisivel ?? achada[0]) && !ehOutroNumero(texto, achada, meses);
  // Com traço ("02-2020"), a mesma forma é competência no texto simples e mal escrita no extrato.
  const comInvisivel = semSobrepostas(acharComInvisivel(texto, meses), bemEscritas).filter(vale);
  const visiveis = semSobrepostas(acharFormas(texto, meses).sort((a, b) => a.index - b.index), bemEscritas).filter(vale);
  const achadas = [...comInvisivel, ...semSobrepostas(visiveis, comInvisivel)].sort((a, b) => a.index - b.index)
    .map(achada => Object.assign(achada, { escrita: escritaNoAviso(achada[0]) }));
  if (achadas.length === 0) return nenhuma;
  const documentos = depoisDePalavraDeDocumento(texto, achadas, (palavra, ligacao) => !/\d/.test(ligacao) && !FOLHA_OU_GUIA_RE.test(palavra));
  const deDocumento = new Set(documentos);
  return { malEscritas: achadas.filter(achada => !deDocumento.has(achada)), documentos };
}

/**
 * Quantos valores (0, 1 ou 2) vêm depois de um mês/ano ou número de documento. Conta o valor aceito
 * em qualquer posição e o número fora do formato (`1.500`, `1500`): depois do documento, só logo no
 * começo; depois da competência, em qualquer posição, porque "01/2020 PREM 1.500 fl 02/3020 1.100,00"
 * não diz qual dos dois é dela. Colado por ponto, barra ou traço, o número ainda é parte do
 * documento: "05/1234/2019", "11-3456-7890".
 */
function contarValores(trecho, documento) {
  if (!/\d/.test(trecho)) return 0;
  const limpo = semDocumentos(trecho);
  if (!documento && NUMERO_SOLTO_RE.test(limpo)) return 1;
  const logoDepois = /^[./-]+\d/.test(trecho) ? null : limpo.match(NUMERO_LOGO_DEPOIS_RE) ?? limpo.match(INTEIRO_LOGO_DEPOIS_RE);
  const primeiro = logoDepois?.[1] ?? acharValorEscrito(trecho);
  if (!primeiro) return 0;
  // O comum é não haver outro algarismo no trecho.
  const resto = trecho.replace(primeiro, apagar);
  return /\d/.test(resto) && acharValorEscrito(semHorarios(resto)) ? 2 : 1;
}

/**
 * Competências e números de documento de linha em que não dá para saber de quem é cada valor: um
 * documento tem valor próprio e há outro valor, ou há valor antes e depois das competências. Com um
 * valor só ("01/2020 contrato 05/1234 1.000,00"), ele é da competência, e o resultado é `null`.
 */
function documentosComValor(texto, periodos, documentos) {
  const deDocumento = new Set(documentos);
  const marcas = [...periodos, ...documentos].sort((a, b) => a.index - b.index)
    .map((marca, indice, todas) => ({ marca, documento: deDocumento.has(marca), valores: contarValores(texto.slice(marca.index + marca[0].length, todas[indice + 1]?.index), deDocumento.has(marca)) }));
  const comValor = marcas.filter(({ valores }) => valores > 0);
  const doDocumento = comValor.filter(({ documento }) => documento);
  const valorAntes = acharValorEscrito(texto.slice(0, marcas[0].marca.index));
  const duvidosa = valorAntes ? comValor.length > 0 : doDocumento.length > 0 && (comValor.length > 1 || doDocumento[0].valores > 1);
  if (!duvidosa) return null;
  return marcas.filter(({ documento, valores }) => !documento || valores > 0 || doDocumento.length === 0).map(({ marca }) => marca);
}

const temOutroValor = (trecho, { lido, descartado }) => {
  const resto = trecho.replace(lido ?? descartado, apagar);
  return Boolean(lerTrecho(resto).lido || acharMilharComEspaco(resto));
};

/**
 * Linha com mais de uma competência (`01/2019 1.000,00 02/2019 1.100,00`): cada valor é da
 * competência imediatamente antes dele. Quando a ordem não garante isso — valor antes da primeira
 * competência, competências seguidas sem valor entre elas — ou quando um dos valores está em
 * competência de ano improvável, a linha é ambígua e nada é lido dela.
 */
function lerVarias(texto, periodos, virgulaPrimeiro) {
  const trechos = periodos.map((periodo, indice) => texto.slice(periodo.index + periodo[0].length, periodos[indice + 1]?.index));
  const leituras = trechos.map(trecho => lerTrecho(trecho, virgulaPrimeiro));
  const vazias = leituras.map(leitura => !temValor(leitura));
  // Mesma competência escrita duas vezes, com um valor só: é uma linha comum.
  if (vazias.filter(vazia => !vazia).length < 2 && periodos.every(periodo => nomeDoPeriodo(periodo) === nomeDoPeriodo(periodos[0]))) return 'uma';
  const antes = semDocumentos(texto.slice(0, periodos[0].index));
  if (acharValorEscrito(semHorarios(antes)) || periodos.some((periodo, indice) => anoImprovavel(periodo) && !vazias[indice])) return 'ambigua';
  if (vazias.includes(true) && vazias.includes(false)) {
    const ambigua = vazias[0] || NUMERO_COM_SEPARADOR_RE.test(antes)
      || vazias.some((vazia, indice) => vazia && vazias[indice + 1] === false
        && (!/\p{L}/u.test(trechos[indice]) || temOutroValor(trechos[indice + 1], leituras[indice + 1])));
    if (ambigua) return 'ambigua';
  }
  return leituras.map((leitura, indice) => ({ ...leitura, trecho: trechos[indice], ondeSobra: trechos[indice] }));
}

/**
 * Competências e remunerações de uma linha do CNIS. Nada é adivinhado:
 * - `lidas`: competência (`MM/AAAA`), valor como está escrito, com o sinal, e o trecho da linha a que pertence;
 * - `descartadas`: número com cara de valor fora dos formatos aceitos (`1234.567,89`, `1.500`, `1,500`, `1 500,00`);
 * - `semValor`: competência sem número algum; em linha com norma citada, só a que é da lista;
 * - `ambigua`: competências de uma linha em que não dá para saber de quem é cada valor; `causa` diz por quê,
 *   quando há competência mal escrita (`malEscritas`) ou valor antes e depois da única competência (`valores`);
 * - `sobras`: valores aceitos que ficaram ao lado do lido, sem competência reconhecida;
 * - `contribuicoes`: competências em que o lido é o salário de contribuição, com a contribuição paga ao lado.
 * `virgulaPrimeiro` (extrato): valor com vírgula nos centavos prevalece sobre número como `5.10`,
 * e linha só com data completa não aceita centavos com ponto.
 */
export function lerLinhaCnis(original, { competencias = COMPETENCIAS_RE, virgulaPrimeiro = false } = {}) {
  const linha = prepararLinha(original);
  const vazio = { lidas: [], descartadas: [], semValor: [], ambigua: null, causa: null, sobras: [], contribuicoes: [] };
  const { texto, normas } = semReferencias(linha);
  let base = texto;
  let { periodos, documentos, todos: bemEscritas } = encontrarPeriodos(texto, competencias);
  const { malEscritas, documentos: outrosDocumentos } = encontrarMalEscritas(texto, bemEscritas);
  if (malEscritas.length > 0) return lerComMalEscritas({ linha, texto, normas, periodos, malEscritas, documentos: [...documentos, ...outrosDocumentos], virgulaPrimeiro, vazio });
  // Sem mês/ano solto, a data completa vale como competência só quando a linha traz um valor aceito.
  const soData = periodos.length === 0;
  if (soData) {
    base = semHorarios(linha);
    ({ periodos, documentos } = acharValorEscrito(base) ? encontrarPeriodos(base, competencias) : { periodos, documentos });
  }
  if (periodos.length === 0) return vazio;
  documentos = [...documentos, ...outrosDocumentos];

  const duvidosas = documentos.length ? documentosComValor(base, periodos, documentos) : null;
  if (duvidosas) return { ...vazio, ambigua: [...new Set(duvidosas.map(nomeDoPeriodo))] };
  let leituras = periodos.length > 1 ? lerVarias(base, periodos, virgulaPrimeiro) : 'uma';
  if (leituras === 'ambigua') return { ...vazio, ambigua: [...new Set(periodos.map(nomeDoPeriodo))] };
  if (leituras === 'uma') {
    const [periodo] = periodos;
    const antes = base.slice(0, periodo.index);
    const resto = base.slice(periodo.index + periodo[0].length);
    const depois = lerTrecho(resto, virgulaPrimeiro);
    const primeiroDepois = !/\d/.test(antes) ? null : depois.colado ? depois.descartado : sobrasDoTrecho(resto)[0];
    const primeiroAntes = primeiroDepois && acharValorEscrito(semPercentuais(semHorarios(antes)));
    if (primeiroAntes) return { ...vazio, ambigua: [nomeDoPeriodo(periodo)], causa: { valores: [primeiroAntes, primeiroDepois].map(comoEscrito) } };
    // Percentual ou horário antes não toma o lugar da remuneração que vem depois.
    const valorAntes = primeiroDepois ? null : acharValor(antes, virgulaPrimeiro);
    const leitura = valorAntes ? { lido: valorAntes } : depois;
    if (!temValor(leitura)) leitura.descartado = semDocumentos(antes).match(NUMERO_COM_SEPARADOR_RE)?.[0];
    leituras = [{ ...leitura, trecho: linha, ondeSobra: base }];
  } else if (periodos.length === 2 && !leituras.some(temValor) && INTERVALO_RE.test(leituras[0].trecho)) {
    // "01/2018 a 12/2019" sem valor é um intervalo, não uma lista de competências.
    return vazio;
  }

  return montarResultado({ linha, normas, periodos, leituras, soData, virgulaPrimeiro, vazio });
}

// Leiaute de contribuinte individual: competência, data de pagamento, contribuição, salário de contribuição.
const ENTRE_COLUNAS = String.raw`[\s;,|"']{1,6}(?:R\$\s{0,20})?`;
const PAGAMENTO_E_DOIS_VALORES_RE = new RegExp(String.raw`^[\s;,|"']{0,6}(\d{2})([/.-])(\d{2})\2(\d{4})${ENTRE_COLUNAS}(${VALOR})${ENTRE_COLUNAS}(${VALOR})`);
const ALIQUOTAS_DO_CONTRIBUINTE = [5, 10, 11, 20];
const NUMEROS_COM_SEPARADOR_RE = new RegExp(NUMERO_COM_SEPARADOR_RE, 'g');
const emCentavos = valor => Math.round(Number(normalizarValorMonetario(valor)) * 100);

function dataExiste(dia, mes, ano) {
  const data = new Date(Date.UTC(ano, mes - 1, dia));
  return !anoImprovavel(['', '', ano]) && data.getUTCMonth() === mes - 1 && data.getUTCDate() === Number(dia);
}

/** Números fora do formato ("1.500", "1234,567") que também podem ser um valor; "item 1.1" é curto demais. */
const foraDoFormato = trecho => [...semHorarios(semPercentuais(semDocumentos(trecho))).matchAll(NUMEROS_COM_SEPARADOR_RE)].map(([numero]) => numero)
  .filter(numero => !SO_VALOR_RE.test(numero) && /[1-9]/.test(numero) && numero.replace(/\D/g, '').length >= 4);

/**
 * Salário de contribuição da competência, quando não há dúvida: depois dela vêm uma data que existe e exatamente
 * dois valores, e um é 5%, 10%, 11% ou 20% do outro, com até um centavo de arredondamento. O maior é o salário,
 * em qualquer ordem. Sem essa conta, os dois valores podem ser outra coisa, e quem decide é a pessoa.
 */
function lerContribuinteIndividual(depois, lido, sobra) {
  const [, dia, , mes, ano, primeiro, segundo] = depois.match(PAGAMENTO_E_DOIS_VALORES_RE) ?? [];
  if (primeiro !== lido || segundo !== sobra || !dataExiste(dia, mes, ano)) return null;
  const [menor, maior] = [primeiro, segundo].map(escrito => ({ escrito, centavos: emCentavos(escrito) })).sort((a, b) => a.centavos - b.centavos);
  const confere = ALIQUOTAS_DO_CONTRIBUINTE.some(aliquota => Math.abs(menor.centavos - maior.centavos * aliquota / 100) <= 1);
  return confere && menor.centavos > 0 ? { contribuicao: menor.escrito, salario: maior.escrito } : null;
}

/** Separa o que foi lido, o que foi descartado, o que ficou sem valor e o que sobrou. */
function montarResultado({ linha, normas, periodos, leituras, soData = false, virgulaPrimeiro, vazio }) {
  const resultado = { ...vazio, lidas: [], descartadas: [], semValor: [], sobras: [], contribuicoes: [] };
  leituras.forEach(({ lido, descartado, trecho, ondeSobra, daMalEscrita = '' }, indice) => {
    const competencia = nomeDoPeriodo(periodos[indice]);
    // No extrato, a data completa é quase sempre a da emissão: centavos com ponto não bastam.
    if (lido && soData && virgulaPrimeiro && CENTAVOS_COM_PONTO_RE.test(lido)) resultado.descartadas.push({ competencia, valor: lido });
    else if (lido) {
      const proprias = sobrasDoTrecho(ondeSobra, lido);
      let individual = proprias.length === 1 ? lerContribuinteIndividual(linha.slice(periodos[indice].index + periodos[indice][0].length), lido, proprias[0]) : null;
      const excedentes = individual ? foraDoFormato(ondeSobra) : [];
      if (excedentes.length > 0) {
        individual = null;
        proprias.push(...excedentes);
      }
      const valor = individual?.salario ?? lido;
      const valores = [...(individual ? [] : proprias), ...(daMalEscrita ? sobrasDoTrecho(daMalEscrita) : [])];
      resultado.lidas.push({ competencia, valor, trecho });
      if (individual) resultado.contribuicoes.push({ competencia, ...individual });
      if (valores.length > 0) resultado.sobras.push({ competencia, lido: valor, valores });
    }
    else if (descartado) resultado.descartadas.push({ competencia, valor: comoEscrito(descartado.slice(0, 40)) });
    else if (!soData && (normas.length === 0 || competenciaDaLista(linha, periodos[indice], normas))) resultado.semValor.push(competencia);
  });
  const comValor = new Set([...resultado.lidas, ...resultado.descartadas].map(item => item.competencia));
  resultado.semValor = resultado.semValor.filter(competencia => !comValor.has(competencia));
  return resultado;
}

/**
 * Diz se a linha só com competências mal escritas traz algo que pode ser valor: em formato aceito, fora dele
 * ("2/2020 1.500") ou inteiro logo depois do mês/ano ("2/2020 1500"), depois de indicadores ou no começo da linha. Ao lado de "02/12", inteiro não basta.
 */
function temNumeroDeValor(texto, malEscritas) {
  if (sobrasDoTrecho(texto).length > 0) return true;
  // "02.2020" não é o valor de si mesma.
  const semElas = semFormas(texto, malEscritas);
  if (foraDoFormato(semElas).length > 0) return true;
  const logoDepois = inteiroLogoDepois(texto, semElas, malEscritas);
  return malEscritas.some((malEscrita, indice) => {
    const { index, 0: trecho } = malEscrita;
    if (partesComAnoCurto(trecho) || ANTES_DE_EMISSAO_RE.test(antesDe(texto, index))) return false;
    return logoDepois[indice] || INTEIRO_DEPOIS_DE_INDICADOR_RE.test(semElas.slice(fimDe(malEscrita), fimDe(malEscrita) + ALCANCE_DOS_INDICADORES))
      || (index <= ALCANCE_DO_CONTEXTO && INTEIRO_NO_COMECO_RE.test(texto.slice(0, index)));
  });
}

/** Texto com cada mês/ano mal escrito trocado por espaços, com as mesmas posições, montado de uma vez só. */
function semFormas(texto, malEscritas) {
  const pedacos = [];
  let inicio = 0;
  for (const malEscrita of malEscritas) {
    pedacos.push(texto.slice(inicio, malEscrita.index), apagar(malEscrita[0]));
    inicio = fimDe(malEscrita);
  }
  return pedacos.join('') + texto.slice(inicio);
}

const LETRA_OU_NUMERO_RE = /[\p{L}\p{N}]/u;
const INTEIRO_AQUI_RE = /(?:R\$\s*-?)?(\d{3,})(?!\d)/uy;

/**
 * Para cada mês/ano mal escrito, diz se a primeira coisa escrita depois dele, sem contar os outros, é um inteiro de três
 * algarismos ou mais, com ou sem "R$" ("2/2020 1500"). Vai de trás para a frente e lê só o trecho até o seguinte: sem letra
 * nem algarismo nele, vale o resultado do seguinte. Ler até o fim da linha a partir de cada um custaria o quadrado do tamanho.
 */
function inteiroLogoDepois(texto, semElas, malEscritas) {
  const resultado = Array(malEscritas.length).fill(false);
  let seguinte = false;
  for (let indice = malEscritas.length - 1; indice >= 0; indice -= 1) {
    const fim = fimDe(malEscritas[indice]);
    const passo = texto.slice(fim, malEscritas[indice + 1]?.index).search(LETRA_OU_NUMERO_RE);
    if (passo >= 0) {
      INTEIRO_AQUI_RE.lastIndex = fim + passo;
      seguinte = /[1-9]/.test(INTEIRO_AQUI_RE.exec(semElas)?.[1] ?? '');
    }
    resultado[indice] = seguinte;
  }
  return resultado;
}

const MARCA_NO_COMECO_RE = new RegExp(`^${MARCA}+`);
/** Texto sem a marca de milhar logo depois de cada mês/ano mal escrito, com as mesmas posições. */
function semMarcaDepois(texto, malEscritas) {
  if (!texto.includes(MARCA)) return texto;
  const pedacos = [];
  let inicio = 0;
  for (const malEscrita of malEscritas) {
    pedacos.push(texto.slice(inicio, fimDe(malEscrita)));
    inicio = fimDe(malEscrita);
    const marca = texto.slice(inicio, inicio + 16).match(MARCA_NO_COMECO_RE)?.[0] ?? '';
    pedacos.push(apagar(marca));
    inicio += marca.length;
  }
  return pedacos.join('') + texto.slice(inicio);
}

/**
 * Linha com competência mal escrita. O valor dela nunca passa para a competência vizinha: a linha só é
 * lida quando começa por competência reconhecida e cada valor vem logo depois da sua, como em
 * "01/2020 1.000,00 2/2020 1.100,00"; o da mal escrita vira aviso. Nos demais casos, fica toda de fora.
 */
function lerComMalEscritas({ linha, texto: comMilhar, normas, periodos, malEscritas, documentos, virgulaPrimeiro, vazio }) {
  // Em "03/ 13 564,72", "13" é do mês/ano: a marca de milhar depois dele sai, para o valor não sumir.
  const texto = semMarcaDepois(comMilhar, malEscritas);
  const fora = { ...vazio, ambigua: [...new Set(periodos.map(nomeDoPeriodo))], causa: { malEscritas: [...new Set(malEscritas.map(nomeDoPeriodo))] } };
  if (periodos.length === 0) return temNumeroDeValor(texto, malEscritas) ? fora : vazio;
  const marcas = [...periodos, ...malEscritas].sort((a, b) => a.index - b.index);
  if (documentos.length > 0 && documentosComValor(texto, marcas, documentos)) return fora;
  const leituras = lerVarias(texto, marcas, virgulaPrimeiro);
  if (leituras === 'ambigua') return fora;
  if (!leituras.some(temValor)) {
    if (NUMERO_COM_SEPARADOR_RE.test(semDocumentos(texto.slice(0, marcas[0].index)))) return fora;
    return marcas.length === 2 && INTERVALO_RE.test(leituras[0].trecho) ? vazio : montarResultado({ linha, normas, periodos: marcas, leituras, virgulaPrimeiro, vazio });
  }
  const lidas = [];
  for (const [indice, leitura] of leituras.entries()) {
    const marca = marcas[indice];
    if (!marca.escrita) lidas.push({ marca, leitura: { ...leitura } });
    else if (leitura.lido || acharMilharComEspaco(leitura.trecho)) {
      const anterior = lidas.at(-1);
      if (!anterior?.leitura.lido) return fora;
      anterior.leitura.daMalEscrita = `${anterior.leitura.daMalEscrita ?? ''} ${leitura.trecho}`;
    } else if (lidas.length === 0) return fora;
    else if (leitura.descartado || !partesComAnoCurto(marca[0])) lidas.push({ marca, leitura });
  }
  return montarResultado({ linha, normas, periodos: lidas.map(({ marca }) => marca), leituras: lidas.map(({ leitura }) => leitura), virgulaPrimeiro, vazio });
}

/** Linha com algo que não entra na importação: valor não reconhecido, negativo, zerado, ausente, sem dono ou que sobrou. */
export const ficouDeFora = ({ lidas, descartadas, semValor, ambigua, sobras }) => Boolean(ambigua) || descartadas.length + semValor.length + sobras.length > 0
  || lidas.some(({ valor }) => valor.startsWith('-') || Number(normalizarValorMonetario(valor)) <= 0);

const listar = (nomes, teto) => `${nomes.slice(0, teto).join(', ')}${nomes.length > teto ? ' e outras' : ''}`;

/** Linhas que ficaram inteiras de fora, por motivo: qual aviso cada uma gera e como se conta o restante. */
const LINHAS_DE_FORA = [
  {
    doTipo: ({ causa }) => !causa,
    aviso: ({ competencias }) => `Linha com várias competências (${listar(competencias, 6)}): não foi possível saber qual valor é de cada uma e a linha ficou de fora. Confira no extrato e inclua à mão.`,
    demais: total => plural(total, 'linha com várias competências ficou', 'linhas com várias competências ficaram')
  },
  {
    doTipo: ({ causa }) => Boolean(causa?.malEscritas),
    aviso: ({ competencias, causa }) => `Linha com competência mal escrita (${listar(causa.malEscritas, 3)})${competencias.length > 0 ? `, ao lado de ${listar(competencias, 3)}` : ''}: não foi possível saber de que mês é cada valor e a linha ficou de fora. Confira no extrato e inclua à mão.`,
    demais: total => plural(total, 'linha com competência mal escrita ficou', 'linhas com competência mal escrita ficaram')
  },
  {
    doTipo: ({ causa }) => Boolean(causa?.valores),
    aviso: ({ competencias, causa }) => `Competência ${competencias[0]}: há um valor antes dela (${causa.valores[0]}) e outro depois (${causa.valores[1]}), não foi possível saber qual é a remuneração e a linha ficou de fora. Confira no extrato e inclua à mão.`,
    demais: total => plural(total, 'linha com valor antes e depois da competência ficou', 'linhas com valor antes e depois da competência ficaram')
  }
];

/** Avisos do que ficou de fora, com teto por tipo para arquivos inteiros fora do formato. */
export function avisosDeLeitura({ descartadas = [], negativas = [], ambiguas = [], semValor = [], sobras = [], contribuicoes = [] }) {
  const avisos = avisosDeValorDescartado(descartadas);
  avisos.push(...negativas.slice(0, MAX_VALORES_INFORMADOS).map(({ competencia, valor }) =>
    `Remuneração negativa (${valor}) na competência ${competencia} ignorada; confira no extrato.`));
  const outras = negativas.length - MAX_VALORES_INFORMADOS;
  if (outras > 0) avisos.push(`Mais ${outras} ${plural(outras, 'remuneração negativa ficou', 'remunerações negativas ficaram')} de fora pelo mesmo motivo.`);
  for (const { doTipo, aviso, demais } of LINHAS_DE_FORA) {
    const linhas = ambiguas.filter(doTipo);
    avisos.push(...linhas.slice(0, MAX_VALORES_INFORMADOS).map(aviso));
    const restantes = linhas.length - MAX_VALORES_INFORMADOS;
    if (restantes > 0) avisos.push(`Mais ${restantes} ${demais(restantes)} de fora pelo mesmo motivo.`);
  }
  avisos.push(...sobras.slice(0, MAX_VALORES_INFORMADOS).map(({ competencia, lido, valores }) =>
    `Competência ${competencia}: só o valor ${lido} foi lido, mas a linha também traz ${valores.slice(0, 3).join('; ')}${valores.length > 3 ? ' e outros' : ''}. Confira no extrato se o valor lido é o da remuneração, e não o da contribuição paga, e se falta uma competência; corrija ou inclua à mão.`));
  const demais = sobras.length - MAX_VALORES_INFORMADOS;
  if (demais > 0) avisos.push(`Mais ${demais} ${plural(demais, 'competência tem outro valor na linha e foi lida', 'competências têm outro valor na linha e foram lidas')} só em parte. Confira também ${plural(demais, 'nela', 'nelas')} se o valor lido é o da remuneração, e não o da contribuição paga.`);
  if (contribuicoes.length > 0) {
    const [{ competencia, salario, contribuicao }] = contribuicoes;
    const nomes = [...new Set(contribuicoes.map(item => item.competencia))];
    const restantes = nomes.length - MAX_COMPETENCIAS_CITADAS;
    const lidasAssim = nomes.length > 1 ? ` Competências lidas assim: ${nomes.slice(0, MAX_COMPETENCIAS_CITADAS).join(', ')}${restantes > 0 ? ` e mais ${restantes}` : ''}.` : '';
    avisos.push(`${nomes.length} ${plural(nomes.length, 'competência traz', 'competências trazem')} data de pagamento, contribuição e salário de contribuição, como no extrato de contribuinte individual: foi lido o salário de contribuição, e não a contribuição paga (em ${competencia}, ${salario}, e não ${contribuicao}).${lidasAssim} Confira no extrato.`);
  }
  if (semValor.length > 0) {
    avisos.push(`${semValor.length} ${plural(semValor.length, 'competência está', 'competências estão')} sem remuneração legível e não ${plural(semValor.length, 'foi importada', 'foram importadas')} (${semValor.slice(0, 5).join(', ')}${semValor.length > 5 ? ' e outras' : ''}).`);
  }
  return avisos;
}

/** Um aviso por valor descartado, com teto para arquivos inteiros fora do formato. */
function avisosDeValorDescartado(descartados) {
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
  if (/^\d{1,3}(,\d{3})+\.\d{2}$/.test(raw)) return raw.replaceAll(',', '');
  throw new CnisError(`Valor monetário não reconhecido: ${valor}.`);
}

export function parseCnisText(text) {
  if (typeof text !== 'string' || !text.trim()) throw new CnisError('Cole o texto do CNIS para importar.');
  if (text.length > MAX_CARACTERES_TEXTO_CNIS) throw new CnisError('Texto do CNIS excede o limite de 800 mil caracteres.');
  const competencias = [];
  const vistas = new Set();
  const foraDaLeitura = { descartadas: [], negativas: [], ambiguas: [], semValor: [], sobras: [], contribuicoes: [] };
  let ignoradas = 0;
  let duplicadas = 0;
  let linhasDeFora = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.length > MAX_CARACTERES_LINHA || /^(total|soma|base|subtotal)/i.test(line)) {
      ignoradas += 1;
      if (line.length > MAX_CARACTERES_LINHA) linhasDeFora += 1;
      continue;
    }
    const leitura = lerLinhaCnis(line);
    const { lidas, descartadas, semValor, ambigua } = leitura;
    foraDaLeitura.descartadas.push(...descartadas);
    foraDaLeitura.sobras.push(...leitura.sobras);
    foraDaLeitura.contribuicoes.push(...leitura.contribuicoes);
    if (ambigua) foraDaLeitura.ambiguas.push({ competencias: ambigua, causa: leitura.causa });
    // Linha sozinha sem valor entra na contagem de ignoradas; ao lado de outra lida, precisa ser dita.
    const faltantes = lidas.length + descartadas.length > 0 ? semValor : [];
    foraDaLeitura.semValor.push(...faltantes);
    if (ficouDeFora({ ...leitura, semValor: faltantes })) linhasDeFora += 1;
    let aproveitada = false;
    for (const { competencia: periodo, valor } of lidas) {
      if (valor.startsWith('-')) {
        foraDaLeitura.negativas.push({ competencia: periodo, valor });
        continue;
      }
      const salario = normalizarValorMonetario(valor);
      if (Number(salario) <= 0) continue;
      aproveitada = true;
      if (competencias.length >= MAX_COMPETENCIAS) {
        throw new CnisError(`O CNIS excede ${MAX_COMPETENCIAS} competências; divida a importação por período.`);
      }
      const competencia = `${periodo.slice(3)}-${periodo.slice(0, 2)}`;
      if (vistas.has(competencia)) {
        duplicadas += 1;
        continue;
      }
      vistas.add(competencia);
      competencias.push({ competencia, salario });
    }
    if (!aproveitada) ignoradas += 1;
  }
  const avisosDoQueFaltou = avisosDeLeitura(foraDaLeitura);
  if (competencias.length === 0) {
    throw new CnisError('Nenhuma competência com remuneração foi reconhecida; cole as linhas do extrato com mês/ano e valor.' + (avisosDoQueFaltou.length ? ` ${avisosDoQueFaltou[0]}` : ''));
  }
  competencias.sort((a, b) => (a.competencia < b.competencia ? -1 : a.competencia > b.competencia ? 1 : 0));
  const avisos = [
    'Extração assistida: confira cada competência e remuneração no extrato original antes de calcular.',
    'Os valores do CNIS são nominais; corrija os salários para a data de referência antes do cálculo.',
    'Indicadores de pendência não alteram a competência importada e continuam exigindo conferência manual.'
  ];
  if (ignoradas > 0) avisos.push(`${ignoradas} ${plural(ignoradas, 'linha', 'linhas')} sem competência ou remuneração ${plural(ignoradas, 'foi ignorada', 'foram ignoradas')}.`);
  avisos.push(...avisosDoQueFaltou);
  if (duplicadas > 0) avisos.push(`${duplicadas} ${plural(duplicadas, 'competência', 'competências')} ${plural(duplicadas, 'duplicada', 'duplicadas')} ${plural(duplicadas, 'foi mantida', 'foram mantidas')} apenas uma vez.`);
  return {
    competencias,
    resumo: { reconhecidas: competencias.length, ignoradas, duplicadas },
    linhasDeFora,
    avisos
  };
}
