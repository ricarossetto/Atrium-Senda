import assert from 'node:assert/strict';
import { webkit } from 'playwright';
import { prepareUiV2Page, startUiV2Session } from './ui_v2_helpers.mjs';

const session = await startUiV2Session();
let safari;
try {
  try {
    safari = await webkit.launch({ headless: true });
  } catch (error) {
    console.log(`[skip-webkit] WebKit indisponível (${String(error.message).split('\n')[0]}). Executando apenas Chromium.`);
  }
  const engines = [['chromium', session.browser]];
  if (safari) engines.push(['webkit', safari]);

  let webkitCookies = null;
  if (safari) {
    const authContext = await session.createContext();
    try {
      webkitCookies = await authContext.cookies(session.server.baseUrl);
    } finally {
      await authContext.close();
    }
  }

  for (const [engine, browser] of engines) {
    const context = engine === 'chromium'
      ? await session.createContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'no-preference' })
      : await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'no-preference', locale: 'pt-BR' });
    try {
      if (engine === 'webkit' && webkitCookies) await context.addCookies(webkitCookies);
      const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { theme: 'light' });
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--atrium-safe-top', '47px');
        document.documentElement.style.setProperty('--atrium-safe-bottom', '34px');
      });
      await page.evaluate(() => document.fonts.ready);

      for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 860, height: 640 }]) {
        for (const theme of ['light', 'dark']) {
          for (const reducedMotion of ['no-preference', 'reduce']) {
            await page.setViewportSize(viewport);
            await page.emulateMedia({ reducedMotion });
            await page.evaluate(selectedTheme => {
              document.documentElement.setAttribute('data-theme', selectedTheme);
              document.activeElement?.blur?.();
              window.scrollTo({ top: 0, behavior: 'instant' });
            }, theme);
            await page.waitForFunction(() => window.scrollY === 0
              && document.documentElement.dataset.v2MobileChrome === 'expanded'
              && document.querySelector('.topbar-actions').getBoundingClientRect().height >= 80);
            const capture = async target => page.evaluate(async top => {
              const header = document.querySelector('.topbar');
              const actions = document.querySelector('.topbar-actions');
              const nav = document.getElementById('v2MobileNav');
              const anchor = document.getElementById('v2DashboardOpening');
              const firstAction = document.getElementById('btnDashboardNewTask');
              const frames = [];
              const transitions = [];
              const onTransitionRun = event => {
                if (event.target !== nav || event.propertyName !== 'transform') return;
                const styles = getComputedStyle(nav);
                transitions.push({
                  chrome: document.documentElement.dataset.v2MobileChrome,
                  navHidden: nav.classList.contains('is-hidden'),
                  navInert: nav.inert,
                  navColor: styles.backgroundColor,
                  transitionProperty: styles.transitionProperty,
                  transitionDuration: styles.transitionDuration
                });
              };
              nav.addEventListener('transitionrun', onTransitionRun);
              const sample = () => frames.push({
                scroll: window.scrollY,
                chrome: document.documentElement.dataset.v2MobileChrome,
                headerTop: header.getBoundingClientRect().top,
                headerHeight: header.getBoundingClientRect().height,
                headerBottom: header.getBoundingClientRect().bottom,
                actionsHeight: actions.getBoundingClientRect().height,
                viewTop: document.getElementById('view-dashboard').getBoundingClientRect().top,
                contentTop: anchor.getBoundingClientRect().top,
                firstActionTop: firstAction.getBoundingClientRect().top,
                firstActionBottom: firstAction.getBoundingClientRect().bottom,
                navTop: nav.getBoundingClientRect().top,
                navBottom: nav.getBoundingClientRect().bottom,
                navVisibility: getComputedStyle(nav).visibility,
                navHidden: nav.classList.contains('is-hidden'),
                navInert: nav.inert,
                navPaddingBottom: parseFloat(getComputedStyle(nav).paddingBottom),
                navColor: getComputedStyle(nav).backgroundColor
              });
              try {
                await new Promise(resolve => requestAnimationFrame(() => {
                  sample();
                  window.scrollTo({ top, behavior: 'instant' });
                  let remaining = 42;
                  const tick = () => {
                    sample();
                    if (--remaining) requestAnimationFrame(tick);
                    else resolve();
                  };
                  requestAnimationFrame(tick);
                }));
              } finally {
                nav.removeEventListener('transitionrun', onTransitionRun);
              }
              return { frames, transitions };
            }, target);
            const { frames: down, transitions: downTransitions } = await capture(150);
            const { frames: up } = await capture(0);
            const label = `${engine}/${viewport.width}x${viewport.height}/${theme}/${reducedMotion}`;
            assert.equal(down.at(-1).chrome, 'reading', `${label}: descer recolhe chrome`);
            assert.equal(up.at(-1).chrome, 'expanded', `${label}: voltar ao topo expande chrome`);
            for (const [direction, frames] of [['down', down], ['up', up]]) {
              const stable = frames.slice(1).flatMap((frame, index) => Math.abs(frame.scroll - frames[index].scroll) < 1 ? [[frames[index], frame]] : []);
              assert.ok(stable.length >= 3, `${label}/${direction}: frames de animacao com scroll estacionario`);
              const contentDrift = Math.max(...stable.map(([previous, frame]) => Math.abs(frame.contentTop - previous.contentTop)));
              const viewDrift = Math.max(...stable.map(([previous, frame]) => Math.abs(frame.viewTop - previous.viewTop)));
              const headerDrift = Math.max(...frames.map(frame => Math.abs(frame.headerTop)));
              const actionDrift = Math.max(...stable.map(([previous, frame]) => Math.abs(frame.firstActionTop - previous.firstActionTop)));
              const overflow = await page.evaluate(() => Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - innerWidth);
              assert.ok(contentDrift <= 2, `${label}/${direction}: conteudo deve permanecer na posicao absoluta com scroll estacionario (deslocou ${contentDrift.toFixed(1)}px)`);
              assert.ok(viewDrift <= 2, `${label}/${direction}: inicio da view permanece estavel (${viewDrift.toFixed(1)}px)`);
              assert.ok(actionDrift <= 2, `${label}/${direction}: primeira acao permanece estavel (${actionDrift.toFixed(1)}px)`);
              assert.ok(headerDrift <= 2, `${label}/${direction}: topbar nao descola do topo (${headerDrift.toFixed(1)}px)`);
              assert.ok(overflow <= 2, `${label}/${direction}: sem overflow horizontal (${overflow.toFixed(1)}px)`);
              if (reducedMotion === 'no-preference' && direction === 'down') {
                assert.ok(downTransitions.some(transition => transition.chrome === 'reading'
                  && transition.navHidden && transition.navInert
                  && transition.transitionProperty.split(',').some(property => property.trim() === 'transform' || property.trim() === 'all')
                  && transition.transitionDuration.split(',').some(duration => parseFloat(duration) > 0)), `${label}/${direction}: transform inicia na barra inferior (${JSON.stringify(downTransitions)})`);
              }
            }
            const start = down[0];
            const reading = down.at(-1);
            const expanded = up.at(-1);
            assert.ok(start.headerHeight - reading.headerHeight >= 80, `${label}: header recolhe busca e utilidades`);
            assert.ok(start.viewTop >= start.headerBottom - 1 && expanded.viewTop >= expanded.headerBottom - 1, `${label}: view inicia abaixo do cabecalho expandido`);
            assert.ok(start.firstActionTop >= start.headerBottom - 1 && expanded.firstActionTop >= expanded.headerBottom - 1, `${label}: primeira acao nao fica atras do cabecalho`);
            if (viewport.height >= 640) assert.ok(start.firstActionBottom <= start.navTop + 1 && expanded.firstActionBottom <= expanded.navTop + 1, `${label}: primeira acao nao fica atras da barra`);
            assert.ok(reading.actionsHeight < 2, `${label}: acoes nao ocupam altura na leitura`);
            assert.ok(start.navTop < viewport.height - 20 && start.navBottom >= viewport.height - 1, `${label}: barra e inset inferior inicialmente visiveis`);
            assert.ok(reading.navTop >= viewport.height - 1 && reading.navVisibility === 'hidden' && reading.navInert, `${label}: botoes e area inferior saem juntos`);
            assert.ok(reading.navPaddingBottom >= 20 && reading.navColor === start.navColor, `${label}: a faixa segura pertence a barra deslocada`);
            assert.ok(expanded.navTop < viewport.height - 20 && expanded.navBottom >= viewport.height - 1, `${label}: barra e faixa retornam juntas`);
            assert.ok(Math.abs((reading.viewTop + reading.scroll) - (start.viewTop + start.scroll)) <= 2, `${label}: inicio da view nao depende do chrome`);
            assert.ok(Math.abs((reading.contentTop + reading.scroll) - (start.contentTop + start.scroll)) <= 2, `${label}: posicao documental do conteudo nao depende do chrome`);
            assert.ok(Math.abs((reading.firstActionTop + reading.scroll) - (start.firstActionTop + start.scroll)) <= 2, `${label}: posicao documental da primeira acao nao depende do chrome`);
            if (reducedMotion === 'reduce') {
              assert.ok(parseFloat(await page.locator('#v2MobileNav').evaluate(element => getComputedStyle(element).transitionDuration)) < .01, `${label}: movimento reduzido`);
            }
            if (theme === 'light' && reducedMotion === 'reduce') {
              await page.evaluate(() => window.scrollTo({ top: 150, behavior: 'instant' }));
              await page.waitForFunction(() => document.getElementById('v2MobileNav').classList.contains('is-hidden'));
              await page.keyboard.press('Tab');
              await page.waitForFunction(() => document.documentElement.dataset.v2MobileChrome === 'expanded');
              await page.locator('#menuToggle').click();
              await page.locator('#sidebar.open').waitFor();
              const sidebar = await page.evaluate(() => ({
                expanded: document.documentElement.dataset.v2MobileChrome,
                focusedInside: document.getElementById('sidebar').contains(document.activeElement)
              }));
              assert.equal(sidebar.expanded, 'expanded', `${label}: sidebar aberta expande chrome`);
              assert.equal(sidebar.focusedInside, true, `${label}: foco entra no menu`);
              await page.keyboard.press('Escape');
              assert.equal(await page.locator('#sidebar.open').count(), 0, `${label}: Escape fecha sidebar`);
              assert.equal(await page.evaluate(() => document.activeElement?.id), 'menuToggle', `${label}: foco retorna ao gatilho`);
              await page.evaluate(() => document.activeElement?.blur());
            }
            if (theme === 'light' && reducedMotion === 'reduce') {
              const anchor = await page.evaluate(() => {
                const button = document.createElement('button');
                button.id = 'syntheticReadingAnchor';
                button.textContent = 'Destino sintético';
                button.style.marginTop = '650px';
                document.getElementById('view-dashboard').append(button);
                button.scrollIntoView({ block: 'start', behavior: 'instant' });
                return { scrollY: window.scrollY, top: button.getBoundingClientRect().top, headerBottom: document.querySelector('.topbar').getBoundingClientRect().bottom, rootPadding: getComputedStyle(document.documentElement).scrollPaddingTop };
              });
              assert.ok(anchor.scrollY > 0 && anchor.top >= anchor.headerBottom - 1, `${label}: ancora na janela nao fica atras do header expandido (${JSON.stringify(anchor)})`);
              await page.evaluate(() => {
                document.getElementById('syntheticReadingAnchor').remove();
                document.activeElement?.blur();
                window.scrollTo({ top: 0, behavior: 'instant' });
              });
              await page.waitForFunction(() => window.scrollY === 0 && document.documentElement.dataset.v2MobileChrome === 'expanded');
              await page.evaluate(() => window.scrollTo({ top: 500, behavior: 'instant' }));
              await page.waitForFunction(() => document.documentElement.dataset.v2MobileChrome === 'reading');
              const readingAnchor = await page.evaluate(() => {
                const button = document.createElement('button');
                button.id = 'syntheticReadingAnchor';
                button.textContent = 'Destino sintético';
                button.style.marginTop = '650px';
                document.getElementById('view-dashboard').append(button);
                button.scrollIntoView({ block: 'start', behavior: 'instant' });
                return { scrollY: window.scrollY, top: button.getBoundingClientRect().top, headerBottom: document.querySelector('.topbar').getBoundingClientRect().bottom };
              });
              assert.ok(readingAnchor.scrollY > 0 && readingAnchor.top >= readingAnchor.headerBottom - 1, `${label}: ancora em leitura nao fica atras do header (${JSON.stringify(readingAnchor)})`);
              await page.evaluate(() => document.getElementById('syntheticReadingAnchor').remove());
              await page.evaluate(() => {
                window.scrollTo({ top: 0, behavior: 'instant' });
                const button = document.createElement('button');
                button.id = 'syntheticReadingAnchor';
                button.textContent = 'Destino sintético';
                button.style.marginTop = '650px';
                document.getElementById('view-dashboard').append(button);
                button.focus();
              });
              await page.waitForFunction(() => window.scrollY > 0 && document.getElementById('syntheticReadingAnchor').getBoundingClientRect().top >= document.querySelector('.topbar').getBoundingClientRect().bottom - 1);
              const focus = await page.evaluate(() => ({ top: document.getElementById('syntheticReadingAnchor').getBoundingClientRect().top, headerBottom: document.querySelector('.topbar').getBoundingClientRect().bottom, scrollY: window.scrollY }));
              assert.ok(focus.scrollY > 0 && focus.top >= focus.headerBottom - 1, `${label}: foco nao fica atras do header (${JSON.stringify(focus)})`);
              await page.evaluate(() => document.getElementById('syntheticReadingAnchor').remove());
            }
            assert.deepEqual(pageErrors, [], `${label}: sem erros na pagina`);
            console.log(`${label}: ${down.length + up.length} frames, conteudo estavel e faixa inferior sincronizada`);
          }
        }
      }
    } finally {
      await context.close();
    }
  }
} finally {
  await safari?.close();
  await session.stop();
}
