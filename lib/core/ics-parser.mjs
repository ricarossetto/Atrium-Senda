export const MAX_CALENDAR_EVENTS = 2000;
export const MAX_CALENDAR_LINE_LENGTH = 16_384;
export const MAX_CALENDAR_SUMMARY_LENGTH = 500;
export const MAX_CALENDAR_DESCRIPTION_LENGTH = 4000;
export const MAX_CALENDAR_LOCATION_LENGTH = 300;
export const MAX_CALENDAR_UID_LENGTH = 200;

const ICS_UNSAFE_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000D\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const DEFAULT_PROCESS_RE = /\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/;
const calendarDateFormatterCache = new Map();

const WINDOWS_TZID_ALIASES = Object.freeze({
  'e. south america standard time': 'America/Sao_Paulo',
  'sa western standard time': 'America/Manaus',
  'bahia standard time': 'America/Bahia',
  'sa eastern standard time': 'America/Fortaleza',
  'central brazilian standard time': 'America/Cuiaba',
  'tocantins standard time': 'America/Araguaina',
  utc: 'UTC',
  'coordinated universal time': 'UTC',
  'gmt standard time': 'Europe/London',
  'eastern standard time': 'America/New_York',
  'pacific standard time': 'America/Los_Angeles'
});

function normalizeIcsTimeZone(rawTimeZone = '') {
  const trimmed = String(rawTimeZone || '').trim();
  if (!trimmed) return '';
  const unquoted = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  if (!unquoted) return '';
  return WINDOWS_TZID_ALIASES[unquoted.toLowerCase()] || unquoted;
}

function collapseSingleLine(value = '', maxLength = MAX_CALENDAR_SUMMARY_LENGTH, { separator = ' ' } = {}) {
  return String(value || '')
    .replace(/[\r\n]+/g, separator)
    .replace(separator === ' ' ? /\s{2,}/g : /\r/g, separator === ' ' ? ' ' : '')
    .trim()
    .slice(0, maxLength);
}

export function unfoldIcs(source) {
  return String(source || '')
    .replace(/\r?\n[ \t]/g, '')
    .split(/\r?\n/)
    .map(line => (line.length > MAX_CALENDAR_LINE_LENGTH ? line.slice(0, MAX_CALENDAR_LINE_LENGTH) : line));
}

export function unescapeIcs(value = '', maxLength = MAX_CALENDAR_DESCRIPTION_LENGTH) {
  return String(value || '')
    .replace(/\\([nN,;\\])/g, (_, ch) => (ch === 'n' || ch === 'N' ? '\n' : ch))
    .replace(ICS_UNSAFE_CHARS_RE, '')
    .trim()
    .slice(0, maxLength);
}

function getCalendarDateFormatter(timeZone) {
  const key = String(timeZone || 'UTC');
  let formatter = calendarDateFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: key,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23'
    });
    if (calendarDateFormatterCache.size >= 64) {
      const oldestKey = calendarDateFormatterCache.keys().next().value;
      calendarDateFormatterCache.delete(oldestKey);
    }
    calendarDateFormatterCache.set(key, formatter);
  }
  return formatter;
}

export function datePartsInTimeZone(date, timeZone) {
  const parts = getCalendarDateFormatter(timeZone).formatToParts(date);
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
}

export function isValidGregorianDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

export function isValidClockTime(hour, minute, second = 0) {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
    && Number.isInteger(minute) && minute >= 0 && minute <= 59
    && Number.isInteger(second) && second >= 0 && second <= 60;
}

function zonedLocalToUtc({ year, month, day, hour, minute, second = 0 }, timeZone) {
  const safeSecond = Math.min(second, 59);
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, safeSecond);
  let candidate = targetUtc;
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const observed = datePartsInTimeZone(new Date(candidate), timeZone);
    const observedUtc = Date.UTC(Number(observed.year), Number(observed.month) - 1, Number(observed.day), Number(observed.hour), Number(observed.minute), Number(observed.second));
    candidate += targetUtc - observedUtc;
  }
  return new Date(candidate);
}

export function parseIcsDate(raw = '', timeZone = '') {
  const value = String(raw || '').trim();
  if (/^\d{8}$/.test(value)) {
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6));
    const day = Number(value.slice(6, 8));
    if (!isValidGregorianDate(year, month, day)) return { date: '', time: '' };
    return { date: `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`, time: '' };
  }
  const match = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i);
  if (!match) return { date: '', time: '' };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);
  if (!isValidGregorianDate(year, month, day) || !isValidClockTime(hour, minute, second)) {
    return { date: '', time: '' };
  }
  const normalizedTz = normalizeIcsTimeZone(timeZone);
  if (!match[7] && !normalizedTz) return { date: `${match[1]}-${match[2]}-${match[3]}`, time: `${match[4]}:${match[5]}` };
  let instant;
  try {
    const safeSecond = Math.min(second, 59);
    instant = match[7]
      ? new Date(Date.UTC(year, month - 1, day, hour, minute, safeSecond))
      : zonedLocalToUtc({ year, month, day, hour, minute, second: safeSecond }, normalizedTz);
    if (!Number.isFinite(instant.getTime())) return { date: '', time: '' };
    if (match[7]) {
      if (instant.getUTCFullYear() !== year || instant.getUTCMonth() !== month - 1 || instant.getUTCDate() !== day
        || instant.getUTCHours() !== hour || instant.getUTCMinutes() !== minute) {
        return { date: '', time: '' };
      }
    }
    const brazil = datePartsInTimeZone(instant, 'America/Sao_Paulo');
    return { date: `${brazil.year}-${brazil.month}-${brazil.day}`, time: `${brazil.hour}:${brazil.minute}` };
  } catch {
    return { date: '', time: '', ...(normalizedTz ? { unknownTimeZone: true } : {}) };
  }
}

const ICS_FIELD_LIMITS = {
  SUMMARY: MAX_CALENDAR_SUMMARY_LENGTH,
  DESCRIPTION: MAX_CALENDAR_DESCRIPTION_LENGTH,
  LOCATION: MAX_CALENDAR_LOCATION_LENGTH,
  UID: MAX_CALENDAR_UID_LENGTH
};

export function parseCalendar(source) {
  const records = [];
  let current = null;
  let subcomponentDepth = 0;
  for (const rawLine of unfoldIcs(source)) {
    const line = rawLine.replace(ICS_UNSAFE_CHARS_RE, '');
    const upperLine = line.trim().toUpperCase();
    if (!current && upperLine === 'BEGIN:VEVENT') {
      if (records.length >= MAX_CALENDAR_EVENTS) break;
      current = {};
      subcomponentDepth = 0;
      continue;
    }
    if (current && upperLine === 'END:VEVENT' && subcomponentDepth === 0) {
      records.push(current);
      current = null;
      if (records.length >= MAX_CALENDAR_EVENTS) break;
      continue;
    }
    if (!current) continue;
    if (upperLine.startsWith('BEGIN:')) {
      subcomponentDepth += 1;
      continue;
    }
    if (upperLine.startsWith('END:')) {
      if (subcomponentDepth > 0) subcomponentDepth -= 1;
      continue;
    }
    if (subcomponentDepth > 0) continue;
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const [rawName, ...rawParams] = line.slice(0, separator).split(';');
    const name = rawName.toUpperCase();
    const limit = ICS_FIELD_LIMITS[name] || MAX_CALENDAR_DESCRIPTION_LENGTH;
    let parsedValue = unescapeIcs(line.slice(separator + 1), limit);
    if (name === 'UID') parsedValue = collapseSingleLine(parsedValue, limit, { separator: '' });
    else if (name === 'SUMMARY' || name === 'LOCATION') parsedValue = collapseSingleLine(parsedValue, limit);
    current[name] = parsedValue;
    if (rawParams.length) {
      current[`${name}Params`] = Object.fromEntries(rawParams.map(param => {
        const [key, ...value] = param.split('=');
        const joined = value.join('=').trim();
        const unquoted = joined.length >= 2 && joined.startsWith('"') && joined.endsWith('"')
          ? joined.slice(1, -1).trim()
          : joined;
        return [String(key || '').toUpperCase(), unquoted];
      }));
    }
  }
  return records;
}

export function calendarPayload(records, processRe = DEFAULT_PROCESS_RE) {
  const now = new Date().toISOString();
  const capped = Array.isArray(records) ? records.slice(0, MAX_CALENDAR_EVENTS) : [];
  let skippedUnknownTimeZone = 0;
  const events = capped.map((record, index) => {
    const start = parseIcsDate(record.DTSTART, record.DTSTARTParams?.TZID || '');
    if (!start.date) {
      if (start.unknownTimeZone) skippedUnknownTimeZone += 1;
      return null;
    }
    const end = record.DTEND ? parseIcsDate(record.DTEND, record.DTENDParams?.TZID || '') : { date: '', time: '' };
    const summary = collapseSingleLine(record.SUMMARY || 'Compromisso externo', MAX_CALENDAR_SUMMARY_LENGTH) || 'Compromisso externo';
    const description = String(record.DESCRIPTION || '').slice(0, MAX_CALENDAR_DESCRIPTION_LENGTH);
    const location = collapseSingleLine(record.LOCATION || '', MAX_CALENDAR_LOCATION_LENGTH);
    const process = `${summary} ${description}`.match(processRe)?.[0] || '';
    const rawUid = collapseSingleLine(record.UID || `${start.date}:${summary}:${index}`, MAX_CALENDAR_UID_LENGTH, { separator: '' });
    const externalId = `external-calendar:${rawUid}`;
    return {
      id: externalId,
      externalId,
      title: summary,
      date: start.date,
      time: start.time,
      ...(end.date ? { endDate: end.date } : {}),
      ...(end.time ? { endTime: end.time } : {}),
      source: 'Agenda externa',
      client: location,
      process,
      description,
      importedAt: now
    };
  }).filter(Boolean);
  const tasks = [];
  return { events, tasks, skippedUnknownTimeZone };
}
