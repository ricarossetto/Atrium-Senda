import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const SPREADSHEET_LIMITS = Object.freeze({
  fileBytes: 15 * 1024 * 1024,
  uncompressedBytes: 64 * 1024 * 1024,
  rows: 50_000,
  cells: 500_000,
  // Um link sobre uma faixa cria uma célula por posição ao abrir, e a área declarada não mostra isso.
  linkedCells: 200_000,
  // Mesmo teto do Excel. O leitor relê o formato inteiro a cada célula que o usa.
  formatLength: 255,
  maxZipEntries: 256,
  maxCompressionRatio: 100
});

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const RATIO_CHECK_MIN_BYTES = 65_536;
const ZIP64_EXTRA_ID = 0x0001;

export function refuseSpreadsheet(message, code) {
  return Object.assign(new Error(message), { statusCode: 400, code });
}

/**
 * Decodifica base64 estrito (formato padrão, preenchimento completo, sem caracteres estranhos).
 * `Buffer.from(..., 'base64')` ignora lixo e devolve bytes truncados; aqui o
 * conteúdo inválido falha fechado com 400 e mensagem compreensível.
 */
export function decodeSpreadsheetBase64(value) {
  if (typeof value !== 'string') {
    throw refuseSpreadsheet('O campo base64 da planilha deve ser uma string.', 'SPREADSHEET_INVALID_BASE64');
  }
  const clean = value.replace(/\s+/g, '');
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw refuseSpreadsheet('O conteúdo base64 da planilha está inválido. Envie o arquivo novamente.', 'SPREADSHEET_INVALID_BASE64');
  }
  const buffer = Buffer.from(clean, 'base64');
  if (!buffer.length || buffer.toString('base64') !== clean) {
    throw refuseSpreadsheet('O conteúdo base64 da planilha está inválido. Envie o arquivo novamente.', 'SPREADSHEET_INVALID_BASE64');
  }
  return buffer;
}

export function spreadsheetLimitMessage(count, unit, lastCell = '') {
  const area = lastCell
    ? ` A área em uso vai até a célula ${lastCell}. Se houver células perdidas fora da tabela, exclua essas linhas e colunas, salve e envie de novo.`
    : ' Divida o conteúdo em arquivos menores e envie de novo.';
  return `A planilha tem mais de ${count.toLocaleString('pt-BR')} ${unit} e não foi processada.${area}`;
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return Buffer.alloc(0);
}

export function isZipContainerBuffer(input) {
  const buffer = toBuffer(input);
  return buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
}

function isSafeZipEntryName(entryName) {
  if (!entryName || typeof entryName !== 'string') return false;
  if (entryName.includes('\0') || entryName.includes('\\')) return false;
  if (entryName.startsWith('/')) return false;
  const segments = entryName.split('/');
  if (segments.some(segment => segment === '..')) return false;
  return true;
}

/** Procura o campo extra do ZIP64, cujo tamanho o leitor usa no lugar do cabeçalho. */
function hasZip64Extra(extra) {
  for (let at = 0; at + 4 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
    if (extra.readUInt16LE(at) === ZIP64_EXTRA_ID) return true;
  }
  return false;
}

/** Posição do registro final do ZIP, ou -1 quando o arquivo está truncado. */
function findEndRecord(buffer) {
  const floor = Math.max(0, buffer.length - 65_557);
  // Começa nos últimos 4 bytes, como o leitor: um segundo registro final truncado seria o usado por ele.
  for (let i = buffer.length - 4; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) return i > buffer.length - 22 ? -1 : i;
  }
  return -1;
}

/**
 * Inspeciona o diretório central, cabeçalhos locais e descomprime em streaming
 * limitado cada entrada do ZIP (XLSX), bloqueando ZIP bombs (inclusive com
 * `uncompressedSize` forjado), razão de compressão abusiva, excesso de entradas
 * e path traversal (`..`, `\`, prefixo `/`).
 * Devolve `{ ok: true, totalUncompressed, entryCount }` ou `{ ok: false, reason }`.
 */
function inspectZipContainer(buffer, {
  maxUncompressedBytes = SPREADSHEET_LIMITS.uncompressedBytes,
  maxZipEntries = SPREADSHEET_LIMITS.maxZipEntries,
  maxCompressionRatio = SPREADSHEET_LIMITS.maxCompressionRatio,
  onEntry = null
} = {}) {
  if (buffer.length < 22) return { ok: false, reason: 'zip_truncated' };
  const eocd = findEndRecord(buffer);
  if (eocd < 0) return { ok: false, reason: 'eocd_missing' };
  const entryCount = buffer.readUInt16LE(eocd + 10);
  if (buffer.readUInt16LE(eocd + 8) !== entryCount) return { ok: false, reason: 'entry_count_mismatch' };
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (!entryCount || entryCount === 0xffff || centralOffset === 0xffffffff || centralOffset >= buffer.length) {
    return { ok: false, reason: 'central_directory_invalid' };
  }
  if (entryCount > maxZipEntries) {
    return { ok: false, reason: 'too_many_entries' };
  }

  let cursor = centralOffset;
  let totalDeclared = 0;
  let totalActual = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      return { ok: false, reason: 'central_entry_invalid' };
    }
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      return { ok: false, reason: 'zip64_unsupported' };
    }
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > buffer.length) {
      return { ok: false, reason: 'central_entry_overflow' };
    }

    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLen);
    const entryName = rawName.toString('utf8');
    if (!isSafeZipEntryName(entryName)) {
      return { ok: false, reason: 'unsafe_entry_path' };
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE) {
      return { ok: false, reason: 'local_header_invalid' };
    }
    const lhFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const lhMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const lhCompressedSize = buffer.readUInt32LE(localHeaderOffset + 18);
    const lhUncompressedSize = buffer.readUInt32LE(localHeaderOffset + 22);
    const lhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);

    if (lhMethod !== compressionMethod) {
      return { ok: false, reason: 'header_method_mismatch' };
    }
    const hasDataDescriptor = (lhFlags & 0x08) !== 0;
    if (!hasDataDescriptor && (lhUncompressedSize !== uncompressedSize || lhCompressedSize !== compressedSize)) {
      return { ok: false, reason: 'header_size_mismatch' };
    }

    // O leitor usa o nome do cabeçalho local, não o do diretório central.
    const nameEnd = localHeaderOffset + 30 + lhNameLen;
    if (!buffer.subarray(localHeaderOffset + 30, nameEnd).equals(rawName)) {
      return { ok: false, reason: 'header_name_mismatch' };
    }

    const dataStart = nameEnd + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      return { ok: false, reason: 'entry_data_overflow' };
    }

    if (uncompressedSize > maxUncompressedBytes) {
      return { ok: false, reason: 'entry_exceeds_limit' };
    }
    totalDeclared += uncompressedSize;
    if (totalDeclared > maxUncompressedBytes) {
      return { ok: false, reason: 'declared_total_exceeds_limit' };
    }
    if (uncompressedSize > RATIO_CHECK_MIN_BYTES && compressedSize > 0 && (uncompressedSize / compressedSize) > maxCompressionRatio) {
      return { ok: false, reason: 'compression_ratio_exceeded' };
    }

    const remainingBudget = maxUncompressedBytes - totalActual;
    if (compressionMethod === 0) {
      // Sem compressão, o leitor confia no tamanho do cabeçalho local ou do campo ZIP64.
      const zip64 = hasZip64Extra(buffer.subarray(nameEnd, dataStart)) || hasZip64Extra(buffer.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen));
      if (compressedSize !== uncompressedSize || compressedSize !== lhCompressedSize || zip64 || compressedSize > remainingBudget) {
        return { ok: false, reason: 'stored_size_mismatch' };
      }
      totalActual += compressedSize;
      onEntry?.(entryName, buffer.subarray(dataStart, dataEnd));
    } else if (compressionMethod === 8) {
      const compressedSlice = buffer.subarray(dataStart, dataEnd);
      // Limita a descompressão real ao menor valor entre o saldo restante e o tamanho
      // declarado + 1 byte: qualquer stream DEFLATE que tente expandir além do declarado
      // (cabeçalho forjado) aborta imediatamente sem alocar o payload inteiro.
      const maxOutputLength = uncompressedSize === 0
        ? Math.max(1, Math.min(remainingBudget, 1))
        : Math.min(remainingBudget, uncompressedSize + 1);
      let inflated;
      try {
        inflated = inflateRawSync(compressedSlice, { maxOutputLength });
      } catch {
        return { ok: false, reason: 'inflate_failed_or_limit_exceeded' };
      }
      if (inflated.length !== uncompressedSize) {
        return { ok: false, reason: 'actual_size_mismatch' };
      }
      if (inflated.length > RATIO_CHECK_MIN_BYTES && compressedSize > 0 && (inflated.length / compressedSize) > maxCompressionRatio) {
        return { ok: false, reason: 'actual_compression_ratio_exceeded' };
      }
      totalActual += inflated.length;
      onEntry?.(entryName, inflated);
    } else {
      return { ok: false, reason: 'unsupported_compression_method' };
    }

    if (totalActual > maxUncompressedBytes) {
      return { ok: false, reason: 'actual_total_exceeds_limit' };
    }

    cursor = nextCursor;
  }

  if (totalActual > RATIO_CHECK_MIN_BYTES && buffer.length > 0 && (totalActual / buffer.length) > maxCompressionRatio) {
    return { ok: false, reason: 'overall_compression_ratio_exceeded' };
  }

  return { ok: true, totalUncompressed: totalActual, entryCount };
}

/**
 * Soma o tamanho descomprimido declarado no diretório central do XLSX (ZIP).
 * Recusa containers truncados, malformados ou com compressão abusiva antes
 * de entregar o buffer ao parser XLSX.
 * Devolve null quando o arquivo não é um ZIP legível ou viola as regras de segurança.
 */
export function xlsxDeclaredUncompressedBytes(input, maxUncompressedBytes = SPREADSHEET_LIMITS.uncompressedBytes) {
  const buffer = toBuffer(input);
  const inspected = inspectZipContainer(buffer, { maxUncompressedBytes });
  return inspected.ok ? inspected.totalUncompressed : null;
}

const unsafeZip = reason => Object.assign(
  new Error('A planilha expande além do limite seguro ou tem estrutura ZIP inválida e não foi processada.'),
  { statusCode: 400, zipGuardReason: reason }
);

/**
 * O que dá para recusar sem descompactar nada: arquivo vazio, grande demais, `.xlsx` que não é ZIP
 * ou ZIP truncado. Custa o mesmo para qualquer arquivo.
 */
export function assertSpreadsheetEnvelope(input, { filename = '', maxFileBytes = SPREADSHEET_LIMITS.fileBytes, requireZipForXlsx = false } = {}) {
  const buffer = toBuffer(input);
  if (buffer.length === 0) {
    throw Object.assign(new Error('Nenhum dado de planilha enviado.'), { statusCode: 400 });
  }
  if (buffer.length > maxFileBytes) {
    const limitMb = Math.round(maxFileBytes / (1024 * 1024));
    throw Object.assign(new Error(`A planilha excede o limite de ${limitMb} MB.`), { statusCode: 413 });
  }
  const isZip = isZipContainerBuffer(buffer);
  const ext = path.extname(String(filename || '').trim()).toLowerCase();
  if (requireZipForXlsx && ext === '.xlsx' && !isZip) {
    throw Object.assign(new Error('O arquivo .xlsx informado não possui assinatura ZIP válida.'), { statusCode: 400 });
  }
  if (isZip && buffer.length < 22) throw unsafeZip('zip_truncated');
  if (isZip && findEndRecord(buffer) < 0) throw unsafeZip('eocd_missing');
  return buffer;
}

/**
 * Valida tamanho, assinatura ZIP (quando aplicável), nomes de entrada,
 * integridade entre cabeçalhos e descompressão real limitada antes de invocar
 * XLSX.read(...). `onEntry(nome, conteudo)` recebe cada entrada já descompactada, para quem
 * precisa conferir o conteúdo sem descompactar de novo.
 */
export function assertSafeSpreadsheetBuffer(input, options = {}) {
  const {
    maxUncompressedBytes = SPREADSHEET_LIMITS.uncompressedBytes,
    maxZipEntries = SPREADSHEET_LIMITS.maxZipEntries,
    maxCompressionRatio = SPREADSHEET_LIMITS.maxCompressionRatio,
    onEntry = null
  } = options;
  const buffer = assertSpreadsheetEnvelope(input, options);
  if (isZipContainerBuffer(buffer)) {
    const inspected = inspectZipContainer(buffer, { maxUncompressedBytes, maxZipEntries, maxCompressionRatio, onEntry });
    if (!inspected.ok) throw unsafeZip(inspected.reason);
  }
  return buffer;
}
