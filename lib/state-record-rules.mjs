/**
 * Regras de registro do estado do escritório: limites e predicados usados pela
 * validação estrita (`validateAppState`) e pela leitura tolerante de estados antigos
 * (`legacy-state-normalizer.mjs`). Módulo puro, sem I/O.
 */

export const FINANCE_TAG_LIMIT = 8;
export const FINANCE_TAG_MAX_LENGTH = 32;
export const FINANCE_NOTES_MAX_LENGTH = 2000;

// Etiquetas e observações são opcionais; quando presentes, respeitam os limites do formulário.
export function validFinanceOrganization(entry) {
  if (entry.tags !== undefined) {
    if (!Array.isArray(entry.tags) || entry.tags.length > FINANCE_TAG_LIMIT) return false;
    if (entry.tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > FINANCE_TAG_MAX_LENGTH)) return false;
  }
  if (entry.notes !== undefined && (typeof entry.notes !== 'string' || entry.notes.length > FINANCE_NOTES_MAX_LENGTH)) return false;
  return true;
}

export const MAX_RECURRING_EXPENSES = 200;
export const MAX_SAFE_MONEY = 1e12;
export const RECURRENCE_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const STRICT_DECIMAL_NON_NEGATIVE = /^\d+(?:\.\d+)?$/;

// Regra de despesa recorrente do escritório (`officeRecurringExpenses`): coleção opcional.
export function validRecurringExpense(rule) {
  return Boolean(rule) && typeof rule === 'object' && !Array.isArray(rule)
    && typeof rule.id === 'string' && rule.id.trim().length > 0 && rule.id.length <= 160
    && typeof rule.description === 'string' && rule.description.trim().length > 0 && rule.description.length <= 160
    && typeof rule.amount === 'number' && Number.isFinite(rule.amount) && rule.amount >= 0 && rule.amount <= MAX_SAFE_MONEY
    && Number.isInteger(rule.dayOfMonth) && rule.dayOfMonth >= 1 && rule.dayOfMonth <= 31
    && typeof rule.startMonth === 'string' && RECURRENCE_MONTH.test(rule.startMonth)
    && (rule.endMonth === undefined || rule.endMonth === ''
      || (typeof rule.endMonth === 'string' && RECURRENCE_MONTH.test(rule.endMonth) && rule.endMonth >= rule.startMonth))
    && typeof rule.active === 'boolean'
    && validFinanceOrganization({ tags: rule.tags });
}

export const MAX_IMPORT_RULES = 150;
export const IMPORT_RULE_LINK = /^(?:|office|process:[^\s]+|contact:[^\s]+)$/;

// Regra automática de importação de extrato (`officeImportRules`): coleção opcional.
export function validImportRule(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return false;
  if (typeof rule.id !== 'string' || !rule.id.trim() || rule.id.length > 160) return false;
  if (typeof rule.pattern !== 'string' || !rule.pattern.trim() || rule.pattern.length > 120) return false;
  if (!['out', 'in', 'any'].includes(rule.direction)) return false;
  const linkId = rule.linkId === undefined ? '' : rule.linkId;
  if (typeof linkId !== 'string' || linkId.length > 160 || !IMPORT_RULE_LINK.test(linkId)) return false;
  if (rule.direction === 'in' && linkId === 'office') return false;
  if (!validFinanceOrganization({ tags: rule.tags })) return false;
  const hasTags = Array.isArray(rule.tags) && rule.tags.length > 0;
  return Boolean(linkId || hasTags);
}

export const MAX_FINANCE_SUBITEMS = 500;
export const MAX_FINANCE_DESCRIPTION_LENGTH = 500;
export const MAX_LEAD_TEXT_LENGTH = 500;
export const MAX_LEAD_NOTES_LENGTH = 5000;
export const MAX_RECORD_SHORT_TEXT_LENGTH = 500;
export const MAX_RECORD_NOTES_LENGTH = 20_000;
export const VALID_FINANCIAL_ENTRY_STATUSES = new Set([
  'pendente', 'pago', 'paga', 'reembolsado', 'recebido', 'quitado', 'repassado',
  'estornado', 'cancelado', 'parcial', 'vencido'
]);
export const VALID_LEAD_STATUSES = new Set(['novo', 'em_analise', 'proposta', 'fechado', 'declinado']);

// Cada lançamento aninhado tem o próprio conjunto de situação: o formulário só oferece
// essas opções, então aceitar o conjunto genérico do topo quebrava a edição e os totais.
export const NESTED_FINANCE_STATUS_RULES = Object.freeze({
  expenses: Object.freeze({
    valid: new Set(['pendente', 'pago', 'reembolsado']),
    fallback: 'pendente',
    aliases: Object.freeze({ paga: 'pago', quitado: 'pago', reembolsada: 'reembolsado' })
  }),
  receipts: Object.freeze({
    valid: new Set(['recebido', 'estornado']),
    fallback: 'recebido',
    aliases: Object.freeze({ pago: 'recebido', paga: 'recebido', quitado: 'recebido', repassado: 'recebido', estorno: 'estornado' })
  }),
  feeInstallments: Object.freeze({
    valid: new Set(['pendente', 'pago']),
    fallback: 'pendente',
    aliases: Object.freeze({ paga: 'pago', quitado: 'pago', repassado: 'pago', recebido: 'pago' })
  })
});

export function normalizeNestedFinanceStatus(field, status) {
  const rule = NESTED_FINANCE_STATUS_RULES[field];
  if (!rule || status === undefined || status === null || status === '') return status;
  if (typeof status === 'string' && rule.valid.has(status)) return status;
  const alias = typeof status === 'string' ? rule.aliases[status] : '';
  return alias && rule.valid.has(alias) ? alias : rule.fallback;
}

const ISO_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))?)?$/;

export function isValidCalendarIsoDate(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  const match = ISO_DATE_TIME_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) return false;
    if (match[7] !== undefined && (Number(match[7]) > 23 || Number(match[8]) > 59)) return false;
  }
  return true;
}

function invalidCalendarDateField(record, fields) {
  for (const field of fields) {
    const value = record[field];
    if (value === undefined || value === null || value === '') continue;
    if (!isValidCalendarIsoDate(value)) return field;
  }
  return '';
}

export const PROCESS_DATE_FIELDS = Object.freeze(['filedAt', 'lastMovementAt', 'lastEventAt', 'registeredAt', 'distributionAt']);
const CONTACT_DATE_FIELDS = Object.freeze(['registeredAt', 'collectedAt']);
const INTIMATION_DATE_FIELDS = Object.freeze([
  'disponibilizadoEm', 'publishedAt', 'sourceReportedAt', 'sourceReportedDeadlineAt',
  'noticeDeadlineAt', 'createdAt', 'updatedAt', 'treatedAt', 'discardedAt', 'mergedAt'
]);

export function isOptionalFiniteNonNegative(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= MAX_SAFE_MONEY;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return true;
    if (!STRICT_DECIMAL_NON_NEGATIVE.test(trimmed)) return false;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_SAFE_MONEY;
  }
  return false;
}

export function isOptionalPercentage(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= 100;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return true;
    if (!STRICT_DECIMAL_NON_NEGATIVE.test(trimmed)) return false;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100;
  }
  return false;
}

export function isOptionalIntInRange(value, min, max) {
  if (value === undefined || value === null || value === '') return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function validFinancialEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (entry.id !== undefined && (typeof entry.id !== 'string' || !entry.id.trim() || entry.id.length > 160)) return false;
  if (entry.description !== undefined && entry.description !== null && (typeof entry.description !== 'string' || entry.description.length > MAX_FINANCE_DESCRIPTION_LENGTH)) return false;
  if (!isOptionalFiniteNonNegative(entry.amount)) return false;
  if (entry.status !== undefined && entry.status !== null && entry.status !== ''
    && (typeof entry.status !== 'string' || !VALID_FINANCIAL_ENTRY_STATUSES.has(entry.status))) return false;
  for (const dateField of ['date', 'dueDate', 'paidAt']) {
    if (entry[dateField] !== undefined && entry[dateField] !== null && entry[dateField] !== ''
      && !isValidCalendarIsoDate(entry[dateField])) return false;
  }
  if (!isOptionalIntInRange(entry.installments, 1, 360)) return false;
  if (!isOptionalIntInRange(entry.recurrenceMonths, 1, 120)) return false;
  if (!validFinanceOrganization(entry)) return false;
  return true;
}

export function validNestedFinanceItem(item, field) {
  const rule = NESTED_FINANCE_STATUS_RULES[field];
  if (!rule) return false;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  if (item.id !== undefined && (typeof item.id !== 'string' || !item.id.trim() || item.id.length > 160)) return false;
  if (item.description !== undefined && item.description !== null && (typeof item.description !== 'string' || item.description.length > MAX_FINANCE_DESCRIPTION_LENGTH)) return false;
  if (!isOptionalFiniteNonNegative(item.amount)) return false;
  if (item.status !== undefined && item.status !== null && item.status !== ''
    && (typeof item.status !== 'string' || !rule.valid.has(item.status))) return false;
  for (const dateField of ['date', 'dueDate']) {
    if (item[dateField] !== undefined && item[dateField] !== null && item[dateField] !== ''
      && !isValidCalendarIsoDate(item[dateField])) return false;
  }
  return true;
}

export const FINANCE_ID_COLLECTIONS = Object.freeze(['officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules']);
export const NESTED_FINANCE_FIELDS = Object.freeze(['expenses', 'feeInstallments', 'receipts']);

function duplicateRowId(rows) {
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    if (!id) continue;
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return '';
}

/** Primeiro ID financeiro repetido (topo ou aninhado), para recusar a gravação sem descarte silencioso. */
export function findDuplicateFinanceId(state) {
  if (!isPlainRecord(state)) return null;
  for (const collection of FINANCE_ID_COLLECTIONS) {
    const id = duplicateRowId(state[collection]);
    if (id) return { collection, id };
  }
  for (const collection of ['processes', 'contacts']) {
    for (const record of Array.isArray(state[collection]) ? state[collection] : []) {
      if (!isPlainRecord(record)) continue;
      for (const field of NESTED_FINANCE_FIELDS) {
        const id = duplicateRowId(record[field]);
        if (!id) continue;
        const ownerId = typeof record.id === 'string' ? record.id.trim() : '';
        return { collection: `${collection}[${ownerId}].${field}`, id };
      }
    }
  }
  return null;
}

export function validNestedFinanceCollections(record) {
  for (const field of NESTED_FINANCE_FIELDS) {
    if (record[field] === undefined) continue;
    if (!Array.isArray(record[field]) || record[field].length > MAX_FINANCE_SUBITEMS) return false;
    for (const item of record[field]) {
      if (!validNestedFinanceItem(item, field)) return false;
    }
  }
  return true;
}

export function validLeadRecord(lead) {
  if (!lead || typeof lead !== 'object' || Array.isArray(lead)) return false;
  if (lead.id !== undefined && (typeof lead.id !== 'string' || !lead.id.trim() || lead.id.length > 160)) return false;
  if (lead.client !== undefined && (typeof lead.client !== 'string' || lead.client.length > MAX_LEAD_TEXT_LENGTH)) return false;
  for (const textField of ['name', 'serviceType', 'origin', 'responsible']) {
    if (lead[textField] !== undefined && lead[textField] !== null && (typeof lead[textField] !== 'string' || lead[textField].length > MAX_LEAD_TEXT_LENGTH)) return false;
  }
  if (lead.notes !== undefined && lead.notes !== null && (typeof lead.notes !== 'string' || lead.notes.length > MAX_LEAD_NOTES_LENGTH)) return false;
  if (lead.status !== undefined && lead.status !== null && lead.status !== ''
    && (typeof lead.status !== 'string' || !VALID_LEAD_STATUSES.has(lead.status))) return false;
  if (!isOptionalFiniteNonNegative(lead.estimatedFee)) return false;
  if (lead.registeredAt !== undefined && lead.registeredAt !== null && lead.registeredAt !== ''
    && !isValidCalendarIsoDate(lead.registeredAt)) return false;
  return true;
}

const VALID_OFFICE_EXPENSE_STATUSES = new Set(['pendente', 'pago', 'reembolsado']);
export const PROCESS_MONEY_FIELDS = Object.freeze(['feeAmount', 'feeMonthly', 'requisitionAmount', 'rpvAmount', 'economicValue']);

export function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function officeExpenseProblem(expense) {
  if (!isPlainRecord(expense)
    || typeof expense.id !== 'string' || !expense.id.trim() || expense.id.length > 160
    || typeof expense.description !== 'string' || !expense.description.trim()
    || typeof expense.amount !== 'number' || !Number.isFinite(expense.amount) || expense.amount < 0 || expense.amount > MAX_SAFE_MONEY
    || !VALID_OFFICE_EXPENSE_STATUSES.has(expense.status)) {
    return 'Despesa operacional inválida.';
  }
  if (expense.date !== undefined && expense.date !== null && expense.date !== ''
    && (typeof expense.date !== 'string' || !isValidCalendarIsoDate(expense.date))) {
    return 'Despesa operacional com data inválida.';
  }
  if (!validFinanceOrganization(expense)) return 'Despesa operacional com etiquetas ou observações inválidas.';
  return null;
}

function hasOversizedStringField(record, fields, maxLength) {
  for (const field of fields) {
    const val = record[field];
    if (typeof val === 'string' && val.length > maxLength) return field;
  }
  return null;
}

export const PROCESS_SHORT_TEXT_FIELDS = Object.freeze([
  'number', 'client', 'opponent', 'opposingParty', 'court', 'district', 'unit', 'subject', 'actionType', 'phase', 'stage', 'folder'
]);
export const PROCESS_LONG_TEXT_FIELDS = Object.freeze(['notes', 'description', 'lastMovement']);
export const CONTACT_SHORT_TEXT_FIELDS = Object.freeze([
  'name', 'contactRole', 'role', 'email', 'phone', 'mobile', 'document', 'cpf', 'cnpj', 'cpfCnpj', 'city', 'state', 'profession', 'origin', 'leadOrigin'
]);
export const CONTACT_LONG_TEXT_FIELDS = Object.freeze(['notes', 'description', 'address']);
export const TASK_SHORT_TEXT_FIELDS = Object.freeze([
  'title', 'client', 'process', 'responsible', 'category', 'priority', 'status'
]);
export const TASK_LONG_TEXT_FIELDS = Object.freeze(['description', 'notes']);
export const AGENDA_SHORT_TEXT_FIELDS = Object.freeze([
  'title', 'client', 'process', 'location', 'type', 'category', 'responsible'
]);
export const AGENDA_LONG_TEXT_FIELDS = Object.freeze(['description', 'notes']);

export function processProblem(proc) {
  if (!isPlainRecord(proc)) return null;
  const oversizedShort = hasOversizedStringField(proc, PROCESS_SHORT_TEXT_FIELDS, MAX_RECORD_SHORT_TEXT_LENGTH);
  if (oversizedShort) return `Campo "${oversizedShort}" do processo excede o limite máximo de ${MAX_RECORD_SHORT_TEXT_LENGTH} caracteres.`;
  const oversizedNotes = hasOversizedStringField(proc, PROCESS_LONG_TEXT_FIELDS, MAX_RECORD_NOTES_LENGTH);
  if (oversizedNotes) return `Campo "${oversizedNotes}" do processo excede o limite máximo de ${MAX_RECORD_NOTES_LENGTH} caracteres.`;
  for (const moneyField of PROCESS_MONEY_FIELDS) {
    if (!isOptionalFiniteNonNegative(proc[moneyField])) return `Campo financeiro "${moneyField}" do processo é inválido.`;
  }
  if (!isOptionalPercentage(proc.feePercentage)) return 'Percentual de honorários do processo deve estar entre 0 e 100.';
  const invalidDateField = invalidCalendarDateField(proc, PROCESS_DATE_FIELDS);
  if (invalidDateField) return `Campo de data "${invalidDateField}" do processo é inválido.`;
  if (!validNestedFinanceCollections(proc)) return 'Lançamento financeiro vinculado ao processo é inválido.';
  return null;
}

export function contactProblem(contact) {
  if (!isPlainRecord(contact)) return null;
  const oversizedShort = hasOversizedStringField(contact, CONTACT_SHORT_TEXT_FIELDS, MAX_RECORD_SHORT_TEXT_LENGTH);
  if (oversizedShort) return `Campo "${oversizedShort}" do contato excede o limite máximo de ${MAX_RECORD_SHORT_TEXT_LENGTH} caracteres.`;
  const oversizedNotes = hasOversizedStringField(contact, CONTACT_LONG_TEXT_FIELDS, MAX_RECORD_NOTES_LENGTH);
  if (oversizedNotes) return `Campo "${oversizedNotes}" do contato excede o limite máximo de ${MAX_RECORD_NOTES_LENGTH} caracteres.`;
  const invalidDateField = invalidCalendarDateField(contact, CONTACT_DATE_FIELDS);
  if (invalidDateField) return `Campo de data "${invalidDateField}" do contato é inválido.`;
  return validNestedFinanceCollections(contact) ? null : 'Lançamento financeiro vinculado ao contato é inválido.';
}

export function intimationProblem(intimation) {
  if (!isPlainRecord(intimation)) return null;
  const invalidDateField = invalidCalendarDateField(intimation, INTIMATION_DATE_FIELDS);
  if (invalidDateField) return `Campo de data "${invalidDateField}" da publicação é inválido.`;
  return null;
}

export function taskProblem(task) {
  if (!isPlainRecord(task)) return null;
  const oversizedShort = hasOversizedStringField(task, TASK_SHORT_TEXT_FIELDS, MAX_RECORD_SHORT_TEXT_LENGTH);
  if (oversizedShort) return `Campo "${oversizedShort}" da tarefa excede o limite máximo de ${MAX_RECORD_SHORT_TEXT_LENGTH} caracteres.`;
  const oversizedNotes = hasOversizedStringField(task, TASK_LONG_TEXT_FIELDS, MAX_RECORD_NOTES_LENGTH);
  if (oversizedNotes) return `Campo "${oversizedNotes}" da tarefa excede o limite máximo de ${MAX_RECORD_NOTES_LENGTH} caracteres.`;
  return null;
}

export function agendaProblem(event) {
  if (!isPlainRecord(event)) return null;
  const oversizedShort = hasOversizedStringField(event, AGENDA_SHORT_TEXT_FIELDS, MAX_RECORD_SHORT_TEXT_LENGTH);
  if (oversizedShort) return `Campo "${oversizedShort}" do compromisso excede o limite máximo de ${MAX_RECORD_SHORT_TEXT_LENGTH} caracteres.`;
  const oversizedNotes = hasOversizedStringField(event, AGENDA_LONG_TEXT_FIELDS, MAX_RECORD_NOTES_LENGTH);
  if (oversizedNotes) return `Campo "${oversizedNotes}" do compromisso excede o limite máximo de ${MAX_RECORD_NOTES_LENGTH} caracteres.`;
  return null;
}

/** Coleções com regra por registro, na ordem em que a validação estrita as percorre. */
export const RECORD_PROBLEM_FINDERS = Object.freeze({
  officeExpenses: officeExpenseProblem,
  financialEntries: entry => (validFinancialEntry(entry) ? null : 'Lançamento financeiro inválido.'),
  processes: processProblem,
  contacts: contactProblem,
  intimations: intimationProblem,
  tasks: taskProblem,
  agenda: agendaProblem,
  leads: lead => (validLeadRecord(lead) ? null : 'Atendimento (lead) inválido.'),
  officeRecurringExpenses: rule => (validRecurringExpense(rule) ? null : 'Despesa recorrente inválida.'),
  officeImportRules: rule => (validImportRule(rule) ? null : 'Regra de importação financeira inválida.')
});

/** Localização legível de um registro: `leads, id "lead-1"` ou `leads, posição 3` quando não há id. */
export function describeRecordLocation(collection, record, index) {
  const id = isPlainRecord(record) && ['string', 'number'].includes(typeof record.id) ? String(record.id).trim().slice(0, 120) : '';
  return id ? `${collection}, id "${id}"` : `${collection}, posição ${index + 1}`;
}

/** Coleções do estado oficial que precisam ser listas. */
export const STATE_ARRAY_COLLECTIONS = Object.freeze([
  'terms', 'sources', 'intimations', 'tasks', 'processes',
  'agenda', 'audit', 'contacts', 'leads', 'documents', 'customPrompts', 'customLinks',
  'officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules',
  'calculations', 'communications'
]);

/** "14:00", "14:00h", "14h", "14hs", "14 horas", "14h30", "14h 30", "14h30min". */
const HOUR = '(?:[01]?\\d|2[0-3])';
const HOUR_UNIT = 'h(?:s|rs?|oras?)?';
const clockOf = (hour, minute) => `${hour}(?::${minute}(?::[0-5]\\d)?(?:\\s?${HOUR_UNIT})?|\\s?${HOUR_UNIT}(?:\\s?${minute}(?:\\s?m(?:in)?)?)?)`;
const ONE_TIME = clockOf(HOUR, '[0-5]\\d');
/** "24h" é a meia-noite do fim do dia: só vale como término, em "22h às 24h". */
const END_TIME = `(?:${ONE_TIME}|${clockOf('24', '00')})`;
const CLOCK_TIME = new RegExp(`^${ONE_TIME}$`, 'i');
/** Um intervalo: "14:00-15:00", "14h/15h", "14h às 15h", "14h e 15h", "das 14h às 15h"; e, com palavra ou traço, "14 às 15h" e "14h às 15". */
const CLOCK_RANGES = [
  `(${ONE_TIME})\\s*(?:-|–|/|a|às|as|até|e)\\s*(${END_TIME})`,
  `(${HOUR})(?:\\s*[-–]\\s*|\\s+(?:a|às|as|até|e)\\s+)(${END_TIME})`,
  `(${ONE_TIME})\\s+(?:a|às|as|até)\\s+(${HOUR}|24)`
].map(range => new RegExp(`^(?:das?\\s+|de\\s+)?${range}$`, 'i'));
const LONGEST_OVERNIGHT = 16 * 60;

/**
 * No intervalo que termina antes de começar, o fim é no dia seguinte, como na sincronização da agenda ("22h às 2h"). Isso
 * só vale até 16 horas, para caber um plantão ("18h às 9h"): "14h às 13h" teria 23 horas, e é erro de digitação.
 */
function isClockTime(text) {
  if (CLOCK_TIME.test(text)) return true;
  const range = CLOCK_RANGES.map(pattern => pattern.exec(text)).find(Boolean);
  if (!range) return false;
  const [start, end] = range.slice(1).map(time => { const [hour, minute = 0] = time.match(/\d+/g).map(Number); return hour * 60 + minute; });
  return end >= start || end + 24 * 60 - start <= LONGEST_OVERNIGHT;
}

const MOMENT_FIELDS = Object.freeze({
  tasks: Object.freeze({ fatalDeadline: 'Prazo fatal', deadline: 'Prazo da tarefa', date: 'Data da atividade', time: 'Horário' }),
  agenda: Object.freeze({ date: 'Data', endDate: 'Data final', time: 'Horário', endTime: 'Horário final' })
});

/**
 * Data ou horário que não existe em tarefa ou compromisso enviado pela tela ("2099-02-31", "99:99"). Devolve a mensagem
 * para quem gravou, ou `null`. Fica fora de `RECORD_PROBLEM_FINDERS`, que também abre o acervo: o que já está gravado em
 * `previous` continua podendo ser lido e salvo. Evento de fonte externa (`externalId`) chega com o horário da fonte, às
 * vezes em texto, e não passa por aqui.
 */
export function impossibleMomentProblem(collection, record, ...previous) {
  if (!isPlainRecord(record) || record.externalId) return null;
  for (const [field, label] of Object.entries(MOMENT_FIELDS[collection] || {})) {
    const value = record[field];
    if (value === undefined || value === null || value === '' || previous.some(item => item?.[field] === value)) continue;
    const valid = /time$/i.test(field) ? typeof value === 'string' && (!value.trim() || isClockTime(value.trim())) : isValidCalendarIsoDate(value);
    if (!valid) return `${label} inválido em “${String(record.title || 'sem título').slice(0, 60)}”: ${JSON.stringify(value).slice(0, 24)}. Corrija e salve de novo.`.replace(/^(Data\S*(?: \S+)*?) inválido/, '$1 inválida');
  }
  return null;
}
