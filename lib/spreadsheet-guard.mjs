import path from 'node:path';

export const SPREADSHEET_LIMITS = Object.freeze({
  fileBytes: 15 * 1024 * 1024,
  uncompressedBytes: 256 * 1024 * 1024,
  rows: 50_000,
  cells: 500_000
});

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return Buffer.alloc(0);
}

export function isZipContainerBuffer(input) {
  const buffer = toBuffer(input);
  return buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
}

/**
 * Soma o tamanho descomprimido declarado no diretório central do XLSX (ZIP).
 * Recusa containers truncados, malformados ou com compressão abusiva antes
 * de entregar o buffer ao parser XLSX.
 * Devolve null quando o arquivo não é um ZIP legível.
 */
export function xlsxDeclaredUncompressedBytes(input, maxUncompressedBytes = SPREADSHEET_LIMITS.uncompressedBytes) {
  const buffer = toBuffer(input);
  if (buffer.length < 22) return null;
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (!entryCount || entryCount === 0xffff || centralOffset === 0xffffffff || centralOffset >= buffer.length) return null;
  let cursor = centralOffset;
  let total = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) return null;
    const entrySize = buffer.readUInt32LE(cursor + 24);
    if (entrySize === 0xffffffff) return null;
    total += entrySize;
    if (total > maxUncompressedBytes) return total;
    const nextCursor = cursor + 46
      + buffer.readUInt16LE(cursor + 28)
      + buffer.readUInt16LE(cursor + 30)
      + buffer.readUInt16LE(cursor + 32);
    if (nextCursor > buffer.length) return null;
    cursor = nextCursor;
  }
  return total;
}

/**
 * Valida tamanho, assinatura ZIP (quando aplicável) e integridade/expansão do
 * diretório central antes de invocar XLSX.read(...).
 */
export function assertSafeSpreadsheetBuffer(input, options = {}) {
  const {
    filename = '',
    maxFileBytes = SPREADSHEET_LIMITS.fileBytes,
    maxUncompressedBytes = SPREADSHEET_LIMITS.uncompressedBytes,
    requireZipForXlsx = false
  } = options;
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
  const declaredUncompressed = xlsxDeclaredUncompressedBytes(buffer, maxUncompressedBytes);
  if ((isZip && declaredUncompressed === null)
    || (declaredUncompressed !== null && declaredUncompressed > maxUncompressedBytes)) {
    throw Object.assign(
      new Error('A planilha expande além do limite seguro ou tem estrutura ZIP inválida e não foi processada.'),
      { statusCode: 400 }
    );
  }
  return buffer;
}
