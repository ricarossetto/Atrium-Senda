/**
 * Lê a planilha enviada em Importar dados e a separa em contatos, processos e tarefas para conferência.
 * Nada é gravado aqui: a pessoa revisa o resultado e confirma na tela.
 */
import { createHash, randomBytes } from 'node:crypto';
import { todayIsoInSaoPaulo } from './core/strict-date.mjs';
import { SPREADSHEET_LIMITS, refuseSpreadsheet } from './spreadsheet-guard.mjs';
import { readFirstSheet } from './spreadsheet-matrix.mjs';
import { sanitizeString } from './state-sanitize.mjs';
import { normalizeBounded } from './bounded-normalize.mjs';
import { normalizeContactDocument } from '../js/core/contact-identity.js';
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
    const m = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) return validIsoCalendarDate(Number(m[3]), Number(m[2]), Number(m[1]));
    const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return validIsoCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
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

/**
 * Títulos aceitos por dado, já sem acento, espaço nem pontuação. `exact` é o título inteiro, na ordem de preferência.
 * `prefix` aceita complemento depois do termo ("Telefone principal"), só quando nenhum título inteiro existe. Palavra
 * que serve a outros dados ("cliente", "contato", "número", "título") nunca entra em `prefix`: "Tipo de cliente" e
 * "Contato de emergência" trocariam o nome da pessoa.
 */
const COLUMNS = Object.freeze({
  processNumber: { exact: ['numeroprocesso', 'numerodoprocesso', 'ndoprocesso', 'nprocesso', 'processo', 'processos', 'processojudicial', 'numerodoprocessojudicial', 'cnj', 'numerocnj', 'numerounico', 'processocnj', 'autos', 'numerodosautos'], prefix: ['numeroprocesso', 'numerodoprocesso', 'numerocnj'] },
  // Também é número de endereço, de cadastro ou de protocolo: só vale quando o conteúdo é um número de processo.
  anyNumber: { exact: ['numero', 'n', 'protocolo'] },
  caseParty: { exact: ['autoresprincipais', 'autor', 'autores', 'autoresclientes', 'parteautora', 'nomedocliente', 'nomecompletodocliente', 'cliente', 'clientes', 'nomecompleto', 'nome', 'razaosocial', 'nomerazaosocial', 'nomeourazaosocial', 'nomedocontato', 'contato', 'nomefantasia'], prefix: ['autoresprincipais', 'nomedocliente'] },
  person: { exact: ['autoresprincipais', 'autor', 'autores', 'autoresclientes', 'parteautora', 'nomedocliente', 'nomecompletodocliente', 'nomecompleto', 'nome', 'razaosocial', 'nomerazaosocial', 'nomeourazaosocial', 'razaosocialnome', 'nomedocontato', 'cliente', 'clientes', 'contato', 'nomefantasia'], prefix: ['autoresprincipais', 'nomedocliente'] },
  personName: { exact: ['nome', 'nomecompleto', 'razaosocial', 'nomerazaosocial', 'nomeourazaosocial', 'razaosocialnome'] },
  defendant: { exact: ['reus', 'reu', 'reusprincipais', 'reupassivo', 'partere', 'requerido', 'reclamada', 'reclamado', 'parteadversa', 'partecontraria'], prefix: ['reclamada'] },
  court: { exact: ['localidadejudicial', 'localidade', 'comarca', 'tribunal', 'tribunalcomarca', 'comarcatribunal', 'orgao', 'orgaojulgador', 'vara'], prefix: ['localidadejudicial', 'comarca', 'tribunal', 'orgaojulgador'] },
  city: { exact: ['cidade', 'municipio', 'cidadeuf'] },
  actionClass: { exact: ['classe', 'classejudicial', 'classeprocessual', 'acao', 'tipodeacao', 'tipoacao'], prefix: ['classejudicial', 'tipodeacao'] },
  subject: { exact: ['assunto', 'assuntoprincipal', 'materia'], prefix: ['assunto'] },
  lastEvent: { exact: ['ultimoevento', 'ultimoandamento', 'ultimamovimentacao', 'andamento', 'andamentos', 'fase', 'etapa'], prefix: ['ultimoevento', 'ultimoandamento'] },
  lastEventDate: { exact: ['datahora', 'dataultimoevento', 'datadoultimoevento', 'dataandamento', 'datadoandamento'], prefix: ['datahora'] },
  registeredAt: { exact: ['datadedistribuicaodoprocesso', 'datadistribuicaodoprocesso', 'datadedistribuicao', 'datadistribuicao', 'distribuicao', 'datadecadastro', 'datadocadastro', 'cadastro'], prefix: ['datadedistribuicao', 'datadistribuicao', 'datadecadastro'] },
  causeValue: { exact: ['valordacausa', 'valorcausa', 'valor', 'honorariosvalor', 'valorfixo'], prefix: ['valordacausa'] },
  document: { exact: ['cpfcnpj', 'cnpjcpf', 'cpfoucnpj', 'cpf', 'cnpj', 'cpfdocliente', 'cnpjdocliente', 'documento', 'documentocpf', 'documentocpfcnpj', 'numerododocumento'], prefix: ['cpfcnpj', 'cpfoucnpj'] },
  mobile: { exact: ['celular', 'telefone', 'telefonewhatsapp', 'telefonecelular', 'celularwhatsapp', 'whatsapp', 'fone', 'telefones'], prefix: ['celular', 'telefone', 'whatsapp'] },
  email: { exact: ['email', 'emails', 'correioeletronico', 'emaildocliente', 'emailprincipal'], prefix: ['email'] },
  feeType: { exact: ['honorarios', 'tipodehonorarios', 'tipohonorarios', 'contrato', 'tipodecontrato'], prefix: ['tipodehonorarios'] },
  feePercentage: { exact: ['percentual', 'percentualdeexito', 'percentualexito', 'porcentagem', 'exito'], prefix: ['percentual', 'porcentagem'] },
  taskTitle: { exact: ['titulodatarefa', 'titulotarefa', 'nomedatarefa', 'tarefa', 'tarefas', 'descricaodatarefa', 'titulodocompromisso', 'compromisso'], prefix: ['titulodatarefa'] },
  // "Título" e "Atividade" também são dado pessoal (eleitor, profissão): só valem em lista de tarefas, com data e sem coluna de pessoa.
  looseTaskTitle: { exact: ['titulo', 'atividade'] },
  deadline: { exact: ['datalimite', 'datalimiteprazo', 'prazo', 'vencimento', 'datadevencimento', 'datadoprazo', 'data'], prefix: ['datalimite'] },
  ownDeadline: { exact: ['datalimite', 'datalimiteprazo', 'prazo', 'vencimento', 'datadevencimento', 'datadoprazo'] },
  responsible: { exact: ['responsavel', 'responsavelpelatarefa', 'responsaveldatarefa', 'advogado', 'advogadoresponsavel', 'destinatario'] }
});

/** Complemento que diz que o dado é de outra pessoa: "Telefone da mãe" não é o telefone do contato. */
const SOMEONE_ELSE = /emergencia|recado|mae|pai|conjuge|esposa|marido|filh|responsavel|representante|indica|advers|contrari|advogad|testemunha|reu/;

/** Para cada dado, as colunas da planilha em ordem de preferência. */
function resolveColumns(headers) {
  const columns = headers.map(name => ({ name, clean: normalizeSpreadsheetKey(name) })).filter(column => column.clean);
  const byTitle = new Map();
  for (const column of columns) if (!byTitle.has(column.clean)) byTitle.set(column.clean, column.name);
  return Object.fromEntries(Object.entries(COLUMNS).map(([field, { exact, prefix = [] }]) => {
    const whole = exact.filter(title => byTitle.has(title)).map(title => byTitle.get(title));
    if (whole.length || !prefix.length) return [field, whole];
    return [field, columns.filter(({ clean }) => prefix.some(term => clean.startsWith(term) && !SOMEONE_ELSE.test(clean.slice(term.length)))).map(({ name }) => name)];
  }));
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

const CNJ_NUMBER = /\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/;

/** O número de processo escrito na célula, com ou sem pontuação, ou texto vazio. */
function cnjIn(value) {
  const punctuated = value.match(CNJ_NUMBER)?.[0];
  if (punctuated) return punctuated;
  return /^\d{20}$/.test(value.replace(/[\s.-]/g, '')) ? value.trim() : '';
}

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
  const complete = (contact, from) => {
    for (const field of ['mobile', 'email', 'city']) contact[field] ||= from[field];
  };
  for (const { contact, city: ownCity } of entries) {
    const name = comparableName(contact.name);
    const document = normalizeContactDocument(contact.document);
    if (document) {
      if (byDocument.has(document)) {
        complete(byDocument.get(document), contact);
        continue;
      }
      byDocument.set(document, contact);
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
    try {
      const lida = readFirstSheet(Buffer.from(base64, 'base64'), { filename, requireZipForXlsx: true, readOptions: { cellDates: false } });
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
  const headers = rawHeaders.map((h, i) => {
    const cleaned = h || `Coluna_${i + 1}`;
    return FORBIDDEN_HEADER_KEYS.has(cleaned.toLowerCase()) ? '' : cleaned;
  });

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
  const columns = resolveColumns(Object.keys(rows[0] || {}));
  const listsCases = columns.processNumber.length > 0 || columns.taskTitle.length > 0;
  const listsPeople = ['document', 'mobile', 'email', 'personName'].some(field => columns[field].length > 0);
  const listsTasks = columns.ownDeadline.length > 0 && !listsPeople;

  for (const row of rows) {
    const getVal = (...fields) => {
      for (const field of fields) {
        for (const column of columns[field]) {
          if (row[column] !== undefined && row[column] !== null && String(row[column]).trim() !== '') return row[column];
        }
      }
      return '';
    };

    const rawProc = String(getVal('processNumber') || '').trim();
    const ownNumber = cnjIn(rawProc) || (/\d/.test(rawProc) ? rawProc.replace(/\s*\([^)]+\)/, '').trim() : '');
    const procNumber = ownNumber || cnjIn(String(getVal('anyNumber') || '').trim());
    const unitCode = procNumber ? rawProc.match(/\(([^)]+)\)/)?.[1] || '' : '';

    const author = String(getVal(listsCases ? 'caseParty' : 'person') || '').trim();
    const defendant = String(getVal('defendant') || '').trim();
    const court = String(getVal('court') || '').trim();
    const city = String(getVal('city') || '').trim();
    const locality = court || city;
    const classe = String(getVal('actionClass') || '').trim();
    const subject = String(getVal('subject') || '').trim();
    const lastEvent = String(getVal('lastEvent') || '').trim();
    const lastEventDate = excelSerialToIsoDate(getVal('lastEventDate') || '');
    const distribDate = excelSerialToIsoDate(getVal('registeredAt') || '');
    const causeValRaw = getVal('causeValue');
    const rawCauseValue = parseSpreadsheetNumber(causeValRaw);
    const causeValue = rawCauseValue !== null && rawCauseValue >= 0 ? rawCauseValue : null;
    const doc = String(getVal('document') || '').trim();
    const mobile = String(getVal('mobile') || '').trim();
    const email = String(getVal('email') || '').trim();
    const feeType = String(getVal('feeType') || '').trim();
    const feePctRaw = getVal('feePercentage');
    const rawFeePct = parseSpreadsheetNumber(feePctRaw);
    const feePct = rawFeePct !== null && rawFeePct >= 0 && rawFeePct <= 100 ? rawFeePct : null;
    const taskTitle = String(getVal('taskTitle', ...(listsTasks ? ['looseTaskTitle'] : [])) || '').trim();
    const deadline = excelSerialToIsoDate(getVal('deadline') || '');
    const responsible = String(getVal('responsible') || '').trim();

    // Cidade, etapa, fase e assunto também existem em cadastro de pessoas: sem número, só os dados próprios de um processo o criam.
    if (procNumber || (author && (defendant || (classe && court) || (columns.processNumber.length > 0 && (classe || causeValue !== null))))) {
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
        lastMovement: lastEvent || 'Importado do eproc',
        lastMovementAt: lastEventDate || todayIsoInSaoPaulo(),
        monitoring: 'active',
        source: filename.toLowerCase().includes('eproc') || filename.toLowerCase().includes('relatorio') ? 'eproc TJRS' : 'Planilha'
      });
    }

    if (author) {
      contacts.push({ city, contact: {
        id: `contact-${randomBytes(6).toString('hex')}`,
        name: author,
        document: doc,
        mobile,
        email,
        city: city || court,
        origin: filename.toLowerCase().includes('eproc') || filename.toLowerCase().includes('relatorio') ? 'eproc TJRS' : 'Planilha',
        registeredAt: distribDate || todayIsoInSaoPaulo()
      } });
    }

    if (taskTitle) {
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
        responsible: responsible || 'Advogado',
        source: 'Planilha',
        createdAt: new Date().toISOString()
      });
    }
  }

  const people = uniqueContacts(contacts);
  const notices = [...people.notices];
  if (rows.length && !people.contacts.length && !processes.length && !tasks.length) {
    notices.push('Nenhuma linha pôde ser importada, porque faltam as colunas que identificam os registros. Para contatos, use “Nome”, “Nome completo” ou “Razão social”; para processos, “Número do processo”; para tarefas, “Título da tarefa”.');
  }

  return {
    filename,
    totalRows: rows.length,
    preview: rows.slice(0, 8),
    contacts: people.contacts,
    processes,
    tasks,
    notices
  };
}
