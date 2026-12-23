import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

const ADMIN_PASS = 'Senha-R28B-Admin-2026!';
const MEMBER_PASS = 'Senha-R28B-Member-2026!';

// Preload sintético de séries BCB/SGS com última competência publicada em 2025-12
// para validar R28A-P3-01 de forma 100% determinística e independente de rede externa.
const SGS_MOCK_PRELOAD = `
const originalFetch = globalThis.fetch;
function buildMonthlyRows(startYear, endYear, endMonth, valueStr) {
  const rows = [];
  for (let y = startYear; y <= endYear; y++) {
    const maxM = y === endYear ? endMonth : 12;
    for (let m = 1; m <= maxM; m++) {
      rows.push({ data: '01/' + String(m).padStart(2, '0') + '/' + y, valor: valueStr });
    }
  }
  return rows;
}
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  if (/api\\.bcb\\.gov\\.br\\/dados\\/serie\\/bcdata\\.sgs\\.(\\d+)\\/dados/.test(url)) {
    const rows = buildMonthlyRows(2020, 2025, 12, '0.45');
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  return originalFetch(input, init);
};
`;

async function setupMaster(baseUrl) {
  let res = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'master_r28',
    displayName: 'Advogada Teste Titular',
    email: 'master.r28@example.test',
    password: ADMIN_PASS,
    workspaceName: 'Escritório Teste R28'
  });
  const setup = await res.json();
  assert.equal(res.status, 200, JSON.stringify(setup));
  res = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return {
    id: verified.user.id,
    workspaceId: verified.user.workspaceId,
    username: 'master_r28',
    password: ADMIN_PASS,
    officeRoleId: verified.user.officeRoleId || 'office_principal',
    manualSecret: setup.manualSecret,
    cookie,
    csrf: verified.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken }
  };
}

async function createMember(baseUrl, master, { username, displayName, email, officeRoleId }) {
  let res = await postJson(`${baseUrl}/api/auth/register`, {
    username,
    displayName,
    email,
    password: MEMBER_PASS,
    officeRoleId
  }, master.headers);
  const reg = await res.json();
  assert.equal(res.status, 200, JSON.stringify(reg));
  res = await postJson(`${baseUrl}/api/auth/register/verify`, {
    setupToken: reg.setupToken,
    skipMfa: true
  });
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  res = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } });
  const member = (await res.json()).users.find(u => u.username === username);
  assert.ok(member?.id, `membro ${username} deve existir`);
  res = await postJson(`${baseUrl}/api/auth/users/manage`, {
    userId: member.id,
    status: 'active',
    password: master.password,
    code: await freshTotp(master.manualSecret)
  }, master.headers);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  res = await postJson(`${baseUrl}/api/auth/login`, { username, password: MEMBER_PASS });
  const logged = await res.json();
  assert.equal(res.status, 200, JSON.stringify(logged));
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return {
    id: logged.user.id,
    username,
    password: MEMBER_PASS,
    officeRoleId,
    cookie,
    csrf: logged.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': logged.csrfToken }
  };
}

async function patchAccessMode(baseUrl, master, accessMode) {
  const res = await fetch(`${baseUrl}/api/office`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Cookie: master.cookie,
      'X-CSRF-Token': master.csrf
    },
    body: JSON.stringify({ accessMode })
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function getState(baseUrl, user) {
  const res = await fetch(`${baseUrl}/api/state`, {
    headers: { Cookie: user.cookie, Accept: 'application/json' }
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function saveState(baseUrl, user, state, revision) {
  const res = await postJson(`${baseUrl}/api/state`, {
    state,
    revision
  }, user.headers);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function uploadPdfDocument(baseUrl, user, { name, ownerType = 'process', ownerId = 'proc-off-1' }) {
  const current = await getState(baseUrl, user);
  const pdfBase64 = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8').toString('base64');
  const res = await postJson(`${baseUrl}/api/documents`, {
    name,
    mimeType: 'application/pdf',
    contentBase64: pdfBase64,
    ownerType,
    ownerId,
    documentType: 'Petição',
    documentDate: '2026-01-15',
    revision: current.revision
  }, user.headers);
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  return body.document;
}

async function openAuthenticatedPage(browser, baseUrl, user) {
  const [cookieName, ...rest] = user.cookie.split('=');
  const cookieValue = rest.join('=');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const parsedUrl = new URL(baseUrl);
  await context.addCookies([{
    name: cookieName,
    value: cookieValue,
    domain: parsedUrl.hostname,
    path: '/',
    httpOnly: true,
    sameSite: 'Lax'
  }]);
  const page = await context.newPage();
  const http403s = [];
  const consoleErrors = [];
  const pageErrors = [];
  page.on('response', response => {
    if (response.status() === 403) {
      http403s.push(`${response.request().method()} ${new URL(response.url()).pathname}`);
    }
  });
  page.on('console', msg => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (/net::ERR_NETWORK_CHANGED/.test(text)) return;
      consoleErrors.push(text);
    }
  });
  page.on('pageerror', err => {
    pageErrors.push(String(err?.message || err));
  });
  await page.addInitScript(() => {
    localStorage.setItem('atrium:ui:mode', 'v2');
    localStorage.setItem('atrium_tour_completed', 'true');
  });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(
    window.AtriumAuth?.authenticated
    && window.Atrium?.Store?.stateStatus === 'READY'
    && document.getElementById('appShell')
    && !document.getElementById('appShell').classList.contains('hidden')
  ), null, { timeout: 20_000 });
  // Aguarda microtasks/requests iniciais do boot assentarem e dispensa o tour de primeiro acesso
  await page.evaluate(() => {
    window.portalApp?.markProductTourDone?.();
    const tour = document.getElementById('productTour');
    if (tour && !tour.classList.contains('hidden')) tour.remove();
  });
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const tour = document.getElementById('productTour');
    if (tour && !tour.classList.contains('hidden')) tour.remove();
  });
  return { context, page, http403s, consoleErrors, pageErrors };
}

test('Rodada 28B — Correção integral dos 8 achados da Rodada 28A (Backend + Chromium Multi-Perfil)', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'senda-r28b-'));
  const preloadPath = path.join(tempDir, 'sgs-mock-preload.mjs');
  await writeFile(preloadPath, SGS_MOCK_PRELOAD, 'utf8');

  const server = await startTestServer({
    dataDirectory: tempDir,
    env: {
      ATRIUM_SENDA_UNLOCK_PRO_DEV: '1',
      NODE_OPTIONS: `--import=${preloadPath}`
    }
  });

  let browser;
  try {
    const master = await setupMaster(server.baseUrl);
    const adv = await createMember(server.baseUrl, master, {
      username: 'adv_r28',
      displayName: 'Advogada Teste Associada',
      email: 'adv.r28@example.test',
      officeRoleId: 'associate'
    });
    const sec = await createMember(server.baseUrl, master, {
      username: 'sec_r28',
      displayName: 'Secretaria Teste',
      email: 'sec.r28@example.test',
      officeRoleId: 'secretary'
    });
    const estag = await createMember(server.baseUrl, master, {
      username: 'estag_r28',
      displayName: 'Estagiario Teste',
      email: 'estag.r28@example.test',
      officeRoleId: 'intern'
    });
    const fin = await createMember(server.baseUrl, master, {
      username: 'fin_r28',
      displayName: 'Financeiro Teste',
      email: 'fin.r28@example.test',
      officeRoleId: 'finance'
    });

    // Semeia cálculo salvo real via /api/calc/civel/preview com atualizacaoAte = 2024-03-31 (para B-03)
    const previewB03Res = await postJson(`${server.baseUrl}/api/calc/civel/preview`, {
      atualizacaoAte: '2024-03-31',
      correcao: { serie: 'IPCA' },
      juros: { tipo: 'sem' },
      itens: [
        { id: 'item-1', especie: 'debito', descricao: 'Débito B-03', data: '2023-01-10', valor: '5000.00' }
      ]
    }, master.headers);
    const previewB03Body = await previewB03Res.json();
    assert.equal(previewB03Res.status, 200, JSON.stringify(previewB03Body));

    // Semeia processos (escritório + privado do adv), contato e documento do master
    const initial = await getState(server.baseUrl, master);
    const seededState = {
      ...initial.state,
      contacts: [
        {
          id: 'cnt-off-1',
          name: 'Cliente Teste Alfa',
          type: 'cliente',
          email: 'cliente.alfa@example.test',
          scope: 'office'
        }
      ],
      processes: [
        {
          id: 'proc-off-1',
          number: '5001234-56.2026.8.21.0001',
          client: 'Cliente Teste Alfa',
          contactId: 'cnt-off-1',
          responsible: 'Advogada Teste Titular',
          responsibleUserIds: [master.id],
          assignedTeamIds: [],
          accessGrants: [],
          status: 'Em andamento',
          court: 'TJRS Vara Teste',
          notes: 'NOTA_SENSIVEL_NAO_EXPOR_AO_FINANCEIRO',
          movements: [{ id: 'mov-1', date: '2026-01-10', description: 'MOVIMENTO_SENSIVEL_SIGILOSO' }],
          scope: 'office',
          feeType: 'fixo',
          feeAmount: 8500,
          feeStatus: 'pendente',
          feeNotes: 'Honorários iniciais sintéticos',
          rpvAmount: 12000,
          requisitionType: 'RPV',
          requisitionAmount: 12000,
          requisitionStatus: 'aguardando_pagamento',
          feeInstallments: [{ id: 'inst-1', amount: 4250, status: 'pendente', dueDate: '2026-06-15' }],
          receipts: [],
          expenses: []
        },
        {
          id: 'proc-priv-adv',
          number: '5099881-77.2026.8.21.0001',
          client: 'Cliente Privado Adv',
          responsible: 'Advogada Teste Associada',
          responsibleUserIds: [adv.id],
          status: 'Em andamento',
          notes: 'PRIV_ADV_NOTA_SECRETA',
          scope: 'private',
          privateOwnerUserId: adv.id,
          feeAmount: 99999
        }
      ],
      calculations: [
        {
          id: 'calc-salvo-b03',
          tipo: 'civel',
          titulo: 'Cálculo Salvo B-03 · até 2024-03-31',
          createdAt: '2024-04-01T12:00:00.000Z',
          createdBy: 'Advogada Teste Titular',
          schemaVersion: 1,
          entrada: {
            atualizacaoAte: '2024-03-31',
            correcao: { serie: 'IPCA' },
            juros: { tipo: 'sem' },
            itens: [
              { id: 'item-1', especie: 'debito', descricao: 'Débito B-03', data: '2023-01-10', valor: '5000.00' }
            ]
          },
          resultado: previewB03Body.calculo
        }
      ]
    };
    const afterSeed = await saveState(server.baseUrl, master, seededState, initial.revision);
    assert.ok(afterSeed.revision && afterSeed.revision !== initial.revision);

    // Advogado cria seu processo privado formalmente pelo flush (já que enforceImmutablePrivateScopes protege)
    const advStateRead = await getState(server.baseUrl, adv);
    const advStateWithPriv = {
      ...advStateRead.state,
      processes: [
        ...(advStateRead.state.processes || []),
        {
          id: 'proc-priv-adv-real',
          number: '5099882-77.2026.8.21.0001',
          client: 'Cliente Privado Real',
          responsible: 'Advogada Teste Associada',
          status: 'Em andamento',
          notes: 'PRIV_ADV_REAL_SECRETA',
          scope: 'private',
          privateOwnerUserId: adv.id,
          feeAmount: 77777
        }
      ]
    };
    await saveState(server.baseUrl, adv, advStateWithPriv, advStateRead.revision);

    // Master faz upload de documento do escritório
    const masterDoc = await uploadPdfDocument(server.baseUrl, master, {
      name: 'peticao-alfa-r28.pdf',
      ownerType: 'process',
      ownerId: 'proc-off-1'
    });
    assert.ok(masterDoc?.id);

    // =========================================================================
    // 1. BACKEND/HTTP: R28A-P1-01 (projeção financeira mínima + simetria POST)
    // =========================================================================
    await patchAccessMode(server.baseUrl, master, 'enforced');

    const finStateEnforced = await getState(server.baseUrl, fin);
    const finProcesses = finStateEnforced.state.processes || [];
    const projectedProc = finProcesses.find(p => p.id === 'proc-off-1');
    assert.ok(projectedProc, 'finance em enforced deve receber projeção financeira mínima de proc-off-1');
    assert.equal(projectedProc.number, '5001234-56.2026.8.21.0001');
    assert.equal(projectedProc.client, 'Cliente Teste Alfa');
    assert.equal(projectedProc.feeAmount, 8500);
    assert.equal(projectedProc.requisitionAmount, 12000);
    assert.equal(projectedProc.notes, undefined, 'campo sensível notes NÃO pode vazar na projeção financeira');
    assert.equal(projectedProc.movements, undefined, 'campo sensível movements NÃO pode vazar na projeção financeira');
    assert.equal(projectedProc.court, undefined, 'campo não-financeiro court NÃO pode vazar na projeção financeira');
    assert.equal(projectedProc.responsibleUserIds, undefined, 'responsibleUserIds NÃO pode vazar na projeção financeira');
    assert.equal(
      finProcesses.some(p => p.scope === 'private' || p.id === 'proc-priv-adv-real' || p.id === 'proc-priv-adv'),
      false,
      'processos privados NUNCA podem aparecer na projeção financeira'
    );

    // Simetria GET -> POST /api/state por finance em enforced:
    // finance atualiza um campo financeiro legítimo E tenta corromper campos não-financeiros
    const finNextState = structuredClone(finStateEnforced.state);
    const targetProc = finNextState.processes.find(p => p.id === 'proc-off-1');
    targetProc.feeNotes = 'Atualizado pelo financeiro R28B';
    targetProc.expenses = [{ id: 'exp-fin-1', description: 'Custas sintéticas', amount: 350, date: '2026-02-01' }];
    targetProc.notes = 'TENTATIVA_SOBRESCRITA_NAO_FINANCEIRA';
    targetProc.court = 'VARA_FORJADA';
    targetProc.movements = [];
    const finSave = await saveState(server.baseUrl, fin, finNextState, finStateEnforced.revision);
    assert.ok(finSave.revision && finSave.revision !== finStateEnforced.revision);

    // Master verifica que 100% dos campos não-financeiros do processo oficial foram preservados
    const masterAfterFinSave = await getState(server.baseUrl, master);
    const officialProc = (masterAfterFinSave.state.processes || []).find(p => p.id === 'proc-off-1');
    assert.ok(officialProc, 'proc-off-1 deve permanecer intacto no estado oficial');
    assert.equal(officialProc.notes, 'NOTA_SENSIVEL_NAO_EXPOR_AO_FINANCEIRO', 'notes oficial deve ser 100% preservado');
    assert.equal(officialProc.court, 'TJRS Vara Teste', 'court oficial deve ser 100% preservado');
    assert.equal(officialProc.movements?.length, 1, 'movements oficial deve ser 100% preservado');
    assert.equal(officialProc.movements[0].description, 'MOVIMENTO_SENSIVEL_SIGILOSO');
    assert.deepEqual(officialProc.responsibleUserIds, [master.id], 'responsibleUserIds oficial deve ser 100% preservado');
    assert.equal(officialProc.feeNotes, 'Atualizado pelo financeiro R28B', 'campo financeiro legítimo deve persistir');
    assert.equal(officialProc.expenses?.length, 1, 'despesa financeira legítima deve persistir');

    // =========================================================================
    // 1B. BACKEND/HTTP: B-01 (rotas judiciais 404 para finance em enforced),
    //     B-02 (busca sem vazamento de court), Obs 2 (sem clone por id com espaço)
    // =========================================================================
    // B-01: finance em enforced NÃO pode acionar A1 em processo apenas projetado para financeiro
    for (const [label, endpoint, payload] of [
      ['enrich-single por processId', '/api/integrations/eproc/processes/enrich-single', { processId: 'proc-off-1' }],
      ['enrich-single por CNJ', '/api/integrations/eproc/processes/enrich-single', { processNumber: '5001234-56.2026.8.21.0001' }],
      ['download-autos por processId', '/api/integrations/eproc/processes/download-autos', { processId: 'proc-off-1' }],
      ['download-autos por CNJ', '/api/integrations/eproc/processes/download-autos', { processNumber: '5001234-56.2026.8.21.0001' }]
    ]) {
      const res = await postJson(`${server.baseUrl}${endpoint}`, payload, fin.headers);
      const body = await res.json().catch(() => ({}));
      assert.equal(res.status, 404, `[B-01] finance em enforced deve receber 404 (nunca 412) em ${label}; obtido ${res.status}: ${JSON.stringify(body)}`);
    }

    // B-02: GET /api/search como finance em enforced NÃO pode casar nem expor court, notes ou movements
    {
      const courtSearch = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent('TJRS Vara Teste')}`, {
        headers: { Cookie: fin.cookie, Accept: 'application/json' }
      });
      assert.equal(courtSearch.status, 200);
      const courtBody = await courtSearch.json();
      assert.equal((courtBody.results || []).length, 0, `[B-02] busca por court como finance em enforced deve retornar 0 resultados: ${JSON.stringify(courtBody.results)}`);

      const clientSearch = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent('Cliente Teste Alfa')}`, {
        headers: { Cookie: fin.cookie, Accept: 'application/json' }
      });
      assert.equal(clientSearch.status, 200);
      const clientBody = await clientSearch.json();
      const serializedClientSearch = JSON.stringify(clientBody.results || []);
      assert.equal(serializedClientSearch.includes('TJRS Vara Teste'), false, '[B-02] resultado de busca do financeiro NÃO pode expor court');

      for (const sentinel of ['NOTA_SENSIVEL_NAO_EXPOR_AO_FINANCEIRO', 'MOVIMENTO_SENSIVEL_SIGILOSO']) {
        const sRes = await fetch(`${server.baseUrl}/api/search?q=${encodeURIComponent(sentinel)}`, {
          headers: { Cookie: fin.cookie, Accept: 'application/json' }
        });
        assert.equal(sRes.status, 200);
        const sBody = await sRes.json();
        assert.equal((sBody.results || []).length, 0, `[B-02] busca por ${sentinel} como finance deve retornar 0 resultados`);
      }
    }

    // Obs 2: finance sem processes.create enviando { id: 'proc-off-1 ' } NÃO pode criar clone
    {
      const finReadBeforeClone = await getState(server.baseUrl, fin);
      const cloneAttemptState = structuredClone(finReadBeforeClone.state);
      cloneAttemptState.processes = [
        ...(cloneAttemptState.processes || []),
        {
          id: 'proc-off-1 ',
          number: '5001234-56.2026.8.21.0001',
          client: 'Cliente Clone Espaco',
          responsibleUserIds: [fin.id],
          status: 'Em andamento',
          scope: 'office'
        }
      ];
      const cloneSave = await saveState(server.baseUrl, fin, cloneAttemptState, finReadBeforeClone.revision);
      assert.ok(Array.isArray(cloneSave.discardedCollections) && cloneSave.discardedCollections.includes('processes'), '[Obs 2] tentativa de clone com espaço deve ser sinalizada em discardedCollections');
      const masterAfterClone = await getState(server.baseUrl, master);
      const matchingProcs = (masterAfterClone.state.processes || []).filter(p => String(p.id || '').trim() === 'proc-off-1');
      assert.equal(matchingProcs.length, 1, '[Obs 2] nenhum clone de proc-off-1 pode ser criado via espaço à direita no id');
      assert.equal(matchingProcs[0].id, 'proc-off-1');
    }

    // =========================================================================
    // 2. CHROMIUM REAL: 5 Perfis x shadow/enforced + todos os 8 achados
    // =========================================================================
    browser = await chromium.launch({ headless: true });

    const profiles = [
      { key: 'master', user: master, expectedRole: 'office_principal' },
      { key: 'adv', user: adv, expectedRole: 'associate' },
      { key: 'sec', user: sec, expectedRole: 'secretary' },
      { key: 'estag', user: estag, expectedRole: 'intern' },
      { key: 'fin', user: fin, expectedRole: 'finance' }
    ];

    for (const mode of ['shadow', 'enforced']) {
      await patchAccessMode(server.baseUrl, master, mode);

      for (const { key, user, expectedRole } of profiles) {
        const session = await openAuthenticatedPage(browser, server.baseUrl, user);
        try {
          const { page, http403s, consoleErrors, pageErrors } = session;

          // R28A-P2-04: dataset.officeRole preenchido corretamente
          const actualRole = await page.evaluate(() => document.documentElement.dataset.officeRole || '');
          assert.equal(actualRole, expectedRole, `[${mode}/${key}] dataset.officeRole deve ser ${expectedRole}`);

          // Navega pelas views visíveis na sidebar
          const visibleNavViews = await page.evaluate(() => {
            return [...document.querySelectorAll('.nav-item[data-view]')]
              .filter(el => !el.hidden && !el.classList.contains('hidden') && el.offsetParent !== null)
              .map(el => el.dataset.view);
          });

          if (key === 'sec') {
            assert.equal(visibleNavViews.includes('calculations'), false, `[${mode}/sec] Cálculos deve estar oculto na sidebar`);
            assert.equal(visibleNavViews.includes('integrations'), false, `[${mode}/sec] Integrações deve estar oculto na sidebar`);
          }
          if (key === 'estag' || key === 'fin') {
            assert.equal(visibleNavViews.includes('integrations'), false, `[${mode}/${key}] Integrações deve estar oculto na sidebar`);
          }

          for (const view of ['dashboard', 'documents', 'financial']) {
            if (visibleNavViews.includes(view)) {
              await page.evaluate(v => window.portalApp.switchView(v), view);
              await page.waitForTimeout(150);
            }
          }

          // R28A-P1-02 + Obs 7: Documentos — botões de exclusão ocultos para adv/sec/estag/fin em docs do master
          await page.evaluate(() => window.portalApp.switchView('documents'));
          await page.waitForTimeout(200);
          const deleteButtonsCount = await page.locator(`[data-document-id="${masterDoc.id}"] [data-document-action="delete"]`).count();
          if (key === 'master') {
            assert.equal(deleteButtonsCount, 1, `[${mode}/master] deve ver botão Mover para lixeira`);
          } else if (['adv', 'sec', 'estag', 'fin'].includes(key)) {
            assert.equal(deleteButtonsCount, 0, `[${mode}/${key}] NÃO deve ver botão Mover para lixeira em doc do master`);
          }

          // R28A-P1-01 (UI): finance em enforced vê KPIs > R$ 0,00 e processos no modal
          if (key === 'fin' && mode === 'enforced') {
            await page.evaluate(() => window.portalApp.switchView('financial'));
            await page.waitForTimeout(250);
            const kpiText = await page.locator('#finMetricHonorarios').textContent();
            assert.ok(kpiText && !/^R\$\s*0,00$/.test(kpiText.trim()), `[enforced/fin] KPI Honorários deve ser > R$ 0,00 (obtido: ${kpiText})`);
            await page.locator('#newFinancialEntryButton').click();
            await page.waitForSelector('#financialEntryBackdrop:not(.hidden)');
            const hasProcOption = await page.evaluate(() => {
              const options = [
                ...document.querySelectorAll('#financialEntryForm select option'),
                ...document.querySelectorAll('#finLinkResults [data-combobox-option]')
              ];
              return options.some(opt => {
                const text = String(opt.textContent || '');
                const val = String(opt.value || opt.dataset?.identity || opt.dataset?.value || '');
                return text.includes('5001234-56.2026.8.21.0001') || val.includes('proc-off-1');
              });
            });
            assert.equal(hasProcOption, true, '[enforced/fin] modal Novo lançamento deve listar proc-off-1');
            await page.keyboard.press('Escape');
            await page.waitForTimeout(150);
          }

          // R28A-P2-02: secretary acessando calculations diretamente -> 0x 403, sem #calcForm, estado restrito
          if (key === 'sec') {
            await page.evaluate(() => window.portalApp.switchView('calculations'));
            await page.waitForTimeout(250);
            assert.equal(await page.locator('#calcForm').count(), 0, `[${mode}/sec] #calcForm não deve ser renderizado`);
            const restrictedText = await page.locator('#calculationsWorkspace').textContent();
            assert.match(restrictedText || '', /Acesso restrito às calculadoras/i);
          }

          // R28A-P2-03: sec/estag/fin acessando integrations diretamente -> 0x 403 e "Acesso restrito"
          if (['sec', 'estag', 'fin'].includes(key)) {
            await page.evaluate(() => window.portalApp.switchView('integrations'));
            await page.waitForTimeout(250);
            const chipText = await page.locator('#certificateIntegrationStatus').textContent();
            assert.match(chipText || '', /Acesso restrito/i, `[${mode}/${key}] chip deve exibir Acesso restrito`);
            assert.doesNotMatch(chipText || '', /Servidor precisa ser reiniciado/i);
          }

          // R28A-P2-01 + zero ruído geral: 0x 403, 0 console.error, 0 pageerror
          assert.deepEqual(http403s, [], `[${mode}/${key}] não deve disparar HTTP 403 automático`);
          assert.deepEqual(consoleErrors, [], `[${mode}/${key}] não deve registrar console.error`);
          assert.deepEqual(pageErrors, [], `[${mode}/${key}] não deve registrar pageerror`);

          // Obs 7: limpeza de dataset.officeRole no logout (testado na última sessão de estag)
          if (mode === 'enforced' && key === 'estag') {
            await page.evaluate(() => window.AtriumAuth.logout());
            await page.waitForFunction(() => !document.documentElement.dataset.officeRole, null, { timeout: 10_000 });
            const roleAfterLogout = await page.evaluate(() => document.documentElement.dataset.officeRole || '');
            assert.equal(roleAfterLogout, '', '[Obs 7] dataset.officeRole deve ser limpo no logout');
          }
        } finally {
          await session.context.close();
        }
      }
    }

    // =========================================================================
    // 3. CHROMIUM REAL: R28A-P3-01 (Cível atualizacaoAte) + R28A-P3-02 (Trabalhista aviso)
    //    + R28A-P2-03 (403 explícito em /api/integrations/judicial)
    // =========================================================================
    const masterSession = await openAuthenticatedPage(browser, server.baseUrl, master);
    try {
      const { page } = masterSession;

      // R28A-P3-01: Planilha Judicial Cível ajusta atualizacaoAte para última competência publicada (2025-12-31)
      const seriesSemCalls = [];
      page.on('request', req => {
        if (/\/api\/calc\/series\/sem(?:\?|$)/i.test(req.url())) {
          seriesSemCalls.push(req.url());
        }
      });

      await page.evaluate(() => window.portalApp.switchView('calculations'));
      await page.waitForFunction(() => {
        const input = document.querySelector('[data-calc-field="atualizacaoAte"]');
        return Boolean(input && input.value === '2025-12-31');
      }, null, { timeout: 10_000 });

      // Obs 3: selecionar 'sem' ou preset fazenda-ec113 NÃO dispara GET /api/calc/series/sem
      await page.locator('[data-calc-field="correcao"]').selectOption('sem');
      await page.waitForTimeout(200);
      await page.locator('[data-calc-action="civel-preset"][data-preset="fazenda-ec113"]').click();
      await page.waitForTimeout(200);
      assert.deepEqual(seriesSemCalls, [], '[Obs 3] selecionar correção "sem" ou preset fazenda-ec113 não deve chamar /api/calc/series/sem');
      await page.locator('[data-calc-action="civel-preset"][data-preset="lei-14905"]').click();
      await page.waitForTimeout(150);

      await page.locator('[data-item-field="data"][data-item-index="0"]').fill('2024-06-01');
      await page.locator('[data-item-field="valor"][data-item-index="0"]').fill('10000,00');
      const [civelResponse] = await Promise.all([
        page.waitForResponse(res => res.url().includes('/api/calc/civel/preview') && res.request().method() === 'POST'),
        page.locator('#calcForm button[type="submit"]').click()
      ]);
      assert.equal(civelResponse.status(), 200, 'Cível com data padrão publicada deve responder 200 OK na primeira execução');

      // B-03 (caso 1): abrir cálculo salvo com 2024-03-31 e trocar índice (IPCA -> INPC) preserva 2024-03-31
      await page.locator('[data-calc-action="voltar-form"]').click();
      await page.waitForSelector('[data-calc-action="abrir"][data-calc-id="calc-salvo-b03"]');
      await page.locator('[data-calc-action="abrir"][data-calc-id="calc-salvo-b03"]').click();
      await page.locator('[data-calc-action="voltar-form"]').click();
      assert.equal(
        await page.locator('[data-calc-field="atualizacaoAte"]').inputValue(),
        '2024-03-31',
        '[B-03] cálculo salvo deve restaurar atualizacaoAte = 2024-03-31'
      );
      await page.locator('[data-calc-field="correcao"]').selectOption('INPC');
      await page.waitForTimeout(300);
      assert.equal(
        await page.locator('[data-calc-field="atualizacaoAte"]').inputValue(),
        '2024-03-31',
        '[B-03] trocar índice de IPCA para INPC em cálculo salvo NÃO pode sobrescrever 2024-03-31'
      );

      // R28A-P3-02 + B-04: Calculadora Trabalhista desabilita opções incompatíveis e restaura aviso ao voltar
      await page.locator('[data-calc-action="tab"][data-tab="trabalhista"]').click();
      await page.waitForSelector('[data-trab-field="tipoDesligamento"]');

      // B-04 (caso 1): sem_justa_causa ('') -> justa_causa ('nao_aplicavel') -> sem_justa_causa ('')
      await page.locator('[data-trab-field="tipoDesligamento"]').selectOption('justa_causa');
      const justaState = await page.evaluate(() => {
        const select = document.querySelector('[data-trab-field="aviso"]');
        const optIndenizado = select?.querySelector('option[value="indenizado"]');
        const optNaoAplicavel = select?.querySelector('option[value="nao_aplicavel"]');
        return {
          value: select?.value,
          indenizadoDisabled: Boolean(optIndenizado?.disabled),
          naoAplicavelDisabled: Boolean(optNaoAplicavel?.disabled)
        };
      });
      assert.equal(justaState.value, 'nao_aplicavel', 'justa_causa deve ajustar aviso para nao_aplicavel');
      assert.equal(justaState.indenizadoDisabled, true, 'justa_causa deve desabilitar indenizado');
      assert.equal(justaState.naoAplicavelDisabled, false, 'justa_causa deve manter nao_aplicavel habilitado');

      await page.locator('[data-trab-field="tipoDesligamento"]').selectOption('sem_justa_causa');
      assert.equal(
        await page.locator('[data-trab-field="aviso"]').inputValue(),
        '',
        '[B-04] voltar de justa_causa para sem_justa_causa deve restaurar "" (Padrão do tipo), não ficar preso em nao_aplicavel'
      );

      // B-04 (caso 2): escolha explícita ('indenizado') -> justa_causa -> termino_contrato -> sem_justa_causa restaura 'indenizado'
      await page.locator('[data-trab-field="aviso"]').selectOption('indenizado');
      await page.locator('[data-trab-field="tipoDesligamento"]').selectOption('justa_causa');
      await page.locator('[data-trab-field="tipoDesligamento"]').selectOption('termino_contrato');
      const terminoState = await page.evaluate(() => {
        const select = document.querySelector('[data-trab-field="aviso"]');
        return {
          value: select?.value,
          indenizadoDisabled: Boolean(select?.querySelector('option[value="indenizado"]')?.disabled)
        };
      });
      assert.equal(terminoState.value, 'nao_aplicavel', 'termino_contrato deve ajustar aviso para nao_aplicavel');
      assert.equal(terminoState.indenizadoDisabled, true, 'termino_contrato deve desabilitar indenizado');

      await page.locator('[data-trab-field="tipoDesligamento"]').selectOption('sem_justa_causa');
      assert.equal(
        await page.locator('[data-trab-field="aviso"]').inputValue(),
        'indenizado',
        '[B-04] voltar de justa_causa/termino_contrato para sem_justa_causa deve restaurar a escolha anterior (indenizado)'
      );

      await page.locator('[data-trab-field="tipoDesligamento"]').selectOption('pedido_demissao');
      const pedidoState = await page.evaluate(() => {
        const select = document.querySelector('[data-trab-field="aviso"]');
        return {
          value: select?.value,
          indenizadoDisabled: Boolean(select?.querySelector('option[value="indenizado"]')?.disabled),
          trabalhadoDisabled: Boolean(select?.querySelector('option[value="trabalhado"]')?.disabled)
        };
      });
      assert.equal(pedidoState.indenizadoDisabled, true, 'pedido_demissao deve desabilitar indenizado');
      assert.notEqual(pedidoState.value, 'indenizado', 'pedido_demissao deve limpar indenizado se estava selecionado');
      assert.equal(pedidoState.trabalhadoDisabled, false, 'pedido_demissao deve manter trabalhado habilitado');

      // R28A-P2-03: se o servidor responder 403 em GET /api/integrations/judicial, exibe "Acesso restrito"
      await page.route('**/api/integrations/judicial', route => {
        route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, message: 'Acesso restrito a perfis autorizados do escritório.' })
        });
      });
      await page.evaluate(() => window.portalApp.switchView('integrations'));
      await page.waitForFunction(() => {
        const el = document.getElementById('certificateIntegrationStatus');
        return Boolean(el && /Acesso restrito/i.test(el.textContent || ''));
      }, null, { timeout: 5000 });
      const chipAfter403 = await page.locator('#certificateIntegrationStatus').textContent();
      assert.match(chipAfter403 || '', /Acesso restrito/i);
      assert.doesNotMatch(chipAfter403 || '', /Servidor precisa ser reiniciado/i);
      await page.unroute('**/api/integrations/judicial');
    } finally {
      await masterSession.context.close();
    }

    // B-03 (caso 2): corrida assíncrona — abrir cálculo salvo ANTES da resposta de /api/calc/series/IPCA
    const raceSession = await openAuthenticatedPage(browser, server.baseUrl, master);
    try {
      const { page } = raceSession;
      let releaseSeries;
      const seriesReleased = new Promise(resolve => { releaseSeries = resolve; });
      let seriesIntercepted = false;
      await page.route('**/api/calc/series/**', async route => {
        seriesIntercepted = true;
        await seriesReleased;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, ultimaCompetencia: '2025-12', pontos: [] })
        });
      });

      await page.evaluate(() => window.portalApp.switchView('calculations'));
      await page.waitForSelector('[data-calc-action="abrir"][data-calc-id="calc-salvo-b03"]');
      await page.locator('[data-calc-action="abrir"][data-calc-id="calc-salvo-b03"]').click();
      await page.locator('[data-calc-action="voltar-form"]').click();
      releaseSeries();
      await page.waitForTimeout(350);
      assert.equal(
        await page.locator('[data-calc-field="atualizacaoAte"]').inputValue(),
        '2024-03-31',
        `[B-03] resposta assíncrona tardia da série (interceptada=${seriesIntercepted}) NÃO pode sobrescrever 2024-03-31`
      );
      await page.unroute('**/api/calc/series/**');
    } finally {
      await raceSession.context.close();
    }
  } finally {
    if (browser) await browser.close();
    await server.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});
