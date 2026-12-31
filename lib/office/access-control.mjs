import { isFactoryOfficeRole } from './role-catalog.mjs';
import { collectionKey } from '../../js/core/office-scope.js';
import { revealsCaseValue } from '../../js/core/plan-access.js';
import { monitoringTermsById, ownerMatchesUser, privateOwnerForRecord, processForMonitoringRecord } from './monitoring-scope.mjs';
import { PROCESS_FINANCE_FIELDS } from './office-insights.mjs';
import { RESTRICTED_AUDIT_DETAIL, visibleAuditEntries } from './audit-scope.mjs';
import { settingsVisibleTo } from './process-suppressions.mjs';
import { officeFirstById, officialFinder, recordKey } from './same-record.mjs';

const USER_MANAGER_PERMISSIONS = new Set(['office.manage', 'processes.read_all']);

const PROCESS_FINANCE_PROJECTION_IDENTITY_FIELDS = Object.freeze([
  'id',
  'number',
  'client',
  'contactId',
  'responsible',
  'status',
  'scope'
]);

function identity(user) {
  return String(user?.id || user?.username || '');
}

function hasPermission(user, permission) {
  return Array.isArray(user?.permissions) && user.permissions.includes(permission);
}

function isManager(user) {
  return hasPermission(user, 'office.manage') || hasPermission(user, 'processes.read_all');
}

function grantExpiryMs(value) {
  if (!value) return Infinity;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const text = String(value).trim();
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T23:59:59-03:00` : text);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

export function processIdentity(process) {
  return String(process?.id || process?.processId || process?.number || '').trim();
}

export function processNumber(process) {
  return String(process?.number || process?.processNumber || '').replace(/\D/g, '');
}

export function buildProcessIndex(processes = []) {
  const index = new Map();
  const numberKeysFor = process => {
    const keys = [];
    for (const key of [process.number, process.processNumber]) {
      const value = String(key || '').trim();
      if (value) keys.push(value);
    }
    const digits = processNumber(process);
    if (digits) keys.push(digits);
    return keys;
  };
  for (const process of Array.isArray(processes) ? processes : []) {
    if (!process) continue;
    for (const key of [process.id, process.processId]) {
      const value = String(key || '').trim();
      // Mesmo id nos dois acervos (dados antigos): o vínculo do escritório é com o processo dele.
      if (value && (!index.has(value) || (index.get(value).scope === 'private' && process.scope !== 'private'))) index.set(value, process);
    }
    if (isSuppressedRecord(process)) continue;
    for (const key of numberKeysFor(process)) {
      const existing = index.get(key);
      // Processo do escritório sempre vence sobre registro privado no mesmo CNJ.
      if (!existing || (existing.scope === 'private' && process.scope !== 'private')) {
        index.set(key, process);
      }
    }
  }
  return index;
}

export function buildContactIndex(contacts = []) {
  const index = new Map();
  for (const contact of Array.isArray(contacts) ? contacts : []) {
    if (!contact || isSuppressedRecord(contact)) continue;
    const id = String(contact.id || '').trim();
    if (id && (!index.has(id) || (index.get(id).scope === 'private' && contact.scope !== 'private'))) index.set(id, contact);
  }
  return index;
}

export function processForRecord(record, index) {
  if (!record || !index) return null;
  const keys = [
    record.processId,
    record.process,
    record.processNumber,
    record.processo?.id,
    record.processo?.numero,
    record.processo?.number,
    record.entrada?.processo?.id,
    record.entrada?.processo?.numero,
    record.entrada?.processo?.number
  ];
  for (const key of keys) {
    if (typeof key !== 'string' && typeof key !== 'number') continue;
    const value = String(key).trim();
    if (value && index.has(value)) return index.get(value);
    const digits = value.replace(/\D/g, '');
    if (digits && index.has(digits)) return index.get(digits);
  }
  return null;
}

export function userInTeam(user, team) {
  const id = identity(user);
  const username = String(user?.username || '');
  return (team?.memberIds || []).some(memberId => String(memberId) === id || String(memberId) === username);
}

export function canAccessProcess(user, process, teams = []) {
  if (!process) return false;
  if (isSuppressedRecord(process)) return false;
  const userId = identity(user);
  if (process.scope === 'private') return ownerMatchesUser(process.privateOwnerUserId, user);
  if (isManager(user)) return true;
  if (String(process.workspaceId || '') && user?.workspaceId && String(process.workspaceId) !== String(user.workspaceId)) return false;
  if (Array.isArray(process.responsibleUserIds) && process.responsibleUserIds.map(String).includes(userId)) return true;
  if (Array.isArray(process.responsibleUserIds) && process.responsibleUserIds.map(String).includes(String(user?.username || ''))) return true;
  const assignedTeams = new Set((process.assignedTeamIds || []).map(String));
  if (assignedTeams.size && (Array.isArray(teams) ? teams : []).some(team => assignedTeams.has(String(team.id)) && userInTeam(user, team))) return true;
  const grants = Array.isArray(process.accessGrants) ? process.accessGrants : [];
  return grants.some(grant => String(grant?.userId || '') === userId && grantExpiryMs(grant?.expiresAt) > Date.now());
}

export function isSuppressedRecord(record) {
  return Boolean(record?.captureSuppressed);
}

// Exclusão de equipe em uso revogaria acesso em silêncio (assignedTeamIds órfão).
// A varredura cobre todo o workspace, inclusive processos de escopo privado: é
// preferível recusar a exclusão de um vínculo que ninguém enxerga do que perder acesso.
export function teamInUseInState(state, teamId) {
  const id = String(teamId || '').trim();
  if (!id) return false;
  return (Array.isArray(state?.processes) ? state.processes : []).some(process =>
    Array.isArray(process?.assignedTeamIds) && process.assignedTeamIds.map(String).includes(id));
}

export function canAccessTask(user, task, processIndex, teams = []) {
  if (!task) return false;
  if (isSuppressedRecord(task)) return false;
  if (task.scope === 'private') return ownerMatchesUser(task.privateOwnerUserId, user);
  const process = processForRecord(task, processIndex);
  if (process) {
    if (process.scope === 'private' && !ownerMatchesUser(process.privateOwnerUserId, user)) return false;
    return canAccessProcess(user, process, teams);
  }
  if (hasPermission(user, 'tasks.read_all') || hasPermission(user, 'office.manage')) return true;
  const userId = identity(user);
  return String(task.assigneeUserId || '') === userId
    || (Array.isArray(task.followerUserIds) && task.followerUserIds.map(String).includes(userId));
}

export function canAccessPublication(user, publication, processIndex, teams = []) {
  if (!publication) return false;
  if (isSuppressedRecord(publication)) return false;
  if (publication.scope === 'private' && !ownerMatchesUser(publication.privateOwnerUserId || publication.ownerUserId, user)) return false;
  const process = processForRecord(publication, processIndex);
  if (process) {
    if (process.scope === 'private' && !ownerMatchesUser(process.privateOwnerUserId, user)) return false;
    return canAccessProcess(user, process, teams);
  }
  return hasPermission(user, 'publications.read_all') || hasPermission(user, 'office.manage');
}

export function canAccessContact(user, contact, processIndex, teams = [], contactIndex = null) {
  if (!contact) return false;
  if (isSuppressedRecord(contact)) return false;
  if (contact.scope === 'private' && !ownerMatchesUser(contact.privateOwnerUserId || contact.ownerUserId, user)) return false;
  if (contact.contactId && contactIndex instanceof Map) {
    const linkedContact = contactIndex.get(String(contact.contactId).trim());
    if (linkedContact?.scope === 'private') {
      if (!ownerMatchesUser(linkedContact.privateOwnerUserId || linkedContact.ownerUserId, user)) return false;
      return true;
    }
  }
  let process = processForRecord(contact, processIndex);
  if (!process && Array.isArray(contact.relatedProcessNumbers)) {
    for (const number of contact.relatedProcessNumbers) {
      process = processIndex.get(String(number)) || processIndex.get(String(number).replace(/\D/g, ''));
      if (process) break;
    }
  }
  if (process?.scope === 'private') {
    if (!ownerMatchesUser(process.privateOwnerUserId, user)) return false;
    return true;
  }
  if (contact.scope === 'private' && ownerMatchesUser(contact.privateOwnerUserId || contact.ownerUserId, user)) return true;
  if (hasPermission(user, 'clients.read_all') || hasPermission(user, 'crm.read_all') || hasPermission(user, 'office.manage')) return true;
  if (ownerMatchesUser(contact.ownerUserId, user)) return true;
  return process ? canAccessProcess(user, process, teams) : false;
}

export function canAccessAgenda(user, event, processIndex, teams = []) {
  if (!event) return false;
  if (event.scope === 'private' && !ownerMatchesUser(event.privateOwnerUserId || event.ownerUserId, user)) return false;
  const process = processForRecord(event, processIndex);
  if (process?.scope === 'private') {
    if (!ownerMatchesUser(process.privateOwnerUserId, user)) return false;
    return true;
  }
  if (event.scope === 'private' && ownerMatchesUser(event.privateOwnerUserId || event.ownerUserId, user)) return true;
  if (hasPermission(user, 'agenda.read_all') || hasPermission(user, 'office.manage')) return true;
  if (ownerMatchesUser(event.ownerUserId, user) || ownerMatchesUser(event.assigneeUserId, user)) return true;
  if (Array.isArray(event.followerUserIds) && event.followerUserIds.some(id => ownerMatchesUser(id, user))) return true;
  return process ? canAccessProcess(user, process, teams) : false;
}

export function canAccessDocument(user, document, processIndex, teams = [], contactIndex = null) {
  if (!document) return false;
  if (isSuppressedRecord(document)) return false;
  if (document.scope === 'private' && !ownerMatchesUser(document.privateOwnerUserId || document.ownerUserId, user)) return false;
  const index = processIndex instanceof Map ? processIndex : buildProcessIndex(processIndex);
  const broadRead = hasPermission(user, 'documents.read_all') || hasPermission(user, 'office.manage');

  // Vínculo explícito não resolvido no índice completo falha fechado. Documento
  // realmente avulso não tem ownerType/ownerId e não cai nesta guarda.
  const explicitProcess = document.ownerType === 'process' && document.ownerId
    ? index.get(String(document.ownerId))
    : null;
  if (document.ownerType === 'process' && document.ownerId && !explicitProcess) return false;
  const explicitContact = document.ownerType === 'contact' && document.ownerId
    ? (contactIndex instanceof Map ? contactIndex.get(String(document.ownerId)) : null)
    : null;
  if (document.ownerType === 'contact' && document.ownerId && !explicitContact) return false;

  // O vínculo implícito pode coexistir com o vínculo explícito do contato. Ambos
  // são avaliados antes de qualquer atalho de permissão.
  const linkedProcess = processForRecord(document, index);
  const links = [explicitProcess, explicitContact, linkedProcess];
  if (links.some(link => link?.scope === 'private'
    && !ownerMatchesUser(link.privateOwnerUserId || link.ownerUserId, user))) return false;

  if (document.scope === 'private' && ownerMatchesUser(document.privateOwnerUserId || document.ownerUserId, user)) return true;
  if (broadRead) return true;
  if (explicitContact && canAccessContact(user, explicitContact, index, teams)) return true;
  if (explicitProcess && canAccessProcess(user, explicitProcess, teams)) return true;
  return Boolean(linkedProcess && canAccessProcess(user, linkedProcess, teams));
}

export function canCreateProcess(user) {
  if (!user) return false;
  if (user.isPrincipal === true) return true;
  const authRole = String(user.role || '').trim().toLowerCase();
  if (authRole === 'admin' || authRole === 'master_admin') return true;
  if (hasPermission(user, 'office.manage') || hasPermission(user, 'processes.create')) return true;
  if (isSecretaryWorkspaceRestricted(user)) return true;
  return false;
}

export function canReadAuditTrail(user) {
  if (!user) return false;
  if (user.isPrincipal === true) return true;
  const authRole = String(user.role || '').trim().toLowerCase();
  if (authRole === 'admin' || authRole === 'master_admin') return true;
  return hasPermission(user, 'audit.read') || hasPermission(user, 'office.manage');
}

/**
 * Tratar publicação, criar tarefa a partir dela e desfazer essa criação seguem a
 * mesma regra. A secretaria não lê publicações, então não trata nem com a permissão
 * avulsa concedida.
 */
export function canTreatPublications(user) {
  if (!user || isSecretaryWorkspaceRestricted(user)) return false;
  const authRole = String(user.role || '').trim().toLowerCase();
  return authRole === 'admin' || authRole === 'master_admin'
    || hasPermission(user, 'office.manage') || hasPermission(user, 'publications.treat');
}

export const TREAT_PUBLICATIONS_FORBIDDEN_MESSAGE = 'Seu perfil não tem permissão para tratar ou unificar publicações.';

export function canManageFinance(user) {
  return hasPermission(user, 'finance.read') || hasPermission(user, 'finance.write') || hasPermission(user, 'office.manage');
}

// Gravar lançamento exige direito próprio. `finance.read` só lê: quem enxerga não
// edita. `office.manage` continua valendo porque administra o escritório inteiro.
export function canWriteFinancial(user) {
  if (user?.financeBlockedByPlan === true) return false;
  return hasPermission(user, 'finance.write') || hasPermission(user, 'office.manage');
}

// Permissões de consulta, IA e monitoramento pessoal não autorizam a edição do acervo.
// Papéis de fábrica, inclusive estágio e secretaria, têm regras operacionais próprias.
const OFFICE_WRITE_PERMISSIONS = new Set([
  'office.manage', 'office.principal', 'processes.create', 'processes.assign',
  'processes.archive', 'publications.treat', 'tasks.assign', 'finance.write'
]);

export function isReadOnlyOfficeRole(user) {
  const roleId = String(user?.officeRoleId || '').trim();
  if (!roleId || isFactoryOfficeRole(roleId) || user.isPrincipal || ['admin', 'master_admin'].includes(user.role)) return false;
  return !Array.isArray(user.permissions) || !user.permissions.some(permission => OFFICE_WRITE_PERMISSIONS.has(permission));
}

// A visibilidade do lançamento deriva do processo vinculado, não de um campo de dono
// paralelo. Sem vínculo resolvido, vale o autor do lançamento — regra conservadora.
export function canAccessFinancialEntry(user, entry, processIndex, teams = []) {
  if (!entry) return false;
  if (isSuppressedRecord(entry)) return false;
  const index = processIndex instanceof Map ? processIndex : buildProcessIndex(processIndex);
  const process = processForRecord(entry, index);
  if (process?.scope === 'private') return ownerMatchesUser(process.privateOwnerUserId, user);
  if (entry.scope === 'private') return ownerMatchesUser(entry.privateOwnerUserId || entry.ownerUserId || entry.createdByUserId, user);
  if (canManageFinance(user)) return true;
  if (process) return canAccessProcess(user, process, teams);
  const userId = identity(user);
  return Boolean(userId && String(entry.createdByUserId || '') === userId);
}

export function canAccessCalculation(user, calc, processIndex, teams = []) {
  if (!calc) return false;
  if (isSuppressedRecord(calc)) return false;
  if (calc.scope === 'private') {
    return ownerMatchesUser(calc.privateOwnerUserId || calc.ownerUserId || calc.createdByUserId, user);
  }
  const index = processIndex instanceof Map ? processIndex : buildProcessIndex(processIndex);
  const process = processForRecord(calc, index) || processForRecord(calc.entrada, index);
  if (process?.scope === 'private') return ownerMatchesUser(process.privateOwnerUserId, user);
  if (process) return canAccessProcess(user, process, teams);
  if (hasPermission(user, 'office.manage') || hasPermission(user, 'processes.read_all') || hasPermission(user, 'finance.read')) {
    return true;
  }
  if (calc.createdByUserId) return ownerMatchesUser(calc.createdByUserId, user);
  if (calc.createdBy) {
    const actor = String(calc.createdBy).trim();
    return Boolean(actor && (actor === String(user?.displayName || '').trim() || actor === String(user?.username || '').trim()));
  }
  return false;
}

function filterCollection(list, predicate) {
  return Array.isArray(list) ? list.filter(predicate) : list;
}

export function canProjectProcessForFinance(user, process, teams = []) {
  if (!process || typeof process !== 'object') return false;
  if (isSuppressedRecord(process)) return false;
  if (process.scope === 'private') return false;
  if (String(process.workspaceId || '') && user?.workspaceId && String(process.workspaceId) !== String(user.workspaceId)) return false;
  if (!canManageFinance(user)) return false;
  return !canAccessProcess(user, process, teams);
}

export function projectFinancialProcess(process) {
  if (!process || typeof process !== 'object') return null;
  const projected = {};
  for (const field of PROCESS_FINANCE_PROJECTION_IDENTITY_FIELDS) {
    if (process[field] !== undefined) projected[field] = structuredClone(process[field]);
  }
  projected.scope = 'office';
  for (const field of PROCESS_FINANCE_FIELDS) {
    if (process[field] !== undefined) projected[field] = structuredClone(process[field]);
  }
  // Só na leitura: a tela sabe que recebeu um resumo e pede apenas o que este perfil grava. Nunca é gravado.
  projected.financeSummary = true;
  return projected;
}

/** Datas que a tela carimba em toda edição e campos de acesso, que são do servidor: não são alteração da pessoa. */
const SUMMARY_IGNORED_FIELDS = new Set([...PROCESS_FINANCE_FIELDS, 'financeSummary', 'updatedAt', 'financialUpdatedAt', 'scope', 'privateOwnerUserId', 'ownerUserId',
  'promotedFromPrivateAt', 'assignmentStatus', 'assignedBy', 'assignedAt', 'assignedTeamIds', 'accessGrants']);
const comparable = value => (value === undefined || value === null || value === '' || value === false || (Array.isArray(value) && !value.length) ? '' : JSON.stringify(value));

/**
 * O que a edição de um resumo financeiro perde: só os dados financeiros são gravados. `restored` quando nada do que foi
 * enviado vale, `partial` quando os financeiros foram gravados e o resto não, ou vazio.
 */
function summaryEditLoss(official, sent, financeWritable) {
  const summary = projectFinancialProcess(official);
  const lost = Object.keys(sent).some(field => !SUMMARY_IGNORED_FIELDS.has(field) && comparable(sent[field]) !== comparable(summary[field]));
  if (!lost) return '';
  const saved = financeWritable && PROCESS_FINANCE_FIELDS.some(field => Object.hasOwn(sent, field) && comparable(sent[field]) !== comparable(summary[field]));
  return saved ? 'partial' : 'restored';
}

export function filterOfficeState(state, user, { teams = [], processIndex: providedProcessIndex = null, contactIndex: providedContactIndex = null } = {}) {
  if (!state || typeof state !== 'object') return state;
  const next = structuredClone(state);
  const processIndex = providedProcessIndex instanceof Map ? providedProcessIndex : buildProcessIndex(state.processes);
  const contactIndex = providedContactIndex instanceof Map ? providedContactIndex : buildContactIndex(state.contacts);
  next.processes = Array.isArray(state.processes)
    ? state.processes.flatMap(process => {
      if (canAccessProcess(user, process, teams)) return [process];
      if (canProjectProcessForFinance(user, process, teams)) {
        const projected = projectFinancialProcess(process);
        return projected ? [projected] : [];
      }
      return [];
    })
    : state.processes;
  next.tasks = filterCollection(state.tasks, task => canAccessTask(user, task, processIndex, teams));
  next.intimations = filterCollection(state.intimations, item => canAccessPublication(user, item, processIndex, teams));
  next.communications = filterCollection(state.communications, item => canAccessPublication(user, item, processIndex, teams));
  next.contacts = filterCollection(state.contacts, item => canAccessContact(user, item, processIndex, teams, contactIndex));
  next.agenda = filterCollection(state.agenda, item => canAccessAgenda(user, item, processIndex, teams));
  next.documents = filterCollection(state.documents, item => canAccessDocument(user, item, processIndex, teams, contactIndex));
  next.leads = filterCollection(state.leads, item => canAccessContact(user, item, processIndex, teams, contactIndex));
  next.calculations = filterCollection(state.calculations, item => canAccessCalculation(user, item, processIndex, teams));
  // Financeiro segue o mesmo predicado nos dois pontos de projeção (filtro e merge).
  // Antes aqui o binário `canManageFinance` zerava a coleção inteira.
  next.officeExpenses = filterCollection(state.officeExpenses, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
  next.financialEntries = filterCollection(state.financialEntries, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
  next.officeRecurringExpenses = filterCollection(state.officeRecurringExpenses, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
  next.officeImportRules = filterCollection(state.officeImportRules, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
  if (!hasPermission(user, 'audit.read') && !hasPermission(user, 'office.manage')) next.audit = [];
  next.settings = settingsVisibleTo(state.settings, user, suppressionAccess(user, true));
  return next;
}

/** Como a pessoa lê a lista de processos excluídos: a mesma regra vale na leitura e na gravação. */
export function suppressionAccess(user, enforced) {
  return { enforced, readsAllProcesses: isManager(user) };
}

export const SECRETARY_RESTRICTED_COLLECTIONS = Object.freeze([
  'intimations',
  'communications',
  'calculations',
  'terms',
  'audit',
  'officeExpenses',
  'financialEntries',
  'officeRecurringExpenses',
  'officeImportRules'
]);

export const SECRETARY_REDACTED_PROCESS_FIELDS = Object.freeze([
  'feeType',
  'feePercentage',
  'feeAmount',
  'feeMonthly',
  'feeStatus',
  'feeNotes',
  'feeInstallments',
  'receipts',
  'expenses',
  'rpvAmount',
  'requisitionType',
  'requisitionAmount',
  'requisitionBank',
  'requisitionStatus'
]);

export const SECRETARY_REDACTED_CONTACT_FIELDS = Object.freeze([
  'expenses',
  'receipts',
  'feeInstallments'
]);

export const SECRETARY_ALLOWED_SEARCH_TYPES = Object.freeze(new Set(['process', 'contact', 'lead', 'task', 'document', 'appointment']));

/**
 * Restringe dados financeiros, publicações, cálculos e auditoria para o papel `secretary`,
 * inclusive em escritórios com `accessMode === 'shadow'`. A Secretária mantém acesso aos
 * processos do escritório (para cadastro e impressão de etiquetas), sem campos financeiros
 * e sem processos privados de advogados. Contas principais e gestores nunca entram aqui.
 */
export function isSecretaryWorkspaceRestricted(user) {
  if (!user || user.isPrincipal === true) return false;
  const authRole = String(user.role || '').trim().toLowerCase();
  if (['admin', 'master_admin'].includes(authRole)) return false;
  if (hasPermission(user, 'office.manage')) return false;
  return String(user.officeRoleId || '').trim().toLowerCase() === 'secretary';
}

/**
 * Identifica estagiários sem privilégio administrativo ou permissão `office.manage`
 * para bloquear leitura de diagnósticos sensíveis de integrações/certificados A1.
 */
export function isInternWorkspaceRestricted(user) {
  if (!user || user.isPrincipal === true) return false;
  const authRole = String(user.role || '').trim().toLowerCase();
  if (['admin', 'master_admin'].includes(authRole)) return false;
  if (hasPermission(user, 'office.manage')) return false;
  return String(user.officeRoleId || '').trim().toLowerCase() === 'intern';
}

export function redactSecretaryProcessFields(process, user) {
  if (!process || typeof process !== 'object' || !isSecretaryWorkspaceRestricted(user)) return process;
  const sanitized = { ...process };
  for (const field of SECRETARY_REDACTED_PROCESS_FIELDS) delete sanitized[field];
  return sanitized;
}

export function redactSecretaryContactFields(contact, user) {
  if (!contact || typeof contact !== 'object' || !isSecretaryWorkspaceRestricted(user)) return contact;
  const sanitized = { ...contact };
  for (const field of SECRETARY_REDACTED_CONTACT_FIELDS) delete sanitized[field];
  return sanitized;
}

export function filterShadowRestrictedState(state, user, { teams = [], processIndex: providedProcessIndex = null, contactIndex: providedContactIndex = null } = {}) {
  if (!state || typeof state !== 'object') return state;
  const next = structuredClone(state);
  const processIndex = providedProcessIndex instanceof Map ? providedProcessIndex : buildProcessIndex(state.processes);
  if (!canReadAuditTrail(user)) {
    next.audit = [];
  }
  if (isInternWorkspaceRestricted(user) && !canManageFinance(user)) {
    for (const collection of ['officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules']) {
      if (collection in next) next[collection] = [];
    }
    if (Array.isArray(next.processes)) {
      next.processes = next.processes.map(process => {
        if (!process || typeof process !== 'object') return process;
        const sanitized = { ...process };
        for (const field of SECRETARY_REDACTED_PROCESS_FIELDS) delete sanitized[field];
        return sanitized;
      });
    }
    if (Array.isArray(next.contacts)) {
      next.contacts = next.contacts.map(contact => {
        if (!contact || typeof contact !== 'object') return contact;
        const sanitized = { ...contact };
        for (const field of SECRETARY_REDACTED_CONTACT_FIELDS) delete sanitized[field];
        return sanitized;
      });
    }
    return next;
  }
  if (!canManageFinance(user)) {
    next.officeExpenses = filterCollection(state.officeExpenses, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
    next.financialEntries = filterCollection(state.financialEntries, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
    next.officeRecurringExpenses = filterCollection(state.officeRecurringExpenses, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
    next.officeImportRules = filterCollection(state.officeImportRules, entry => canAccessFinancialEntry(user, entry, processIndex, teams));
  }
  return next;
}

export function filterSecretaryRestrictedState(state, user) {
  if (!state || typeof state !== 'object' || !isSecretaryWorkspaceRestricted(user)) return state;
  const next = structuredClone(state);
  for (const collection of SECRETARY_RESTRICTED_COLLECTIONS) {
    if (collection in next) next[collection] = [];
  }
  if (Array.isArray(next.processes)) {
    next.processes = next.processes.map(process => redactSecretaryProcessFields(process, user));
  }
  if (Array.isArray(next.contacts)) {
    next.contacts = next.contacts.map(contact => redactSecretaryContactFields(contact, user));
  }
  return next;
}

export function preserveSecretaryRestrictedCollections(current, next, user) {
  if (!next || typeof next !== 'object' || !isSecretaryWorkspaceRestricted(user)) return next;
  const baseline = current && typeof current === 'object' ? current : {};
  for (const collection of SECRETARY_RESTRICTED_COLLECTIONS) {
    if (Array.isArray(baseline[collection])) {
      next[collection] = structuredClone(baseline[collection]);
    } else if (collection in baseline) {
      next[collection] = structuredClone(baseline[collection]);
    } else if (collection in next) {
      next[collection] = [];
    }
  }
  if (Array.isArray(next.processes)) {
    const officialOf = officialFinder(baseline.processes);
    next.processes = next.processes.map(process => {
      if (!process || typeof process !== 'object') return process;
      const existing = officialOf(process);
      if (!existing) {
        const clean = { ...process, scope: 'office', privateOwnerUserId: undefined };
        for (const field of SECRETARY_REDACTED_PROCESS_FIELDS) delete clean[field];
        return clean;
      }
      const merged = { ...process };
      for (const field of SECRETARY_REDACTED_PROCESS_FIELDS) {
        if (existing[field] !== undefined) merged[field] = structuredClone(existing[field]);
        else delete merged[field];
      }
      merged.scope = existing.scope === 'private' ? 'private' : 'office';
      merged.privateOwnerUserId = existing.privateOwnerUserId;
      return merged;
    });
  }
  if (Array.isArray(next.contacts)) {
    const officialOf = officialFinder(baseline.contacts);
    next.contacts = next.contacts.map(contact => {
      if (!contact || typeof contact !== 'object') return contact;
      const existing = officialOf(contact);
      if (!existing) {
        const clean = { ...contact, scope: 'office', privateOwnerUserId: undefined };
        for (const field of SECRETARY_REDACTED_CONTACT_FIELDS) delete clean[field];
        return clean;
      }
      const merged = { ...contact };
      for (const field of SECRETARY_REDACTED_CONTACT_FIELDS) {
        if (existing[field] !== undefined) merged[field] = structuredClone(existing[field]);
        else delete merged[field];
      }
      merged.scope = existing.scope === 'private' ? 'private' : 'office';
      merged.privateOwnerUserId = existing.privateOwnerUserId;
      return merged;
    });
  }
  if (baseline.settings !== undefined) next.settings = structuredClone(baseline.settings);
  if (baseline.sources !== undefined) next.sources = structuredClone(baseline.sources);
  if (baseline.configuration !== undefined) next.configuration = structuredClone(baseline.configuration);
  return next;
}

export const PRIVATE_SCOPE_COLLECTIONS = Object.freeze(['processes', 'tasks', 'intimations', 'communications', 'contacts', 'agenda', 'documents', 'leads', 'terms', 'calculations', 'officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules', 'audit']);

export const FLUSH_PRIVATE_ALLOWED_COLLECTIONS = Object.freeze(['processes', 'tasks', 'agenda', 'contacts', 'documents', 'calculations']);

/**
 * Diz se um registro recebido repete um que a pessoa não vê e, por isso, sai do corpo da gravação. O `id`
 * sempre conta. O `externalId` vem da fonte e pode se repetir em acervos diferentes: só conta no mesmo
 * acervo, e nunca contra um registro que já estava no acervo e que a pessoa vê.
 */
function repeatsHidden(hidden, current) {
  const clean = value => String(value ?? '').trim();
  const hiddenIds = new Set(hidden.map(item => clean(item?.id)).filter(Boolean));
  const hiddenKeys = new Set(hidden.flatMap(item => [clean(item?.id), clean(item?.externalId)].filter(Boolean).map(value => `${collectionKey(item)}|${value}`)));
  const unseen = new Set(hidden);
  const visible = current.filter(item => item && !unseen.has(item) && clean(item.id));
  const visibleIds = new Set(visible.map(item => clean(item.id)));
  const visibleKeys = new Set(visible.map(item => `${collectionKey(item)}|${clean(item.id)}`));
  return item => {
    const id = clean(item.id);
    const key = collectionKey(item);
    if (id && hiddenIds.has(id)) return !visibleKeys.has(`${key}|${id}`);
    if (id && visibleIds.has(id)) return false;
    return [id, clean(item.externalId)].some(value => value && hiddenKeys.has(`${key}|${value}`));
  };
}

/**
 * Invariante do flush (`POST /api/state`) em ambos os modos (`shadow` e `enforced`):
 * - Em registros existentes de qualquer coleção em `PRIVATE_SCOPE_COLLECTIONS`, o
 *   servidor preserva sempre `scope`, `privateOwnerUserId` e `promotedFromPrivateAt`
 *   do registro oficial (bloqueia `office -> private`, `private -> office` e troca de dono).
 * - Em registros novos declarados `scope: 'private'` (ou com `privateOwnerUserId`):
 *   - Se a coleção for permitida, o ator for elegível e não houver plantio de dono alheio,
 *     persiste como `scope: 'private'` com `privateOwnerUserId` carimbado pelo servidor.
 *   - Caso falhe qualquer pré-condição (ator inelegível, `privateMonitoring === 'disabled'`,
 *     coleção proibida como financeiro/leads/intimações ou dono de colega), o registro é
 *     descartado (fail-closed) — NUNCA convertido silenciosamente em `scope: 'office'`.
 */
export function enforceImmutablePrivateScopes(current, incoming, {
  user = null,
  allowPrivateCreation = false,
  allowPrivateTermCreation = false,
  allowedPrivateCollections = FLUSH_PRIVATE_ALLOWED_COLLECTIONS
} = {}) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming;
  const baseline = current && typeof current === 'object' ? current : {};
  const actorId = String(user?.id || user?.userId || '').trim();
  const allowedSet = allowedPrivateCollections instanceof Set
    ? allowedPrivateCollections
    : new Set(Array.isArray(allowedPrivateCollections) ? allowedPrivateCollections : []);
  // Ocorrência editada de uma série particular: é de quem é a série, mesmo que o navegador não informe o escopo.
  let seriesOwner = null;
  const ownerOfSeries = record => {
    const seriesId = String(record?.recurrence?.exceptionOf || '').trim();
    if (!seriesId) return '';
    if (!seriesOwner) {
      const indices = {
        processIndex: buildProcessIndex([...(Array.isArray(baseline.processes) ? baseline.processes : []), ...(Array.isArray(incoming.processes) ? incoming.processes : [])]),
        contactIndex: buildContactIndex([...(Array.isArray(baseline.contacts) ? baseline.contacts : []), ...(Array.isArray(incoming.contacts) ? incoming.contacts : [])])
      };
      const stored = officeFirstById(baseline.agenda);
      const sent = officeFirstById(incoming.agenda);
      seriesOwner = id => privateOwnerForRecord(stored.get(id) || sent.get(id), indices);
    }
    return seriesOwner(seriesId);
  };
  for (const name of PRIVATE_SCOPE_COLLECTIONS) {
    if (!Array.isArray(incoming[name])) continue;
    const officialOf = officialFinder(baseline[name]);
    incoming[name] = incoming[name].flatMap(record => {
      if (!record || typeof record !== 'object' || Array.isArray(record)) return [record];
      const official = officialOf(record);
      const copy = { ...record };
      const seriesPrivateOwner = !official && name === 'agenda' ? ownerOfSeries(record) : '';
      if (seriesPrivateOwner) {
        if (!user || !ownerMatchesUser(seriesPrivateOwner, user)) return [];
        copy.scope = 'private';
        copy.privateOwnerUserId = seriesPrivateOwner;
        delete copy.ownerUserId;
        delete copy.promotedFromPrivateAt;
        return [copy];
      }
      if (!official) {
        const declaredPrivate = String(record.scope || '').trim().toLowerCase() === 'private';
        const declaredPrivateOwner = String(record.privateOwnerUserId || (declaredPrivate ? record.ownerUserId : '') || '').trim();
        if (declaredPrivate || declaredPrivateOwner) {
          if (declaredPrivateOwner && (!user || !ownerMatchesUser(declaredPrivateOwner, user))) {
            return [];
          }
          const canCreateHere = name === 'terms'
            ? (declaredPrivate && allowPrivateTermCreation && Boolean(actorId))
            : (declaredPrivate && allowPrivateCreation && Boolean(actorId) && allowedSet.has(name));
          if (canCreateHere) {
            copy.scope = 'private';
            copy.privateOwnerUserId = actorId;
            if (name === 'terms') copy.ownerUserId = actorId;
            else delete copy.ownerUserId;
            delete copy.promotedFromPrivateAt;
            return [copy];
          }
          return [];
        }
        copy.scope = 'office';
        delete copy.privateOwnerUserId;
        delete copy.promotedFromPrivateAt;
        return [copy];
      }
      if (official.scope === 'private') {
        copy.scope = 'private';
        if (official.privateOwnerUserId !== undefined) copy.privateOwnerUserId = official.privateOwnerUserId;
        else delete copy.privateOwnerUserId;
        if (official.ownerUserId !== undefined) copy.ownerUserId = official.ownerUserId;
        else delete copy.ownerUserId;
        if (official.promotedFromPrivateAt !== undefined) copy.promotedFromPrivateAt = official.promotedFromPrivateAt;
        else delete copy.promotedFromPrivateAt;
        return [copy];
      }
      copy.scope = 'office';
      delete copy.privateOwnerUserId;
      // Quem cadastrou é dado do servidor: a aba que criou o registro ainda não o conhece e o apagaria na gravação seguinte.
      if (OWNED_ON_CREATE_COLLECTIONS.has(name) && official.ownerUserId !== undefined) copy.ownerUserId = official.ownerUserId;
      if (name === 'agenda' && copy.followerUserIds === undefined && official.followerUserIds !== undefined) copy.followerUserIds = official.followerUserIds;
      if (official.promotedFromPrivateAt !== undefined) copy.promotedFromPrivateAt = official.promotedFromPrivateAt;
      else delete copy.promotedFromPrivateAt;
      return [copy];
    });
  }
  return incoming;
}

export function recordPrivateOwner(record, { termsById, processIndex, contactIndex }) {
  if (!record || typeof record !== 'object') return { owner: '', linkedPrivate: false };
  const owner = privateOwnerForRecord(record, { termsById, processIndex, contactIndex });
  const linkedProcess = processForMonitoringRecord(record, processIndex)
    || processForMonitoringRecord(record.entrada, processIndex);
  const linkedContactId = record.ownerType === 'contact' && record.ownerId
    ? String(record.ownerId)
    : (record.contactId ? String(record.contactId).trim() : '');
  const linkedContact = linkedContactId && contactIndex instanceof Map
    ? contactIndex.get(linkedContactId)
    : null;
  const linkedPrivate = linkedProcess?.scope === 'private'
    || linkedContact?.scope === 'private'
    || (Array.isArray(record.relatedProcessNumbers)
      && record.relatedProcessNumbers.some(number => processForMonitoringRecord({ process: number }, processIndex)?.scope === 'private'));
  return { owner, linkedPrivate };
}

/**
 * Regra única do escopo privado: registro suprimido, dono ausente em registro
 * privado (ou ligado a privado alheio) e dono diferente ficam fora. Usada pelo
 * filtro de estado e pelo contexto da busca para não haver duas semânticas.
 */
export function privateScopeAllowed(user, record, scopeIndices) {
  if (!record || typeof record !== 'object') return false;
  if (isSuppressedRecord(record)) return false;
  const { owner, linkedPrivate } = recordPrivateOwner(record, scopeIndices);
  if ((record.scope === 'private' || linkedPrivate) && !owner) return false;
  return !owner || ownerMatchesUser(owner, user);
}

export function filterPrivateScopeState(state, user, { teams = [] } = {}) {
  if (!state || typeof state !== 'object') return state;
  const next = { ...state };
  const processIndex = buildProcessIndex(state.processes);
  const contactIndex = buildContactIndex(state.contacts);
  const termsById = monitoringTermsById(state.terms);
  const scopeIndices = { termsById, processIndex, contactIndex };
  for (const name of PRIVATE_SCOPE_COLLECTIONS) {
    if (!Array.isArray(state[name])) continue;
    next[name] = name === 'audit'
      ? visibleAuditEntries(state.audit, user, state)
      : state[name].filter(record => privateScopeAllowed(user, record, scopeIndices));
  }
  if (state.settings) next.settings = settingsVisibleTo(state.settings, user);
  return next;
}

const SEARCH_RESULT_COLLECTIONS = Object.freeze({
  document: 'documents',
  process: 'processes',
  contact: 'contacts',
  lead: 'leads',
  publication: 'intimations',
  note: 'intimations',
  task: 'tasks',
  appointment: 'agenda'
});

function recordsById(records) {
  const index = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id || '');
    if (!index.has(id)) index.set(id, record);
  }
  return index;
}

/**
 * Monta uma única vez o contexto de acesso usado pela busca global: índices de
 * processo/contato, conjunto de ids visíveis no escopo privado e coleções do modo
 * enforced. Vive só na requisição — nunca vira cache entre sessões.
 */
function auditRecordKey(record) {
  return String(record?.id || `${record?.at || ''}-${record?.action || ''}`);
}

/** A busca lê o texto inteiro do evento: só entra o que a pessoa vê com o detalhe. */
function searchableAuditKeys(user, state) {
  return new Set(visibleAuditEntries(state.audit || [], user, state)
    .filter(entry => entry.detail !== RESTRICTED_AUDIT_DETAIL)
    .map(auditRecordKey));
}

function createSearchAccessContext(user, state, { teams = [], enforced = false, privacy = true } = {}) {
  const source = state && typeof state === 'object' ? state : {};
  const scopeIndices = {
    termsById: monitoringTermsById(source.terms),
    processIndex: buildProcessIndex(source.processes),
    contactIndex: buildContactIndex(source.contacts)
  };
  const visibleIds = new Map();
  if (privacy) {
    for (const name of PRIVATE_SCOPE_COLLECTIONS) {
      const ids = new Set();
      if (name === 'audit') {
        visibleIds.set(name, searchableAuditKeys(user, source));
        continue;
      }
      for (const record of Array.isArray(source[name]) ? source[name] : []) {
        if (privateScopeAllowed(user, record, scopeIndices)) ids.add(String(record?.id || ''));
      }
      visibleIds.set(name, ids);
    }
  }
  const collections = new Map();
  if (enforced) {
    for (const name of new Set(Object.values(SEARCH_RESULT_COLLECTIONS))) {
      collections.set(name, recordsById(source[name]));
    }
    if (!visibleIds.has('audit')) visibleIds.set('audit', searchableAuditKeys(user, source));
  }
  return { user, teams, enforced, ...scopeIndices, scopeIndices, visibleIds, collections };
}

function privateSearchResultAllowed(result, context) {
  const type = String(result?.entityType || '').toLowerCase();
  const id = String(result?.id || '');
  if (type === 'movement' || type === 'financial') return context.visibleIds.get('processes').has(id);
  if (type === 'prompt') return true;
  if (type === 'audit') {
    const visible = context.visibleIds.get('audit');
    return visible ? visible.has(id) : false;
  }
  const collection = SEARCH_RESULT_COLLECTIONS[type];
  const visible = collection ? context.visibleIds.get(collection) : null;
  return visible ? visible.has(id) : false;
}

function enforcedSearchResultAllowed(result, context) {
  const type = String(result?.entityType || '').toLowerCase();
  const id = String(result?.id || '');
  const { user, teams, processIndex } = context;
  if (type === 'movement') {
    const process = processIndex.get(id);
    return process ? canAccessProcess(user, process, teams) : false;
  }
  if (type === 'financial') {
    if (!canManageFinance(user)) return false;
    const process = processIndex.get(id);
    return process
      ? (canAccessProcess(user, process, teams) || canProjectProcessForFinance(user, process, teams))
      : false;
  }
  if (type === 'prompt') return true;
  if (type === 'audit') {
    if (!hasPermission(user, 'audit.read') && !hasPermission(user, 'office.manage')) return false;
    return context.visibleIds.get('audit').has(id);
  }
  const collection = SEARCH_RESULT_COLLECTIONS[type];
  if (!collection) return false;
  const item = context.collections.get(collection)?.get(id);
  if (!item) return false;
  if (collection === 'processes') return canAccessProcess(user, item, teams);
  if (collection === 'tasks') return canAccessTask(user, item, processIndex, teams);
  if (collection === 'intimations') return canAccessPublication(user, item, processIndex, teams);
  if (collection === 'contacts' || collection === 'leads') return canAccessContact(user, item, processIndex, teams, context.contactIndex);
  if (collection === 'agenda') return canAccessAgenda(user, item, processIndex, teams);
  if (collection === 'documents') return canAccessDocument(user, item, processIndex, teams, context.contactIndex);
  return false;
}

/**
 * Predicado de acesso da busca global para uma requisição. O contexto é montado
 * uma vez e reutilizado em todos os resultados, inclusive no caminho enforced.
 * Escopo privado alheio continua fora; sem contexto válido, nega (fail-closed).
 */
export function createSearchAccessFilter(user, state, { teams = [], enforced = false } = {}) {
  const secretaryRestricted = isSecretaryWorkspaceRestricted(user);
  const allowAudit = canReadAuditTrail(user);
  const allowFinance = canManageFinance(user);
  const context = createSearchAccessContext(user, state, { teams, enforced });
  return result => {
    const type = String(result?.entityType || '').toLowerCase();
    if (secretaryRestricted && !SECRETARY_ALLOWED_SEARCH_TYPES.has(type)) return false;
    if (type === 'audit' && !allowAudit) return false;
    if (type === 'financial' && !allowFinance) return false;
    return privateSearchResultAllowed(result, context)
      && (!enforced || enforcedSearchResultAllowed(result, context));
  };
}

export function canAccessSearchResult(user, result, state, teams = []) {
  const context = createSearchAccessContext(user, state, { teams, enforced: true, privacy: false });
  return enforcedSearchResultAllowed(result, context);
}

export function filterPrivateSearchResults(user, results, state, { teams = [] } = {}) {
  const context = createSearchAccessContext(user, state, { teams, privacy: true });
  return (Array.isArray(results) ? results : []).filter(result => privateSearchResultAllowed(result, context));
}

export function mergePrivateScopeState(current, incoming, user, {
  teams = [],
  allowPrivateCreation = false,
  allowPrivateTermCreation = false,
  allowedPrivateCollections = FLUSH_PRIVATE_ALLOWED_COLLECTIONS,
  report = null,
  readView = null
} = {}) {
  if (!current || !incoming) return incoming;
  const next = structuredClone(incoming);
  if (isReadOnlyOfficeRole(user)) {
    applyReadOnlyClientGate(current, next, readView, report);
    return enforceImmutablePrivateScopes(current, next, { user, allowPrivateCreation, allowPrivateTermCreation, allowedPrivateCollections });
  }
  const originOf = seriesOriginFinder(current.agenda, next.agenda);
  for (const name of OWNED_ON_CREATE_COLLECTIONS) {
    const officialOf = officialFinder(current[name]);
    for (const item of Array.isArray(next[name]) ? next[name] : []) {
      if (!item || typeof item !== 'object' || collectionKey(item) !== 'office' || officialOf(item)) continue;
      const origin = name === 'agenda' ? originOf(item) : null;
      applyServerOwner(item, origin && collectionKey(origin) === 'office' ? origin : null, user);
    }
  }
  const processIndex = buildProcessIndex(current.processes);
  const contactIndex = buildContactIndex(current.contacts);
  const termsById = monitoringTermsById(current.terms);
  const scopeIndices = { termsById, processIndex, contactIndex };
  for (const name of PRIVATE_SCOPE_COLLECTIONS) {
    const currentItems = Array.isArray(current[name]) ? current[name] : [];
    // Mesmo predicado da leitura: o que não é entregue ao navegador não pode ser
    // reescrito nem removido pelo flush. Registro privado sem dono resolvível fica
    // oculto e preservado, em vez de desaparecer em silêncio.
    const hidden = currentItems.filter(record => !privateScopeAllowed(user, record, scopeIndices));
    if (!hidden.length) continue;
    const repeats = repeatsHidden(hidden, currentItems);
    const incomingItems = Array.isArray(next[name]) ? next[name] : [];
    next[name] = [...hidden, ...incomingItems.filter(item => item && typeof item === 'object' && !Array.isArray(item) && !repeats(item))];
  }
  return enforceImmutablePrivateScopes(current, next, {
    user,
    allowPrivateCreation,
    allowPrivateTermCreation,
    allowedPrivateCollections
  });
}

const HIDDEN_COLLECTIONS = ['processes', 'tasks', 'intimations', 'communications', 'contacts', 'agenda', 'documents', 'leads', 'terms', 'calculations'];
const HIDDEN_FINANCE_COLLECTIONS = ['officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules'];

const SERVER_MANAGED_CLIENT_FIELDS = new Set(['scope', 'privateOwnerUserId', 'ownerUserId', 'promotedFromPrivateAt', 'financeSummary']);

/** Impressão estável do registro, ignorando campos que o próprio servidor reescreve no flush. */
function clientRecordFingerprint(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return '';
  const copy = {};
  for (const key of Object.keys(record).sort()) {
    if (!SERVER_MANAGED_CLIENT_FIELDS.has(key)) copy[key] = record[key];
  }
  return JSON.stringify(copy);
}

/**
 * Papel somente leitura: toda coleção editável pelo cliente mantém a versão oficial e
 * cada tentativa (criação, edição ou exclusão) é relatada pelo contrato de descarte.
 */
function applyReadOnlyClientGate(current, next, readView, report) {
  const note = (kind, collection, item) => {
    if (!report) return;
    const id = String(item?.id ?? '').trim();
    if (kind === 'discarded') {
      (report.discarded ||= []).push({ collection, id });
      return;
    }
    if (id) (report[kind] ||= []).push({ collection, id });
  };
  // `terms` já tem gate próprio no flush (`canManageOfficeTerms` / `allowPrivateTermCreation`).
  for (const name of HIDDEN_COLLECTIONS) {
    if (name === 'terms') continue;
    if (!(name in next) && !(name in current)) continue;
    const currentItems = Array.isArray(current[name]) ? current[name] : [];
    const baselineItems = Array.isArray(readView?.[name]) ? readView[name] : currentItems;
    const incomingItems = Array.isArray(next[name]) ? next[name] : [];
    const hasId = item => Boolean(String(item?.id ?? '').trim());
    const baselineByKey = new Map();
    for (const item of baselineItems) {
      if (item && typeof item === 'object' && !Array.isArray(item) && hasId(item)) baselineByKey.set(recordKey(item), item);
    }
    const incomingKeys = new Set();
    for (const item of incomingItems) {
      if (item && typeof item === 'object' && !Array.isArray(item) && hasId(item)) incomingKeys.add(recordKey(item));
    }
    for (const item of incomingItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const base = hasId(item) ? baselineByKey.get(recordKey(item)) : null;
      if (!base) { note('discarded', name, item); continue; }
      if (clientRecordFingerprint(base) !== clientRecordFingerprint(item)) note('restored', name, base);
    }
    for (const base of baselineItems) {
      if (!base || typeof base !== 'object' || Array.isArray(base) || !hasId(base)) continue;
      if (!incomingKeys.has(recordKey(base))) note('restored', name, base);
    }
    if (Array.isArray(current[name])) next[name] = structuredClone(current[name]);
    else delete next[name];
  }
  return next;
}

/** Coleções em que quem cadastra responde pelo registro quando nenhum processo, papel ou responsável já dá acesso. */
const OWNED_ON_CREATE_COLLECTIONS = new Set(['contacts', 'leads', 'agenda']);
const PROCESS_LINK_FIELDS = ['processId', 'process', 'processNumber'];

/**
 * Registro novo do escritório: `ownerUserId` é do servidor, e a tela não põe outra pessoa como dona. A ocorrência
 * editada e a série dividida são continuação da série gravada (`origin`), e por isso a dona e quem a acompanha vêm dela.
 */
function applyServerOwner(item, origin, user) {
  if (!ownerMatchesUser(item.ownerUserId, user)) delete item.ownerUserId;
  if (!origin) return item;
  if (origin.ownerUserId) item.ownerUserId = origin.ownerUserId;
  if (Array.isArray(origin.followerUserIds) && origin.followerUserIds.length) item.followerUserIds = [...origin.followerUserIds];
  return item;
}

/**
 * Procura a série gravada de que um compromisso novo é ocorrência ou continuação. Com duas edições no mesmo envio, a
 * origem pode ser outra série nova: segue de uma em uma até chegar à gravada. `null` quando não há nenhuma.
 */
function seriesOriginFinder(storedAgenda, sentAgenda) {
  const [stored, sent] = [officeFirstById(storedAgenda), officeFirstById(sentAgenda)];
  // Cada série nova é resolvida uma vez; a que ainda está em andamento vale `null`, e assim um círculo também termina.
  const resolved = new Map();
  return item => {
    const path = [];
    let origin = null;
    for (let next = item; next;) {
      const id = String(next.recurrence?.exceptionOf || next.recurrence?.splitFrom || '').trim();
      origin = stored.get(id) || resolved.get(id) || null;
      if (!id || origin || resolved.has(id)) break;
      resolved.set(id, null);
      path.push(id);
      next = sent.get(id);
    }
    for (const id of path) resolved.set(id, origin);
    return origin;
  };
}

/** Processos cadastrados que o registro cita, por identificador ou número. */
function linkedProcesses(record, processIndex) {
  const found = new Set();
  const add = value => {
    const process = processForRecord({ process: value }, processIndex);
    if (process) found.add(process);
  };
  const own = processForRecord(record, processIndex);
  if (own) found.add(own);
  for (const field of PROCESS_LINK_FIELDS) if (record?.[field]) add(String(record[field]));
  if (Array.isArray(record?.relatedProcessNumbers)) for (const number of record.relatedProcessNumbers) add(String(number ?? ''));
  return found;
}

/**
 * Junta o que a tela enviou ao acervo, em `enforced`.
 *
 * Quem decide o acesso a um registro que já existe é a versão gravada: se a pessoa o via, a edição vale mesmo que
 * tire o acesso dela (delegar uma tarefa, retirar o processo). Só a ausência no corpo é exclusão. A exceção é ligar o
 * registro a um processo ou contato que ela não acessa, ou a uma série de compromissos que ela não vê: aí volta a versão
 * gravada, e a tela é avisada. Ocorrência nova de série que não existe ou que ela não vê não entra.
 *
 * `report`, quando informado, recebe `{ collection, id }` em `restored` (a edição foi recusada e nada mudou no registro),
 * em `released` (a edição foi gravada, mas a pessoa deixou de ver o registro) e em `partial` (resumo financeiro do
 * processo: os dados financeiros foram gravados, e os demais não).
 */
export function mergeVisibleClientState(current, incoming, user, {
  teams = [],
  allowPrivateCreation = false,
  allowPrivateTermCreation = false,
  allowedPrivateCollections = FLUSH_PRIVATE_ALLOWED_COLLECTIONS,
  readView = null,
  report = null
} = {}) {
  if (!current || !incoming) return incoming;
  const readOnly = isReadOnlyOfficeRole(user);
  const scopeOptions = {
    user,
    allowPrivateCreation,
    allowPrivateTermCreation,
    allowedPrivateCollections
  };
  const next = enforceImmutablePrivateScopes(current, structuredClone(incoming), scopeOptions);
  if (readOnly) applyReadOnlyClientGate(current, next, readView, report);
  const actorId = identity(user);
  const processIndex = buildProcessIndex(current.processes);
  const contactIndex = buildContactIndex(current.contacts);
  // Depois de conferidos, os processos e contatos deste envio também contam: a planilha traz o processo e a tarefa dele juntos.
  let nextProcessIndex = processIndex;
  let nextContactIndex = contactIndex;
  const note = (kind, collection, item) => {
    const id = String(item?.id ?? '').trim();
    if (report && id) (report[kind] ||= []).push({ collection, id });
  };
  const applyAccessFields = (item, previous) => {
    if (!previous) {
      const keepPrivate = allowPrivateCreation && item.scope === 'private' && Boolean(actorId);
      item.scope = keepPrivate ? 'private' : 'office';
      if (keepPrivate) item.privateOwnerUserId = actorId;
      else delete item.privateOwnerUserId;
      delete item.promotedFromPrivateAt;
      item.assignmentStatus = actorId ? 'provisional' : 'unassigned';
      item.responsibleUserIds = actorId ? [actorId] : [];
      item.assignedTeamIds = [];
      item.accessGrants = [];
      return item;
    }
    item.scope = previous.scope === 'private' ? 'private' : 'office';
    if (previous.scope === 'private' && previous.privateOwnerUserId !== undefined) {
      item.privateOwnerUserId = previous.privateOwnerUserId;
    } else {
      delete item.privateOwnerUserId;
    }
    if (previous.promotedFromPrivateAt !== undefined) {
      item.promotedFromPrivateAt = previous.promotedFromPrivateAt;
    } else {
      delete item.promotedFromPrivateAt;
    }
    item.assignedTeamIds = structuredClone(previous.assignedTeamIds || []);
    item.responsibleUserIds = structuredClone(previous.responsibleUserIds || []);
    item.accessGrants = structuredClone(previous.accessGrants || []);
    item.assignmentStatus = previous.assignmentStatus || 'assigned';
    item.assignedBy = previous.assignedBy;
    item.assignedAt = previous.assignedAt;
    return item;
  };
  for (const name of HIDDEN_COLLECTIONS) {
    if (readOnly && name !== 'terms') continue;
    const currentItems = Array.isArray(current[name]) ? current[name] : [];
    const incomingItems = Array.isArray(next[name]) ? next[name] : [];
    const accessible = (item, processes, contacts) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      if (name === 'processes') return canAccessProcess(user, item, teams);
      if (name === 'tasks') return canAccessTask(user, item, processes, teams);
      if (name === 'intimations' || name === 'communications') return canAccessPublication(user, item, processes, teams);
      if (name === 'contacts' || name === 'leads') return canAccessContact(user, item, processes, teams, contacts);
      if (name === 'agenda') return canAccessAgenda(user, item, processes, teams);
      if (name === 'documents') return canAccessDocument(user, item, processes, teams, contacts);
      if (name === 'calculations') return canAccessCalculation(user, item, processes, teams);
      if (name === 'terms') return item?.scope !== 'private' && !item?.privateOwnerUserId
        ? isManager(user)
        : ownerMatchesUser(item.privateOwnerUserId || item.ownerUserId, user);
      return true;
    };
    const predicate = item => accessible(item, processIndex, contactIndex);
    const nextPredicate = item => accessible(item, nextProcessIndex, nextContactIndex);
    const hidden = currentItems.filter(item => !predicate(item));
    const repeats = repeatsHidden(hidden, currentItems);
    const incomingProcesses = name === 'processes'
      ? new Map(
        incomingItems
          .filter(item => item && typeof item === 'object' && !Array.isArray(item) && String(item.id || '').trim())
          .map(item => [recordKey(item), item])
      )
      : null;
    const mergedHidden = name === 'processes'
      ? hidden.map(official => {
        const preserved = structuredClone(official);
        if (!incomingProcesses || !canProjectProcessForFinance(user, official, teams)) return preserved;
        const incomingMatch = incomingProcesses.get(recordKey(official));
        if (!incomingMatch) return preserved;
        const financeWritable = canWriteFinancial(user);
        const loss = summaryEditLoss(official, incomingMatch, financeWritable);
        if (loss) note(loss, name, official);
        if (!financeWritable) return preserved;
        // Perfil financeiro em modo enforced recebe projeção mínima de processos não-privados:
        // atualiza somente campos financeiros permitidos e preserva integralmente os demais campos oficiais.
        for (const field of PROCESS_FINANCE_FIELDS) {
          if (!Object.hasOwn(incomingMatch, field)) continue;
          if (incomingMatch[field] === undefined) delete preserved[field];
          else preserved[field] = structuredClone(incomingMatch[field]);
        }
        // O resumo não traz `economicValue`, então a tela deste perfil não tem como marcá-lo ao gravar a requisição sem valor.
        if (revealsCaseValue(preserved, official)) preserved.economicValueIsCaseValue = true;
        return preserved;
      })
      : hidden;
    const officialProcessIds = name === 'processes' && !canCreateProcess(user)
      ? new Set(currentItems.map(item => String(item?.id ?? '').trim()).filter(Boolean))
      : null;
    // O número identifica o processo nos vínculos: repetir o de um processo do escritório que a pessoa não vê faria as
    // tarefas e publicações dele apontarem para o cadastro dela. O particular de alguém não entra, para não ser revelado.
    const hiddenNumbers = name === 'processes'
      ? new Set(hidden.filter(item => item && item.scope !== 'private' && !isSuppressedRecord(item))
        .flatMap(item => [item.number, item.processNumber, processNumber(item)]).map(value => String(value || '').trim()).filter(Boolean))
      : null;
    const takesHiddenNumber = (item, official) => {
      if (!hiddenNumbers?.size || item.scope === 'private') return false;
      const keysOf = record => [record?.id, record?.processId, record?.number, record?.processNumber, processNumber(record)].map(value => String(value || '').trim()).filter(Boolean);
      const known = new Set(official ? keysOf(official) : []);
      return keysOf(item).some(key => !known.has(key) && hiddenNumbers.has(key));
    };
    /** O registro passou a apontar para um processo ou contato que a pessoa não acessa? */
    const reachesHidden = (item, official) => {
      const before = official ? linkedProcesses(official, processIndex) : new Set();
      if ([...linkedProcesses(item, nextProcessIndex)].some(process => !before.has(process) && !canAccessProcess(user, process, teams))) return true;
      const contactId = String(item?.contactId || '').trim();
      const contact = contactId && contactId !== String(official?.contactId || '').trim() ? nextContactIndex.get(contactId) : null;
      return Boolean(contact) && contact.scope === 'private' && !canAccessContact(user, contact, nextProcessIndex, teams, nextContactIndex);
    };
    const officialOf = officialFinder(currentItems);
    const seriesOf = item => (name === 'agenda' ? String(item?.recurrence?.exceptionOf ?? '').trim() : '');
    /** Séries que esta gravação pode alterar: as gravadas que a pessoa vê e as que ela acabou de criar. */
    const storedSeries = name === 'agenda' ? officeFirstById(currentItems) : null;
    const originOf = name === 'agenda' ? seriesOriginFinder(currentItems, incomingItems) : () => null;
    const newSeries = new Set();
    /** A ocorrência cancela ou altera um dia da série: só vale para quem alcança a série, mesmo sem processo nem contato. */
    const changesUnreachableSeries = (item, official) => {
      const seriesId = seriesOf(item);
      if (!seriesId || (official && seriesOf(official) === seriesId && official.recurrence.occurrenceDate === item.recurrence.occurrenceDate)) return false;
      const series = storedSeries.get(seriesId);
      return series ? !predicate(series) : !newSeries.has(seriesId);
    };
    const accept = item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const id = String(item.id ?? '').trim();
      if (officialProcessIds && (!id || !officialProcessIds.has(id))) return [];
      if (repeats(item)) return [];
      const official = officialOf(item);
      if (official) {
        if (!predicate(official)) return [];
        if (name === 'processes') applyAccessFields(item, official);
        const lost = !nextPredicate(item);
        if (takesHiddenNumber(item, official) || changesUnreachableSeries(item, official) || (lost && reachesHidden(item, official))) {
          note('restored', name, official);
          return [structuredClone(official)];
        }
        if (lost) note('released', name, item);
        return [item];
      }
      if (name === 'processes') {
        if (takesHiddenNumber(item, null)) return [];
        // O responsável provisório vem antes da conferência: sem ele, quem pode cadastrar nunca veria o próprio cadastro.
        applyAccessFields(item, null);
      }
      if (changesUnreachableSeries(item, null)) return [];
      const owned = OWNED_ON_CREATE_COLLECTIONS.has(name);
      if (owned && item.scope !== 'private') {
        const origin = originOf(item);
        applyServerOwner(item, origin && predicate(origin) ? origin : null, user);
      }
      if (nextPredicate(item)) return [item];
      if (!owned || !actorId || reachesHidden(item, null)) return [];
      // Quem grava responde pelo registro. A dona da série continua a vê-lo: ele substitui dias da agenda dela.
      if (item.ownerUserId) item.followerUserIds = [...new Set([...(item.followerUserIds || []), item.ownerUserId])];
      item.ownerUserId = actorId;
      return nextPredicate(item) ? [item] : [];
    };
    // A série vem antes das ocorrências dela, em qualquer ordem de envio.
    const accepted = new Map(incomingItems.filter(item => !seriesOf(item)).map(item => [item, accept(item)]));
    if (name === 'agenda') for (const [item] of [...accepted.values()].filter(result => result.length)) newSeries.add(String(item.id ?? '').trim());
    const visibleIncoming = incomingItems.flatMap(item => accepted.get(item) || accept(item));
    // Id repetido no mesmo lote não vira duas linhas: vale a última versão enviada em cada acervo.
    const uniqueIncoming = [...new Map(visibleIncoming.map((item, index) => [String(item?.id ?? '').trim() ? recordKey(item) : `sem-id-${index}`, item])).values()];
    next[name] = [...mergedHidden, ...uniqueIncoming];
    // O acervo gravado vem primeiro: com o mesmo número, o vínculo continua sendo com o processo que já existia.
    if (name === 'processes') nextProcessIndex = buildProcessIndex([...currentItems, ...uniqueIncoming]);
    if (name === 'contacts') nextContactIndex = buildContactIndex([...currentItems, ...uniqueIncoming]);
  }
  // Financeiro: mesmo predicado de `filterOfficeState`. O merge preserva o registro
  // oculto do estado anterior e descarta a versão que o cliente não enxerga.
  const financeWritable = canWriteFinancial(user);
  for (const name of HIDDEN_FINANCE_COLLECTIONS) {
    const currentItems = Array.isArray(current[name]) ? current[name] : [];
    const incomingItems = Array.isArray(next[name]) ? next[name] : [];
    // Sem direito de gravação, a versão oficial das duas coleções prevalece por
    // inteiro: o cliente pode ler, mas o flush não altera nem cria lançamento.
    if (!financeWritable) {
      next[name] = Array.isArray(current[name]) ? structuredClone(current[name]) : current[name];
      continue;
    }
    const predicate = item => canAccessFinancialEntry(user, item, processIndex, teams);
    const hidden = currentItems.filter(item => !predicate(item));
    // O registro oculto do estado oficial é a fonte única desse id. Um item entrante
    // com o mesmo id — inclusive com o vínculo trocado para um processo que o usuário
    // acessa — é descartado antes do filtro de visibilidade. Sem esse descarte o
    // cliente duplicaria o id e o flush carimbaria a cópia plantada com o autor oficial.
    const repeats = repeatsHidden(hidden, currentItems);
    const officialOf = officialFinder(currentItems);
    const visibleIncoming = incomingItems.flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || repeats(item)) return [];
      if (canAccessFinancialEntry(user, item, nextProcessIndex, teams)) return [item];
      // Quem grava o financeiro lê todos os lançamentos do escritório: o único jeito de perder um deles é ligá-lo ao
      // particular de outra pessoa. O lançamento gravado volta, e a tela é avisada.
      const official = officialOf(item);
      if (!official || !predicate(official)) return [];
      note('restored', name, official);
      return [structuredClone(official)];
    });
    next[name] = [...structuredClone(hidden), ...visibleIncoming];
  }
  if (!readOnly) {
    const previousOf = officialFinder(current.processes);
    next.processes = (next.processes || []).filter(process => process && typeof process === 'object' && !Array.isArray(process))
      .map(process => applyAccessFields(process, previousOf(process)));
  }
  return enforceImmutablePrivateScopes(current, next, scopeOptions);
}

const FLUSH_GUARDED_COLLECTIONS = ['processes', 'tasks', 'intimations', 'contacts', 'agenda', 'leads', 'terms', 'calculations'];

/**
 * Devolve ao corpo do flush o que ele não pode ter apagado: registro que a leitura não
 * entregou a este navegador e, em qualquer caso, publicação (só muda pelas rotas oficiais).
 * Registro que a tela enviou (`submitted`, por coleção) e uma regra retirou também volta: só a ausência no corpo é exclusão.
 * O que sobra é remoção real do usuário, relatada para a auditoria.
 */
export function restoreRecordsUnseenByClient(current, next, readView, submitted = null) {
  const restored = [];
  const removed = [];
  if (!current || !next) return { restored, removed };
  for (const name of FLUSH_GUARDED_COLLECTIONS) {
    const currentItems = Array.isArray(current[name]) ? current[name] : [];
    if (!currentItems.length || !Array.isArray(next[name])) continue;
    // O mesmo id pode estar nos dois acervos: aí a presença é conferida em cada um. Id único vale em qualquer
    // acervo, porque a gravação pode mudar o escopo do registro.
    const timesOf = new Map();
    for (const record of currentItems) timesOf.set(String(record?.id || ''), (timesOf.get(String(record?.id || '')) || 0) + 1);
    const identityOf = record => (timesOf.get(String(record?.id || '')) > 1 ? recordKey(record) : String(record?.id || ''));
    const incomingIds = new Set(next[name].map(identityOf));
    const visibleIds = new Set((Array.isArray(readView?.[name]) ? readView[name] : []).map(identityOf));
    const submittedIds = new Set((Array.isArray(submitted?.[name]) ? submitted[name] : []).map(record => identityOf({ ...record, id: String(record?.id ?? '').trim() })));
    const giveBack = [];
    const seen = new Set();
    let removedCount = 0;
    for (const record of currentItems) {
      const id = String(record?.id || '');
      const identity = identityOf(record);
      if (!id || incomingIds.has(identity) || seen.has(identity)) continue;
      seen.add(identity);
      if (name === 'intimations' && record.mergedInto) continue;
      if (name === 'intimations' || !visibleIds.has(identity) || submittedIds.has(identity)) giveBack.push(record);
      else removedCount += 1;
    }
    if (giveBack.length) {
      next[name] = [...giveBack, ...next[name]];
      restored.push({ collection: name, count: giveBack.length });
    }
    if (removedCount) removed.push({ collection: name, count: removedCount });
  }
  return { restored, removed };
}
