/**
 * ATRIUM — Leitura do plano do escritório no cliente para evitar chamadas automáticas
 * (GETs em segundo plano) a rotas exclusivas do Senda Pro quando o workspace está no
 * plano Basic. O gate autoritativo HTTP 402 continua integralmente no servidor.
 */

const planOverrides = {
  ai: null,
  classifier: null
};

export function setPlanFeatureIncluded(domain, included) {
  if (domain === 'ai' || domain === 'classifier') {
    planOverrides[domain] = typeof included === 'boolean' ? included : null;
  }
}

export function currentWorkspacePlan(windowRef = globalThis.window) {
  const auth = windowRef?.AtriumAuth || windowRef?.KellerAuth;
  return String(auth?.currentWorkspace?.plan || '').trim().toLowerCase();
}

export function isSendaBasicWorkspace(windowRef = globalThis.window) {
  return currentWorkspacePlan(windowRef) === 'basic';
}

export function isProFeatureIncluded(domain = 'ai', windowRef = globalThis.window) {
  if (domain === 'ai' && planOverrides.ai === false) return false;
  if (domain === 'classifier' && planOverrides.classifier === false) return false;
  if (isSendaBasicWorkspace(windowRef)) return false;
  return true;
}

/** Campos do formulário de processo que só o financeiro grava. O servidor protege estes e outros (`PROCESS_FINANCE_FIELDS`). */
export const PROCESS_FINANCE_FORM_FIELDS = Object.freeze([
  'feeType', 'feePercentage', 'feeAmount', 'feeMonthly', 'feeStatus', 'feeNotes',
  'requisitionType', 'requisitionAmount', 'requisitionBank', 'requisitionStatus'
]);

/** Todos os que o servidor protege. Os que o formulário não pede nascem no Financeiro, e um arquivo importado pode trazê-los. */
export const PROCESS_FINANCE_FIELDS = Object.freeze([...PROCESS_FINANCE_FORM_FIELDS, 'feeInstallments', 'receipts', 'expenses', 'rpvAmount']);

const filled = value => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && !value.length);
const textOf = value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? ''));

/** Situação sozinha não é dado: o formulário já nasce com uma. */
export function hasProcessFinance(process, fields = PROCESS_FINANCE_FORM_FIELDS) {
  return fields.some(field => !['feeStatus', 'requisitionStatus'].includes(field) && filled(process?.[field]));
}

/** Situação que o formulário gravava em todo processo, mesmo com "Nenhuma requisição ativa". */
const AUTOMATIC_REQUISITION_STATUS = 'requisitado';

/**
 * Há requisição quando há tipo ou valor; a situação sozinha não conta. `economicValue` também guarda o valor da causa
 * (planilha e TJRS): só vale como requisição antiga quando alguém informou uma situação diferente da automática.
 */
export function hasRequisition(process) {
  const informed = field => String(process?.[field] ?? '').trim() !== '';
  return informed('requisitionType') || informed('requisitionAmount') || informed('rpvAmount')
    || (informed('economicValue') && informed('requisitionStatus') && process.requisitionStatus !== AUTOMATIC_REQUISITION_STATUS);
}

/**
 * Situação da requisição a exibir e a gravar em `process`; `stored` é o processo como estava antes da edição. Sem
 * requisição, fica vazia. A que alguém informou antes desta regra continua como estava: "Pago e Repassado" já conta
 * como quitação, e apagá-la mudaria os totais.
 */
export function requisitionStatusOf(process, stored = process) {
  if (hasRequisition(process)) return process.requisitionStatus ?? '';
  const previous = stored?.requisitionStatus ?? '';
  return hasRequisition(stored) || previous === AUTOMATIC_REQUISITION_STATUS ? '' : previous;
}

/** O processo sem os dados financeiros: o que já está no acervo continua como está. */
export function withoutProcessFinance(process) {
  return Object.fromEntries(Object.entries(process).filter(([field]) => !PROCESS_FINANCE_FIELDS.includes(field)));
}

/** Secretária sem administração do escritório: o servidor não grava financeiro dela, nem com a permissão avulsa (`isSecretaryWorkspaceRestricted`). */
export function isSecretaryRestricted(user) {
  if (!user || user.isPrincipal === true) return false;
  if (['admin', 'master_admin'].includes(String(user.role || '').trim().toLowerCase())) return false;
  if (Array.isArray(user.permissions) && user.permissions.includes('office.manage')) return false;
  return String(user.officeRoleId || '').trim().toLowerCase() === 'secretary';
}

/**
 * Por que o servidor não gravaria honorários e requisições nesta sessão: `plan` (a edição não inclui o financeiro),
 * `permission` (o perfil não grava) ou vazio. Espelha `canWriteFinancial` e a restrição da secretária; quem decide
 * continua sendo o servidor.
 */
export function financeWriteBlock(windowRef = globalThis.window) {
  const auth = windowRef?.AtriumAuth || windowRef?.KellerAuth;
  const included = auth?.currentWorkspace?.financeIncluded;
  if (typeof included === 'boolean' ? !included : isSendaBasicWorkspace(windowRef)) return 'plan';
  if (isSecretaryRestricted(auth?.currentUser)) return 'permission';
  const permissions = auth?.currentUser?.permissions;
  return Array.isArray(permissions) && !permissions.includes('finance.write') && !permissions.includes('office.manage') ? 'permission' : '';
}

const FINANCE_BLOCK_REASON = Object.freeze({
  plan: 'Honorários e requisições fazem parte do Financeiro, que não está incluído nesta edição do ATRIUM.',
  permission: 'Seu perfil não grava honorários nem requisições. Se precisar, peça esse acesso a quem administra o escritório.'
});

/** Explicação que ocupa o lugar dos campos no formulário e na revisão da planilha. */
export function financeBlockReason(windowRef = globalThis.window) {
  return FINANCE_BLOCK_REASON[financeWriteBlock(windowRef)] || '';
}

/** Lançamento que o servidor recusou no próprio Financeiro. */
export function financeEntryRefusal(action, windowRef = globalThis.window) {
  return financeWriteBlock(windowRef) === 'plan'
    ? `Não foi possível ${action} o lançamento: o Financeiro não está incluído nesta edição do ATRIUM.`
    : `Você não tem permissão para ${action} lançamentos financeiros. Peça esse acesso a quem administra o escritório.`;
}

/**
 * O mesmo para um arquivo importado, em que campo ausente não é campo apagado: `sent` é o que o arquivo traz, e só isso é
 * conferido. A situação sozinha conta quando o processo já tinha honorários (`before`).
 */
export function importedFinanceWasRefused(saved, sent, before = null) {
  if (!saved || !sent || !(hasProcessFinance(sent, PROCESS_FINANCE_FIELDS) || hasProcessFinance(before, PROCESS_FINANCE_FIELDS))) return false;
  return PROCESS_FINANCE_FIELDS.some(field => filled(sent[field]) && textOf(sent[field]) !== textOf(saved[field]));
}

/**
 * O servidor devolveu os dados financeiros que esta tela enviou? `before` é o processo como estava quando a edição
 * começou: valor que a pessoa apagou e continua gravado também foi recusado. Vazio e ausente são a mesma coisa;
 * situação sozinha não conta.
 */
export function processFinanceWasRefused(saved, sent, before = null, fields = PROCESS_FINANCE_FORM_FIELDS) {
  if (!saved || !sent || !(hasProcessFinance(sent, fields) || hasProcessFinance(before, fields))) return false;
  return fields.some(field => (filled(sent[field])
    ? textOf(sent[field]) !== textOf(saved[field])
    : filled(before?.[field]) && filled(saved[field])));
}
