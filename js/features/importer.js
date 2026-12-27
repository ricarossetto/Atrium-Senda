const plural = (count, singular, pluralForm) => `${count} ${Number(count) === 1 ? singular : pluralForm}`;
const iconSvg = name => `<svg class="atrium-icon" aria-hidden="true" focusable="false"><use href="assets/icons/atrium-ui-icons.svg?v=3.5.0#atrium-icon-${name}"></use></svg>`;

const defaultEscapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
}[character]));

const MAX_PREVIEW_ROWS = 200;

/** O Excel em português salva CSV em Windows-1252. O que não é UTF-8 válido é lido assim, para "José" não chegar trocado. */
export function decodeCsv(bytes) {
  // A marca inicial do UTF-16 diz também a ordem dos bytes.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/**
 * Separa o que foi enviado (`[{ collection, id }]`) entre o que ficou gravado e o que o servidor recusou. Vale depois
 * de `store.flush()`: em caso de recusa, o Store já adotou a versão do servidor.
 */
export function savedAndRefused(store, records) {
  const present = new Map();
  const isStored = ({ collection, id }) => {
    if (!present.has(collection)) present.set(collection, new Set((store.state?.[collection] || []).map(item => String(item?.id))));
    return present.get(collection).has(String(id));
  };
  const listed = (list, { collection, id }) => (Array.isArray(list) ? list : []).some(item => item?.collection === collection && String(item.id) === String(id));
  const { restoredRecords, releasedRecords } = store.lastFlush || {};
  const isSaved = record => !listed(restoredRecords, record) && (isStored(record) || listed(releasedRecords, record));
  return { saved: records.filter(isSaved), refused: records.filter(record => !isSaved(record)) };
}

/** “a”, “a e b”, “a, b e c”. */
const joinNames = items => (items.length > 1 ? `${items.slice(0, -1).join(', ')} e ${items.at(-1)}` : items.join(''));

const MAX_LISTED_COLUMNS = 12;

/** Colunas com dados que não vão para nenhum registro. Sem o aviso, um prazo em coluna de título desconhecido sumiria calado. */
export function unusedColumnsNotice(columns) {
  const names = (Array.isArray(columns) ? columns : []).map(String).filter(Boolean);
  if (!names.length) return '';
  const listed = names.slice(0, MAX_LISTED_COLUMNS).map(name => `“${name}”`).join(', ');
  const rest = names.length > MAX_LISTED_COLUMNS ? ` e mais ${names.length - MAX_LISTED_COLUMNS}` : '';
  return names.length === 1
    ? `A coluna ${listed} tem dados que não serão importados. Se precisar deles, use no título um nome do modelo e envie de novo.`
    : `${names.length} colunas têm dados que não serão importados: ${listed}${rest}. Se precisar deles, use nos títulos os nomes do modelo e envie de novo.`;
}

/** Coluna que o servidor já explicou, com outra orientação, não aparece de novo no aviso geral. */
const withoutAdvice = ({ unusedColumns, withheldColumns }) => (Array.isArray(unusedColumns) ? unusedColumns : [])
  .filter(name => !(Array.isArray(withheldColumns) ? withheldColumns : []).includes(name));

/** Sem nenhum registro não há o que confirmar: a revisão fica só com o motivo. */
const hasRecords = data => ['processes', 'contacts', 'tasks'].some(collection => data?.[collection]?.length > 0);

const REFUSED_REASON = 'seu acesso não permite gravar com os dados informados';

export function createImporterFeature({
  store,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  secureFetch = (...args) => windowRef?.KellerAuth?.secureFetch(...args),
  escapeHtml = defaultEscapeHtml,
  showToast = () => {},
  financeNotice = () => '',
  upsertProcess = () => {},
  upsertContact = () => {},
  upsertTask = () => {},
  // Conferências de Contatos: o documento que aparece com outro nome e os nomes que o envio traz com mais de um documento.
  contactDocumentNotice = () => '',
  contactAmbiguousNames = () => new Set(),
  onRenderAll = () => {},
  onSwitchView = () => {},
  presentation = null
} = {}) {
  let initialized = false;
  let importedSpreadsheetData = null;
  let importedBatch = null;
  let isCommitting = false;
  const byId = id => documentRef?.getElementById(id);

  const collectionSize = key => (Array.isArray(store?.state?.[key]) ? store.state[key].length : 0);

  const feature = {
    get data() { return importedSpreadsheetData; },
    set data(value) {
      importedSpreadsheetData = value || null;
      importedBatch = Array.isArray(value?.files)
        ? value.files.filter(entry => Array.isArray(entry?.processes) || Array.isArray(entry?.contacts) || Array.isArray(entry?.tasks))
        : null;
    },

    init() {
      if (initialized) return false;
      initialized = true;
      presentation?.init?.();
      const dropzone = byId('importerDropzone');
      const fileInput = byId('importerFileInput');
      if (!dropzone || !fileInput) return true;
      byId('btnSelectSpreadsheet')?.addEventListener('click', event => {
        event.stopPropagation();
        fileInput.click();
      });
      const deliverFiles = files => {
        if (!files.length) return;
        this.handleUpload(files.length === 1 ? files[0] : files);
      };
      dropzone.addEventListener('click', () => fileInput.click());
      dropzone.addEventListener('dragover', event => {
        event.preventDefault();
        dropzone.classList.add('drag-over');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
      dropzone.addEventListener('drop', event => {
        event.preventDefault();
        dropzone.classList.remove('drag-over');
        deliverFiles([...(event.dataTransfer?.files || [])]);
      });
      fileInput.addEventListener('change', event => {
        deliverFiles([...(event.target.files || [])]);
      });
      byId('importerCancelButton')?.addEventListener('click', () => this.cancel());
      byId('importerCommitButton')?.addEventListener('click', () => this.commit());
      return true;
    },

    async handleUpload(files) {
      const list = (Array.isArray(files) ? files : [files]).filter(Boolean);
      if (!list.length) return null;
      showToast(list.length > 1 ? `Analisando ${list.length} planilhas…` : 'Analisando estrutura da planilha…');
      const results = [];
      for (const file of list) {
        results.push(await this.parseFile(file));
      }
      const parsed = results.filter(result => result.ok);
      if (!parsed.length) {
        showToast(results[0]?.error || 'Falha ao processar arquivo.', 'error');
        return null;
      }
      const consolidated = results.length === 1 && parsed.length === 1 ? results[0] : this.consolidate(results);
      consolidated.notices = [...consolidated.notices, contactDocumentNotice(consolidated.contacts)].filter(Boolean);
      importedSpreadsheetData = consolidated;
      importedBatch = results.length === 1 && parsed.length === 1 ? null : results;
      this.renderPreview(consolidated);
      const failures = results.length - parsed.length;
      showToast(
        failures
          ? `Planilhas lidas: ${plural(consolidated.totalRows, 'linha', 'linhas')} em ${plural(parsed.length, 'arquivo', 'arquivos')}; ${plural(failures, 'arquivo', 'arquivos')} com falha.`
          : `Planilhas lidas: ${plural(consolidated.totalRows, 'linha', 'linhas')} em ${plural(parsed.length, 'arquivo', 'arquivos')}.`,
        failures ? 'warning' : 'success'
      );
      return consolidated;
    },

    async parseFile(file) {
      try {
        let payload;
        if (String(file.name || '').toLowerCase().endsWith('.csv')) {
          payload = { filename: file.name, content: typeof file.arrayBuffer === 'function' ? decodeCsv(new Uint8Array(await file.arrayBuffer())) : await file.text() };
        } else {
          const bytes = new Uint8Array(await file.arrayBuffer());
          let binary = '';
          for (const byte of bytes) binary += String.fromCharCode(byte);
          const encodeBase64 = windowRef?.btoa?.bind(windowRef) || globalThis.btoa;
          payload = { filename: file.name, base64: encodeBase64(binary) };
        }
        const response = await secureFetch('/api/import/spreadsheet', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (!response.ok) {
          const error = await response.json().catch(() => ({}));
          throw new Error(error.message || 'Não foi possível ler a planilha.');
        }
        const result = await response.json();
        const withFees = (Array.isArray(result.processes) ? result.processes : []).filter(process => process?.feeType || (process?.feePercentage ?? '') !== '').length;
        return {
          ok: true,
          filename: result.filename || file.name,
          totalRows: Number(result.totalRows) || 0,
          processes: Array.isArray(result.processes) ? result.processes : [],
          contacts: Array.isArray(result.contacts) ? result.contacts : [],
          tasks: Array.isArray(result.tasks) ? result.tasks : [],
          preview: Array.isArray(result.preview) ? result.preview : [],
          notices: [...(Array.isArray(result.notices) ? result.notices.map(String) : []), withFees ? financeNotice(withFees) : '', unusedColumnsNotice(withoutAdvice(result))].filter(Boolean)
        };
      } catch (error) {
        return {
          ok: false,
          filename: String(file.name || 'Arquivo'),
          error: error.message || 'Falha ao processar arquivo.',
          totalRows: 0,
          processes: [],
          contacts: [],
          tasks: [],
          preview: []
        };
      }
    },

    consolidate(results) {
      const preview = [];
      for (const result of results) {
        for (const row of result.preview) {
          if (preview.length >= MAX_PREVIEW_ROWS) break;
          preview.push({ Arquivo: result.filename, ...row });
        }
      }
      return {
        filename: `${results.length} arquivos`,
        totalRows: results.reduce((sum, result) => sum + result.totalRows, 0),
        processes: results.flatMap(result => result.processes),
        contacts: results.flatMap(result => result.contacts),
        tasks: results.flatMap(result => result.tasks),
        preview,
        notices: results.flatMap(result => (result.notices || []).map(notice => `${result.filename}: ${notice}`)),
        files: results.map(result => ({
          ok: result.ok,
          filename: result.filename,
          error: result.error || '',
          totalRows: result.totalRows,
          processes: result.processes.length,
          contacts: result.contacts.length,
          tasks: result.tasks.length
        }))
      };
    },

    renderPreview(data) {
      const card = byId('importerPreviewCard');
      if (!card) return false;
      card.classList.remove('hidden');
      const files = Array.isArray(data.files) ? data.files : null;
      if (byId('importerFileLabel')) byId('importerFileLabel').textContent = files ? `${files.length} arquivos analisados` : `Arquivo: ${data.filename || 'Planilha'}`;
      if (byId('importerSummaryTitle')) byId('importerSummaryTitle').textContent = `${plural(data.totalRows, 'linha identificada', 'linhas identificadas')}${files ? ` em ${files.length} arquivos` : ''}`;
      const badges = [];
      if (data.processes?.length) badges.push(`<span class="status-chip connected">${iconSvg('processes')} ${plural(data.processes.length, 'processo', 'processos')}</span>`);
      if (data.contacts?.length) badges.push(`<span class="status-chip planned">${iconSvg('contacts')} ${plural(data.contacts.length, 'contato', 'contatos')}</span>`);
      if (data.tasks?.length) badges.push(`<span class="status-chip warning">${iconSvg('tasks')} ${plural(data.tasks.length, 'tarefa ou prazo', 'tarefas ou prazos')}</span>`);
      if (byId('importerBadges')) byId('importerBadges').innerHTML = badges.join('');
      const fileList = byId('importerFileList');
      if (fileList) {
        if (files) {
          fileList.innerHTML = files.map(entry => `<div class="importer-file-item${entry.ok ? '' : ' is-error'}"><strong>${escapeHtml(entry.filename || 'Arquivo')}</strong><small>${entry.ok ? `${plural(entry.processes, 'processo', 'processos')} · ${plural(entry.contacts, 'contato', 'contatos')} · ${plural(entry.tasks, 'tarefa', 'tarefas')}` : `Falha: ${escapeHtml(entry.error || 'arquivo não processado')}`}</small></div>`).join('');
          fileList.classList.remove('hidden');
        } else {
          fileList.innerHTML = '';
          fileList.classList.add('hidden');
        }
      }
      this.renderNotices(data.notices);
      const commitBtn = byId('importerCommitButton');
      if (commitBtn) commitBtn.disabled = !hasRecords(data);
      const previewRows = data.preview || [];
      if (!previewRows.length) {
        presentation?.onPreview?.(data);
        return true;
      }
      const headers = [...new Set(previewRows.flatMap(row => Object.keys(row || {})))];
      if (byId('importerPreviewHead')) byId('importerPreviewHead').innerHTML = `<tr>${headers.map(header => `<th>${escapeHtml(header)}</th>`).join('')}</tr>`;
      if (byId('importerPreviewBody')) {
        byId('importerPreviewBody').innerHTML = previewRows.map(row => `<tr>${headers.map(header => {
          const val = row?.[header];
          const display = val === undefined || val === null || val === '' ? '—' : String(val);
          return `<td>${escapeHtml(display)}</td>`;
        }).join('')}</tr>`).join('');
      }
      presentation?.onPreview?.(data);
      card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      return true;
    },

    /** O que a pessoa precisa conferir fica na revisão, e não em uma mensagem que some. */
    renderNotices(notices, tone = 'warning') {
      const region = byId('importerNotices');
      if (!region) return false;
      const list = (Array.isArray(notices) ? notices : []).filter(Boolean);
      region.classList.toggle('hidden', !list.length);
      region.classList.toggle('is-danger', tone === 'danger');
      region.classList.toggle('is-warning', tone !== 'danger');
      region.innerHTML = list.map(notice => `<p>${escapeHtml(notice)}</p>`).join('');
      return true;
    },

    renderOutcomes(outcomes) {
      const fileList = byId('importerFileList');
      if (!fileList) return false;
      fileList.innerHTML = outcomes.map(outcome => {
        if (!outcome.ok) {
          return `<div class="importer-file-item is-error"><strong>${escapeHtml(outcome.filename || 'Arquivo')}</strong><small>Falha: ${escapeHtml(outcome.error || 'arquivo não processado')}</small></div>`;
        }
        const details = [
          `${plural(outcome.processes, 'processo', 'processos')}`,
          `${plural(outcome.contacts, 'contato', 'contatos')}`,
          `${plural(outcome.tasks, 'tarefa', 'tarefas')}`,
          outcome.merged ? `${plural(outcome.merged, 'conciliado', 'conciliados')}` : '',
          outcome.ignored ? `${plural(outcome.ignored, 'ignorado', 'ignorados')}` : '',
          outcome.refused ? `${plural(outcome.refused, 'não gravado', 'não gravados')}` : ''
        ].filter(Boolean).join(' · ');
        return `<div class="importer-file-item"><strong>${escapeHtml(outcome.filename || 'Arquivo')}</strong><small>${escapeHtml(details)}</small></div>`;
      }).join('');
      fileList.classList.remove('hidden');
      return true;
    },

    cancel() {
      this.reset();
      showToast('Importação descartada.');
      return true;
    },

    /** Limpa a revisão, sem dizer nada: serve ao descarte e à importação concluída. */
    reset() {
      importedSpreadsheetData = null;
      importedBatch = null;
      byId('importerPreviewCard')?.classList.add('hidden');
      const fileList = byId('importerFileList');
      if (fileList) {
        fileList.innerHTML = '';
        fileList.classList.add('hidden');
      }
      this.renderNotices([]);
      if (byId('importerFileInput')) byId('importerFileInput').value = '';
      presentation?.onCancel?.();
    },

    /** Aplica o arquivo ao Store e devolve o que foi pedido, um item por registro, para conferir depois da gravação. */
    applyFile(file, importedIds = new Set(), ambiguousNames = new Set()) {
      const records = [];
      let requested = 0;
      for (const [collection, upsert] of [['processes', upsertProcess], ['contacts', upsertContact], ['tasks', upsertTask]]) {
        const known = new Set((store.state?.[collection] || []).map(item => String(item?.id)));
        const seen = new Set();
        for (const item of file[collection] || []) {
          requested += 1;
          const result = collection === 'contacts' ? upsert(item, { importedIds, ambiguousNames }) : upsert(item);
          if (!result) continue;
          const id = String(result.id ?? item.id ?? '');
          if (collection === 'contacts' && id) importedIds.add(id);
          if (seen.has(id)) continue;
          seen.add(id);
          records.push({ collection, id, created: !known.has(id) });
        }
      }
      return { filename: file.filename, ok: true, error: '', requested, records };
    },

    /** Resultado de um arquivo depois da gravação: só conta como importado o que o servidor guardou. */
    outcomeOf({ filename, error, requested, records }) {
      const { saved, refused } = savedAndRefused(store, records);
      const count = collection => saved.filter(record => record.collection === collection).length;
      const created = saved.filter(record => record.created).length;
      return {
        filename, ok: true, error,
        processes: count('processes'), contacts: count('contacts'), tasks: count('tasks'),
        created, merged: saved.length - created, refused: refused.length,
        ignored: Math.max(0, requested - records.length)
      };
    },

    async commit() {
      if (isCommitting) return false;
      const data = importedSpreadsheetData;
      if (!data || !hasRecords(data)) return false;
      isCommitting = true;
      const commitBtn = byId('importerCommitButton');
      if (commitBtn) commitBtn.disabled = true;
      const stateSnapshot = JSON.parse(JSON.stringify(store.state));
      try {
        const batch = Array.isArray(importedBatch) && importedBatch.length ? importedBatch : null;
        const importedIds = new Set();
        const ambiguousNames = contactAmbiguousNames((batch || [data]).flatMap(file => file.contacts || []));
        const applied = (batch || [data]).map(file => (file.ok === false
          ? { filename: file.filename, ok: false, error: file.error }
          : this.applyFile(file, importedIds, ambiguousNames)));
        store.save();
        if (!await store.flush()) {
          store.state = stateSnapshot;
          showToast('Não foi possível salvar a importação no servidor. Tente novamente.', 'error');
          return false;
        }
        const outcomes = applied.map(file => (file.ok
          ? this.outcomeOf(file)
          : { filename: file.filename, ok: false, error: file.error, processes: 0, contacts: 0, tasks: 0, created: 0, merged: 0, ignored: 0, refused: 0 }));
        const failed = outcomes.filter(outcome => !outcome.ok).length;
        const sum = key => outcomes.reduce((total, outcome) => total + outcome[key], 0);
        // O mesmo registro pode vir em mais de um arquivo: o total conta cada um só uma vez.
        const everyRecord = [...new Map(applied.flatMap(file => file.records || []).map(record => [`${record.collection}|${record.id}`, record])).values()];
        const { saved, refused } = savedAndRefused(store, everyRecord);
        const total = (records, collection) => records.filter(record => record.collection === collection).length;
        const listOf = records => `${plural(total(records, 'processes'), 'processo', 'processos')}, ${plural(total(records, 'contacts'), 'contato', 'contatos')} e ${plural(total(records, 'tasks'), 'tarefa', 'tarefas')}`;
        const refusedList = records => joinNames([
          [total(records, 'processes'), 'processo', 'processos'], [total(records, 'contacts'), 'contato', 'contatos'], [total(records, 'tasks'), 'tarefa', 'tarefas']
        ].filter(([count]) => count > 0).map(entry => plural(...entry)));
        if (refused.length && !saved.length) {
          // Nada mudou no acervo: a revisão continua aberta, com o motivo, e a auditoria não registra importação.
          this.renderNotices([`Nada foi importado: ${REFUSED_REASON}. Fale com quem administra o escritório.`], 'danger');
          showToast('Nada foi importado. Confira o motivo na revisão.', 'error');
          onRenderAll();
          return false;
        }
        if (!saved.length) {
          this.renderNotices(['Nada foi importado: nenhum registro da planilha pôde ser aproveitado. Se os processos foram excluídos da carteira, use “Reativar descoberta” em Processos e importe de novo.'], 'danger');
          showToast('Nada foi importado. Confira o motivo na revisão.', 'error');
          onRenderAll();
          return false;
        }
        const [created, merged, ignored] = ['created', 'merged', 'ignored'].map(sum);
        const refusedText = refused.length ? `; ${plural(refused.length, 'registro não gravado', 'registros não gravados')} por falta de acesso` : '';
        const detail = batch
          ? `${listOf(saved)} importados de ${batch.length} arquivos`
            + `${failed ? `; ${plural(failed, 'arquivo', 'arquivos')} com falha` : ''}${refusedText}`
            + `${created || merged || ignored ? ` (${plural(created, 'novo', 'novos')}, ${plural(merged, 'conciliado', 'conciliados')}, ${plural(ignored, 'ignorado', 'ignorados')})` : ''}.`
          : `${listOf(saved)} importados${refusedText}.`;
        // Depois da resposta do servidor, para a auditoria dizer o que ficou gravado, e não o que foi pedido.
        store.audit('Importação de planilha concluída', detail);
        await store.flush();
        if (failed || refused.length) {
          if (batch) this.renderOutcomes(outcomes);
          if (refused.length) this.renderNotices([`Não foram gravados: ${refusedList(refused)}, porque ${REFUSED_REASON}. Confira o vínculo com o processo ou fale com quem administra o escritório.`]);
          showToast(`Importação concluída com pendências: ${listOf(saved)}${failed ? `; ${plural(failed, 'arquivo', 'arquivos')} com falha` : ''}${refusedText}.`, 'warning');
        } else {
          this.reset();
          showToast(`Importação concluída: ${listOf(saved)} importados!`, 'success');
        }
        onRenderAll();
        if (!failed && !refused.length) {
          if (total(saved, 'processes') > 0) onSwitchView('processes');
          else if (total(saved, 'contacts') > 0) onSwitchView('contacts');
        }
        return true;
      } finally {
        isCommitting = false;
        if (commitBtn?.isConnected) commitBtn.disabled = false;
      }
    }
  };

  return feature;
}
