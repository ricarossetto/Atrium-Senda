/**
 * ATRIUM Sovereign Omni-Collector — DJEN Adapter
 *
 * Official DJEN / ComunicaAPI client (CNJ Plataforma de Comunicações Processuais).
 * Queries official court publications and performs OAB-to-CNJ discovery.
 */

import { BaseAdapter } from './base-adapter.mjs';
import { SOURCE_TYPE, CHALLENGE_STATUS } from '../contracts.mjs';
import { djenInternals } from '../../../../collector/adapters/djen.mjs';

const isHttpOk = (res) => (res?.ok !== undefined
  ? Boolean(res.ok)
  : (typeof res?.status === 'number' ? res.status >= 200 && res.status < 300 : true));

export class DjenAdapter extends BaseAdapter {
  constructor(options = {}) {
    super(options);
    this.baseUrl = options.baseUrl || 'https://comunicaapi.pje.jus.br/api/v1/comunicacao';
  }

  get courtCode() {
    return 'DJEN';
  }

  get tribunal() {
    return 'CNJ';
  }

  get source() {
    return SOURCE_TYPE.DJEN;
  }

  async healthCheck() {
    const start = Date.now();
    try {
      const res = await this.fetch(`${this.baseUrl}?itensPorPagina=1`);
      const ok = res.status >= 200 && res.status < 400;
      return {
        ok,
        status: ok ? 'OK' : 'DEGRADED',
        latencyMs: Date.now() - start,
        message: `DJEN ComunicaAPI online (HTTP ${res.status})`,
        timestamp: new Date().toISOString()
      };
    } catch (err) {
      return {
        ok: false,
        status: 'DOWN',
        latencyMs: Date.now() - start,
        error: err.message,
        timestamp: new Date().toISOString()
      };
    }
  }

  async queryPublications({ cnj, oab, uf, dataInicio, dataFim, limit = 100 } = {}) {
    const params = new URLSearchParams();
    if (cnj) params.set('numeroProcesso', this.cleanCnj(cnj));
    if (oab) params.set('numeroOab', String(oab).replace(/\D/g, ''));
    if (uf) params.set('ufOab', String(uf).toUpperCase());
    if (dataInicio) params.set('dataDisponibilizacaoInicio', dataInicio);
    if (dataFim) params.set('dataDisponibilizacaoFim', dataFim);
    params.set('itensPorPagina', String(limit));

    try {
      const res = await this.fetch(`${this.baseUrl}?${params.toString()}`);
      if (!isHttpOk(res)) {
        const geoBlocked = res.status === 403 && djenInternals.isCloudFrontGeoBlock(res);
        const challengeStatus = res.status === 429
          ? CHALLENGE_STATUS.RATE_LIMITED
          : (geoBlocked
            ? CHALLENGE_STATUS.GEO_BLOCKED
            : (res.status === 403 ? CHALLENGE_STATUS.HUMAN_ACTION_REQUIRED : CHALLENGE_STATUS.NONE));
        const message = geoBlocked
          ? 'DJEN bloqueou a requisição por GeoIP/CloudFront (HTTP 403).'
          : 'DJEN indisponível.';
        throw Object.assign(new Error(message), { statusCode: res.status, challengeStatus, geoBlocked });
      }
      const data = typeof res.json === 'function' ? await res.json() : res;
      return Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    } catch (error) {
      throw error;
    }
  }

  async discoverByOab({ oab, uf } = {}) {
    const cleanOab = String(oab || '').replace(/\D/g, '');
    const cleanUf = String(uf || '').toUpperCase();
    if (!cleanOab || !cleanUf) return [];

    try {
      const items = await this.queryPublications({ oab: cleanOab, uf: cleanUf, limit: 100 });
      const cnjs = items
        .map(i => this.cleanCnj(i.numero_processo || i.numeroProcesso || ''))
        .filter(c => c.length === 20);
      return Array.from(new Set(cnjs));
    } catch (error) {
      throw error;
    }
  }

  async collectProcess(cnj) {
    const clean = this.cleanCnj(cnj);
    const start = Date.now();

    try {
      const items = await this.queryPublications({ cnj: clean, limit: 100 });
      return {
        success: items.length > 0,
        source: this.source,
        tribunal: this.courtCode,
        courtCode: this.courtCode,
        cnj: clean,
        queryCnj: clean,
        rawPayload: { items },
        httpStatus: 200,
        challengeStatus: CHALLENGE_STATUS.NONE,
        executionTimeMs: Date.now() - start,
        collectedAt: new Date().toISOString()
      };
    } catch (err) {
      const httpStatus = Number(err?.statusCode) || 500;
      const challengeStatus = err?.challengeStatus && err.challengeStatus !== CHALLENGE_STATUS.NONE
        ? err.challengeStatus
        : (httpStatus === 429
          ? CHALLENGE_STATUS.RATE_LIMITED
          : (httpStatus === 403 ? CHALLENGE_STATUS.HUMAN_ACTION_REQUIRED : CHALLENGE_STATUS.NONE));
      return {
        success: false,
        source: this.source,
        tribunal: this.courtCode,
        courtCode: this.courtCode,
        queryCnj: clean,
        rawPayload: null,
        httpStatus,
        challengeStatus,
        executionTimeMs: Date.now() - start,
        error: err.message
      };
    }
  }
}
