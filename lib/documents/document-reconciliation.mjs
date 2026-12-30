/**
 * Confronto entre o acervo e os arquivos de documentos em disco (R39A-P2-04).
 *
 * A cópia de segurança leva só os dados dos documentos: os arquivos ficam em
 * `documents/blobs`. Restaurar uma cópia pode trazer de volta um documento cujo arquivo já foi
 * excluído e deixar sem registro um arquivo incluído depois dela. Aqui se marca o primeiro como
 * indisponível e se lista o segundo, para o titular recuperar ou excluir.
 */
import { randomBytes } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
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

const isRecord = record => Boolean(record?.document?.id) && CHECKSUM.test(String(record.document.checksum || '')) && typeof record.privateOwnerUserId === 'string';

/**
 * Dados guardados dos documentos que saíram do acervo. Lista ausente é lista vazia; lista que não
 * abre é erro. É ela que diz se um arquivo veio de documento particular, então tratar a falha como
 * vazio abriria o arquivo ao escritório.
 */
export async function readOrphanRecords({ security, directory }) {
  let content;
  try {
    content = await readFile(path.join(directory, ORPHAN_RECORD_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw unreadableRecords(error);
  }
  try {
    const records = JSON.parse(security.decrypt(JSON.parse(content).encrypted));
    if (!Array.isArray(records) || !records.every(isRecord)) throw new Error('formato inesperado');
    return records;
  } catch (cause) {
    throw unreadableRecords(cause);
  }
}

function unreadableRecords(cause) {
  return Object.assign(new Error('A lista que identifica estes arquivos não pôde ser lida. Nenhum arquivo pode ser recuperado, porque algum deles pode ser de documento particular.', { cause }), { statusCode: 423, code: 'ORPHAN_RECORDS_UNREADABLE' });
}

/** Tira do caminho a lista que não abre, sem apagar, para que a próxima não seja gravada por cima dela. */
export async function setAsideOrphanRecords({ directory }) {
  const name = `orphan-documents-corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.json`;
  try {
    await rename(path.join(directory, ORPHAN_RECORD_FILE), path.join(directory, name));
  } catch (cause) {
    throw Object.assign(
      new Error('A restauração foi cancelada: a lista de arquivos sem registro não pôde ser lida nem guardada à parte. Nada foi alterado no acervo. Confira as permissões da pasta de dados e tente de novo.', { cause }),
      { statusCode: 503, code: 'RESTORE_SAFETY_COPY_FAILED' }
    );
  }
  return path.posix.join('recovery', name);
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
    if (!document.id || nextIds.has(String(document.id)) || !CHECKSUM.test(String(document.checksum || ''))) continue;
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
  const loose = new Set(blobs.map(blob => blob.checksum).filter(checksum => !referenced.has(checksum)));
  return blobs
    .filter(blob => loose.has(blob.checksum))
    .map(blob => ({
      ...blob,
      records: byChecksum.get(blob.checksum) || [],
      extractedFrom: records.filter(record => ocrChecksumOf(record.document) === blob.checksum)
    }))
    .filter(blob => blob.records.length || blob.extractedFrom.length || now - Date.parse(blob.updatedAt) > ORPHAN_GRACE_MS)
    // O texto extraído acompanha o documento de origem: só aparece sozinho se o original já não existe.
    .filter(blob => blob.records.length || !blob.extractedFrom.some(record => loose.has(record.document.checksum)));
}

const ownersOf = orphan => [...orphan.records, ...orphan.extractedFrom].map(record => record.privateOwnerUserId);
/** Basta um documento particular entre os que usam o arquivo para ele ser tratado como particular. */
export const isPrivateOrphan = orphan => ownersOf(orphan).some(Boolean);

/**
 * Por que o arquivo não pode voltar ao acervo, ou texto vazio. Vincular é o mesmo que abrir o
 * conteúdo a quem vê o registro escolhido, então na dúvida a resposta é não.
 */
export function recoveryBlock(orphan, state, { ownerUserIdOf = () => '' } = {}) {
  if (!orphan.records.length && !orphan.extractedFrom.length) return 'Não há como saber de quem é: pode ser de um documento particular. Só pode ser excluído. Para usar o documento, envie o arquivo original de novo.';
  if (!orphan.records.length) return 'É só o texto extraído de um documento que não existe mais. Pode ser excluído, não recuperado.';
  if (!isPrivateOrphan(orphan)) return '';
  if (ownersOf(orphan).some(owner => !owner)) return 'O mesmo arquivo é usado por um documento particular e por outro do escritório. Só pode ser excluído. Para usar o documento, envie o arquivo original de novo.';
  // Devolvido ao vínculo original, o documento precisa continuar particular da mesma pessoa.
  if (orphan.records.some(({ document, privateOwnerUserId }) => !ownerExists(state, document) || ownerUserIdOf(document) !== privateOwnerUserId)) {
    return 'O contato ou processo deste documento particular não existe mais ou mudou de responsável. A pessoa responsável pode enviar o arquivo original de novo.';
  }
  return '';
}

/** Versão para a tela. Documento particular de outra pessoa não tem nome nem vínculo exibidos. */
export function describeOrphan(orphan, { state, isOwnPrivate = () => false, ownerUserIdOf } = {}) {
  const note = recoveryBlock(orphan, state, { ownerUserIdOf });
  const base = { checksum: orphan.checksum, size: orphan.size, updatedAt: orphan.updatedAt, recoverable: !note, needsOwner: false, ...(note ? { note } : {}) };
  const document = (orphan.records[0] || orphan.extractedFrom[0])?.document;
  if (!document) return { ...base, name: 'Arquivo sem identificação', known: false };
  if (isPrivateOrphan(orphan)) {
    const owners = ownersOf(orphan);
    if (owners.some(owner => !owner)) return { ...base, name: 'Arquivo de documento particular', known: true, private: true };
    if (!owners.every(isOwnPrivate)) return { ...base, name: 'Documento particular de outra pessoa', known: true, private: true };
  }
  if (!orphan.records.length) return { ...base, name: `Texto extraído de ${document.name}`, known: true };
  return {
    ...base,
    size: Number(document.size) || orphan.size,
    name: document.name,
    documentType: document.documentType || '',
    documentDate: document.documentDate || '',
    known: true,
    needsOwner: !note && orphan.records.some(record => !ownerExists(state, record.document))
  };
}

function ownerExists(state, { ownerType, ownerId }) {
  const collection = ownerType === 'process' ? state?.processes : ownerType === 'contact' ? state?.contacts : [];
  return (collection || []).some(item => item?.id === ownerId);
}

/**
 * Devolve ao acervo os documentos de um arquivo sem registro. Altera `state.documents`.
 * `owner` só é usado quando o vínculo original de um documento do escritório não existe mais.
 */
export function recoverOrphan(orphan, state, { owner = null, storedChecksums, ownerUserIdOf = () => '', isOwnPrivate = () => false }) {
  const block = recoveryBlock(orphan, state, { ownerUserIdOf });
  if (block) throw httpError(409, block);
  if (!Array.isArray(state.documents)) state.documents = [];
  const chosenOwner = owner?.ownerType && owner?.ownerId ? owner : null;
  if (chosenOwner && !ownerExists(state, chosenOwner)) throw httpError(404, 'O contato ou processo escolhido para o vínculo não foi encontrado.');
  const recovered = [];
  for (const record of orphan.records) {
    const document = structuredClone(record.document);
    if (!ownerExists(state, document)) {
      if (!chosenOwner) throw httpError(409, 'O contato ou processo deste documento não existe mais. Escolha a que registro ele deve ficar vinculado.');
      Object.assign(document, { ownerType: chosenOwner.ownerType, ownerId: chosenOwner.ownerId });
    }
    // Documento do escritório não pode sumir dentro do registro particular de outra pessoa.
    const privateOwner = ownerUserIdOf(document);
    if (privateOwner && privateOwner !== record.privateOwnerUserId && !isOwnPrivate(privateOwner)) throw httpError(409, 'O contato ou processo do vínculo é particular de outra pessoa. O documento não foi recuperado.');
    if (state.documents.some(item => item?.id === document.id)) continue;
    if (ocrChecksumOf(document) && !storedChecksums.has(ocrChecksumOf(document))) delete document.intelligence.ocr;
    delete document.contentUnavailableAt;
    document.updatedAt = new Date().toISOString();
    state.documents.unshift(document);
    recovered.push(document);
  }
  return recovered;
}
