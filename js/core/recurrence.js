/**
 * Recorrência de compromissos e tarefas (séries com escopo de edição).
 *
 * Modelo: o registro mestre guarda `recurrence: { rule, seriesId, startDate }` (e `splitFrom`, quando nasceu de uma divisão);
 * ocorrências são **virtuais** (materializadas na leitura por
 * `materializeSeries`) e exceções ficam persistidas como itens próprios com
 * `recurrence.exceptionOf` + `occurrenceDate` (inclusive tombstone `skipped`).
 * Editar uma ocorrência exige escopo explícito: `single` (exceção), `following`
 * (divide a série) ou `series` (altera o mestre). O módulo é puro.
 */

export const RECURRENCE_FREQUENCIES = Object.freeze(['daily', 'weekly', 'monthly', 'yearly']);
export const RECURRENCE_MAX_OCCURRENCES = 60;
export const RECURRENCE_EDIT_SCOPES = Object.freeze(['single', 'following', 'series']);

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanText(value, max = 80) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function normalizeDateOnly(value) {
  const raw = cleanText(value, 10);
  if (!DATE_ONLY_RE.test(raw)) return null;
  const parsed = new Date(`${raw}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw ? raw : null;
}

export function normalizeRecurrence(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const frequency = RECURRENCE_FREQUENCIES.includes(raw.frequency) ? raw.frequency : null;
  if (!frequency) return null;
  const interval = Math.max(1, Math.min(12, Math.floor(Number(raw.interval) || 1)));
  const until = normalizeDateOnly(raw.until);
  const count = raw.count === null || raw.count === undefined
    ? null
    : Math.max(1, Math.min(RECURRENCE_MAX_OCCURRENCES, Math.floor(Number(raw.count) || 1)));
  return {
    frequency,
    interval,
    ...(until ? { until } : {}),
    ...(count ? { count } : {})
  };
}

export function describeRecurrence(rule) {
  const normalized = normalizeRecurrence(rule);
  if (!normalized) return 'Sem repetição';
  const every = normalized.interval > 1 ? `a cada ${normalized.interval} ` : '';
  const [singular, pluralForm] = { daily: ['dia', 'dias'], weekly: ['semana', 'semanas'], monthly: ['mês', 'meses'], yearly: ['ano', 'anos'] }[normalized.frequency];
  const base = normalized.interval > 1 ? `Repete ${every}${pluralForm}` : `Repete a cada ${singular}`;
  return normalized.until ? `${base} até ${normalized.until}` : normalized.count ? `${base} por ${normalized.count} ${normalized.count === 1 ? 'ocorrência' : 'ocorrências'}` : base;
}

function validDateOnly(date) {
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getUTCFullYear();
  if (year < 1 || year > 9999) return null;
  return date.toISOString().slice(0, 10);
}

function addDays(dateOnly, days) {
  const date = new Date(`${dateOnly}T12:00:00Z`);
  if (!Number.isFinite(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() + days);
  return validDateOnly(date);
}

function addMonths(dateOnly, months) {
  const [year, month, day] = dateOnly.split('-').map(Number);
  // setUTCFullYear evita o mapeamento 0–99 → 1900–1999 de Date.UTC.
  const target = new Date(Date.UTC(2000, 0, 1, 12));
  target.setUTCFullYear(year, month - 1 + months, 1);
  if (!Number.isFinite(target.getTime())) return null;
  const targetYear = target.getUTCFullYear();
  if (targetYear < 1 || targetYear > 9999) return null;
  const lastDay = new Date(target.getTime());
  lastDay.setUTCMonth(target.getUTCMonth() + 1, 0);
  target.setUTCDate(Math.min(day, lastDay.getUTCDate()));
  return validDateOnly(target);
}

/** Data da ocorrência ou null quando a aritmética ultrapassa o calendário suportado (ano 9999). */
function occurrenceAt(startDate, rule, index) {
  if (rule.frequency === 'daily') return addDays(startDate, index * rule.interval);
  if (rule.frequency === 'weekly') return addDays(startDate, index * 7 * rule.interval);
  if (rule.frequency === 'monthly') return addMonths(startDate, index * rule.interval);
  return addMonths(startDate, index * 12 * rule.interval);
}

function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

/** Primeiro índice cuja ocorrência alcança `target`, por aritmética de data (sem varrer o histórico). */
function firstOccurrenceIndex(start, rule, target) {
  if (!target || target <= start) return 0;
  if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
    const stepDays = (rule.frequency === 'weekly' ? 7 : 1) * rule.interval;
    return Math.max(0, Math.ceil(daysBetween(start, target) / stepDays));
  }
  const stepMonths = (rule.frequency === 'yearly' ? 12 : 1) * rule.interval;
  const [startYear, startMonth] = start.split('-').map(Number);
  const [targetYear, targetMonth] = target.split('-').map(Number);
  const monthDiff = (targetYear - startYear) * 12 + (targetMonth - startMonth);
  let index = Math.max(0, Math.floor(monthDiff / stepMonths));
  let cursor = occurrenceAt(start, rule, index);
  while (cursor && cursor < target) {
    index += 1;
    cursor = occurrenceAt(start, rule, index);
  }
  while (index > 0) {
    const previous = occurrenceAt(start, rule, index - 1);
    if (!previous || previous < target) break;
    index -= 1;
  }
  return index;
}

/**
 * Expande as datas da série dentro da janela [from, to], respeitando `until`
 * e `count`. Sempre limitado por `RECURRENCE_MAX_OCCURRENCES`. Cada ocorrência
 * é ancorada na data inicial (dia 31 continua dia 31 quando o mês permitir).
 */
export function expandOccurrences(rule, { startDate, from = null, to = null, limit = RECURRENCE_MAX_OCCURRENCES } = {}) {
  const normalized = normalizeRecurrence(rule);
  const start = normalizeDateOnly(startDate);
  if (!normalized || !start) return [];
  const max = Math.max(1, Math.min(RECURRENCE_MAX_OCCURRENCES, Number(limit) || RECURRENCE_MAX_OCCURRENCES));
  const normalizedFrom = normalizeDateOnly(from);
  const windowEnd = normalizeDateOnly(to) || normalized.until || null;
  const dates = [];
  let index = normalizedFrom ? firstOccurrenceIndex(start, normalized, normalizedFrom) : 0;
  while (dates.length < max) {
    if (normalized.count && index >= normalized.count) break;
    const cursor = occurrenceAt(start, normalized, index);
    if (!cursor) break;
    if (normalized.until && cursor > normalized.until) break;
    if (windowEnd && cursor > windowEnd) break;
    if (!normalizedFrom || cursor >= normalizedFrom) dates.push(cursor);
    index += 1;
  }
  return dates;
}

export function occurrenceId(seriesId, date) {
  return `${cleanText(seriesId, 80)}::${date}`;
}

export function parseOccurrenceId(value) {
  const raw = cleanText(value, 120);
  const separator = raw.lastIndexOf('::');
  if (separator <= 0) return null;
  const seriesId = raw.slice(0, separator);
  const date = normalizeDateOnly(raw.slice(separator + 2));
  return seriesId && date ? { seriesId, date } : null;
}

export function isSeriesMaster(item) {
  return Boolean(item?.recurrence && !item.recurrence.exceptionOf && normalizeRecurrence(item.recurrence.rule));
}

export function isSeriesException(item) {
  return Boolean(item?.recurrence?.exceptionOf && normalizeDateOnly(item.recurrence.occurrenceDate));
}

/**
 * Materializa a série de um mestre na janela pedida, aplicando exceções
 * (inclusive tombstone `skipped`). Ocorrências virtuais recebem
 * `id = seriesId::date` e não alteram o registro mestre.
 */
export function materializeSeries(master, { exceptions = [], from = null, to = null, limit } = {}) {
  if (!isSeriesMaster(master)) return [];
  const startDate = normalizeDateOnly(master.recurrence.startDate) || normalizeDateOnly(master.date) || normalizeDateOnly(master.deadline);
  const dates = expandOccurrences(master.recurrence.rule, { startDate, from, to, limit });
  const byDate = new Map((Array.isArray(exceptions) ? exceptions : [])
    .filter(exception => exception?.recurrence?.exceptionOf === master.id)
    .map(exception => [exception.recurrence.occurrenceDate, exception]));
  // A ocorrência remarcada aparece no dia novo mesmo quando o dia de origem está fora da janela pedida.
  const [windowStart, windowEnd] = [normalizeDateOnly(from), normalizeDateOnly(to)];
  const shown = new Set(dates);
  const movedIn = [...byDate].filter(([date, exception]) => {
    const moved = normalizeDateOnly(exception?.date);
    return moved && moved !== date && !shown.has(date) && (!windowStart || moved >= windowStart) && (!windowEnd || moved <= windowEnd)
      && (windowStart || windowEnd) && expandOccurrences(master.recurrence.rule, { startDate, from: date, to: date }).length > 0;
  }).map(([date]) => date);
  return [...dates, ...movedIn]
    .map(date => {
      const exception = byDate.get(date);
      if (exception?.recurrence?.skipped === true) return null;
      const base = exception ? { ...master, ...exception } : { ...master };
      const effectiveDate = normalizeDateOnly(exception?.date) || date;
      const effectiveDeadline = normalizeDateOnly(exception?.deadline) || effectiveDate;
      return {
        ...base,
        id: occurrenceId(master.id, date),
        date: effectiveDate,
        ...(base.deadline !== undefined ? { deadline: effectiveDeadline } : {}),
        recurrence: { ...master.recurrence, occurrenceDate: date, exceptionId: exception?.id || null },
        seriesId: master.id,
        virtual: !exception
      };
    })
    .filter(Boolean);
}

/** De quem é o compromisso e quem o vê: a exceção é parte da série e nunca fica mais visível do que ela. */
const INHERITED_ACCESS_FIELDS = ['scope', 'privateOwnerUserId', 'ownerUserId', 'createdByUserId', 'createdBy', 'createdAt'];

/** Posição da data na série (0 é a primeira), ou -1 quando ela não é uma ocorrência. */
function occurrenceIndex(rule, startDate, date) {
  if (date < startDate) return -1;
  if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
    const stepDays = (rule.frequency === 'weekly' ? 7 : 1) * rule.interval;
    const diffDays = daysBetween(startDate, date);
    if (diffDays % stepDays !== 0) return -1;
    const index = diffDays / stepDays;
    return occurrenceAt(startDate, rule, index) === date ? index : -1;
  }
  const stepMonths = (rule.frequency === 'yearly' ? 12 : 1) * rule.interval;
  const [startYear, startMonth] = startDate.split('-').map(Number);
  const [targetYear, targetMonth] = date.split('-').map(Number);
  const monthDiff = (targetYear - startYear) * 12 + (targetMonth - startMonth);
  if (monthDiff < 0 || monthDiff % stepMonths !== 0) return -1;
  const index = monthDiff / stepMonths;
  return occurrenceAt(startDate, rule, index) === date ? index : -1;
}

const isExceptionOf = (item, masterId) => item?.recurrence?.exceptionOf === masterId;

/**
 * Leva as exceções da série antiga para a nova pela posição da ocorrência, porque a data de origem muda junto com o
 * início da série. A ocorrência remarcada continua na data que a pessoa escolheu; a que só mudou de texto acompanha a
 * série. Devolve os ids alterados, para serem gravados.
 */
function moveExceptions(list, { masterId, from, to, seriesId = masterId, onlyFrom = null }) {
  const [oldRule, newRule] = [normalizeRecurrence(from.rule), normalizeRecurrence(to.rule)];
  const sameRhythm = oldRule && newRule && oldRule.frequency === newRule.frequency && oldRule.interval === newRule.interval;
  const offset = onlyFrom ? occurrenceIndex(oldRule, from.startDate, onlyFrom) : 0;
  const changed = [];
  list.forEach((entry, position) => {
    if (!isExceptionOf(entry, masterId)) return;
    const occurrence = normalizeDateOnly(entry.recurrence.occurrenceDate);
    if (!occurrence || (onlyFrom && occurrence < onlyFrom)) return;
    const index = sameRhythm && offset >= 0 ? occurrenceIndex(oldRule, from.startDate, occurrence) : -1;
    const target = (index >= offset && index >= 0 ? occurrenceAt(to.startDate, newRule, index - offset) : null) || occurrence;
    if (seriesId === masterId && target === occurrence) return;
    const followsSeries = normalizeDateOnly(entry.date) === occurrence;
    list[position] = {
      ...entry,
      ...(followsSeries ? { date: target } : {}),
      recurrence: { ...entry.recurrence, exceptionOf: seriesId, occurrenceDate: target }
    };
    changed.push(entry.id);
  });
  return changed;
}

/**
 * Leva o que a pessoa digitou para a exceção da ocorrência aberta. Vem depois de `moveExceptions`, que decide a data
 * dela quando nenhuma foi digitada. Devolve os ids alterados.
 */
function writeOpenOccurrence(list, exceptionIndex, { fields, date }) {
  if (exceptionIndex < 0) return [];
  list[exceptionIndex] = { ...list[exceptionIndex], ...fields, ...(date ? { date } : {}) };
  return [list[exceptionIndex].id];
}

/** Desloca o início da série para a data nova. O fim por data acompanha, para nenhuma ocorrência se perder. */
function shiftSeries(recurrence, startDate, newStart) {
  const until = normalizeDateOnly(recurrence.rule?.until);
  const shiftedUntil = until ? addDays(until, daysBetween(startDate, newStart)) : null;
  return {
    ...recurrence,
    rule: until && shiftedUntil ? { ...recurrence.rule, until: shiftedUntil } : { ...recurrence.rule },
    startDate: newStart
  };
}

/**
 * Edição do próprio compromisso original: a data digitada passa a ser o início da série. Devolve o compromisso e as
 * exceções que mudaram com ele.
 */
export function moveSeriesStart({ items = [], master, date } = {}) {
  const list = (Array.isArray(items) ? items : []).map(item => ({ ...item }));
  const newStart = normalizeDateOnly(date);
  const startDate = normalizeDateOnly(master?.recurrence?.startDate) || normalizeDateOnly(master?.date);
  if (!isSeriesMaster(master) || !newStart || !startDate) return { master, exceptions: [] };
  const recurrence = shiftSeries(master.recurrence, startDate, newStart);
  const changed = moveExceptions(list, { masterId: master.id, from: { rule: master.recurrence.rule, startDate }, to: recurrence });
  return { master: { ...master, date: newStart, recurrence }, exceptions: list.filter(item => changed.includes(item.id)) };
}

/**
 * Aplica uma edição de série com escopo:
 * - `single`: grava exceção para a data (patch) ou tombstone quando `remove`;
 * - `following`: encerra o mestre um dia antes e cria novo mestre a partir da data;
 * - `series`: altera o mestre (campos e/ou regra).
 * A ocorrência aberta mostra sempre o que a pessoa digitou: se já tinha sido editada sozinha, a exceção dela recebe os
 * campos novos. As outras exceções conservam os próprios. Em `following` e `series`, a data digitada desloca o início da
 * série pela mesma diferença de dias em relação à data que a ocorrência mostrava. Retorna a lista de itens já atualizada (sem tocar em coleções externas) e, em
 * `changedIds`, tudo o que precisa ser gravado.
 */
export function applyRecurrenceEdit({ items = [], masterId, occurrenceDate, scope, patch = {}, remove = false, newRule = null, createId } = {}) {
  const list = Array.isArray(items) ? items.map(item => ({ ...item })) : [];
  const master = list.find(item => item.id === masterId);
  const date = normalizeDateOnly(occurrenceDate);
  if (!master || !isSeriesMaster(master) || !date || !RECURRENCE_EDIT_SCOPES.includes(scope)) {
    return { ok: false, reason: 'invalid-edit', items: list };
  }
  const nextId = typeof createId === 'function' ? createId : (prefix => `${prefix}-${Date.now().toString(36)}`);
  // Depois de dividir a série, a exceção conserva o id antigo: quem a identifica é a série e a data de origem.
  const exceptionIndex = list.findIndex(item => isExceptionOf(item, master.id) && normalizeDateOnly(item.recurrence.occurrenceDate) === date);
  if (scope === 'single') {
    const existing = exceptionIndex >= 0 ? list[exceptionIndex] : null;
    const exceptionId = existing?.id || occurrenceId(master.id, date);
    const inherited = Object.fromEntries(INHERITED_ACCESS_FIELDS.filter(field => master[field] !== undefined).map(field => [field, master[field]]));
    const exception = {
      ...inherited,
      ...(existing || {}),
      ...patch,
      id: exceptionId,
      recurrence: {
        exceptionOf: master.id,
        occurrenceDate: date,
        ...(remove ? { skipped: true } : {})
      }
    };
    if (existing) list[exceptionIndex] = exception;
    else list.push(exception);
    return { ok: true, items: list, scope, exceptionId, changedIds: [exceptionId] };
  }
  const { date: typedDate, ...fields } = patch;
  const shownDate = normalizeDateOnly(list[exceptionIndex]?.date) || date;
  const newDate = normalizeDateOnly(typedDate);
  const shift = newDate ? daysBetween(shownDate, newDate) : 0;
  const masterStart = normalizeDateOnly(master.recurrence.startDate) || normalizeDateOnly(master.date) || normalizeDateOnly(master.deadline) || date;
  if (scope === 'following') {
    const previousUntil = addDays(date, -1);
    if (!previousUntil || previousUntil < masterStart) {
      return { ok: false, reason: 'following-before-start', items: list };
    }
    const masterIndex = list.findIndex(item => item.id === master.id);
    list[masterIndex] = {
      ...master,
      recurrence: { ...master.recurrence, rule: { ...master.recurrence.rule, until: previousUntil, count: undefined } }
    };
    const splitStart = addDays(date, shift) || date;
    let splitRule = normalizeRecurrence(newRule);
    if (!splitRule) {
      const until = normalizeDateOnly(master.recurrence.rule?.until);
      const shiftedUntil = until ? addDays(until, shift) : null;
      splitRule = { ...master.recurrence.rule, until: shiftedUntil || undefined };
      if (master.recurrence.rule?.count) {
        const priorOccurrences = expandOccurrences(master.recurrence.rule, {
          startDate: masterStart,
          to: previousUntil,
          limit: RECURRENCE_MAX_OCCURRENCES
        });
        const remaining = master.recurrence.rule.count - priorOccurrences.length;
        splitRule.count = remaining > 0 ? remaining : 1;
      }
    }
    const seriesId = nextId('series');
    const splitMaster = {
      ...master,
      ...fields,
      id: seriesId,
      recurrence: {
        rule: splitRule,
        seriesId,
        startDate: splitStart,
        // O servidor usa a origem para desfazer a divisão inteira se recusar a série nova.
        splitFrom: master.id
      },
      ...(master.date !== undefined ? { date: splitStart } : {}),
      ...(master.deadline !== undefined ? { deadline: splitStart } : {})
    };
    const moved = moveExceptions(list, {
      masterId: master.id, seriesId, onlyFrom: date,
      from: { rule: master.recurrence.rule, startDate: masterStart },
      to: { rule: splitRule, startDate: splitStart }
    });
    const opened = writeOpenOccurrence(list, exceptionIndex, { fields, date: newDate });
    list.push(splitMaster);
    return { ok: true, items: list, scope, newSeriesId: seriesId, changedIds: [...new Set([master.id, seriesId, ...moved, ...opened])] };
  }
  const masterIndex = list.findIndex(item => item.id === master.id);
  const rule = normalizeRecurrence(newRule) || master.recurrence.rule;
  const newStart = addDays(masterStart, shift) || masterStart;
  const recurrence = shift ? shiftSeries({ ...master.recurrence, rule }, masterStart, newStart) : { ...master.recurrence, rule };
  list[masterIndex] = {
    ...master,
    ...fields,
    // A data do original é sempre a do início da série, e não a da ocorrência que estava aberta.
    ...(newDate && master.date !== undefined ? { date: newStart } : {}),
    ...(shift && master.deadline !== undefined ? { deadline: newStart } : {}),
    recurrence
  };
  const moved = shift ? moveExceptions(list, { masterId: master.id, from: { rule: master.recurrence.rule, startDate: masterStart }, to: recurrence }) : [];
  const opened = writeOpenOccurrence(list, exceptionIndex, { fields, date: newDate });
  return { ok: true, items: list, scope, seriesId: master.id, changedIds: [...new Set([master.id, ...moved, ...opened])] };
}

/**
 * Materializa todas as séries de uma coleção dentro da janela, substituindo os
 * mestres pelas ocorrências virtuais + exceções. Itens sem recorrência
 * permanecem exatamente como estão.
 */
export function materializeCollection(items = [], { from = null, to = null, limit } = {}) {
  const list = Array.isArray(items) ? items : [];
  const masters = list.filter(isSeriesMaster);
  const exceptions = list.filter(isSeriesException);
  if (!masters.length) return [...list];
  const mastersById = new Set(masters.map(master => master.id));
  const output = list.filter(item => !isSeriesMaster(item) && !(isSeriesException(item) && mastersById.has(item.recurrence.exceptionOf)));
  for (const master of masters) {
    output.push(...materializeSeries(master, { exceptions, from, to, limit }));
  }
  return output;
}
