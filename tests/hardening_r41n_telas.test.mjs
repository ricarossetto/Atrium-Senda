/**
 * Rodada 41N — o que só a tela mostra: requisição que não existe (R41M-F-01), botão escondido que aparecia (F-02), cor
 * do aviso no tema claro e contadores de Configurações (F-05). Da 41O, a retirada da requisição e a situação antiga que
 * travava o formulário (REV41N-OBS-01 e OBS-02). Da 42A, a requisição sem valor ou sem percentual e a cobrança com "Em
 * dia" (REV41O-OBS-01 a OBS-03). Da 42B, a edição que grava o que mostra, a requisição que abre sem percentual e os
 * documentos com lacuna (REV42A-OBS-01, OBS-05 e OBS-06). Da 42C, os campos que não se aplicam, a requisição antiga
 * confirmada, o êxito sobre a requisição e a passagem para o misto (REV42B-OBS-01 a OBS-06). Da 42D, os avisos do êxito
 * em requisição não confirmada e do valor retirado no misto, e o recibo com honorário zero (REV42C-OBS-01 a OBS-03). Da
 * 42E, a soma da parte fixa com o êxito em destaque no formulário e no gerador de documentos, e o aviso do lançamento que
 * muda o tipo (REV42D-OBS-01 a OBS-04). Da 42F, o aviso da soma no contrato, a requisição que só tem o campo antigo e o
 * percentual que o lançamento troca (REV42E-OBS-01, OBS-02 e OBS-06). Da 42G, o contrato completo para quem segue o aviso
 * (REV42F-OBS-01), e o êxito lançado em processo que já é de êxito. Da 42H, o mesmo conselho sem apagar o valor
 * (REV42G-OBS-01) e o aviso de fixo, mensalidade e requisição sobre outro igual (REV42G-OBS-02). Da 42J, a mensalidade que
 * deixa de estar "Em dia" (REV42I-OBS-01) e o aviso do lançamento que espera a pausa na digitação (REV42I-OBS-02). Com `ATRIUM_SCREENSHOT_DIR`, grava os prints.
 *
 * Servidor, sessão, formulário e gravação reais. Abre um Chromium só. Dados sintéticos, sem rede externa.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';

import { chromium } from 'playwright';

import { ENTRY_NOTICE_PAUSE } from '../js/features/financial.js';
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
/** Escolhe o vínculo do lançamento e espera a lista sumir: ela fecha com transição e cobre os campos enquanto isso. */
const chooseLink = async (page, id) => {
  await page.locator('#finLinkSearch').click();
  await page.locator(`#finLinkResults [data-identity="${id}"]`).click();
  await page.locator('#finLinkResults').waitFor({ state: 'hidden' });
};
/**
 * O aviso do lançamento espera uma pausa na digitação. Com `expected`, aguarda o texto pedido, e quem chama confere o que está à
 * vista. Sem ele, deixa passar a pausa inteira: só assim dá para afirmar que nada apareceu.
 */
const noticeSettles = (page, expected = null) => (expected
  ? page.waitForFunction(source => new RegExp(source).test(document.getElementById('finEntryNotice').textContent.replaceAll('\u00a0', ' ')), expected.source).catch(() => {})
  : page.waitForTimeout(ENTRY_NOTICE_PAUSE + 200));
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

const SCREENS = process.env.ATRIUM_SCREENSHOT_DIR;
const screenshot = async (page, name) => { if (SCREENS) await page.screenshot({ path: `${SCREENS}/${name}.png` }); };
const statusChoices = page => page.locator('#field-requisitionStatus option').evaluateAll(options => options.filter(option => !option.disabled).map(option => option.value));

test('REV41N-OBS-01 e OBS-02: retirar a requisição a retira, e "Pago e Repassado" antigo não trava o formulário', async () => {
  const requested = { ...FIXED, economicValue: 45000, feeType: 'exito', feePercentage: 30, feeAmount: null, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  const paid = { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', feeType: '', feeAmount: null, feeStatus: '', requisitionStatus: 'repassado' };
  await withOffice(['financeiro'], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, read, write, context }) => {
    for (const [mode, who, width, theme] of [['shadow', 'titular', 1250, 'light'], ['enforced', 'financeiro', 390, 'dark']]) {
      const res = await fetch(context.url('/api/office'), { method: 'PATCH', headers: { ...people.titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessMode: mode }) });
      assert.equal(res.status, 200, await res.clone().text());
      await write({ processes: [requested, paid] });
      const label = `${who} ${mode} ${width}px`;
      const stored = async id => { const { requisitionType, requisitionAmount, requisitionStatus: status, economicValue } = (await read()).processes.find(item => item.id === id); return [requisitionType, requisitionAmount, status, economicValue]; };
      await withPage(context.server.baseUrl, people[who], { width, theme }, async page => {
        const before = await financial(page);
        assert.equal(before.count, '1 requisição', label);
        assert.equal(await page.locator('#finMetricHonorarios').textContent(), 'R$\u00a03.000,00', label);

        await openProcess(page, 'p1');
        assert.deepEqual(await requisitionStatus(page), [false, 'aguardando_deposito'], label);
        await page.selectOption('#field-requisitionType', '');
        await page.fill('#field-requisitionAmount', '');
        assert.deepEqual(await requisitionStatus(page), [true, ''], label);
        await page.locator('#field-requisitionStatus').scrollIntoViewIfNeeded();
        await screenshot(page, `obs01-retirada-${who}-${width}`);
        await saveForm(page);

        await openProcess(page, 'p2');
        assert.deepEqual(await requisitionStatus(page), [false, 'repassado'], label);
        assert.deepEqual(await statusChoices(page), ['', 'repassado'], `${label}: manter ou retirar`);
        await page.locator('#field-requisitionStatus').scrollIntoViewIfNeeded();
        await screenshot(page, `obs02-antes-${who}-${width}`);
        await page.selectOption('#field-feeType', 'fixo');
        await page.fill('#field-feeAmount', '1200');
        await page.selectOption('#field-feeStatus', 'pendente');
        assert.deepEqual(await requisitionStatus(page), [false, ''], label);
        await screenshot(page, `obs02-depois-${who}-${width}`);
        await saveForm(page);

        const after = await financial(page);
        assert.equal(after.count, '0 requisições', label);
        assert.equal(after.rows.length, 1, `${label}: ${JSON.stringify(after.rows)}`);
        assert.match(after.rows[0], /1\.200,00.*A Faturar/i, label);
        assert.equal(await page.locator('#finMetricHonorarios').textContent(), 'R$\u00a01.200,00', label);
        await screenshot(page, `financeiro-${who}-${width}`);
        await show(page, 'dashboard');
        assert.equal(await page.locator('#widgetHonorariosPending').textContent(), 'R$\u00a01.200,00', `${label}: a área de trabalho mostra o mesmo total`);
        await page.evaluate(() => window.Atrium.Store.flush());
        assert.deepEqual([await stored('p1'), (await stored('p2'))[2]], [['', null, '', 45000], ''], label);
      });
    }
  });
});

test('REV41O-OBS-01 a OBS-03: requisição sem valor ou sem percentual mostra zero, e "Em dia" com valor novo volta a contar', async () => {
  const fromCourt = { ...FIXED, economicValue: 45000, economicValueIsCaseValue: true, feeType: 'exito', feePercentage: 30, feeAmount: null };
  const paid = { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', feeType: '', feeAmount: null, feeStatus: 'em_dia', requisitionStatus: 'repassado' };
  const noPercentage = { ...FIXED, id: 'p3', number: '5003333-35.2099.8.21.0001', client: 'Caio Teste', feeType: '', feeAmount: null, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  const empty = { ...FIXED, id: 'p4', number: '5004444-02.2099.8.21.0001', client: 'Davi Teste', feeType: '', feeAmount: null };
  await withOffice(['financeiro'], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, read, write, context }) => {
    for (const [mode, who, width, theme] of [['shadow', 'titular', 1250, 'light'], ['enforced', 'financeiro', 390, 'dark']]) {
      const res = await fetch(context.url('/api/office'), { method: 'PATCH', headers: { ...people.titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessMode: mode }) });
      assert.equal(res.status, 200, await res.clone().text());
      await write({ processes: [fromCourt, paid, noPercentage, empty] });
      const label = `${who} ${mode} ${width}px`;
      await withPage(context.server.baseUrl, people[who], { width, theme }, async page => {
        const total = () => page.locator('#finMetricHonorarios').textContent();
        const rowOf = async client => (await financial(page)).rows.find(row => row.includes(client));
        assert.equal((await financial(page)).count, '1 requisição', label);
        assert.equal(await total(), 'R$\u00a00,00', `${label}: requisição sem percentual`);
        assert.doesNotMatch(await rowOf('Caio Teste'), /%/, label);

        await openProcess(page, 'p1');
        await page.selectOption('#field-requisitionType', 'rpv_federal');
        assert.deepEqual(await requisitionStatus(page), [false, 'requisitado'], label);
        await saveForm(page);
        assert.equal((await financial(page)).count, '2 requisições', label);
        assert.doesNotMatch(await rowOf('Ana Teste'), /45\.000|13\.500/, label);
        assert.equal(await total(), 'R$\u00a00,00', `${label}: o valor da causa não conta`);

        await openProcess(page, 'p2');
        await page.selectOption('#field-feeType', 'fixo');
        await page.fill('#field-feeAmount', '1200');
        assert.equal(await page.locator('#field-feeStatus').inputValue(), 'em_dia', label);
        assert.deepEqual(await requisitionStatus(page), [false, ''], `${label}: a quitação antiga sai à vista`);
        await page.locator('#field-requisitionStatus').scrollIntoViewIfNeeded();
        await screenshot(page, `r42a-em-dia-${who}-${width}`);
        await saveForm(page);
        assert.match(await rowOf('Bia Teste'), /1\.200,00.*A Faturar/i, label);

        await page.locator('#newFinancialEntryButton').click();
        await page.locator('#finLinkSearch').click();
        await page.locator('#finLinkResults [data-identity="p4"]').click();
        await page.fill('#finGrossInput', '5000');
        await page.fill('#finFeePctInput', '20');
        assert.equal(await page.locator('#finSumFee').textContent(), 'R$\u00a01.000,00', label);
        await page.locator('#financialEntryForm button[type="submit"]').click();
        await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
        assert.match(await rowOf('Davi Teste'), /20%.*5\.000,00.*1\.000,00/i, `${label}: a lista repete a prévia`);
        assert.equal(await total(), 'R$\u00a02.200,00', label);
        await screenshot(page, `r42a-financeiro-${who}-${width}`);
        await page.locator('[data-financial-record="p3"]:visible').first().scrollIntoViewIfNeeded();
        await screenshot(page, `r42a-financeiro-lista-${who}-${width}`);

        await show(page, 'dashboard');
        assert.equal(await page.locator('#widgetHonorariosPending').textContent(), 'R$\u00a02.200,00', `${label}: a área de trabalho mostra o mesmo total`);
        await page.evaluate(() => window.Atrium.Store.flush());
        const saved = Object.fromEntries((await read()).processes.map(item => [item.id, item]));
        assert.deepEqual([saved.p1.requisitionAmount, saved.p1.economicValue, saved.p2.requisitionStatus, saved.p3.feePercentage ?? null, saved.p4.feePercentage], [null, 45000, '', null, 20], label);
      });
    }
  });
});

test('REV42A-OBS-01, OBS-05 e OBS-06: o Financeiro grava o que mostra, a requisição abre sem percentual e os documentos deixam lacuna', async () => {
  const requested = { ...FIXED, feeType: '', feeAmount: null, feePercentage: 10, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  const monthly = { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', feeType: 'mensal', feeMonthly: 300, feeAmount: 500 };
  const success = { ...FIXED, id: 'p3', number: '5003333-35.2099.8.21.0001', client: 'Caio Teste', feeType: 'exito', feePercentage: 0, feeAmount: 500 };
  const empty = { ...FIXED, id: 'p4', number: '5004444-02.2099.8.21.0001', client: 'Davi Teste', feeType: '', feeAmount: null };
  const mixed = { ...FIXED, id: 'p5', number: '5005555-66.2099.8.21.0001', client: 'Eva Teste', feeType: 'misto', feeAmount: 1200, feeMonthly: 800, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  await withOffice(['financeiro'], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, read, write, context }) => {
    for (const [mode, who, width, theme] of [['shadow', 'titular', 1250, 'light'], ['shadow', 'titular', 860, 'dark'], ['enforced', 'financeiro', 390, 'dark'], ['enforced', 'financeiro', 390, 'light']]) {
      const res = await fetch(context.url('/api/office'), { method: 'PATCH', headers: { ...people.titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessMode: mode }) });
      assert.equal(res.status, 200, await res.clone().text());
      await write({ processes: [requested, monthly, success, empty, mixed] });
      const label = `${who} ${width}px ${theme}`;
      const shot = (page, name) => screenshot(page, `r42b-${name}-${who}-${width}-${theme}`);
      await withPage(context.server.baseUrl, people[who], { width, theme }, async page => {
        const percentage = page.locator('#finFeePctInput');
        const hint = page.locator('#finFeePctHint');
        const total = () => page.locator('#finMetricHonorarios').textContent();
        const preview = () => page.locator('#finSumFee, #finSumNet').allTextContents().then(texts => texts.map(text => text.replace('\u00a0', ' ')));
        const edit = async id => {
          await page.locator(`[data-financial-record="${id}"]:visible`).first().press('Enter');
          await page.locator('#financialEntryBackdrop:not(.hidden)').waitFor();
        };
        const save = async () => {
          await page.locator('#financialEntryForm button[type="submit"]').click();
          await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
        };
        const fits = async () => assert.deepEqual(await page.evaluate(() => {
          const dialog = document.querySelector('#financialEntryBackdrop .financial-entry-modal');
          return [document.documentElement.scrollWidth <= innerWidth, dialog.scrollWidth <= dialog.clientWidth];
        }), [true, true], `${label}: nada passa da largura`);
        await financial(page);
        assert.equal(await total(), 'R$\u00a03.800,00', `${label}: 1.000 + 300 + 500 + 2.000`);

        await edit('p1');
        assert.deepEqual([await percentage.isDisabled(), await percentage.inputValue()], [false, '10'], label);
        await percentage.fill('20');
        assert.deepEqual(await preview(), ['R$ 2.000,00', 'R$ 8.000,00'], label);
        await save();
        assert.equal(await total(), 'R$\u00a04.800,00', `${label}: o percentual novo vale`);

        await edit('p2');
        assert.deepEqual([await page.locator('#finGrossInput').inputValue(), await percentage.isDisabled(), await percentage.inputValue()], ['300', true, ''], label);
        assert.equal(await page.locator('#finGrossLabel').textContent(), 'Valor dos honorários (R$)', label);
        assert.deepEqual(await preview(), ['R$ 300,00', 'Não se aplica'], label);
        await percentage.scrollIntoViewIfNeeded();
        await fits();
        await shot(page, 'mensal');
        await save();
        await edit('p3');
        assert.deepEqual([await page.locator('#finGrossInput').inputValue(), await percentage.isDisabled(), await percentage.inputValue()], ['500', true, '0'], label);
        await save();
        assert.equal(await total(), 'R$\u00a04.800,00', `${label}: abrir e salvar não muda nada`);

        await page.locator('#newFinancialEntryButton').click();
        assert.deepEqual([await percentage.isDisabled(), await percentage.inputValue()], [false, ''], label);
        const choose = async id => {
          await page.locator('#finLinkSearch').fill('');
          await page.locator('#finLinkSearch').click();
          await page.locator(`#finLinkResults [data-identity="${id}"]`).click();
        };
        await choose('p5');
        await page.fill('#finGrossInput', '10000');
        assert.equal(await percentage.isDisabled(), true, `${label}: valem os honorários do processo`);
        assert.match(await hint.textContent(), /abra o processo/, label);
        assert.deepEqual(await preview(), ['R$ 2.000,00', 'R$ 8.000,00'], label);
        await percentage.scrollIntoViewIfNeeded();
        await fits();
        await shot(page, 'percentual-do-processo');
        await choose('p4');
        assert.deepEqual([await percentage.isDisabled(), await percentage.inputValue()], [false, ''], label);
        assert.match(await hint.textContent(), /em branco/, label);
        assert.deepEqual(await preview(), ['R$ 0,00', 'R$ 10.000,00'], `${label}: 30% não é suposto`);
        await shot(page, 'percentual-em-branco');
        await save();
        assert.equal(await total(), 'R$\u00a04.800,00', label);
        const row = (await financial(page)).rows.find(text => text.includes('Davi Teste'));
        assert.doesNotMatch(row, /%/, label);
        await shot(page, 'financeiro');

        await show(page, 'dashboard');
        assert.equal(await page.locator('#widgetHonorariosPending').textContent(), 'R$\u00a04.800,00', `${label}: a área de trabalho mostra o mesmo total`);
        await page.evaluate(() => window.Atrium.Store.flush());
        const saved = Object.fromEntries((await read()).processes.map(item => [item.id, [item.feeType, item.feePercentage ?? null, item.feeAmount ?? null, item.feeMonthly ?? null, item.requisitionAmount ?? null]]));
        assert.deepEqual(saved, { p1: ['', 20, null, null, 10000], p2: ['mensal', null, 500, 300, null], p3: ['exito', 0, 500, null, null], p4: ['', null, null, null, 10000], p5: ['misto', null, 1200, 800, 10000] }, label);

        if (who !== 'titular') return;
        const document = async (type, processId) => {
          assert.equal(await page.evaluate(options => window.portalApp.openDocumentGenerator(options), { type, processId }), true, `${label}: ${type}`);
          return page.locator('#docGenPreviewText').inputValue();
        };
        const blank = await document('prestacao_contas_rpv', 'p4');
        assert.match(blank, /R\$ 10\.000,00\n.*R\$ \[VALOR DOS HONORÁRIOS\]\n.*R\$ \[VALOR LÍQUIDO\]/, label);
        assert.doesNotMatch(blank, /30%|3\.000,00/, label);
        await shot(page, 'prestacao-lacuna');
        assert.match(await document('prestacao_contas_rpv', 'p5'), /R\$ 10\.000,00\n.*R\$ 2\.000,00\n.*R\$ 8\.000,00/, label);
        assert.match(await document('contrato_honorarios', 'p2'), /Honorários mensais no valor de R\$ 300,00/, label);
        assert.match(await document('contrato_honorarios', 'p4'), /Honorários contratuais de \[PERCENTUAL\]%/, label);
        await page.evaluate(() => window.portalApp.closeDocumentGenerator());
      });
    }
  });
});

test('REV42B-OBS-01 a OBS-06: o lançamento mostra só o que se aplica, confirma a requisição antiga e não conta o êxito em dobro', async () => {
  const old = { ...FIXED, feeType: '', feeAmount: null, feePercentage: 30, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 30000 };
  const requested = { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', feeType: '', feeAmount: null, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  const waived = { ...FIXED, id: 'p3', number: '5003333-35.2099.8.21.0001', client: 'Caio Teste', feeAmount: 0 };
  const settled = { ...requested, id: 'p4', number: '5004444-02.2099.8.21.0001', client: 'Davi Teste', feeType: 'fixo', feeAmount: 1200, feeStatus: 'quitado' };
  await withOffice([], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, read, write, context }) => {
    for (const [width, theme] of [[1250, 'light'], [860, 'dark'], [390, 'dark'], [390, 'light']]) {
      await write({ processes: [old, requested, waived, settled] });
      const label = `${width}px ${theme}`;
      const shot = async (page, name, focus) => {
        if (!SCREENS) return;
        await page.evaluate(() => document.querySelectorAll('#toastRegion .toast').forEach(toast => toast.remove()));
        if (focus) await page.locator(focus).evaluate(element => element.scrollIntoView({ block: 'center' }));
        await screenshot(page, `r42c-${name}-${width}-${theme}`);
      };
      await withPage(context.server.baseUrl, people.titular, { width, theme }, async page => {
        const shown = selector => page.locator(selector).evaluate(element => element.checkVisibility() && element.getBoundingClientRect().height > 0);
        const preview = () => page.locator('#finSumGross, #finSumFee, #finSumNet').allTextContents().then(texts => texts.map(text => text.replace('\u00a0', ' ')));
        const save = async () => {
          await page.locator('#financialEntryForm button[type="submit"]').click();
          await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
        };
        const start = async (type, id) => {
          await page.locator('#newFinancialEntryButton').click();
          await page.selectOption('#finTypeSelect', type);
          await page.locator('#finLinkSearch').click();
          await page.locator(`#finLinkResults [data-identity="${id}"]`).click();
        };
        const fits = async () => assert.deepEqual(await page.evaluate(() => {
          const dialog = document.querySelector('#financialEntryBackdrop .financial-entry-modal');
          return [document.documentElement.scrollWidth <= innerWidth, dialog.scrollWidth <= dialog.clientWidth];
        }), [true, true], `${label}: nada passa da largura`);
        await financial(page);

        // Identificação e data só existem em despesa, parcela e recebimento.
        await page.locator('#newFinancialEntryButton').click();
        for (const [type, detail] of [['rpv', false], ['exito', false], ['fixo', false], ['mensal', false], ['parcela', true], ['recebimento', true], ['despesa', true], ['rpv', false]]) {
          await page.selectOption('#finTypeSelect', type);
          assert.deepEqual([await shown('#finDescriptionInput'), await shown('#finDateInput'), await shown('#finGrossConfirmInput')], [detail, detail, false], `${label}: ${type}`);
        }
        await fits();
        await shot(page, 'rpv-nova');
        await page.locator('#financialEntryCancel').click();

        // Requisição antiga: salvar sem confirmar não grava; marcar grava o valor à vista.
        const open = async id => {
          await page.locator(`[data-financial-record="${id}"]:visible`).first().press('Enter');
          await page.locator('#financialEntryBackdrop:not(.hidden)').waitFor();
        };
        const amount = id => page.evaluate(wanted => window.Atrium.Store.state.processes.find(item => item.id === wanted).requisitionAmount ?? null, id);
        await open('p1');
        assert.deepEqual([await shown('#finGrossConfirmInput'), await page.locator('#finGrossConfirmInput').isChecked()], [true, false], label);
        const box = await page.locator('#finGrossConfirmField').boundingBox();
        assert.ok(box.height >= 44, `${label}: área de toque de ${box.height}px`);
        await fits();
        await shot(page, 'requisicao-antiga', '#finGrossConfirmField');
        await save();
        assert.equal(await amount('p1'), null, label);
        await open('p1');
        assert.equal(await page.locator('#finGrossConfirmInput').isChecked(), false, `${label}: a marca não fica de um lançamento para o outro`);
        await page.locator('#finGrossConfirmInput').focus();
        await page.keyboard.press('Space');
        await save();
        assert.equal(await amount('p1'), 30000, label);
        await open('p1');
        assert.equal(await shown('#finGrossConfirmInput'), false, label);
        await page.locator('#financialEntryCancel').click();

        // Honorário de R$ 0,00 não trava o percentual.
        await start('rpv', 'p3');
        await page.fill('#finGrossInput', '10000');
        assert.equal(await page.locator('#finFeePctInput').isDisabled(), false, label);
        await page.fill('#finFeePctInput', '20');
        assert.deepEqual(await preview(), ['R$ 10.000,00', 'R$ 2.000,00', 'R$ 8.000,00'], label);
        await shot(page, 'honorario-zero', '#finFeePctHint');
        await save();

        // Êxito em processo com requisição: vale o valor dela.
        await start('exito', 'p2');
        await page.fill('#finGrossInput', '2000');
        await page.fill('#finFeePctInput', '20');
        assert.deepEqual(await preview(), ['R$ 10.000,00', 'R$ 2.000,00', 'R$ 8.000,00'], label);
        assert.match(await page.locator('#finFeePctHint').textContent(), /requisição do processo/, label);
        await fits();
        await shot(page, 'exito-com-requisicao', '#finFeePctHint');
        await save();
        assert.equal(await page.locator('#finMetricHonorarios').textContent(), 'R$\u00a013.000,00', `${label}: 9.000 + 2.000 + 2.000`);

        // Do êxito para o misto: o valor calculado sai do campo fixo.
        await openProcess(page, 'p2');
        assert.equal(await page.locator('#field-feeAmount').inputValue(), '2000', label);
        await page.selectOption('#field-feeType', 'misto');
        assert.equal(await page.locator('#field-feeAmount').inputValue(), '', label);
        await page.selectOption('#field-feeType', 'exito');
        assert.equal(await page.locator('#field-feeAmount').inputValue(), '2000', label);
        await page.selectOption('#field-feeType', 'misto');
        await page.fill('#field-feeAmount', '1200');
        await shot(page, 'misto', '#field-feeAmount');
        await saveForm(page);
        const row = (await financial(page)).rows.find(text => text.includes('Bia Teste'));
        assert.match(row, /3\.200,00/, label);
        assert.doesNotMatch(row, /%/, `${label}: 20% não explica o valor`);
        await shot(page, 'financeiro');

        assert.equal(await page.evaluate(() => window.portalApp.openDocumentGenerator({ type: 'prestacao_contas_rpv', processId: 'p4' })), true);
        assert.match(await page.locator('#docGenPreviewText').inputValue(), /R\$ 10\.000,00\n.*R\$ \[VALOR DOS HONORÁRIOS\]\n.*R\$ \[VALOR LÍQUIDO\]/, `${label}: fixo quitado não é descontado de novo`);
        await shot(page, 'prestacao-quitado');
        await page.evaluate(() => window.portalApp.closeDocumentGenerator());
        await page.evaluate(() => window.Atrium.Store.flush());
        const saved = Object.fromEntries((await read()).processes.map(item => [item.id, [item.feeType, item.feePercentage ?? null, item.feeAmount ?? null, item.requisitionAmount ?? null]]));
        assert.deepEqual(saved, { p1: ['', 30, null, 30000], p2: ['misto', 20, 1200, 10000], p3: ['fixo', 20, null, 10000], p4: ['fixo', null, 1200, 10000] }, label);
      });
    }
  });
});

test('REV42C-OBS-01 a OBS-03: o êxito pede a confirmação da requisição, o misto diz o que retirou, e zero não deixa lacuna', async () => {
  const success = { feeType: 'exito', feePercentage: 30, feeAmount: 1200 };
  const old = { ...FIXED, feeType: '', feeAmount: null, requisitionType: 'rpv_federal', requisitionStatus: 'aguardando_deposito', economicValue: 45000 };
  const requested = { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', ...success, requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  const plain = { ...FIXED, id: 'p3', number: '5003333-35.2099.8.21.0001', client: 'Caio Teste', ...success };
  const free = { ...requested, id: 'p4', number: '5004444-02.2099.8.21.0001', client: 'Davi Teste', feeType: 'fixo', feePercentage: null, feeAmount: 0, feeStatus: 'quitado' };
  const mixed = { ...FIXED, id: 'p5', number: '5005555-66.2099.8.21.0001', client: 'Eva Teste', feeType: 'misto', feeAmount: 1200 };
  await withOffice([], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, read, write, context }) => {
    for (const [width, theme] of [[1250, 'light'], [860, 'dark'], [390, 'dark'], [390, 'light']]) {
      await write({ processes: [old, requested, plain, free, mixed] });
      const label = `${width}px ${theme}`;
      await withPage(context.server.baseUrl, people.titular, { width, theme }, async page => {
        const shot = async (name, focus) => {
          if (!SCREENS) return;
          await page.evaluate(() => document.querySelectorAll('#toastRegion .toast').forEach(toast => toast.remove()));
          await page.locator(focus).evaluate(element => element.scrollIntoView({ block: 'center' }));
          await screenshot(page, `r42d-${name}-${width}-${theme}`);
        };
        /** O texto à vista, inteiro e dentro da janela. */
        const readable = async selector => {
          const [text, fits] = await page.locator(selector).evaluate(element => {
            const panel = element.closest('.modal, .financial-entry-modal') || document.body;
            const [box, limit] = [element.getBoundingClientRect(), panel.getBoundingClientRect()];
            return [element.textContent.replaceAll('\u00a0', ' '), element.checkVisibility() && box.height > 0 && box.left >= limit.left && box.right <= limit.right + 1 && element.scrollWidth <= element.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth];
          });
          assert.equal(fits, true, `${label}: ${selector} inteiro na tela`);
          return text;
        };
        const launch = async id => {
          await page.locator('#newFinancialEntryButton').click();
          await page.selectOption('#finTypeSelect', 'exito');
          await chooseLink(page, id);
          await page.fill('#finGrossInput', '10000');
          await page.fill('#finFeePctInput', '30');
          return page.locator('#finSumGross, #finSumFee, #finSumNet').allTextContents().then(texts => texts.map(text => text.replace('\u00a0', ' ')));
        };
        const send = async () => {
          await page.locator('#financialEntryForm button[type="submit"]').click();
          await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
        };
        await financial(page);

        // Êxito em requisição antiga: vale a base digitada, e a tela pede a confirmação.
        assert.deepEqual(await launch('p1'), ['R$ 10.000,00', 'R$ 3.000,00', 'R$ 7.000,00'], label);
        assert.match(await readable('#finFeePctHint'), /^Vale a base digitada\. O valor da requisição \(R\$ 45\.000,00\) pode ser o da causa/, label);
        await shot('exito-nao-confirmado', '#finFeePctHint');
        await send();
        await page.locator('[data-financial-record="p1"]:visible').first().press('Enter');
        await page.locator('#financialEntryBackdrop:not(.hidden)').waitFor();
        assert.equal(await page.locator('#finGrossConfirmInput').isVisible(), true, `${label}: a confirmação está onde o aviso diz`);
        await page.fill('#finGrossInput', '10000');
        await send();

        // Êxito em processo misto: a tela diz o que será substituído.
        await launch('p5');
        await noticeSettles(page, /muda o tipo para Êxito/);
        assert.match(await readable('#finEntryNotice'), /^Este lançamento substitui o valor fixo de R\$ 1\.200,00 e muda o tipo para Êxito/, label);
        await shot('exito-em-misto', '#finEntryNotice');
        await page.locator('#financialEntryCancel').click();

        // Sem requisição, o valor sai com aviso e volta ao apagar o percentual.
        const amount = () => page.locator('#field-feeAmount').inputValue();
        const NOTICE = '[data-mixed-fees]';
        await openProcess(page, 'p3');
        await page.selectOption('#field-feeType', 'misto');
        assert.deepEqual([await amount(), /^Retiramos R\$ 1\.200,00 deste campo, porque pode ser o êxito calculado/.test(await readable(NOTICE))], ['', true], label);
        if (width > 600) {
          const [fixed, monthly] = await page.locator('#field-feeAmount, #field-feeMonthly').evaluateAll(fields => fields.map(field => field.getBoundingClientRect()).map(({ y, height }) => [Math.round(y), Math.round(height)]));
          assert.deepEqual(monthly, fixed, `${label}: o aviso não desalinha o campo vizinho`);
        }
        await shot('misto-retirado', NOTICE);
        // O campo muda na hora, e o aviso, depois da pausa na digitação.
        await page.fill('#field-feePercentage', '');
        assert.equal(await amount(), '1200', label);
        await page.waitForTimeout(ENTRY_NOTICE_PAUSE + 200);
        assert.deepEqual([await amount(), await page.locator(NOTICE).textContent()], ['1200', ''], `${label}: sem percentual, o valor volta`);
        await page.fill('#field-feePercentage', '30');
        assert.equal(await amount(), '', label);
        await page.locator('#field-feeAmount').pressSequentially('1200');
        await page.waitForTimeout(ENTRY_NOTICE_PAUSE + 200);
        assert.deepEqual([await amount(), await page.locator(NOTICE).textContent()], ['1200', ''], `${label}: o que a pessoa digita fica`);
        await saveForm(page);

        // Com o valor da requisição informado, a parte fixa continua no campo.
        await openProcess(page, 'p2');
        await page.selectOption('#field-feeType', 'misto');
        assert.deepEqual([await amount(), /^Mantivemos R\$ 1\.200,00 como parte fixa, porque não é 30% da requisição/.test(await readable(NOTICE))], ['1200', true], label);
        await shot('misto-mantido', NOTICE);
        await saveForm(page);
        const { rows } = await financial(page);
        assert.match(rows.find(text => text.includes('Bia Teste')), /4\.200,00/, label);
        assert.match(rows.find(text => text.includes('Ana Teste')), /10\.000,00.*3\.000,00.*7\.000,00/, label);

        assert.equal(await page.evaluate(() => window.portalApp.openDocumentGenerator({ type: 'prestacao_contas_rpv', processId: 'p4' })), true);
        assert.match(await page.locator('#docGenPreviewText').inputValue(), /R\$ 10\.000,00\n.*R\$ 0,00\n.*R\$ 10\.000,00/, `${label}: honorário zero não deixa lacuna`);
        await shot('prestacao-zero', '#docGenPreviewText');
        await page.evaluate(() => window.portalApp.closeDocumentGenerator());
        await page.evaluate(() => window.Atrium.Store.flush());
        const saved = Object.fromEntries((await read()).processes.map(item => [item.id, [item.feeType, item.feePercentage ?? null, item.feeAmount ?? null, item.requisitionAmount ?? null]]));
        assert.deepEqual(saved, { p1: ['exito', 30, 3000, 10000], p2: ['misto', 30, 1200, 10000], p3: ['misto', 30, 1200, null], p4: ['fixo', null, 0, 10000], p5: ['misto', null, 1200, null] }, label);
      });
    }
  });
});

test('REV42D-OBS-01 a OBS-04: a soma do misto fica em destaque no formulário e no recibo, e o lançamento diz o que deixa de contar', async () => {
  const doubled = { ...FIXED, feeType: 'exito', feePercentage: 30, feeAmount: 3000, requisitionType: 'rpv_federal', requisitionAmount: 10850, requisitionStatus: 'aguardando_deposito' };
  const waiting = { ...FIXED, id: 'p2', number: OWN_CASE, client: 'Bia Teste', feeType: 'exito', feePercentage: 30, feeAmount: 3000 };
  const both = { ...FIXED, id: 'p3', number: '5003333-35.2099.8.21.0001', client: 'Caio Teste', feeType: 'misto', feePercentage: 12.5, feeAmount: 1200, feeMonthly: 800 };
  const unvalued = { ...doubled, id: 'p4', number: '5004444-02.2099.8.21.0001', client: 'Davi Teste', feeType: 'fixo', feePercentage: 0, feeAmount: null };
  /** Requisição que só tem o valor no campo antigo. */
  const legacy = { ...doubled, id: 'p5', number: '5005555-66.2099.8.21.0001', client: 'Eva Teste', requisitionAmount: null, rpvAmount: 12000 };
  const fixed = { ...FIXED, id: 'p6', number: '5006666-02.2099.8.21.0001', client: 'Fabi Teste', feeType: 'fixo', feeAmount: 1200, feeStatus: 'em_dia' };
  const monthly = { ...FIXED, id: 'p7', number: '5007777-21.2099.8.21.0001', client: 'Gil Teste', feeType: 'mensal', feeAmount: null, feeMonthly: 800 };
  const settled = { ...monthly, id: 'p8', number: '5008888-85.2099.8.21.0001', client: 'Hugo Teste', feeStatus: 'quitado' };
  const transferred = { ...doubled, id: 'p9', number: '5009999-52.2099.8.21.0001', client: 'Iara Teste', requisitionStatus: 'repassado' };
  const upToDate = { ...monthly, id: 'p11', number: '5011111-20.2099.8.21.0001', client: 'Lia Teste', feeStatus: 'em_dia', requisitionType: 'rpv_federal', requisitionAmount: 10000, requisitionStatus: 'aguardando_deposito' };
  const estimated = { ...waiting, id: 'p10', number: '5010101-32.2099.8.21.0001', client: 'Joel Teste' };
  await withOffice([], { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }, async ({ people, read, write, context }) => {
    for (const [width, theme] of [[1250, 'light'], [860, 'dark'], [390, 'dark'], [390, 'light']]) {
      await write({ processes: [doubled, waiting, both, unvalued, legacy, fixed, monthly, settled, transferred, estimated, upToDate] });
      const label = `${width}px ${theme}`;
      await withPage(context.server.baseUrl, people.titular, { width, theme }, async page => {
        const shot = async (name, focus) => {
          if (!SCREENS) return;
          await page.evaluate(() => document.querySelectorAll('#toastRegion .toast').forEach(toast => toast.remove()));
          await page.locator(focus).evaluate(element => element.scrollIntoView({ block: 'center' }));
          await screenshot(page, `r42j-${name}-${width}-${theme}`);
        };
        /** O texto à vista, inteiro, dentro do painel e sem nada por cima, com o contraste sobre o próprio fundo. */
        const notice = selector => page.locator(selector).evaluate(element => {
          element.scrollIntoView({ block: 'center' });
          const panel = element.closest('.modal, .financial-entry-modal');
          const [box, limit] = [element.getBoundingClientRect(), panel.getBoundingClientRect()];
          const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
          const luminance = color => {
            canvas.fillStyle = color;
            canvas.fillRect(0, 0, 1, 1);
            const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(part => part / 255).map(part => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4));
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const style = getComputedStyle(element);
          const [dark, bright] = [luminance(style.color), luminance(style.backgroundColor)].sort((left, right) => left - right);
          const covered = [[box.left + 12, box.top + 12], [box.right - 12, box.bottom - 12]].some(([x, y]) => !element.contains(document.elementFromPoint(x, y)));
          return {
            text: element.textContent.replaceAll('\u00a0', ' '),
            fits: element.checkVisibility() && box.height > 0 && box.left >= limit.left && box.right <= limit.right + 1 && element.scrollWidth <= element.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth && !covered,
            contrast: (bright + 0.05) / (dark + 0.05), border: style.borderTopWidth, background: style.backgroundColor
          };
        });
        const highlighted = ({ fits, contrast, border, background }, where) => {
          assert.equal(fits, true, `${label}: ${where} inteiro na tela`);
          assert.ok(contrast >= 4.5, `${label}: contraste de ${contrast.toFixed(2)} em ${where}`);
          assert.equal(border, '1px', `${label}: ${where}`);
          assert.notEqual(background, 'rgba(0, 0, 0, 0)', `${label}: ${where} tem fundo próprio`);
        };
        /** O aviso e o campo em uso, sem que a pessoa role a tela: nada os encobre, nem um ao outro. */
        const atOnce = () => page.evaluate(() => {
          const area = document.querySelector('#financialEntryBackdrop .financial-entry-grid').getBoundingClientRect();
          return [document.getElementById('finEntryNotice'), document.activeElement].map(element => {
            const box = element.getBoundingClientRect();
            return box.top >= area.top - 1 && box.bottom <= area.bottom + 1 && [box.top + 14, box.bottom - 14].every(y => element.contains(document.elementFromPoint(box.left + 16, y)));
          });
        });
        const NOTICE = '[data-mixed-fees]';
        /** A região está na árvore de acessibilidade, mesmo vazia: `getByRole` não encontra o que está oculto. */
        const announced = selector => page.locator(selector).and(page.getByRole('status')).count();

        // Êxito sobre base estimada que vira misto: a consequência aparece em destaque antes de salvar.
        await openProcess(page, 'p1');
        assert.equal(await page.locator(NOTICE).textContent(), '', label);
        await page.selectOption('#field-feeType', 'misto');
        const kept = await notice(NOTICE);
        assert.match(kept.text, /O previsto passa a R\$ 6\.255,00: R\$ 3\.000,00 \+ 30% de R\$ 10\.850,00\. Se R\$ 3\.000,00 for o êxito, ele está somado duas vezes: mude o tipo do processo para Êxito\.$/, label);
        highlighted(kept, 'o aviso da troca');
        if (width > 600) {
          const [fixed, monthly] = await page.locator('#field-feeAmount, #field-feeMonthly').evaluateAll(fields => fields.map(field => field.getBoundingClientRect()).map(({ y, height }) => [Math.round(y), Math.round(height)]));
          assert.deepEqual(monthly, fixed, `${label}: o aviso não desalinha o campo vizinho`);
        }
        await shot('misto-soma', NOTICE);
        await saveForm(page);
        await openProcess(page, 'p1');
        const reopened = await notice(NOTICE);
        assert.deepEqual([reopened.text, reopened.fits, reopened.border], ['O previsto é R$ 6.255,00: R$ 3.000,00 + 30% de R$ 10.850,00.', true, '0px'], `${label}: a conta continua à vista`);
        await shot('misto-reaberto', NOTICE);
        await closeForm(page);

        // No gerador, o recibo mostra as partes, e o aviso fica fora do texto que o cliente assina.
        const generate = async (type, processId) => {
          assert.equal(await page.evaluate(wanted => window.portalApp.openDocumentGenerator(wanted), { type, processId }), true, label);
          return (await page.locator('#docGenPreviewText').inputValue()).replaceAll('\u00a0', ' ');
        };
        const text = await generate('prestacao_contas_rpv', 'p1');
        assert.match(text, /R\$ 10\.850,00\n.*R\$ 6\.255,00 \(R\$ 3\.000,00 \+ 30%\)\n.*R\$ 4\.595,00/, label);
        assert.doesNotMatch(text, /Confira os honorários/, label);
        const check = await notice('#docGenNotice');
        assert.match(check.text, /^Confira os honorários antes de emitir: .* ele está somado duas vezes: mude o tipo do processo para Êxito\.$/, label);
        highlighted(check, 'o aviso do recibo');
        const area = await page.locator('#docGenPreviewText').evaluate(element => [element.getBoundingClientRect().top - document.getElementById('docGenNotice').getBoundingClientRect().bottom, element.getBoundingClientRect().height]);
        assert.ok(area[0] >= 0 && area[1] >= 250, `${label}: o texto continua legível abaixo do aviso (${area})`);
        await shot('recibo-soma', '#docGenNotice');
        await page.selectOption('#docGenTypeSelect', 'procuracao');
        assert.deepEqual([await page.locator('#docGenNotice').isVisible(), await announced('#docGenNotice')], [false, 1], `${label}: outro documento não leva o aviso, e a região continua na página`);
        // O contrato soma as mesmas partes e pede a mesma conferência, também fora do texto.
        await page.selectOption('#docGenTypeSelect', 'contrato_honorarios');
        assert.match((await page.locator('#docGenPreviewText').inputValue()).replaceAll('\u00a0', ' '), /Honorários mistos no valor fixo de R\$ 3\.000,00, acrescidos de 30% sobre o êxito/, label);
        const contract = await notice('#docGenNotice');
        assert.match(contract.text, /^Confira os honorários antes de emitir: o contrato soma R\$ 3\.000,00 \+ 30% sobre o êxito\. .* ele está somado duas vezes: mude o tipo do processo para Êxito\.$/, label);
        highlighted(contract, 'o aviso do contrato');
        await shot('contrato-soma', '#docGenNotice');
        await page.evaluate(() => window.portalApp.closeDocumentGenerator());
        assert.match(await generate('prestacao_contas_rpv', 'p4'), /R\$ 10\.850,00\n.*R\$ \[VALOR DOS HONORÁRIOS\]\n.*R\$ \[VALOR LÍQUIDO\]/, `${label}: 0% não informa o valor fixo`);
        assert.equal(await page.locator('#docGenNotice').isVisible(), false, label);
        await page.evaluate(() => window.portalApp.closeDocumentGenerator());

        // Seguir o aviso do contrato corrige o previsto e deixa a cláusula completa.
        await openProcess(page, 'p1');
        await page.selectOption('#field-feeType', 'exito');
        assert.deepEqual([await page.locator('#field-feeAmount').inputValue(), await page.locator(NOTICE).textContent()], ['3000', ''], label);
        await saveForm(page);
        assert.match(await generate('contrato_honorarios', 'p1'), /Honorários contratuais de 30% \(quota litis\)/, label);
        assert.equal(await page.locator('#docGenNotice').isVisible(), false, label);
        await page.evaluate(() => window.portalApp.closeDocumentGenerator());

        // Informar no processo a primeira requisição avisa, uma vez, o que o Financeiro avisaria.
        await openProcess(page, 'p10');
        const REQUISITION = '[data-requisition-prevails]';
        assert.deepEqual([await page.locator(REQUISITION).evaluate(element => element.getBoundingClientRect().height), await announced(REQUISITION)], [0, 1], `${label}: a região vazia está na página e não ocupa espaço`);
        await page.evaluate(selector => {
          const region = document.querySelector(selector);
          window.requisitionSaid = [];
          new MutationObserver(() => window.requisitionSaid.push(region.textContent.replaceAll('\u00a0', ' '))).observe(region, { childList: true, characterData: true, subtree: true });
        }, REQUISITION);
        await page.locator('#field-requisitionAmount').pressSequentially('500', { delay: 120 });
        assert.deepEqual(await page.evaluate(() => window.requisitionSaid), [], `${label}: nada durante a digitação`);
        await page.waitForTimeout(ENTRY_NOTICE_PAUSE + 200);
        const PREVAILS = 'O previsto passa a ser 30% da requisição: R$ 150,00, e não o êxito gravado de R$ 3.000,00.';
        assert.deepEqual(await page.evaluate(() => window.requisitionSaid), [PREVAILS], label);
        const prevails = await notice(REQUISITION);
        assert.equal(prevails.text, PREVAILS, label);
        highlighted(prevails, 'o aviso da requisição');
        assert.equal(await page.locator(NOTICE).textContent(), '', `${label}: só um dos avisos`);
        if (width > 600) {
          const [type, value] = await page.locator('#field-requisitionType, #field-requisitionAmount').evaluateAll(fields => fields.map(field => field.getBoundingClientRect()).map(({ y, height }) => [y, height]));
          // A lista tem dois pixels a menos de altura do que o campo de número, com ou sem aviso.
          assert.ok(Math.abs(value[0] - type[0]) <= 2 && Math.abs(value[1] - type[1]) <= 3, `${label}: o aviso não desalinha nem estica o campo vizinho (${type} e ${value})`);
        }
        await shot('requisicao-no-processo', REQUISITION);
        await closeForm(page);

        // Sem requisição, o aviso diz que o percentual ainda não entra no previsto.
        await openProcess(page, 'p2');
        await page.selectOption('#field-feeType', 'misto');
        const removed = await notice(NOTICE);
        assert.match(removed.text, /^Retiramos R\$ 3\.000,00 .* Sem o valor da requisição, o percentual ainda não entra no previsto, que passa a R\$ 0,00\./, label);
        highlighted(removed, 'o aviso sem requisição');
        await shot('misto-sem-requisicao', NOTICE);
        await closeForm(page);

        // Requisição só no campo antigo: retirá-la deixa o percentual sem base, e o aviso não fala em soma dupla.
        await openProcess(page, 'p5');
        await page.selectOption('#field-feeType', 'misto');
        assert.match((await notice(NOTICE)).text, /O previsto passa a R\$ 6\.600,00: R\$ 3\.000,00 \+ 30% de R\$ 12\.000,00\. .* somado duas vezes/, label);
        await page.selectOption('#field-requisitionType', '');
        const withdrawn = await notice(NOTICE);
        assert.match(withdrawn.text, /^Retiramos R\$ 3\.000,00 .* que passa a R\$ 0,00\. Se for a parte fixa, digite o valor de novo\.$/, label);
        highlighted(withdrawn, 'o aviso da requisição retirada');
        await shot('misto-requisicao-retirada', NOTICE);
        await closeForm(page);

        // O lançamento de honorários diz o que substitui e o que deixa de contar, nos três tipos.
        const { rows } = await financial(page);
        assert.match(rows.find(row => row.includes('Ana Teste')), /3\.255,00/, label);
        await page.locator('#newFinancialEntryButton').click();
        assert.deepEqual([await page.locator('#finEntryNotice').isVisible(), await announced('#finEntryNotice')], [false, 1], `${label}: sem aviso, a região já está na página e não ocupa espaço`);
        await chooseLink(page, 'p3');
        for (const [type, expected] of [
          ['exito', /substitui o valor fixo de R\$ 1\.200,00, troca o percentual de 12,5% por 30% e muda o tipo para Êxito, e a mensalidade de R\$ 800,00 deixa de contar\. Para manter o que o processo já tem, edite-o\.$/],
          ['fixo', /substitui o valor fixo de R\$ 1\.200,00 e muda o tipo para Fixo, e a mensalidade de R\$ 800,00 deixa de contar\./],
          ['mensal', /substitui a mensalidade de R\$ 800,00 e muda o tipo para Mensal, e o valor fixo de R\$ 1\.200,00 deixa de contar\./]
        ]) {
          await page.selectOption('#finTypeSelect', type);
          if (type === 'exito') await page.fill('#finFeePctInput', '30');
          await noticeSettles(page, expected);
          const replaced = await notice('#finEntryNotice');
          assert.match(replaced.text, expected, label);
          highlighted(replaced, `o aviso de ${type}`);
          assert.equal(await page.locator('#finFeePctHint').textContent(), type === 'exito' ? '' : 'Não se aplica a este tipo de lançamento.', `${label}: o campo do percentual mantém o texto dele`);
          if (type !== 'fixo') await shot(`lancamento-${type}`, '#finEntryNotice');
        }
        // Em processo que já é de êxito, o aviso acompanha o que se digita, e o que ele diz é o que fica gravado.
        await page.locator('#financialEntryCancel').click();
        await page.locator('#newFinancialEntryButton').click();
        await chooseLink(page, 'p2');
        await page.selectOption('#finTypeSelect', 'exito');
        await page.fill('#finGrossInput', '10000');
        await page.fill('#finFeePctInput', '30');
        await noticeSettles(page);
        assert.equal(await page.locator('#finEntryNotice').isVisible(), false, `${label}: o mesmo êxito não troca nada`);
        await page.fill('#finGrossInput', '20000');
        await noticeSettles(page, /substitui o êxito/);
        assert.match((await notice('#finEntryNotice')).text, /^Este lançamento substitui o êxito de R\$ 3\.000,00\. O processo guarda um êxito só/, label);
        await page.fill('#finFeePctInput', '12.5');
        await noticeSettles(page, /por 12,5%/);
        const again = await notice('#finEntryNotice');
        assert.equal(again.text, 'Este lançamento substitui o êxito de R$ 3.000,00 e troca o percentual de 30% por 12,5%. O processo guarda um êxito só: para manter o atual, não salve este lançamento.', label);
        highlighted(again, 'o aviso do êxito sobre êxito');
        assert.deepEqual(await page.evaluate(() => [
          document.getElementById('finEntryNotice').getAttribute('role'),
          Math.round(document.querySelector('.financial-entry-summary').getBoundingClientRect().top) >= Math.round(document.getElementById('finEntryNotice').getBoundingClientRect().bottom)
        ]), ['status', true], `${label}: anunciado e logo acima dos números da prévia`);
        await shot('exito-em-exito', '#finEntryNotice');
        await page.locator('#financialEntryForm button[type="submit"]').click();
        await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
        await page.evaluate(() => window.Atrium.Store.flush());
        // Requisição, mensalidade e fixo sobre outro do mesmo tipo: o aviso diz o valor que sai e o que entra, e some com o mesmo valor.
        for (const [id, type, current, expected] of [
          ['p1', 'rpv', '10850', /^Este lançamento substitui o valor da requisição de R\$ 10\.850,00 por R\$ 500,00\. O processo guarda uma requisição só: para manter a atual, não salve este lançamento\.$/],
          ['p7', 'mensal', '800', /^Este lançamento substitui a mensalidade de R\$ 800,00 por R\$ 500,00\. O processo guarda uma mensalidade só: para manter a atual, não salve este lançamento\.$/],
          ['p6', 'fixo', '1200', /^Este lançamento substitui o valor fixo de R\$ 1\.200,00 por R\$ 500,00\. O processo guarda um valor fixo só: para manter o atual, não salve este lançamento\.$/]
        ]) {
          await page.locator('#newFinancialEntryButton').click();
          await chooseLink(page, id);
          await page.selectOption('#finTypeSelect', type);
          await page.fill('#finGrossInput', current);
          await noticeSettles(page);
          assert.equal(await page.locator('#finEntryNotice').isVisible(), false, `${label}: ${type} com o mesmo valor`);
          await page.fill('#finGrossInput', '500');
          await noticeSettles(page, expected);
          assert.deepEqual(await atOnce(), [true, true], `${label}: sem rolar a tela, o aviso de ${type} e o campo em uso estão à vista`);
          const same = await notice('#finEntryNotice');
          assert.match(same.text, expected, label);
          highlighted(same, `o aviso de ${type} sobre ${type}`);
          assert.match(await page.locator('#finFeePctHint').textContent(), type === 'rpv' ? /^Valem os honorários já informados no processo\. Para mudar, abra o processo\.$/ : /^Não se aplica a este tipo de lançamento\.$/, label);
          await shot(`${type}-em-${type}`, '#finEntryNotice');
          // Só o último é salvo.
          if (type !== 'fixo') await page.locator('#financialEntryCancel').click();
        }
        await page.locator('#financialEntryForm button[type="submit"]').click();
        await page.locator('#financialEntryBackdrop').waitFor({ state: 'hidden' });
        await page.evaluate(() => window.Atrium.Store.flush());
        // O mesmo valor em honorário quitado ou requisição repassada: o aviso acompanha a situação escolhida.
        for (const [id, type, value, settling, open, expected] of [
          ['p8', 'mensal', '800', 'quitado', 'pendente', 'Este lançamento volta a mensalidade de Quitado para Pendente. O processo guarda uma mensalidade só: para manter a atual, não salve este lançamento.'],
          ['p9', 'rpv', '10850', 'repassado', 'requisitado', 'Este lançamento volta a requisição de Repassado para Requisitado. O processo guarda uma requisição só: para manter a atual, não salve este lançamento.'],
          // "Em dia" não é quitação, mas sair dela faz o recibo descontar a mensalidade.
          ['p11', 'mensal', '800', 'em_dia', 'aguardando_exito', 'Este lançamento volta a mensalidade de Em dia para Pendente. Com "Pendente", a prestação de contas desconta R$ 800,00 do cliente, mesmo que ele já tenha pago. Se a mensalidade está em dia, escolha "Em dia".']
        ]) {
          await page.locator('#newFinancialEntryButton').click();
          await chooseLink(page, id);
          await page.selectOption('#finTypeSelect', type);
          await page.fill('#finGrossInput', value);
          await noticeSettles(page, /^Este lançamento volta/);
          const reopened = await notice('#finEntryNotice');
          assert.equal(reopened.text, expected, label);
          highlighted(reopened, `o aviso de ${type} ${settling}`);
          assert.deepEqual(await atOnce(), [true, true], `${label}: sem rolar a tela, o aviso de ${type} ${settling} e o campo em uso estão à vista`);
          await shot(`${type}-${settling}`, '#finEntryNotice');
          await page.selectOption('#finStatusSelect', settling);
          assert.equal(await page.locator('#finEntryNotice').isVisible(), false, `${label}: ${type} continua quitado`);
          await page.selectOption('#finStatusSelect', open);
          assert.equal(await page.locator('#finEntryNotice').isVisible(), true, label);
          await page.locator('#financialEntryCancel').click();
        }
        // A primeira requisição faz o êxito gravado deixar de contar: o aviso diz os dois valores, e o novo é o da prévia.
        await page.locator('#newFinancialEntryButton').click();
        await chooseLink(page, 'p10');
        await page.selectOption('#finTypeSelect', 'rpv');
        for (const [value, success] of [['10000', ''], ['20000', '6.000,00'], ['500', '150,00']]) {
          await page.fill('#finGrossInput', value);
          assert.equal((await page.locator('#finSumFee').textContent()).replaceAll('\u00a0', ' '), `R$ ${success || '3.000,00'}`, label);
          await noticeSettles(page, success ? new RegExp(success) : null);
          if (!success) { assert.equal(await page.locator('#finEntryNotice').isVisible(), false, `${label}: o previsto não muda`); continue; }
          const prevails = await notice('#finEntryNotice');
          assert.equal(prevails.text, `O previsto passa a ser 30% da requisição: R$ ${success}, e não o êxito gravado de R$ 3.000,00.`, label);
          highlighted(prevails, 'o aviso da primeira requisição');
        }
        await shot('primeira-requisicao', '#finEntryNotice');
        await page.locator('#financialEntryCancel').click();
        // Digitando algarismo por algarismo, o leitor de tela recebe só o texto final, e o valor já gravado não gera nenhum.
        for (const [id, type, value, said] of [
          ['p9', 'rpv', '10850', ['Este lançamento volta a requisição de Repassado para Requisitado. O processo guarda uma requisição só: para manter a atual, não salve este lançamento.']],
          ['p7', 'mensal', '800', []],
          ['p10', 'rpv', '20000', ['O previsto passa a ser 30% da requisição: R$ 6.000,00, e não o êxito gravado de R$ 3.000,00.']]
        ]) {
          await page.locator('#newFinancialEntryButton').click();
          await chooseLink(page, id);
          await page.selectOption('#finTypeSelect', type);
          await page.evaluate(() => {
            const region = document.getElementById('finEntryNotice');
            window.noticeSaid = [];
            window.noticeWatch?.disconnect();
            window.noticeWatch = new MutationObserver(() => window.noticeSaid.push(region.textContent.replaceAll('\u00a0', ' ')));
            window.noticeWatch.observe(region, { childList: true, characterData: true, subtree: true });
          });
          await page.locator('#finGrossInput').pressSequentially(value, { delay: 120 });
          assert.deepEqual(await page.evaluate(() => window.noticeSaid), [], `${label}: ${type} ${value}, nada durante a digitação`);
          await noticeSettles(page);
          assert.deepEqual(await page.evaluate(() => window.noticeSaid), said, `${label}: ${type} ${value}, depois da pausa`);
          assert.deepEqual(await atOnce().then(([shown, field]) => [shown || !said.length, field]), [true, true], `${label}: ${type} ${value}, o aviso e o campo em uso estão à vista`);
          await page.locator('#financialEntryCancel').click();
        }
        const saved = Object.fromEntries((await read()).processes.map(item => [item.id, [item.feeType, item.feePercentage ?? null, item.feeAmount ?? null, item.feeMonthly ?? null]]));
        assert.deepEqual(saved, { p11: ['mensal', null, null, 800], p10: ['exito', 30, 3000, null], p8: ['mensal', null, null, 800], p9: ['exito', 30, 3000, null], p6: ['fixo', null, 500, null], p7: ['mensal', null, null, 800], p1: ['exito', 30, 3000, null], p2: ['exito', 12.5, 2500, null], p3: ['misto', 12.5, 1200, 800], p4: ['fixo', 0, null, null], p5: ['exito', 30, 3000, null] }, label);
      });
    }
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
