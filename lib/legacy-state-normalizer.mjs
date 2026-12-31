/**
 * Leitura tolerante de estados antigos.
 *
 * Usado apenas ao ABRIR um estado (migração, partida do servidor, restauração de backup
 * de schema anterior). `POST /api/state` continua passando pela validação estrita.
 *
 * Regras:
 * - nenhum valor é descartado em silêncio: o original fica em `legacy<Campo>` no próprio
 *   registro, ou o registro inteiro vai para `report.isolated`;
 * - todo ajuste entra em `report.adjustments` com coleção, `id` e campo, sem o conteúdo.
 */
import { createHash } from 'node:crypto';
import { CalculationRecordError, MAX_CALCULATIONS, validateCalculationRecord } from './calc/persistence.mjs';
import { MAX_SUSPENSIONS, normalizeSuspension } from '../js/core/suspension-calendar.js';
import {
  AGENDA_LONG_TEXT_FIELDS,
  AGENDA_SHORT_TEXT_FIELDS,
  CONTACT_LONG_TEXT_FIELDS,
  CONTACT_SHORT_TEXT_FIELDS,
  FINANCE_ID_COLLECTIONS,
  FINANCE_NOTES_MAX_LENGTH,
  FINANCE_TAG_LIMIT,
  FINANCE_TAG_MAX_LENGTH,
  MAX_FINANCE_DESCRIPTION_LENGTH,
  MAX_FINANCE_SUBITEMS,
  MAX_IMPORT_RULES,
  MAX_LEAD_NOTES_LENGTH,
  MAX_LEAD_TEXT_LENGTH,
  MAX_RECORD_NOTES_LENGTH,
  MAX_RECORD_SHORT_TEXT_LENGTH,
  MAX_RECURRING_EXPENSES,
  NESTED_FINANCE_FIELDS,
  NESTED_FINANCE_STATUS_RULES,
  PROCESS_DATE_FIELDS,
  PROCESS_LONG_TEXT_FIELDS,
  PROCESS_MONEY_FIELDS,
  PROCESS_SHORT_TEXT_FIELDS,
  RECORD_PROBLEM_FINDERS,
  STATE_ARRAY_COLLECTIONS,
  TASK_LONG_TEXT_FIELDS,
  TASK_SHORT_TEXT_FIELDS,
  VALID_FINANCIAL_ENTRY_STATUSES,
  VALID_LEAD_STATUSES,
  normalizeNestedFinanceStatus,
  isOptionalFiniteNonNegative,
  isOptionalIntInRange,
  isOptionalPercentage,
  isPlainRecord,
  isValidCalendarIsoDate
} from './state-record-rules.mjs';

const MAX_RECORD_ID_LENGTH = 160;
const OBJECT_COLLECTIONS = Object.freeze([
  'terms', 'sources', 'processes', 'tasks', 'contacts', 'intimations', 'documents', 'agenda', 'audit',
  'financialEntries', 'officeExpenses', 'officeRecurringExpenses', 'officeImportRules', 'officeTeams',
  'officeRoles', 'communications', 'leads'
]);
const DASHBOARD_WIDGET_IDS = new Set(['attention', 'metrics', 'tasks', 'widgets', 'inbox', 'insights']);

export function createNormalizationReport() {
  return { adjustments: [], isolated: [] };
}

function shortHash(value) {
  return createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex').slice(0, 12);
}

function isBlank(value) {
  return value === undefined || value === null || value === '';
}

function legacyKey(field) {
  return `legacy${field.charAt(0).toUpperCase()}${field.slice(1)}`;
}

function recordId(record) {
  return isPlainRecord(record) && !isBlank(record.id) ? String(record.id).slice(0, 120) : null;
}

function note(report, collection, record, field, action) {
  report.adjustments.push({ collection, id: recordId(record), field, action });
}

function isolate(report, collection, record, index, reason) {
  report.isolated.push({ collection, id: recordId(record), index, reason, record });
  report.adjustments.push({ collection, id: recordId(record), field: null, action: 'isolado' });
}

// Substitui um valor preservando o original no próprio registro (precedente: `legacyStatus`).
function replaceValue(target, field, value, context, action) {
  const key = legacyKey(field);
  if (target[key] === undefined && !isBlank(target[field])) target[key] = target[field];
  target[field] = value;
  note(context.report, context.collection, context.owner, context.path ? `${context.path}.${field}` : field, action);
}

/** Fonte sem `id` recebe um identificador estável derivado do próprio conteúdo. */
export function sourceIdFor(source) {
  const id = String(source?.id ?? '').trim();
  return id || `source-legacy-${shortHash(source)}`;
}

/** `R$ 1.500,00`, `1.500,00`, `1,500.00` ou `1500` → número; texto sem valor → null. */
export function parseLegacyMoney(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const compact = value.replace(/r\$/i, '').replace(/[\s\u00a0]/g, '');
  const match = /^(-?)(\d[\d.,]*)$/.exec(compact);
  if (!match) return null;
  let digits = match[2];
  const lastComma = digits.lastIndexOf(',');
  const lastDot = digits.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    digits = lastComma > lastDot
      ? digits.replace(/\./g, '').replace(',', '.')
      : digits.replace(/,/g, '');
  } else if (lastComma >= 0) {
    digits = /^\d{1,3}(?:,\d{3}){2,}$/.test(digits) ? digits.replace(/,/g, '') : digits.replace(',', '.');
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(digits)) {
    digits = digits.replace(/\./g, '');
  }
  const parsed = Number(digits);
  if (!Number.isFinite(parsed)) return null;
  return match[1] ? -parsed : parsed;
}

function parseLegacyDate(value) {
  const text = String(value ?? '').trim();
  const brazilian = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\D|$)/.exec(text);
  if (!brazilian) return '';
  const iso = `${brazilian[3]}-${brazilian[2].padStart(2, '0')}-${brazilian[1].padStart(2, '0')}`;
  return isValidCalendarIsoDate(iso) ? iso : '';
}

function normalizeMoney(target, field, context, { required = false } = {}) {
  const current = target[field];
  if (required ? (typeof current === 'number' && Number.isFinite(current) && current >= 0) : isOptionalFiniteNonNegative(current)) return;
  const parsed = parseLegacyMoney(current);
  // Valor negativo não é honorário nem despesa: vira zero, com o original preservado.
  const next = parsed === null ? (required ? 0 : null) : Math.max(0, parsed);
  replaceValue(target, field, next, context, 'valor corrigido');
}

function normalizePercentage(target, field, context) {
  if (isOptionalPercentage(target[field])) return;
  const parsed = parseLegacyMoney(typeof target[field] === 'string' ? target[field].replace('%', '') : target[field]);
  replaceValue(target, field, parsed !== null && parsed >= 0 && parsed <= 100 ? parsed : null, context, 'percentual corrigido');
}

function normalizeText(target, field, limit, context) {
  const current = target[field];
  if (current === undefined || current === null) return;
  if (typeof current !== 'string') {
    const text = ['number', 'boolean'].includes(typeof current) ? String(current) : '';
    replaceValue(target, field, text.slice(0, limit), context, 'texto corrigido');
  } else if (current.length > limit) {
    replaceValue(target, field, current.slice(0, limit), context, 'texto encurtado');
  }
}

function normalizeDate(target, field, context) {
  if (isBlank(target[field]) || isValidCalendarIsoDate(target[field])) return;
  replaceValue(target, field, parseLegacyDate(target[field]), context, 'data corrigida');
}

/**
 * Datas estritas legadas em DD/MM/AAAA viram ISO preservando o original em `legacy<Campo>`.
 * Valor realmente inválido fica intacto para a validação estrita isolar o registro.
 */
function normalizeStrictLegacyDate(target, field, context) {
  const current = target[field];
  if (isBlank(current) || isValidCalendarIsoDate(current)) return;
  const iso = parseLegacyDate(current);
  if (iso) replaceValue(target, field, iso, context, 'data corrigida');
}

function normalizeId(target, prefix, context, { required = false, limit = MAX_RECORD_ID_LENGTH } = {}) {
  const current = target.id;
  if (current === undefined && !required) return;
  if (typeof current === 'string' && current.trim() && current.length <= limit) return;
  const numeric = typeof current === 'number' && Number.isFinite(current);
  replaceValue(target, 'id', numeric ? String(current) : `${prefix}-legacy-${shortHash(target)}`, context, 'identificador corrigido');
}

function normalizeInteger(target, field, min, max, context) {
  if (isOptionalIntInRange(target[field], min, max)) return;
  const parsed = Number(target[field]);
  replaceValue(target, field, Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : null, context, 'número corrigido');
}

function normalizeFinanceOrganization(target, context) {
  const { tags } = target;
  const validTags = Array.isArray(tags) && tags.length <= FINANCE_TAG_LIMIT
    && tags.every(tag => typeof tag === 'string' && tag.trim() && tag.length <= FINANCE_TAG_MAX_LENGTH);
  if (tags !== undefined && !validTags) {
    const next = (Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(',') : [])
      .filter(tag => typeof tag === 'string' && tag.trim())
      .map(tag => tag.trim().slice(0, FINANCE_TAG_MAX_LENGTH))
      .slice(0, FINANCE_TAG_LIMIT);
    replaceValue(target, 'tags', next, context, 'etiquetas corrigidas');
  }
  if (target.notes === null) target.notes = '';
  normalizeText(target, 'notes', FINANCE_NOTES_MAX_LENGTH, context);
}

function normalizeNestedFinance(record, collection, report) {
  for (const field of NESTED_FINANCE_FIELDS) {
    const items = record[field];
    if (items === undefined) continue;
    const context = { report, collection, owner: record };
    if (!Array.isArray(items)) {
      replaceValue(record, field, [], context, 'lista corrigida');
      continue;
    }
    const kept = [];
    items.forEach((item, index) => {
      if (!isPlainRecord(item)) {
        if (item !== null && item !== undefined) isolate(report, `${collection}.${field}`, { id: recordId(record), item }, index, 'Item não reconhecido.');
        else note(report, collection, record, `${field}[${index}]`, 'item vazio removido');
        return;
      }
      if (kept.length >= MAX_FINANCE_SUBITEMS) {
        isolate(report, `${collection}.${field}`, item, index, `Lista excede ${MAX_FINANCE_SUBITEMS} itens.`);
        return;
      }
      const itemContext = { ...context, path: `${field}[${index}]` };
      normalizeId(item, 'item', itemContext);
      normalizeText(item, 'description', MAX_FINANCE_DESCRIPTION_LENGTH, itemContext);
      normalizeMoney(item, 'amount', itemContext);
      if (!isBlank(item.status) && !NESTED_FINANCE_STATUS_RULES[field].valid.has(item.status)) {
        replaceValue(item, 'status', normalizeNestedFinanceStatus(field, item.status), itemContext, 'situação corrigida');
      }
      for (const dateField of ['date', 'dueDate']) normalizeDate(item, dateField, itemContext);
      kept.push(item);
    });
    record[field] = kept;
  }
}

const RECORD_NORMALIZERS = Object.freeze({
  leads(lead, context) {
    normalizeId(lead, 'lead', context);
    // `client` é opcional, mas a validação não aceita null nesse campo.
    if (lead.client === null) lead.client = '';
    for (const field of ['client', 'name', 'serviceType', 'origin', 'responsible']) normalizeText(lead, field, MAX_LEAD_TEXT_LENGTH, context);
    normalizeText(lead, 'notes', MAX_LEAD_NOTES_LENGTH, context);
    normalizeMoney(lead, 'estimatedFee', context);
    normalizeDate(lead, 'registeredAt', context);
    if (!isBlank(lead.status) && !VALID_LEAD_STATUSES.has(lead.status)) {
      const trimmed = String(lead.status).trim();
      if (!lead.legacyStatus) lead.legacyStatus = trimmed;
      lead.status = VALID_LEAD_STATUSES.has(trimmed) ? trimmed : 'novo';
      note(context.report, context.collection, lead, 'status', 'situação corrigida');
    }
  },
  processes(proc, context) {
    for (const field of PROCESS_SHORT_TEXT_FIELDS) normalizeText(proc, field, MAX_RECORD_SHORT_TEXT_LENGTH, context);
    for (const field of PROCESS_LONG_TEXT_FIELDS) normalizeText(proc, field, MAX_RECORD_NOTES_LENGTH, context);
    for (const field of PROCESS_MONEY_FIELDS) normalizeMoney(proc, field, context);
    normalizePercentage(proc, 'feePercentage', context);
    for (const field of PROCESS_DATE_FIELDS) normalizeStrictLegacyDate(proc, field, context);
    normalizeNestedFinance(proc, context.collection, context.report);
  },
  contacts(contact, context) {
    for (const field of CONTACT_SHORT_TEXT_FIELDS) normalizeText(contact, field, MAX_RECORD_SHORT_TEXT_LENGTH, context);
    for (const field of CONTACT_LONG_TEXT_FIELDS) normalizeText(contact, field, MAX_RECORD_NOTES_LENGTH, context);
    normalizeNestedFinance(contact, context.collection, context.report);
  },
  tasks(task, context) {
    for (const field of TASK_SHORT_TEXT_FIELDS) normalizeText(task, field, MAX_RECORD_SHORT_TEXT_LENGTH, context);
    for (const field of TASK_LONG_TEXT_FIELDS) normalizeText(task, field, MAX_RECORD_NOTES_LENGTH, context);
  },
  agenda(event, context) {
    for (const field of AGENDA_SHORT_TEXT_FIELDS) normalizeText(event, field, MAX_RECORD_SHORT_TEXT_LENGTH, context);
    for (const field of AGENDA_LONG_TEXT_FIELDS) normalizeText(event, field, MAX_RECORD_NOTES_LENGTH, context);
  },
  financialEntries(entry, context) {
    normalizeId(entry, 'finance', context);
    normalizeText(entry, 'description', MAX_FINANCE_DESCRIPTION_LENGTH, context);
    normalizeMoney(entry, 'amount', context);
    if (!isBlank(entry.status) && !VALID_FINANCIAL_ENTRY_STATUSES.has(entry.status)) replaceValue(entry, 'status', 'pendente', context, 'situação corrigida');
    for (const field of ['date', 'dueDate', 'paidAt']) normalizeDate(entry, field, context);
    normalizeInteger(entry, 'installments', 1, 360, context);
    normalizeInteger(entry, 'recurrenceMonths', 1, 120, context);
    normalizeFinanceOrganization(entry, context);
  },
  officeExpenses(expense, context) {
    normalizeId(expense, 'expense', context, { required: true, limit: Infinity });
    if (typeof expense.description !== 'string' || !expense.description.trim()) {
      replaceValue(expense, 'description', 'Despesa sem descrição', context, 'texto corrigido');
    }
    normalizeMoney(expense, 'amount', context, { required: true });
    if (!['pendente', 'pago', 'reembolsado'].includes(expense.status)) {
      replaceValue(expense, 'status', expense.status === 'paga' ? 'pago' : 'pendente', context, 'situação corrigida');
    }
    normalizeDate(expense, 'date', context);
    normalizeFinanceOrganization(expense, context);
  }
});

/** Remove itens que não são registros; conteúdo não vazio é isolado, nunca apagado. */
export function sanitizeRecordCollections(state, report = createNormalizationReport()) {
  if (!isPlainRecord(state)) return report;
  for (const collection of OBJECT_COLLECTIONS) {
    if (!Array.isArray(state[collection])) continue;
    state[collection] = state[collection].filter((item, index) => {
      if (isPlainRecord(item)) return true;
      if (isBlank(item)) report.adjustments.push({ collection, id: null, field: null, action: `item vazio removido (posição ${index + 1})` });
      else isolate(report, collection, item, index, 'Item não reconhecido como registro.');
      return false;
    });
  }
  return report;
}

export function normalizeLegacyLeadStatuses(state) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.leads)) return state;
  for (const lead of state.leads) {
    if (!lead || typeof lead !== 'object' || Array.isArray(lead)) continue;
    if (typeof lead.status === 'string') {
      const trimmed = lead.status.trim();
      if (trimmed && !VALID_LEAD_STATUSES.has(trimmed)) {
        if (!lead.legacyStatus) lead.legacyStatus = trimmed;
        lead.status = 'novo';
      }
    }
  }
  return state;
}

function calculationProblem(record) {
  try {
    validateCalculationRecord(record);
    return null;
  } catch (error) {
    if (error instanceof CalculationRecordError) return error.message;
    throw error;
  }
}

function isolateInvalidRecords(state, report) {
  const finders = { ...RECORD_PROBLEM_FINDERS, calculations: calculationProblem };
  const limits = { officeRecurringExpenses: MAX_RECURRING_EXPENSES, officeImportRules: MAX_IMPORT_RULES, calculations: MAX_CALCULATIONS };
  for (const [collection, findProblem] of Object.entries(finders)) {
    if (!Array.isArray(state[collection])) continue;
    let kept = 0;
    state[collection] = state[collection].filter((record, index) => {
      const problem = findProblem(record)
        || (limits[collection] && kept >= limits[collection] ? `Coleção excede o limite de ${limits[collection]} registros.` : null);
      if (problem) {
        isolate(report, collection, record, index, problem);
        return false;
      }
      kept += 1;
      return true;
    });
  }
}

function normalizeSettings(state, report) {
  for (const field of ['settings', 'configuration']) {
    if (state[field] === undefined || isPlainRecord(state[field])) continue;
    if (!isBlank(state[field])) isolate(report, field, state[field], 0, 'Configuração em formato não reconhecido.');
    state[field] = {};
  }
  const { settings } = state;
  if (!settings) return;
  const widgets = settings.dashboardWidgets;
  if (widgets !== undefined) {
    const valid = isPlainRecord(widgets) && typeof widgets.enabled === 'boolean' && Array.isArray(widgets.hidden)
      && widgets.hidden.length <= DASHBOARD_WIDGET_IDS.size && widgets.hidden.every(id => DASHBOARD_WIDGET_IDS.has(id));
    if (!valid) {
      delete settings.dashboardWidgets;
      note(report, 'settings', null, 'dashboardWidgets', 'preferência do painel redefinida');
    }
  }
  if (settings.suspensions !== undefined) {
    const list = Array.isArray(settings.suspensions) ? settings.suspensions : [settings.suspensions];
    const kept = [];
    list.forEach((entry, index) => {
      if (kept.length < MAX_SUSPENSIONS && normalizeSuspension(entry)) kept.push(entry);
      else if (!isBlank(entry)) isolate(report, 'settings.suspensions', entry, index, 'Suspensão de prazos sem início ou fim válido.');
    });
    settings.suspensions = kept;
  }
}

function dedupeFinanceRows(rows, collection, report) {
  if (!Array.isArray(rows)) return rows;
  const lastIndexById = new Map();
  rows.forEach((row, index) => {
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    if (id) lastIndexById.set(id, index);
  });
  const kept = [];
  rows.forEach((row, index) => {
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    if (id && lastIndexById.get(id) !== index) {
      isolate(report, collection, row, index, `ID "${id}" repetido: mantida a última versão.`);
      return;
    }
    kept.push(row);
  });
  return kept;
}

/** Duplicatas legadas são resolvidas na abertura (última versão vale), preservando as descartadas no relatório. */
function dedupeLegacyFinanceRows(state, report) {
  for (const collection of FINANCE_ID_COLLECTIONS) {
    if (Array.isArray(state[collection])) state[collection] = dedupeFinanceRows(state[collection], collection, report);
  }
  for (const collection of ['processes', 'contacts']) {
    for (const record of Array.isArray(state[collection]) ? state[collection] : []) {
      if (!isPlainRecord(record)) continue;
      for (const field of NESTED_FINANCE_FIELDS) {
        if (Array.isArray(record[field])) record[field] = dedupeFinanceRows(record[field], `${collection}.${field}`, report);
      }
    }
  }
}

/**
 * Normaliza o estado em memória para que ele passe na validação estrita. O que não puder
 * ser corrigido é retirado do estado e devolvido em `report.isolated`.
 */
export function normalizeLegacyState(state, report = createNormalizationReport()) {
  if (!isPlainRecord(state)) return report;
  for (const collection of STATE_ARRAY_COLLECTIONS) {
    if (state[collection] === undefined || Array.isArray(state[collection])) continue;
    if (!isBlank(state[collection])) isolate(report, collection, state[collection], 0, 'Coleção em formato não reconhecido.');
    state[collection] = [];
  }
  sanitizeRecordCollections(state, report);
  dedupeLegacyFinanceRows(state, report);
  for (const [collection, normalize] of Object.entries(RECORD_NORMALIZERS)) {
    for (const record of state[collection] || []) normalize(record, { report, collection, owner: record });
  }
  // A normalização de ID pode criar colisões (hash de itens sem ID, número x string).
  // Deduplica depois de normalizar para o acervo abrir com a última versão e o resto isolado.
  dedupeLegacyFinanceRows(state, report);
  normalizeSettings(state, report);
  isolateInvalidRecords(state, report);
  return report;
}

/** Resumo sem conteúdo dos registros, próprio para auditoria, histórico e log. */
export function summarizeNormalization({ adjustments = [] } = {}, limit = 20) {
  const labels = [...new Set(adjustments.map(item => {
    const place = item.id ? `${item.collection} "${item.id}"` : item.collection;
    return `${place}${item.field ? ` (${item.field})` : ''}: ${item.action}`;
  }))];
  const visible = labels.slice(0, limit).join('; ');
  return labels.length > limit ? `${visible}; e mais ${labels.length - limit}` : visible;
}
