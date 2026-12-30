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

import { isBusinessDay, isInLegalRecessArt220, LEGAL_RECESS_ART220_NOTE } from './business-days.mjs';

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

function expandSuspensions(suspensions = []) {
  const dates = new Set();
  const invalidRanges = [];
  for (const entry of Array.isArray(suspensions) ? suspensions.slice(0, 100) : []) {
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
    let cursor = from;
    for (let index = 0; index < 400 && cursor && cursor <= to; index += 1) {
      dates.add(cursor);
      cursor = shiftDays(cursor, 1);
    }
  }
  return { dates, invalidRanges };
}

function hasUncoveredRecessInRange(startDate, endDate, suspensionSet) {
  const from = startDate <= endDate ? startDate : endDate;
  const to = startDate <= endDate ? endDate : startDate;
  let cursor = from;
  for (let index = 0; index < 800 && cursor && cursor <= to; index += 1) {
    if (isInLegalRecessArt220(cursor) && !suspensionSet.has(cursor)) return true;
    cursor = shiftDays(cursor, 1);
  }
  return false;
}

export function conferenceDeadline({ startDate, days = 15, counting = 'business', direction = 'after', suspensions = [] } = {}) {
  const start = normalizeDateOnly(startDate);
  const parsedDays = (typeof days === 'string' && days.trim() === '') || typeof days === 'boolean' || days === null
    ? NaN
    : Number(days);
  if (!start) return { ok: false, reason: 'invalid-start-date' };
  if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > DEADLINE_CONFERENCE_MAX_DAYS) {
    return { ok: false, reason: 'invalid-days', maxDays: DEADLINE_CONFERENCE_MAX_DAYS };
  }
  const totalDays = parsedDays;
  const countingMode = counting === 'calendar' ? 'calendar' : counting === 'business' ? 'business' : null;
  const movement = direction === 'before' ? 'before' : direction === 'after' ? 'after' : null;
  if (!countingMode || !movement) return { ok: false, reason: 'invalid-mode' };

  const { dates: suspensionSet, invalidRanges } = expandSuspensions(suspensions);
  if (invalidRanges.length > 0) {
    return { ok: false, reason: 'invalid-suspension-range', invalidRanges };
  }
  const isOpenBusinessDay = value => isBusinessDay(value) && !suspensionSet.has(value);
  const firstBusinessDayAfter = (() => {
    let cursor = start;
    for (let index = 0; index < DEADLINE_CONFERENCE_MAX_DAYS; index += 1) {
      cursor = shiftDays(cursor, 1);
      if (!cursor) return null;
      if (isOpenBusinessDay(cursor)) return cursor;
    }
    return null;
  })();
  const lastBusinessDayBefore = (() => {
    let cursor = start;
    for (let index = 0; index < DEADLINE_CONFERENCE_MAX_DAYS; index += 1) {
      cursor = shiftDays(cursor, -1);
      if (!cursor) return null;
      if (isOpenBusinessDay(cursor)) return cursor;
    }
    return null;
  })();

  const steps = [];
  let countedDays = 0;
  let cursor = start;
  let rawDate = start;
  let prorrogated = false;
  if (countingMode === 'business') {
    const step = movement === 'after' ? 1 : -1;
    for (let index = 0; index < totalDays; index += 1) {
      let found = false;
      for (let guard = 0; guard < DEADLINE_CONFERENCE_MAX_DAYS; guard += 1) {
        cursor = shiftDays(cursor, step);
        if (!cursor) return { ok: false, reason: 'date-out-of-range' };
        if (isOpenBusinessDay(cursor)) {
          found = true;
          break;
        }
      }
      if (!found) return { ok: false, reason: 'suspension-overflow' };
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
      let found = false;
      for (let guard = 0; guard < DEADLINE_CONFERENCE_MAX_DAYS; guard += 1) {
        cursor = shiftDays(cursor, adjustStep);
        if (!cursor) return { ok: false, reason: 'date-out-of-range' };
        if (isOpenBusinessDay(cursor)) {
          found = true;
          break;
        }
      }
      if (!found) return { ok: false, reason: 'suspension-overflow' };
      prorrogated = true;
    }
    countedDays = totalDays;
    steps.push(cursor);
  }

  const suspensionsApplied = countingMode === 'business' ? suspensionSet.size : 0;
  const warning = countingMode === 'calendar' && suspensionSet.size > 0
    ? 'Suspensões informadas não interrompem a contagem em dias corridos, mas prorrogam o vencimento caso recaia em dia suspenso.'
    : null;
  const inLegalRecess = hasUncoveredRecessInRange(start, cursor, suspensionSet);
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
