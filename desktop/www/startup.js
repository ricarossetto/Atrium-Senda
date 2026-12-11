// Tela local do aplicativo desktop: acompanha a abertura do servidor pelo shell
// (comandos `startup_status` e `retry_startup`) e mostra o erro com o caminho do
// server.log e o botão "Tentar de novo". Fora do aplicativo desktop (sem a ponte
// do Tauri), fica apenas a tela de espera.
(() => {
  const ipc = window.__TAURI_INTERNALS__;
  if (!ipc || typeof ipc.invoke !== 'function') return;

  const splash = document.getElementById('splash');
  const splashStatus = document.getElementById('splash-status');
  const errorPanel = document.getElementById('startup-error');
  const errorTitle = document.getElementById('error-title');
  const errorReason = document.getElementById('error-reason');
  const errorLogPath = document.getElementById('error-log-path');
  const retryButton = document.getElementById('retry-button');
  let retrying = false;
  let errorShown = false;

  function render(status) {
    if (!status || typeof status.phase !== 'string') return;
    const failed = status.phase === 'failed';
    splash.hidden = failed;
    errorPanel.hidden = !failed;
    if (failed) {
      errorReason.textContent = status.reason || 'O servidor local não respondeu a tempo.';
      errorLogPath.textContent = status.logPath || '';
      if (!retrying) retryButton.disabled = false;
      if (!errorShown) errorTitle.focus();
      errorShown = true;
      return;
    }
    errorShown = false;
    splashStatus.textContent = status.phase === 'ready' ? 'Abrindo o ATRIUM…' : 'Iniciando o servidor local…';
  }

  async function poll() {
    try {
      render(await ipc.invoke('startup_status'));
    } catch {
      // A ponte pode não estar pronta no primeiro instante; a próxima leitura resolve.
    } finally {
      setTimeout(poll, 500);
    }
  }

  retryButton.addEventListener('click', async () => {
    if (retrying) return;
    retrying = true;
    retryButton.disabled = true;
    try {
      render(await ipc.invoke('retry_startup'));
    } catch {
      retryButton.disabled = false;
    } finally {
      retrying = false;
    }
  });

  poll();
})();
