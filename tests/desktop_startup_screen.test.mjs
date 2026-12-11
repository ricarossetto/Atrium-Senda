// Tela local do aplicativo desktop (SEN-03/SEN-04): segue o tema do sistema
// (claro por padrão), funciona sem rede e, quando a abertura falha, mostra o
// motivo, o caminho completo do server.log e o botão "Tentar de novo".
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WWW = path.join(ROOT, 'desktop', 'www');
const html = await readFile(path.join(WWW, 'index.html'), 'utf8');
const script = await readFile(path.join(WWW, 'startup.js'), 'utf8');
const shell = await readFile(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');

// 1. Contrato estático: nada de tema escuro fixo, CSP sem inline, ponte com o shell.
assert.doesNotMatch(html, /data-theme="dark"/, 'Tema escuro fixo removido.');
assert.match(html, /<meta name="color-scheme" content="light dark">/);
assert.match(html, /@media \(prefers-color-scheme: dark\)/, 'Escuro só pelo sistema.');
assert.doesNotMatch(html, /\sstyle="/, 'Sem style="" inline: a CSP do Tauri bloqueia.');
assert.doesNotMatch(html, /<script>(?!<\/script>)|<script(?![^>]*\ssrc=)[^>]*>/, 'Sem script inline.');
assert.match(html, /<script src="startup\.js"><\/script>/);
assert.doesNotMatch(html, /https?:\/\//, 'Nenhum recurso de rede.');
assert.match(html, />\s*Tentar de novo\s*</);
assert.match(html, /id="error-log-path"/);
assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'Sem emojis.');
assert.match(script, /invoke\('startup_status'\)/);
assert.match(script, /invoke\('retry_startup'\)/);
assert.match(shell, /generate_handler!\[startup_status, retry_startup\]/, 'Comandos registrados no shell.');
assert.doesNotMatch(shell, /std::process::exit\(1\)/, 'Shell não fecha calado com exit(1).');

const pageUrl = pathToFileURL(path.join(WWW, 'index.html')).href;
const LOG_PATH = 'C:\\Users\\Advogada Teste\\AppData\\Roaming\\ATRIUM\\logs\\server.log';

function bridge(initial) {
  // Ponte simulada do Tauri: o shell real responde startup_status/retry_startup.
  return `(() => {
    let status = ${JSON.stringify(initial)};
    window.__calls = [];
    window.__setStatus = next => { status = next; };
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd) => {
        window.__calls.push(cmd);
        if (cmd === 'retry_startup') status = { phase: 'starting', reason: null, logPath: status.logPath, attempt: status.attempt + 1 };
        return status;
      }
    };
  })();`;
}

const browser = await chromium.launch({ headless: true });
try {
  // 2. Tema claro quando o sistema está claro; escuro só quando o sistema está escuro.
  for (const [scheme, expected] of [['light', 'rgb(243, 244, 242)'], ['dark', 'rgb(11, 13, 14)']]) {
    const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 1360, height: 860 }, offline: true });
    const page = await context.newPage();
    const external = [];
    page.on('request', request => { if (!request.url().startsWith('file:')) external.push(request.url()); });
    await page.goto(pageUrl);
    const view = await page.evaluate(() => ({
      bg: getComputedStyle(document.body).backgroundColor,
      splash: !document.getElementById('splash').hidden,
      error: !document.getElementById('startup-error').hidden,
      emblem: document.querySelector('#splash img').naturalWidth > 0
    }));
    assert.equal(view.bg, expected, `Fundo no tema ${scheme}.`);
    assert.equal(view.splash, true, 'Fora do app (sem ponte) fica só a tela de espera.');
    assert.equal(view.error, false);
    assert.equal(view.emblem, true, 'Emblema local carregado sem rede.');
    assert.deepEqual(external, [], 'Nenhuma requisição de rede.');
    await context.close();
  }

  // 3. Falha na abertura: motivo, caminho completo do log e "Tentar de novo".
  for (const viewport of [{ width: 1360, height: 860 }, { width: 1024, height: 680 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ colorScheme: 'light', viewport });
    await context.addInitScript(bridge({ phase: 'failed', reason: 'O servidor local não respondeu em 20 segundos.', logPath: LOG_PATH, attempt: 1 }));
    const page = await context.newPage();
    await page.goto(pageUrl);
    await page.waitForFunction(() => !document.getElementById('startup-error').hidden);
    const state = await page.evaluate(() => {
      const panel = document.getElementById('startup-error').getBoundingClientRect();
      const button = document.getElementById('retry-button').getBoundingClientRect();
      return {
        reason: document.getElementById('error-reason').textContent,
        logPath: document.getElementById('error-log-path').textContent,
        role: document.getElementById('startup-error').getAttribute('role'),
        focused: document.activeElement?.id,
        splash: !document.getElementById('splash').hidden,
        overflowX: document.documentElement.scrollWidth > innerWidth,
        panelInside: panel.left >= 0 && panel.right <= innerWidth,
        buttonHeight: button.height,
        buttonInside: button.right <= panel.right && button.bottom <= panel.bottom
      };
    });
    assert.equal(state.reason, 'O servidor local não respondeu em 20 segundos.');
    assert.equal(state.logPath, LOG_PATH, 'Caminho completo do server.log.');
    assert.equal(state.role, 'alert');
    assert.equal(state.focused, 'error-title', 'Foco no título do erro para leitores de tela.');
    assert.equal(state.splash, false, 'Nunca fundo vazio: a tela de espera dá lugar ao erro.');
    assert.equal(state.overflowX, false, `Sem rolagem horizontal em ${viewport.width}px.`);
    assert.ok(state.panelInside && state.buttonInside, `Painel e botão dentro da tela em ${viewport.width}px.`);
    assert.ok(state.buttonHeight >= (viewport.width <= 480 ? 44 : 40), 'Alvo de clique adequado.');

    if (viewport.width === 1360) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'retry-button', 'Botão alcançável pelo teclado.');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.getElementById('splash').hidden);
      const calls = await page.evaluate(() => window.__calls);
      assert.ok(calls.includes('retry_startup'), 'Tentar de novo pede ao shell para reiniciar a abertura.');
      assert.equal(await page.evaluate(() => document.getElementById('splash-status').textContent), 'Iniciando o servidor local…');
      // Nova falha volta a mostrar o erro com o botão habilitado.
      await page.evaluate(path => window.__setStatus({ phase: 'failed', reason: 'O servidor local foi encerrado durante a abertura (código 1).', logPath: path, attempt: 2 }), LOG_PATH);
      await page.waitForFunction(() => !document.getElementById('startup-error').hidden);
      assert.equal(await page.evaluate(() => document.getElementById('retry-button').disabled), false);
    }
    await context.close();
  }
} finally {
  await browser.close();
}

console.log('PASS tela local do desktop: tema do sistema, sem rede, erro com motivo, caminho do server.log e Tentar de novo.');
