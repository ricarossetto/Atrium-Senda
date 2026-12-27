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

const informed = (process, field) => String(process?.[field] ?? '').trim() !== '';
/** Tipo e valor, os dois campos que o formulário mostra. */
const hasShownRequisition = process => informed(process, 'requisitionType') || informed(process, 'requisitionAmount');

/** Requisição com dados próprios: tipo ou valor. A situação sozinha e o valor da causa não contam. */
export function hasOwnRequisition(process) {
  return hasShownRequisition(process) || informed(process, 'rpvAmount');
}

/**
 * Requisição própria ou a de registro antigo, que só tem `economicValue`. Esse campo também guarda o valor da causa: só
 * vale como requisição quando alguém informou uma situação diferente da automática e ninguém o marcou como valor da
 * causa (`economicValueIsCaseValue`, posto pelo TJRS e pela planilha).
 */
export function hasRequisition(process) {
  return hasOwnRequisition(process)
    || (informed(process, 'economicValue') && process.economicValueIsCaseValue !== true
      && informed(process, 'requisitionStatus') && process.requisitionStatus !== AUTOMATIC_REQUISITION_STATUS);
}

/**
 * Valor bruto da requisição. Zero quando não há requisição ou quando ninguém informou o valor dela: o valor da causa não
 * entra em honorário previsto. `economicValue` só vale em registro antigo, sem a marca de valor da causa.
 */
export function requisitionGross(process) {
  if (!hasRequisition(process)) return 0;
  return process.requisitionAmount ?? process.rpvAmount ?? (process.economicValueIsCaseValue === true ? 0 : process.economicValue) ?? 0;
}

/** O valor bruto que as telas mostram é o de `economicValue`, que pode ser o da causa: ninguém informou o da requisição. */
export function requisitionValueUnconfirmed(process) {
  return hasRequisition(process) && !informed(process, 'requisitionAmount') && !informed(process, 'rpvAmount') && Number(requisitionGross(process)) > 0;
}

/**
 * A edição mostra que `economicValue`, ainda sem a marca, é o valor da causa: a requisição tinha valor próprio, que foi
 * apagado, ou acaba de ser criada sem valor. `stored` é o processo como estava antes.
 */
export function revealsCaseValue(process, stored = {}) {
  if (!informed(process, 'economicValue') || process.economicValueIsCaseValue === true || informed(process, 'requisitionAmount')) return false;
  return informed(stored, 'requisitionAmount') || (hasOwnRequisition(process) && !hasRequisition(stored));
}

/**
 * Situação da requisição a exibir e a gravar em `process`; `stored` é o processo como estava antes da edição. Quem não
 * tem requisição, ou deixou de ter, fica sem situação. A que alguém informou antes desta regra continua até ser trocada:
 * "Pago e Repassado" já conta como quitação, e apagá-la mudaria os totais.
 */
export function requisitionStatusOf(process, stored = process) {
  const chosen = process?.requisitionStatus ?? '';
  if (hasOwnRequisition(process)) return chosen;
  const previous = stored?.requisitionStatus ?? '';
  if (hasOwnRequisition(stored) || !informed(stored, 'requisitionStatus') || previous === AUTOMATIC_REQUISITION_STATUS) return '';
  return chosen === previous || hasRequisition(stored) ? chosen : '';
}

/** O que a edição grava da requisição, além do que a tela enviou. `stored` é o processo como estava antes dela. */
export function requisitionToSave(process, stored = {}) {
  // Retirar tipo e valor retira a requisição inteira, e apagar o valor apaga também a cópia que a migração deixou no campo antigo.
  const erased = (hasShownRequisition(stored) && !hasShownRequisition(process)) || (informed(stored, 'requisitionAmount') && !informed(process, 'requisitionAmount'));
  const withdrawn = erased && informed(process, 'rpvAmount') ? { rpvAmount: null } : {};
  const requisitionStatus = requisitionStatusOf({ ...process, ...withdrawn }, stored);
  // Requisição antiga que passa a "Requisitado": o valor vai para o campo próprio, senão ela deixaria de existir.
  const moved = !hasOwnRequisition(process) && hasRequisition(stored) && requisitionStatus === AUTOMATIC_REQUISITION_STATUS ? { requisitionAmount: stored.economicValue } : {};
  const marked = revealsCaseValue({ ...process, ...moved }, stored) ? { economicValueIsCaseValue: true } : {};
  return { requisitionStatus, ...withdrawn, ...moved, ...marked };
}

const FEE_VALUES = ['feePercentage', 'feeAmount', 'feeMonthly'];
/** Dois valores de formulário são iguais? Vazio e ausente são a mesma coisa; zero informado é outra. */
export const sameValue = (left, right) => informed({ left }, 'left') === informed({ right }, 'right') && Number(left ?? '') === Number(right ?? '');

/** Honorários com situação de cobrança (qualquer uma que não seja quitação). */
export const isUnsettledFee = status => !['pago', 'quitado', 'repassado'].includes(status);

/**
 * A edição cobra os honorários de novo: mudou algum valor, ou a situação, e eles não estão quitados. Em processo sem
 * requisição, isso retira a quitação que um "Pago e Repassado" antigo dava. A mesma regra vale no formulário e no Financeiro.
 */
export function chargesFeesAgain(before, after) {
  return isUnsettledFee(after.feeStatus)
    && (before.feeStatus !== after.feeStatus || FEE_VALUES.some(field => !sameValue(before[field], after[field])));
}

/** Processo sem percentual nem valor de honorários. */
export function hasNoFees(process) {
  return !FEE_VALUES.some(field => informed(process, field));
}

/** Campo que guarda o valor informado de cada tipo de honorários. */
export const FEE_FIELD = Object.freeze({ exito: 'feeAmount', fixo: 'feeAmount', mensal: 'feeMonthly' });
const informedZero = (process, field) => informed(process, field) && Number(process[field]) === 0;

/** Sem honorários a cobrar: nada foi informado, ou só valores zerados. O percentual, mesmo 0%, é uma escolha e não entra aqui. */
export function hasNoCharge(process) {
  return !informed(process, 'feePercentage') && ['feeAmount', 'feeMonthly'].every(field => !informed(process, field) || informedZero(process, field));
}

const moneyOf = value => { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : 0; };
const roundCents = value => Math.round((value + Number.EPSILON) * 100) / 100;

/** Honorários de êxito: o percentual informado sobre o valor da requisição. Zero enquanto faltar um dos dois. */
export function successFees(process) {
  return roundCents(moneyOf(requisitionGross(process)) * moneyOf(process?.feePercentage) / 100);
}

/**
 * Honorários previstos do processo. É a única conta: Financeiro, área de trabalho, painel do processo, ficha do contato e
 * prestação de contas a usam. Vale primeiro o que é do próprio tipo: êxito, o percentual sobre a requisição ou o valor
 * lançado; fixo, o valor; mensal, a mensalidade. Zero informado ali é zero, sem cobrança. O que não foi informado dá lugar
 * ao seguinte: valor, percentual sobre a requisição, mensalidade. O misto soma as partes. Nada é suposto.
 */
export function expectedFees(process) {
  const [amount, monthly, success] = [moneyOf(process?.feeAmount), moneyOf(process?.feeMonthly), successFees(process)];
  if (process?.feeType === 'misto') return roundCents(amount + monthly + success);
  const field = FEE_FIELD[process?.feeType];
  const own = process?.feeType === 'exito' ? success || amount : field === 'feeMonthly' ? monthly : field ? amount : 0;
  const waived = Boolean(field) && (informedZero(process, field) || (process.feeType === 'exito' && informedZero(process, 'feePercentage')));
  return roundCents(own || waived ? own : amount || success || monthly);
}

/** O percentual muda os honorários previstos de uma requisição deste processo? Não muda quando valem os informados em valor. */
export function percentageCounts(process) {
  const withRate = feePercentage => expectedFees({ ...process, requisitionType: '', requisitionAmount: 100, feePercentage });
  return withRate(50) !== withRate(20);
}

/** O percentual, sozinho, explica os honorários previstos? Só então ele aparece ao lado do valor. */
export function explainedByPercentage(process) {
  return informed(process, 'feePercentage') && percentageCounts(process) && expectedFees(process) === successFees(process);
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
