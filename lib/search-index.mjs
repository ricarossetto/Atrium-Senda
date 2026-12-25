import { createHash } from 'node:crypto';

export const SEARCH_INDEX_VERSION = 9;
export const SEARCH_RESULT_LIMIT = 24;

function fastHash(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('base64url');
}

function yieldEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

const ENTITY_ORDER = Object.freeze({
  process: 0,
  contact: 1,
  lead: 2,
  publication: 3,
  task: 4,
  document: 5,
  appointment: 6,
  note: 7,
  movement: 8,
  financial: 9,
  prompt: 10,
  audit: 11
});

const HIDDEN = '[oculto]';
// Fim do valor sem aspas: fim da linha, pontuação seguida de espaço ou traço e barra entre espaços.
const VALUE_END = String.raw`[,;.)\]|](?=[\s.,;)\]]|$)|\s[-–—|·/](?=\s|$)`;
const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|“[^”\n]*”`;
const CONNECTIVE = String.raw`\s(?:e|ou|para|por|com|sem|no|na|do|da|de|em|ao|que|and|or|for)(?=\s)`;
// Senha escolhida por gente pode ser uma frase, então o valor vai até o fim, ainda que leve junto
// alguma palavra a mais. Chave gerada por sistema vem em blocos: uma palavra de ligação a encerra.
const HUMAN_LABELS = String.raw`password|senha|passphrase|credential|(?<![\p{L}\d_])pin`;
const SYSTEM_LABELS = String.raw`api[_\s-]?key|secret|token|csrf|totp`;
const SYSTEM_END = `${VALUE_END}|${CONNECTIVE}`;
const valueUntil = end => String.raw`(?!\s*\[oculto\])(?:${QUOTED}|(?:(?!${end})[^\n])+)`;
/** De quem ou de onde é a senha: "do portal", "de acesso ao Meu INSS", "(gov.br)". O tamanho é limitado. */
const PLACE = String.raw`(?:[ \t]+(?:atual|nova|antiga|dele|dela|mestra|inicial|padrão|provisória|temporária))?`
  + String.raw`(?:[ \t]{0,3}\([^()\n]{1,40}\)|(?:[ \t]+(?:d[eao]s?|n[ao]s?|a[os]{0,2}|para|em|for)(?:[ \t]+[\p{L}\d][\p{L}\d._/-]{0,40}){1,4}){1,3})?`;
// Depois de número, dois pontos e dois dígitos são hora: "senha no fórum às 14:30".
const ASSIGN = String.raw`(?:(?<!\d)[:=]|[:=](?!\d\d(?!\w)))(?!//)`;
const assignment = (labels, end) => new RegExp(String.raw`((?:${labels})["']?\s*[:=]\s*)${valueUntil(end)}`, 'giu');
const placed = (labels, end) => new RegExp(String.raw`((?:${labels})${PLACE}[ \t]{0,3}${ASSIGN}\s{0,3})${valueUntil(end)}`, 'giu');
const SECRET_ASSIGNMENTS = [
  assignment(HUMAN_LABELS, VALUE_END),
  assignment(SYSTEM_LABELS, SYSTEM_END),
  placed(HUMAN_LABELS, VALUE_END),
  placed(SYSTEM_LABELS, SYSTEM_END)
];

/**
 * "Senha - abcd" e "senha é abcd" também aparecem em frases comuns ("a senha é obrigatória",
 * "redefinir senha - ligar para o cliente"). A primeira palavra do valor decide.
 */
const DASH = String.raw`[ \t]{1,3}[-–—][ \t]{0,3}|[ \t]{0,3}[-–—][ \t]{1,3}`;
const IS = String.raw`[ \t]{1,3}(?:é|e\u0301|eh)[ \t]{1,3}`;
const loose = (labels, link, end) => new RegExp(String.raw`(?<label>(?:${labels})${PLACE}(?:${link}))(?<value>${valueUntil(end)})`, 'giu');
const LOOSE_SECRETS = [
  { pattern: loose(HUMAN_LABELS, DASH, VALUE_END), isSecret: (value, before) => looksGenerated(value) || (SEGMENT_START.test(before) && !startsCommon(value)) },
  { pattern: loose(HUMAN_LABELS, IS, SYSTEM_END), isSecret: value => looksGenerated(value) || !startsCommon(value) },
  { pattern: loose(SYSTEM_LABELS, `${DASH}|${IS}`, SYSTEM_END), isSecret: value => looksGenerated(value) }
];
/** Começo de linha ou de trecho, com ou sem "a", "nova", "minha" antes do rótulo. */
const SEGMENT_START = /(?:^|[\n,;.:()|·•]|\s[-–—])[ \t]*(?:(?:a|minha|sua|nova|atual)[ \t]+){0,2}$/iu;
const COMMON_START = /^(?:(?:a|o|as|os|um|uma|de|do|da|em|no|na|por|para|com|sem|que|quem|não|sempre|só|apenas|muito|mais|igual|diferente|mesm[ao]|sua|pessoal|individual|particular|secreta|sigilosa|única|fraca|forte|longa|curta|nova|antiga|atual|padrão|correta|incorreta|válida|inválida|necessária|desnecessária|obrigatória|opcional|provisória|temporária|intransferível)|[\p{L}-]{2,}(?:ad|id)[ao]s?|[\p{L}-]{2,}[aei]r)(?=[\s.,;:)]|$)/iu;

function startsCommon(value) {
  return COMMON_START.test(value.normalize('NFC'));
}

/** Letra com número ou símbolo no meio, ou só números: palavra comum não é escrita assim. */
function looksGenerated(value) {
  const [first] = value.trim().split(/\s/, 1);
  return /\d/.test(first) || /[^\p{L}\p{M}\s.,;:()"'“”-]/u.test(first);
}

const SECRET_VALUE = /otpauth:\/\/\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\bAIza[\w-]{20,}|\bsk-[\w-]{20,}/gi;

export function normalizeSearchText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function parseDefaultPromptsSource(source) {
  const text = String(source || '');
  const assignment = /window\.PROMPTS_DATA\s*=\s*/.exec(text);
  if (!assignment) throw new Error('Catálogo de prompts sem atribuição oficial.');
  const start = assignment.index + assignment[0].length;
  const end = text.lastIndexOf(']');
  if (end < start) throw new Error('Catálogo de prompts incompleto.');
  const prompts = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(prompts)) throw new Error('Catálogo de prompts inválido.');
  return prompts;
}

function visibleText(value, maxLength = 1_000_000) {
  const text = String(value ?? '').replace(/\0/g, '').trim();
  return hideSecrets(text).slice(0, maxLength);
}

/** Troca só o valor do segredo; o resto do texto continua localizável. */
function hideSecrets(text) {
  const assigned = SECRET_ASSIGNMENTS.reduce((result, pattern) => result.replace(pattern, (_match, label) => `${label}${HIDDEN}`), text.replace(SECRET_VALUE, HIDDEN));
  return LOOSE_SECRETS.reduce((result, { pattern, isSecret }) => result.replace(pattern, (match, ...details) => {
    const { label, value } = details.at(-1);
    const [offset, whole] = details.slice(-3);
    return isSecret(value, whole.slice(Math.max(0, offset - 40), offset)) ? `${label}${HIDDEN}` : match;
  }), assigned);
}

/** Identificador precisa ser exato: se contém segredo, não serve de chave nem de link. */
function identifier(value, maxLength) {
  const text = String(value ?? '').replace(/\0/g, '').trim();
  return hideSecrets(text) === text ? text.slice(0, maxLength) : '';
}

function field(name, label, value, weight = 1) {
  const text = visibleText(value);
  return text ? { name, label, value: text, normalized: normalizeSearchText(text), weight } : null;
}

function compactFields(fields) {
  return fields.filter(Boolean);
}

function makeEntry({ entityType, target = entityType, id, keyId = id, title, context = '', fields = [] }) {
  const safeId = identifier(id, 300);
  const safeKeyId = identifier(keyId, 500);
  const safeTitle = visibleText(title, 500);
  if (!safeId || !safeKeyId || !safeTitle || !Object.hasOwn(ENTITY_ORDER, entityType)) return null;
  const safeContext = visibleText(context, 800);
  const indexedFields = compactFields([
    field('title', 'Título', safeTitle, 10),
    field('context', 'Contexto', safeContext, 4),
    ...fields
  ]);
  return {
    key: `${entityType}:${safeKeyId}`,
    entityType,
    target,
    id: safeId,
    title: safeTitle,
    context: safeContext,
    fields: indexedFields,
    searchable: indexedFields.map(item => item.normalized).join(' '),
    fingerprint: JSON.stringify(indexedFields.map(item => [item.name, item.value, item.weight]))
  };
}

function recordDate(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : '';
}

function joinContext(...parts) {
  return parts.map(part => visibleText(part, 300)).filter(Boolean).join(' · ');
}

function processPartyContext(item) {
  return (Array.isArray(item?.judicialParties) ? item.judicialParties : []).map(party => joinContext(
    party?.name,
    party?.role,
    (Array.isArray(party?.lawyers) ? party.lawyers : []).map(lawyer => joinContext(lawyer?.name, lawyer?.oabUf, lawyer?.oabNumber)).join(' ')
  )).join(' · ');
}

function processMovementContext(item) {
  return (Array.isArray(item?.movements) ? item.movements : []).map(movement => joinContext(
    movement?.description || movement?.text || movement?.name,
    movement?.date || movement?.occurredAt || movement?.at
  )).join(' · ');
}

function processNumberDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function relatedProcess(record, processes, processesByNumber) {
  const byId = processes.get(record?.processId || record?.ownerId);
  if (byId) return byId;
  return processesByNumber.get(processNumberDigits(record?.process || record?.processNumber)) || null;
}

function processSearchContext(process) {
  return process ? joinContext(process.number, process.client, process.court) : '';
}

function processFinancialSearchContext(process) {
  return process ? joinContext(process.number, process.client) : '';
}

function ownerName(document, contacts, processes) {
  const collection = document?.ownerType === 'process' ? processes : contacts;
  const owner = collection.get(document?.ownerId);
  if (!owner) return '';
  return document.ownerType === 'process'
    ? owner.number || owner.client || owner.name || ''
    : owner.name || '';
}

function pruneOcrCache(ocrCache, state) {
  const activeChecksums = new Set((state.documents || [])
    .filter(document => document && !document.deletedAt)
    .map(document => identifier(document.intelligence?.ocr?.checksum, 200))
    .filter(Boolean));
  for (const checksum of ocrCache.keys()) {
    if (!activeChecksums.has(checksum)) ocrCache.delete(checksum);
  }
}

async function documentEntry(document, { contacts, processes, processesByNumber, loadOcrText, ocrCache }) {
  if (!document || document.deletedAt) return null;
  const ocrChecksum = identifier(document.intelligence?.ocr?.checksum, 200);
  let ocrText = '';
  if (ocrChecksum) {
    if (ocrCache.has(ocrChecksum)) ocrText = ocrCache.get(ocrChecksum);
    else {
      try {
        ocrText = visibleText(await loadOcrText(ocrChecksum));
        ocrCache.set(ocrChecksum, ocrText);
      } catch {
        ocrCache.set(ocrChecksum, '');
      }
    }
  }
  const owner = ownerName(document, contacts, processes);
  const process = document.ownerType === 'process' ? relatedProcess(document, processes, processesByNumber) : null;
  const metadata = document.metadata || {};
  const entityContext = (metadata.entities || []).map(entity => joinContext(entity?.type, entity?.label, entity?.identifier)).join(' · ');
  return makeEntry({
    entityType: 'document',
    id: document.id,
    title: document.name || document.originalName || 'Documento',
    context: joinContext(processSearchContext(process), owner, document.documentType, document.documentDate, metadata.origin, (metadata.tags || []).join(', ')),
    fields: compactFields([
      field('originalName', 'Nome original', document.originalName, 7),
      field('owner', 'Proprietário', owner, 7),
      field('processContext', 'Processo e cliente', processSearchContext(process), 7),
      field('documentType', 'Tipo documental', document.documentType, 5),
      field('documentDate', 'Data documental', document.documentDate, 3),
      field('metadata', 'Tags e origem', joinContext(metadata.origin, (metadata.tags || []).join(' ')), 5),
      field('summary', 'Resumo documental revisado', metadata.summary, 4),
      field('context', 'Contexto jurídico documental', metadata.context, 4),
      field('entities', 'Entidades documentais', entityContext, 5),
      field('sourceDocumentId', 'Documento de origem', document.sourceDocumentId, 2),
      field('ocr', 'Texto extraído', ocrText, 1)
    ])
  });
}

export async function buildSearchEntries(state = {}, {
  defaultPrompts = [],
  loadOcrText = async () => '',
  ocrCache = new Map(),
  sectionCache = null,
  yieldEvery = 150
} = {}) {
  const entries = [];
  const rawProcesses = Array.isArray(state.processes) ? state.processes : [];
  const rawContacts = Array.isArray(state.contacts) ? state.contacts : [];
  const rawLeads = Array.isArray(state.leads) ? state.leads : [];
  const rawIntimations = Array.isArray(state.intimations) ? state.intimations : [];
  const rawTasks = Array.isArray(state.tasks) ? state.tasks : [];
  const rawAgenda = Array.isArray(state.agenda) ? state.agenda : [];
  const rawDocuments = Array.isArray(state.documents) ? state.documents : [];
  const rawCustomPrompts = Array.isArray(state.customPrompts) ? state.customPrompts : [];
  const rawAudit = Array.isArray(state.audit) ? state.audit : [];

  const processContextHash = sectionCache
    ? fastHash(rawProcesses.map(item => [item?.id, item?.number, item?.protocol, item?.client, item?.name, item?.court]))
    : '';
  const contactOwnerHash = sectionCache
    ? fastHash(rawContacts.map(item => [item?.id, item?.name]))
    : '';

  let contacts = null;
  let processes = null;
  let processesByNumber = null;
  const ensureLookups = () => {
    if (!contacts) contacts = new Map(rawContacts.map(item => [item?.id, item]));
    if (!processes) processes = new Map(rawProcesses.map(item => [item?.id, item]));
    if (!processesByNumber) {
      processesByNumber = new Map(
        rawProcesses.map(item => [processNumberDigits(item?.number || item?.protocol), item]).filter(([number]) => number)
      );
    }
  };

  let processedCount = 0;
  const maybeYield = async () => {
    processedCount += 1;
    if (yieldEvery > 0 && processedCount % yieldEvery === 0) {
      await yieldEventLoop();
    }
  };

  const runSection = async (name, key, builder) => {
    if (sectionCache) {
      const cached = sectionCache.get(name);
      if (cached && cached.key === key) {
        entries.push(...cached.entries);
        return;
      }
    }
    const sectionEntries = (await builder()).filter(Boolean);
    if (sectionCache) sectionCache.set(name, { key, entries: sectionEntries });
    entries.push(...sectionEntries);
  };

  await runSection('processes', sectionCache ? fastHash(rawProcesses) : '', async () => {
    const out = [];
    for (const item of rawProcesses) {
      if (!item || typeof item !== 'object') continue;
      out.push(makeEntry({
        entityType: 'process',
        id: item.id,
        title: item.number || item.client || 'Processo sem número',
        context: joinContext(item.client, item.court, item.phase || item.stage),
        fields: compactFields([
          field('number', 'Número CNJ', item.number, 10),
          field('numberDigits', 'Número CNJ sem pontuação', processNumberDigits(item.number), 10),
          field('originNumbers', 'Números anteriores', joinContext(...(Array.isArray(item.originNumbers) ? item.originNumbers : []), ...(Array.isArray(item.originNumbers) ? item.originNumbers.map(processNumberDigits) : [])), 8),
          field('client', 'Cliente', item.client, 8),
          field('opponent', 'Parte contrária', item.opponent || item.opposingParty, 6),
          field('court', 'Tribunal ou unidade', joinContext(item.court, item.district, item.unit), 6),
          field('classification', 'Classe ou fase', joinContext(item.actionType, item.group, item.phase, item.stage), 5),
          field('lastMovement', 'Último andamento', item.lastMovement, 4),
          field('judicialParties', 'Partes e representantes', processPartyContext(item), 4),
          field('movements', 'Histórico de andamentos', processMovementContext(item), 3),
          field('subject', 'Assunto processual', item.subject, 4),
          field('metadata', 'Metadados processuais', joinContext(item.oldNumber, item.folder, item.nb, item.protocol), 3),
          field('status', 'Monitoramento', joinContext(item.status, item.monitoring), 2)
        ])
      }));
      (Array.isArray(item.movements) ? item.movements : []).slice(0, 80).forEach((movement, index) => {
        if (!movement || typeof movement !== 'object') return;
        out.push(makeEntry({
          entityType: 'movement', target: 'process', id: item.id, keyId: `${item.id}:${movement.id || movement.eventNumber || movement.code || index}`,
          title: movement.description || movement.text || movement.name || 'Movimentação processual',
          context: processSearchContext(item),
          fields: compactFields([field('movement', 'Movimentação judicial', joinContext(movement.description || movement.text || movement.name, movement.detail, movement.complement), 8), field('process', 'Processo e cliente', processSearchContext(item), 7)])
        }));
      });
      (Array.isArray(item.expenses) ? item.expenses : []).slice(0, 80).forEach((expense, index) => {
        if (!expense || typeof expense !== 'object') return;
        out.push(makeEntry({
          entityType: 'financial', target: 'financial', id: item.id, keyId: `${item.id}:expense:${expense.id || index}`,
          title: expense.description || expense.title || 'Despesa processual', context: processFinancialSearchContext(item),
          fields: compactFields([field('description', 'Lançamento financeiro', joinContext(expense.description, expense.status, expense.amount, expense.date), 8), field('process', 'Processo e cliente', processFinancialSearchContext(item), 7)])
        }));
      });
      (Array.isArray(item.feeInstallments) ? item.feeInstallments : []).slice(0, 120).forEach((installment, index) => {
        if (!installment || typeof installment !== 'object') return;
        out.push(makeEntry({
          entityType: 'financial', target: 'financial', id: item.id, keyId: `${item.id}:installment:${installment.id || index}`,
          title: installment.description || 'Parcela de honorários', context: processFinancialSearchContext(item),
          fields: compactFields([field('installment', 'Parcela de honorários', joinContext(installment.description, installment.status, installment.amount, installment.dueDate), 8), field('process', 'Processo e cliente', processFinancialSearchContext(item), 7)])
        }));
      });
      (Array.isArray(item.receipts) ? item.receipts : []).slice(0, 120).forEach((receipt, index) => {
        if (!receipt || typeof receipt !== 'object') return;
        out.push(makeEntry({
          entityType: 'financial', target: 'financial', id: item.id, keyId: `${item.id}:receipt:${receipt.id || index}`,
          title: receipt.description || 'Recebimento de honorários', context: processFinancialSearchContext(item),
          fields: compactFields([field('receipt', 'Recebimento de honorários', joinContext(receipt.description, receipt.status, receipt.amount, receipt.date), 8), field('process', 'Processo e cliente', processFinancialSearchContext(item), 7)])
        }));
      });
      if (hasFinancialTerms(item)) out.push(makeEntry({
        entityType: 'financial', target: 'financial', id: item.id, keyId: `${item.id}:terms`,
        title: 'Honorários e requisições do processo', context: processFinancialSearchContext(item),
        fields: compactFields([field('terms', 'Honorários e financeiro', joinContext(item.feeType, item.feePercentage, item.feeAmount, item.feeMonthly, item.feeStatus, item.requisitionType, item.requisitionAmount, item.requisitionStatus), 6), field('process', 'Processo e cliente', processFinancialSearchContext(item), 7)])
      }));
      await maybeYield();
    }
    return out;
  });

  await runSection('contacts', sectionCache ? fastHash(rawContacts) : '', async () => {
    const out = [];
    for (const item of rawContacts) {
      if (!item || typeof item !== 'object') continue;
      out.push(makeEntry({
        entityType: 'contact',
        id: item.id,
        title: item.name || 'Contato',
        context: joinContext(item.contactRole || item.role, item.city, item.state),
        fields: compactFields([
          field('name', 'Nome', item.name, 10),
          field('role', 'Papel', item.contactRole || item.role, 6),
          field('document', 'Documento cadastral', item.document, 6),
          field('cpfCnpj', 'CPF ou CNPJ', joinContext(item.cpf, item.cnpj, item.cpfCnpj), 7),
          field('cpfCnpjDigits', 'CPF ou CNPJ sem pontuação', String(item.document || item.cpf || item.cnpj || item.cpfCnpj || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase(), 7),
          field('contact', 'Contato', joinContext(item.mobile, item.phone, item.email), 5),
          field('location', 'Localidade', joinContext(item.city, item.state), 4),
          field('origin', 'Origem', item.leadOrigin || item.origin, 3),
          field('profession', 'Profissão', item.profession, 2)
        ])
      }));
      await maybeYield();
    }
    return out;
  });

  await runSection('leads', sectionCache ? fastHash(rawLeads) : '', async () => {
    const out = [];
    for (const item of rawLeads) {
      if (!item || typeof item !== 'object') continue;
      out.push(makeEntry({
        entityType: 'lead',
        id: item.id,
        title: item.client || 'Atendimento sem interessado',
        context: joinContext(item.serviceType, item.status, item.responsible),
        fields: compactFields([
          field('client', 'Cliente ou interessado', item.client, 10),
          field('serviceType', 'Serviço jurídico', item.serviceType, 7),
          field('status', 'Status', item.status, 5),
          field('origin', 'Origem', item.origin, 4),
          field('responsible', 'Responsável', item.responsible, 4),
          field('notes', 'Relato do atendimento', item.notes, 2)
        ])
      }));
      await maybeYield();
    }
    return out;
  });

  await runSection('intimations', sectionCache ? `${fastHash(rawIntimations)}|${processContextHash}` : '', async () => {
    ensureLookups();
    const out = [];
    for (const item of rawIntimations) {
      // Alias de fusão é registro absorvido: não entra no índice para o resultado nunca
      // abrir uma publicação que o painel esconde.
      if (!item || item.mergedInto) continue;
      const process = relatedProcess(item, processes, processesByNumber);
      out.push(makeEntry({
        entityType: 'publication',
        target: 'intimation',
        id: item.id,
        title: item.title || 'Publicação',
        context: joinContext(processSearchContext(process), item.process, item.client, item.court),
        fields: compactFields([
          field('title', 'Título', item.title, 10),
          field('process', 'Processo', item.process, 8),
          field('client', 'Cliente', item.client, 6),
          field('court', 'Tribunal', item.court, 5),
          field('text', 'Conteúdo da publicação', item.text, 3),
          field('source', 'Fonte ou categoria', joinContext(item.source, item.category, item.term), 2)
        ])
      }));
      for (const note of Array.isArray(item.workNotes) ? item.workNotes : []) {
        if (!note || typeof note !== 'object') continue;
        out.push(makeEntry({
          entityType: 'note', target: 'intimation', id: item.id, keyId: `${item.id}:${note.id || note.createdAt || out.length}`,
          title: 'Nota interna da publicação', context: joinContext(processSearchContext(process), item.title, note.createdBy),
          fields: compactFields([field('note', 'Nota interna', note.text, 8), field('publication', 'Publicação relacionada', item.title, 5)])
        }));
      }
      await maybeYield();
    }
    return out;
  });

  await runSection('tasks', sectionCache ? `${fastHash(rawTasks)}|${processContextHash}` : '', async () => {
    ensureLookups();
    const out = [];
    for (const item of rawTasks) {
      // Tarefa absorvida numa consolidação de prazo não é indexada: a busca mostra o trabalho
      // vivo, não a duplicata que o painel já esconde.
      if (!item || item.active === false || item.absorbedInto) continue;
      const process = relatedProcess(item, processes, processesByNumber);
      out.push(makeEntry({
        entityType: 'task',
        id: item.id,
        title: item.title || 'Tarefa',
        context: joinContext(processSearchContext(process), item.client, item.process, item.responsible),
        fields: compactFields([
          field('title', 'Título', item.title, 10),
          field('description', 'Descrição', item.description, 5),
          field('client', 'Cliente', item.client, 6),
          field('process', 'Processo', item.process, 7),
          field('responsible', 'Responsável', item.responsible, 4),
          field('status', 'Estado da tarefa', joinContext(item.status, item.priority, item.deadline), 3)
        ])
      }));
      await maybeYield();
    }
    return out;
  });

  await runSection('agenda', sectionCache ? `${fastHash(rawAgenda)}|${processContextHash}` : '', async () => {
    ensureLookups();
    const out = [];
    for (const item of rawAgenda) {
      if (!item || typeof item !== 'object') continue;
      const process = relatedProcess(item, processes, processesByNumber);
      out.push(makeEntry({
        entityType: 'appointment', target: 'agenda', id: item.id, title: item.title || 'Compromisso',
        context: joinContext(processSearchContext(process), item.client, item.date, item.time),
        fields: compactFields([
          field('title', 'Compromisso', item.title, 10), field('process', 'Processo e cliente', processSearchContext(process), 7),
          field('notes', 'Observações', item.notes || item.description, 4), field('date', 'Data e horário', joinContext(item.date, item.time), 3)
        ])
      }));
      await maybeYield();
    }
    return out;
  });

  await runSection('documents', sectionCache ? `${fastHash(rawDocuments)}|${processContextHash}|${contactOwnerHash}` : '', async () => {
    ensureLookups();
    const validDocs = rawDocuments.filter(item => item && typeof item === 'object');
    return Promise.all(validDocs.map(item => documentEntry(item, {
      contacts,
      processes,
      processesByNumber,
      loadOcrText,
      ocrCache
    })));
  });

  await runSection('prompts', sectionCache ? `${fastHash(rawCustomPrompts)}|${fastHash(defaultPrompts)}` : '', async () => {
    const out = [];
    const prompts = new Map();
    for (const item of defaultPrompts || []) if (item?.id) prompts.set(item.id, item);
    for (const item of rawCustomPrompts) if (item?.id) prompts.set(item.id, item);
    for (const item of prompts.values()) {
      out.push(makeEntry({
        entityType: 'prompt',
        id: item.id,
        title: item.title || 'Prompt jurídico',
        context: joinContext(item.category, item.type, (item.tags || []).join(', ')),
        fields: compactFields([
          field('title', 'Título', item.title, 10),
          field('description', 'Descrição', item.description, 6),
          field('category', 'Categoria', joinContext(item.category, item.type, (item.tags || []).join(' ')), 4),
          field('prompt', 'Conteúdo do prompt', item.prompt, 2)
        ])
      }));
      await maybeYield();
    }
    return out;
  });

  await runSection('audit', sectionCache ? fastHash(rawAudit) : '', async () => {
    const out = [];
    for (const item of rawAudit) {
      if (!item || typeof item !== 'object') continue;
      const auditActor = item.actor || item.user || '';
      const auditDetail = item.detail || item.details || '';
      const auditAt = item.at || item.timestamp || '';
      out.push(makeEntry({
        entityType: 'audit',
        id: item.id || `${auditAt}-${item.action || ''}`,
        title: item.action || 'Registro de auditoria',
        context: joinContext(auditActor, recordDate(auditAt)),
        fields: compactFields([
          field('action', 'Ação auditada', item.action, 10),
          field('actor', 'Responsável', auditActor, 5),
          field('detail', 'Detalhe minimizado', auditDetail, 3),
          field('date', 'Data', recordDate(auditAt), 2)
        ])
      }));
      await maybeYield();
    }
    return out;
  });

  return entries.filter(Boolean);
}

function hasFinancialTerms(process) {
  return ['feeType', 'feePercentage', 'feeAmount', 'feeMonthly', 'feeStatus', 'requisitionType', 'requisitionAmount', 'requisitionStatus']
    .some(key => process?.[key] !== undefined && process?.[key] !== null && String(process[key]).trim() !== '' && process[key] !== 'none');
}

function healthySnapshot(snapshot) {
  return snapshot
    && snapshot.version === SEARCH_INDEX_VERSION
    && Array.isArray(snapshot.entries)
    && snapshot.entries.every(entry => entry && typeof entry.key === 'string' && Array.isArray(entry.fields));
}

function snippet(value, tokens, maxLength = 190) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  const normalized = normalizeSearchText(text);
  const positions = tokens.map(token => normalized.indexOf(token)).filter(position => position >= 0);
  const matchAt = positions.length ? Math.min(...positions) : 0;
  const start = Math.max(0, matchAt - 55);
  const end = Math.min(text.length, start + maxLength);
  return `${start ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

function rankEntry(entry, tokens, normalizedQuery) {
  if (!tokens.every(token => entry.searchable.includes(token))) return null;
  let score = 0;
  let bestField = null;
  let bestFieldScore = -1;
  for (const indexedField of entry.fields) {
    let fieldScore = 0;
    for (const token of tokens) {
      if (!indexedField.normalized.includes(token)) continue;
      fieldScore += indexedField.weight;
      if (indexedField.normalized === token) fieldScore += indexedField.weight * 2;
      else if (indexedField.normalized.startsWith(token)) fieldScore += indexedField.weight;
    }
    score += fieldScore;
    if (fieldScore > bestFieldScore) {
      bestField = indexedField;
      bestFieldScore = fieldScore;
    }
  }
  const normalizedTitle = normalizeSearchText(entry.title);
  if (normalizedTitle === normalizedQuery) score += 120;
  else if (normalizedTitle.startsWith(normalizedQuery)) score += 50;
  else if (normalizedTitle.includes(normalizedQuery)) score += 25;
  return { score, bestField: bestField || entry.fields[0] };
}

export class SearchIndex {
  constructor({ defaultPrompts = [], loadOcrText = async () => '', snapshot = null, now = () => new Date().toISOString() } = {}) {
    this.defaultPrompts = defaultPrompts;
    this.loadOcrText = loadOcrText;
    this.snapshot = snapshot;
    this.ocrCache = new Map();
    this._sectionCache = new Map();
    this.now = now;
    this._inFlight = null;
  }

  get status() {
    return healthySnapshot(this.snapshot)
      ? { healthy: true, version: this.snapshot.version, sourceRevision: this.snapshot.sourceRevision, entryCount: this.snapshot.entries.length, generatedAt: this.snapshot.generatedAt }
      : { healthy: false, version: SEARCH_INDEX_VERSION, sourceRevision: null, entryCount: 0, generatedAt: null };
  }

  async ensure({ state = {}, revision = null } = {}) {
    while (true) {
      if (healthySnapshot(this.snapshot) && this.snapshot.sourceRevision === revision) {
        return { rebuilt: false, synchronized: false, reason: 'current', ...this.status, changes: { added: 0, updated: 0, removed: 0, reused: this.snapshot.entries.length } };
      }
      if (this._inFlight) {
        if (this._inFlight.revision === revision) {
          return this._inFlight.promise;
        }
        await this._inFlight.promise.catch(() => {});
        continue;
      }
      const run = !healthySnapshot(this.snapshot)
        ? this._performRebuild({ state, revision, reason: this.snapshot ? 'corrupt' : 'missing' })
        : this.synchronize({ state, revision });
      const promise = run.finally(() => {
        if (this._inFlight?.promise === promise) this._inFlight = null;
      });
      this._inFlight = { revision, promise };
      return promise;
    }
  }

  async synchronize({ state = {}, revision = null } = {}) {
    const previous = healthySnapshot(this.snapshot) ? new Map(this.snapshot.entries.map(entry => [entry.key, entry])) : new Map();
    const nextEntries = await buildSearchEntries(state, {
      defaultPrompts: this.defaultPrompts,
      loadOcrText: this.loadOcrText,
      ocrCache: this.ocrCache,
      sectionCache: this._sectionCache
    });
    pruneOcrCache(this.ocrCache, state);
    const next = new Map();
    const changes = { added: 0, updated: 0, removed: 0, reused: 0 };
    for (const entry of nextEntries) {
      const existing = previous.get(entry.key);
      if (!existing) changes.added += 1;
      else if (existing === entry || existing.fingerprint === entry.fingerprint) {
        changes.reused += 1;
        next.set(entry.key, existing);
        continue;
      } else {
        changes.updated += 1;
      }
      next.set(entry.key, entry);
    }
    for (const key of previous.keys()) if (!next.has(key)) changes.removed += 1;
    this.snapshot = {
      version: SEARCH_INDEX_VERSION,
      sourceRevision: revision,
      generatedAt: this.now(),
      entries: [...next.values()]
    };
    return { rebuilt: false, synchronized: true, reason: 'revision-changed', ...this.status, changes };
  }

  async _performRebuild({ state = {}, revision = null, reason = 'explicit' } = {}) {
    const nextOcrCache = new Map();
    const nextSectionCache = new Map();
    const entries = await buildSearchEntries(state, {
      defaultPrompts: this.defaultPrompts,
      loadOcrText: this.loadOcrText,
      ocrCache: nextOcrCache,
      sectionCache: nextSectionCache
    });
    pruneOcrCache(nextOcrCache, state);
    this.ocrCache = nextOcrCache;
    this._sectionCache = nextSectionCache;
    this.snapshot = {
      version: SEARCH_INDEX_VERSION,
      sourceRevision: revision,
      generatedAt: this.now(),
      entries
    };
    return { rebuilt: true, synchronized: true, reason, ...this.status, changes: { added: entries.length, updated: 0, removed: 0, reused: 0 } };
  }

  async rebuild({ state = {}, revision = null, reason = 'explicit' } = {}) {
    while (this._inFlight) {
      await this._inFlight.promise.catch(() => {});
    }
    const promise = this._performRebuild({ state, revision, reason }).finally(() => {
      if (this._inFlight?.promise === promise) this._inFlight = null;
    });
    this._inFlight = { revision, promise };
    return promise;
  }

  search(query, { limit = SEARCH_RESULT_LIMIT, canInclude = null } = {}) {
    if (!healthySnapshot(this.snapshot)) return [];
    const normalizedQuery = normalizeSearchText(query).slice(0, 160);
    const tokens = [...new Set(normalizedQuery.split(' ').filter(token => token.length >= 2))];
    if (!tokens.length) return [];
    // `slice(0, safeLimit)` truncava limites fracionários; o loop que encerra ao
    // completar o limite deve preservar a mesma semântica anterior.
    const safeLimit = Math.floor(Math.max(1, Math.min(30, Number(limit) || SEARCH_RESULT_LIMIT)));
    const matches = [];
    for (const entry of this.snapshot.entries) {
      const rank = rankEntry(entry, tokens, normalizedQuery);
      if (rank) matches.push({ entry, rank });
    }
    matches.sort((left, right) => right.rank.score - left.rank.score
      || ENTITY_ORDER[left.entry.entityType] - ENTITY_ORDER[right.entry.entityType]
      || left.entry.title.localeCompare(right.entry.title, 'pt-BR'));
    // O predicado de acesso pode descartar resultados: segue a ordem ranqueada e
    // encerra ao completar o limite, sem avaliar o restante do índice à toa.
    const results = [];
    for (const { entry, rank } of matches) {
      const item = {
        entityType: entry.entityType,
        target: entry.target,
        id: entry.id,
        title: entry.title,
        context: entry.context,
        snippet: snippet(rank.bestField?.value || entry.context || entry.title, tokens),
        matchedField: rank.bestField?.label || 'Conteúdo',
        relevance: rank.score
      };
      if (typeof canInclude === 'function' && !canInclude(item)) continue;
      results.push(item);
      if (results.length >= safeLimit) break;
    }
    return results;
  }
}
