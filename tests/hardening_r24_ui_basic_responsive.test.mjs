import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { generateTotp } from '../lib/security.mjs';
import { CURRENT_SCHEMA_VERSION, runStateMigrations, validateAppState } from '../lib/state-migrations.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const SYNTH_USER = 'master.r24b';
const SYNTH_PASS = 'Synthetic-R24B-Password-2026!';

const ALL_19_VIEWS = [
  'dashboard', 'processes', 'inbox', 'kanban', 'agenda', 'contacts', 'leads',
  'financial', 'calculations', 'documents', 'reports', 'assistant', 'prompts',
  'monitoring', 'integrations', 'configuration', 'importer', 'audit', 'links'
];

const TINY_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82
]).toString('base64');

const TINY_PDF_BASE64 = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n').toString('base64');

function rectsIntersect(a, b, tolerance = 1) {
  if (!a || !b) return false;
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlapX > tolerance && overlapY > tolerance;
}

async function setupMasterAndSeed(baseUrl) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username: SYNTH_USER,
    displayName: 'Advogada Teste R24B',
    email: 'master-r24b@example.test',
    workspaceName: 'Escritório Sintético R24B',
    password: SYNTH_PASS
  });
  assert.equal(setupRes.status, 200, 'setup inicial deve responder 200');
  const setup = await setupRes.json();

  const step = Math.floor(Date.now() / 30000);
  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret, step - 1)
  });
  assert.equal(verifyRes.status, 200, 'setup/verify deve responder 200');
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken };

  const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  assert.equal(stateRes.status, 200);
  const envelope = await stateRes.json();
  const state = envelope.state && typeof envelope.state === 'object' ? envelope.state : {};
  const nowIso = new Date().toISOString();

  state.settings = {
    ...(state.settings || {}),
    officeName: 'Escritório Sintético R24B',
    officeSlogan: 'Sociedade Sintética de Teste',
    productTourCompleted: true,
    productTourDismissed: true,
    onboardingCompleted: true
  };
  state.contacts = [
    {
      id: 'ct-r24b-01',
      name: 'Cliente Teste R24B',
      contactRole: 'cliente',
      email: 'cliente-r24b@example.test',
      mobile: '(51) 90000-0024',
      createdAt: nowIso
    }
  ];
  state.processes = [
    {
      id: 'proc-r24b-01',
      number: '5000001-24.2026.8.21.0001',
      client: 'Cliente Teste R24B',
      court: 'TJRS',
      actionType: 'Ação Sintética Ordinária',
      status: 'Ativo',
      responsible: 'Advogada Teste R24B',
      requisitionAmount: 18500,
      requisitionStatus: 'requisitado',
      feePercentage: 30,
      feeAmount: 5550,
      feeType: 'exito',
      feeStatus: 'pendente',
      expenses: [{ id: 'exp-r24b-01', description: 'Custas sintéticas', amount: 420, date: '2026-10-05' }],
      receipts: [{ id: 'rec-r24b-01', description: 'Honorários iniciais', amount: 2500, date: '2026-10-10' }],
      createdAt: nowIso,
      updatedAt: nowIso
    },
    {
      id: 'proc-r24b-02',
      number: '5000002-24.2026.8.21.0001',
      client: 'Associação Sintética de Categoria Longa',
      court: 'TRF4',
      actionType: 'Ação Previdenciária Sintética',
      status: 'Ativo',
      responsible: 'Advogada Teste R24B',
      feeType: 'fixo',
      feeAmount: 4200,
      feeStatus: 'pendente',
      createdAt: nowIso,
      updatedAt: nowIso
    }
  ];
  state.intimations = [
    {
      id: 'pub-r24b-01',
      title: 'Intimação sintética para manifestação sobre cálculos',
      process: '5000001-24.2026.8.21.0001',
      court: 'TJRS · 1ª Vara Cível Sintética',
      source: 'DJEN / CNJ',
      publishedAt: nowIso,
      unread: true,
      treatmentStatus: 'untreated',
      text: 'Fica a parte autora intimada para manifestação sintética no prazo legal.'
    },
    {
      id: 'pub-r24b-02',
      title: 'Despacho sintético de saneamento e organização do processo',
      process: '5000002-24.2026.8.21.0001',
      court: 'TRF4 · 2ª Vara Federal Sintética',
      source: 'DJEN / CNJ',
      publishedAt: nowIso,
      unread: true,
      treatmentStatus: 'in_review',
      text: 'Intimem-se as partes para especificação sintética de provas.'
    }
  ];
  state.leads = Array.from({ length: 8 }, (_, index) => ({
    id: `lead-r24b-0${index + 1}`,
    client: `Prospecto Sintético ${index + 1}`,
    serviceType: `Consultoria Jurídica Sintética ${index + 1}`,
    status: ['novo', 'em_analise', 'proposta', 'fechado', 'declinado'][index % 5],
    origin: 'Indicação de Cliente',
    estimatedFee: 3000 + index * 500,
    responsible: 'Advogada Teste R24B',
    registeredAt: `2026-10-0${(index % 9) + 1}`
  }));
  state.configuration = {
    ...(state.configuration || {}),
    taskDefinitions: [
      { id: 'td-r24b-01', name: '1º CONTATO COM O LEAD SINTÉTICO', type: 'administrativo', defaultPriority: 'media' },
      { id: 'td-r24b-02', name: 'ABERTURA DE DILIGÊNCIA DOCUMENTAL SINTÉTICA', type: 'prazo', defaultPriority: 'alta' },
      { id: 'td-r24b-03', name: 'CONFERÊNCIA DE CÁLCULOS E LIQUIDAÇÃO SINTÉTICA', type: 'prazo', defaultPriority: 'urgente' },
      { id: 'td-r24b-04', name: 'PREPARAÇÃO DE AUDIÊNCIA DE INSTRUÇÃO SINTÉTICA', type: 'audiencia', defaultPriority: 'alta' }
    ]
  };

  const saveRes = await postJson(`${baseUrl}/api/state`, {
    state,
    revision: envelope.revision
  }, headers);
  assert.equal(saveRes.status, 200, 'seed de estado sintético deve responder 200');
  const saved = await saveRes.json();

  return { cookie, headers, secret: setup.manualSecret, revision: saved.revision, state };
}

test('Rodada 24B (Backend) — R24A-P1-01 (leads legado vs inválido) e R24A-P2-05 (bloqueio de upload SVG/HTML)', async () => {
  const tmpDataDir = await mkdtemp(path.join('/tmp', 'senda-r24b-api-'));
  const server = await startTestServer({
    dataDirectory: tmpDataDir,
    preserveDataDirectory: true,
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1'
    }
  });

  try {
    const auth = await setupMasterAndSeed(server.baseUrl);

    // -------------------------------------------------------------------------
    // 1. R24A-P1-01: normalização não destrutiva de status legado vs rejeição de malformado
    // -------------------------------------------------------------------------
    const migrated = runStateMigrations({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      leads: [
        { id: 'lead-legacy-01', client: 'Cliente Legado Sintético', status: 'status_historico', estimatedFee: 0, registeredAt: '2026-08-26' }
      ]
    });
    assert.equal(migrated.state.leads[0].status, 'novo', 'status legado deve ser normalizado para novo');
    assert.equal(migrated.state.leads[0].legacyStatus, 'status_historico', 'status histórico deve ser preservado em legacyStatus');
    assert.doesNotThrow(() => validateAppState(migrated.state, CURRENT_SCHEMA_VERSION));

    const currentStateRes = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: auth.cookie } });
    const currentEnv = await currentStateRes.json();

    const migratedState = structuredClone(currentEnv.state);
    migratedState.leads.push(migrated.state.leads[0]);
    const okMigratedRes = await postJson(`${server.baseUrl}/api/state`, {
      state: migratedState,
      revision: currentEnv.revision ?? auth.revision
    }, auth.headers);
    const okMigratedBody = await okMigratedRes.json().catch(() => ({}));
    assert.equal(okMigratedRes.status, 200, `lead normalizado deve ser aceito em POST /api/state (${JSON.stringify(okMigratedBody)})`);
    let revision = okMigratedBody.revision;

    const invalidLeadCases = [
      { label: 'status desconhecido direto', lead: { id: 'l-bad-1', client: 'Teste', status: 'estagio_inexistente' } },
      { label: 'status numérico', lead: { id: 'l-bad-2', client: 'Teste', status: 123 } },
      { label: 'estimatedFee negativo', lead: { id: 'l-bad-3', client: 'Teste', status: 'novo', estimatedFee: -50 } },
      { label: 'client null', lead: { id: 'l-bad-4', client: null, status: 'novo' } }
    ];
    for (const item of invalidLeadCases) {
      const badState = structuredClone(currentEnv.state);
      badState.leads = [item.lead];
      const badRes = await postJson(`${server.baseUrl}/api/state`, {
        state: badState,
        revision
      }, auth.headers);
      assert.equal(badRes.status, 400, `POST /api/state deve rejeitar lead inválido (${item.label})`);
    }

    // -------------------------------------------------------------------------
    // 2. R24A-P2-05: POST /api/documents bloqueia formatos ativos de navegador
    // -------------------------------------------------------------------------
    const blockedUploads = [
      { originalName: 'malicioso.svg', mime: 'image/svg+xml', content: '<svg onload="alert(1)"><script>alert(1)</script></svg>' },
      { originalName: 'compactado.svgz', mime: 'application/octet-stream', content: '<svg></svg>' },
      { originalName: 'pagina.html', mime: 'text/html', content: '<!doctype html><script>alert(1)</script>' },
      { originalName: 'pagina.htm', mime: 'application/octet-stream', content: '<html><body>x</body></html>' },
      { originalName: 'documento.xhtml', mime: 'application/xhtml+xml', content: '<html xmlns="http://www.w3.org/1999/xhtml"/>' },
      { originalName: 'disfarce.txt', mime: 'text/html', content: '<html>disfarce</html>' }
    ];
    for (const item of blockedUploads) {
      const res = await postJson(`${server.baseUrl}/api/documents`, {
        revision,
        ownerType: 'process',
        ownerId: 'proc-r24b-01',
        originalName: item.originalName,
        mime: item.mime,
        documentType: 'peticao',
        documentDate: '2026-10-15',
        contentBase64: Buffer.from(item.content).toString('base64')
      }, auth.headers);
      assert.equal(res.status, 415, `Upload ativo (${item.originalName} / ${item.mime}) deve ser bloqueado com 415`);
    }

    const allowedUploads = [
      { originalName: 'peticao-r24b.pdf', mime: 'application/pdf', contentBase64: TINY_PDF_BASE64 },
      { originalName: 'comprovante-r24b.png', mime: 'image/png', contentBase64: TINY_PNG_BASE64 },
      { originalName: 'anotacao-r24b.txt', mime: 'text/plain', contentBase64: Buffer.from('Anotação jurídica sintética R24B.').toString('base64') }
    ];
    for (const item of allowedUploads) {
      const res = await postJson(`${server.baseUrl}/api/documents`, {
        revision,
        ownerType: 'process',
        ownerId: 'proc-r24b-01',
        originalName: item.originalName,
        mime: item.mime,
        documentType: 'documento',
        documentDate: '2026-10-15',
        contentBase64: item.contentBase64
      }, auth.headers);
      assert.equal(res.status, 201, `Upload seguro (${item.originalName}) deve retornar 201`);
      const payload = await res.json();
      revision = payload.revision;
    }
  } finally {
    await server.stop().catch(() => {});
    await rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Rodada 24B (Chromium Isolado — Senda Basic + Responsividade) — R24A-P2-01..03, R24A-P1-02 e R24A-P3-01..02', async () => {
  const tmpDataDir = await mkdtemp(path.join('/tmp', 'senda-r24b-ui-'));
  const server = await startTestServer({
    dataDirectory: tmpDataDir,
    preserveDataDirectory: true,
    env: {
      NODE_ENV: 'production',
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '',
      ATRIUM_TEST_MODE: ''
    }
  });
  let browser = null;

  try {
    const auth = await setupMasterAndSeed(server.baseUrl);

    // -------------------------------------------------------------------------
    // Confirmação autoritativa do modo Senda Basic real no servidor
    // -------------------------------------------------------------------------
    const authStatus = await (await fetch(`${server.baseUrl}/api/auth/status`, { headers: { Cookie: auth.cookie } })).json();
    assert.equal(authStatus.workspace?.plan, 'basic', 'servidor deve operar em Senda Basic real');
    const aiStatus = await (await fetch(`${server.baseUrl}/api/ai/status`, { headers: { Cookie: auth.cookie } })).json();
    assert.equal(aiStatus.planIncluded, false, '/api/ai/status deve informar planIncluded: false em Basic');
    const directProviders = await fetch(`${server.baseUrl}/api/ai/providers`, { headers: { Cookie: auth.cookie } });
    assert.equal(directProviders.status, 402, 'gate autoritativo 402 do servidor deve permanecer intacto');

    // -------------------------------------------------------------------------
    // 3. 1 único Chromium isolado para R24A-P2-01, P2-02, P1-02, P2-03, P3-01 e P3-02
    // -------------------------------------------------------------------------
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const http402Urls = [];
    const consoleErrors = [];
    const pageErrors = [];

    page.on('response', response => {
      if (response.status() === 402) {
        http402Urls.push(`${response.request().method()} ${new URL(response.url()).pathname}`);
      }
    });
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', error => {
      pageErrors.push(String(error?.message || error));
    });

    await context.addCookies([{
      name: auth.cookie.split('=')[0],
      value: auth.cookie.split('=').slice(1).join('='),
      url: server.baseUrl
    }]);

    await page.goto(server.baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('#appShell:not(.hidden)', { timeout: 20_000 });
    await page.waitForFunction(() => window.Atrium?.Store?.stateStatus === 'READY', { timeout: 20_000 });
    await page.evaluate(() => {
      window.Atrium?.App?.markProductTourDone?.();
      document.getElementById('productTour')?.remove();
      document.getElementById('appShell')?.removeAttribute('inert');
    });

    // Navega pelas 19 views em Senda Basic
    for (const view of ALL_19_VIEWS) {
      await page.evaluate(target => window.Atrium.App.switchView(target), view);
      await page.waitForTimeout(80);
    }

    // Abre detalhe de publicação (#view-inbox)
    await page.evaluate(() => window.Atrium.App.switchView('inbox'));
    await page.locator('#inboxList .publication-record-open').first().click();
    await page.waitForTimeout(250);

    // Abre Configurações → Escritório (office)
    await page.evaluate(() => window.Atrium.App.switchView('configuration'));
    await page.locator('#configurationTabs button[data-config-section="office"]').click();
    await page.waitForTimeout(300);

    // Abre modal de chave do Assistente IA (#view-assistant) — R24A-P2-01 & R24A-P2-02
    await page.evaluate(() => window.Atrium.App.switchView('assistant'));
    await page.locator('#btnOpenGeminiKeyModal').click();
    await page.locator('#geminiKeyBackdrop:not(.hidden)').waitFor();
    await page.waitForTimeout(250);

    const assistantModalState = await page.evaluate(() => ({
      chip: document.getElementById('aiKeyStatusChip')?.textContent?.trim() || '',
      selectText: document.getElementById('aiProviderSelect')?.textContent?.trim() || '',
      selectDisabled: Boolean(document.getElementById('aiProviderSelect')?.disabled),
      feedbackVisible: !document.getElementById('aiProviderFeedback')?.classList.contains('hidden'),
      feedbackText: document.getElementById('aiProviderFeedbackText')?.textContent?.trim() || '',
      retryHidden: Boolean(document.getElementById('btnRetryAiProviders')?.classList.contains('hidden')),
      jevStatus: document.getElementById('decisionKeyStatus')?.textContent?.trim() || ''
    }));

    assert.match(assistantModalState.chip, /Senda Pro/i, 'chip deve informar disponibilidade no Senda Pro');
    assert.match(assistantModalState.selectText, /Senda Pro/i, 'seletor deve informar plano Senda Pro');
    assert.doesNotMatch(assistantModalState.selectText, /Provedores indisponíveis/i);
    assert.equal(assistantModalState.selectDisabled, true);
    assert.equal(assistantModalState.feedbackVisible, true);
    assert.match(assistantModalState.feedbackText, /Senda Pro/i);
    assert.match(assistantModalState.feedbackText, /Configurações/i);
    assert.equal(assistantModalState.retryHidden, true, 'botão Tentar novamente deve ficar oculto em Basic');
    assert.match(assistantModalState.jevStatus, /Senda Pro/i);

    // Fecha modal do assistente
    await page.keyboard.press('Escape');
    await page.locator('#geminiKeyBackdrop.hidden').waitFor();

    assert.deepEqual(http402Urls, [], `Esperava 0 HTTP 402 automáticos em Senda Basic, obteve: ${http402Urls.join(', ')}`);
    assert.deepEqual(consoleErrors, [], `Esperava 0 console.error em Senda Basic, obteve: ${consoleErrors.join(' | ')}`);
    assert.deepEqual(pageErrors, [], `Esperava 0 pageerror, obteve: ${pageErrors.join(' | ')}`);

    // Helper para alternar tema
    const setTheme = async theme => {
      await page.evaluate(next => {
        document.documentElement.dataset.theme = next;
      }, theme);
      await page.waitForTimeout(50);
    };

    // -------------------------------------------------------------------------
    // 4. R24A-P1-02: #configurationList em 390×844 e 360×800 (Claro e Escuro)
    // -------------------------------------------------------------------------
    await page.evaluate(() => window.Atrium.App.switchView('configuration'));
    await page.locator('#configurationTabs button[data-config-section="taskDefinitions"]').click();
    await page.locator('#configurationList .configuration-row').first().waitFor();

    for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 800 }]) {
      await page.setViewportSize(vp);
      for (const theme of ['light', 'dark']) {
        await setTheme(theme);
        const rows = await page.evaluate(() => {
          const list = document.getElementById('configurationList');
          if (list) list.scrollTop = 0;
          list?.scrollIntoView({ block: 'start' });
          const items = [...document.querySelectorAll('#configurationList > .configuration-row')];
          return items.map((row, index) => {
            const open = row.querySelector('.config-row-open')?.getBoundingClientRect();
            const del = row.querySelector('.btn-delete-config-row')?.getBoundingClientRect();
            const box = row.getBoundingClientRect();
            return {
              index,
              box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height },
              open: open ? { left: open.left, top: open.top, right: open.right, bottom: open.bottom, width: open.width, height: open.height } : null,
              del: del ? { left: del.left, top: del.top, right: del.right, bottom: del.bottom, width: del.width, height: del.height } : null
            };
          });
        });
        assert.ok(rows.length >= 3, 'precisa de ao menos 3 linhas de configuração');
        for (let i = 0; i < rows.length; i += 1) {
          assert.equal(rectsIntersect(rows[i].open, rows[i].del), false, `R24A-P1-02 ${vp.width}x${vp.height}/${theme}: Editar e Excluir da linha ${i} se sobrepõem`);
          if (i + 1 < rows.length) {
            assert.equal(rectsIntersect(rows[i].del, rows[i + 1].open), false, `R24A-P1-02 ${vp.width}x${vp.height}/${theme}: Excluir[${i}] sobrepõe Editar[${i + 1}]`);
            assert.equal(rectsIntersect(rows[i].box, rows[i + 1].box), false, `R24A-P1-02 ${vp.width}x${vp.height}/${theme}: linha ${i} sobrepõe linha ${i + 1}`);
          }
        }
      }
    }

    // -------------------------------------------------------------------------
    // 5. R24A-P2-03: .lead-v2-record × .lead-pagination em 1280×720 e 1024×768
    // -------------------------------------------------------------------------
    await page.evaluate(() => window.Atrium.App.switchView('leads'));
    await page.locator('#leadsV2Workspace .lead-v2-record').first().waitFor();

    for (const vp of [{ width: 1280, height: 720 }, { width: 1024, height: 768 }]) {
      await page.setViewportSize(vp);
      for (const theme of ['light', 'dark']) {
        await setTheme(theme);
        const leadGeom = await page.evaluate(() => {
          const list = document.querySelector('#leadsV2Workspace .lead-v2-record-list');
          if (list) list.scrollTop = list.scrollHeight;
          const pagination = document.querySelector('#leadsV2Workspace .lead-pagination');
          pagination?.scrollIntoView({ block: 'nearest' });
          const pagRect = pagination?.getBoundingClientRect();
          const records = [...document.querySelectorAll('#leadsV2Workspace .lead-v2-record')];
          const lastRect = records.at(-1)?.getBoundingClientRect();
          const listRect = list?.getBoundingClientRect();
          return {
            pagRect: pagRect ? { left: pagRect.left, top: pagRect.top, right: pagRect.right, bottom: pagRect.bottom, width: pagRect.width, height: pagRect.height } : null,
            lastRect: lastRect ? { left: lastRect.left, top: lastRect.top, right: lastRect.right, bottom: lastRect.bottom, width: lastRect.width, height: lastRect.height } : null,
            listBottom: listRect ? listRect.bottom : null
          };
        });
        assert.ok(leadGeom.pagRect && leadGeom.lastRect, 'paginação e último atendimento devem estar visíveis');
        assert.equal(
          rectsIntersect(leadGeom.lastRect, leadGeom.pagRect),
          false,
          `R24A-P2-03 ${vp.width}x${vp.height}/${theme}: último .lead-v2-record (${JSON.stringify(leadGeom.lastRect)}) sobrepõe .lead-pagination (${JSON.stringify(leadGeom.pagRect)})`
        );
      }
    }

    // -------------------------------------------------------------------------
    // 6. R24A-P3-01: .financial-chart-details em 360×800 (Claro e Escuro)
    // -------------------------------------------------------------------------
    await page.setViewportSize({ width: 360, height: 800 });
    await page.evaluate(() => {
      const today = new Date().toISOString().slice(0, 10);
      window.Atrium.Store.state.processes = [
        {
          id: 'proc-r24b-chart-01',
          number: '5000001-24.2026.8.21.0001',
          client: 'Cliente Teste R24B',
          court: 'TJRS',
          requisitionAmount: 18500,
          requisitionStatus: 'requisitado',
          feePercentage: 30,
          feeAmount: 5550,
          feeType: 'exito',
          feeStatus: 'pendente',
          expenses: [{ id: 'exp-r24b-01', description: 'Custas sintéticas', amount: 420, date: today }],
          receipts: [{ id: 'rec-r24b-01', description: 'Honorários iniciais', amount: 2500, date: today }]
        },
        {
          id: 'proc-r24b-chart-02',
          number: '5000002-24.2026.8.21.0001',
          client: 'Associação Sintética',
          court: 'TRF4',
          feeType: 'fixo',
          feeAmount: 4200,
          feeStatus: 'pendente'
        }
      ];
      window.Atrium.App.renderAll();
      window.Atrium.App.switchView('financial');
    });
    await page.locator('.financial-chart-details').first().waitFor();

    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      const chartGeom = await page.evaluate(() => {
        const detailsList = [...document.querySelectorAll('.financial-chart-details')];
        detailsList.forEach(el => { el.open = true; });
        const tables = detailsList.map(el => {
          const wrap = el.querySelector('.financial-chart-table-wrap');
          const table = el.querySelector('table');
          const wRect = wrap?.getBoundingClientRect();
          const tRect = table?.getBoundingClientRect();
          return {
            wrapRight: wRect ? Math.round(wRect.right) : null,
            tableRight: tRect ? Math.round(tRect.right) : null
          };
        });
        return {
          docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
          tables
        };
      });
      assert.equal(chartGeom.docOverflow, 0, `R24A-P3-01 360x800/${theme}: docOverflow deve ser 0`);
      assert.ok(chartGeom.tables.length >= 1, 'ao menos uma tabela de gráfico financeiro deve existir');
      for (const item of chartGeom.tables) {
        assert.ok(item.wrapRight <= 360, `R24A-P3-01 360x800/${theme}: wrapper estourou viewport (${item.wrapRight} > 360)`);
        assert.ok(item.tableRight <= 360, `R24A-P3-01 360x800/${theme}: tabela estourou viewport (${item.tableRight} > 360)`);
      }
    }

    // -------------------------------------------------------------------------
    // 7. R24A-P3-02: .publication-row-quick × .publication-record-open
    // -------------------------------------------------------------------------
    await page.evaluate(() => window.Atrium.App.switchView('inbox'));
    await page.locator('#inboxList .publication-row-quick').first().waitFor();

    for (const vp of [
      { width: 1440, height: 900 },
      { width: 1280, height: 720 },
      { width: 390, height: 844 },
      { width: 360, height: 800 }
    ]) {
      await page.setViewportSize(vp);
      for (const theme of ['light', 'dark']) {
        await setTheme(theme);
        const pubRows = await page.evaluate(() => {
          return [...document.querySelectorAll('#inboxList .publication-record-shell')].map((shell, index) => {
            const open = shell.querySelector('.publication-record-open')?.getBoundingClientRect();
            const quick = shell.querySelector('.publication-row-quick')?.getBoundingClientRect();
            return {
              index,
              open: open ? { left: open.left, top: open.top, right: open.right, bottom: open.bottom, width: open.width, height: open.height } : null,
              quick: quick ? { left: quick.left, top: quick.top, right: quick.right, bottom: quick.bottom, width: quick.width, height: quick.height } : null
            };
          });
        });
        assert.ok(pubRows.length >= 1, 'ao menos uma publicação deve ser renderizada');
        for (const row of pubRows) {
          if (!row.quick) continue;
          assert.equal(
            rectsIntersect(row.open, row.quick),
            false,
            `R24A-P3-02 ${vp.width}x${vp.height}/${theme}: .publication-row-quick sobrepõe .publication-record-open na linha ${row.index}`
          );
        }
      }
    }

    assert.deepEqual(pageErrors, [], 'zero pageerror ao final de toda a suíte R24B');
  } finally {
    if (browser) await browser.close().catch(() => {});
    await server.stop().catch(() => {});
    await rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
  }
});
