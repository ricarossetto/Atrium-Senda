import { createHash } from 'node:crypto';
import path from 'node:path';
import { todayIsoInSaoPaulo } from '../core/strict-date.mjs';
import { looksLikeActiveText } from './document-intelligence.mjs';
import { normalizeBounded } from '../bounded-normalize.mjs';

export const DOCUMENT_OWNER_TYPES = Object.freeze(['contact', 'process']);
export const DOCUMENT_NAMING_PLACEHOLDERS = Object.freeze([
  'processo', 'cliente', 'tipo', 'data', 'tribunal', 'oab'
]);
export const DOCUMENT_NAMING_TEMPLATE_MAX_LENGTH = 240;
export const DOCUMENT_NAMING_MAX_PLACEHOLDERS = 10;

const INVALID_FILENAME = /[<>:"/\\|?*\u0000-\u001f\u007f\u200b-\u200d\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function normalizeDocumentFilename(value) {
  return normalizeBounded(String(value || ''), 'NFKC').trim().toLocaleLowerCase('pt-BR');
}

export const DOCUMENT_FILENAME_MAX_UTF8_BYTES = 240;

function truncateUtf8ByCodepoints(text, maxBytes, maxCodeUnits = Infinity) {
  if (maxBytes <= 0 || maxCodeUnits <= 0) return '';
  if (text.length <= maxCodeUnits && Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let result = '';
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (result.length + ch.length > maxCodeUnits || bytes + chBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

export function sanitizeDocumentFilename(value, fallback = 'documento') {
  const normalizedSeparators = normalizeBounded(String(value || ''), 'NFKC').replace(/\\/g, '/');
  let safe = path.basename(normalizedSeparators)
    .replace(INVALID_FILENAME, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!safe || safe === '.' || safe === '..') safe = fallback;
  if (RESERVED_WINDOWS_NAME.test(safe)) safe = `documento-${safe}`;
  if (safe.length > 180 || Buffer.byteLength(safe, 'utf8') > DOCUMENT_FILENAME_MAX_UTF8_BYTES) {
    const rawExt = path.extname(safe);
    const extension = truncateUtf8ByCodepoints(rawExt, 40, 20);
    const stem = path.basename(safe, rawExt);
    const maxStemChars = Math.max(1, 180 - extension.length);
    const maxStemBytes = Math.max(1, DOCUMENT_FILENAME_MAX_UTF8_BYTES - Buffer.byteLength(extension, 'utf8'));
    const truncatedStem = truncateUtf8ByCodepoints(stem, maxStemBytes, maxStemChars) || 'documento';
    safe = `${truncatedStem}${extension}`;
  }
  return safe;
}

function hasMagicPrefix(binary, bytes) {
  return binary.length >= bytes.length && bytes.every((b, i) => binary[i] === b);
}

function matchesExpectedMagic(kind, binary) {
  switch (kind) {
    case 'pdf':
      return hasMagicPrefix(binary, [0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
    case 'png':
      return hasMagicPrefix(binary, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'jpeg':
      return hasMagicPrefix(binary, [0xff, 0xd8, 0xff]);
    case 'gif':
      return hasMagicPrefix(binary, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) // GIF87a
        || hasMagicPrefix(binary, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); // GIF89a
    case 'webp':
      return binary.length >= 12
        && binary.subarray(0, 4).toString('ascii') === 'RIFF'
        && binary.subarray(8, 12).toString('ascii') === 'WEBP';
    case 'zip':
      return hasMagicPrefix(binary, [0x50, 0x4b, 0x03, 0x04]) // PK\x03\x04
        || hasMagicPrefix(binary, [0x50, 0x4b, 0x05, 0x06]); // empty zip
    default:
      return true;
  }
}

const MIME_MAGIC_KIND = Object.freeze({
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'zip',
  'application/vnd.oasis.opendocument.text': 'zip'
});

const EXT_MAGIC_KIND = Object.freeze({
  '.pdf': 'pdf',
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.gif': 'gif',
  '.webp': 'webp',
  '.zip': 'zip',
  '.docx': 'zip',
  '.xlsx': 'zip',
  '.odt': 'zip'
});

export function validateDocumentUploadSignature(binary, { mime = '', originalName = '' } = {}) {
  if (!Buffer.isBuffer(binary) || !binary.length) {
    throw httpError(400, 'O documento está vazio.');
  }
  const cleanMime = String(mime || '').replace(/[\r\n]/g, '').split(';', 1)[0].trim().toLowerCase();
  if (cleanMime.endsWith('+xml')) {
    throw httpError(415, 'Formatos ativos de navegador (SVG, HTML, XHTML e XML) não são permitidos no upload de documentos.');
  }
  const ext = path.extname(String(originalName || '')).toLowerCase();
  const expectedByMime = MIME_MAGIC_KIND[cleanMime] || null;
  const expectedByExt = EXT_MAGIC_KIND[ext] || null;

  if (expectedByMime && expectedByExt && expectedByMime !== expectedByExt) {
    throw httpError(415, 'A extensão e o tipo MIME declarados do documento são incompatíveis.');
  }
  const expectedKind = expectedByMime || expectedByExt;
  if (expectedKind) {
    if (!matchesExpectedMagic(expectedKind, binary)) {
      throw httpError(415, 'O conteúdo do arquivo não corresponde à assinatura do formato declarado.');
    }
    if (expectedKind !== 'zip' && looksLikeActiveText(binary)) {
      throw httpError(415, 'Conteúdo ativo de navegador (HTML, SVG, XML ou script) não é permitido no upload de documentos.');
    }
    return { ok: true, kind: expectedKind };
  }
  if (looksLikeActiveText(binary)) {
    throw httpError(415, 'Conteúdo ativo de navegador (HTML, SVG, XML ou script) não é permitido no upload de documentos.');
  }
  return { ok: true, kind: 'generic' };
}

export function resolveDocumentName({ template = '', originalName, values = {} } = {}) {
  const safeOriginal = sanitizeDocumentFilename(originalName, 'documento');
  const extension = path.extname(safeOriginal);
  const normalizedTemplate = String(template || '').trim();
  if (!normalizedTemplate) return safeOriginal;
  if (normalizedTemplate.length > DOCUMENT_NAMING_TEMPLATE_MAX_LENGTH) {
    throw httpError(400, `O padrão de nomeação não pode exceder ${DOCUMENT_NAMING_TEMPLATE_MAX_LENGTH} caracteres.`);
  }

  const placeholders = [...normalizedTemplate.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]);
  if (placeholders.length > DOCUMENT_NAMING_MAX_PLACEHOLDERS) {
    throw httpError(400, `O padrão de nomeação aceita no máximo ${DOCUMENT_NAMING_MAX_PLACEHOLDERS} placeholders.`);
  }
  const unsupported = placeholders.filter(name => !DOCUMENT_NAMING_PLACEHOLDERS.includes(name));
  if (unsupported.length) {
    throw httpError(400, `Placeholder de nome não suportado: {${unsupported[0]}}.`);
  }
  const strippedTemplate = normalizedTemplate.replace(/\{([^{}]+)\}/g, '');
  if (strippedTemplate.includes('{') || strippedTemplate.includes('}')) {
    throw httpError(400, 'O padrão de nomeação contém chaves desbalanceadas ou aninhadas.');
  }

  let rendered = normalizedTemplate.replace(/\{([^{}]+)\}/g, (_, name) => String(values[name] || '').trim());
  rendered = rendered.replace(/\s*[-–—_]\s*(?=[-–—_]|$)/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (extension && !rendered.toLocaleLowerCase('pt-BR').endsWith(extension.toLocaleLowerCase('pt-BR'))) rendered += extension;
  return sanitizeDocumentFilename(rendered, safeOriginal);
}

export function decodeDocumentPayload(base64, maxBytes = 20_000_000) {
  const encoded = String(base64 || '').trim();
  if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw httpError(400, 'Conteúdo do documento inválido.');
  }
  const binary = Buffer.from(encoded, 'base64');
  if (!binary.length) throw httpError(400, 'O documento está vazio.');
  if (binary.length > maxBytes) throw httpError(413, 'O documento excede o limite de 20 MB.');
  return binary;
}

export function documentChecksum(binary) {
  return createHash('sha256').update(binary).digest('hex');
}

export function assertDocumentOwner(state, ownerType, ownerId) {
  if (!DOCUMENT_OWNER_TYPES.includes(ownerType)) throw httpError(400, 'Tipo de proprietário documental inválido.');
  const id = String(ownerId || '').trim();
  if (!id) throw httpError(400, 'Proprietário documental não informado.');
  const collection = ownerType === 'contact' ? state?.contacts : state?.processes;
  const owner = Array.isArray(collection) ? collection.find(item => item?.id === id) : null;
  if (!owner) throw httpError(404, ownerType === 'contact' ? 'Contato não encontrado.' : 'Processo não encontrado.');
  return owner;
}

export function documentNamingValues({ state, ownerType, owner, documentType, documentDate } = {}) {
  const settings = state?.settings || {};
  const process = ownerType === 'process' ? owner : null;
  const contact = ownerType === 'contact'
    ? owner
    : (state?.contacts || []).find(item => item?.id === process?.contactId)
      || (state?.contacts || []).find(item => item?.name && item.name === process?.client);
  return {
    processo: process?.number || process?.protocol || '',
    cliente: contact?.name || process?.client || '',
    tipo: String(documentType || 'documento'),
    data: String(documentDate || todayIsoInSaoPaulo()),
    tribunal: process?.court || process?.tribunal || '',
    oab: settings.lawyerOab || state?.terms?.[0]?.registration || ''
  };
}

export { DocumentBlobStore } from './document-storage-provider.mjs';
