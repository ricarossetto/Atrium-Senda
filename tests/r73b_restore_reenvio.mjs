/**
 * Rodada 73B — restore pela tela aceita reenvio do mesmo arquivo após erro/cancelamento.
 *
 * Envia um backup sintético, erra a senha na reautenticação, confere que o input
 * voltou a ficar vazio e que o mesmo arquivo dispara o evento change de novo.
 * Depois cancela a reautenticação e confere a limpeza do input e o aviso.
 */
import assert from 'node:assert/strict';
import { freshTotp } from './helpers.mjs';
import { prepareUiV2Page, startUiV2Session, switchUiV2View } from './ui_v2_helpers.mjs';

const ARQUIVO = Buffer.from(JSON.stringify({
  format: 'atrium-encrypted-backup-v2',
  workspaceId: 'ws-sintetico-r73b',
  checksum: '0'.repeat(64),
  encryptedState: { iv: 'AAAA', tag: 'AAAA', ciphertext: 'AAAA' }
}), 'utf8');
const MESMO_ARQUIVO = { name: 'restore-sintetico-r73b.atrium-backup', mimeType: 'application/json', buffer: ARQUIVO };

const session = await startUiV2Session();
try {
  const context = await session.createContext({ viewport: { width: 1440, height: 900 } });
  try {
    const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
    await switchUiV2View(page, 'configuration');
    await page.locator('[data-config-section="backups"]').click();
    await page.locator('#inputRestoreBackup').waitFor();
    const input = page.locator('#inputRestoreBackup');
    const modalReauth = page.locator('#modalBackdrop[data-modal-mode="reauth"]:not(.hidden)');
    const urlAntes = page.url();

    // 1. Primeiro envio: confirma e erra a senha na reautenticação.
    page.once('dialog', dialog => dialog.accept());
    await input.setInputFiles(MESMO_ARQUIVO);
    await modalReauth.waitFor({ timeout: 10_000 });
    await page.locator('#modalForm [name="password"]').fill('Senha-Errada-R73B-2026!');
    await page.locator('#modalForm [name="code"]').fill(await freshTotp(session.manualSecret));
    const retry403 = page.waitForResponse(response => response.url().endsWith('/api/system/backup/restore') && response.request().method() === 'POST' && response.status() === 403);
    await page.locator('#modalForm button[type="submit"]').click();
    await retry403;
    await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => {
      const texto = document.querySelector('#toastRegion')?.textContent || '';
      return texto.includes('Erro na restauração') && texto.includes('A senha ou o código de autenticação não conferem');
    }, null, { timeout: 10_000 });
    assert.equal(await input.inputValue(), '', 'Após erro de reautenticação o input precisa ficar vazio para aceitar o mesmo arquivo.');
    assert.equal(page.url(), urlAntes, 'Erro de senha não pode recarregar a página.');

    // 2. Reenvio do mesmo arquivo: precisa disparar change e abrir a reautenticação de novo.
    page.once('dialog', dialog => dialog.accept());
    await input.setInputFiles(MESMO_ARQUIVO);
    await modalReauth.waitFor({ timeout: 10_000 });

    // 3. Cancelamento da reautenticação mantém o cancelamento e limpa o input.
    await page.keyboard.press('Escape');
    await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => (document.querySelector('#toastRegion')?.textContent || '').includes('Restauração cancelada'), null, { timeout: 10_000 });
    assert.equal(await input.inputValue(), '', 'Cancelamento da reautenticação também precisa limpar o input.');

    // 4. Após o cancelamento, o mesmo arquivo ainda pode ser escolhido de novo.
    page.once('dialog', dialog => dialog.accept());
    await input.setInputFiles(MESMO_ARQUIVO);
    await modalReauth.waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
    assert.equal(await input.inputValue(), '', 'Novo cancelamento mantém o input vazio.');
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
} finally {
  await session.stop();
}

console.log('OK  R73A-P3-03: restore limpa o input após erro/cancelamento e aceita reenvio do mesmo arquivo pela tela.');
