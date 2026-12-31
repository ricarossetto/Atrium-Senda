import crypto from 'node:crypto';
import { todayIsoInSaoPaulo } from '../core/strict-date.mjs';
import { officialFinder } from './same-record.mjs';

/**
 * Consultas do escritório sobre o estado oficial. Puro: sem disco, rede nem relógio implícito.
 * Nada aqui grava ou decide acesso; quem chama já filtrou o estado pela sessão.
 */
const ACCESS_ACTIONS = /^(?:Membro|Equipe|Papel|Convite|Acesso|Permiss|Processo atribu|Atribui|Responsável|Desligamento|Titularidade)/i;

export function accessAuditPage(state, { page = 1, pageSize = 50 } = {}) {
  const size = Math.min(Math.max(Number(pageSize) || 50, 1), 200);
  const events = (Array.isArray(state?.audit) ? state.audit : []).filter(entry => ACCESS_ACTIONS.test(String(entry?.action || '')));
  const totalPages = Math.max(Math.ceil(events.length / size), 1);
  const current = Math.min(Math.max(Number(page) || 1, 1), totalPages);
  return {
    page: current,
    pageSize: size,
    total: events.length,
    totalPages,
    events: events.slice((current - 1) * size, current * size)
  };
}

/** Processos que ainda apontam para equipe apagada antes da regra de exclusão. */
export function orphanTeamAssignments(state, teams = []) {
  const known = new Set((Array.isArray(teams) ? teams : []).map(team => String(team?.id)));
  const orphans = [];
  for (const process of Array.isArray(state?.processes) ? state.processes : []) {
    const missing = (Array.isArray(process?.assignedTeamIds) ? process.assignedTeamIds : [])
      .map(String)
      .filter(id => !known.has(id));
    if (missing.length) orphans.push({ processId: process.id, teamIds: missing });
  }
  return orphans;
}

const MAX_SAFE_MONEY = 1e12;

const roundCents = value => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  const clamped = Math.max(-MAX_SAFE_MONEY, Math.min(MAX_SAFE_MONEY, numeric));
  return Math.round((clamped + Number.EPSILON) * 100) / 100;
};

const money = value => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.min(parsed, MAX_SAFE_MONEY);
};

function processFeeAmount(process) {
  if (process?.feeType === 'mensal') return money(process.feeMonthly);
  return money(process?.feeAmount);
}

function responsibleLabel(process, memberNames) {
  if (Array.isArray(process?.responsibleUserIds)) {
    const ids = process.responsibleUserIds
      .map(value => String(value ?? '').trim())
      .filter(Boolean);
    if (!ids.length) return 'Sem responsável';
    return memberNames.get(ids[0]) || ids[0];
  }
  const legacy = String(process?.responsible || '').split(',')[0].trim();
  return legacy || 'Sem responsável';
}

/** Carteira consolidada por responsável, para o sócio. Só soma o que está cadastrado. */
export function financePortfolio(state, { members = [] } = {}) {
  const memberNames = new Map();
  for (const member of Array.isArray(members) ? members : []) {
    const id = String(member?.id ?? '').trim();
    const username = String(member?.username ?? '').trim();
    const name = String(member?.displayName ?? '').trim() || username;
    if (!name) continue;
    if (id) memberNames.set(id, name);
    if (username) memberNames.set(username, name);
  }
  const groups = new Map();
  for (const process of Array.isArray(state?.processes) ? state.processes : []) {
    const amount = processFeeAmount(process);
    const requisition = money(process?.requisitionAmount);
    if (!amount && !requisition) continue;
    const responsible = responsibleLabel(process, memberNames);
    const group = groups.get(responsible) || { responsible, processes: 0, fees: 0, requisitions: 0 };
    group.processes += 1;
    group.fees = roundCents(group.fees + amount);
    group.requisitions = roundCents(group.requisitions + requisition);
    groups.set(responsible, group);
  }
  const rows = [...groups.values()].sort((left, right) => right.fees - left.fees);
  return {
    rows,
    totals: rows.reduce((sum, row) => ({
      processes: sum.processes + row.processes,
      fees: roundCents(sum.fees + row.fees),
      requisitions: roundCents(sum.requisitions + row.requisitions)
    }), { processes: 0, fees: 0, requisitions: 0 })
  };
}

/** Contadores do painel calculados sobre o estado já projetado para a sessão. */
export function officeStats(state, { now = new Date() } = {}) {
  const today = todayIsoInSaoPaulo(now);
  const open = (Array.isArray(state?.tasks) ? state.tasks : [])
    .filter(task => task && task.active !== false && !task.absorbedInto && task.status !== 'concluida');
  const dueDate = task => String(task.fatalDeadline || task.deadline || '').slice(0, 10);
  return {
    processes: (Array.isArray(state?.processes) ? state.processes : []).length,
    openTasks: open.length,
    overdueTasks: open.filter(task => dueDate(task) && dueDate(task) < today).length,
    untreatedPublications: (Array.isArray(state?.intimations) ? state.intimations : [])
      .filter(item => item && !item.mergedInto && String(item.treatmentStatus || 'untreated') === 'untreated').length
  };
}

export const PROCESS_FINANCE_FIELDS = Object.freeze([
  'feeType', 'feePercentage', 'feeAmount', 'feeMonthly', 'feeStatus', 'feeNotes',
  'feeInstallments', 'receipts', 'expenses', 'rpvAmount',
  'requisitionType', 'requisitionAmount', 'requisitionBank', 'requisitionStatus'
]);

export const CONTACT_FINANCE_FIELDS = Object.freeze([
  'expenses', 'receipts', 'feeInstallments'
]);

/** Sem `finance.write`, os campos financeiros do processo voltam à versão oficial. */
export function restoreProcessFinanceFields(processes, currentProcesses) {
  if (!Array.isArray(processes)) return { processes, changed: false };
  const officialOf = officialFinder(currentProcesses);
  let changed = false;
  for (const process of processes) {
    if (!process || typeof process !== 'object') continue;
    const previous = officialOf(process);
    for (const field of PROCESS_FINANCE_FIELDS) {
      const before = previous ? previous[field] : undefined;
      if (JSON.stringify(process[field]) === JSON.stringify(before)) continue;
      changed = true;
      if (before === undefined) delete process[field];
      else process[field] = structuredClone(before);
    }
  }
  return { processes, changed };
}

/** Sem `finance.write`, os arrays financeiros do contato voltam à versão oficial. */
export function restoreContactFinanceFields(contacts, currentContacts) {
  if (!Array.isArray(contacts)) return { contacts, changed: false };
  const officialOf = officialFinder(currentContacts);
  let changed = false;
  for (const contact of contacts) {
    if (!contact || typeof contact !== 'object') continue;
    const previous = officialOf(contact);
    for (const field of CONTACT_FINANCE_FIELDS) {
      const before = previous ? previous[field] : undefined;
      if (JSON.stringify(contact[field]) === JSON.stringify(before)) continue;
      changed = true;
      if (before === undefined) delete contact[field];
      else contact[field] = structuredClone(before);
    }
  }
  return { contacts, changed };
}

function clean(value) {
  return String(value ?? '').trim();
}

function privateOwnerSegment(ownerId) {
  const raw = clean(ownerId);
  if (!raw) return '';
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return safe && safe === raw ? safe : `${safe || 'u'}-${hash}`;
}

function termOabKey(term) {
  if (!term || term.active === false) return '';
  if (String(term.type || '').toLowerCase() === 'process') return '';
  let number = clean(term.oabNumber || term.oab).replace(/\D/g, '');
  let uf = clean(term.oabUf).toUpperCase();
  if (!number || !/^[A-Z]{2}$/.test(uf)) {
    const reg = /OAB\s*\/?\s*([A-Z]{2})\s*[-:]?\s*([\d.]+)/i.exec(clean(term.registration));
    if (reg) {
      if (!/^[A-Z]{2}$/.test(uf)) uf = reg[1].toUpperCase();
      if (!number) number = reg[2].replace(/\D/g, '');
    }
  }
  if (number.length < 3 || !/^[A-Z]{2}$/.test(uf)) return '';
  return `${uf}:${number}`;
}

/**
 * Atualiza os termos de um escopo sem tocar nos demais. O dono do termo privado vem da
 * sessão, nunca do corpo: ninguém cria monitoramento em nome de outra pessoa.
 */
export function mergeScopedTerms(currentTerms, incoming, { scope, ownerId = '', removeTermIds = [] } = {}) {
  const list = Array.isArray(currentTerms) ? currentTerms : [];
  const resolvedScope = scope === 'private' ? 'private' : 'office';
  const resolvedOwner = resolvedScope === 'private' ? clean(ownerId) : '';
  if (resolvedScope === 'private' && !resolvedOwner) {
    throw Object.assign(new Error('Não foi possível identificar o titular do monitoramento privado.'), { statusCode: 403 });
  }
  const isProcessTerm = term => String(term?.type || '').toLowerCase() === 'process'
    || (!clean(term?.oabNumber) && Boolean(clean(term?.processNumber)));
  const isLegacyNonOabTerm = term => !isProcessTerm(term) && !clean(term?.oabNumber);
  const termOwner = term => clean(term?.privateOwnerUserId || term?.ownerUserId);
  const inScope = term => (resolvedScope === 'private'
    ? term?.scope === 'private' && termOwner(term) === resolvedOwner
    : term?.scope !== 'private');
  const existingById = new Map(list.filter(inScope).map(term => [String(term.id), term]));
  const otherScopeIds = new Set(list.filter(term => !inScope(term)).map(term => String(term?.id || '')).filter(Boolean));
  const officeOabKeys = new Set();
  const otherPrivateOabKeys = new Set();
  if (resolvedScope === 'private') {
    for (const term of list) {
      const pairKey = termOabKey(term);
      if (!pairKey) continue;
      if (term?.scope !== 'private') officeOabKeys.add(pairKey);
      else if (term?.active !== false && term?.captureSuppressed !== true && termOwner(term) && termOwner(term) !== resolvedOwner) {
        otherPrivateOabKeys.add(pairKey);
      }
    }
  }
  const ownerSegment = resolvedScope === 'private' ? privateOwnerSegment(resolvedOwner) : '';
  const resolveIncomingId = (rawId, defaultId) => {
    if (!rawId) return defaultId;
    if (otherScopeIds.has(rawId)) return defaultId;
    if (resolvedScope === 'private' && !existingById.has(rawId)) return defaultId;
    return rawId;
  };

  const next = [];
  const seenNextIds = new Set();
  let includedProcessTermsInIncoming = false;
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (isProcessTerm(raw)) {
      const digits = clean(raw?.processNumber).replace(/\D/g, '');
      if (digits.length !== 20) {
        throw Object.assign(new Error('Informe um número CNJ válido com 20 dígitos para o monitoramento.'), { statusCode: 400 });
      }
      includedProcessTermsInIncoming = true;
      const defaultId = resolvedScope === 'private'
        ? `term-process-private-${ownerSegment}-${digits}`
        : `term-process-${resolvedScope}-${digits}`;
      const id = resolveIncomingId(clean(raw?.id), defaultId);
      if (seenNextIds.has(id)) continue;
      seenNextIds.add(id);
      next.push({
        ...(existingById.get(id) || {}),
        ...raw,
        id,
        type: 'process',
        processNumber: clean(raw?.processNumber) || existingById.get(id)?.processNumber || digits,
        active: raw?.active !== false,
        scope: resolvedScope,
        ...(resolvedScope === 'private' ? { privateOwnerUserId: resolvedOwner, ownerUserId: resolvedOwner } : { privateOwnerUserId: undefined, ownerUserId: undefined })
      });
      continue;
    }
    const number = clean(raw?.oabNumber).replace(/\D/g, '');
    const uf = clean(raw?.oabUf).toUpperCase();
    if (number.length < 3 || !/^[A-Z]{2}$/.test(uf)) {
      throw Object.assign(new Error('Informe o número e a seccional de cada OAB.'), { statusCode: 400 });
    }
    if (resolvedScope === 'private' && raw?.active !== false) {
      const pairKey = `${uf}:${number}`;
      if (officeOabKeys.has(pairKey)) {
        throw Object.assign(
          new Error('Esta OAB já está monitorada pelo escritório e não pode ser cadastrada como privada.'),
          { statusCode: 409, code: 'OFFICE_OAB_CONFLICT' }
        );
      }
      if (otherPrivateOabKeys.has(pairKey)) {
        throw Object.assign(
          new Error('Esta OAB não está disponível para cadastro no monitoramento privado neste escritório.'),
          { statusCode: 409, code: 'PRIVATE_OAB_CONFLICT' }
        );
      }
    }
    const defaultId = resolvedScope === 'private'
      ? `term-private-${ownerSegment}-${uf}-${number}`
      : `term-${resolvedScope}-${uf}-${number}`;
    const id = resolveIncomingId(clean(raw?.id), defaultId);
    if (seenNextIds.has(id)) continue;
    seenNextIds.add(id);
    next.push({
      ...(existingById.get(id) || {}),
      id,
      name: clean(raw?.name) || existingById.get(id)?.name || `OAB/${uf} ${number}`,
      oabNumber: number,
      oabUf: uf,
      registration: `OAB/${uf} ${number}`,
      active: raw?.active !== false,
      scope: resolvedScope,
      ...(resolvedScope === 'private' ? { privateOwnerUserId: resolvedOwner, ownerUserId: resolvedOwner } : {})
    });
  }
  const explicitRemoveIds = new Set((Array.isArray(removeTermIds) ? removeTermIds : []).map(clean).filter(Boolean));
  const preserved = list.filter(term => {
    if (!inScope(term)) return true;
    const termId = String(term?.id || '');
    if (seenNextIds.has(termId)) return false;
    if (explicitRemoveIds.has(termId)) return false;
    if (!includedProcessTermsInIncoming && isProcessTerm(term)) return true;
    if (isLegacyNonOabTerm(term)) return true;
    return false;
  });
  return [...preserved, ...next];
}
