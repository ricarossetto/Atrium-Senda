/**
 * Conferência de contagem de prazo (informativa, sem gravar nada).
 *
 * Calcula o que a fonte declarou: a partir da data inicial e do número de dias
 * informado pelo usuário, devolve a data proposta em dias úteis ou corridos,
 * o primeiro dia útil posterior e o último dia útil anterior, com a lista das
 * datas contadas para conferência. Feriados locais, pontos facultativos,
 * recesso forense e suspensões não são inferidos: suspensões registradas podem
 * ser informadas explicitamente. Nenhum prazo é criado, alterado ou confirmado
 * por este módulo (AGENTS §16; specs/human-deadline-policy.md).
 */

import { isBusinessDay, LEGAL_RECESS_ART220_NOTE } from './business-days.mjs';
import { parseStrictInteger } from './strict-integer.mjs';

export const DEADLINE_CONFERENCE_MAX_DAYS = 365;
export const DEADLINE_CONFERENCE_MAX_STEPS = 90;

export const DEADLINE_CONFERENCE_NOTE =
  'Cálculo informativo a partir da data e dos dias informados. Feriados locais, pontos facultativos, recesso forense e suspensões podem deslocar a data; a confirmação do prazo é humana e nada é gravado automaticamente.';

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_CONFERENCE_YEAR = 1900;
const MAX_CONFERENCE_YEAR = 9999;

function cleanText(value, max = 120) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function isYearInConferenceRange(dateOnly) {
  if (!DATE_ONLY_RE.test(dateOnly)) return false;
  const year = Number(dateOnly.slice(0, 4));
  return Number.isInteger(year) && year >= MIN_CONFERENCE_YEAR && year <= MAX_CONFERENCE_YEAR;
}

function normalizeDateOnly(value) {
  const raw = cleanText(value, 10);
  if (!isYearInConferenceRange(raw)) return null;
  const parsed = new Date(`${raw}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw ? raw : null;
}

function shiftDays(dateOnly, amount) {
  const date = new Date(`${dateOnly}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getUTCFullYear();
  if (year < MIN_CONFERENCE_YEAR || year > MAX_CONFERENCE_YEAR) return null;
  const iso = date.toISOString().slice(0, 10);
  return DATE_ONLY_RE.test(iso) ? iso : null;
}

const DAY_MS = 86_400_000;
const MIN_DAY_NUMBER = Math.floor(Date.UTC(MIN_CONFERENCE_YEAR, 0, 1) / DAY_MS);
const MAX_DAY_NUMBER = Math.floor(Date.UTC(MAX_CONFERENCE_YEAR, 11, 31) / DAY_MS);

function dateToDayNumber(dateOnly) {
  const [year, month, day] = dateOnly.split('-').map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

function dayNumberToDate(dayNumber) {
  if (!Number.isSafeInteger(dayNumber) || dayNumber < MIN_DAY_NUMBER || dayNumber > MAX_DAY_NUMBER) return null;
  const iso = new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
  return DATE_ONLY_RE.test(iso) ? iso : null;
}

function normalizeSuspensions(suspensions = []) {
  const ranges = [];
  const invalidRanges = [];
  for (const entry of Array.isArray(suspensions) ? suspensions : []) {
    if (!entry || typeof entry !== 'object') continue;
    const rawFrom = entry?.from ?? entry?.start;
    const rawFromText = rawFrom !== undefined && rawFrom !== null ? String(rawFrom).trim() : '';
    if (!rawFromText) continue;
    const from = normalizeDateOnly(rawFrom);
    const rawTo = entry?.to ?? entry?.end;
    const rawToText = rawTo !== undefined && rawTo !== null ? String(rawTo).trim() : '';
    if (!from) {
      invalidRanges.push({ from: rawFromText, to: rawToText || null });
      continue;
    }
    const to = rawToText ? normalizeDateOnly(rawTo) : from;
    if (!to || from > to) {
      invalidRanges.push({ from, to: rawToText || null });
      continue;
    }
    ranges.push({ from, to, fromDay: dateToDayNumber(from), toDay: dateToDayNumber(to) });
  }
  ranges.sort((left, right) => left.fromDay - right.fromDay || left.toDay - right.toDay);
  const intervals = [];
  for (const range of ranges) {
    const last = intervals[intervals.length - 1];
    if (last && range.fromDay <= last.toDay + 1) {
      if (range.toDay > last.toDay) {
        last.toDay = range.toDay;
        last.to = range.to;
      }
    } else {
      intervals.push({ ...range });
    }
  }
  let totalDays = 0;
  for (const interval of intervals) totalDays += interval.toDay - interval.fromDay + 1;
  return { intervals, totalDays, invalidRanges };
}

function findSuspensionInterval(dayNumber, intervals) {
  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const interval = intervals[middle];
    if (dayNumber < interval.fromDay) high = middle - 1;
    else if (dayNumber > interval.toDay) low = middle + 1;
    else return interval;
  }
  return null;
}

/**
 * Procura o próximo (ou anterior) dia útil aberto a partir de uma data, saltando
 * faixas de suspensão inteiras por intervalo. A busca continua limitada a
 * DEADLINE_CONFERENCE_MAX_DAYS dias de distância; ultrapassar esse limite retorna
 * `overflow` explícito (suspension-overflow), nunca uma data truncada em silêncio.
 */
function shiftToOpenBusinessDay(startDate, step, intervals) {
  const startDay = dateToDayNumber(startDate);
  let cursor = startDate;
  let elapsed = 0;
  while (elapsed < DEADLINE_CONFERENCE_MAX_DAYS) {
    const next = shiftDays(cursor, step);
    if (!next) return { status: 'out-of-range' };
    cursor = next;
    elapsed += 1;
    const dayNumber = dateToDayNumber(cursor);
    const blocked = findSuspensionInterval(dayNumber, intervals);
    if (blocked) {
      const targetDay = step > 0 ? blocked.toDay + 1 : blocked.fromDay - 1;
      const distance = Math.abs(targetDay - startDay);
      const target = dayNumberToDate(targetDay);
      if (!target) return { status: 'out-of-range' };
      if (distance > DEADLINE_CONFERENCE_MAX_DAYS) return { status: 'overflow' };
      cursor = target;
      elapsed = distance;
      if (isBusinessDay(cursor)) return { status: 'open', date: cursor };
      continue;
    }
    if (isBusinessDay(cursor)) return { status: 'open', date: cursor };
  }
  return { status: 'overflow' };
}

function intervalFullyCovered(fromDay, toDay, intervals) {
  let cursor = fromDay;
  for (const interval of intervals) {
    if (interval.toDay < cursor) continue;
    if (interval.fromDay > cursor) return false;
    if (interval.toDay >= toDay) return true;
    cursor = interval.toDay + 1;
  }
  return cursor > toDay;
}

/**
 * Verifica recesso do art. 220 do CPC por segmento anual, sem varredura limitada
 * de dias: cobre [from, to] contra as faixas de suspensão mescladas.
 */
function hasUncoveredRecessInRange(startDate, endDate, intervals) {
  const startDay = dateToDayNumber(startDate);
  const endDay = dateToDayNumber(endDate);
  const fromDay = Math.min(startDay, endDay);
  const toDay = Math.max(startDay, endDay);
  const fromYear = Math.min(Number(startDate.slice(0, 4)), Number(endDate.slice(0, 4)));
  const toYear = Math.max(Number(startDate.slice(0, 4)), Number(endDate.slice(0, 4)));
  const hasUncovered = (segmentFrom, segmentTo) => {
    const from = Math.max(fromDay, segmentFrom);
    const to = Math.min(toDay, segmentTo);
    return from <= to && !intervalFullyCovered(from, to, intervals);
  };
  for (let year = fromYear; year <= toYear; year += 1) {
    const yearText = String(year).padStart(4, '0');
    if (hasUncovered(dateToDayNumber(`${yearText}-01-01`), dateToDayNumber(`${yearText}-01-20`))) return true;
    if (hasUncovered(dateToDayNumber(`${yearText}-12-20`), dateToDayNumber(`${yearText}-12-31`))) return true;
  }
  return false;
}

export function conferenceDeadline({ startDate, days = 15, counting = 'business', direction = 'after', suspensions = [] } = {}) {
  const start = normalizeDateOnly(startDate);
  const parsedDays = parseStrictInteger(days);
  if (!start) return { ok: false, reason: 'invalid-start-date' };
  if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > DEADLINE_CONFERENCE_MAX_DAYS) {
    return { ok: false, reason: 'invalid-days', maxDays: DEADLINE_CONFERENCE_MAX_DAYS };
  }
  const totalDays = parsedDays;
  const countingMode = counting === 'calendar' ? 'calendar' : counting === 'business' ? 'business' : null;
  const movement = direction === 'before' ? 'before' : direction === 'after' ? 'after' : null;
  if (!countingMode || !movement) return { ok: false, reason: 'invalid-mode' };

  const { intervals: suspensionIntervals, totalDays: suspensionDays, invalidRanges } = normalizeSuspensions(suspensions);
  if (invalidRanges.length > 0) {
    return { ok: false, reason: 'invalid-suspension-range', invalidRanges };
  }
  const isOpenBusinessDay = value => isBusinessDay(value) && !findSuspensionInterval(dateToDayNumber(value), suspensionIntervals);
  const firstAfter = shiftToOpenBusinessDay(start, 1, suspensionIntervals);
  const firstBusinessDayAfter = firstAfter.status === 'open' ? firstAfter.date : null;
  const lastBefore = shiftToOpenBusinessDay(start, -1, suspensionIntervals);
  const lastBusinessDayBefore = lastBefore.status === 'open' ? lastBefore.date : null;

  const steps = [];
  let countedDays = 0;
  let cursor = start;
  let rawDate = start;
  let prorrogated = false;
  if (countingMode === 'business') {
    const step = movement === 'after' ? 1 : -1;
    for (let index = 0; index < totalDays; index += 1) {
      const found = shiftToOpenBusinessDay(cursor, step, suspensionIntervals);
      if (found.status === 'out-of-range') return { ok: false, reason: 'date-out-of-range' };
      if (found.status === 'overflow') return { ok: false, reason: 'suspension-overflow' };
      cursor = found.date;
      countedDays += 1;
      steps.push(cursor);
    }
    rawDate = cursor;
  } else {
    const step = movement === 'after' ? totalDays : -totalDays;
    rawDate = shiftDays(start, step);
    if (!rawDate) return { ok: false, reason: 'date-out-of-range' };
    cursor = rawDate;
    // Prorrogação legal do termo final em dias corridos (CPC art. 224 §1º, CPP art. 798 §3º, Lei 9.784/99 art. 66 §1º)
    if (!isOpenBusinessDay(cursor)) {
      const adjustStep = movement === 'after' ? 1 : -1;
      const found = shiftToOpenBusinessDay(cursor, adjustStep, suspensionIntervals);
      if (found.status === 'out-of-range') return { ok: false, reason: 'date-out-of-range' };
      if (found.status === 'overflow') return { ok: false, reason: 'suspension-overflow' };
      cursor = found.date;
      prorrogated = true;
    }
    countedDays = totalDays;
    steps.push(cursor);
  }

  const suspensionsApplied = countingMode === 'business' ? suspensionDays : 0;
  const warning = countingMode === 'calendar' && suspensionDays > 0
    ? 'Suspensões informadas não interrompem a contagem em dias corridos, mas prorrogam o vencimento caso recaia em dia suspenso.'
    : null;
  const inLegalRecess = hasUncoveredRecessInRange(start, cursor, suspensionIntervals);
  const recessNotice = inLegalRecess ? LEGAL_RECESS_ART220_NOTE : null;
  const stepsTruncated = steps.length > DEADLINE_CONFERENCE_MAX_STEPS;

  return {
    ok: true,
    startDate: start,
    days: totalDays,
    counting: countingMode,
    direction: movement,
    proposedDate: cursor,
    rawDate,
    prorrogated,
    firstBusinessDayAfter,
    lastBusinessDayBefore,
    countedDays,
    steps: steps.slice(-DEADLINE_CONFERENCE_MAX_STEPS),
    stepsTruncated,
    suspensionsApplied,
    inLegalRecess,
    ...(recessNotice ? { recessNotice } : {}),
    ...(warning ? { warning } : {}),
    note: DEADLINE_CONFERENCE_NOTE
  };
}
