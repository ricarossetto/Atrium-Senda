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
  let bestRow = 0;
  let maxMatches = 0;
  for (let i = 0; i < Math.min(10, matrix.length); i++) {
    const row = matrix[i];
    if (!Array.isArray(row)) continue;
    const rowLower = row.map(c => String(c || '').toLowerCase().trim());
    if (rowLower[0] && rowLower[0].startsWith('relatório')) continue;
    const matches = rowLower.filter(cell => known.some(k => cell === k || (cell.length > 3 && k.includes(cell)) || (k.length > 3 && cell.includes(k)))).length;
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
    const lines = content.split(/\r?\n/).filter(line => line.trim());
    if (!lines.length) throw Object.assign(new Error('Arquivo de texto vazio.'), { statusCode: 400 });
    const delimiter = lines[0].includes(';') ? ';' : lines[0].includes('\t') ? '\t' : ',';
    const splitCsvLineRfc4180 = (line, sep) => {
      const cells = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (inQuotes) {
          if (ch === '"') {
            if (line[i + 1] === '"') {
              current += '"';
              i += 1;
            } else {
              inQuotes = false;
            }
          } else {
            current += ch;
          }
        } else if (ch === '"' && current.trim() === '') {
          inQuotes = true;
          current = '';
        } else if (ch === sep) {
          cells.push(sanitizeString(current).trim());
          current = '';
        } else {
          current += ch;
        }
      }
      cells.push(sanitizeString(current).trim());
      return cells;
    };
    // Conferido antes de separar: um texto só de separadores viraria milhões de células.
    if (lines.length > SPREADSHEET_LIMITS.rows) throw spreadsheetLimitError(SPREADSHEET_LIMITS.rows, 'linhas');
    if (content.split(delimiter).length + lines.length > SPREADSHEET_LIMITS.cells * 2) throw spreadsheetLimitError(SPREADSHEET_LIMITS.cells, 'células');
    matrix = lines.map(line => splitCsvLineRfc4180(line, delimiter));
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

  // Toda linha tem as mesmas colunas, então a procura pelo cabeçalho é feita uma vez por nome.
  const columns = Object.keys(rows[0] || {}).map(key => [key, normalizeSpreadsheetKey(key)]);
  const columnByName = new Map();
  const findColumn = name => {
    if (!columnByName.has(name)) {
      const cleanName = normalizeSpreadsheetKey(name);
      columnByName.set(name, columns.find(([, clean]) => clean === cleanName || (cleanName.length > 4 && clean.includes(cleanName)))?.[0]);
    }
    return columnByName.get(name);
  };

  for (const row of rows) {
    const getVal = (...keys) => {
      for (const k of keys) {
        const foundKey = findColumn(k);
        if (foundKey && row[foundKey] !== undefined && row[foundKey] !== null && String(row[foundKey]).trim() !== '') {
          return row[foundKey];
        }
      }
      return '';
    };

    const rawProc = String(getVal('numeroprocesso', 'processo', 'cnj', 'numero', 'protocolo') || '').trim();
    const procNumberMatch = rawProc.match(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/);
    const procNumber = procNumberMatch ? procNumberMatch[0] : rawProc.replace(/\s*\([^)]+\)/, '').trim();
    const unitCode = rawProc.match(/\(([^)]+)\)/)?.[1] || '';

    const author = String(getVal('autoresprincipais', 'autor', 'cliente', 'nome', 'nomedocliente', 'contato') || '').trim();
    const defendant = String(getVal('reus', 'reu', 'reupassivo', 'reclamada') || '').trim();
    const locality = String(getVal('localidadejudicial', 'comarca', 'tribunal', 'orgao', 'vara', 'cidade') || '').trim();
    const classe = String(getVal('classe', 'classejudicial', 'acao', 'tipodeacao') || '').trim();
    const subject = String(getVal('assunto', 'materia') || '').trim();
    const lastEvent = String(getVal('ultimoevento', 'ultimoandamento', 'andamento', 'fase', 'etapa') || '').trim();
    const lastEventDate = excelSerialToIsoDate(getVal('datahora', 'dataultimoevento', 'dataandamento') || '');
    const distribDate = excelSerialToIsoDate(getVal('datadistribuicaodoprocesso', 'datadistribuicao', 'datadecadastro', 'cadastro') || '');
    const causeValRaw = getVal('valordacausa', 'valor', 'honorariosvalor');
    const rawCauseValue = parseSpreadsheetNumber(causeValRaw);
    const causeValue = rawCauseValue !== null && rawCauseValue >= 0 ? rawCauseValue : null;
    const doc = String(getVal('cpfcnpj', 'cpf', 'cnpj', 'documento') || '').trim();
    const mobile = String(getVal('celular', 'telefone', 'whatsapp', 'fone') || '').trim();
    const email = String(getVal('email', 'correioeletronico') || '').trim();
    const feeType = String(getVal('honorarios', 'tipodehonorarios', 'contrato') || '').trim();
    const feePctRaw = getVal('percentual', 'porcentagem', 'exito');
    const rawFeePct = parseSpreadsheetNumber(feePctRaw);
    const feePct = rawFeePct !== null && rawFeePct >= 0 && rawFeePct <= 100 ? rawFeePct : null;
    const taskTitle = String(getVal('tarefa', 'compromisso', 'titulo', 'prazo', 'atividade') || '').trim();
    const deadline = excelSerialToIsoDate(getVal('datalimite', 'vencimento', 'prazo', 'data') || '');
    const responsible = String(getVal('responsavel', 'destinatario', 'advogado') || '').trim();

    if (procNumber || (author && (locality || classe || subject || lastEvent))) {
      processes.push({
        id: `proc-${randomBytes(6).toString('hex')}`,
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
      contacts.push({
        id: `contact-${randomBytes(6).toString('hex')}`,
        name: author,
        document: doc,
        mobile,
        email,
        city: locality,
        origin: filename.toLowerCase().includes('eproc') || filename.toLowerCase().includes('relatorio') ? 'eproc TJRS' : 'Planilha',
        registeredAt: distribDate || todayIsoInSaoPaulo()
      });
    }

    if (taskTitle) {
      tasks.push({
        id: `task-import-${createHash('sha256').update(`${filename}|${procNumber}|${taskTitle}|${deadline}`).digest('hex').slice(0, 16)}`,
        externalId: `task-import-${createHash('sha256').update(`${filename}|${procNumber}|${taskTitle}|${deadline}`).digest('hex').slice(0, 16)}`,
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

  // Deduplicar contatos por nome
  const uniqueContacts = [...new Map(contacts.map(c => [c.name.toUpperCase(), c])).values()];

  return {
    filename,
    totalRows: rows.length,
    preview: rows.slice(0, 8),
    contacts: uniqueContacts,
    processes,
    tasks
  };
}
