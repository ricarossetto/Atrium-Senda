import { Store } from '../core/store.js?v=3.6.1-r41l.1';
import { FEE_FIELD, chargesFeesAgain, expectedFees, explainedByPercentage, financeEntryRefusal, hasNoCharge, hasNoFees, hasRequisition, isProFeatureIncluded, isUnsettledFee, percentageCounts, requisitionGross, requisitionValueUnconfirmed, sameValue, successFees } from '../core/plan-access.js?v=3.6.1-r42c.1';
import { installModalComboboxes } from '../components/modal.js?v=3.6.1-r67b.1';
import { transitionPageContent, focusPageControl } from '../views/ui-v2/page-transition.js?v=3.5.0';
import { renderFinancialChart } from '../views/ui-v2/financial-chart.js?v=3.6.1-r76d.1';
const plural = (count, singular, pluralForm) => `${count} ${Number(count) === 1 ? singular : pluralForm}`;
const percent = value => `${String(Number(value)).replace('.', ',')}%`;
const roundCents = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const todayIsoSaoPaulo = (now = new Date()) => {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(now);
  } catch {
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }
};

export const FINANCIAL_PAGE_SIZES = Object.freeze([25, 100, 500, 1000]);
export const FINANCIAL_DEFAULT_PAGE_SIZE = 25;
/** Pausa na digitação, em milissegundos, antes de mostrar ou trocar o aviso do lançamento. */
export const ENTRY_NOTICE_PAUSE = 600;

function financialTotalPages(total, size) {
  const safeSize = FINANCIAL_PAGE_SIZES.includes(size) ? size : FINANCIAL_DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.ceil((Number(total) || 0) / safeSize));
}

// Coleções financeiras que o servidor devolveu à versão oficial no último flush.
const FINANCE_WRITE_COLLECTIONS = ['officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'officeImportRules', 'processes', 'contacts'];

/** Registro citado na auditoria: contato, processo ou o caixa do escritório. */
function financeAuditTarget(ownerId) {
  const id = String(ownerId || '');
  if (id === 'office') return { type: 'office', id: 'caixa' };
  return id.startsWith('contact:') ? { type: 'contact', id: id.slice(8) } : { type: 'process', id };
}

function financeWriteDiscarded(flushed) {
  return Array.isArray(flushed?.discardedCollections)
    && flushed.discardedCollections.some(name => FINANCE_WRITE_COLLECTIONS.includes(name));
}

function canReadFinancialSuggestions(view) {
  const user = view?.AtriumAuth?.currentUser || view?.KellerAuth?.currentUser;
  if (!user) return false;
  const role = String(user.role || '').trim().toLowerCase();
  if (role === 'admin' || role === 'master_admin') return true;
  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  return perms.includes('finance.read') || perms.includes('finance.write') || perms.includes('office.manage');
}

export function createFinancialFeature({
  store = Store,
  documentRef = globalThis.document,
  normalizeText,
  escapeHtml,
  formatCurrency,
  showToast,
  renderDashboardFinancialWidgets,
  renderV2Workspace,
  onOpenProcess,
  installPanelSizeToggle = () => {},
  resetPanelSize = () => {}
} = {}) {
  let editingEntry = null;
  // Percentual que o formulário copiou de um processo, e de qual: não pode seguir para outro.
  let copiedPercentage = null;
  let visibleRecords = [];
  let initialized = false;
  let financialFilter = 'all';
  let financialPage = 1;
  let financialPageSize = FINANCIAL_DEFAULT_PAGE_SIZE;
  let lastFinancialTotal = 0;
  let submittingEntry = false;
  let noticeTimer = null;
  let financialSuggestions = new Map();
  let financialTriageRunning = false;
  let lastFocusedElement = null;
  let previousBodyOverflow = '';
  const byId = id => documentRef?.getElementById(id);
  const isV2 = () => documentRef?.documentElement?.dataset?.ui === 'v2';

  const feature = {
    get filter() { return financialFilter; },
    get page() { return financialPage; },
    get pageSize() { return financialPageSize; },
    get pagination() {
      return {
        page: financialPage,
        pageSize: financialPageSize,
        total: lastFinancialTotal,
        totalPages: financialTotalPages(lastFinancialTotal, financialPageSize)
      };
    },

    setPageSize(value) {
      const size = Number(value);
      if (!FINANCIAL_PAGE_SIZES.includes(size) || size === financialPageSize) return financialPageSize;
      financialPageSize = size;
      financialPage = 1;
      this.render(byId('financialSearch')?.value || '');
      return financialPageSize;
    },

    setPage(value) {
      const pages = financialTotalPages(lastFinancialTotal, financialPageSize);
      let next = financialPage;
      if (value === 'first') next = 1;
      else if (value === 'prev') next = financialPage - 1;
      else if (value === 'next') next = financialPage + 1;
      else if (value === 'last') next = pages;
      else if (Number.isFinite(Number(value))) next = Math.trunc(Number(value));
      financialPage = Math.max(1, Math.min(pages, next || 1));
      this.render(byId('financialSearch')?.value || '');
      return financialPage;
    },

    init() {
      if (initialized) return false;
      initialized = true;
      const view = documentRef?.defaultView || globalThis.window;
      if (canReadFinancialSuggestions(view)) {
        void this.loadFinancialSuggestions();
      }
      byId('financialSuggestButton')?.addEventListener('click', () => this.runFinancialTriage());
      byId('financialFilters')?.addEventListener('click', event => {
        const button = event.target.closest('button[data-fin-filter]');
        if (!button) return;
        financialFilter = button.dataset.finFilter;
        byId('financialFilters').querySelectorAll('button').forEach(item => item.classList.toggle('active', item === button));
        this.render(byId('financialSearch')?.value || '', { resetPage: true });
      });
      byId('financialSearch')?.addEventListener('input', event => this.render(event.target.value, { resetPage: true }));
      byId('view-financial')?.addEventListener('click', event => this.handlePaginationClick(event));
      byId('financialV2Workspace')?.addEventListener('click', event => {
        const button = event.target.closest('[data-financial-process-id]');
        if (!button) {
          const row = event.target.closest('[data-financial-edit]');
          if (row) this.editRecord(visibleRecords[Number(row.dataset.financialEdit)]);
          return;
        }
        const process = (store.state.processes || []).find(item => String(item.id) === button.dataset.financialProcessId);
        if (process) onOpenProcess?.(process);
      });
      byId('financialV2Workspace')?.addEventListener('keydown', event => {
        if (event.target.matches('[data-financial-edit]') && ['Enter', ' '].includes(event.key)) { event.preventDefault(); this.editRecord(visibleRecords[Number(event.target.dataset.financialEdit)]); }
      });
      byId('newFinancialEntryButton')?.addEventListener('click', () => this.openEntryModal());
      byId('financialEntryClose')?.addEventListener('click', () => this.closeEntryModal());
      byId('financialEntryDelete')?.addEventListener('click', () => this.confirmExpenseDeletion());
      byId('financialEntryCancel')?.addEventListener('click', () => this.closeEntryModal());
      byId('financialEntryBackdrop')?.addEventListener('click', event => {
        if (event.target === byId('financialEntryBackdrop')) this.closeEntryModal();
      });
      if (byId('financialEntryBackdrop')) byId('financialEntryBackdrop').onkeydown = event => this.handleEntryKeydown(event);
      byId('financialEntryForm')?.addEventListener('submit', event => this.handleEntrySubmit(event));
      byId('finGrossInput')?.addEventListener('input', () => {
        // Digitar o valor também o informa, mesmo que seja igual ao que estava à vista.
        if (editingEntry?.confirmsGross && byId('finGrossConfirmInput')) byId('finGrossConfirmInput').checked = true;
        this.updateModalSummary({ typing: true });
      });
      byId('finFeePctInput')?.addEventListener('input', () => this.updateModalSummary({ typing: true }));
      byId('finTypeSelect')?.addEventListener('change', () => this.updateModalSummary());
      byId('finStatusSelect')?.addEventListener('change', () => this.updateModalSummary());
      installPanelSizeToggle(byId('financialEntryBackdrop')?.querySelector?.('.financial-entry-modal'));
      return true;
    },

    /**
     * Sugestões de bucket do classificador (derivado `financial-triage.json`). Leitura pura:
     * o selo é conferência e nunca grava no lançamento.
     */
    async loadFinancialSuggestions() {
      const view = documentRef?.defaultView || globalThis.window;
      if (!isProFeatureIncluded('classifier', view)) return financialSuggestions;
      if (!canReadFinancialSuggestions(view)) {
        financialSuggestions = new Map();
        return financialSuggestions;
      }
      const auth = view?.AtriumAuth || view?.KellerAuth;
      const fetchImpl = typeof auth?.secureFetch === 'function'
        ? auth.secureFetch.bind(auth)
        : view?.fetch;
      if (typeof fetchImpl !== 'function') return financialSuggestions;
      try {
        const response = await fetchImpl('/api/ai-classifier/financial-suggestions', { headers: { Accept: 'application/json' } });
        if (!response.ok) return financialSuggestions;
        const data = await response.json().catch(() => null);
        const mapa = new Map();
        for (const [id, entry] of Object.entries(data?.suggestions || {})) {
          if (entry && entry.bucket) mapa.set(String(id), entry);
        }
        financialSuggestions = mapa;
        this.render(byId('financialSearch')?.value || '');
        return financialSuggestions;
      } catch {
        return financialSuggestions;
      }
    },

    /** Dispara a triagem assistiva da carteira (até 50 por invocação) e recarrega os selos. */
    async runFinancialTriage() {
      if (financialTriageRunning) return null;
      const auth = documentRef?.defaultView?.KellerAuth;
      const fetchImpl = typeof auth?.secureFetch === 'function'
        ? auth.secureFetch.bind(auth)
        : documentRef?.defaultView?.fetch;
      if (typeof fetchImpl !== 'function') return null;
      financialTriageRunning = true;
      const botao = byId('financialSuggestButton');
      if (botao) botao.disabled = true;
      try {
        const response = await fetchImpl('/api/ai-classifier/triage-financial', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-CSRF-Token': documentRef.defaultView?.KellerAuth?.csrfToken || ''
          },
          body: JSON.stringify({ limit: 50 })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          showToast?.(data.error || data.message || 'Não foi possível gerar as sugestões agora.', 'warning');
          return null;
        }
        await this.loadFinancialSuggestions();
        const classificados = Number(data.classified) || 0;
        showToast?.(
          classificados > 0
            ? `${plural(classificados, 'lançamento', 'lançamentos')} com sugestão de categoria para conferência.`
            : 'Nenhum lançamento novo para sugerir agora.',
          'success'
        );
        return data;
      } catch {
        showToast?.('Não foi possível gerar as sugestões agora.', 'error');
        return null;
      } finally {
        financialTriageRunning = false;
        if (botao) botao.disabled = false;
      }
    },

    render(query = '', { resetPage = false } = {}) {
      const listEl = byId('financialTableBody');
      if (!listEl) return;
      if (resetPage) financialPage = 1;
      // "sugestao" é um recorte do selo de conferência: para a seleção por tipo vale como "all".
      const filter = financialFilter === 'sugestao' ? 'all' : (financialFilter || 'all');
      const needle = normalizeText(query);
      const processes = store.state.processes || [];

      const FINANCIAL_STATUS_MAP = {
        requisitado: { label: 'Requisitado / Expedido', chipClass: 'muted', isFinal: false },
        aguardando_deposito: { label: 'Aguardando Depósito', chipClass: 'warning', isFinal: false },
        disponivel_saque: { label: 'Disponível para Saque', chipClass: 'info', isFinal: false },
        repassado: { label: 'Repassado e Quitado', chipClass: 'connected', isFinal: true },
        pago: { label: 'Repassado e Quitado', chipClass: 'connected', isFinal: true },
        quitado: { label: 'Repassado e Quitado', chipClass: 'connected', isFinal: true }
      };

      let totalHonorariosAFaturar = 0;
      let rpvCount = 0;
      let pendingExpenses = 0;
      let totalReceipts = 0;

      const rows = [];
      const presentationRecords = [];
      // Filtro "Com sugestão": o recorte é do selo de conferência do classificador. Métricas e
      // demais filtros continuam coerentes porque a seleção acontece na própria montagem.
      const pushRecord = record => {
        if (financialFilter === 'sugestao' && !financialSuggestions.has(String(record?.id || ''))) return;
        presentationRecords.push(record);
      };
      processes.forEach(proc => {
        const isPaid = proc.feeStatus === 'pago' || proc.feeStatus === 'quitado' || proc.feeStatus === 'repassado' || proc.requisitionStatus === 'repassado' || proc.requisitionStatus === 'pago';
        const feeInstallments = Array.isArray(proc.feeInstallments) ? proc.feeInstallments : [];
        const receipts = Array.isArray(proc.receipts) ? proc.receipts : [];
        const pendingInstallmentTotal = roundCents(feeInstallments
          .filter(installment => normalizeFinancialEntryStatus('installment', installment.status) !== 'pago')
          .reduce((total, installment) => total + finiteAmount(installment.amount), 0));
        const hasInstallmentSchedule = feeInstallments.length > 0;
        if (hasInstallmentSchedule) totalHonorariosAFaturar = roundCents(totalHonorariosAFaturar + pendingInstallmentTotal);
        totalReceipts = roundCents(totalReceipts + receipts
          .filter(receipt => normalizeFinancialEntryStatus('receipt', receipt.status) !== 'estornado')
          .reduce((total, receipt) => total + finiteAmount(receipt.amount), 0));

        const processExpenses = Array.isArray(proc.expenses) ? proc.expenses : [];
        pendingExpenses = roundCents(pendingExpenses + processExpenses
          .filter(expense => normalizeFinancialEntryStatus('expense', expense.status) === 'pendente')
          .reduce((total, expense) => total + finiteAmount(expense.amount), 0));
        if (filter === 'all' || filter === 'despesas') {
          processExpenses.forEach(expense => {
            const amount = finiteAmount(expense.amount);
            const status = normalizeFinancialEntryStatus('expense', expense.status);
            if (!needle || normalizeText(`${proc.number} ${proc.client} ${expense.description} ${status}`).includes(needle)) {
              pushRecord({
                id: expense.id || `${proc.id}-expense`,
                processId: proc.id,
                kind: 'despesa',
                processNumber: proc.number || 'Processo sem número',
                client: proc.client || 'Cliente',
                typeLabel: expense.description || 'Despesa processual',
                gross: amount,
                feeAmount: null,
                netClient: null,
                date: expense.date || expense.dueDate || expense.createdAt || '',
                status,
                statusLabel: status === 'reembolsado' ? 'Reembolsada' : status === 'pago' ? 'Paga' : 'Pendente',
                statusTone: status === 'pendente' ? 'warning' : 'connected'
              });
            }
          });
        }

        if (filter === 'all' || filter === 'honorarios') {
          feeInstallments.forEach((installment, index) => {
            const amount = finiteAmount(installment.amount);
            const status = normalizeFinancialEntryStatus('installment', installment.status);
            const settled = status === 'pago';
            const overdue = !settled && isPastDate(installment.dueDate);
            if (!needle || normalizeText(`${proc.number} ${proc.client} ${installment.description} ${status} ${installment.dueDate}`).includes(needle)) {
              pushRecord({
                id: installment.id || `${proc.id}-installment-${index}`,
                processId: proc.id,
                kind: 'parcela',
                processNumber: proc.number || 'Processo sem número',
                client: proc.client || 'Cliente',
                typeLabel: installment.description || 'Parcela de honorários',
                gross: amount,
                feeAmount: amount,
                netClient: null,
                date: installment.dueDate || installment.createdAt || '',
                status,
                statusLabel: settled ? 'Paga' : overdue ? 'Vencida' : 'Pendente',
                statusTone: settled ? 'connected' : overdue ? 'disconnected' : 'warning'
              });
            }
          });
        }

        if (filter === 'all' || filter === 'recebimentos') {
          receipts.forEach((receipt, index) => {
            const amount = finiteAmount(receipt.amount);
            const status = normalizeFinancialEntryStatus('receipt', receipt.status);
            if (!needle || normalizeText(`${proc.number} ${proc.client} ${receipt.description} ${status} ${receipt.date}`).includes(needle)) {
              pushRecord({
                id: receipt.id || `${proc.id}-receipt-${index}`,
                processId: proc.id,
                kind: 'recebimento',
                processNumber: proc.number || 'Processo sem número',
                client: proc.client || 'Cliente',
                typeLabel: receipt.description || 'Recebimento de honorários',
                gross: amount,
                feeAmount: amount,
                netClient: null,
                date: receipt.date || receipt.createdAt || '',
                status,
                statusLabel: status === 'estornado' ? 'Estornado' : 'Recebido',
                statusTone: status === 'estornado' ? 'disconnected' : 'connected'
              });
            }
          });
        }

        // Cálculo oficial do RPV / Precatório (BUG-003)
        if (hasRequisition(proc)) {
          rpvCount++;
          const gross = finiteAmount(requisitionGross(proc));
          const requisitionLabel = explainedByPercentage(proc) ? `RPV / Alvará (${percent(finiteAmount(proc.feePercentage))})` : 'RPV / Alvará';
          const feeAmount = expectedFees(proc);
          const netClient = Math.max(0, roundCents(gross - feeAmount));
          const rawRequisitionStatus = String(proc.requisitionStatus || '').trim();
          const statusInfo = FINANCIAL_STATUS_MAP[rawRequisitionStatus] || {
            // Estado não mapeado (legado ou digitado à mão): mostra em português legível, sem inventar etapa.
            label: rawRequisitionStatus
              ? rawRequisitionStatus.replace(/[_-]+/g, ' ').replace(/^\p{L}/u, caractere => caractere.toUpperCase())
              : 'Requisitado',
            chipClass: 'warning',
            isFinal: false
          };

          if (!hasInstallmentSchedule && !isPaid && !statusInfo.isFinal) {
            totalHonorariosAFaturar = roundCents(totalHonorariosAFaturar + feeAmount);
          }

          if (filter === 'all' || filter === 'rpv') {
            if (!needle || normalizeText(`${proc.number} ${proc.client} ${statusInfo.label}`).includes(needle)) {
              pushRecord({
                id: proc.id || proc.number,
                processId: proc.id,
                kind: 'rpv',
                processNumber: proc.number || 'Processo sem número',
                client: proc.client || 'Cliente',
                typeLabel: requisitionLabel,
                gross,
                feeAmount,
                netClient,
                feeType: proc.feeType,
                statusLabel: statusInfo.label,
                statusTone: statusInfo.chipClass
              });
              rows.push(`
                <tr>
                  <td><strong>${escapeHtml(proc.number || 'Processo sem número')}</strong></td>
                  <td>${escapeHtml(proc.client || 'Cliente')}</td>
                  <td><span class="status-chip connected">${requisitionLabel}</span></td>
                  <td>${formatCurrency(gross)}</td>
                  <td><strong style="color:var(--gold);">${formatCurrency(feeAmount)}</strong></td>
                  <td><strong style="color:var(--success);">${formatCurrency(netClient)}</strong></td>
                  <td><span class="status-chip ${statusInfo.chipClass}">${escapeHtml(statusInfo.label)}</span></td>
                </tr>
              `);
            }
          }
        } else {
          const hasFeeAmount = proc.feeAmount !== '' && proc.feeAmount !== null && proc.feeAmount !== undefined;
          const hasFeeMonthly = proc.feeMonthly !== '' && proc.feeMonthly !== null && proc.feeMonthly !== undefined;
          if (hasFeeAmount || hasFeeMonthly) {
            const feeVal = expectedFees(proc);
            if (!hasInstallmentSchedule && !isPaid) totalHonorariosAFaturar = roundCents(totalHonorariosAFaturar + feeVal);
            if ((filter === 'all' || filter === 'honorarios') && (!needle || normalizeText(`${proc.number} ${proc.client} ${proc.feeType}`).includes(needle))) {
              pushRecord({
                id: proc.id || proc.number,
                processId: proc.id,
                kind: 'honorarios',
                processNumber: proc.number || 'Contrato',
                client: proc.client || 'Cliente',
                typeLabel: proc.feeType || 'Honorários Contratuais',
                feeType: proc.feeType,
                gross: feeVal,
                feeAmount: feeVal,
                netClient: null,
                statusLabel: isPaid ? 'Quitado' : 'A Faturar',
                statusTone: isPaid ? 'connected' : 'warning'
              });
              rows.push(`
                <tr>
                  <td><strong>${escapeHtml(proc.number || 'Contrato')}</strong></td>
                  <td>${escapeHtml(proc.client || 'Cliente')}</td>
                  <td><span class="status-chip muted">${escapeHtml(proc.feeType || 'Honorários Contratuais')}</span></td>
                  <td>${formatCurrency(feeVal)}</td>
                  <td><strong style="color:var(--gold);">${formatCurrency(feeVal)}</strong></td>
                  <td>—</td>
                  <td><span class="status-chip ${isPaid ? 'connected' : 'warning'}">${isPaid ? 'Quitado' : 'A Faturar'}</span></td>
                </tr>
              `);
            }
          }
        }
      });

      const directOwners = [
        { name: 'Escritório', expenses: store.state.officeExpenses || [], office: true },
        ...(store.state.contacts || [])
      ];
      for (const owner of directOwners) {
        for (const expense of (Array.isArray(owner.expenses) ? owner.expenses : [])) {
          const amount = finiteAmount(expense.amount);
          const status = normalizeFinancialEntryStatus('expense', expense.status);
          if (status === 'pendente') pendingExpenses = roundCents(pendingExpenses + amount);
          if ((filter === 'all' || filter === 'despesas') && (!needle || normalizeText(owner.name + ' ' + expense.description).includes(needle))) {
            pushRecord({ id: expense.id, processId: '', contactId: owner.office ? '' : owner.id,
              kind: 'despesa', processNumber: owner.office ? 'Escritório' : 'Contato', client: owner.office ? 'Despesa operacional — sem vínculo' : owner.name,
              typeLabel: expense.description, gross: amount, feeAmount: null, netClient: null, date: expense.date,
              status,
              statusLabel: status === 'pago' ? 'Paga' : status === 'reembolsado' ? 'Reembolsada' : 'Pendente',
              statusTone: status === 'pendente' ? 'warning' : 'connected' });
          }
        }
        for (const [key, kind, filterName] of [['receipts', 'recebimento', 'recebimentos'], ['feeInstallments', 'parcela', 'honorarios']]) {
          for (const entry of (Array.isArray(owner[key]) ? owner[key] : [])) {
            const amount = finiteAmount(entry.amount);
            const status = normalizeFinancialEntryStatus(kind, entry.status);
            const settled = kind === 'parcela' && status === 'pago';
            if (kind === 'recebimento' && status !== 'estornado') totalReceipts = roundCents(totalReceipts + amount);
            if (kind === 'parcela' && !settled) totalHonorariosAFaturar = roundCents(totalHonorariosAFaturar + amount);
            if ((filter === 'all' || filter === filterName) && (!needle || normalizeText(owner.name + ' ' + entry.description).includes(needle))) {
              pushRecord({ id: entry.id, processId: '', contactId: owner.id, kind,
                processNumber: 'Contato', client: owner.name, typeLabel: entry.description,
                gross: amount, feeAmount: amount, netClient: null, date: entry.date || entry.dueDate,
                status,
                statusLabel: kind === 'recebimento' ? (status === 'estornado' ? 'Estornado' : 'Recebido') : (settled ? 'Paga' : 'Pendente'),
                statusTone: kind === 'recebimento' ? (status === 'estornado' ? 'disconnected' : 'connected') : (settled ? 'connected' : 'warning') });
            }
          }
        }
      }

      const honEl = byId('finMetricHonorarios');
      const rpvEl = byId('finMetricRpvCount');
      const expenseEl = byId('finMetricExpenses');
      const receiptsEl = byId('finMetricReceipts');
      if (honEl) honEl.textContent = formatCurrency(totalHonorariosAFaturar);
      if (rpvEl) rpvEl.textContent = `${rpvCount} ${rpvCount === 1 ? 'requisição' : 'requisições'}`;
      if (expenseEl) expenseEl.textContent = formatCurrency(pendingExpenses);
      if (receiptsEl) receiptsEl.textContent = formatCurrency(totalReceipts);
      const chartEl = byId('financialChart');
      if (chartEl) chartEl.innerHTML = isV2() ? renderFinancialChart({ records: presentationRecords, escapeHtml, formatCurrency }) : '';
      byId('financialFilters')?.querySelectorAll('button[data-fin-filter]').forEach(button => {
        button.setAttribute?.('aria-pressed', String(button.dataset.finFilter === filter));
      });

      if (isV2() && byId('financialV2Workspace') && renderV2Workspace) {
        listEl.innerHTML = '';
        visibleRecords = presentationRecords;
        lastFinancialTotal = presentationRecords.length;
        const totalPages = financialTotalPages(presentationRecords.length, financialPageSize);
        if (financialPage > totalPages) financialPage = totalPages;
        if (financialPage < 1) financialPage = 1;
        const start = (financialPage - 1) * financialPageSize;
        const pagination = { page: financialPage, pageSize: financialPageSize, total: presentationRecords.length, totalPages };
        byId('financialV2Workspace').innerHTML = renderV2Workspace({
          records: presentationRecords.slice(start, start + financialPageSize).map((record, index) => ({ ...record, editKey: start + index })),
          query,
          filter: financialFilter,
          suggestions: financialSuggestions,
          pagination,
          escapeHtml,
          formatCurrency
        });
      } else {
        if (byId('financialV2Workspace')) byId('financialV2Workspace').innerHTML = '';
        lastFinancialTotal = rows.length;
        const totalPages = financialTotalPages(rows.length, financialPageSize);
        if (financialPage > totalPages) financialPage = totalPages;
        if (financialPage < 1) financialPage = 1;
        const start = (financialPage - 1) * financialPageSize;
        const pageRows = rows.slice(start, start + financialPageSize);
        const pagination = { page: financialPage, pageSize: financialPageSize, total: rows.length, totalPages };
        listEl.innerHTML = rows.length ? pageRows.join('') : '<tr><td colspan="7" class="empty-table" style="text-align:center;padding:24px;color:var(--muted);">Nenhum lançamento financeiro ou requisição RPV localizada.</td></tr>';
        this.renderClassicPagination(pagination);
      }
      return presentationRecords;
    },

    renderClassicPagination(pagination) {
      const table = byId('financialTableBody')?.closest?.('table');
      if (!table) return false;
      let container = byId('financialClassicPagination');
      if (!container) {
        container = documentRef.createElement?.('div');
        if (!container) return false;
        container.id = 'financialClassicPagination';
        container.className = 'financial-classic-pagination classic-only';
        table.parentElement?.appendChild(container);
      }
      const totalLabel = Number(pagination.total).toLocaleString('pt-BR');
      container.innerHTML = `<nav class="financial-pagination is-classic" aria-label="Paginação financeira">`
        + `<p class="financial-pagination-status">Página ${pagination.page} de ${pagination.totalPages} · ${totalLabel} no filtro</p>`
        + `<div class="financial-pagination-nav" role="group" aria-label="Navegar páginas">`
        + `<button type="button" class="button ghost" data-fin-page="first"${pagination.page <= 1 ? ' disabled' : ''} aria-label="Primeira página">Primeira</button>`
        + `<button type="button" class="button ghost" data-fin-page="prev"${pagination.page <= 1 ? ' disabled' : ''} aria-label="Página anterior">Anterior</button>`
        + `<button type="button" class="button ghost" data-fin-page="next"${pagination.page >= pagination.totalPages ? ' disabled' : ''} aria-label="Próxima página">Próxima</button>`
        + `<button type="button" class="button ghost" data-fin-page="last"${pagination.page >= pagination.totalPages ? ' disabled' : ''} aria-label="Última página">Última</button>`
        + `</div>`
        + `<div class="financial-page-size" role="group" aria-label="Lançamentos por página"><span>Por página</span>`
        + FINANCIAL_PAGE_SIZES.map(size => `<button type="button" class="${size === pagination.pageSize ? 'button gold' : 'button ghost'}" data-fin-page-size="${size}" aria-pressed="${size === pagination.pageSize}">${size}</button>`).join('')
        + `</div></nav>`;
      return true;
    },

    async handlePaginationClick(event) {
      const sizeTarget = event.target.closest?.('[data-fin-page-size]');
      if (sizeTarget) {
        const size = Number(sizeTarget.dataset.finPageSize);
        if (!FINANCIAL_PAGE_SIZES.includes(size) || size === financialPageSize) return true;
        financialPageSize = size;
        financialPage = 1;
        this.render(byId('financialSearch')?.value || '');
        queueMicrotask(() => {
          documentRef.querySelector?.(`#view-financial [data-fin-page-size="${size}"]`)?.focus({ preventScroll: true });
        });
        return true;
      }
      const pageTarget = event.target.closest?.('[data-fin-page]');
      if (!pageTarget) return false;
      const pages = financialTotalPages(lastFinancialTotal, financialPageSize);
      const action = pageTarget.dataset.finPage;
      let next = financialPage;
      if (action === 'first') next = 1;
      else if (action === 'prev') next = financialPage - 1;
      else if (action === 'next') next = financialPage + 1;
      else if (action === 'last') next = pages;
      else if (Number.isFinite(Number(action))) next = Math.trunc(Number(action));
      next = Math.max(1, Math.min(pages, next || 1));
      if (next === financialPage) return true;
      const direction = Math.sign(next - financialPage);
      financialPage = next;
      await transitionPageContent(documentRef, { v2: [
        '#financialV2Workspace .financial-v2-record-list',
        '#financialV2Workspace .financial-v2-table tbody'
      ] }, direction, () => this.render(byId('financialSearch')?.value || ''));
      focusPageControl(documentRef, '#view-financial', 'data-fin-page', action, direction > 0 ? 'prev' : 'next');
      return true;
    },

    editRecord(record) {
      if (!record) return;
      const ownerId = record.processId || (record.contactId ? 'contact:' + record.contactId : 'office');
      const owner = record.processId ? store.state.processes.find(p => p.id === record.processId)
        : record.contactId ? store.state.contacts.find(c => c.id === record.contactId) : { expenses: store.state.officeExpenses || [] };
      if (!owner) return;
      const collection = { despesa: 'expenses', parcela: 'feeInstallments', recebimento: 'receipts' }[record.kind];
      const entry = collection ? owner[collection]?.find(e => e.id === record.id) : null;
      const type = collection ? record.kind : record.kind === 'rpv' ? 'rpv' : owner.feeType;
      const feeField = FEE_FIELD[type];
      // Honorários em que a linha mostra outro campo (mensalidade só com valor fixo, por exemplo) são editados no processo: aqui, salvar trocaria um pelo outro.
      if ((collection && !entry) || !['despesa','parcela','recebimento','rpv','fixo','mensal','exito'].includes(type)
        || (feeField && roundCents(finiteAmount(owner[feeField])) !== expectedFees(owner))) { onOpenProcess?.(owner); return; }
      const percentage = finiteAmount(owner.feePercentage);
      // Êxito sem percentual não tem base a mostrar: o lançamento edita o próprio valor dos honorários.
      const byValue = type === 'exito' && !percentage;
      const gross = roundCents(finiteAmount(entry ? entry.amount
        : type === 'rpv' ? requisitionGross(owner)
        : type === 'exito' && !byValue ? finiteAmount(owner.feeAmount) * 100 / percentage
        : owner[feeField]));
      this.openEntryModal();
      editingEntry = { ownerId, type, collection, id: entry?.id, byValue, gross, percentageLocked: byValue || (type === 'rpv' && !percentageCounts(owner) && !hasNoCharge(owner)), confirmsGross: type === 'rpv' && requisitionValueUnconfirmed(owner) };
      if (byId('finGrossConfirmField')) byId('finGrossConfirmField').hidden = !editingEntry.confirmsGross;
      byId('finModalTitle').textContent = 'Editar lançamento financeiro';
      byId('finProcessSelect').value = ownerId;
      const option = [...documentRef.querySelectorAll('#finLinkResults [data-combobox-option]')].find(o => o.dataset.identity === ownerId);
      byId('finLinkSearch').value = option?.dataset.value || record.client;
      byId('finLinkSearch').disabled = type !== 'despesa';
      byId('finTypeSelect').value = type;
      byId('finTypeSelect').disabled = type !== 'despesa';
      if (type === 'despesa') {
        for (const option of byId('finTypeSelect').options) option.disabled = !['despesa', 'recebimento', 'parcela'].includes(option.value);
        byId('financialEntryDelete')?.classList.remove('hidden');
      }
      byId('finGrossInput').value = gross;
      byId('finFeePctInput').value = owner.feePercentage ?? '';
      byId('finDescriptionInput').value = entry?.description || '';
      byId('finDateInput').value = entry?.date || entry?.dueDate || '';
      editingEntry.shownFees = { ...owner };
      this.updateModalSummary();
      const entryStatus = entry && ['despesa', 'parcela', 'recebimento'].includes(type)
        ? normalizeFinancialEntryStatus(type, entry.status)
        : entry?.status;
      byId('finStatusSelect').value = entryStatus || (type === 'rpv' ? owner.requisitionStatus : owner.feeStatus) || byId('finStatusSelect').value;
      editingEntry.shownFees.feeStatus = byId('finStatusSelect').value;
      byId('finGrossInput').focus();
    },

    entryOwner(ownerId) {
      return ownerId === 'office' ? { expenses: store.state.officeExpenses || [] }
        : ownerId.startsWith('contact:') ? store.state.contacts.find(c => c.id === ownerId.slice(8))
        : store.state.processes.find(p => p.id === ownerId);
    },

    confirmExpenseDeletion() {
      if (submittingEntry || editingEntry?.type !== 'despesa' || byId('financialDeleteConfirm')) return;
      const original = this.entryOwner(editingEntry.ownerId)?.expenses?.find(e => e.id === editingEntry.id);
      if (!original) { showToast?.('Despesa não encontrada. Reabra a lista.', 'error'); return; }
      const dialog = documentRef.createElement('dialog');
      dialog.id = 'financialDeleteConfirm';
      dialog.className = 'unsaved-changes-dialog';
      dialog.setAttribute('aria-labelledby', 'financialDeleteTitle');
      dialog.innerHTML = '<h2 id="financialDeleteTitle">Excluir despesa?</h2><p></p><footer><button class="button ghost" type="button" data-delete-cancel autofocus>Cancelar</button><button class="button danger" type="button" data-delete-confirm>Excluir despesa</button></footer>';
      dialog.querySelector('p').textContent = `Excluir “${original.description}” (${formatCurrency(original.amount)})? Essa ação remove o lançamento financeiro.`;
      dialog.addEventListener('keydown', event => event.stopPropagation());
      dialog.addEventListener('close', () => { dialog.remove(); byId('financialEntryDelete')?.focus(); }, { once: true });
      dialog.querySelector('[data-delete-cancel]').onclick = () => dialog.close();
      dialog.querySelector('[data-delete-confirm]').onclick = async () => { dialog.close(); await this.deleteExpense(); };
      documentRef.body.append(dialog);
      dialog.showModal();
    },

    async deleteExpense() {
      if (submittingEntry || editingEntry?.type !== 'despesa') return;
      submittingEntry = true;
      const previous = JSON.parse(JSON.stringify(store.state));
      const button = byId('financialEntryDelete');
      if (button) button.disabled = true;
      try {
        const owner = this.entryOwner(editingEntry.ownerId);
        const index = owner?.expenses?.findIndex(e => e.id === editingEntry.id) ?? -1;
        if (index < 0) throw new Error('Despesa não encontrada');
        const [removed] = owner.expenses.splice(index, 1);
        owner.updatedAt = owner.financialUpdatedAt = new Date().toISOString();
        store.save();
        const flushed = typeof store.flushWithResult === 'function'
          ? await store.flushWithResult()
          : { ok: await store.flush(), discardedCollections: [] };
        if (!flushed.ok) throw new Error('Gravação não confirmada');
        if (financeWriteDiscarded(flushed)) {
          store.state = previous;
          showToast?.(financeEntryRefusal('excluir'), 'error');
          return;
        }
        // Só registra a exclusão depois de confirmada: auditoria de despesa que o servidor
        // manteve seria entrada fantasma.
        store.audit('Despesa excluída', `${removed.description}: ${formatCurrency(removed.amount)}`, financeAuditTarget(editingEntry.ownerId));
        store.save();
        this.closeEntryModal();
        this.render(byId('financialSearch')?.value || '');
        renderDashboardFinancialWidgets?.();
        showToast?.('Despesa excluída.', 'success');
      } catch {
        store.state = previous;
        showToast?.('Não foi possível confirmar a exclusão. A despesa foi mantida; tente novamente.', 'error');
      } finally {
        submittingEntry = false;
        if (button) button.disabled = false;
      }
    },

    openEntryModal() {
      editingEntry = null;
      copiedPercentage = null;
      if (byId('finGrossConfirmField')) byId('finGrossConfirmField').hidden = true;
      byId('financialEntryDelete')?.classList.add('hidden');
      for (const option of byId('finTypeSelect')?.options || []) option.disabled = false;
      if (byId('finModalTitle')) byId('finModalTitle').textContent = 'Novo lançamento';
      if (byId('finTypeSelect')) byId('finTypeSelect').disabled = false;
      const backdrop = byId('financialEntryBackdrop');
      if (!backdrop) return;
      const select = byId('finProcessSelect');
      const processes = store.state.processes || [];
      if (select) {
        select.innerHTML = '<option value="">Selecione o processo ou cliente...</option>' +
          processes.map(process => `<option value="${escapeHtml(process.id)}">${escapeHtml(process.number || 'S/N')} — ${escapeHtml(process.client || 'Cliente')}</option>`).join('');
      }
      if (isV2() && select) {
        const choices = [
          { id: 'office', label: 'Escritório — sem vínculo', detail: 'Despesa operacional' },
          ...processes.map(p => ({ id: p.id, label: [p.number || 'Processo sem número', p.client].filter(Boolean).join(' — '), detail: 'Processo' })),
          ...(store.state.contacts || []).map(c => ({ id: 'contact:' + c.id, label: c.name || 'Contato sem nome', detail: 'Contato / cliente' }))
        ];
        const field = select.closest('label');
        field.setAttribute('data-modal-combobox-field', '');
        field.innerHTML = '<span>Pesquisar vínculo</span><div class="modal-combobox">' +
          '<input id="finLinkSearch" type="text" inputmode="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="Processo, cliente ou escritório…" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="finLinkResults" data-modal-combobox>' +
          '<input id="finProcessSelect" type="hidden" name="processId" data-combobox-identity>' +
          '<div id="finLinkResults" class="modal-combobox-listbox hidden" role="listbox">' +
          choices.map((c, i) => '<button type="button" role="option" id="finLinkOption-' + i + '" aria-selected="false" data-combobox-option data-value="' + escapeHtml(c.label) + '" data-identity="' + escapeHtml(c.id) + '"><strong>' + escapeHtml(c.label) + '</strong><small>' + escapeHtml(c.detail) + '</small></button>').join('') +
          '</div></div><small>Sem vínculo: selecione Escritório e o tipo Despesa.</small>';
        installModalComboboxes(field.parentElement);
        // `atrium:combobox-select` avisa a escolha; digitar na pesquisa desfaz o vínculo.
        field.addEventListener('atrium:combobox-select', () => this.updateModalSummary());
        byId('finLinkSearch')?.addEventListener('input', () => this.updateModalSummary());
      } else if (select) select.onchange = () => this.updateModalSummary();
      const form = byId('financialEntryForm');
      if (form) form.reset();
      if (byId('finFeePctInput')) byId('finFeePctInput').disabled = false;
      if (byId('finDateInput')) byId('finDateInput').value = todayIsoSaoPaulo();
      this.updateModalSummary();
      if (isV2()) {
        lastFocusedElement = documentRef.activeElement;
        previousBodyOverflow = documentRef.body.style.overflow;
        byId('appShell')?.setAttribute('inert', '');
      }
      backdrop.classList.remove('hidden');
      documentRef.body.style.overflow = 'hidden';
      if (isV2()) queueMicrotask(() => (byId('finLinkSearch') || byId('finProcessSelect'))?.focus());
    },

    closeEntryModal() {
      clearTimeout(noticeTimer);
      const backdrop = byId('financialEntryBackdrop');
      const wasOpen = backdrop && !backdrop.classList.contains('hidden');
      if (backdrop) backdrop.classList.add('hidden');
      resetPanelSize(byId('financialEntryBackdrop')?.querySelector?.('.financial-entry-modal'));
      if (isV2()) byId('appShell')?.removeAttribute('inert');
      if (byId('modalBackdrop')?.classList.contains('hidden')) {
        documentRef.body.style.overflow = isV2() ? previousBodyOverflow : '';
      }
      if (isV2() && wasOpen && lastFocusedElement?.isConnected) lastFocusedElement.focus?.();
    },

    handleEntryKeydown(event) {
      if (!isV2() || byId('financialEntryBackdrop')?.classList.contains('hidden')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeEntryModal();
        return;
      }
      if (event.key !== 'Tab') return;
      const modal = byId('financialEntryBackdrop')?.querySelector('.financial-entry-modal');
      const focusable = [...(modal?.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])') || [])]
        .filter(element => element.getClientRects().length > 0);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && documentRef.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && documentRef.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },

    /** `typing`: a pessoa está digitando um valor. A prévia acompanha cada tecla; o aviso espera a pausa. */
    updateModalSummary({ typing = false } = {}) {
      const entryType = byId('finTypeSelect')?.value || 'rpv';
      const isExpense = entryType === 'despesa';
      const isInstallment = entryType === 'parcela';
      const isReceipt = entryType === 'recebimento';
      const isDetailEntry = isExpense || isInstallment || isReceipt;
      documentRef.querySelectorAll?.('.financial-detail-only').forEach(element => {
        element.hidden = !isDetailEntry;
        element.style.display = isDetailEntry ? 'flex' : 'none';
      });
      const statusSelect = byId('finStatusSelect');
      if (statusSelect) {
        const mode = isExpense ? 'expense' : isInstallment ? 'installment' : isReceipt ? 'receipt' : entryType === 'rpv' ? 'requisition' : 'fee';
        if (statusSelect.dataset.mode !== mode) {
          statusSelect.dataset.mode = mode;
          statusSelect.innerHTML = financialStatusOptions(mode);
        }
      }
      const descriptionLabel = byId('finDescriptionLabel');
      const descriptionInput = byId('finDescriptionInput');
      const dateLabel = byId('finDateLabel');
      if (descriptionLabel) descriptionLabel.textContent = isExpense ? 'Descrição da despesa' : isInstallment ? 'Identificação da parcela' : 'Identificação do recebimento';
      if (descriptionInput) descriptionInput.placeholder = isExpense ? 'Ex: preparo recursal' : isInstallment ? 'Ex: parcela 2 de 6' : 'Ex: pagamento via PIX';
      const descriptionField = byId('finDescriptionInput');
      if (descriptionField) descriptionField.dataset.suggestExpense = isExpense ? 'true' : '';
      if (dateLabel) dateLabel.textContent = isInstallment ? 'Vencimento' : isReceipt ? 'Data do recebimento' : 'Data da despesa';
      const owner = editingEntry ? this.entryOwner(editingEntry.ownerId) : (store.state?.processes || []).find(item => item.id === byId('finProcessSelect')?.value);
      this.syncPercentageField(entryType, owner);
      const gross = roundCents(finiteAmount(parseFloat(byId('finGrossInput')?.value)));
      const feePct = parseFloat(byId('finFeePctInput')?.value);
      const isFeeValue = Boolean(editingEntry?.byValue) || ['fixo', 'mensal'].includes(entryType);
      const grossLabel = byId('finGrossLabel');
      if (grossLabel) grossLabel.textContent = isFeeValue ? 'Valor dos honorários (R$)' : 'Valor Bruto / Base (R$)';
      // A prévia aplica o lançamento a uma cópia do processo e usa a mesma conta da lista.
      const draft = { ...owner };
      if (!isDetailEntry) applyFeeEntry(draft, { type: entryType, status: statusSelect?.value, gross, percentage: feePct >= 0 ? feePct : null }, editingEntry);
      this.syncEntryNotice(entryType, owner, draft, typing);
      // Êxito em requisição de valor não confirmado: o previsto ainda usa o valor à vista, e a prévia mostra o que será gravado.
      const fee = isDetailEntry ? 0 : entryType === 'exito' && requisitionValueUnconfirmed(draft) ? finiteAmount(draft.feeAmount) : expectedFees(draft);
      // Com requisição, o bruto é o dela: em êxito, a base digitada não entra na conta.
      const base = isDetailEntry || isFeeValue ? gross : feeBase(draft, gross);
      const net = Math.max(0, roundCents(base - fee));
      const sumGross = byId('finSumGross');
      const sumFee = byId('finSumFee');
      const sumNet = byId('finSumNet');
      if (sumGross) sumGross.textContent = formatCurrency(base);
      if (sumFee) sumFee.textContent = isDetailEntry ? (isExpense ? 'Não se aplica' : formatCurrency(gross)) : formatCurrency(fee);
      if (sumNet) sumNet.textContent = isDetailEntry || isFeeValue ? 'Não se aplica' : formatCurrency(net);
    },

    /**
     * O percentual só pode ser escrito quando será gravado. No lançamento de requisição, abre em branco; o processo que já
     * tem honorários mostra os dele, sem edição. Nenhum percentual é sugerido, e o de um processo não segue para outro.
     */
    syncPercentageField(entryType, owner) {
      const field = byId('finFeePctInput');
      if (!field) return;
      const applies = ['rpv', 'exito'].includes(entryType);
      const fromProcess = editingEntry ? Boolean(editingEntry.percentageLocked) : entryType === 'rpv' && !hasNoCharge(owner);
      field.disabled = !applies || fromProcess;
      if (!applies) field.value = '';
      else if (!editingEntry && fromProcess) field.value = owner?.feePercentage ?? '';
      else if (copiedPercentage && copiedPercentage.id !== owner?.id && sameValue(copiedPercentage.value, field.value)) field.value = '';
      if (!editingEntry && applies && fromProcess) copiedPercentage = { id: owner?.id, value: field.value };
      else if (!applies || copiedPercentage?.id !== owner?.id || !sameValue(copiedPercentage?.value, field.value)) copiedPercentage = null;
      const hint = byId('finFeePctHint');
      const message = !applies ? 'Não se aplica a este tipo de lançamento.'
        : editingEntry?.byValue ? 'Este lançamento tem só o valor. Para informar o percentual, abra o processo.'
        : fromProcess ? 'Valem os honorários já informados no processo. Para mudar, abra o processo.'
        : entryType === 'exito' ? editingEntry ? '' : successBaseHint(owner, formatCurrency)
        : !hasNoFees(owner) && hasNoCharge(owner) ? 'O processo tem honorários de R$ 0,00. Se você informar um percentual, ele passa a valer.'
        : 'Deixe em branco se não houver percentual.';
      if (hint) hint.textContent = message;
    },

    /**
     * O que o lançamento troca no processo, em aviso próprio: o campo do percentual, ao lado, fica desligado em fixo e mensal.
     * O texto cita o valor digitado. Durante a digitação, espera a pausa: quem escreve o valor certo não vê um aviso aparecer
     * e sumir, e o leitor de tela não recebe um texto por tecla. Uma escolha (tipo, vínculo, situação) o atualiza na hora.
     */
    syncEntryNotice(entryType, owner, draft, typing) {
      clearTimeout(noticeTimer);
      const notice = byId('finEntryNotice');
      if (!notice) return;
      // Na edição, o que sai está à vista no próprio campo, menos o valor gravado que a requisição faz deixar de contar.
      const replacement = editingEntry ? '' : replacementHint(owner, entryType, { gross: byId('finGrossInput')?.value, percentage: byId('finFeePctInput')?.value, status: byId('finStatusSelect')?.value }, formatCurrency);
      const text = [replacement, entryType === 'rpv' ? requisitionPrevailsHint(owner, draft, formatCurrency) : ''].filter(Boolean).join(' ');
      // Texto igual não é escrito de novo: o leitor de tela poderia repeti-lo.
      if (notice.textContent === text) return;
      if (typing) noticeTimer = setTimeout(() => this.showEntryNotice(notice, text), ENTRY_NOTICE_PAUSE);
      else this.showEntryNotice(notice, text);
    },

    showEntryNotice(notice, text) {
      notice.textContent = text;
      if (!text) return;
      // O formulário rola só o necessário para mostrar o aviso que nasce abaixo da dobra. O campo em uso vem por último,
      // porque tem prioridade: no celular, o aviso cresce a partir do pé e não pode encobri-lo.
      const area = notice.closest?.('.financial-entry-grid')?.getBoundingClientRect();
      if (area && notice.getBoundingClientRect().bottom > area.bottom) notice.scrollIntoView({ block: 'nearest' });
      documentRef.activeElement?.closest?.('#financialEntryForm label')?.scrollIntoView?.({ block: 'nearest' });
    },

    async handleEntrySubmit(event) {
      event.preventDefault();
      if (submittingEntry) return;
      submittingEntry = true;
      const form = event.currentTarget;
      const submitButton = form.querySelector?.('button[type="submit"]');
      if (submitButton) submitButton.disabled = true;
      const stateBeforeSubmit = JSON.parse(JSON.stringify(store.state));
      try {
      const data = new FormData(form);
      const processId = data.get('processId');
      const entryType = editingEntry?.type === 'despesa' ? data.get('entryType') : editingEntry?.type || data.get('entryType');
      const status = data.get('status');
      const grossAmount = Number(data.get('grossAmount'));
      const rawFeePercentage = String(data.get('feePercentage') ?? '').trim();
      const feePercentage = rawFeePercentage === '' ? null : Number(rawFeePercentage);
      const description = String(data.get('description') || '').trim();
      const entryDate = String(data.get('entryDate') || '').trim();

      if (!Number.isFinite(grossAmount) || grossAmount < 0) {
        showToast?.('Informe um valor financeiro válido e não negativo.', 'error');
        return;
      }
      if (feePercentage !== null && (!Number.isFinite(feePercentage) || feePercentage < 0 || feePercentage > 100)) {
        showToast?.('O percentual de honorários deve estar entre 0 e 100.', 'error');
        return;
      }

      const officeEntry = processId === 'office';
      const contactId = String(processId || '').startsWith('contact:') ? String(processId).slice(8) : '';
      const contact = contactId ? (store.state.contacts || []).find(item => String(item.id) === contactId) : null;
      const process = officeEntry ? { expenses: store.state.officeExpenses || [] }
        : contact || store.state.processes.find(item => item.id === processId);
      if (officeEntry && entryType !== 'despesa') {
        showToast?.('Para o escritório sem vínculo, selecione Despesa.', 'error'); return;
      }
      if (contact && !['despesa', 'recebimento', 'parcela'].includes(entryType)) {
        showToast?.('Vínculo direto com contato aceita despesas, parcelas e recebimentos. Requisições e contratos exigem processo.', 'error'); return;
      }
      if (!process) {
        showToast?.('Selecione um processo válido para vincular o lançamento.', 'error');
        return;
      }
      if (!allowedFinancialStatuses(entryType).includes(status)) {
        showToast?.('Selecione uma situação compatível com o tipo de lançamento.', 'error');
        return;
      }

      if (editingEntry && editingEntry.type !== 'despesa' && (editingEntry.ownerId !== processId || editingEntry.type !== entryType)) return;
      if (editingEntry?.type === 'despesa' && !['despesa', 'recebimento', 'parcela'].includes(entryType)) return;
      const writeDetail = (collection, entry) => {
        if (!editingEntry) { process[collection].push(entry); return; }
        const source = this.entryOwner(editingEntry.ownerId);
        const originals = source?.[editingEntry.collection];
        const index = originals?.findIndex(item => item.id === editingEntry.id) ?? -1;
        if (index < 0) throw new Error('Lançamento não encontrado. Reabra a lista.');
        const original = originals[index];
        const updated = { ...original, ...entry, id: original.id, createdAt: original.createdAt, updatedAt: new Date().toISOString() };
        if (editingEntry.ownerId === processId && editingEntry.collection === collection) process[collection][index] = updated;
        else {
          originals.splice(index, 1);
          process[collection].push(updated);
          source.updatedAt = source.financialUpdatedAt = updated.updatedAt;
        }
      };
      if (['rpv', 'exito', 'fixo', 'mensal'].includes(entryType)) {
        if (entryType === 'exito' && feePercentage === null && !editingEntry?.byValue) {
          showToast?.('Informe o percentual explícito dos honorários de êxito.', 'error');
          return;
        }
        applyFeeEntry(process, { type: entryType, status, gross: grossAmount, percentage: feePercentage, confirmed: Boolean(editingEntry?.confirmsGross) && data.get('grossConfirmed') === 'true' }, editingEntry);
      } else if (entryType === 'despesa') {
        if (!description) {
          showToast?.('Descreva a despesa para facilitar a prestação de contas.', 'error');
          return;
        }
        process.expenses = Array.isArray(process.expenses) ? process.expenses : [];
        writeDetail('expenses', {
          id: `expense-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          description,
          amount: grossAmount,
          status,
          date: entryDate || todayIsoSaoPaulo(),
          createdAt: new Date().toISOString()
        });
      } else if (entryType === 'parcela') {
        if (!entryDate) {
          showToast?.('Informe o vencimento da parcela de honorários.', 'error');
          return;
        }
        process.feeInstallments = Array.isArray(process.feeInstallments) ? process.feeInstallments : [];
        writeDetail('feeInstallments', {
          id: `installment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          description: description || `Parcela ${process.feeInstallments.length + 1}`,
          amount: grossAmount,
          status,
          dueDate: entryDate,
          paidAt: isSettledFinancialStatus(status) ? entryDate : '',
          createdAt: new Date().toISOString()
        });
      } else if (entryType === 'recebimento') {
        process.receipts = Array.isArray(process.receipts) ? process.receipts : [];
        writeDetail('receipts', {
          id: `receipt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          description: description || 'Recebimento de honorários',
          amount: grossAmount,
          status: status || 'recebido',
          date: entryDate || todayIsoSaoPaulo(),
          createdAt: new Date().toISOString()
        });
      } else {
        showToast?.('Tipo de lançamento financeiro não reconhecido.', 'error');
        return;
      }
      // Sem requisição, "Pago e Repassado" só quitava os honorários: lançá-los de novo ou mudá-los, sem quitar, retira a quitação antiga.
      if (['exito', 'fixo', 'mensal'].includes(entryType) && (editingEntry ? chargesFeesAgain(editingEntry.shownFees, process) : isUnsettledFee(status))
        && isSettledFinancialStatus(process.requisitionStatus) && !hasRequisition(process)) process.requisitionStatus = '';
      process.updatedAt = new Date().toISOString();
      process.financialUpdatedAt = process.updatedAt;

      if (officeEntry) store.state.officeExpenses = process.expenses;
      else store.upsert(contact ? 'contacts' : 'processes', process);
      store.save();

      // O flush inteiro continua massivo, mas o financeiro pode voltar à versão oficial
      // quando a sessão não tem `finance.write`. A auditoria só é registrada depois de
      // saber que a alteração persistiu: registrar antes deixava entrada fantasma de
      // uma alteração que o servidor descartou.
      const flushed = typeof store.flushWithResult === 'function'
        ? await store.flushWithResult()
        : { ok: await store.flush(), discardedCollections: [] };
      if (!flushed.ok) {
        store.state = stateBeforeSubmit;
        showToast?.('Gravação não confirmada. O lançamento continua aberto para nova tentativa.', 'error');
        return;
      }
      if (financeWriteDiscarded(flushed)) {
        store.state = stateBeforeSubmit;
        showToast?.(financeEntryRefusal('gravar'), 'error');
        return;
      }
      store.audit(editingEntry ? 'Lançamento financeiro atualizado' : 'Lançamento financeiro registrado', `${officeEntry ? 'Escritório' : contact ? 'Contato' : process.number || process.client}: ${formatCurrency(entryType === 'exito' ? feeBase(process, grossAmount) : grossAmount)} (${status})`, financeAuditTarget(officeEntry ? 'office' : contact ? `contact:${contact.id}` : process.id));
      store.save();
      this.closeEntryModal();
      this.render(byId('financialSearch')?.value || '');
      renderDashboardFinancialWidgets?.();
      showToast?.('Lançamento financeiro salvo com sucesso!', 'success');
      } catch (error) {
        store.state = stateBeforeSubmit;
        showToast?.('Não foi possível salvar o lançamento. Reabra a lista e tente novamente.', 'error');
      } finally {
        submittingEntry = false;
        if (submitButton?.isConnected) submitButton.disabled = false;
      }
    }
  };

  return feature;
}

function financialStatusOptions(mode) {
  if (mode === 'expense') return '<option value="pendente">Pendente de pagamento</option><option value="pago">Paga pelo escritório</option><option value="reembolsado">Reembolsada pelo cliente</option>';
  if (mode === 'installment') return '<option value="pendente">Pendente</option><option value="pago">Paga</option>';
  if (mode === 'receipt') return '<option value="recebido">Recebido</option><option value="estornado">Estornado</option>';
  if (mode === 'fee') return '<option value="pendente">Pendente / a receber</option><option value="em_dia">Em dia / regular</option><option value="aguardando_exito">Aguardando êxito processual</option><option value="quitado">Quitado</option>';
  return '<option value="requisitado">Requisitado / Expedido</option><option value="aguardando_deposito">Aguardando Depósito Judicial</option><option value="disponivel_saque">Disponível para Saque / Levantamento</option><option value="repassado">Repassado ao Cliente e Quitado</option>';
}

function allowedFinancialStatuses(entryType) {
  if (entryType === 'despesa') return ['pendente', 'pago', 'reembolsado'];
  if (entryType === 'parcela') return ['pendente', 'pago'];
  if (entryType === 'recebimento') return ['recebido', 'estornado'];
  if (entryType === 'rpv') return ['requisitado', 'aguardando_deposito', 'disponivel_saque', 'repassado'];
  if (['exito', 'fixo', 'mensal'].includes(entryType)) return ['pendente', 'em_dia', 'aguardando_exito', 'quitado'];
  return [];
}

function isSettledFinancialStatus(status) {
  return ['pago', 'paga', 'quitado', 'repassado', 'recebido', 'reembolsado'].includes(String(status || '').toLowerCase());
}

const EXPENSE_STATUS_ALIASES = Object.freeze({ paga: 'pago', quitado: 'pago', reembolsada: 'reembolsado' });
const RECEIPT_STATUS_ALIASES = Object.freeze({ pago: 'recebido', paga: 'recebido', quitado: 'recebido', repassado: 'recebido', estorno: 'estornado' });
const INSTALLMENT_STATUS_ALIASES = Object.freeze({ paga: 'pago', quitado: 'pago', repassado: 'pago', recebido: 'pago' });

/** Situação canônica do lançamento aninhado, alinhada à validação/normalização do servidor. */
function normalizeFinancialEntryStatus(kind, status) {
  const raw = typeof status === 'string' ? status.trim() : '';
  if (kind === 'expense' || kind === 'despesa') {
    if (['pendente', 'pago', 'reembolsado'].includes(raw)) return raw;
    return EXPENSE_STATUS_ALIASES[raw] || 'pendente';
  }
  if (kind === 'receipt' || kind === 'recebimento') {
    if (['recebido', 'estornado'].includes(raw)) return raw;
    return RECEIPT_STATUS_ALIASES[raw] || 'recebido';
  }
  if (kind === 'installment' || kind === 'parcela') {
    if (['pendente', 'pago'].includes(raw)) return raw;
    return INSTALLMENT_STATUS_ALIASES[raw] || 'pendente';
  }
  return raw;
}

/** Qual base vale ao lançar êxito em processo que tem requisição. */
function successBaseHint(owner, formatCurrency) {
  const requested = finiteAmount(requisitionGross(owner));
  if (!requested) return '';
  return requisitionValueUnconfirmed(owner)
    ? `Vale a base digitada. O valor da requisição (${formatCurrency(requested)}) pode ser o da causa: abra o lançamento da requisição e confirme. Até lá, os totais continuam calculados sobre ele.`
    : `Vale o valor da requisição do processo (${formatCurrency(requested)}), e não a base digitada.`;
}

const FEE_TYPE_NAMES = Object.freeze({ exito: 'Êxito', fixo: 'Fixo', mensal: 'Mensal' });
/** O processo guarda um valor de cada: quem lança outro do mesmo tipo o substitui. */
const ONLY_ONE = Object.freeze({
  exito: 'O processo guarda um êxito só: para manter o atual, não salve este lançamento.',
  fixo: 'O processo guarda um valor fixo só: para manter o atual, não salve este lançamento.',
  mensal: 'O processo guarda uma mensalidade só: para manter a atual, não salve este lançamento.',
  rpv: 'O processo guarda uma requisição só: para manter a atual, não salve este lançamento.'
});
const FEE_NAMES = Object.freeze({ exito: 'o êxito', fixo: 'o valor fixo', mensal: 'a mensalidade' });
/** Situações que não quitam, com o nome que as listas usam. */
const OPEN_STATUS_NAMES = Object.freeze({
  pendente: 'Pendente', em_dia: 'Em dia', aguardando_exito: 'Aguardando êxito',
  requisitado: 'Requisitado', aguardando_deposito: 'Aguardando Depósito', disponivel_saque: 'Disponível para Saque'
});
const reopens = (what, settled, status) => `volta ${what} de ${settled} para ${OPEN_STATUS_NAMES[status]}`;
/** Honorários que constam como quitados: pela situação deles ou, sem requisição, pelo "Pago e Repassado" antigo. */
const feesAreSettled = process => !hasNoCharge(process)
  && (!isUnsettledFee(process.feeStatus) || (!hasRequisition(process) && !isUnsettledFee(process.requisitionStatus)));
const PARCELS_PREVAIL = 'O previsto continua sendo a soma das parcelas.';
const hasParcels = process => Array.isArray(process?.feeInstallments) && process.feeInstallments.length > 0;
const hasReceipt = process => Array.isArray(process?.receipts) && process.receipts.some(receipt => receipt?.status !== 'estornado' && Number(receipt?.amount) > 0);
/**
 * Mensalidade "Em dia" que conta nos honorários: o cliente pode já ter pago, e a prestação de contas deixa a lacuna. É a mesma
 * condição de `mayBePaidApart`, nos documentos, que também não usa o valor não confirmado da requisição.
 */
const monthlyIsUpToDate = process => {
  if (process.feeStatus !== 'em_dia' || !finiteAmount(process.feeMonthly)) return false;
  // Zero por cento continua dizendo "sem cobrança"; outro percentual não teria sobre o que incidir.
  const billed = requisitionValueUnconfirmed(process) && finiteAmount(process.feePercentage) ? { ...process, feePercentage: null } : process;
  return expectedFees({ ...billed, feeMonthly: Number(process.feeMonthly) + 1 }) !== expectedFees(billed);
};

/**
 * O lançamento de honorários grava um campo e muda o tipo do processo. Se isso troca um valor que ele já tinha, ou faz algum
 * deixar de contar no previsto, a pessoa precisa saber antes de salvar. Em processo que já é do mesmo tipo, avisa quando o que
 * está digitado muda o valor gravado ou, no êxito, também o percentual. O mesmo valor também avisa se os honorários estavam
 * quitados e a situação escolhida não quita: eles voltam a contar como a receber. Na mensalidade, avisa ainda quando ela
 * deixa de estar "Em dia", porque a prestação de contas passa a descontá-la. `typed` é o que está nos campos; o percentual
 * fica vazio nos outros tipos, e valor que não seria gravado conta como não digitado.
 */
function replacementHint(owner, entryType, typed, formatCurrency) {
  const written = FEE_FIELD[entryType];
  const [gross, percentage] = [Number(typed.gross) >= 0 ? typed.gross : '', typed.percentage].map(value => String(value ?? '').trim());
  if (entryType === 'rpv') return requisitionReplacementHint(owner, gross, typed.status, formatCurrency);
  const again = owner?.feeType === entryType;
  if (!owner || !written || (again && (!gross || (entryType === 'exito' && !percentage)))) return '';
  const counts = field => finiteAmount(owner[field]) > 0 && expectedFees({ ...owner, [field]: Number(owner[field]) + 1 }) !== expectedFees(owner);
  const success = percentageCounts(owner) ? successFees(owner) : 0;
  // Em processo de êxito com requisição, conta o percentual sobre ela. O valor gravado costuma ser uma cópia dele; se foi
  // calculado sobre outra base, é outro valor, e o lançamento o apaga.
  const stored = owner.feeType === 'exito' && success > 0;
  const copy = stored && roundCents(finiteAmount(owner.feeAmount)) === success;
  const names = { feeAmount: owner.feeType !== 'exito' ? 'o valor fixo' : stored && !copy ? 'o êxito gravado' : 'o êxito', feeMonthly: 'a mensalidade' };
  const named = field => `${names[field]} de ${formatCurrency(finiteAmount(owner[field]))}`;
  const saved = entryType === 'exito' ? successAmount(owner, finiteAmount(gross), percentage) : roundCents(gross);
  const kept = again ? roundCents(finiteAmount(owner[written])) === saved : copy && written === 'feeAmount';
  const replaced = finiteAmount(owner[written]) > 0 && !kept ? `${named(written)}${again && entryType !== 'exito' ? ` por ${formatCurrency(saved)}` : ''}` : '';
  const rate = finiteAmount(owner.feePercentage) > 0 && percentage && !sameValue(owner.feePercentage, percentage)
    ? `troca o percentual de ${percent(owner.feePercentage)} por ${percent(percentage)}` : '';
  const dropped = ['feeAmount', 'feeMonthly'].filter(field => field !== written && counts(field)).map(named);
  if (success && entryType !== 'exito') dropped.push(`${replaced && stored && written === 'feeAmount' ? 'o êxito calculado' : 'o êxito'} de ${formatCurrency(success)}`);
  const reopened = Boolean(OPEN_STATUS_NAMES[typed.status]) && feesAreSettled(owner);
  const lapsed = !reopened && entryType === 'mensal' && ['pendente', 'aguardando_exito'].includes(typed.status) && monthlyIsUpToDate(owner);
  if (!replaced && !rate && !dropped.length && !reopened && !lapsed) return '';
  const parcels = hasParcels(owner);
  const changes = [replaced && `substitui ${replaced}`, rate, !again && `muda o tipo para ${FEE_TYPE_NAMES[entryType]}`].filter(Boolean);
  if (reopened) changes.push(reopens(changes.length ? 'a situação' : entryType === 'exito' || finiteAmount(owner[written]) > 0 ? FEE_NAMES[entryType] : 'os honorários', 'Quitado', typed.status));
  const onlyLapsed = lapsed && !changes.length;
  if (lapsed) changes.push(reopens(changes.length ? 'a situação' : FEE_NAMES.mensal, 'Em dia', typed.status));
  const said = [changes.slice(0, -1).join(', '), changes.at(-1)].filter(Boolean).join(' e ');
  const lost = dropped.length ? `${dropped.join(' e ')} ${dropped.length > 1 ? 'deixam' : 'deixa'} de ${parcels ? 'valer' : 'contar'}` : '';
  return [
    said ? `Este lançamento ${said}${lost && `, e ${lost}`}.` : `Com este lançamento, ${lost}.`,
    parcels ? PARCELS_PREVAIL : '',
    // Com recebimento ou parcelas, a prestação de contas mantém a lacuna.
    lapsed && saved > 0 && !parcels && !hasReceipt(owner)
      ? `Com "${OPEN_STATUS_NAMES[typed.status]}", a prestação de contas desconta ${formatCurrency(saved)} do cliente, mesmo que ele já tenha pago.` : '',
    lapsed ? 'Se a mensalidade está em dia, escolha "Em dia".' : '',
    onlyLapsed ? '' : again && !lost ? ONLY_ONE[entryType]
      : rate || reopened || lapsed ? 'Para manter o que o processo já tem, edite-o.' : `Para manter ${(replaced ? 1 : 0) + dropped.length > 1 ? 'tudo' : 'os dois'}, edite o processo.`
  ].filter(Boolean).join(' ');
}

/**
 * O mesmo aviso para a requisição: o processo guarda uma só, e outro lançamento troca o valor dela, com o êxito calculado
 * sobre ele, e a situação. O "Pago e Repassado" antigo, sem requisição, quitava os honorários, e a situação nova o apaga.
 */
function requisitionReplacementHint(owner, gross, status, formatCurrency) {
  if (!owner || !gross) return '';
  const current = roundCents(finiteAmount(requisitionGross(owner)));
  const doubt = requisitionValueUnconfirmed(owner) ? ', que pode ser o da causa,' : '';
  const changes = current && current !== roundCents(gross)
    ? [`substitui o valor da requisição de ${formatCurrency(current)}${doubt} por ${formatCurrency(roundCents(gross))}`] : [];
  const reopened = Boolean(OPEN_STATUS_NAMES[status]) && !isUnsettledFee(owner.requisitionStatus);
  if (reopened && hasRequisition(owner)) changes.push(reopens(changes.length ? 'a situação' : 'a requisição', 'Repassado', status));
  if (changes.length) return [`Este lançamento ${changes.join(' e ')}.`, hasParcels(owner) ? PARCELS_PREVAIL : '', ONLY_ONE.rpv].filter(Boolean).join(' ');
  return reopened && isUnsettledFee(owner.feeStatus) && feesAreSettled(owner)
    ? 'Com este lançamento, os honorários deixam de constar como quitados. Se já foram pagos, marque "Quitado" na situação deles, no processo.' : '';
}

/**
 * Enquanto a requisição não tem valor, vale o êxito ou a mensalidade gravados. Com ele, vale o percentual sobre a requisição
 * (`draft`, o processo como o lançamento o deixa). Trocar a estimativa pelo valor real é o esperado; a pessoa só precisa
 * saber que o previsto muda.
 */
function requisitionPrevailsHint(owner, draft, formatCurrency) {
  const [before, success] = [expectedFees(owner), successFees(draft)];
  if (hasParcels(owner) || !before || successFees(owner) || !success || success === before || expectedFees(draft) !== success) return '';
  const stored = roundCents(finiteAmount(owner.feeAmount)) === before ? 'o êxito gravado' : 'a mensalidade';
  return `O previsto passa a ser ${percent(draft.feePercentage)} da requisição: ${formatCurrency(success)}, e não ${stored} de ${formatCurrency(before)}.`;
}

/** Base do percentual: o valor que alguém informou na requisição ou, sem ele, o que foi digitado. O valor da causa nunca é a base. */
function feeBase(process, gross) {
  return requisitionValueUnconfirmed(process) ? gross : finiteAmount(requisitionGross(process)) || gross;
}

/** O valor que o lançamento de êxito grava. O aviso o compara com o que o processo já tem. */
function successAmount(process, gross, percentage) {
  return roundCents(feeBase(process, gross) * finiteAmount(percentage) / 100);
}

/**
 * Grava no processo um lançamento de requisição ou de honorários; a prévia usa a mesma função numa cópia. `editing` é o que a
 * tela mostrava ao abrir a edição: o que ninguém mudou fica como estava, e os honorários de outro tipo não são tocados.
 * `confirmed`: a pessoa disse que o valor à vista, que veio de um cadastro antigo, é mesmo o da requisição.
 */
function applyFeeEntry(process, { type, status, gross, percentage, confirmed = false }, editing = null) {
  const sameGross = Boolean(editing) && sameValue(editing.gross, gross);
  const samePercentage = Boolean(editing) && (editing.percentageLocked || sameValue(editing.shownFees?.feePercentage, percentage));
  if (type === 'rpv') {
    process.requisitionStatus = status;
    // O valor que a tela só exibia pode ser o da causa (registro antigo): só é gravado se mudou, ou se a requisição deixaria de existir sem ele.
    if (!sameGross || confirmed || !hasRequisition(process)) process.requisitionAmount = gross;
    // Lançamento novo não troca os honorários que o processo já tem.
    if (editing ? samePercentage : percentage === null || !hasNoCharge(process)) return;
    // O zero do próprio tipo dizia "sem cobrança"; com um percentual informado, deixa de dizer.
    if (percentage > 0 && hasNoCharge(process) && ['fixo', 'mensal'].includes(process.feeType) && !hasNoFees(process)) process[FEE_FIELD[process.feeType]] = null;
    process.feePercentage = percentage;
    return;
  }
  process.feeType = type;
  process.feeStatus = status;
  if (type !== 'exito' || editing?.byValue) { process[FEE_FIELD[type]] = gross; return; }
  if (sameGross && samePercentage) return;
  process.feePercentage = percentage;
  process.feeAmount = successAmount(process, gross, percentage);
}

function finiteAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : 0;
}

function isPastDate(value) {
  if (!value) return false;
  const iso = String(value).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [year, month, day] = iso.split('-').map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return false;
  return iso < todayIsoSaoPaulo();
}
