import { collectionKey } from '../../js/core/office-scope.js';

function meaningful(value) {
  if (value === undefined || value === null || value === '') return false;
  return !(Array.isArray(value) && value.length === 0);
}

function updatedAtMs(row) {
  const parsed = Date.parse(row?.updatedAt || row?.createdAt || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function mergeRows(rows) {
  const ordered = [...rows].sort((left, right) => updatedAtMs(left) - updatedAtMs(right));
  const merged = {};
  for (const row of ordered) {
    for (const [field, value] of Object.entries(row || {})) {
      if (UNSAFE_KEYS.has(field)) continue;
      if (meaningful(value) || !(field in merged)) merged[field] = value;
    }
  }
  const sources = rows.map(row => String(row?.source || '')).filter(Boolean);
  if (sources.length) merged.source = sources.reduce((longest, source) => (source.length > longest.length ? source : longest), '');

  if (rows.some(row => row?.scope !== 'private')) {
    const owners = rows.map(row => String(row?.privateOwnerUserId || row?.ownerUserId || '').trim()).filter(Boolean);
    const responsible = new Set((Array.isArray(merged.responsibleUserIds) ? merged.responsibleUserIds : []).map(String));
    owners.forEach(owner => responsible.add(owner));
    merged.scope = 'office';
    delete merged.privateOwnerUserId;
    delete merged.ownerUserId;
    if (responsible.size) merged.responsibleUserIds = [...responsible];
  }
  return merged;
}

// Vêm da fonte ou da própria gravação: diferir neles não faz do cadastro particular um registro à parte.
const SHARED_FIELDS = new Set(['scope', 'privateOwnerUserId', 'ownerUserId', 'promotedFromPrivateAt', 'responsibleUserIds', 'createdAt', 'updatedAt', 'source', 'stage']);

/** O particular tem conteúdo da pessoa (cliente, contato, anotação) que o do escritório não tem? */
function hasOwnContent(row, officeRows) {
  return Object.entries(row).some(([field, value]) => !SHARED_FIELDS.has(field) && meaningful(value)
    && !officeRows.some(office => JSON.stringify(office[field]) === JSON.stringify(value)));
}

/** Linhas do mesmo id que são um só cadastro. O particular com conteúdo próprio fica no acervo da pessoa. */
function sameRegistration(rows) {
  if (rows.length < 2) return [rows];
  const office = rows.filter(row => collectionKey(row) === 'office');
  const groups = new Map(office.length ? [['office', [...office]]] : []);
  for (const row of rows) {
    const key = collectionKey(row);
    if (key === 'office') continue;
    const target = office.length && !hasOwnContent(row, office) ? 'office' : key;
    if (!groups.has(target)) groups.set(target, []);
    groups.get(target).push(row);
  }
  return [...groups.values()];
}

/**
 * O acervo não pode ter duas linhas para o mesmo cadastro: a segunda fica invisível para quase
 * todo o sistema, que indexa por id. Funde as repetidas sem perder dado: o valor mais
 * recente vence, campo vazio não apaga campo preenchido e escritório vence privado,
 * com o dono antigo mantido entre os responsáveis. O particular com cliente, contato ou
 * anotação da pessoa não é repetição: fica no acervo dela e não entra no do escritório.
 */
export function collapseDuplicateProcessRows(processes) {
  if (!Array.isArray(processes)) return processes;
  const groups = new Map();
  for (const row of processes) {
    const id = String(row?.id || '');
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  if (![...groups.values()].some(rows => rows.length > 1)) return processes;

  const emitted = new Set();
  const result = [];
  for (const row of processes) {
    const id = String(row?.id || '');
    if (!id) {
      result.push(row);
      continue;
    }
    if (emitted.has(id)) continue;
    emitted.add(id);
    for (const rows of sameRegistration(groups.get(id))) result.push(rows.length === 1 ? rows[0] : mergeRows(rows));
  }
  return result;
}
