/**
 * Rodada 73B — memorial de Tempo com estado RMI residual (UI + rota reais).
 *
 * Calcula RMI pela tela, volta ao hub, abre Tempo, preenche vínculo e calcula.
 * Só a rota de tempo pode ser chamada e o Baixar PDF precisa gerar prev_tempo.
 * Dados sintéticos; nenhuma fonte externa.
 */
import assert from 'node:assert/strict';
import { prepareUiV2Page, startUiV2Session, switchUiV2View } from './ui_v2_helpers.mjs';

const session = await startUiV2Session();
try {
  const context = await session.createContext({ viewport: { width: 1440, height: 900 } });
  try {
    const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
    const chamadasPreview = [];
    const corposPdf = [];
    page.on('request', request => {
      if (request.method() !== 'POST') return;
      const url = request.url();
      if (url.endsWith('/api/calc/previdenciario/preview') || url.endsWith('/api/calc/tempo/preview')) {
        chamadasPreview.push(url);
      }
      if (url.endsWith('/api/calc/relatorio-pdf')) {
        try { corposPdf.push(request.postDataJSON()); } catch { /* corpo não JSON não entra na prova */ }
      }
    });

    await switchUiV2View(page, 'calculations');
    await page.locator('#calculationsWorkspace .calc-surface').waitFor();
    await page.locator('[data-calc-action="tab"][data-tab="previdenciario"]').click();

    // 1. RMI pela tela (1 competência sintética).
    await page.locator('[data-prev-card="rmi"] [data-calc-action="prev-abrir"]').click();
    await page.locator('[data-prev-field="dataNascimento"]').fill('1965-05-10');
    await page.locator('[data-competencia-field="competencia"][data-competencia-index="0"]').fill('2024-01');
    await page.locator('[data-competencia-field="salario"][data-competencia-index="0"]').fill('2000');
    await page.locator('#calcForm button[type="submit"]').click();
    await page.locator('.calc-result').waitFor();
    await page.locator('.calc-summary .calc-tile.is-total strong').waitFor();
    assert.ok(chamadasPreview.some(url => url.endsWith('/api/calc/previdenciario/preview')), 'O fluxo de RMI precisa chamar a rota de RMI.');
    assert.equal(chamadasPreview.some(url => url.endsWith('/api/calc/tempo/preview')), false, 'RMI não pode chamar a rota de tempo.');

    // 2. Editar dados > voltar ao hub > abrir Tempo e calcular com estado RMI residual.
    await page.locator('[data-calc-action="voltar-form"]').click();
    await page.locator('#calcForm').waitFor();
    await page.locator('[data-calc-action="prev-voltar"]').click();
    await page.locator('[data-prev-card="tempo"] [data-calc-action="prev-abrir"]').click();
    await page.locator('[data-calc-action="calcular-tempo"]').waitFor();
    await page.locator('[data-tempo-vinculo-field="inicio"][data-vinculo-index="0"]').fill('2015-01-01');
    await page.locator('[data-tempo-vinculo-field="fim"][data-vinculo-index="0"]').fill('2024-12-31');
    await page.locator('[data-tempo-field="dataReferencia"]').fill('2026-01-31');

    chamadasPreview.length = 0;
    await page.locator('[data-calc-action="calcular-tempo"]').click();
    await page.locator('.calc-result').waitFor();
    await page.locator('[data-vinculo-resultado="1"]').waitFor();
    assert.deepEqual(
      chamadasPreview,
      [`${session.server.baseUrl}/api/calc/tempo/preview`],
      'Calcular tempo com estado RMI residual não pode disparar a rota de RMI.'
    );
    assert.equal(await page.locator('.calc-result').textContent().then(texto => /Salário de benefício e coeficiente/.test(texto)), false, 'Resultado de Tempo não pode exibir bloco RMI residual.');

    // 3. Baixar PDF: payload sem resultado RMI e arquivo prev_tempo.
    const [download, respostaPdf] = await Promise.all([
      page.waitForEvent('download'),
      page.waitForResponse(response => response.url().endsWith('/api/calc/relatorio-pdf') && response.status() === 200),
      page.locator('[data-calc-action="baixar-pdf"]').click()
    ]);
    assert.equal(respostaPdf.status(), 200);
    assert.equal(corposPdf.length, 1);
    assert.equal(corposPdf[0].resultado, null, 'PDF de Tempo não pode carregar resultado RMI residual.');
    assert.ok(corposPdf[0].tempoResultado && corposPdf[0].tempoResultado.tempo, 'PDF de Tempo precisa carregar o resultado de tempo.');
    assert.match(download.suggestedFilename(), /^atrium-memorial-prev_tempo-\d{4}-\d{2}-\d{2}\.pdf$/, `Arquivo baixado deveria ser prev_tempo, veio ${download.suggestedFilename()}.`);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
} finally {
  await session.stop();
}

console.log('OK  R73A-P3-02: Tempo com RMI residual dispara só a rota de tempo e Baixar PDF gera prev_tempo.');
