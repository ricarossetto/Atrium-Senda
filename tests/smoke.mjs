import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { generateTotp } from '../lib/security.mjs';
import { freshTotp, startTestServer } from './helpers.mjs';

// O roteiro cobre Financeiro, honorários e Assistente: roda com o plano que os inclui.
const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ locale: 'pt-BR', viewport: { width: 1440, height: 900 } });
await page.addInitScript(() => localStorage.setItem('atrium:ui:mode', 'classic'));
const pageErrors = [];
const responseErrors = [];
page.on('pageerror', error => { console.error('PAGE ERROR:', error); pageErrors.push(error.message); });
page.on('console', msg => console.log('PAGE LOG:', msg.text()));
page.on('request', req => {
  if (req.url().includes('/api/state')) {
    console.log(`[REQ ${req.method()} /api/state]`);
  }
});
page.on('response', async response => {
  const pathname = new URL(response.url()).pathname;
  if (pathname.startsWith('/api/')) {
    console.log(`[RES ${response.status()} ${response.request().method()} ${pathname}]`);
  }
  if (response.status() >= 400) {
    const body = await response.text().catch(() => '');
    console.error(`[HTTP ${response.status()} ERROR] ${response.request().method()} ${pathname}: ${body}`);
    responseErrors.push(`${response.request().method()} ${pathname} → ${response.status()}: ${body}`);
  }
});

try {
  const response = await page.goto(server.baseUrl, { waitUntil: 'networkidle' });
  assert(response?.ok(), `A página respondeu com HTTP ${response?.status()}.`);
  await page.locator('#authSetupForm.active').waitFor();
  await page.locator('#authSetupForm [name="displayName"]').fill('Advogado Administrador');
  await page.locator('#authSetupForm [name="email"]').fill('administrador@example.test');
  await page.locator('#authSetupForm [name="username"]').fill('admin');
  await page.locator('#authSetupForm [name="password"]').fill('Senha-Forte-JurisFlow-2026!');
  await page.locator('#authSetupForm [name="confirmPassword"]').fill('Senha-Forte-JurisFlow-2026!');
  await page.locator('#authSetupNext').click();
  await page.locator('#authMonitoringStep:not([hidden])').waitFor();
  await page.locator('#authSetupForm [name="oab"]').fill('000400');
  await page.locator('#authSetupForm [name="oabUf"]').selectOption('RS');
  await page.locator('#authSetupForm [name="enableMonitoring"]').check();
  const setupResponsePromise = page.waitForResponse(result => result.url().endsWith('/api/auth/setup') && result.request().method() === 'POST');
  await page.locator('#authSetupForm button[type="submit"]').click();
  const setupPayload = await (await setupResponsePromise).json();
  await page.locator('#authTotpSetupForm.active').waitFor();
  const secret = (await page.locator('#authManualSecret').textContent()).trim();
  assert(secret.length >= 32, `Segredo TOTP inválido na interface (tamanho ${secret.length}).`);
  assert(secret === setupPayload.manualSecret, 'O segredo exibido não corresponde ao cadastro atual.');
  const generatedCode = await freshTotp(secret);
  assert(/^\d{6}$/.test(generatedCode), 'Geração TOTP instável no teste.');
  await page.locator('#authTotpSetupForm [name="code"]').fill(generatedCode);
  assert(await page.locator('#authTotpSetupForm [name="code"]').inputValue() === generatedCode, 'Código TOTP foi alterado no formulário.');
  const verifyRequestPromise = page.waitForRequest(result => result.url().endsWith('/api/auth/setup/verify') && result.method() === 'POST');
  await page.locator('#authTotpSetupForm button[type="submit"]').click();
  const verifyBody = (await verifyRequestPromise).postDataJSON();
  assert(verifyBody.code === generatedCode && verifyBody.setupToken === setupPayload.setupToken, 'A interface enviou dados de ativação diferentes dos exibidos.');
  try { await page.locator('#authRecoveryStep.active').waitFor({ timeout: 8_000 }); }
  catch { throw new Error(`Ativação 2FA falhou na interface: ${await page.locator('#authFeedback').textContent()}`); }
  assert((await page.locator('#authRecoveryCodes').textContent()).split('\n').length === 8, 'Códigos de recuperação ausentes.');
  await page.locator('#finishRecovery').click();
  await page.locator('#appShell:not(.hidden)').waitFor();
  await page.waitForFunction(() => Boolean(window.Atrium?.Store?.state?.settings));

  // Garante dispensa do tour guiado no teste
  await page.evaluate(() => {
    // O smoke legado exercita a compatibilidade interna; não existe seletor Classic no produto.
    document.documentElement.dataset.ui = 'classic';
    localStorage.setItem('jurisflow_tour_seen', 'true');
    localStorage.setItem('atrium_tour_seen', 'true');
    window.KellerCentral?.App.closeGuidedTour();
    const backdrop = document.getElementById('guidedTourBackdrop');
    if (backdrop) backdrop.classList.add('hidden');
    window.Atrium.App.renderAll();
  });
  // O tour abre depois da carga, em instante que varia: é fechado sempre que aparecer sobre a tela.
  const tourSkip = page.locator('#productTour [data-tour-skip]');
  await page.addLocatorHandler(tourSkip, () => tourSkip.click());

  const brandBox = await page.locator('.brand').boundingBox();
  assert(brandBox, 'Identidade visual do JurisFlow ausente.');
  const concurrentFlushes = await page.evaluate(() => Promise.all([
    window.KellerCentral.Store.flush(),
    window.KellerCentral.Store.flush(),
    window.KellerCentral.Store.flush()
  ]));
  assert(concurrentFlushes.every(Boolean), 'A fila de persistência não serializou gravações simultâneas.');

  // Teste de personalização do escritório
  await page.locator('.sidebar-office').click();
  await page.locator('#officeSetupBackdrop:not(.hidden)').waitFor();
  await page.locator('#officeInputName').fill('Banca Teste & Associados');
  await page.locator('#officeSetupForm button[type="submit"]').click();
  await page.locator('#officeSetupBackdrop').waitFor({ state: 'hidden' });
  assert(await page.locator('#sidebarOfficeName').textContent() === 'Banca Teste & Associados', 'Personalização do escritório falhou.');

  await page.evaluate(() => window.Atrium.App.switchView('contacts'));
  await page.locator('#view-contacts.active').waitFor();
  await page.locator('#newContactButton').click();
  await page.locator('[name="name"]').fill('Contato editável do teste');
  await page.locator('[name="document"]').fill('000.000.000-00');
  await page.locator('[name="profession"]').fill('Profissão inicial');
  await page.locator('#modalForm button[type="submit"]').click();
  const contactRow = page.locator('#contactTableBody tr', { hasText: 'Contato editável do teste' });
  await contactRow.waitFor(); await contactRow.click();
  await page.locator('[name="profession"]').fill('Profissão atualizada');
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#contactTableBody tr', { hasText: 'Profissão atualizada' }).waitFor();
  // Teste ordenação contatos
  await page.locator('#contactTable th[data-sort-field="name"]').click();
  assert(await page.locator('#contactTable th[data-sort-field="name"].sorted-desc').isVisible(), 'Ordenação decrescente de contatos por nome falhou.');
  await page.locator('#contactTable th[data-sort-field="registeredAt"]').click();
  assert(await page.locator('#contactTable th[data-sort-field="registeredAt"]').isVisible(), 'Coluna de data de cadastro em contatos falhou.');
  await capture('contacts');

  await page.evaluate(() => window.Atrium.App.switchView('configuration'));
  await page.locator('#view-configuration.active').waitFor();
  assert(await page.locator('#configurationTabs button').count() >= 10, 'Abas de configurações não foram renderizadas.');
  await page.locator('#newConfigurationButton').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'visible' });
  await page.locator('[name="name"]').fill('TAREFA EDITÁVEL DO TESTE');
  await page.locator('[name="points"]').fill('90');
  await page.locator('[name="phase"]').fill('Judicial');
  const createSavePromise = page.waitForResponse(r => r.url().endsWith('/api/state') && r.request().method() === 'POST' && r.status() === 200);
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  await createSavePromise;

  await page.waitForTimeout(100);
  const configRow = page.locator('#configurationList [data-config-index]', { hasText: 'TAREFA EDITÁVEL DO TESTE' });
  await configRow.waitFor({ state: 'visible' });
  await configRow.click();
  await page.locator('#modalBackdrop').waitFor({ state: 'visible' });
  await page.locator('#modalForm [name="points"]').waitFor({ state: 'visible' });
  await page.locator('#modalForm [name="points"]').fill('95');
  assert.equal(await page.locator('#modalForm [name="points"]').inputValue(), '95', 'Campo points não recebeu 95.');
  assert.equal(await page.locator('#modalForm [name="name"]').inputValue(), 'TAREFA EDITÁVEL DO TESTE', 'Campo name foi alterado indevidamente durante edição.');

  const editSavePromise = page.waitForResponse(r => r.url().endsWith('/api/state') && r.request().method() === 'POST' && r.status() === 200);
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  await editSavePromise;

  // Nível A: DOM / UI
  await page.locator('#configurationList [data-config-index]', { hasText: '95 pontos' }).waitFor({ state: 'visible' });

  // Nível B: STORE em memória
  const storePoints = await page.evaluate(() => {
    const item = window.KellerCentral?.Store?.state?.configuration?.taskDefinitions?.find(t => t.name === 'TAREFA EDITÁVEL DO TESTE');
    return item ? Number(item.points) : null;
  });
  assert.equal(storePoints, 95, 'Store em memória não contém 95 pontos.');

  // Nível C: BACKEND persistido (/api/state)
  const backendPoints = await page.evaluate(async () => {
    const res = await window.KellerAuth.secureFetch('/api/state', { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const json = await res.json();
    const item = json.state?.configuration?.taskDefinitions?.find(t => t.name === 'TAREFA EDITÁVEL DO TESTE');
    return item ? Number(item.points) : null;
  });
  assert.equal(backendPoints, 95, 'Backend /api/state não persistiu 95 pontos.');

  await page.locator('#configurationTabs [data-config-section="users"]').click();
  await page.locator('#configurationList [data-auth-user-id]', { hasText: 'Advogado Administrador' }).waitFor();
  assert(await page.locator('#configurationList [data-auth-user-id]').count() === 1, 'A aba Usuários não exibiu as contas reais de autenticação.');
  assert(await page.locator('#newConfigurationButton').isHidden(), 'A aba Usuários ainda oferece cadastro no catálogo fictício.');
  await capture('configuration');

  await page.evaluate(() => window.Atrium.App.switchView('integrations'));
  await page.locator('#view-integrations.active').waitFor();
  await page.locator('#certificateGuideButton').click();
  await page.locator('#judicialSetupBackdrop:not(.hidden)').waitFor();
  /* O assistente abre na aba de cobertura; credenciais e TOTP ficam na aba seguinte,
   * que estava oculta — o bloco abaixo dirige essa aba. Abrir a aba pelo caminho real
   * (clique) é o que o usuário faz, e é o que torna os controles visíveis. */
  await page.locator('#jcoTabCredentials').click();
  await page.locator('#jcoPanelCredentials:not([hidden])').waitFor();
  const certificatePassword = page.locator('#certificatePassphrase');
  assert(await certificatePassword.getAttribute('type') === 'password', 'Senha do certificado não iniciou oculta.');
  assert.equal(await page.locator('#certificatePassphrase + .password-toggle').count(), 0, 'Segredo A1 não deve oferecer alternância visual persistente.');
  assert.equal(await page.locator('#portalTotpSecret + .password-toggle').count(), 0, 'Segredo TOTP não deve oferecer alternância visual persistente.');
  assert(await page.locator('#portalCoverageList [data-portal-enabled]').count() === 23, 'O catálogo completo de portais judiciais não foi carregado no assistente.');
  assert(await page.locator('#portalCoverageList [data-portal-enabled]:checked').count() === 0, 'A cobertura autenticada deveria iniciar zerada.');
  assert(await page.locator('#portalCoverageList .portal-coverage-group').count() === 3, 'Os portais não foram organizados por Justiça Estadual, Trabalho e Federal.');
  await page.locator('#portalCoverageList').getByText('TJRS · eproc 1º grau', { exact: true }).waitFor();
  await page.locator('#portalCoverageList').getByText('TRT4 · PJe 2º grau', { exact: true }).waitFor();
  await page.locator('#portalCoverageList').getByText('TJSP · e-SAJ legado', { exact: true }).waitFor();
  await page.locator('#portalCoverageList').getByText('TRF6 · eproc 2º grau', { exact: true }).waitFor();
  const totpSecret = 'JBSWY3DPEHPK3PXP';
  await page.locator('#totpPortalSelect').selectOption('pje-tjmt-1g');
  await page.locator('#portalTotpSecret').fill(totpSecret);
  await page.locator('#portalTotpCode').fill(generateTotp(totpSecret));
  await page.locator('#portalTotpForm button[type="submit"]').click();
  await page.getByText('Código validado. Credencial pronta para este portal.', { exact: true }).waitFor();
  await page.locator('#portalCoverageList', { hasText: /2FA protegido|2FA vinculado e verificado/ }).waitFor();
  await capture('judicial-setup');
  await page.locator('#judicialSetupClose').click();

  await page.evaluate(() => window.Atrium.App.switchView('monitoring'));
  await page.locator('#view-monitoring.active').waitFor();
  assert(await page.locator('#primaryTermName').isVisible(), 'Termo principal ausente.');
  await page.locator('#primaryTermCard').click();
  await page.locator('#modalBackdrop:not(.hidden)').waitFor();
  await page.locator('#modalForm [name="name"]').fill('Advogada Monitorada Teste');
  await page.locator('#modalForm [name="oabNumber"]').fill('000000');
  await page.locator('#modalForm [name="oabUf"]').selectOption('RS');
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  assert(await page.locator('#primaryTermName').textContent() === 'Advogada Monitorada Teste', 'Edição de termo com OAB/UF falhou.');

  await page.evaluate(() => {
    window.Atrium.Store.state.processes = [{ id: 'smoke-process', number: '5000000-00.2026.4.04.0000', client: 'Cliente Sintético Smoke', opposingParty: 'Parte Contrária Sintética', court: 'TRF Sintético', stage: 'Inicial', monitoring: 'active', registeredAt: '2026-08-01' }];
    window.Atrium.Store.state.intimations = [{ id: 'smoke-intimation', processId: 'smoke-process', process: '5000000-00.2026.4.04.0000', client: 'Cliente Sintético Smoke', title: 'Decisão sintética para conferência', text: 'Decisão publicada para manifestação humana.', court: 'TRF Sintético', publishedAt: new Date().toISOString().slice(0, 10), unread: true, treatmentStatus: 'untreated' }];
    window.Atrium.App.renderAll();
  });

  // Teste 1: Classificador de Intimações e Estimador de Prazos
  await page.evaluate(() => window.Atrium.App.switchView('inbox'));
  await page.locator('#view-inbox.active').waitFor();
  const firstInboxReference = await page.locator('#inboxList .inbox-case-line').first().innerText();
  assert(firstInboxReference.includes('·') && /\d{7}-\d{2}/.test(firstInboxReference), 'A caixa de intimações não exibiu processo e partes na mesma linha.');
  assert(await page.locator('#inboxList .act-chip').count() > 0, 'As tags do classificador de atos não foram renderizadas na caixa de entrada.');

  // Teste: ordenação por data clicando no cabeçalho e por controle de atenção
  await page.locator('button[data-inbox-sort-col="date"]').click();
  assert(await page.locator('#inboxSortIconDate').textContent() !== '↕', 'Ordenação por data no cabeçalho falhou.');
  await page.locator('#inboxSortSelect').selectOption('priority-urgent');

  await page.locator('#inboxList button.inbox-row').first().click();
  await page.locator('#intimationDetail .act-chip').waitFor();
  await page.locator('#intimationDetail button[data-detail-action="task"]').click();
  await page.locator('#modalTitle', { hasText: 'Nova tarefa' }).waitFor();
  const taskDeadline = await page.locator('#modalForm [name="deadline"]').inputValue();
  assert(taskDeadline === '', 'O prazo da tarefa a partir da publicação deve iniciar vazio para escolha manual.');
  await page.locator('#modalForm [name="deadline"]').fill('2026-08-30');
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });

  // Teste 2: Timesheet e Apontamento de Horas no Kanban
  await page.evaluate(() => window.Atrium.App.switchView('kanban'));
  await page.locator('#newTaskButton').click();
  await page.locator('#modalBackdrop:not(.hidden)').waitFor();
  await page.locator('#modalForm [name="title"]').fill('Tarefa com timesheet');
  await page.locator('#modalForm [name="client"]').fill('Cliente de teste');
  await page.locator('#modalForm [name="deadline"]').fill('2026-08-20');
  await page.locator('#modalForm [name="addMinutes"]').fill('75');
  await page.locator('#modalForm [name="timeDescription"]').fill('Redação de petição');
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  await page.locator('#kanbanBoard h4', { hasText: 'Tarefa com timesheet' }).waitFor();
  await page.locator('#kanbanBoard .task-timelog', { hasText: '1h15m' }).waitFor();
  await capture('kanban-timesheet');

  // Teste 3: Módulo de Honorários nos Processos
  await page.evaluate(() => window.Atrium.App.switchView('processes'));
  await page.locator('#view-processes.active').waitFor();
  const processRow = page.locator('#processTableBody [data-process-id]').first();
  await processRow.waitFor();
  await processRow.click();
  await page.locator('#modalBackdrop:not(.hidden)').waitFor();
  await page.locator('[data-process-summary]', { hasText: 'Resumo rápido do processo' }).waitFor();
  assert(await page.locator('.process-summary-metrics > div').count() === 4, 'Resumo rápido não exibiu tarefas, intimações, tempo e próximo prazo.');
  await page.locator('#modalForm [name="stage"]').waitFor();
  await page.locator('#modalForm [name="stage"]').fill('ETAPA EDITADA NO SITE');
  await page.locator('#modalForm [name="feeType"]').selectOption('exito');
  await page.locator('#modalForm [name="feePercentage"]').fill('30');
  await page.locator('#modalForm [name="feeStatus"]').selectOption('em_dia');
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  await page.locator('#processTableBody [data-process-id]', { hasText: 'ETAPA EDITADA NO SITE' }).waitFor();
  await page.locator('#processTableBody .fee-chip', { hasText: '30% êxito' }).waitFor();
  // Teste ordenação de processos
  await page.locator('#processTable th[data-sort-field="client"]').click();
  assert(await page.locator('#processTable th[data-sort-field="client"].sorted-asc').isVisible(), 'Ordenação de processos por cliente falhou.');
  await page.locator('#processTable th[data-sort-field="registeredAt"]').click();
  assert(await page.locator('#processTable th[data-sort-field="registeredAt"]').isVisible(), 'Coluna de data de cadastro em processos falhou.');
  await capture('processes-fees');

  // Teste 4: Gerador de Minutas e Documentos Jurídicos
  await page.evaluate(() => window.portalApp.openDocumentGenerator());
  await page.locator('#docGeneratorBackdrop:not(.hidden)').waitFor();
  let previewText = await page.locator('#docGenPreviewText').inputValue();
  assert(previewText.includes('PROCURAÇÃO "AD JUDICIA ET EXTRA"'), 'Minuta de procuração não gerada.');
  assert(previewText.includes('OUTORGADO') && previewText.includes('OAB'), 'Dados do advogado ausentes na procuração.');
  assert(previewText.includes('Artigo 105'), 'Poderes especiais do Artigo 105 do CPC ausentes.');
  await page.locator('#docGenTypeSelect').selectOption('contrato_honorarios');
  previewText = await page.locator('#docGenPreviewText').inputValue();
  assert(previewText.includes('CONTRATO DE PRESTAÇÃO DE SERVIÇOS ADVOCATÍCIOS'), 'Minuta do contrato de honorários não gerada.');
  await page.locator('#docGenClose').click();
  await page.locator('#docGeneratorBackdrop').waitFor({ state: 'hidden' });

  // Teste 5: Agenda Interativa Clicável, Visualização por Dia e Detalhes
  await page.evaluate(() => window.Atrium.App.switchView('agenda'));
  await page.locator('#view-agenda.active').waitFor();
  assert(await page.locator('#miniCalendar .calendar-day').count() >= 28, 'Mini-calendário não foi renderizado.');
  const todayBtn = page.locator('#miniCalendar .calendar-day.today');
  await todayBtn.waitFor();
  await todayBtn.evaluate(button => button.click());
  await page.locator('#agendaDayEyebrow', { hasText: 'Atividades' }).waitFor();
  
  // Testar filtros da agenda
  await page.locator('#agendaFilterTabs button[data-agenda-filter="task"]').click();
  await page.locator('#agendaFilterTabs button[data-agenda-filter="all"]').click();
  await page.locator('#agendaAllUpcomingButton').click();
  await page.locator('#agendaDayEyebrow', { hasText: 'Agenda' }).waitFor();
  
  // Clicar em um item de intimação na agenda para abrir modal com detalhes
  const intimationAgendaItem = page.locator('#agendaList [data-agenda-activity-type="intimation"]').first();
  if (await intimationAgendaItem.isVisible()) {
    await intimationAgendaItem.click();
    await page.locator('#modalTitle', { hasText: 'Detalhes da intimação' }).waitFor();
    assert(await page.locator('#modalForm [name="actInfo"]').inputValue().then(v => v.length > 5), 'Detalhe do ato e prazo da intimação não preenchido.');
    await page.locator('#modalCancel').click();
    await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  }
  await capture('agenda-interactive');

  // Testar Tema Claro / Escuro
  const initialTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme') || 'dark');
  await page.locator('#themeToggleButton').click();
  const toggledTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme') || 'dark');
  assert.notEqual(toggledTheme, initialTheme, 'O tema não foi alternado.');
  await page.locator('#themeToggleButton').click();
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme') || 'dark'), initialTheme, 'O tema inicial não foi restaurado.');

  // Testar Visualização de Atendimentos / Leads
  await page.evaluate(() => window.Atrium.App.switchView('leads'));
  await page.locator('#view-leads.active').waitFor();

  // Testar Visualização de Financeiro
  await page.evaluate(() => window.Atrium.App.switchView('financial'));
  await page.locator('#view-financial.active').waitFor();

  // Testar Visualização de Documentos
  await page.evaluate(() => window.Atrium.App.switchView('documents'));
  await page.locator('#view-documents.active').waitFor();

  // Testar Área de Trabalho
  await page.evaluate(() => window.Atrium.App.switchView('dashboard'));
  await page.locator('#view-dashboard.active').waitFor();
  const focusTask = page.locator('#dashboardTaskList [data-dashboard-task-id]').first();
  await focusTask.waitFor();
  await focusTask.click();
  await page.locator('#modalTitle', { hasText: 'Editar tarefa' }).waitFor();
  await page.locator('#modalCancel').click();
  await capture('dashboard');
  await page.evaluate(() => window.Atrium.App.switchView('kanban'));
  await flushStore();
  await page.locator('#logoutButton').click();
  await page.locator('#authLoginForm.active').waitFor();
  await page.locator('#authLoginForm [name="username"]').fill('admin');
  await page.locator('#authLoginForm [name="password"]').fill('Senha-Forte-JurisFlow-2026!');
  await page.locator('#authLoginForm [name="code"]').fill(await freshTotp(secret));
  await page.locator('#authLoginForm button[type="submit"]').click();
  await page.locator('#view-kanban.active').waitFor();
  await flushStore();
  /* O logout deixa a URL em `/login`, que é oficial no frontend publicado (Cloudflare
   * Pages responde index.html para qualquer rota). O servidor Node dos testes tem
   * allowlist estática estrita (AGENTS §18) e só serve a entrada — recarregar `/login`
   * aqui mediria o servidor de arquivos, não a persistência. Recarrega-se a entrada. */
  await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.Atrium?.Store?.state?.settings));
  await page.locator('#view-dashboard.active').waitFor();
  await page.evaluate(() => {
    document.documentElement.dataset.ui = 'classic';
    window.Atrium.App.renderAll();
    window.Atrium.App.switchView('kanban');
  });
  /* Sincronização determinística: espera o estado e o DOM concordarem antes de exigir
   * visibilidade. `switchView` agenda a renderização, então esperar só o seletor pode
   * tocar num frame anterior ao render. */
  await page.waitForFunction(() => {
    const tarefas = window.Atrium?.Store?.state?.tasks || [];
    if (!tarefas.some(t => t.title === 'Tarefa com timesheet')) return false;
    return [...document.querySelectorAll('#kanbanBoard h4')].some(h => h.textContent.trim() === 'Tarefa com timesheet');
  });
  await page.locator('#kanbanBoard h4', { hasText: 'Tarefa com timesheet' }).waitFor();
  assert(pageErrors.length === 0, `Erro de página: ${pageErrors.join(' | ')}`);
  assert(responseErrors.length === 0, `Respostas HTTP inesperadas: ${responseErrors.join(' | ')}`);
  console.log('Smoke test aprovado: cadastro, 2FA, recuperação, login, persistência cifrada, painel, termo, Kanban, estimador de prazos, timesheet, honorários, minutas e logout.');
} finally {
  await browser.close();
  await server.stop();
}

async function capture(name) {
  if (!process.env.KELLER_VISUAL_QA_PATH) return;
  await mkdir(process.env.KELLER_VISUAL_QA_PATH, { recursive: true });
  await page.screenshot({ path: path.join(process.env.KELLER_VISUAL_QA_PATH, `${name}.png`), fullPage: true });
}
async function flushStore() {
  await page.evaluate(async () => {
    const store = window.KellerCentral?.Store;
    if (!store) return;
    if (store.saveTimer) await new Promise(resolve => setTimeout(resolve, 350));
    await store.flushPromise;
  });
}
