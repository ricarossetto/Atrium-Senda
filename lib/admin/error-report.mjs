/**
 * ATRIUM — Relato de erro com código próprio e envio opcional ao suporte
 *
 * Módulo puro: gera o código determinístico do incidente e normaliza o relato.
 * O que é removido do texto está em `js/core/error-report-text.js`, o mesmo
 * arquivo usado pela prévia da tela. O servidor reaplica a redação como
 * autoridade: o navegador nunca decide o que sai daqui.
 *
 * O código é derivado de escopo + mensagem + detalhes: o mesmo problema gera o
 * mesmo código (dedupe e contagem no suporte) e nunca contém dado pessoal.
 */

import { createHash } from 'node:crypto';
import { errorReportCodeBasis, errorReportDay, redactErrorReportFields, redactErrorReportText } from '../../js/core/error-report-text.js';

export { redactErrorReportText };

export function buildErrorReportCode({ scope = '', message = '', details = '', date = new Date() } = {}) {
  const digest = createHash('sha256').update(errorReportCodeBasis({ scope, message, details }), 'utf8').digest('hex').slice(0, 8).toUpperCase();
  return `ATR-${errorReportDay(date)}-${digest}`;
}

export function normalizeErrorReport(input = {}, { now = () => new Date().toISOString() } = {}) {
  const fields = redactErrorReportFields(input);
  if (!fields.message) {
    throw Object.assign(new Error('Informe a mensagem do erro para gerar o relato.'), { statusCode: 400 });
  }
  const createdAt = now();
  return {
    code: buildErrorReportCode({ ...fields, date: createdAt }),
    ...fields,
    createdAt,
    appVersion: redactErrorReportText(input.appVersion, { max: 40 })
  };
}
