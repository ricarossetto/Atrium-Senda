/**
 * Confronto entre o acervo e os arquivos de documentos em disco (R39A-P2-04).
 *
 * A cópia de segurança leva só os dados dos documentos: os arquivos ficam em
 * `documents/blobs`. Restaurar uma cópia pode trazer de volta um documento cujo arquivo já foi
 * excluído e deixar sem registro um arquivo incluído depois dela. Aqui se marca o primeiro como
 * indisponível e se lista o segundo, para o titular recuperar ou excluir.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir, writeFileAtomicDurable } from '../core/private-fs.mjs';

const ORPHAN_RECORD_FILE = 'orphan-documents.json';
const CHECKSUM = /^[a-f0-9]{64}$/;

// A extração de texto e o PDF derivado gravam o arquivo antes de registrar o documento. Um
// arquivo recente e sem registro conhecido pode ser só um processamento em andamento.
export const ORPHAN_GRACE_MS = 10 * 60 * 1000;

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const documentsOf = state => (Array.isArray(state?.documents) ? state.documents : []).filter(item => item && typeof item === 'object');
const ocrChecksumOf = document => document?.intelligence?.ocr?.checksum || null;

export function referencedChecksums(state) {
  const checksums = new Set();
  for (const document of documentsOf(state)) {
    if (document.checksum) checksums.add(document.checksum);
    if (ocrChecksumOf(document)) checksums.add(ocrChecksumOf(document));
  }
  return checksums;
}

/** Ajusta `state.documents` ao que existe em disco. Devolve quantos ficaram sem arquivo. */
export function markUnavailableDocuments(state, storedChecksums, { now = new Date() } = {}) {
  let unavailable = 0;
  for (const document of documentsOf(state)) {
    if (storedChecksums.has(document.checksum)) delete document.contentUnavailableAt;
    else {
      document.contentUnavailableAt ||= now.toISOString();
      unavailable += 1;
    }
    const ocrChecksum = ocrChecksumOf(document);
    // O texto extraído é derivado: sem o arquivo dele, a extração pode ser refeita.
    if (ocrChecksum && !storedChecksums.has(ocrChecksum)) delete document.intelligence.ocr;
  }
  return unavailable;
}

export async function readOrphanRecords({ security, directory }) {
  const file = path.join(directory, ORPHAN_RECORD_FILE);
  if (!existsSync(file)) return [];
  const envelope = JSON.parse(await readFile(file, 'utf8'));
  const records = JSON.parse(security.decrypt(envelope.encrypted));
  return Array.isArray(records) ? records : [];
}

export async function writeOrphanRecords(records, { security, directory }) {
  await ensurePrivateDir(directory);
  await writeFileAtomicDurable(path.join(directory, ORPHAN_RECORD_FILE), JSON.stringify({
    version: 1,
    algorithm: 'aes-256-gcm',
    updatedAt: new Date().toISOString(),
    encrypted: security.encrypt(JSON.stringify(records))
  }));
}

/** Guarda os dados dos documentos que saem do acervo na restauração, sem repetir o que já havia. */
export function mergeOrphanRecords(existing, previousState, nextState, { ownerUserIdOf = () => '', now = new Date() } = {}) {
  const nextIds = new Set(documentsOf(nextState).map(item => String(item.id)));
  const byId = new Map(existing.filter(record => record?.document?.id).map(record => [String(record.document.id), record]));
  for (const document of documentsOf(previousState)) {
    if (nextIds.has(String(document.id)) || !CHECKSUM.test(String(document.checksum || ''))) continue;
    byId.set(String(document.id), {
      document: structuredClone(document),
      privateOwnerUserId: String(ownerUserIdOf(document) || ''),
      removedAt: now.toISOString()
    });
  }
  return [...byId.values()].filter(record => !nextIds.has(String(record.document.id)));
}

/** Lista os arquivos sem documento. `blobs` vem do armazenamento: `{ checksum, size, updatedAt }`. */
export function listOrphanFiles({ state, blobs, records, now = Date.now() }) {
  const referenced = referencedChecksums(state);
  const byChecksum = new Map();
  for (const record of records) {
    const checksum = record.document.checksum;
    if (!byChecksum.has(checksum)) byChecksum.set(checksum, []);
    byChecksum.get(checksum).push(record);
  }
  const extractedFrom = new Map(records
    .filter(record => ocrChecksumOf(record.document))
    .map(record => [ocrChecksumOf(record.document), record]));
  return blobs
    .filter(blob => !referenced.has(blob.checksum))
    .map(blob => ({ ...blob, records: byChecksum.get(blob.checksum) || [], extractedFrom: extractedFrom.get(blob.checksum) || null }))
    .filter(blob => blob.records.length || blob.extractedFrom || now - Date.parse(blob.updatedAt) > ORPHAN_GRACE_MS)
    // O texto extraído acompanha o documento de origem: só aparece sozinho se o original já não existe.
    .filter(blob => blob.records.length || !blob.extractedFrom || !blobs.some(other => other.checksum === blob.extractedFrom.document.checksum && !referenced.has(other.checksum)));
}

/** Versão para a tela. Documento particular de outra pessoa não tem nome nem vínculo exibidos. */
export function describeOrphan(orphan, { state, isOwnPrivate = () => false } = {}) {
  const record = orphan.records[0] || orphan.extractedFrom;
  const document = record?.document || null;
  const hidden = Boolean(record?.privateOwnerUserId) && !isOwnPrivate(record.privateOwnerUserId);
  const base = { checksum: orphan.checksum, size: Number(document?.size) || orphan.size, updatedAt: orphan.updatedAt };
  if (!document) return { ...base, name: 'Arquivo sem identificação', known: false, recoverable: true, needsOwner: true };
  if (hidden) return { ...base, name: 'Documento particular de outra pessoa', known: true, private: true, recoverable: Boolean(orphan.records.length) && ownerExists(state, document), needsOwner: false };
  if (!orphan.records.length) return { ...base, size: orphan.size, name: `Texto extraído de ${document.name}`, known: true, recoverable: false, needsOwner: false };
  return {
    ...base,
    name: document.name,
    documentType: document.documentType || '',
    documentDate: document.documentDate || '',
    known: true,
    recoverable: true,
    needsOwner: !ownerExists(state, document)
  };
}

function ownerExists(state, { ownerType, ownerId }) {
  const collection = ownerType === 'process' ? state?.processes : ownerType === 'contact' ? state?.contacts : [];
  return (collection || []).some(item => item?.id === ownerId);
}

/**
 * Devolve ao acervo os documentos de um arquivo sem registro. Altera `state.documents`.
 * `owner` só é usado quando o vínculo original não existe mais ou o arquivo não tem identificação.
 */
export function recoverOrphan(orphan, state, { owner = null, storedChecksums, newDocument }) {
  if (!orphan.records.length && orphan.extractedFrom) throw httpError(400, 'Este arquivo é só o texto extraído de um documento que não existe mais. Ele pode ser excluído, não recuperado.');
  if (!Array.isArray(state.documents)) state.documents = [];
  const chosenOwner = owner?.ownerType && owner?.ownerId ? owner : null;
  if (chosenOwner && !ownerExists(state, chosenOwner)) throw httpError(404, 'O contato ou processo escolhido para o vínculo não foi encontrado.');
  const documents = orphan.records.length
    ? orphan.records.map(record => structuredClone(record.document))
    : [newDocument({ checksum: orphan.checksum })];
  const recovered = [];
  for (const document of documents) {
    if (!ownerExists(state, document)) {
      if (orphan.records[0]?.privateOwnerUserId) throw httpError(409, 'O contato ou processo deste documento particular não existe mais. Peça à pessoa responsável para cadastrá-lo de novo antes de recuperar.');
      if (!chosenOwner) throw httpError(409, 'O contato ou processo deste documento não existe mais. Escolha a que registro ele deve ficar vinculado.');
      Object.assign(document, { ownerType: chosenOwner.ownerType, ownerId: chosenOwner.ownerId });
    }
    if (state.documents.some(item => item?.id === document.id)) continue;
    if (ocrChecksumOf(document) && !storedChecksums.has(ocrChecksumOf(document))) delete document.intelligence.ocr;
    delete document.contentUnavailableAt;
    document.updatedAt = new Date().toISOString();
    state.documents.unshift(document);
    recovered.push(document);
  }
  return recovered;
}
