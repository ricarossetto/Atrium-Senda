import { Store } from '../core/store.js?v=3.6.1-r41c.1';
import { computeProductivityReport, buildProductivityCsv } from '../core/task-performance.js?v=3.6.1-r40b.5';
import { renderReportsWorkspace } from '../views/ui-v2/reports-presenter.js?v=3.6.1-r41b.1';
import { officeScopeItems } from '../core/office-scope.js?v=3.6.1-r40i.3';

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

/**
 * ATRIUM — Feature de Relatórios (produtividade de tarefas)
 *
 * Projeção derivada de `Store.state.tasks` com filtros de período, responsável
 * e tipo de atividade, ordenação da tabela-resumo e exportação CSV. Sem Store
 * paralelo, sem mutação de dados e sem inferência de prazo jurídico.
 */
export function createReportsFeature({
  store = Store,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  escapeHtml,
  formatDate,
  formatMinutes,
  showToast,
  computeReport = computeProductivityReport,
  renderWorkspace = renderReportsWorkspace
} = {}) {
  let initialized = false;
  let filters = { period: 'current-month', responsible: 'all', taskType: 'all', dateFrom: '', dateTo: '' };
  let sort = { key: 'points', dir: 'desc' };
  let currentReport = null;
  const byId = id => documentRef?.getElementById(id);

  const feature = {
    get initialized() { return initialized; },
    get filters() { return filters; },
    get sort() { return sort; },
    get report() { return currentReport; },

    init() {
      if (initialized) return false;
      const container = byId('reportsWorkspace');
      if (!container) return false;
      initialized = true;
      container.addEventListener('click', event => {
        const sortTarget = event.target.closest('[data-report-sort]');
        if (sortTarget) {
          const key = sortTarget.dataset.reportSort;
          sort = sort.key === key
            ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' }
            : { key, dir: key === 'responsible' ? 'asc' : 'desc' };
          this.render();
          return;
        }
        if (event.target.closest('[data-report-export]')) this.exportCsv();
      });
      container.addEventListener('change', event => {
        const control = event.target.closest('[data-report-filter]');
        if (!control) return;
        filters = { ...filters, [control.dataset.reportFilter]: control.value };
        this.render();
      });
      return true;
    },

    compute() {
      currentReport = computeReport(officeScopeItems(store.state.tasks), {
        configuration: store.state.configuration || {},
        now: new Date(),
        ...filters
      });
      return currentReport;
    },

    render() {
      const container = byId('reportsWorkspace');
      if (!container) return null;
      const report = this.compute();
      // A tela é refeita a cada filtro ou ordenação; o cursor volta para o mesmo controle.
      const focused = container.contains?.(documentRef.activeElement) ? documentRef.activeElement.dataset || {} : {};
      const control = focused.reportSort ? `[data-report-sort="${focused.reportSort}"]`
        : focused.reportFilter ? `[data-report-filter="${focused.reportFilter}"]`
          : 'reportExport' in focused ? '[data-report-export]' : '';
      container.innerHTML = renderWorkspace({ report, sort, escapeHtml, formatDate, formatMinutes });
      if (control) container.querySelector(control)?.focus?.({ preventScroll: true });
      return report;
    },

    exportCsv() {
      const report = currentReport || this.compute();
      try {
        const blob = new (globalThis.Blob || windowRef.Blob)([buildProductivityCsv(report, { sort })], { type: 'text/csv;charset=utf-8' });
        const url = globalThis.URL.createObjectURL(blob);
        const anchor = documentRef.createElement('a');
        anchor.href = url;
        anchor.download = `atrium-produtividade-${todayIsoSaoPaulo()}.csv`;
        anchor.click();
        globalThis.URL.revokeObjectURL(url);
        showToast?.('Relatório exportado em CSV.', 'success');
      } catch {
        showToast?.('Não foi possível exportar o relatório. Tente novamente.', 'error');
      }
    }
  };

  return feature;
}
