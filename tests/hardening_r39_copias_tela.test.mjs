/** R39A-P3-01 e R39A-P2-04 na tela: cópias guardadas, prazo e arquivos sem registro. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createBackupFilesPanel } from '../js/features/backup-files.js';

const NOW = '2026-12-20T13:00:00.000Z';
const file = (index, extra = {}) => ({ id: `backups/copia-${index}`, name: `copia-${index}`, kind: 'manual', expires: true, size: 2048, createdAt: NOW, ...extra });
const listing = (files, days = 0, expired = 0) => ({
  ok: true, files, totalBytes: files.reduce((sum, item) => sum + item.size, 0),
  retention: { days, keep: 3, options: [0, 30, 90].map(value => ({ days: value, expired: value === 30 ? expired : 0 })) }
});

function screen({ files = listing([]), orphans = { ok: true, documents: [], totalBytes: 0 }, confirm = true, reply, flush = true } = {}) {
  const context = { requests: [], confirms: [], toasts: [], loads: 0, values: {}, responses: { files, orphans } };
  const region = { innerHTML: '', addEventListener(type, handler) { context.click = handler; }, querySelector: () => null };
  const status = { textContent: '' };
  context.status = () => status.textContent;
  const response = (ok, body) => ({ ok, status: body?.status ?? (ok ? 200 : 500), json: async () => body });
  context.panel = createBackupFilesPanel({
    store: { state: { processes: [{ id: 'p:1', number: '<b>1</b>' }], contacts: [{ id: 'c1', name: 'Cliente Teste' }] }, flush: async () => flush, load: async () => { context.loads += 1; } },
    byId: id => (id === 'backupFilesRegion' ? region : id === 'backupFilesStatus' ? status : id in context.values ? { value: context.values[id] } : null),
    windowRef: { confirm: message => { context.confirms.push(message); return confirm; } },
    fetchFn: async url => { const body = context.responses[url.endsWith('/files') ? 'files' : 'orphans']; if (body instanceof Error) throw body; return response(body.ok, body); },
    secureFetch: async (url, options) => { context.requests.push({ url, body: JSON.parse(options.body) }); return reply ? reply() : response(true, { ok: true, message: 'Feito.' }); },
    withReauth: exec => exec({}),
    escapeHtml: value => String(value ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])),
    iconSvg: () => '', showToast: (message, type) => context.toasts.push({ message, type })
  });
  context.html = () => region.innerHTML;
  return context;
}

test('a lista mostra tipo, data e tamanho, abre em partes e escapa o conteúdo', async () => {
  const tela = screen({
    files: listing([...Array.from({ length: 9 }, (_, index) => file(index)), file('r', { kind: 'recovery', expires: false })]),
    orphans: { ok: true, totalBytes: 10, documents: [{ checksum: 'a1', name: '<img src=x onerror=alert(1)>', size: 10, recoverable: true, needsOwner: false }] }
  });
  await tela.panel.mount();
  assert.equal((tela.html().match(/data-backup-action="delete-file"/g) || []).length, 8);
  assert.match(tela.html(), /Mostrar todos os 10 itens/);
  assert.match(tela.html(), /10 arquivos · 20 KB/);
  tela.panel.run('expand', { group: 'files' });
  assert.equal((tela.html().match(/data-backup-action="delete-file"/g) || []).length, 10);
  assert.match(tela.html(), /Arquivo de recuperação.*não entra no prazo de guarda/s);
  assert.doesNotMatch(tela.html(), /<img/);
  assert.match(tela.html(), /&lt;img/);
});

test('excluir pede confirmação, envia só o item escolhido e recarrega o acervo', async () => {
  const recusa = screen({ files: listing([file(1)]), confirm: false });
  await recusa.panel.mount();
  await recusa.panel.run('delete-file', { id: 'backups/copia-1' });
  assert.equal(recusa.requests.length, 0);

  const tela = screen({ files: listing([file(1), file(2, { kind: 'recovery', expires: false })]) });
  await tela.panel.mount();
  assert.equal(await tela.panel.run('delete-file', { id: 'backups/copia-2' }), true);
  assert.match(tela.confirms[0], /pode ter registros que não estão no acervo/);
  assert.deepEqual(tela.requests, [{ url: '/api/system/backup/files/delete', body: { file: 'backups/copia-2', confirm: true } }]);
  assert.equal(tela.loads, 1);
  assert.equal(await tela.panel.run('delete-file', { id: 'inexistente' }), false);
});

test('clique repetido não envia duas vezes, e reautenticação cancelada não vira sucesso', async () => {
  let liberar;
  const espera = new Promise(resolve => { liberar = resolve; });
  const tela = screen({ files: listing([file(1)]), reply: async () => { await espera; return { reauthCancelled: true }; } });
  await tela.panel.mount();
  const primeiro = tela.panel.run('delete-file', { id: 'backups/copia-1' });
  assert.match(tela.html(), /data-backup-action="delete-file"[^>]* disabled/);
  assert.equal(await tela.panel.run('delete-file', { id: 'backups/copia-1' }), false);
  liberar();
  assert.equal(await primeiro, false);
  assert.equal(tela.requests.length, 1);
  assert.deepEqual(tela.toasts, [{ message: 'Operação cancelada. Nada foi alterado.', type: 'warning' }]);
  assert.equal(tela.loads, 0);
  assert.doesNotMatch(tela.html(), / disabled/);

  const pendente = screen({ files: listing([file(1)]), flush: false });
  await pendente.panel.mount();
  assert.equal(await pendente.panel.run('delete-file', { id: 'backups/copia-1' }), false);
  assert.equal(pendente.requests.length, 0, 'alteração local não salva não pode ser perdida no recarregamento');
});

test('o prazo avisa quantas cópias saem antes de gravar', async () => {
  const tela = screen({ files: listing([file(1)], 0, 2) });
  await tela.panel.mount();
  tela.values.backupRetentionDays = '30';
  await tela.panel.run('save-retention');
  assert.match(tela.confirms[0], /2 cópias antigas serão excluídas/);
  tela.values.backupRetentionDays = '90';
  await tela.panel.run('save-retention');
  assert.equal(tela.confirms.length, 1, 'sem exclusão imediata, não há o que confirmar');
  assert.deepEqual(tela.requests.map(item => item.body), [{ retentionDays: 30, confirm: true }, { retentionDays: 90, confirm: true }]);
});

test('arquivo sem registro: recupera direto ou pede o vínculo', async () => {
  const tela = screen({ orphans: { ok: true, totalBytes: 3, documents: [
    { checksum: 'a', name: 'contrato.pdf', size: 1, recoverable: true, needsOwner: false },
    { checksum: 'b', name: 'Arquivo sem identificação', size: 1, recoverable: true, needsOwner: true },
    { checksum: 'c', name: 'Texto extraído de laudo.pdf', size: 1, recoverable: false, needsOwner: false }
  ] } });
  await tela.panel.mount();
  assert.equal((tela.html().match(/>Recuperar</g) || []).length, 2);
  await tela.panel.run('recover', { id: 'a' });
  tela.panel.run('choose-owner', { id: 'b' });
  assert.match(tela.html(), /<option value="process:p:1">&lt;b&gt;1/);
  tela.values.backupOrphanOwner = '';
  assert.equal(tela.panel.run('recover', { id: 'b' }), false);
  tela.values.backupOrphanOwner = 'process:p:1';
  await tela.panel.run('recover', { id: 'b' });
  assert.deepEqual(tela.requests.map(item => item.body), [{ checksum: 'a' }, { checksum: 'b', ownerType: 'process', ownerId: 'p:1' }]);
});

test('falha ao carregar aparece com a causa e a opção de tentar de novo', async () => {
  for (const [causa, mensagem] of [
    [new TypeError('Failed to fetch'), /role="alert">Sem conexão com o ATRIUM\. Confira sua internet e tente de novo\.</],
    [{ ok: false, status: 500, message: 'Não foi possível ler a pasta de cópias.' }, /role="alert">Não foi possível ler a pasta de cópias\.</],
    [{ ok: false, status: 401, message: 'Sua sessão expirou.' }, /role="alert">Sua sessão expirou\.</],
    // Recusa sem explicação do ATRIUM pode ser de um intermediário na rede: continua como falha.
    [{ ok: false, status: 403 }, /role="alert">Não foi possível carregar as cópias guardadas\.</]
  ]) {
    const tela = screen({ files: causa });
    await tela.panel.mount();
    assert.match(tela.html(), mensagem);
    assert.match(tela.html(), /class="backup-files-error".*data-backup-action="reload">Tentar de novo</);
    tela.responses.files = listing([]);
    await tela.panel.run('reload');
    assert.match(tela.html(), /Nenhuma cópia guardada até agora/);
    assert.doesNotMatch(tela.html(), /sem registro no acervo/, 'sem arquivo solto, a seção não aparece');
  }
});

test('R39F-F-04: quem não tem permissão vê a informação, sem cor de erro e sem "Tentar de novo"', async () => {
  const recusa = message => ({ ok: false, status: 403, message });
  const files = recusa('Apenas o administrador principal pode ver e excluir <b>cópias</b> de segurança.');
  const orphans = recusa('Apenas o administrador principal pode ver e tratar arquivos sem registro.');
  // A recusa vale mais do que uma falha de rede na outra leitura.
  for (const respostas of [{ files, orphans }, { files, orphans: new TypeError('Failed to fetch') }]) {
    const tela = screen(respostas);
    await tela.panel.mount();
    assert.equal(tela.html(), '<p>Apenas o administrador principal pode ver e excluir &lt;b&gt;cópias&lt;/b&gt; de segurança.</p>');
    assert.match(tela.status(), /^Apenas o administrador principal/, 'o aviso sai pela linha que já estava na tela');
  }

  // Quem perde a permissão com a tela aberta deixa de ver a lista.
  const tela = screen({ files: listing([file(1)]) });
  await tela.panel.mount();
  assert.match(tela.html(), /data-backup-action="delete-file"/);
  Object.assign(tela.responses, { files, orphans });
  await tela.panel.refresh();
  assert.doesNotMatch(tela.html(), /data-backup-action/);
});

test('documento sem arquivo não oferece ação que dependa do conteúdo', async () => {
  const source = await readFile(new URL('../js/features/documents.js', import.meta.url), 'utf8');
  assert.match(source, /const hasContent = !document\.contentUnavailableAt/);
  for (const action of ['preview', 'download']) assert.match(source, new RegExp(`\\$\\{hasContent \\? '<button[^']*data-document-action="${action}"`));
  assert.match(source, /hasContent && canConvertDocumentToPdf/);
  assert.match(source, /Arquivo indisponível\./);
  const portal = await readFile(new URL('../js/portal.js', import.meta.url), 'utf8');
  assert.match(portal, /createSystemAdminFeature\(\{[^]*?\n {6}createBackupFilesPanel\n/, 'o painel precisa chegar à tela de cópias');
});
