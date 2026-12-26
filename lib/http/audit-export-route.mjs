import { RESTRICTED_AUDIT_DETAIL } from '../office/audit-scope.mjs';

/**
 * GET /api/audit/export — registro completo de auditoria que a pessoa pode ver.
 *
 * O navegador guarda uma janela local; a exportação sai do servidor, com a mesma projeção de acesso
 * de `/api/state` (alcance particular, permissões do escritório e restrição da secretaria).
 */
export const AUDIT_RETENTION = 1000;

export function isAuditExportRoute(req, url) {
  return req.method === 'GET' && url.pathname === '/api/audit/export';
}

const eventTime = entry => Date.parse(entry?.at || entry?.timestamp || '');

export function buildAuditExport(entries, { now = new Date() } = {}) {
  const events = Array.isArray(entries) ? entries : [];
  const times = events.map(eventTime).filter(Number.isFinite);
  const limit = pick => (times.length ? new Date(times.reduce((left, right) => pick(left, right))).toISOString() : null);
  return {
    format: 'atrium-audit-export',
    version: 1,
    exportedAt: now.toISOString(),
    total: events.length,
    period: { from: limit(Math.min), to: limit(Math.max) },
    // Limite total do registro no servidor; eventos anteriores podem já ter saído.
    retentionLimit: AUDIT_RETENTION,
    detailsHidden: events.filter(entry => entry?.detail === RESTRICTED_AUDIT_DETAIL).length,
    events
  };
}

export async function handleAuditExportRoute({ json, assertAuthenticated, readAppStateEnvelope, projectStateForSession, auditRestricted }, req, res) {
  const session = assertAuthenticated(req);
  if (auditRestricted(session)) {
    return json(res, 403, { message: 'Seu perfil não tem permissão para ver a auditoria do escritório.' });
  }
  const envelope = await readAppStateEnvelope();
  if (!envelope.state && envelope.status) {
    return json(res, 423, { message: 'O acervo está em modo de recuperação e a auditoria não pôde ser lida.' });
  }
  return json(res, 200, buildAuditExport(projectStateForSession(envelope.state || {}, session).audit));
}
