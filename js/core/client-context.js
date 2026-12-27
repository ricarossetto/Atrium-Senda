import { buildLegalTimeline } from './legal-timeline.js?v=3.6.1-r42a.2';
import { requisitionGross } from './plan-access.js?v=3.6.1-r42a.2';
import { normalizeProcessNumber } from './client-reconciliation.js?v=3.6.1-r42a.2';
import { activeIntimations } from './publication-scope.js?v=3.5.0';

const TERMINAL_TASK_STATUSES = new Set(['concluida', 'concluido', 'arquivada', 'arquivado', 'finalizada', 'cancelada']);

export function buildClientContext(state, contact, { timelineLimit = 80 } = {}) {
  if (!state || !contact?.id) return emptyContext();
  const contactId = String(contact.id);
  const registeredNumbers = new Set((contact.relatedProcessNumbers || []).map(normalizeProcessNumber).filter(Boolean));
  const processes = uniqueById((state.processes || []).filter(process => {
    if (String(process?.contactId || '') === contactId) return true;
    const number = normalizeProcessNumber(process?.number || process?.protocol);
    return Boolean(number && registeredNumbers.has(number));
  })).map(process => Object.freeze({
    ...process,
    contextRelationship: String(process.contactId || '') === contactId && contact.contactRole === 'cliente'
      ? 'canonical-client'
      : 'registered-contact'
  }));

  const processIds = new Set(processes.map(process => String(process.id || '')).filter(Boolean));
  const processNumbers = new Set(processes.map(process => normalizeProcessNumber(process.number || process.protocol)).filter(Boolean));
  const linked = record => isDirectContactRecord(record, contactId)
    || processIds.has(String(record?.processId || ''))
    || (record?.ownerType === 'process' && processIds.has(String(record.ownerId || '')))
    || processNumbers.has(normalizeProcessNumber(record?.process || record?.processNumber || record?.number));

  const tasks = uniqueById((state.tasks || []).filter(task => task && task.active !== false && !task.absorbedInto).filter(linked));
  const publications = uniqueById(activeIntimations(state.intimations || []).filter(linked));
  const appointments = uniqueById([...(state.agenda || []), ...(state.events || [])].filter(linked));
  const documents = uniqueById((state.documents || []).filter(document => linked(document)
    || (document?.ownerType === 'contact' && String(document.ownerId || '') === contactId)));
  const financialRecords = uniqueById((state.financial || []).filter(linked));
  const financialProcesses = processes.filter(hasFinancialData);
  const financialSummary = summarizeFinancialProcesses(financialProcesses);
  const timeline = processes.flatMap(process => buildLegalTimeline(state, process, { limit: timelineLimit }).map(event => Object.freeze({
    ...event,
    contextId: `${process.id || normalizeProcessNumber(process.number)}:${event.id}`,
    processId: String(process.id || ''),
    processNumber: String(process.number || process.protocol || '')
  })))
    .sort((left, right) => eventTimestamp(right.date) - eventTimestamp(left.date) || left.contextId.localeCompare(right.contextId))
    .slice(0, Math.max(1, Math.min(Number(timelineLimit) || 80, 300)));

  const openTasks = tasks.filter(task => !TERMINAL_TASK_STATUSES.has(String(task.status || '').toLowerCase()));
  const nextDeadline = openTasks.map(task => task.fatalDeadline || task.deadline).filter(Boolean).sort()[0] || '';

  const companySummary = summarizeCompanyProfile(contact.companyProfile);

  return Object.freeze({
    contactId,
    role: String(contact.contactRole || ''),
    companySummary,
    processes: Object.freeze(processes),
    tasks: Object.freeze(tasks),
    publications: Object.freeze(publications),
    appointments: Object.freeze(appointments),
    documents: Object.freeze(documents),
    financialRecords: Object.freeze(financialRecords),
    financialProcesses: Object.freeze(financialProcesses),
    financialSummary: Object.freeze(financialSummary),
    timeline: Object.freeze(timeline),
    metrics: Object.freeze({
      processes: processes.length,
      openTasks: openTasks.length,
      publications: publications.length,
      appointments: appointments.length,
      documents: documents.length,
      financial: financialRecords.length + financialProcesses.length
    }),
    nextDeadline
  });
}

function summarizeCompanyProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const status = String(profile.status || '').trim();
  const qsa = Array.isArray(profile.qsa) ? profile.qsa : [];
  return Object.freeze({
    status,
    isIrregular: Boolean(status && !/^ativa$/i.test(status)),
    tradeName: String(profile.tradeName || '').trim(),
    establishmentType: String(profile.establishmentType || '').trim(),
    legalNature: String(profile.legalNature || '').trim(),
    size: String(profile.size || '').trim(),
    sizeAcronym: String(profile.sizeAcronym || '').trim(),
    capital: Number.isFinite(Number(profile.capital)) ? Number(profile.capital) : null,
    primaryActivity: String(profile.primaryActivity || '').trim(),
    simpleNational: typeof profile.simpleNational === 'boolean' ? profile.simpleNational : null,
    mei: typeof profile.mei === 'boolean' ? profile.mei : null,
    partnersCount: qsa.length,
    source: String(profile.source || '').trim(),
    consultedAt: String(profile.consultedAt || '').trim()
  });
}

function isDirectContactRecord(record, contactId) {
  return [record?.contactId, record?.clientContactId].some(value => String(value || '') === contactId);
}

function uniqueById(records) {
  const seen = new Set();
  return records.filter((record, index) => {
    if (!record) return false;
    const key = String(record.id || `${record.number || record.process || ''}:${record.title || record.name || ''}:${index}`);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hasFinancialData(process) {
  return ['feeType', 'feePercentage', 'feeAmount', 'feeMonthly', 'feeStatus', 'requisitionType', 'requisitionAmount', 'requisitionStatus', 'expenses', 'feeInstallments', 'receipts']
    .some(key => Array.isArray(process?.[key]) ? process[key].length > 0 : process?.[key] !== undefined && process[key] !== null && String(process[key]).trim() !== '' && process[key] !== 'none');
}

function summarizeFinancialProcesses(processes) {
  return processes.reduce((summary, process) => {
    const installments = Array.isArray(process.feeInstallments) ? process.feeInstallments : [];
    const receipts = (Array.isArray(process.receipts) ? process.receipts : []).filter(record => record.status !== 'estornado');
    const expenses = Array.isArray(process.expenses) ? process.expenses : [];
    const received = receipts.reduce((total, record) => total + financialNumber(record.amount), 0);
    const contracted = contractedFee(process);
    summary.contracted += installments.length
      ? installments.reduce((total, record) => total + financialNumber(record.amount), 0)
      : contracted;
    summary.received += received;
    summary.pending += installments.length
      ? installments.filter(record => !isSettled(record.status)).reduce((total, record) => total + financialNumber(record.amount), 0)
      : Math.max(0, contracted - received);
    summary.expenses += expenses.reduce((total, record) => total + financialNumber(record.amount), 0);
    summary.pendingExpenses += expenses.filter(record => !isSettled(record.status)).reduce((total, record) => total + financialNumber(record.amount), 0);
    summary.installments += installments.length;
    summary.receipts += receipts.length;
    return summary;
  }, { contracted: 0, received: 0, pending: 0, expenses: 0, pendingExpenses: 0, installments: 0, receipts: 0 });
}

function contractedFee(process) {
  if (process.feeType === 'misto') return financialNumber(process.feeAmount) + financialNumber(process.feeMonthly);
  if (process.feeAmount !== '' && process.feeAmount !== null && process.feeAmount !== undefined) return financialNumber(process.feeAmount);
  if (process.feeMonthly !== '' && process.feeMonthly !== null && process.feeMonthly !== undefined) return financialNumber(process.feeMonthly);
  return financialNumber(requisitionGross(process)) * financialNumber(process.feePercentage) / 100;
}

function financialNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function isSettled(value) {
  return ['pago', 'paga', 'quitado', 'repassado', 'recebido', 'reembolsado'].includes(String(value || '').toLowerCase());
}

function eventTimestamp(value) {
  const raw = String(value || '').trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dateOnly) {
    return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 12, 0, 0).getTime();
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function emptyContext() {
  return Object.freeze({
    contactId: '', role: '', companySummary: null, processes: Object.freeze([]), tasks: Object.freeze([]), publications: Object.freeze([]),
    appointments: Object.freeze([]), documents: Object.freeze([]), financialRecords: Object.freeze([]),
    financialProcesses: Object.freeze([]), financialSummary: Object.freeze({ contracted: 0, received: 0, pending: 0, expenses: 0, pendingExpenses: 0, installments: 0, receipts: 0 }), timeline: Object.freeze([]),
    metrics: Object.freeze({ processes: 0, openTasks: 0, publications: 0, appointments: 0, documents: 0, financial: 0 }),
    nextDeadline: ''
  });
}
