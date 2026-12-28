import './fixtures/omni-network.mjs';
import assert from 'node:assert/strict';
import { FEE_HINT_PAUSE } from '../js/features/processes.js';
import { prepareUiV2Page, startUiV2Session, switchUiV2View } from './ui_v2_helpers.mjs';

console.log('\nATRIUM — NAVEGAÇÃO CANÔNICA ENTRE MÓDULOS');
const session = await startUiV2Session();
try {
  const context = await session.createContext({ viewport: { width: 1440, height: 900 } });
  const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
  await page.evaluate(() => {
    const store = window.Atrium.Store;
    store.state.contacts = [{ id: 'nav-contact', name: 'Cliente Navegação Sintética', contactRole: 'cliente', city: 'Ijuí', state: 'RS' }];
    store.state.processes = [{ id: 'nav-process', contactId: 'nav-contact', number: '5000000-00.2026.4.04.0000', client: 'Cliente Navegação Sintética', court: 'TRF Sintético', feeType: 'fixo', feeAmount: 1200, feeStatus: 'pendente', notes: 'Contexto processual sintético', movements: [{ date: '2026-08-20', description: 'Movimento sintético preservado' }] }];
    store.state.tasks = [{ id: 'nav-task', processId: 'nav-process', process: '5000000-00.2026.4.04.0000', intimationId: 'nav-publication', title: 'Tarefa Navegação Sintética', status: 'todo', deadline: '2020-01-01', responsible: 'Equipe' }];
    store.state.intimations = [{ id: 'nav-publication', processId: 'nav-process', contactId: 'nav-contact', process: '5000000-00.2026.4.04.0000', client: 'Cliente Navegação Sintética', title: 'Publicação Navegação Sintética', text: 'Conteúdo sintético sem prazo inferido.', court: 'TRF Sintético', publishedAt: new Date().toLocaleDateString('sv-SE'), treatmentStatus: 'untreated', unread: true }];
    store.state.documents = [{ id: 'nav-document', name: 'Documento Navegação Sintética.pdf', ownerType: 'process', ownerId: 'nav-process', documentType: 'Petição', documentDate: '2026-09-01', size: 512, contentType: 'application/pdf' }];
    store.state.agenda = [{ id: 'nav-agenda', processId: 'nav-process', process: '5000000-00.2026.4.04.0000', title: 'Compromisso Navegação Sintética', date: '2026-09-10', time: '14:00' }];
    window.Atrium.App.renderAll();
  });

  await switchUiV2View(page, 'processes');
  await page.locator('[data-process-id="nav-process"]').click();
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();
  assert.equal(await page.locator('[data-process-client]').textContent(), 'Cliente Navegação Sintética');
  assert.equal(await page.locator('[data-process-task="nav-task"]').count(), 1);
  assert.equal(await page.locator('[data-process-publication="nav-publication"]').count(), 1);
  assert.equal(await page.locator('[data-process-document="nav-document"]').count(), 1);
  assert.equal(await page.locator('[data-process-agenda="nav-agenda"]').count(), 1);
  assert.match(await page.locator('#processInspectorContent').textContent(), /Contexto processual sintético/);

  await page.locator('[data-process-client]').click();
  await page.locator('#view-contacts.active').waitFor();
  assert.equal(await page.locator('#contactInspector.is-open').count(), 1);
  await page.locator('[data-contact-process="nav-process"]').click();
  await page.locator('#view-contacts.active').waitFor();
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();

  await page.locator('#processInspectorClose').click();
  await page.locator('[data-contact-inspector-close]').click();
  await switchUiV2View(page, 'processes');
  await page.locator('[data-process-id="nav-process"]').click();
  await page.locator('[data-process-task="nav-task"]').click();
  await page.locator('#modalBackdrop[data-modal-mode="task"]:not(.hidden)').waitFor();
  assert.equal(await page.locator('#field-title').inputValue(), 'Tarefa Navegação Sintética');
  await page.evaluate(() => window.Atrium.App.closeModal());
  await page.locator('[data-process-id="nav-process"]').click();
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();

  await page.locator('[data-process-timeline="document:nav-document"]').click();
  await page.locator('#view-documents.active').waitFor();
  assert.equal(await page.locator('[data-document-id="nav-document"]').evaluate(element => element.classList.contains('is-search-match')), true);
  await page.locator('[data-document-id="nav-document"] [data-document-action="owner"]').click();
  await page.locator('#view-processes.active').waitFor();
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();

  await page.locator('[data-process-financial]').click();
  await page.locator('#view-financial.active').waitFor();
  await page.locator('[data-financial-process-id="nav-process"]').first().click();
  await page.locator('#view-processes.active').waitFor();
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();

  await page.locator('#processInspectorMore').click();
  await page.locator('#processInspectorAssistant').click();
  await page.locator('#view-assistant.active').waitFor();
  assert.equal(await page.locator('#assistantContextSelect').inputValue(), 'process:nav-process');
  await switchUiV2View(page, 'processes');
  await page.locator('[data-process-id="nav-process"]').click();
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();

  await page.locator('[data-process-publication="nav-publication"]').click();
  await page.locator('#linkedPublicationReader[open]').waitFor();
  assert.equal(await page.locator('#view-processes.active').count(), 1);
  await page.locator('#linkedPublicationReader').getByRole('button', { name: 'Voltar' }).click();
  await page.locator('#linkedPublicationReader').waitFor({ state: 'detached' });
  await page.locator('#processInspectorClose').click();
  await switchUiV2View(page, 'inbox');
  await page.evaluate(() => window.Atrium.App.selectIntimation('nav-publication'));
  await page.locator('#view-inbox.active.publication-detail-open').waitFor();
  assert.equal(await page.locator('[data-open-process-id="nav-process"]').count(), 1);
  assert.equal(await page.locator('[data-open-contact-id="nav-contact"]').count(), 1);
  await page.locator('[data-open-task-id="nav-task"]').click();
  await page.locator('#modalBackdrop[data-modal-mode="task"]:not(.hidden)').waitFor();
  assert.equal(await page.locator('#field-title').inputValue(), 'Tarefa Navegação Sintética');
  await page.evaluate(() => window.Atrium.App.closeModal());

  await page.locator('[data-detail-action="assistant"]').click();
  await page.locator('#view-assistant.active').waitFor();
  assert.equal(await page.locator('#assistantContextSelect').inputValue(), 'intimation:nav-publication');
  await switchUiV2View(page, 'inbox');
  await page.evaluate(() => window.Atrium.App.selectIntimation('nav-publication'));
  await page.locator('#view-inbox.publication-detail-open').waitFor();

  // O texto de buscas anteriores não tira da lista o que a publicação abre, nem quando a tela é redesenhada.
  await page.evaluate(() => { for (const id of ['processSearch', 'contactSearch']) document.getElementById(id).value = 'busca anterior'; });
  await page.locator('[data-open-process-id="nav-process"]').click();
  await page.locator('#view-processes.active').waitFor();
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();
  assert.equal(await page.locator('#processInspectorTitle').textContent(), '5000000-00.2026.4.04.0000');
  await page.locator('#processInspectorClose').click();
  await page.evaluate(() => window.Atrium.App.renderAll());
  assert.deepEqual([await page.locator('#processSearch').inputValue(), await page.locator('#processTableBody [data-process-id="nav-process"]').count()], ['', 1]);

  await switchUiV2View(page, 'inbox');
  await page.evaluate(() => window.Atrium.App.selectIntimation('nav-publication'));
  await page.locator('#view-inbox.publication-detail-open').waitFor();
  await page.locator('[data-open-contact-id="nav-contact"]').click();
  await page.locator('#view-contacts.active').waitFor();
  assert.equal(await page.locator('#contactInspector.is-open').count(), 1);
  assert.deepEqual([await page.locator('#contactSearch').inputValue(), await page.locator('#contactsV2Workspace .contact-record[data-contact-id="nav-contact"]').count()], ['', 1]);
  assert.match(await page.locator('#contactInspector').textContent(), /Cliente Navegação Sintética/);
  await page.locator('[data-contact-assistant]').click();
  await page.locator('#view-assistant.active').waitFor();
  assert.equal(await page.locator('#assistantContextSelect').inputValue(), 'contact:nav-contact');
  await switchUiV2View(page, 'documents');
  await page.locator('[data-document-id="nav-document"] [data-document-action="assistant"]').click();
  await page.locator('#view-assistant.active').waitFor();
  assert.equal(await page.locator('#assistantContextSelect').inputValue(), 'document:nav-document');
  await switchUiV2View(page, 'contacts');
  await page.locator('[data-contact-id="nav-contact"]').click();
  await page.locator('[data-contact-inspector-close]').click();
  await switchUiV2View(page, 'dashboard');

  // O processo aberto pelo painel ou por uma tarefa limpa a busca anterior e continua na lista após o redesenho.
  await page.evaluate(() => {
    const store = window.Atrium.Store;
    store.state.processes.push(
      { id: 'qa-ana', number: '5000000-00.2026.8.21.0001', client: 'Ana Teste', feeType: 'exito', feePercentage: 30, feeAmount: 3000, feeStatus: 'pendente' },
      { id: 'qa-bia', number: '5000000-00.2026.8.21.0002', client: 'Bia Teste', feeStatus: 'pendente' }
    );
    window.Atrium.App.renderAll();
  });
  await switchUiV2View(page, 'processes');
  await page.locator('#processSearch').fill('Bia');
  await page.waitForFunction(() => document.querySelectorAll('#processTableBody [data-process-id]').length === 1 && document.querySelector('#processTableBody [data-process-id="qa-bia"]'));
  assert.deepEqual([await page.locator('#processSearch').inputValue(), await page.locator('#processTableBody [data-process-id="qa-ana"]').count()], ['Bia', 0]);
  await page.evaluate(() => window.Atrium.App.openProcess('qa-ana'));
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();
  assert.equal(await page.locator('#processInspectorTitle').textContent(), '5000000-00.2026.8.21.0001');
  assert.equal(await page.locator('#processSearch').inputValue(), '');
  await page.evaluate(() => window.Atrium.App.renderAll());
  assert.deepEqual([await page.locator('#processSearch').inputValue(), await page.locator('#processTableBody [data-process-id="qa-ana"]').count()], ['', 1]);
  // A busca global continua preenchendo o campo de propósito ao escolher um processo.
  await page.evaluate(() => window.Atrium.App.handleGlobalSearchSelection({ target: 'process', id: 'qa-ana' }));
  await page.waitForFunction(() => document.querySelector('#processSearch').value === '5000000-00.2026.8.21.0001');
  await page.locator('#processInspectorBackdrop:not(.hidden)').waitFor();
  await page.locator('#processInspectorClose').click();
  await page.evaluate(() => { document.getElementById('processSearch').value = ''; window.Atrium.App.renderAll(); });

  // Fechar o formulário do processo descarta o aviso que ainda esperava a pausa da digitação.
  await page.evaluate(() => window.Atrium.App.openProcessModal(window.Atrium.Store.state.processes.find(item => item.id === 'qa-ana')));
  await page.locator('#modalBackdrop[data-modal-mode="process"]:not(.hidden) #modalForm').waitFor();
  await page.evaluate(() => {
    const field = document.getElementById('field-requisitionAmount');
    field.value = '500';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const pendingHint = () => page.locator('[data-requisition-prevails]').evaluate(node => [node.textContent, node.dataset.state || '']);
  assert.deepEqual(await pendingHint(), ['', '']);
  await page.evaluate(() => window.Atrium.App.closeModal());
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  await page.waitForTimeout(FEE_HINT_PAUSE + 250);
  assert.deepEqual(await pendingHint(), ['', ''], 'o aviso pendente não pode ser escrito depois de fechar o formulário');
  await switchUiV2View(page, 'dashboard');

  await page.locator('[data-activity-key="task:nav-task"] [data-activity-open]').click();
  await page.locator('#modalBackdrop[data-modal-mode="task"]:not(.hidden)').waitFor();
  assert.equal(await page.locator('#field-title').inputValue(), 'Tarefa Navegação Sintética');
  await page.evaluate(() => window.Atrium.App.closeModal());

  await page.locator('#notificationButton').click();
  await page.locator('#notificationPanel:not(.hidden)').waitFor();
  assert.equal(await page.locator('[data-notification-target="intimation"][data-notification-id="nav-publication"]').count(), 1);
  assert.equal(await page.locator('[data-notification-target="task"][data-notification-id="nav-task"]').count(), 1);
  await page.locator('[data-notification-target="task"][data-notification-id="nav-task"]').click();
  await page.locator('#view-kanban.active').waitFor();
  await page.locator('#modalBackdrop:not(.hidden) #modalForm').waitFor();
  assert.equal(await page.locator('#field-title').inputValue(), 'Tarefa Navegação Sintética');

  assert.deepEqual(pageErrors, []);
  await context.close();
} finally {
  await session.stop();
}

console.log('✓ Processo, Publicação, Contato, Tarefa e Notificação abrem a entidade oficial exata.');
