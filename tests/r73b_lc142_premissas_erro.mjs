/**
 * Rodada 73B — erro do snapshot LC 142 visível em Premissas (DOM real).
 *
 * Reproduz o fluxo da tela até Premissas, força HTTP 502 e 503 na consulta de
 * índices oficiais e exige alerta role=alert com a mensagem do servidor, botão
 * reabilitado e nenhum alerta duplicado. Dados sintéticos.
 */
import assert from 'node:assert/strict';
import { prepareUiV2Page, startUiV2Session, switchUiV2View } from './ui_v2_helpers.mjs';

const DATAS = { nascimento: '1965-05-10', dib: '2020-03-31', dataBase: '2020-02-29' };

async function responderPerguntaAtual(page) {
  for (const valor of ['moderada', 'feminino']) {
    const opcao = page.locator(`.lc142-surface [data-lc142-action="assistente-opcao"][data-valor="${valor}"]:visible`);
    if (await opcao.count()) { await opcao.first().click(); await page.waitForTimeout(60); }
  }
  const campoData = page.locator('.lc142-surface input[type="date"][data-lc142-field="resposta"]');
  if (await campoData.count()) {
    const pergunta = await campoData.first().getAttribute('data-pergunta');
    if (DATAS[pergunta]) { await campoData.first().fill(DATAS[pergunta]); await page.waitForTimeout(60); }
  }
}

async function abrirPremissas(page) {
  await switchUiV2View(page, 'calculations');
  await page.locator('#calculationsWorkspace .calc-surface').waitFor();
  await page.locator('[data-calc-action="tab"][data-tab="previdenciario"]').click();
  await page.locator('[data-calc-action="lc142-abrir"]').click();
  await page.locator('.lc142-surface').waitFor();
  await page.locator('.lc142-surface [data-lc142-action="nova-hipotese"]').click();
  await page.locator('[data-lc142-etapa="assistente"]').waitFor();
  for (let passo = 0; passo < 8; passo += 1) {
    if (await page.locator('[data-lc142-etapa="cnis"]').count()) break;
    await responderPerguntaAtual(page);
    await page.locator('.lc142-surface [data-lc142-action="assistente-continuar"]').click();
    await page.waitForTimeout(100);
  }
  await page.locator('[data-lc142-etapa="cnis"]').waitFor();
  await page.locator('[data-lc142-file="cnis"]').setInputFiles({
    name: 'cnis-sintetico-r73b.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Extrato sintético de teste; nenhum dado real.\n', 'utf8')
  });
  await page.locator('.lc142-surface [data-lc142-action="cnis-enviar"]:not([disabled])').click();
  await page.locator('.lc142-resumo-origem').waitFor();
  await page.locator('.lc142-surface [data-lc142-action="etapa"][data-etapa="vinculos"]').click();
  await page.locator('[data-lc142-etapa="vinculos"]').waitFor();
  await page.locator('.lc142-surface [data-lc142-action="etapa"][data-etapa="contribuicoes"]').click();
  await page.locator('[data-lc142-etapa="contribuicoes"]').waitFor();
  await page.locator('.lc142-surface [data-lc142-action="etapa"][data-etapa="premissas"]').click();
  await page.locator('[data-lc142-etapa="premissas"]').waitFor();
}

const CENARIOS = [
  { theme: 'light', viewport: { width: 1440, height: 900 }, sufixo: '1440-light' },
  { theme: 'dark', viewport: { width: 390, height: 844 }, sufixo: '390-dark' }
];

const session = await startUiV2Session();
try {
  for (const cenario of CENARIOS) {
    const context = await session.createContext({ viewport: cenario.viewport });
    try {
      const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: cenario.theme });
      let snapshotResponse = {
        status: 502,
        body: { message: 'Não foi possível obter os índices oficiais: A Fábrica de Cálculos não está configurada neste servidor (FC_API_KEY ausente).' }
      };
      await page.route('**/api/calc/previdenciario/lc142/snapshot', route => route.fulfill({
        status: snapshotResponse.status,
        contentType: 'application/json',
        body: JSON.stringify(snapshotResponse.body)
      }));
      await page.route('**/api/calc/previdenciario/lc142/capacidades', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, capacidades: { nao_suportado: ['graus mistos'], versao: 'lc142-constant-grade-v1' } })
      }));
      await page.route('**/api/calc/cnis/importar', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          modo: 'oficial',
          fonte: 'fabrica',
          dadosSegurado: { nome: 'Segurado Sintético R73B' },
          vinculos: [{ inicio: '2015-01-01', fim: '2024-12-31', tipo: 'empregado', origem: 'CNIS oficial' }],
          competencias: [
            { competencia: '2020-01', salario: '1000.00' },
            { competencia: '2020-02', salario: '2000.00' },
            { competencia: '2020-03', salario: '3000.00' }
          ],
          resumo: { reconhecidas: 3, ignoradas: 0, duplicadas: 0 },
          avisos: ['Extração sintética para teste de DOM.']
        })
      }));
      await abrirPremissas(page);

      const botao = page.locator('.lc142-surface [data-lc142-action="buscar-snapshot"]');
      assert.equal(await botao.isEnabled(), true);

      // 502: alerta visível com a mensagem do servidor e botão reabilitado.
      await Promise.all([
        page.waitForResponse(response => response.url().includes('/lc142/snapshot') && response.status() === 502),
        botao.click()
      ]);
      const alerta502 = page.locator('.lc142-surface .lc142-alerta[role="alert"]');
      await alerta502.waitFor();
      assert.equal(await alerta502.count(), 1, 'Falha 502 do snapshot deve renderizar um único alerta.');
      assert.match(await alerta502.textContent(), /FC_API_KEY ausente/);
      assert.match(await alerta502.textContent(), /Fábrica de Cálculos/);
      assert.equal(await botao.isEnabled(), true, 'Botão deve ser reabilitado após 502.');
      assert.equal(await botao.getAttribute('aria-busy'), null);
      assert.match(await botao.textContent(), /Consultar índices oficiais/);
      assert.equal(await page.locator('.lc142-surface .lc142-snapshot').count(), 0, 'Falha não pode exibir snapshot.');

      // 503: mensagem atualizada, sem alerta duplicado e sem snapshot.
      snapshotResponse = {
        status: 503,
        body: { message: 'Serviço de índices oficiais temporariamente indisponível (HTTP 503).' }
      };
      await Promise.all([
        page.waitForResponse(response => response.url().includes('/lc142/snapshot') && response.status() === 503),
        botao.click()
      ]);
      await page.waitForFunction(() => (document.querySelector('.lc142-surface .lc142-alerta[role="alert"]')?.textContent || '').includes('temporariamente indisponível'));
      assert.equal(await alerta502.count(), 1, 'Falha 503 não pode duplicar o alerta.');
      assert.match(await alerta502.textContent(), /HTTP 503/);
      assert.equal(await botao.isEnabled(), true, 'Botão deve ser reabilitado após 503.');
      assert.equal(await botao.getAttribute('aria-busy'), null);
      assert.equal(await page.locator('.lc142-surface .lc142-snapshot').count(), 0, 'Falha não pode exibir snapshot.');
      assert.equal(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth), 0, `Overflow global em ${cenario.sufixo}.`);

      if (process.env.R73B_SCREENSHOT_PATH) {
        const arquivo = process.env.R73B_SCREENSHOT_PATH.replace(/\.png$/, `-${cenario.sufixo}.png`);
        await page.screenshot({ path: arquivo, fullPage: false });
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  }
} finally {
  await session.stop();
}

console.log('OK  R73A-P2-01: Premissas da LC 142 exibe 502/503 do snapshot em role=alert, reabilita o botão e não exibe snapshot.');
