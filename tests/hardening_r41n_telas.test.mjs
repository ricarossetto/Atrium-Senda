/**
 * Rodada 41N — o que só a tela mostra: requisição que não existe (R41M-F-01), botão escondido que aparecia (F-02), cor
 * do aviso no tema claro e contadores de Configurações (F-05).
 *
 * Servidor, sessão, formulário e gravação reais. Abre um Chromium só. Dados sintéticos, sem rede externa.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';

import { chromium } from 'playwright';

import { officeWithMembers } from './r40b-office.mjs';

const CASE = '5001111-04.2099.8.21.0001';
const OWN_CASE = '5002222-68.2099.8.21.0001';
const FIXED = { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', judicialPhase: 'Conhecimento', feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente' };

let browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

async function withOffice(roles, env, run) {
  const { context, people } = await officeWithMembers(roles, { env });
  try {
    const cipher = await context.crypto();
    const read = async () => JSON.parse(cipher.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted));
    await run({ people, read, context, write: async parts => context.writeState({ ...await read(), tasks: [], contacts: [], intimations: [], ...structuredClone(parts) }) });
  } finally { await context.end(); }
}

async function withPage(baseUrl, person, { width = 1250, theme = 'light' }, run) {
  const context = await browser.newContext({ viewport: { width, height: 860 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', isMobile: width < 600, hasTouch: width < 600 });
  try {
    const [name, value] = person.headers.Cookie.split(/=(.*)/s);
    await context.addCookies([{ name, value, url: baseUrl }]);
    await context.addInitScript(chosen => {
      localStorage.setItem('atrium:ui:mode', 'v2');
      localStorage.setItem('atrium_theme', chosen);
      for (const key of ['atrium_tour_seen', 'jurisflow_tour_seen', 'jurisflow_tour_completed']) localStorage.setItem(key, 'true');
    }, theme);
    context.setDefaultTimeout(10000);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(baseUrl, { waitUntil: 'load' });
    await page.waitForFunction(() => window.Atrium?.Store?.stateStatus === 'READY' && !document.getElementById('appShell').classList.contains('hidden'), null, { timeout: 40000 });
    await run(page);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

const show = async (page, view) => {
  await page.evaluate(name => window.Atrium.App.switchView(name), view);
  await page.locator(`#view-${view}.active`).waitFor();
};
const openProcess = async (page, id) => {
  await page.evaluate(wanted => window.Atrium.App.openProcessModal(window.Atrium.Store.state.processes.find(item => item.id === wanted) || {}), id);
  await page.locator('#modalBackdrop:not(.hidden) #modalForm').waitFor();
  await page.evaluate(() => document.querySelectorAll('#modalFields details').forEach(section => { section.open = true; }));
};
const closeForm = async page => {
  await page.evaluate(() => window.Atrium.App.closeModal());
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
};
const saveForm = async page => {
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
};
const requisitionStatus = page => page.locator('#field-requisitionStatus').evaluate(field => [field.disabled, field.value]);
const financial = async page => {
  await show(page, 'financial');
  return page.evaluate(() => {
    const view = document.getElementById('view-financial');
    const text = view.innerText.replace(/\s+/g, ' ');
    return {
      count: text.match(/\d+ requisiç(?:ão|ões)/)?.[0],
      rows: [...view.querySelectorAll('tbody tr[data-financial-record]')].map(row => row.innerText.replace(/\s+/g, ' ').trim())
    };
  });
};
/** A lista "Honorários" do Financeiro: o filtro que deixava de fora o processo com a requisição inexistente. */
const feesList = async page => {
  await page.locator('#financialFilters [data-fin-filter="honorarios"]').click();
  const { rows } = await financial(page);
  await page.locator('#financialFilters [data-fin-filter="all"]').click();
  return rows;
};

test('R41M-F-01: mudar só a fase não cria requisição, e a requisição de verdade continua contada', async () => {
  await withOffice([], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, read, write, context }) => {
    // `p2` já foi salvo pelo formulário antigo.
    await write({ processes: [FIXED, { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', requisitionType: '', requisitionAmount: null, requisitionStatus: 'requisitado' }] });
    const stored = async id => (await read()).processes.find(item => item.id === id || item.client === id);
    await withPage(context.server.baseUrl, people.titular, {}, async page => {
      const initial = await financial(page);
      assert.equal(initial.count, '0 requisições');
      assert.equal(initial.rows.length, 2);
      for (const row of initial.rows) assert.match(row, /500,00.*A Faturar/i);

      for (const id of ['p1', 'p2']) {
        await openProcess(page, id);
        assert.deepEqual(await requisitionStatus(page), [true, ''], `${id}: sem requisição, não há situação a escolher`);
        await page.selectOption('#field-judicialPhase', 'Recursal');
        await saveForm(page);
      }
      await page.evaluate(() => window.Atrium.Store.flush());
      for (const id of ['p1', 'p2']) {
        const { judicialPhase, requisitionStatus: status, feeAmount } = await stored(id);
        assert.deepEqual([judicialPhase, status, feeAmount], ['Recursal', '', 500], id);
      }
      assert.deepEqual(await financial(page), initial, 'o Financeiro mostra o mesmo de antes');
      assert.equal((await feesList(page)).length, 2);

      // Processo novo, só com honorários.
      await openProcess(page, '');
      assert.deepEqual(await requisitionStatus(page), [true, '']);
      await page.fill('#field-client', 'Caio Teste');
      await page.selectOption('#field-feeType', 'fixo');
      await page.fill('#field-feeAmount', '900');
      await saveForm(page);
      assert.equal((await financial(page)).count, '0 requisições');
      assert.equal((await feesList(page)).length, 3);

      // Com tipo ou valor, a situação é liberada; ao retirar, ela sai junto; ao voltar, a escolha é mantida.
      await openProcess(page, 'p1');
      await page.fill('#field-requisitionAmount', '10000');
      assert.deepEqual(await requisitionStatus(page), [false, 'requisitado']);
      await page.selectOption('#field-requisitionStatus', 'aguardando_deposito');
      await page.fill('#field-requisitionAmount', '');
      assert.deepEqual(await requisitionStatus(page), [true, '']);
      await page.selectOption('#field-requisitionType', 'rpv_federal');
      await page.fill('#field-requisitionAmount', '10000');
      assert.deepEqual(await requisitionStatus(page), [false, 'aguardando_deposito']);
      await saveForm(page);
      const requested = await financial(page);
      assert.equal(requested.count, '1 requisição');
      assert.ok(requested.rows.some(row => /RPV.*10\.000,00.*Aguardando Depósito/i.test(row)), JSON.stringify(requested.rows));
      await openProcess(page, 'p1');
      assert.deepEqual(await requisitionStatus(page), [false, 'aguardando_deposito']);
      await page.selectOption('#field-requisitionType', '');
      await page.fill('#field-requisitionAmount', '');
      await saveForm(page);
      assert.equal((await financial(page)).count, '0 requisições');
      await page.evaluate(() => window.Atrium.Store.flush());
      assert.equal((await stored('p1')).requisitionStatus, '');
      assert.equal((await stored('Caio Teste')).requisitionStatus, '');
    });
  });
});

const visible = (page, selector) => page.locator(selector).evaluate(element => element.checkVisibility() && element.getBoundingClientRect().width > 0);
const SAVE = '#modalForm footer .button.gold';
const MAXIMIZE = '#modalSizeToggle';

test('R41M-F-02 e F-05: na consulta não há botão de salvar na tela, e ele volta no formulário seguinte', async () => {
  await withOffice(['financeiro'], {}, async ({ people, write, context }) => {
    const res = await fetch(context.url('/api/office'), { method: 'PATCH', headers: { ...people.titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessMode: 'enforced' }) });
    assert.equal(res.status, 200, await res.clone().text());
    await write({ processes: [{ ...FIXED, secrecy: true }, { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', responsibleUserIds: [people.financeiro.id] }] });
    for (const width of [1250, 390]) {
      await withPage(context.server.baseUrl, people.financeiro, { width }, async page => {
        await show(page, 'processes');
        const mine = page.locator('#processMineOnly');
        if (await mine.isChecked()) await mine.evaluate(box => box.click());
        await page.locator('#processTableBody [data-process-id="p1"]').first().click();
        const panel = page.locator('#processInspectorContent');
        await panel.locator('.process-visibility').waitFor();
        assert.equal(await panel.locator('.process-visibility').textContent(), 'Resumo financeiro');
        assert.doesNotMatch(await panel.innerText(), /consulta pública|segredo de justiça/i);
        assert.match(await panel.innerText(), /0m\s*tempo apontado/i);
        await page.evaluate(() => document.getElementById('processInspectorClose').click());

        await openProcess(page, 'p1');
        assert.equal(await visible(page, SAVE), false, `${width}px: consulta sem botão de salvar`);
        assert.equal(await visible(page, '#modalCancel'), true);
        assert.equal(await visible(page, MAXIMIZE), false, `${width}px: formulário central não maximiza`);
        await closeForm(page);

        await openProcess(page, 'p2');
        assert.equal(await visible(page, SAVE), true, `${width}px: processo que ele acompanha`);
        await closeForm(page);
        for (const [view, button] of [['kanban', '#newTaskButton'], ['contacts', '#newContactButton']]) {
          await openProcess(page, 'p1');
          assert.equal(await visible(page, SAVE), false);
          await closeForm(page);
          await show(page, view);
          await page.locator(button).click();
          await page.locator('#modalBackdrop:not(.hidden) #modalForm').waitFor();
          assert.equal(await visible(page, SAVE), true, `${width}px: ${view}`);
          assert.equal(await visible(page, MAXIMIZE), width > 767, `${width}px: ${view} abre em painel lateral`);
          await closeForm(page);
        }
      });
    }
  });
});

test('R41M-F-05: o aviso mostra a cor do resultado nos dois temas, e os contadores de Configurações cabem', async () => {
  await withOffice([], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, context }) => {
    for (const theme of ['light', 'dark']) {
      await withPage(context.server.baseUrl, people.titular, { width: 861, theme }, async page => {
        assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
        const colors = await page.evaluate(() => ['success', 'warning', 'error'].map(type => {
          document.getElementById('toastRegion').replaceChildren();
          window.Atrium.App.toast('Aviso sintético', type);
          const style = getComputedStyle(document.querySelector('#toastRegion .toast'));
          return [style.borderLeftColor, style.borderTopColor, style.borderLeftWidth];
        }));
        assert.equal(new Set(colors.map(([left]) => left)).size, 3, `${theme}: ${JSON.stringify(colors)}`);
        for (const [left, top, size] of colors) { assert.notEqual(left, top); assert.equal(size, '3px'); }

        await show(page, 'configuration');
        await page.locator('#configurationMetrics .configuration-metric').first().waitFor();
        for (const width of [861, 780, 701, 390]) {
          await page.setViewportSize({ width, height: 860 });
          const [overflow, ...cut] = await page.evaluate(() => {
            const strip = document.getElementById('configurationMetrics');
            const { right } = strip.getBoundingClientRect();
            return [strip.scrollWidth - strip.clientWidth, ...[...strip.children].filter(card => card.getBoundingClientRect().right > right + 1 || card.scrollWidth > card.clientWidth + 1).map(card => card.textContent)];
          });
          assert.ok(overflow <= 0 && !cut.length, `${width}px: sobra ${overflow}, cortados ${cut}`);
        }
      });
    }
  });
});
