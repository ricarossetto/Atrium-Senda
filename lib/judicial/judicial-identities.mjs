/**
 * Identidades judiciais por dono (specs/judicial-identities.md, lote J1).
 *
 * Uma identidade judicial reúne dono, escopo e o certificado A1 que autentica nos
 * portais em nome desse dono. Este módulo é puro: normaliza registros, resolve a
 * identidade `office-primary` a partir do certificado único legado e monta a visão
 * pública de acordo com a sessão. Nenhum segredo (PFX, senha, TOTP) sai daqui.
 */
import { existsSync } from 'node:fs';

export const OFFICE_PRIMARY_IDENTITY_ID = 'office-primary';
export const IDENTITY_SCOPES = Object.freeze(['office', 'private']);
export const IDENTITY_STATUSES = Object.freeze(['active', 'disabled']);
export const MAX_JUDICIAL_IDENTITIES = 30;
const DEFAULT_OFFICE_PRIMARY_LABEL = 'Certificado do escritório';

export function identityError(statusCode, message, code = '') {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

export function normalizeOab(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 12);
}

export function normalizeUf(value) {
  const uf = String(value || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(uf) ? uf : '';
}

export function normalizeLabel(value, fallback = '') {
  const label = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return label || fallback;
}

export function maskOab(oab, uf = '') {
  const digits = normalizeOab(oab);
  if (!digits) return '';
  return `***${digits.slice(-3)}${uf ? `/${uf}` : ''}`;
}

/** Situação do certificado sem revelar caminho, nome de arquivo ou senha. */
export function certificateStatusOf(certificate, lastValidation = null) {
  if (!certificate?.path || !existsSync(certificate.path)) return 'not_configured';
  const notAfter = Date.parse(lastValidation?.summary?.notAfter || certificate?.summary?.notAfter || '');
  if (Number.isFinite(notAfter) && notAfter < Date.now()) return 'expired';
  return lastValidation?.operational ? 'operational' : 'configured';
}

/**
 * Lista interna das identidades do cofre. `office-primary` é sempre a primeira e usa
 * o certificado único legado (`secrets.certificate`) como seu certificado: a migração é
 * só de leitura e não move nem regrava nada.
 */
export function identityRecordsFromSecrets(secrets = {}) {
  const stored = secrets.judicialIdentities && typeof secrets.judicialIdentities === 'object' ? secrets.judicialIdentities : {};
  const primaryMeta = stored[OFFICE_PRIMARY_IDENTITY_ID] || {};
  const primary = {
    id: OFFICE_PRIMARY_IDENTITY_ID,
    label: normalizeLabel(primaryMeta.label, DEFAULT_OFFICE_PRIMARY_LABEL),
    scope: 'office',
    holderUserId: String(primaryMeta.holderUserId || ''),
    holderOab: normalizeOab(primaryMeta.holderOab),
    holderOabUf: normalizeUf(primaryMeta.holderOabUf),
    status: 'active',
    certificate: secrets.certificate || null,
    lastSandboxValidation: secrets.lastSandboxValidation || null,
    createdByUserId: String(primaryMeta.createdByUserId || ''),
    createdAt: primaryMeta.createdAt || secrets.certificate?.configuredAt || null,
    updatedAt: primaryMeta.updatedAt || null,
    holderAuthorizationDeclaredAt: primaryMeta.holderAuthorizationDeclaredAt || null
  };
  const others = Object.values(stored)
    .filter(record => record && typeof record === 'object' && record.id && record.id !== OFFICE_PRIMARY_IDENTITY_ID)
    .map(record => ({
      id: String(record.id),
      label: normalizeLabel(record.label, 'Certificado'),
      scope: record.scope === 'private' ? 'private' : 'office',
      holderUserId: String(record.holderUserId || ''),
      holderOab: normalizeOab(record.holderOab),
      holderOabUf: normalizeUf(record.holderOabUf),
      status: record.status === 'disabled' ? 'disabled' : 'active',
      certificate: record.certificate || null,
      lastSandboxValidation: record.lastSandboxValidation || null,
      createdByUserId: String(record.createdByUserId || ''),
      createdAt: record.createdAt || null,
      updatedAt: record.updatedAt || null,
      holderAuthorizationDeclaredAt: record.holderAuthorizationDeclaredAt || null
    }))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || a.id.localeCompare(b.id));
  return [primary, ...others].map(record => ({
    ...record,
    certificateStatus: certificateStatusOf(record.certificate, record.lastSandboxValidation)
  }));
}

export function assertNoDuplicateHolderOab(records, { holderOab, holderOabUf, exceptId = '' }) {
  const oab = normalizeOab(holderOab);
  if (!oab) return;
  const uf = normalizeUf(holderOabUf);
  const clash = records.find(record => record.id !== exceptId && record.holderOab === oab && (record.holderOabUf || '') === uf);
  if (clash) {
    throw identityError(409, 'Esta inscrição já é titular de outro certificado neste escritório.', 'IDENTITY_OAB_DUPLICATED');
  }
}

function sameUser(a, b) {
  return Boolean(a) && Boolean(b) && String(a) === String(b);
}

/** Quem da sessão pode ver e administrar cada identidade. */
export function identityAccessFor(record, session, { canManageOffice = false } = {}) {
  const own = sameUser(record.holderUserId, session?.id);
  if (record.scope === 'private') {
    return { visible: own || canManageOffice, full: own, manage: own, disableOnly: !own && canManageOffice, own };
  }
  return { visible: canManageOffice || own, full: canManageOffice || own, manage: canManageOffice, disableOnly: false, own };
}

/** Visão pública: nunca inclui caminho, nome do arquivo, senha, TOTP ou conta do tribunal. */
export function publicIdentityView(record, session, options = {}) {
  const access = identityAccessFor(record, session, options);
  if (!access.visible) return null;
  const base = {
    id: record.id,
    scope: record.scope,
    status: record.status,
    certificateStatus: record.certificateStatus,
    own: access.own,
    limited: !access.full
  };
  if (!access.full) return base;
  return {
    ...base,
    label: record.label,
    holderUserId: record.holderUserId || null,
    holderOabMasked: maskOab(record.holderOab, record.holderOabUf) || null,
    certificateNotAfter: record.lastSandboxValidation?.summary?.notAfter || record.certificate?.summary?.notAfter || null,
    certificateConfiguredAt: record.certificate?.configuredAt || null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}
