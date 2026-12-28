/**
 * ATRIUM — Validação estrita de datas e horários de calendário.
 *
 * Rejeita datas impossíveis (ex.: 31/02/2025, 99/99/9999) e horários fora de faixa
 * (ex.: 99:99, 24:00, 12:60) via verificação de round-trip em Date.UTC.
 */

export function isValidCalendarDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y
    && (check.getUTCMonth() + 1) === m
    && check.getUTCDate() === d;
}

export function isValidClockTime(hour, minute, second = 0) {
  const h = Number(hour);
  const min = Number(minute);
  const s = Number(second);
  return Number.isInteger(h) && h >= 0 && h <= 23
    && Number.isInteger(min) && min >= 0 && min <= 59
    && Number.isInteger(s) && s >= 0 && s <= 59;
}

export function formatStrictIsoDate(year, month, day) {
  if (!isValidCalendarDate(year, month, day)) return null;
  const y = String(Number(year)).padStart(4, '0');
  const m = String(Number(month)).padStart(2, '0');
  const d = String(Number(day)).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatStrictIsoDateTime(year, month, day, hour = 0, minute = 0, second = 0, { utcSuffix = false } = {}) {
  const datePart = formatStrictIsoDate(year, month, day);
  if (!datePart) return null;
  if (!isValidClockTime(hour, minute, second)) return null;
  const h = String(Number(hour)).padStart(2, '0');
  const min = String(Number(minute)).padStart(2, '0');
  const s = String(Number(second)).padStart(2, '0');
  return utcSuffix ? `${datePart}T${h}:${min}:${s}.000Z` : `${datePart}T${h}:${min}:${s}`;
}

export function parseStrictDateOnly(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (isoMatch) {
    return formatStrictIsoDate(isoMatch[1], isoMatch[2], isoMatch[3]);
  }
  const brMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:$|\s)/);
  if (brMatch) {
    return formatStrictIsoDate(brMatch[3], brMatch[2], brMatch[1]);
  }
  return null;
}

const SAO_PAULO_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

/**
 * Data civil (AAAA-MM-DD) no fuso oficial de Brasília (America/Sao_Paulo) para um
 * instante informado (`Date` ou texto ISO com data de calendário válida). Sem
 * argumento, usa o relógio atual. Entrada inválida (`null`, `undefined` explícito,
 * string vazia, texto não ISO ou data impossível, como `2026-02-31`) retorna string
 * vazia, como `saoPauloDateOnly`, em vez de cair no relógio atual ou na época.
 * Texto só-data (`2026-12-28`) é meia-noite UTC: em São Paulo isso é 21:00 do dia
 * anterior (`2026-12-27`), por isso os chamadores atuais passam `Date` ou ISO completo.
 * Evita o avanço prematuro de dia entre 21:00 e 23:59 BRT causado por toISOString() em UTC.
 */
export function todayIsoInSaoPaulo(now) {
  if (arguments.length === 0) return SAO_PAULO_DATE_FORMATTER.format(new Date());
  if (now instanceof Date) {
    const time = now.getTime();
    return Number.isFinite(time) ? SAO_PAULO_DATE_FORMATTER.format(new Date(time)) : '';
  }
  if (typeof now !== 'string') return '';
  const raw = now.trim();
  if (!raw) return '';
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (!isoMatch || !isValidCalendarDate(isoMatch[1], isoMatch[2], isoMatch[3])) return '';
  const time = Date.parse(raw);
  return Number.isFinite(time) ? SAO_PAULO_DATE_FORMATTER.format(new Date(time)) : '';
}

const SAO_PAULO_MOMENT_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  dateStyle: 'short',
  timeStyle: 'short'
});

/** Data e hora para leitura, no horário de Brasília. Vazio quando o valor não é uma data. */
export function momentInSaoPaulo(value) {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? SAO_PAULO_MOMENT_FORMATTER.format(new Date(time)) : '';
}
