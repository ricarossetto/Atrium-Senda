/**
 * Janela de captura do DJEN por workspace.
 *
 * Regra de produto: a primeira captura bem-sucedida de um workspace busca 60 dias
 * de publicações; as seguintes usam apenas os últimos 2 dias (cadência 07h/19h e
 * botão de sincronizar). O marcador é persistido em `djen-sync.json` no diretório
 * de dados do workspace, fora do estado editável pelo frontend.
 *
 * Restaurar uma cópia antiga devolve o acervo ao passado, mas não o marcador. Por isso a
 * restauração grava `recoverSince` (data da cópia): a captura seguinte volta até lá, com teto
 * de 60 dias, e o campo só sai quando todos os termos do escopo foram lidos sem falha.
 */
import { todayIsoInSaoPaulo } from '../core/strict-date.mjs';

const DAY_MS = 86_400_000;

export const DJEN_INITIAL_LOOKBACK_DAYS = 60;
export const DJEN_ROUTINE_LOOKBACK_DAYS = 2;
export const DJEN_TERM_BUDGET_PER_RUN = 25;

/** Dias de busca, contando hoje, para voltar até a véspera de `since`, sem o teto de 60 dias. */
export function djenDaysToCover(since, now = new Date()) {
  const sinceMs = Date.parse(String(since || ''));
  if (!Number.isFinite(sinceMs)) return DJEN_INITIAL_LOOKBACK_DAYS;
  const from = Date.parse(`${todayIsoInSaoPaulo(new Date(sinceMs))}T12:00:00Z`);
  const today = Date.parse(`${todayIsoInSaoPaulo(now)}T12:00:00Z`);
  return Math.max(DJEN_ROUTINE_LOOKBACK_DAYS, Math.round((today - from) / DAY_MS) + DJEN_ROUTINE_LOOKBACK_DAYS);
}

export function resolveDjenCaptureWindow(marker = {}, env = process.env, now = new Date()) {
  const initialCapture = !marker?.initialCaptureCompletedAt;
  const recoveringSince = !initialCapture && marker?.recoverSince ? marker.recoverSince : null;
  const lookbackDays = initialCapture
    ? DJEN_INITIAL_LOOKBACK_DAYS
    : recoveringSince
      ? Math.min(DJEN_INITIAL_LOOKBACK_DAYS, djenDaysToCover(recoveringSince, now))
      : DJEN_ROUTINE_LOOKBACK_DAYS;
  const trackingSince = String(env?.ATRIUM_DJEN_TRACKING_SINCE || '').trim() || null;
  return {
    initialCapture,
    lookbackDays,
    intimationLookbackDays: lookbackDays,
    intimationTrackingSince: trackingSince
  };
}

/**
 * Orçamento de termos por execução agendada com rotação durável.
 *
 * Cada run processa no máximo `budget` termos, continuando do cursor persistido
 * no marcador; a próxima run segue de onde a anterior parou e dá a volta na lista.
 * Enquanto a captura inicial não tiver coberto todos os termos, a janela de 60
 * dias permanece ativa para os termos ainda não cobertos.
 */
export function selectDjenTermsForRun(terms = [], marker = {}, { budget = DJEN_TERM_BUDGET_PER_RUN } = {}) {
  const list = Array.isArray(terms) ? terms : [];
  const limit = Math.max(1, Number(budget) || DJEN_TERM_BUDGET_PER_RUN);
  if (list.length <= limit) {
    return { terms: list, nextCursor: 0, fullCycleCompleted: true };
  }
  const rawCursor = Number(marker?.termCursor);
  const cursor = Number.isFinite(rawCursor) && rawCursor > 0 ? Math.floor(rawCursor) % list.length : 0;
  const rotated = [...list.slice(cursor), ...list.slice(0, cursor)];
  const selected = rotated.slice(0, limit);
  const nextCursor = (cursor + selected.length) % list.length;
  return { terms: selected, nextCursor, fullCycleCompleted: nextCursor === 0 };
}

export function nextDjenMarker(marker = {}, { completedAt = new Date().toISOString(), termCursor = null, initialCaptureCompleted = true } = {}) {
  const initialCaptureCompletedAt = marker?.initialCaptureCompletedAt
    || (initialCaptureCompleted ? completedAt : null);
  const { recoverSince, ...current } = marker || {};
  return {
    ...current,
    // Termo ainda pendente mantém a janela de recuperação aberta para a próxima captura.
    ...(recoverSince && !initialCaptureCompleted ? { recoverSince } : {}),
    ...(initialCaptureCompletedAt ? { initialCaptureCompletedAt } : {}),
    lastSuccessfulSyncAt: completedAt,
    ...(termCursor === null ? {} : { termCursor })
  };
}

/**
 * Marcador depois de restaurar a cópia feita em `backupCreatedAt`. Data ausente ou inválida
 * reabre a janela inteira. Recuperação ainda não concluída prevalece se for mais antiga: a
 * cópia pode ter sido feita antes de a lacuna anterior ser preenchida.
 *
 * Cópia anterior à captura inicial não tem nada do que ela trouxe: a busca volta ao primeiro dia
 * que a captura inicial leu, e não só à data da cópia.
 */
export function rewindDjenMarker(marker = {}, { backupCreatedAt, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const parsed = Date.parse(String(backupCreatedAt || ''));
  const backupMs = Number.isFinite(parsed) ? Math.min(parsed, nowMs) : nowMs - DJEN_INITIAL_LOOKBACK_DAYS * DAY_MS;
  const pendingMs = Date.parse(String(marker?.recoverSince || ''));
  const initialMs = Math.min(Date.parse(String(marker?.initialCaptureCompletedAt || '')), nowMs);
  const recoverSince = new Date(Math.min(
    backupMs,
    Number.isFinite(pendingMs) ? pendingMs : Infinity,
    // Os 60 dias contam o da captura, e a busca já recua até a véspera de `recoverSince`.
    initialMs > backupMs ? initialMs - (DJEN_INITIAL_LOOKBACK_DAYS - DJEN_ROUTINE_LOOKBACK_DAYS) * DAY_MS : Infinity
  )).toISOString();
  const lastSyncMs = Date.parse(String(marker?.lastSuccessfulSyncAt || ''));
  return {
    ...marker,
    ...(Number.isFinite(lastSyncMs) && lastSyncMs > backupMs ? { lastSuccessfulSyncAt: new Date(backupMs).toISOString() } : {}),
    recoverSince,
    restoredAt: now.toISOString()
  };
}
