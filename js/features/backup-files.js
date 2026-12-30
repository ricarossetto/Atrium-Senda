import { reachServer } from '../core/api.js?v=3.6.1-r41b.1';
import { contar } from '../core/plural.js?v=3.5.0';

/** Cópias guardadas no servidor e arquivos sem registro no acervo, em Configurações. */
const FILES_URL = '/api/system/backup/files';
const ORPHANS_URL = '/api/system/backup/orphan-documents';
const VISIBLE_ROWS = 8;
const KIND_LABELS = {
  manual: 'Cópia manual',
  preventive: 'Cópia preventiva, feita antes de uma restauração',
  update: 'Cópia feita antes de uma atualização',
  import: 'Cópia feita antes de uma importação de planilha',
  recovery: 'Arquivo de recuperação'
};

function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const [amount, unit] = value < 1024 * 1024 ? [value / 1024, 'KB'] : [value / (1024 * 1024), 'MB'];
  return `${amount.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} ${unit}`;
}

function formatMoment(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'data não informada' : date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

export function createBackupFilesPanel({ store, byId, windowRef, fetchFn, secureFetch, withReauth, escapeHtml, iconSvg, showToast }) {
  let files = null;
  let orphans = null;
  /** Falha de cada leitura: uma não esconde o que a outra já trouxe. */
  let failures = {};
  let busy = false;
  let choosing = '';
  const expanded = new Set();

  const region = () => byId('backupFilesRegion');
  /** A linha de aviso já está na tela, vazia, antes do texto: leitor de tela não anuncia região criada junto com o conteúdo. */
  const announce = message => {
    const status = byId('backupFilesStatus');
    if (status) status.textContent = message;
  };
  // Uma alteração por vez: o segundo clique não repete o pedido.
  const disabled = () => (busy ? ' disabled' : '');

  async function read(url) {
    const response = await reachServer(fetchFn(url, { credentials: 'same-origin' }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      throw Object.assign(new Error(data.message || 'Não foi possível carregar as cópias guardadas.'), { denied: response.status === 403 && Boolean(data.message) });
    }
    return data;
  }

  function rows(group, items, render) {
    const shown = expanded.has(group) ? items : items.slice(0, VISIBLE_ROWS);
    const more = items.length > shown.length
      ? `<button type="button" class="button ghost" data-backup-action="expand" data-group="${group}">Mostrar todos os ${items.length} itens</button>`
      : '';
    return `<ul class="backup-files-list" id="backupList-${group}">${shown.map(render).join('')}</ul>${more}`;
  }

  function fileRow(file) {
    const moment = formatMoment(file.createdAt);
    return `<li>
      <div><strong>${escapeHtml(KIND_LABELS[file.kind] || 'Cópia')}</strong><span>${escapeHtml(moment)} · ${escapeHtml(formatSize(file.size))}${file.expires ? '' : ' · não entra no prazo de guarda'}</span></div>
      <div class="backup-files-actions"><button type="button" class="button ghost" data-backup-action="delete-file" data-id="${escapeHtml(file.id)}" aria-label="Excluir a cópia de ${escapeHtml(moment)}"${disabled()}>${iconSvg('delete')}Excluir</button></div>
    </li>`;
  }

  function ownerOptions() {
    const { processes = [], contacts = [] } = store?.state || {};
    const option = (type, item, label) => `<option value="${escapeHtml(`${type}:${item.id}`)}">${escapeHtml(label || 'Sem identificação')}</option>`;
    return `<option value="">Escolha um processo ou contato</option>
      <optgroup label="Processos">${processes.map(item => option('process', item, item.number || item.title)).join('')}</optgroup>
      <optgroup label="Contatos">${contacts.map(item => option('contact', item, item.name)).join('')}</optgroup>`;
  }

  function orphanRow(item) {
    const id = escapeHtml(item.checksum);
    const name = escapeHtml(item.name);
    const chooser = choosing === item.checksum
      ? `<div class="backup-files-owner">
          <label for="backupOrphanOwner">Vincular a</label>
          <select id="backupOrphanOwner"${disabled()}>${ownerOptions()}</select>
          <button type="button" class="button gold" data-backup-action="recover" data-id="${id}"${disabled()}>Vincular e recuperar</button>
          <button type="button" class="button ghost" data-backup-action="cancel-owner"${disabled()}>Cancelar</button>
        </div>`
      : '';
    return `<li>
      <div><strong>${name}</strong><span>${escapeHtml(formatSize(item.size))}${item.documentType ? ` · ${escapeHtml(item.documentType)}` : ''}</span>${item.note ? `<span>${escapeHtml(item.note)}</span>` : ''}</div>
      <div class="backup-files-actions">
        ${item.recoverable && !chooser ? `<button type="button" class="button ghost" data-backup-action="${item.needsOwner ? 'choose-owner' : 'recover'}" data-id="${id}" aria-label="Recuperar ${name}"${disabled()}>${iconSvg('sync')}Recuperar</button>` : ''}
        <button type="button" class="button ghost" data-backup-action="delete-orphan" data-id="${id}" aria-label="Excluir ${name}"${disabled()}>${iconSvg('delete')}Excluir</button>
      </div>${chooser}
    </li>`;
  }

  function filesHtml() {
    const { retention } = files;
    const options = retention.options.map(({ days }) =>
      `<option value="${days}"${days === retention.days ? ' selected' : ''}>${days ? `${days} dias` : 'Sem prazo'}</option>`).join('');
    return `
      <section class="backup-files-group" aria-labelledby="backupFilesTitle">
        <h5 id="backupFilesTitle" tabindex="-1">Cópias guardadas no servidor</h5>
        <p>Dados excluídos do acervo continuam nas cópias antigas até que elas saiam.</p>
        <div class="backup-files-retention">
          <label for="backupRetentionDays">Prazo de guarda</label>
          <select id="backupRetentionDays" aria-describedby="backupRetentionHelp"${disabled()}>${options}</select>
          <button type="button" class="button ghost" data-backup-action="save-retention"${disabled()}>Salvar prazo</button>
          <small id="backupRetentionHelp">Cópias mais antigas que o prazo são excluídas. As ${retention.keep} mais recentes sempre ficam.</small>
        </div>
        ${files.files.length
          ? `<p class="backup-files-total">${contar(files.files.length, 'arquivo', 'arquivos')} · ${formatSize(files.totalBytes)}</p>${rows('files', files.files, fileRow)}`
          : '<p class="backup-files-total">Nenhuma cópia guardada até agora.</p>'}
      </section>`;
  }

  function orphansHtml() {
    // Sem arquivo solto não há o que decidir: a seção não aparece.
    if (!orphans.documents.length) return '';
    return `
      <section class="backup-files-group" aria-labelledby="backupOrphansTitle">
        <h5 id="backupOrphansTitle">Arquivos sem registro no acervo</h5>
        <p>Estão no disco, mas nenhum documento do acervo aponta para eles. Isso acontece depois de restaurar uma cópia mais antiga.</p>
        ${orphans.warning ? `<p role="alert">${escapeHtml(orphans.warning)}</p>` : ''}
        <p class="backup-files-total">${contar(orphans.documents.length, 'arquivo', 'arquivos')} · ${formatSize(orphans.totalBytes)}</p>
        ${rows('orphans', orphans.documents, orphanRow)}
      </section>`;
  }

  function render() {
    const target = region();
    if (!target) return;
    const found = Object.values(failures).filter(Boolean);
    // Sem permissão não há o que tentar de novo: a tela só informa. As duas leituras têm a mesma
    // regra de acesso, e a recusa explica a tela melhor do que outra falha.
    const denied = found.find(failure => failure.denied);
    if (denied) {
      target.innerHTML = `<p>${escapeHtml(denied.message)}</p>`;
      return;
    }
    const messages = [...new Set(found.map(failure => failure.message))];
    const waiting = (!files && !failures.files) || (!orphans && !failures.orphans);
    target.innerHTML = [
      files ? filesHtml() : '',
      orphans ? orphansHtml() : '',
      ...messages.map(message => `<p class="backup-files-error" role="alert">${escapeHtml(message)}</p>`),
      messages.length ? `<button type="button" class="button ghost" data-backup-action="reload">${iconSvg('sync')}Tentar de novo</button>` : '',
      waiting ? `<p>${files ? 'Conferindo os arquivos sem registro…' : 'Carregando as cópias guardadas…'}</p>` : ''
    ].join('');
  }

  /** Cada leitura aparece assim que chega: a mais lenta não segura a outra. */
  async function load() {
    failures = {};
    const show = (name, url, keep) => read(url).then(data => keep(data), cause => {
      keep(null);
      failures[name] = cause;
    }).then(render);
    await Promise.all([
      show('files', FILES_URL, data => { files = data; }),
      show('orphans', ORPHANS_URL, data => { orphans = data; })
    ]);
    const denied = Object.values(failures).find(failure => failure.denied);
    announce(denied ? denied.message : [
      files ? `${contar(files.files.length, 'cópia guardada', 'cópias guardadas')} no servidor.` : '',
      orphans?.documents.length ? `${contar(orphans.documents.length, 'arquivo', 'arquivos')} sem registro no acervo.` : ''
    ].filter(Boolean).join(' '));
  }

  /** Envia a alteração e traz de volta o acervo, que muda no servidor junto com ela. */
  async function change(url, body) {
    if (busy) return false;
    busy = true;
    render();
    let done = false;
    try {
      // Com o acervo bloqueado, nada desta tela espera gravação.
      const blocked = ['RECOVERY_REQUIRED', 'FUTURE_SCHEMA_ERROR'].includes(store?.stateStatus);
      if (!blocked && await store?.flush?.() === false) throw new Error('As alterações locais ainda não foram salvas. Tente de novo em instantes.');
      const response = await reachServer(withReauth(stepUp => secureFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ...body, ...stepUp })
      })));
      if (response.reauthCancelled) {
        showToast('Operação cancelada. Nada foi alterado.', 'warning');
      } else {
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.message || 'Não foi possível concluir a operação.');
        done = true;
        choosing = '';
        showToast(data.message, 'success');
        await store?.load?.();
      }
    } catch (cause) {
      showToast(cause.message, 'error');
    }
    busy = false;
    await load();
    byId('backupFilesTitle')?.focus?.();
    return done;
  }

  const actions = {
    async reload() {
      failures = {};
      render();
      await load();
      byId('backupFilesTitle')?.focus?.();
    },
    expand({ group }) {
      expanded.add(group);
      render();
      // O botão sai da tela; o foco segue para o primeiro item que acabou de aparecer.
      region()?.querySelector?.(`#backupList-${group} > li:nth-child(${VISIBLE_ROWS + 1}) button`)?.focus?.();
    },
    'choose-owner'({ id }) { choosing = id; render(); byId('backupOrphanOwner')?.focus?.(); },
    'cancel-owner'() { choosing = ''; render(); },
    'save-retention'() {
      const retentionDays = Number(byId('backupRetentionDays')?.value);
      const expired = files.retention.options.find(option => option.days === retentionDays)?.expired || 0;
      if (expired && !windowRef.confirm(`Com este prazo, ${contar(expired, 'cópia antiga será excluída', 'cópias antigas serão excluídas')} agora. Esta ação não pode ser desfeita. Continuar?`)) return false;
      return change(`${FILES_URL}/retention`, { retentionDays, confirm: true });
    },
    'delete-file'({ id }) {
      const file = files.files.find(item => item.id === id);
      if (!file) return false;
      const warning = file.kind === 'recovery' ? ' Este arquivo pode ter registros que não estão no acervo.' : '';
      if (!windowRef.confirm(`Excluir definitivamente a cópia de ${formatMoment(file.createdAt)}?${warning} Esta ação não pode ser desfeita.`)) return false;
      return change(`${FILES_URL}/delete`, { file: id, confirm: true });
    },
    'delete-orphan'({ id }) {
      const item = orphans.documents.find(entry => entry.checksum === id);
      if (!item || !windowRef.confirm(`Excluir definitivamente “${item.name}”? Esta ação não pode ser desfeita.`)) return false;
      return change(`${ORPHANS_URL}/delete`, { checksum: id, confirm: true });
    },
    recover({ id }) {
      if (choosing !== id) return change(`${ORPHANS_URL}/recover`, { checksum: id });
      const [ownerType, ...rest] = String(byId('backupOrphanOwner')?.value || '').split(':');
      if (!ownerType) {
        showToast('Escolha a que processo ou contato o arquivo pertence.', 'warning');
        return false;
      }
      return change(`${ORPHANS_URL}/recover`, { checksum: id, ownerType, ownerId: rest.join(':') });
    }
  };

  return {
    mount() {
      const target = region();
      if (!target) return null;
      files = orphans = null;
      failures = {};
      choosing = '';
      expanded.clear();
      target.addEventListener('click', event => {
        const button = event.target.closest?.('[data-backup-action]');
        if (button && !button.disabled) void actions[button.dataset.backupAction]?.(button.dataset);
      });
      render();
      return load();
    },
    refresh: () => (region() ? load() : null),
    run: (action, data = {}) => actions[action]?.(data)
  };
}
