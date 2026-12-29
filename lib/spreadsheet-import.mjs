/**
 * Lê a planilha enviada em Importar dados e a separa em contatos, processos e tarefas para conferência.
 * Nada é gravado aqui: a pessoa revisa o resultado e confirma na tela.
 */
import { createHash, randomBytes } from 'node:crypto';
import { todayIsoInSaoPaulo, isValidClockTime } from './core/strict-date.mjs';
import { SPREADSHEET_LIMITS, decodeSpreadsheetBase64, refuseSpreadsheet } from './spreadsheet-guard.mjs';
import { readFirstSheet } from './spreadsheet-matrix.mjs';
import { PERSONAL_FIELDS, columnOwners, isDataOfAnother, isDataOfUnknown } from './spreadsheet-column-owner.mjs';
import { sanitizeString } from './state-sanitize.mjs';
import { MAX_RECORD_SHORT_TEXT_LENGTH } from './state-record-rules.mjs';
import { normalizeBounded } from './bounded-normalize.mjs';
import { isFillerDocument, namesSharingDocument, normalizeContactDocument, sharedDocumentNotice } from '../js/core/contact-identity.js';
import { contar } from './plural.mjs';

function validIsoCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return '';
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function excelSerialToIsoDate(serial) {
  if (typeof serial === 'number' && serial > 10000 && serial < 100000) {
    const d = new Date(Math.round((serial - 25569) * 86400 * 1000));
    return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : '';
  }
  if (typeof serial === 'string') {
    const trimmed = serial.trim();
    // Data inteira (com hora opcional válida): "30/08/2026 lixo" não é data.
    const m = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (m) {
      if (m[4] !== undefined && !isValidClockTime(Number(m[4]), Number(m[5]), Number(m[6] ?? 0))) return '';
      return validIsoCalendarDate(Number(m[3]), Number(m[2]), Number(m[1]));
    }
    const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
    if (iso) {
      if (iso[4] !== undefined && !isValidClockTime(Number(iso[4]), Number(iso[5]), Number(iso[6] ?? 0))) return '';
      return validIsoCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    }
  }
  return '';
}

function normalizeSpreadsheetKey(value) {
  return normalizeBounded(String(value || ''), 'NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Mesmo nome de contato, com ou sem acento e caixa. Limita os acentos da célula: o arquivo vem de fora. */
function comparableName(value) {
  return normalizeBounded(String(value || ''), 'NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Campos curtos do contato cabem no mesmo limite validado pelo estado oficial. */
function contactShortText(value) {
  const text = String(value ?? '').trim();
  return text.length > MAX_RECORD_SHORT_TEXT_LENGTH ? text.slice(0, MAX_RECORD_SHORT_TEXT_LENGTH) : text;
}

const MAX_SAFE_SPREADSHEET_MONEY = 1e12;

function parseSpreadsheetNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 && value <= MAX_SAFE_SPREADSHEET_MONEY ? value : null;
  }
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const stripped = raw.replace(/^(?:R\$\s*|\$\s*)/i, '').replace(/\s+/g, '');
  if (!stripped || !/^-?[\d.,]+$/.test(stripped)) return null;
  let normalized = stripped;
  if (/^-?\d{1,3}(?:\.\d{3})+$/.test(stripped)) {
    normalized = stripped.replace(/\./g, '');
  } else if (stripped.includes(',')) {
    if (!/^-?(?:\d+|\d{1,3}(?:\.\d{3})+),\d+$/.test(stripped)) return null;
    normalized = stripped.replace(/\./g, '').replace(',', '.');
  } else if (!/^-?\d+(?:\.\d+)?$/.test(stripped)) {
    return null;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_SAFE_SPREADSHEET_MONEY ? parsed : null;
}

function normalizeSpreadsheetFeeType(value) {
  const clean = normalizeSpreadsheetKey(value);
  if (!clean) return '';
  if (clean.includes('exito') || clean.includes('quotalitis')) return 'exito';
  if (clean.includes('misto')) return 'misto';
  if (clean.includes('mensal')) return 'mensal';
  if (clean.includes('hora')) return 'horas';
  if (clean.includes('fix')) return 'fixo';
  return '';
}

function findHeaderRow(matrix) {
  const known = ['número processo', 'numero processo', 'processo', 'classe', 'autores principais', 'autor', 'réu', 'reu', 'localidade judicial', 'assunto', 'último evento', 'ultimo evento', 'data/hora', 'data de distribuição', 'valor da causa', 'cliente', 'documento', 'cpf', 'cnpj', 'telefone', 'celular', 'email', 'tarefa', 'compromisso', 'etapa', 'fase', 'tribunal', 'comarca'];
  // Só com o título inteiro: dentro de uma frase, estas palavras aparecem também nas linhas de dados.
  const knownWhole = new Set(['nome', 'nome completo', 'razão social', 'razao social', 'e-mail', 'cidade', 'responsável', 'responsavel', 'data limite', 'título da tarefa', 'titulo da tarefa']);
  let bestRow = 0;
  let maxMatches = 0;
  for (let i = 0; i < Math.min(10, matrix.length); i++) {
    const row = matrix[i];
    if (!Array.isArray(row)) continue;
    const rowLower = row.map(c => String(c || '').toLowerCase().trim());
    if (rowLower[0] && rowLower[0].startsWith('relatório')) continue;
    const matches = rowLower.filter(cell => knownWhole.has(cell) || known.some(k => cell === k || (cell.length > 3 && k.includes(cell)) || (k.length > 3 && cell.includes(k)))).length;
    if (matches > maxMatches) {
      maxMatches = matches;
      bestRow = i;
    }
  }
  return bestRow;
}

function spreadsheetLimitError(limit, unit) {
  return Object.assign(new Error(`A planilha tem mais de ${limit.toLocaleString('pt-BR')} ${unit} e não foi processada.`), { statusCode: 400 });
}

/** Nome de quem é atendido. "Parte" e "social" só completam outra palavra ("Razão social", "Nome da parte"). */
const PERSON_WORDS = Object.freeze({
  core: ['autor', 'autores', 'autora', 'cliente', 'clientes', 'nome', 'nomes', 'contato'],
  neutral: ['parte', 'partes', 'principal', 'principais', 'completo', 'razao', 'social', '1']
});
/** De quem é o dado, no título dele: "E-mail do cliente", "Telefone do autor". */
const WHO = Object.freeze(['cliente', 'clientes', 'autor', 'autora', 'autores']);

/**
 * Títulos aceitos por dado, já sem acento, espaço nem pontuação. `exact` é o título inteiro, na ordem de preferência.
 *
 * `words` aceita o título composto só de palavras conhecidas do dado, com pelo menos uma de `core`: "Cliente/Autor",
 * "Processo nº", "Vara e Comarca". Uma palavra fora da lista recusa o título: "Tipo de cliente" e "Contato de
 * emergência" trocariam o nome da pessoa. `every` são palavras obrigatórias.
 *
 * `prefix` aceita qualquer complemento depois do termo ("Telefone principal"), só quando não há outra coluna para o dado
 * e nunca em palavra que serve a outros dados ("cliente", "contato", "número", "título").
 */
const COLUMNS = Object.freeze({
  processNumber: {
    exact: ['numeroprocesso', 'numerodoprocesso', 'ndoprocesso', 'nprocesso', 'processo', 'processos', 'processojudicial', 'numerodoprocessojudicial', 'cnj', 'numerocnj', 'numerounico', 'processocnj', 'autos', 'numerodosautos'],
    words: { core: ['processo', 'processos', 'autos', 'cnj'], neutral: ['numero', 'num', 'nr', 'nro', 'n', 'cod', 'codigo', 'unico', 'judicial', 'eletronico'] },
    prefix: ['numeroprocesso', 'numerodoprocesso', 'numerocnj']
  },
  // Também é número de endereço, de cadastro ou de protocolo: só vale quando o conteúdo é um número de processo.
  anyNumber: { exact: ['numero', 'n', 'protocolo'] },
  caseParty: { exact: ['autoresprincipais', 'autor', 'autores', 'autoresclientes', 'parteautora', 'nomedocliente', 'nomecompletodocliente', 'cliente', 'clientes', 'nomecompleto', 'nome', 'nomes', 'razaosocial', 'nomerazaosocial', 'nomeourazaosocial', 'nomedocontato', 'contato', 'nomefantasia'], words: PERSON_WORDS, prefix: ['autoresprincipais', 'nomedocliente'] },
  person: { exact: ['autoresprincipais', 'autor', 'autores', 'autoresclientes', 'parteautora', 'nomedocliente', 'nomecompletodocliente', 'nomecompleto', 'nome', 'nomes', 'razaosocial', 'nomerazaosocial', 'nomeourazaosocial', 'razaosocialnome', 'cliente', 'clientes', 'nomedocontato', 'contato', 'nomefantasia'], words: PERSON_WORDS, prefix: ['autoresprincipais', 'nomedocliente'] },
  personName: { exact: ['nome', 'nomecompleto', 'razaosocial', 'nomerazaosocial', 'nomeourazaosocial', 'razaosocialnome'] },
  defendant: {
    exact: ['reus', 'reu', 'reusprincipais', 'reupassivo', 'partere', 'requerido', 'reclamada', 'reclamado', 'parteadversa', 'partecontraria', 'contraparte', 'polopassivo', 'partepassiva', 'nomedopolopassivo', 'nomedapartepassiva', 'apelado', 'recorrido', 'agravado', 'reconvindo', 'promovido', 'suplicado'],
    // "Passivo" sozinho é dívida, e "Polo" sozinho diz só o lado: os dois só completam outra palavra.
    words: { core: ['reu', 'reus', 're', 'requerido', 'requerida', 'reclamado', 'reclamada', 'adversa', 'contraria', ...['contraparte', 'apelado', 'apelada', 'recorrido', 'recorrida', 'agravado', 'agravada', 'reconvindo', 'reconvinda', 'promovido', 'promovida', 'suplicado', 'suplicada'].flatMap(word => [word, `${word}s`])], neutral: ['parte', 'nome', 'principal', 'polo', 'passivo', 'passiva'] },
    prefix: ['reclamada']
  },
  court: {
    exact: ['localidadejudicial', 'localidade', 'comarca', 'tribunal', 'tribunalcomarca', 'comarcatribunal', 'orgao', 'orgaojulgador', 'vara'],
    words: { core: ['localidade', 'comarca', 'tribunal', 'orgao', 'vara'], neutral: ['uf', 'estado', 'cidade', 'municipio', 'foro', 'juizo', 'unidade', 'local', 'julgador', 'judicial', 'nome'] },
    prefix: ['localidadejudicial', 'comarca', 'tribunal', 'orgaojulgador']
  },
  city: { exact: ['cidade', 'municipio', 'cidadeuf'], words: { core: ['cidade', 'municipio'], neutral: ['uf', 'estado', ...WHO] } },
  state: { exact: ['estado'], words: { core: ['estado'], neutral: [...WHO] } },
  profession: { exact: ['profissao', 'ocupacao'], words: { core: ['profissao', 'ocupacao'], neutral: [...WHO] } },
  actionClass: { exact: ['classe', 'classejudicial', 'classeprocessual', 'acao', 'tipodeacao', 'tipoacao'], words: { core: ['classe', 'acao'], neutral: ['tipo', 'judicial', 'processual', 'assunto'] }, prefix: ['classejudicial', 'tipodeacao'] },
  subject: { exact: ['assunto', 'assuntoprincipal', 'materia'], words: { core: ['assunto', 'materia'], neutral: ['principal', 'processo', 'processual', 'acao'] } },
  lastEvent: { exact: ['ultimoevento', 'ultimoandamento', 'ultimamovimentacao', 'andamento', 'andamentos', 'fase', 'etapa'], words: { core: ['andamento', 'movimentacao', 'fase', 'etapa'], neutral: ['ultimo', 'ultima', 'evento', 'atual', 'processo', 'processual'] }, prefix: ['ultimoevento', 'ultimoandamento'] },
  lastEventDate: { exact: ['datahora', 'dataultimoevento', 'datadoultimoevento', 'dataandamento', 'datadoandamento'], words: { every: ['data'], core: ['evento', 'andamento', 'movimentacao'], neutral: ['ultimo', 'ultima', 'hora'] }, prefix: ['datahora'] },
  registeredAt: { exact: ['datadedistribuicaodoprocesso', 'datadistribuicaodoprocesso', 'datadedistribuicao', 'datadistribuicao', 'distribuicao', 'datadecadastro', 'datadocadastro', 'cadastro'], words: { every: ['data'], core: ['distribuicao', 'cadastro'], neutral: ['processo', 'cliente'] }, prefix: ['datadedistribuicao', 'datadistribuicao', 'datadecadastro'] },
  causeValue: { exact: ['valordacausa', 'valorcausa', 'valor', 'honorariosvalor', 'valorfixo'], words: { core: ['valor'], neutral: ['causa', 'acao', 'total', 'r'] }, prefix: ['valordacausa'] },
  document: { exact: ['cpfcnpj', 'cnpjcpf', 'cpfoucnpj', 'cpf', 'cnpj', 'cpfdocliente', 'cnpjdocliente', 'documento', 'documentocpf', 'documentocpfcnpj', 'numerododocumento'], words: { core: ['cpf', 'cnpj', 'documento'], neutral: ['numero', 'num', 'nr', 'n', 'contato', ...WHO] }, prefix: ['cpfcnpj', 'cpfoucnpj'] },
  mobile: { exact: ['celular', 'telefone', 'telefonewhatsapp', 'telefonecelular', 'celularwhatsapp', 'whatsapp', 'fone', 'telefones'], words: { core: ['celular', 'telefone', 'telefones', 'whatsapp', 'fone', 'tel'], neutral: ['numero', 'num', 'nr', 'n', 'contato', 'principal', 'ddd', ...WHO] }, prefix: ['celular', 'telefone', 'whatsapp'] },
  email: { exact: ['email', 'emails', 'correioeletronico', 'emaildocliente', 'emailprincipal'], words: { core: ['email', 'mail'], neutral: ['endereco', 'contato', 'principal', ...WHO] }, prefix: ['email'] },
  feeType: { exact: ['honorarios', 'tipodehonorarios', 'tipohonorarios', 'contrato', 'tipodecontrato'], words: { core: ['honorarios', 'contrato'], neutral: ['tipo'] }, prefix: ['tipodehonorarios'] },
  feePercentage: { exact: ['percentual', 'percentualdeexito', 'percentualexito', 'porcentagem', 'exito'], prefix: ['percentual', 'porcentagem'] },
  taskTitle: {
    exact: ['titulodatarefa', 'titulotarefa', 'nomedatarefa', 'tarefa', 'tarefas', 'descricaodatarefa', 'titulodocompromisso', 'compromisso', 'titulodaatividade', 'titulodoprazo'],
    words: { core: ['tarefa', 'tarefas', 'compromisso', 'compromissos'], neutral: ['titulo', 'nome', 'assunto', 'descricao', 'atividade', 'fazer', 'realizar', 'nova', 'principal', 'lista'] },
    prefix: ['titulodatarefa']
  },
  // "Título" e "Atividade" também são dado pessoal (eleitor, profissão): só valem em lista de tarefas, com data e sem coluna de pessoa.
  looseTaskTitle: { exact: ['titulo', 'atividade'] },
  deadline: {
    exact: ['datalimite', 'datalimiteprazo', 'prazo', 'vencimento', 'datadevencimento', 'datadoprazo'],
    words: { core: ['prazo', 'prazos', 'vencimento', 'vencimentos'], neutral: ['data', 'limite', 'fatal', 'final', 'interno', 'processual', 'judicial', 'tarefa'] },
    prefix: ['datalimite', 'prazo', 'vencimento']
  },
  looseDate: { exact: ['data'] },
  responsible: { exact: ['responsavel', 'responsavelpelatarefa', 'responsaveldatarefa', 'advogado', 'advogadoresponsavel', 'destinatario'], words: { core: ['responsavel', 'advogado', 'destinatario'], neutral: ['tarefa', 'prazo', 'juridico', 'cliente'] } }
});

/** Palavras de ligação e terminações entre parênteses, como em "Autor(es)", não mudam o dado. */
const CONNECTIVES = new Set(['a', 'as', 'o', 'os', 'e', 'ou', 'de', 'da', 'das', 'do', 'dos', 'em', 'no', 'na', 'para', 'por', 'pelo', 'pela', 'com', 'ate']);
/** Um texto maior que isto é uma frase, e não o título de uma coluna. */
const MAX_COMPOSED_TITLE = 80;
/** Nenhum programa de planilhas passa de 16.384 colunas: daí em diante, só o título inteiro vale. */
const MAX_COMPOSED_COLUMNS = 16_384;
const plainText = title => normalizeBounded(title.slice(0, MAX_COMPOSED_TITLE), 'NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const wordsOf = title => (title.length > MAX_COMPOSED_TITLE ? [] : [...new Set(plainText(title)
  .replace(/\((?:a|as|o|os|s|es)\)/g, '').split(/[^a-z0-9]+/).filter(word => word && !CONNECTIVES.has(word)))]);

/** Complemento que diz que o dado é de outra pessoa: "Telefone da mãe" não é o telefone do contato. */
const SOMEONE_ELSE = /emergencia|recado|mae|pai|conjuge|esposa|marido|filh|responsavel|representante|indica|advers|contrari|advogad|testemunha|reu/;
/** Complemento que diz que a data não é a da tarefa: "Vencimento do contrato", "Prazo prescricional". */
const OTHER_DUE_DATE = /contrat|procurac|cnh|documento|certid|garantia|boleto|parcela|fatura|honorari|pagament|mensalidade|aluguel|apolice|seguro|cartao|prescri|decad/;
/** Número de outro processo, quando a planilha já tem a coluna do próprio número. */
const OTHER_CASE = /origem|origin|principal|relacion|vincul|apens|conex|anterior|dependen|referenc|incident/;

/** Posição do título composto na ordem de preferência: a da palavra menos específica dele. Fora da lista de palavras, -1. */
function wordsRank({ exact, words }, found) {
  const core = words ? found.filter(word => words.core.includes(word)) : [];
  const known = word => words.core.includes(word) || words.neutral.includes(word) || words.every?.includes(word);
  if (!core.length || !found.every(known) || !(words.every || []).every(word => found.includes(word))) return -1;
  return Math.max(...core.map(word => {
    const position = exact.includes(word) ? exact.indexOf(word) : exact.findIndex(title => title.includes(word));
    return position < 0 ? exact.length : position;
  }));
}

/** "Processos" e "Nº de processos" costumam ser a quantidade, e não o número. "Processo(s)" fica no singular. */
const isPluralCase = ({ clean, words }) => (words.length ? words.includes('processos') : clean.includes('processos'));

/**
 * Para cada dado, as colunas da planilha em ordem de preferência. `headers` traz o nome da coluna e o título escrito nela,
 * que é o mesmo em colunas repetidas. `holdsCnj` diz se alguma célula da coluna tem número CNJ. `ownedBy` separa os dados
 * da pessoa da linha dos dados das outras (`columnOwners`).
 */
function resolveColumns(headers, holdsCnj) {
  const columns = headers.map(({ name, title }, index) => {
    const text = title.replace(/(?<![a-z0-9])dt(?![a-z0-9])/gi, 'data');
    return { name, clean: normalizeSpreadsheetKey(text), text: plainText(text), words: index < MAX_COMPOSED_COLUMNS ? wordsOf(text) : [] };
  }).filter(column => column.clean);
  const resolved = Object.fromEntries(Object.entries(COLUMNS).map(([field, rule]) => {
    const { exact, prefix = [] } = rule;
    const whole = columns.filter(({ clean }) => exact.includes(clean)).sort((a, b) => exact.indexOf(a.clean) - exact.indexOf(b.clean));
    // O título composto só passa na frente do título inteiro de um dado menos preciso: "Cliente/Autor" antes de "Contato".
    // Os outros vêm depois, para a linha em que a coluna principal está vazia.
    const limit = whole.length ? exact.indexOf(whole[0].clean) : Infinity;
    const composed = columns.filter(({ clean, words }) => words.length && !exact.includes(clean)).map(column => ({ ...column, rank: wordsRank(rule, column.words) }))
      .filter(({ rank }) => rank >= 0).sort((a, b) => a.rank - b.rank);
    const found = [...composed.filter(({ rank }) => rank < limit), ...whole, ...composed.filter(({ rank }) => rank >= limit)];
    if (found.length) return [field, found.map(({ name }) => name)];
    const excluded = field === 'deadline' ? OTHER_DUE_DATE : SOMEONE_ELSE;
    const accepted = ({ clean, words }) => prefix.some(term => clean.startsWith(term) && !excluded.test(clean.slice(term.length))) && !(PERSONAL_FIELDS.includes(field) && isDataOfAnother(words));
    return [field, columns.filter(accepted).map(({ name }) => name)];
  }));
  const plural = new Set(columns.filter(isPluralCase).map(({ name }) => name));
  resolved.processNumber = resolved.processNumber.filter(name => !plural.has(name) || holdsCnj(name));
  const hasOwnNumber = resolved.processNumber.length > 0 || resolved.anyNumber.length > 0;
  // Qualquer outro título que fale em processo, autos ou CNJ: só vale quando o conteúdo é um número CNJ.
  resolved.anyCase = columns.filter(({ name, clean }) => /processo|autos|cnj/.test(clean) && !resolved.processNumber.includes(name) && !(hasOwnNumber && OTHER_CASE.test(clean)))
    .sort((a, b) => OTHER_CASE.test(a.clean) - OTHER_CASE.test(b.clean)).map(({ name }) => name);
  // "Telefone do cuidador", sem outra coluna de telefone: é lido, e a revisão pede para conferir de quem é.
  const ofUnknown = new Set(columns.filter(({ name, text }) => PERSONAL_FIELDS.some(field => resolved[field].includes(name)) && isDataOfUnknown(text)).map(({ name }) => name));
  return { columns: resolved, plural, ofUnknown, ownedBy: columnOwners(columns, resolved) };
}

/** O separador do arquivo é o do primeiro registro que tem algum, sem contar o que está entre aspas. */
function csvDelimiter(content) {
  let inQuotes = false;
  let cellStart = true;
  const seen = new Set();
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"' && content[i + 1] === '"') i += 1;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"' && cellStart) inQuotes = true;
    else if (ch === ';' || ch === '\t' || ch === ',') seen.add(ch);
    else if (ch === '\n' && seen.size) break;
    cellStart = ch === ';' || ch === '\t' || ch === ',' || ch === '\n' || (cellStart && /\s/.test(ch));
  }
  return seen.has(';') ? ';' : seen.has('\t') ? '\t' : ',';
}

/**
 * Separa o CSV inteiro de uma vez, porque um campo entre aspas pode ter quebra de linha e separador. Com uma aspa que
 * nunca fecha, o resto do arquivo caberia em um só campo: aí cada linha volta a ser lida sozinha.
 */
function readCsv(content, delimiter, { multiline = true } = {}) {
  const rows = [];
  let cells = [];
  let current = '';
  let inQuotes = false;
  let quoted = false;
  let total = 0;
  const endCell = () => {
    cells.push(sanitizeString(current).trim());
    current = '';
    quoted = false;
    total += 1;
    // Conferido durante a leitura: um texto só de separadores viraria milhões de células.
    if (total > SPREADSHEET_LIMITS.cells * 2) throw spreadsheetLimitError(SPREADSHEET_LIMITS.cells, 'células');
  };
  const endRow = () => {
    const blank = cells.length === 0 && !quoted && !current.trim();
    if (!blank) {
      endCell();
      rows.push(cells);
      if (rows.length > SPREADSHEET_LIMITS.rows) throw spreadsheetLimitError(SPREADSHEET_LIMITS.rows, 'linhas');
    }
    cells = [];
    current = '';
  };
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuotes && (multiline || ch !== '\n')) {
      if (ch !== '"') current += ch;
      else if (content[i + 1] === '"') {
        current += '"';
        i += 1;
      } else inQuotes = false;
    } else if (ch === '"' && !quoted && current.trim() === '') {
      inQuotes = true;
      quoted = true;
      current = '';
    } else if (ch === delimiter) endCell();
    else if (ch === '\n') {
      inQuotes = false;
      endRow();
    } else current += ch;
  }
  if (inQuotes && multiline) return readCsv(content, delimiter, { multiline: false });
  endRow();
  return rows;
}

const CNJ_NUMBER_PATTERN = '\\d{7}-\\d{2}\\.\\d{4}\\.\\d\\.\\d{2}\\.\\d{4}';
const CNJ_NUMBER = new RegExp(`(?<!\\d)${CNJ_NUMBER_PATTERN}(?!\\d)`);
const EVERY_CNJ = new RegExp(`(?<!\\d)${CNJ_NUMBER_PATTERN}(?!\\d)`, 'g');
const MALFORMED_CNJ = /\d*-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/;

/** O número de processo escrito na célula, com ou sem pontuação, ou texto vazio. */
function cnjIn(value) {
  const punctuated = value.match(CNJ_NUMBER)?.[0];
  if (punctuated) return punctuated;
  return /^\d{20}$/.test(value.replace(/[\s.-]/g, '')) ? value.trim() : '';
}

/** O número, quando a célula só tem ele e, se houver, o código da unidade entre parênteses. Número citado em um texto não conta. */
function wholeCnj(value) {
  const bare = value.replace(/\s*\([^)]*\)\s*$/, '').trim();
  return cnjIn(bare) === bare ? bare : '';
}

/** A célula só diz que o dado não existe: deixá-la de fora não é perda. */
const EMPTY_ANSWER = /^(?:nao (?:informad[oa]|possui|tem|ha|consta|se aplica)|sem (?:processo|numero|cpf|cnpj|documento|telefone|e-?mail|prazo|data)|nenhuma?|n\/?[ad])\.?$/;
function saysSomething(value) {
  const text = comparableName(String(value ?? '').slice(0, 60));
  return /[a-z0-9]/.test(text) && !EMPTY_ANSWER.test(text);
}

const brazilianDate = iso => iso.split('-').reverse().join('/');

const digest = (...parts) => createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);

/**
 * Um contato por pessoa. O documento identifica; sem ele, o nome não basta: só se reúne a linha que repete o mesmo nome
 * sem nenhum dado diferente (o mesmo cliente em vários processos). Devolve também o que a pessoa precisa conferir.
 */
function uniqueContacts(entries) {
  const kept = [];
  const byDocument = new Map();
  const withoutDocument = new Map();
  const namesOf = new Map();
  let repeated = 0;
  let divergent = 0;
  const complete = (contact, from) => {
    for (const field of ['mobile', 'email', 'city', 'state', 'profession']) contact[field] ||= from[field];
  };
  for (const { contact, city: ownCity } of entries) {
    const name = comparableName(contact.name);
    const document = normalizeContactDocument(contact.document);
    if (document) {
      const facts = [contact.mobile.replace(/\D/g, ''), contact.email.toLowerCase(), comparableName(ownCity)];
      const known = byDocument.get(document);
      if (known) {
        if (facts.some((fact, index) => fact && known.facts[index] && fact !== known.facts[index])) divergent += 1;
        known.facts = known.facts.map((fact, index) => fact || facts[index]);
        complete(known.contact, contact);
        continue;
      }
      byDocument.set(document, { contact, facts });
    } else {
      const facts = { phone: contact.mobile.replace(/\D/g, ''), email: contact.email.toLowerCase(), city: comparableName(ownCity) };
      if (!withoutDocument.has(name)) withoutDocument.set(name, { items: [], found: new Map() });
      const { items, found } = withoutDocument.get(name);
      const blank = item => !item.phone && !item.email && !item.city;
      const agrees = item => Object.keys(facts).every(key => !item[key] || !facts[key] || item[key] === facts[key]);
      const keys = [facts.phone && `phone:${facts.phone}`, facts.email && `email:${facts.email}`, `all:${facts.phone}|${facts.email}|${facts.city}`].filter(Boolean);
      const same = keys.map(key => found.get(key)).find(item => item && agrees(item))
        || (items.length === 1 && (blank(items[0]) || blank(facts)) ? items[0] : null);
      const item = same || { ...facts, contact };
      for (const key of keys) if (!found.has(key)) found.set(key, item);
      if (same) {
        for (const key of Object.keys(facts)) item[key] ||= facts[key];
        complete(item.contact, contact);
        repeated += 1;
        continue;
      }
      items.push(item);
    }
    kept.push(contact);
    namesOf.set(name, (namesOf.get(name) || 0) + 1);
  }
  const notices = [];
  // Um documento só pode ser de uma pessoa: o contato é um, e quem importa confere se o documento está certo.
  const shared = namesSharingDocument(entries.map(({ contact }) => contact), comparableName);
  if (shared.length) notices.push(sharedDocumentNotice(shared));
  if (divergent) notices.push(`${contar(divergent, 'linha repete', 'linhas repetem')} o CPF ou CNPJ de outra, com telefone, e-mail ou cidade diferente. Vale o que aparece primeiro na planilha.`);
  const homonyms = [...namesOf].filter(([name, count]) => count > 1 && withoutDocument.has(name)).length;
  if (homonyms) notices.push(`${contar(homonyms, 'nome aparece', 'nomes aparecem')} em mais de um contato, e nem todos têm CPF ou CNPJ. Eles serão importados separados: confira se são pessoas diferentes.`);
  if (repeated) notices.push(`${contar(repeated, 'linha repete', 'linhas repetem')} o nome de um contato sem CPF ou CNPJ e sem outro dado que o diferencie. Cada nome repetido será importado uma vez: se forem pessoas diferentes, informe o documento.`);
  return { contacts: kept, notices };
}

/** `filename` já chega sem caminho nem caracteres inválidos (ver `readImportedSpreadsheet`). */
export async function parseUploadedSpreadsheet(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Dados de planilha inválidos.'), { statusCode: 400 });
  }
  const { filename = '', base64 = '', content = '' } = input;
  if (base64 !== undefined && base64 !== null && base64 !== '' && typeof base64 !== 'string') {
    throw Object.assign(new Error('O campo base64 da planilha deve ser uma string.'), { statusCode: 400 });
  }
  if (content !== undefined && content !== null && content !== '' && typeof content !== 'string') {
    throw Object.assign(new Error('O campo content da planilha deve ser uma string.'), { statusCode: 400 });
  }
  let matrix = [];
  if (base64) {
    const decoded = decodeSpreadsheetBase64(base64);
    try {
      const lida = readFirstSheet(decoded, { filename, requireZipForXlsx: true, readOptions: { cellDates: false } });
      if (!lida) throw Object.assign(new Error('A planilha está vazia.'), { statusCode: 400 });
      matrix = lida.matrix;
    } catch (err) {
      if (err?.statusCode) throw err;
      // A biblioteca responde em inglês, ou sem texto nenhum: a mensagem dela não serve para a pessoa.
      throw refuseSpreadsheet('Não foi possível ler a planilha, porque o conteúdo está incompleto ou fora do formato. Abra-a no programa de planilhas, salve como XLSX e envie de novo.', 'SPREADSHEET_MALFORMED');
    }
  } else if (content) {
    const text = content.replace(/\r\n?/g, '\n');
    if (!text.trim()) throw Object.assign(new Error('Arquivo de texto vazio.'), { statusCode: 400 });
    matrix = readCsv(text, csvDelimiter(text));
  } else {
    throw Object.assign(new Error('Nenhum dado de planilha enviado.'), { statusCode: 400 });
  }

  matrix = matrix.map(row => (Array.isArray(row)
    ? row.map(cell => (typeof cell === 'string' ? sanitizeString(cell) : cell))
    : row));

  if (!matrix.length) throw Object.assign(new Error('A planilha não contém dados legíveis.'), { statusCode: 400 });
  if (matrix.length > SPREADSHEET_LIMITS.rows) {
    throw spreadsheetLimitError(SPREADSHEET_LIMITS.rows, 'linhas');
  }
  const totalCells = matrix.reduce((total, row) => total + (Array.isArray(row) ? row.length : 0), 0);
  if (totalCells > SPREADSHEET_LIMITS.cells) {
    throw spreadsheetLimitError(SPREADSHEET_LIMITS.cells, 'células');
  }

  const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const headerRowIndex = findHeaderRow(matrix);
  const rawHeaders = (matrix[headerRowIndex] || []).map(c => sanitizeString(String(c || '')).trim());
  const headers = [];
  const taken = new Set();
  const copies = new Map();
  const titleOf = new Map();
  for (const [i, h] of rawHeaders.entries()) {
    const title = h || `Coluna_${i + 1}`;
    // Duas colunas com o mesmo título: a segunda não pode apagar a primeira sem ninguém saber.
    let cleaned = title;
    for (let copy = copies.get(title) || 2; taken.has(cleaned); copy += 1) {
      cleaned = `${title} (${copy})`;
      copies.set(title, copy + 1);
    }
    taken.add(cleaned);
    titleOf.set(cleaned, title);
    headers.push(FORBIDDEN_HEADER_KEYS.has(cleaned.toLowerCase()) ? '' : cleaned);
  }

  const rows = [];
  for (let r = headerRowIndex + 1; r < matrix.length; r++) {
    const rowArray = matrix[r];
    if (!rowArray || !rowArray.some(c => c !== null && c !== undefined && String(c).trim() !== '')) continue;
    const rowObj = Object.create(null);
    headers.forEach((h, idx) => {
      if (!h) return;
      const cell = rowArray[idx] ?? '';
      rowObj[h] = typeof cell === 'string' ? sanitizeString(cell) : cell;
    });
    rows.push(rowObj);
  }

  const contacts = [];
  const processes = [];
  const tasks = [];

  // Toda linha tem as mesmas colunas, então a procura pelo cabeçalho é feita uma vez.
  const named = headers.filter(Boolean);
  const { columns, plural, ofUnknown, ownedBy } = resolveColumns(named.map(name => ({ name, title: titleOf.get(name) })),
    name => rows.some(row => Boolean(cnjIn(String(row[name] ?? '').trim()))));
  // Texto arbitrário sem tabela (uma única linha sem nenhuma coluna reconhecida e
  // sem linhas de dados) não é planilha vazia legítima: recusa com 400.
  const hasKnownColumns = Object.values(columns).some(list => list.length > 0);
  if (rows.length === 0 && !hasKnownColumns) {
    throw refuseSpreadsheet('O arquivo não tem nenhuma tabela para ler. Se ele abre no programa de planilhas, salve como XLSX e envie de novo.', 'SPREADSHEET_MALFORMED');
  }
  const listsCases = columns.processNumber.length > 0 || columns.taskTitle.length > 0;
  const listsPeople = ['document', 'mobile', 'email', 'personName'].some(field => columns[field].length > 0);
  const listsTasks = columns.deadline.length > 0 && !listsPeople;
  const listsTitles = columns.taskTitle.length > 0 || (listsTasks && columns.looseTaskTitle.length > 0);
  const usedColumns = new Set();
  /** O que se perde linha a linha: a coluna que serviu a uma linha pode ter dados que ficaram de fora em outra. */
  const lostRows = new Map();
  let unreadDeadlines = 0;
  let deadlinesWithoutTask = 0;
  let divergentDeadlines = 0;
  let divergentExample = '';
  let manyNumbers = 0;
  let malformedNumbers = 0;
  let unusedRows = 0;
  /** Dados lidos de colunas ao lado de outra pessoa, sem outra igual para a pessoa da linha. */
  const besideOther = new Map();
  /** Dados que ficaram de fora por causa de um título que pode ser o nome de alguém, em linha que ficou sem eles. */
  const withheld = new Map();
  /** Dados lidos cujo título fala de alguém que o ATRIUM não conhece. */
  const besideTitle = new Set();
  const nameField = listsCases ? 'caseParty' : 'person';

  for (const row of rows) {
    const settled = new Set();
    const cellsOf = field => columns[field].filter(column => String(row[column] ?? '').trim() !== '');
    /** Primeira célula que `parse` consegue ler, na ordem dos dados pedidos. O registro criado diz depois que a usou. */
    const read = (fields, parse = value => String(value).trim(), cells = cellsOf) => {
      for (const field of fields) {
        for (const column of cells(field)) {
          const value = parse(row[column], column);
          if (value !== '' && value !== null) return { value, column };
        }
      }
      return { value: '', column: '' };
    };
    const settle = columnNames => { for (const column of columnNames) settled.add(column); };
    const use = (...cells) => { for (const { column } of cells) if (column) { usedColumns.add(column); settled.add(column); } };

    let numberCell = read(['processNumber'], (value, column) => {
      const text = String(value).trim();
      const cnj = cnjIn(text);
      if (cnj || plural.has(column)) return cnj;
      return /[1-9]/.test(text) ? text.replace(/\s*\([^)]+\)/, '').trim() : '';
    });
    if (!numberCell.value) numberCell = read(['anyNumber'], value => cnjIn(String(value).trim()));
    if (!numberCell.value) numberCell = read(['anyCase'], value => wholeCnj(String(value).trim()));
    const procNumber = numberCell.value;
    if (procNumber && !cnjIn(procNumber) && MALFORMED_CNJ.test(String(row[numberCell.column] ?? procNumber))) malformedNumbers += 1;
    if (procNumber && new Set(String(row[numberCell.column]).match(EVERY_CNJ)).size > 1) manyNumbers += 1;
    const unitCode = procNumber ? String(row[numberCell.column]).match(/\(([^)]+)\)/)?.[1] || '' : '';

    const authorCell = read([nameField]);
    const author = authorCell.value;
    // Documento, telefone, e-mail e cidade só saem das colunas de quem dá nome ao registro.
    const [preferredName] = columns[nameField];
    const owned = ownedBy(authorCell.column || preferredName, preferredName);
    const ownCells = field => owned[field].filter(column => String(row[column] ?? '').trim() !== '');
    const defendantCell = read(['defendant']);
    const defendant = defendantCell.value;
    const courtCell = read(['court']);
    const court = courtCell.value;
    const cityCell = read(['city'], undefined, ownCells);
    const city = cityCell.value;
    const locality = court || city;
    const classCell = read(['actionClass']);
    const classe = classCell.value;
    const subjectCell = read(['subject']);
    const subject = subjectCell.value;
    const eventCell = read(['lastEvent']);
    const eventDateCell = read(['lastEventDate'], excelSerialToIsoDate);
    const registeredCell = read(['registeredAt'], excelSerialToIsoDate);
    const distribDate = registeredCell.value;
    const causeCell = read(['causeValue'], parseSpreadsheetNumber);
    const causeValue = causeCell.column ? causeCell.value : null;
    const documentCell = read(['document'], value => (isFillerDocument(value) ? '' : String(value).trim()), ownCells);
    settle(cellsOf('document').filter(column => isFillerDocument(row[column])));
    const mobileCell = read(['mobile'], undefined, ownCells);
    const emailCell = read(['email'], undefined, ownCells);
    const stateCell = read(['state'], contactShortText, ownCells);
    const state = stateCell.value;
    const professionCell = read(['profession'], contactShortText, ownCells);
    const profession = professionCell.value;
    const feeTypeCell = read(['feeType']);
    const feeType = feeTypeCell.value;
    const feePctCell = read(['feePercentage'], value => { const pct = parseSpreadsheetNumber(value); return pct !== null && pct <= 100 ? pct : null; });
    const feePct = feePctCell.column ? feePctCell.value : null;
    const taskCell = read(['taskTitle', ...(listsTasks ? ['looseTaskTitle'] : [])]);
    const taskTitle = taskCell.value;
    const deadlineCells = cellsOf('deadline').map(column => ({ column, value: excelSerialToIsoDate(row[column]) }));
    const writtenDeadline = deadlineCells.length > 0;
    const deadlineCell = read([writtenDeadline ? 'deadline' : 'looseDate'], excelSerialToIsoDate);
    const deadline = deadlineCell.value;
    const responsibleCell = read(['responsible']);

    // Cidade, etapa, fase e assunto também existem em cadastro de pessoas: sem número, só os dados próprios de um processo o criam.
    const isCase = Boolean(procNumber || (author && (defendant || (classe && court) || (columns.processNumber.length > 0 && (classe || causeValue !== null)))));
    if (isCase) {
      processes.push({
        // Sem número CNJ, nada mais identifica o processo: o identificador vem do conteúdo, para o mesmo arquivo não duplicar.
        id: cnjIn(procNumber) ? `proc-${randomBytes(6).toString('hex')}` : `proc-import-${digest(procNumber, ...(procNumber ? [] : [author, defendant, locality, classe, subject, distribDate]))}`,
        number: procNumber,
        client: author,
        opposingParty: defendant,
        court: locality ? (locality.toLowerCase().startsWith('tj') || locality.toLowerCase().startsWith('trf') ? locality : `TJRS · ${locality}`) : 'eproc',
        caseFolder: unitCode,
        actionType: [classe, subject].filter(Boolean).join(' · ') || 'Processo Judicial',
        stage: 'Em andamento',
        feeType: feeType ? normalizeSpreadsheetFeeType(feeType) : feePct !== null ? 'exito' : '',
        feePercentage: feePct === null ? '' : feePct,
        economicValue: causeValue === null ? '' : causeValue,
        feeStatus: (feeType || feePct !== null) ? 'pendente' : '',
        registeredAt: distribDate || todayIsoInSaoPaulo(),
        lastMovement: eventCell.value || 'Importado do eproc',
        lastMovementAt: eventDateCell.value || todayIsoInSaoPaulo(),
        monitoring: 'active',
        source: filename.toLowerCase().includes('eproc') || filename.toLowerCase().includes('relatorio') ? 'eproc TJRS' : 'Planilha'
      });
      use(numberCell, authorCell, defendantCell, court ? courtCell : cityCell, classCell, subjectCell, eventCell, eventDateCell, registeredCell, causeCell, feePctCell);
      if (normalizeSpreadsheetFeeType(feeType)) use(feeTypeCell);
    }

    if (author) {
      use(authorCell, documentCell, mobileCell, emailCell, city ? cityCell : courtCell, stateCell, professionCell, registeredCell);
      for (const [field, { column }] of [['document', documentCell], ['mobile', mobileCell], ['email', emailCell], ['city', cityCell], ['state', stateCell], ['profession', professionCell]]) {
        if (owned.doubtful.has(column)) besideOther.set(column, owned.doubtful.get(column));
        else if (ofUnknown.has(column)) besideTitle.add(column);
        if (!column) for (const name of cellsOf(field)) if (owned.withheld.has(name) && saysSomething(row[name])) withheld.set(name, owned.withheld.get(name));
      }
      contacts.push({ city, contact: {
        id: `contact-${randomBytes(6).toString('hex')}`,
        name: author,
        document: documentCell.value,
        mobile: mobileCell.value,
        email: emailCell.value,
        city: city || court,
        ...(state ? { state } : {}),
        ...(profession ? { profession } : {}),
        origin: filename.toLowerCase().includes('eproc') || filename.toLowerCase().includes('relatorio') ? 'eproc TJRS' : 'Planilha',
        registeredAt: distribDate || todayIsoInSaoPaulo()
      } });
    }

    if (taskTitle) {
      use(taskCell, authorCell, numberCell, deadlineCell, responsibleCell);
      if (writtenDeadline && !deadline) {
        unreadDeadlines += 1;
        use(...deadlineCells);
      }
      // A mesma data repetida em outra coluna não é perda; uma data diferente é, e a pessoa decide qual vale.
      use(...deadlineCells.filter(({ value }) => value && value === deadline));
      const others = deadlineCells.filter(({ value }) => value && value !== deadline);
      if (others.length) {
        divergentDeadlines += 1;
        divergentExample ||= `em “${taskTitle.slice(0, 60)}”, vale ${brazilianDate(deadline)}, de “${deadlineCell.column.slice(0, 40)}”, e não ${brazilianDate(others[0].value)}, de “${others[0].column.slice(0, 40)}”`;
        settle(others.map(({ column }) => column));
      }
      tasks.push({
        id: `task-import-${digest(filename, procNumber, taskTitle, deadline)}`,
        externalId: `task-import-${digest(filename, procNumber, taskTitle, deadline)}`,
        title: taskTitle,
        description: `Importado de planilha: ${filename || 'lote'}`,
        client: author || '',
        process: procNumber || '',
        deadline,
        priority: 'normal',
        status: 'triagem',
        responsible: responsibleCell.value || 'Advogado',
        source: 'Planilha',
        createdAt: new Date().toISOString()
      });
    } else if (writtenDeadline && listsTitles && (isCase || author)) {
      deadlinesWithoutTask += 1;
      settle(deadlineCells.map(({ column }) => column));
    }

    const lost = named.filter(name => !settled.has(name) && saysSomething(row[name]));
    if (isCase || author || taskTitle) for (const name of lost) lostRows.set(name, (lostRows.get(name) || 0) + 1);
    else if (lost.length) unusedRows += 1;
  }

  const people = uniqueContacts(contacts);
  const notices = [...people.notices];
  if (unreadDeadlines) notices.push(`${contar(unreadDeadlines, 'tarefa tem', 'tarefas têm')} na coluna de prazo um texto que não é uma data válida. Ela${unreadDeadlines === 1 ? ' será importada' : 's serão importadas'} sem prazo: corrija a planilha ou informe a data depois.`);
  if (divergentDeadlines) notices.push(`${contar(divergentDeadlines, 'tarefa tem', 'tarefas têm')} datas diferentes em mais de uma coluna de prazo, e só uma será importada. Por exemplo, ${divergentExample}. Confira antes de importar.`);
  if (deadlinesWithoutTask) notices.push(`${contar(deadlinesWithoutTask, 'linha tem', 'linhas têm')} prazo sem o título da tarefa, e ${deadlinesWithoutTask === 1 ? 'esse prazo não será importado' : 'esses prazos não serão importados'}. Informe a tarefa na planilha e envie de novo.`);
  if (manyNumbers) notices.push(`${contar(manyNumbers, 'linha tem', 'linhas têm')} mais de um número de processo na mesma célula, e só o primeiro será importado. Use uma linha para cada processo.`);
  if (malformedNumbers) notices.push(`${contar(malformedNumbers, 'linha tem', 'linhas têm')} número de processo em formato CNJ inválido. O número será mantido como informado na planilha, sem correção; confira e corrija antes de importar.`);
  const placed = found => `${[...found].slice(0, 12).map(([name, { title, before }]) => `“${name.slice(0, 80)}”, ${before ? 'antes' : 'depois'} de “${title.slice(0, 80)}”`).join('; ')}${found.size > 12 ? ` e mais ${found.size - 12}` : ''}`;
  if (besideOther.size) {
    const onlyDefendants = [...besideOther.values()].every(({ title, before }) => !before && columns.defendant.includes(title));
    notices.push(onlyDefendants
      ? `Há dados que vêm logo depois da coluna da parte contrária e serão importados como sendo do cliente: ${placed(besideOther)}. Se forem da parte contrária, retire essas colunas da planilha e envie de novo.`
      : `Há dados ao lado da coluna da parte contrária ou de outra pessoa que serão importados como sendo do cliente: ${placed(besideOther)}. Se forem da outra pessoa, retire essas colunas da planilha e envie de novo.`);
  }
  if (besideTitle.size) notices.push(`Há dados que serão importados como sendo do cliente, mas o título da coluna pode indicar outra pessoa: ${[...besideTitle].slice(0, 12).map(name => `“${name.slice(0, 80)}”`).join(', ')}${besideTitle.size > 12 ? ` e mais ${besideTitle.size - 12}` : ''}. Se forem dela, retire essas colunas da planilha e envie de novo.`);
  if (withheld.size) notices.push(`Há dados que não serão importados, porque vêm ao lado de uma coluna que pode ser o nome de outra pessoa: ${placed(withheld)}. Se forem do cliente, ponha essas colunas logo depois do nome dele e envie de novo.`);
  const partial = [...lostRows].filter(([name]) => usedColumns.has(name));
  if (partial.length) {
    const listed = partial.slice(0, 12).map(([name, count]) => `“${name.slice(0, 80)}” (${contar(count, 'linha', 'linhas')})`).join(', ');
    notices.push(`Em parte das linhas, há dados que não serão importados: ${listed}${partial.length > 12 ? ` e mais ${partial.length - 12}` : ''}. Confira essas linhas na planilha.`);
  }
  const identified = listsTitles || ['person', 'caseParty', 'processNumber'].some(field => columns[field].length > 0);
  if (unusedRows && identified) {
    notices.push(`${contar(unusedRows, 'linha tem dados, mas não gerou', 'linhas têm dados, mas não geraram')} nenhum registro, porque falta o nome, o número do processo ou o título da tarefa. Complete a planilha e envie de novo.`);
  } else if (rows.length && !people.contacts.length && !processes.length && !tasks.length) {
    notices.push('Nenhuma linha pôde ser importada, porque faltam as colunas que identificam os registros. Para contatos, use “Nome”, “Nome completo” ou “Razão social”; para processos, “Número do processo”; para tarefas, “Título da tarefa”.');
  }

  return {
    filename,
    totalRows: rows.length,
    preview: rows.slice(0, 8),
    contacts: people.contacts,
    processes,
    tasks,
    notices,
    // Colunas que ficaram de fora com orientação própria em `notices`: a revisão não as repete no aviso geral.
    withheldColumns: [...withheld.keys()].map(name => name.slice(0, 80)),
    // Coluna com dados que não foram para nenhum registro: a revisão mostra, para nada se perder sem a pessoa saber.
    unusedColumns: headers.filter(name => name && !usedColumns.has(name) && rows.some(row => String(row[name] ?? '').trim() !== '')).map(name => name.slice(0, 80))
  };
}
