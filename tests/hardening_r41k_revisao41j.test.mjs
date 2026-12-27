/**
 * Rodada 41K — observações da revisão da 41J: REV41J-OBS-01 a OBS-04. A OBS-05 é das próprias suítes que venceram.
 *
 * Servidor, Store, formulários e código de `js/portal.js` reais. O leiaute é conferido pelo CSS que a página carrega
 * (`css-cascade.mjs`); isso não substitui a conferência visual. Dados sintéticos, sem navegador e sem rede externa.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createModal } from '../js/components/modal.js';
import { KEPT_FINANCE_MESSAGE, REFUSED_FINANCE_MESSAGE, refusalNotice } from '../js/core/client-reconciliation.js';
import * as planAccess from '../js/core/plan-access.js';
import { collectionKey } from '../js/core/office-scope.js';
import { isoDate, uid } from '../js/core/store.js';
import { createDashboardFeature } from '../js/features/dashboard.js';
import { savedAndRefused } from '../js/features/importer.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { createTasksFeature } from '../js/features/tasks.js';
import { renderTaskCard, renderTaskListRow } from '../js/views/ui-v2/tasks-presenter.js';
import { canReadAuditTrail, canWriteFinancial, isSecretaryWorkspaceRestricted } from '../lib/office/access-control.mjs';
import { PROCESS_FINANCE_FIELDS } from '../lib/office/office-insights.mjs';
import { styleOf } from './css-cascade.mjs';
import { portalMethods } from './portal-methods.mjs';
import { ROLES } from './r40b-office.mjs';
import { openTab } from './r40h-tab.mjs';
import { scenario } from './r40i-office.mjs';

const { PROCESS_FINANCE_FORM_FIELDS, financeBlockReason, financeWriteBlock, hasProcessFinance, processFinanceWasRefused } = planAccess;
const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
const PRO = { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } };
const CASE = '5001111-04.2099.8.21.0001';
const officeCase = (id, more = {}) => ({ id, number: '', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', ...more });
const authOf = async (context, person) => {
  const status = await (await fetch(context.url('/api/auth/status'), { headers: person.headers })).json();
  return { currentWorkspace: status.workspace, currentUser: status.user };
};
const grant = async (context, people, name, permissionOverrides) => {
  const res = await fetch(context.url(`/api/office/members/${people[name].id}`), { method: 'PATCH', headers: { ...people.titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ permissionOverrides }) });
  assert.equal(res.status, 200, await res.clone().text());
};

// ============================================================================
// REV41J-OBS-01 — importar JSON
// ============================================================================

/** Escolhe o arquivo em Publicações, com a sessão `auth`, e devolve o aviso e o que a auditoria registrou. */
async function importJson(tab, auth, content) {
  const toasts = [];
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const { importJson: run } = portalMethods(['importJson'], {
    Store: tab.store, uid, isoDate, plural, collectionKey, savedAndRefused, ...planAccess, document: { getElementById: () => ({}) },
    financeBlockReason: () => financeBlockReason({ AtriumAuth: auth }), getTasksFeature: () => ({ removeTasksWhere() {}, upsertExternalTask: record => tab.store.upsert('tasks', record) })
  });
  await run.call({ toast: (message, type) => toasts.push([type, message]), renderAll() {} }, { text: async () => JSON.stringify(content) });
  assert.equal(toasts.length, 1, JSON.stringify(toasts));
  const [entry] = tab.store.state.audit.filter(({ action }) => action === 'Arquivo importado');
  return { type: toasts[0][0], text: toasts[0][1], audit: entry?.detail || '' };
}

test('REV41J-OBS-01: a tela conhece todos os campos financeiros que o servidor protege no processo', () => {
  assert.deepEqual([...planAccess.PROCESS_FINANCE_FIELDS].sort(), [...PROCESS_FINANCE_FIELDS].sort());
  const { number, ...rest } = planAccess.withoutProcessFinance({ number: CASE, ...Object.fromEntries(PROCESS_FINANCE_FIELDS.map(field => [field, 1])) });
  assert.deepEqual([number, rest], [CASE, {}]);
});

for (const pro of [false, true]) {
  test(`REV41J-OBS-01: ${pro ? 'com o Financeiro, o JSON grava os honorários sem aviso' : 'sem o Financeiro, o JSON diz quais honorários não foram gravados'}`, async () => {
    await scenario(async ({ context, people, read: stored, write, inBothModes }) => {
      const auth = await authOf(context, people.titular);
      const reason = financeBlockReason({ AtriumAuth: auth });
      assert.equal(Boolean(reason), !pro);
      await inBothModes(async mode => {
        await write({ processes: [officeCase('p-antigo', { number: CASE, feeType: 'fixo', feeAmount: 500 })], tasks: [{ id: 't1', title: 'Tarefa', status: 'triagem', processId: 'p-antigo', process: CASE, scope: 'office' }] });
        const tab = await openTab(people.titular, context.url);
        const one = await importJson(tab, auth, { processes: [{ id: 'n1', client: 'Bia Teste', feeType: 'fixo', feeAmount: 900, feeStatus: 'pendente', caseValue: 1000 }] });
        assert.equal(one.type, pro ? 'success' : 'warning', mode);
        assert.equal(one.text, `1 registro importado.${pro ? '' : ` 1 processo do arquivo tem honorários que não foram gravados. ${reason}`}`);
        assert.equal(one.audit, one.text.replace('importado', 'adicionado'), 'a auditoria diz o mesmo que a tela');
        let record = (await stored()).processes.find(({ id }) => id === 'n1');
        assert.deepEqual([record.client, record.caseValue, record.feeAmount, record.feeType], ['Bia Teste', 1000, pro ? 900 : undefined, pro ? 'fixo' : undefined]);
        assert.equal(tab.find('processes', 'n1').feeAmount, pro ? 900 : undefined, 'a tela mostra o que ficou gravado');

        // Número já cadastrado, em arquivo com outro identificador: o processo é o mesmo, com os honorários e a tarefa que tinha.
        const known = await importJson(tab, auth, { processes: [{ id: 'outro', number: CASE, client: 'Ana Teste', stage: 'Recursal', feeAmount: 700 }] });
        assert.match(known.text, pro ? /^1 registro importado\.$/ : /1 processo do arquivo tem honorários que não foram gravados/);
        const same = (await stored()).processes.filter(({ number }) => number === CASE);
        assert.deepEqual(same.map(({ id, stage, feeType, feeAmount }) => [id, stage, feeType, feeAmount]), [['p-antigo', 'Recursal', 'fixo', pro ? 700 : 500]]);

        // Só conta quem perdeu dado: situação sozinha, lista vazia e valor igual ao gravado não perdem nada.
        const mixed = await importJson(tab, auth, { processes: [
          { id: 'm1', client: 'Caio Teste', requisitionType: 'rpv', requisitionAmount: 1000 }, { id: 'm2', client: 'Davi Teste', receipts: [{ id: 'r1', amount: 10 }] },
          { id: 'm3', client: 'Elis Teste', feeStatus: 'em_dia', expenses: [], feeInstallments: [], feePercentage: null }, { id: 'p-antigo', number: CASE, client: 'Ana Teste', feeType: 'fixo', feeAmount: pro ? 700 : 500 }
        ] });
        assert.equal(mixed.text, `4 registros importados.${pro ? '' : ` 2 processos do arquivo têm honorários que não foram gravados. ${reason}`}`);
        record = (await stored()).processes.find(({ id }) => id === 'm2');
        assert.equal(record.receipts?.length, pro ? 1 : undefined);

        // Tela aberta antes da troca de plano: ela não sabe o motivo, mas não anuncia sucesso.
        const late = await importJson(tab, { ...auth, currentWorkspace: { financeIncluded: true } }, { processes: [{ id: 'n2', client: 'Fábio Teste', feeAmount: 300 }] });
        assert.equal(late.text, `1 registro importado.${pro ? '' : ' 1 processo do arquivo tem honorários que não foram gravados. O servidor não aceitou esses dados.'}`);
        assert.equal(late.type, pro ? 'success' : 'warning');
      });
    }, [], pro ? PRO : {});
  });
}

test('REV41J-OBS-01: a frase do JSON é a da planilha', async () => {
  const portal = await read('js/portal.js');
  assert.match(portal, /'processo da planilha tem', 'processos da planilha têm'\)\} honorários que não serão gravados\. \$\{reason\}/);
  assert.match(portal, /'processo do arquivo tem', 'processos do arquivo têm'\)\} honorários que não foram gravados\. \$\{financeReason \|\| /);
});

// ============================================================================
// REV41J-OBS-02 — secretária com a permissão avulsa
// ============================================================================

const formOf = (tab, auth) => {
  const opened = [];
  const feature = createProcessesFeature({
    store: tab.store, windowRef: { AtriumAuth: auth }, documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'v2' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders: () => {}, openModal: (...args) => opened.push(args), showToast: () => {}, secureFetch: async () => ({ ok: true, json: async () => ({}) }),
    getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false, exportJson: () => {}
  });
  feature.render = () => [];
  return { feature, open(defaults) { feature.openProcessModal(defaults); const [, , , fields, values] = opened.at(-1); return { fields, defaults: values }; } };
};
const financeOf = fields => fields.filter(({ name }) => PROCESS_FINANCE_FORM_FIELDS.includes(name));

test('REV41J-OBS-02: a tela bloqueia o financeiro exatamente para quem o servidor bloqueia', () => {
  let blocked = 0;
  for (const officeRoleId of ['secretary', ' Secretary ', 'intern', 'finance', 'associate', '']) {
    for (const role of ['collaborator', 'admin', 'master_admin', '']) {
      for (const isPrincipal of [false, true]) {
        for (const permissions of [[], ['finance.write'], ['office.manage'], ['finance.read'], ['finance.write', 'office.manage']]) {
          const user = { officeRoleId, role, isPrincipal, permissions };
          const writes = canWriteFinancial(user) && !isSecretaryWorkspaceRestricted(user);
          assert.equal(financeWriteBlock({ AtriumAuth: { currentWorkspace: { financeIncluded: true }, currentUser: user } }), writes ? '' : 'permission', JSON.stringify(user));
          assert.equal(planAccess.isSecretaryRestricted(user), isSecretaryWorkspaceRestricted(user), JSON.stringify(user));
          blocked += writes ? 0 : 1;
        }
      }
    }
  }
  assert.ok(blocked > 20);
});

test('REV41J-OBS-02: a secretária com `finance.write` não recebe campo que o servidor descarta', async () => {
  await scenario(async ({ context, people, read: stored, write, inBothModes }) => {
    await grant(context, people, 'secretaria', ['finance.write']);
    const auth = await authOf(context, people.secretaria);
    assert.ok(auth.currentUser.permissions.includes('finance.write'));
    await inBothModes(async mode => {
      await write({ processes: [officeCase('p-antigo', { feeType: 'fixo', feeAmount: 500, responsibleUserIds: [people.secretaria.id] })] });
      const tab = await openTab(people.secretaria, context.url);
      const form = formOf(tab, auth);
      const fresh = form.open();
      assert.deepEqual(financeOf(fresh.fields), [], mode);
      assert.equal(fresh.fields.find(({ type }) => type === 'notice').label, financeBlockReason({ AtriumAuth: auth }));
      const current = tab.find('processes', 'p-antigo');
      assert.equal(current.feeAmount, undefined, 'o servidor não mostra honorários à secretária');
      form.feature.saveProcess({ number: '', client: 'Ana Teste', stage: 'Recursal' }, form.open(current).defaults);
      assert.deepEqual(await tab.flush(), []);
      const imported = await importJson(tab, auth, { processes: [{ id: 'n1', client: 'Bia Teste', feeAmount: 900 }] });
      assert.equal(imported.text, `1 registro importado. 1 processo do arquivo tem honorários que não foram gravados. ${financeBlockReason({ AtriumAuth: auth })}`);
      const { processes } = await stored();
      assert.deepEqual(processes.map(({ id, stage, feeAmount }) => [id, stage, feeAmount]).sort(), [['n1', undefined, undefined], ['p-antigo', 'Recursal', 500]]);
    });
  }, ['secretaria'], PRO);
});

// ============================================================================
// REV41J-OBS-03 — honorário apagado em tela desatualizada
// ============================================================================

test('REV41J-OBS-03: valor apagado que continua gravado também foi recusado', () => {
  const before = { feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente' };
  for (const empty of [undefined, null, '']) assert.equal(processFinanceWasRefused(before, { ...before, feeAmount: empty }, before), true);
  assert.equal(processFinanceWasRefused(before, { feeStatus: 'pendente' }, before), true, 'apagou tudo o que havia');
  assert.equal(processFinanceWasRefused({ feeStatus: 'pendente' }, { feeStatus: 'pendente' }, before), false, 'o servidor aceitou apagar');
  assert.equal(processFinanceWasRefused(before, before, before), false);
  assert.equal(processFinanceWasRefused(before, { feeAmount: '' }, {}), false, 'a pessoa não viu nem apagou esse valor');
  assert.equal(processFinanceWasRefused(null, {}, before), false);
});

for (const pro of [false, true]) {
  test(`REV41J-OBS-03: ${pro ? 'com o Financeiro, apagar o honorário vale' : 'tela aberta antes de perder o Financeiro avisa que o honorário continua'}`, async () => {
    await scenario(async ({ context, people, read: stored, write, inBothModes }) => {
      const { currentUser } = await authOf(context, people.titular);
      await inBothModes(async mode => {
        const kept = { feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente', caseValue: 1000 };
        const edit = async change => {
          await write({ processes: [officeCase('p-antigo', kept)] });
          const tab = await openTab(people.titular, context.url);
          const form = formOf(tab, { currentWorkspace: { financeIncluded: true }, currentUser });
          const opened = form.open(tab.find('processes', 'p-antigo'));
          const before = { ...opened.defaults };
          const sent = { ...form.feature.saveProcess({ number: '', client: 'Ana Teste', feeType: 'fixo', feeAmount: '500', feeStatus: 'pendente', caseValue: '1000', ...change }, opened.defaults) };
          await tab.flush();
          const { feeType, feeAmount, stage } = (await stored()).processes.find(({ id }) => id === 'p-antigo');
          return [refusalNotice(tab.store, 'processes', sent, before)?.message ?? null, feeType || '', feeAmount ?? '', stage || ''];
        };
        assert.deepEqual(await edit({ feeAmount: '' }), pro ? [null, 'fixo', '', ''] : [KEPT_FINANCE_MESSAGE, 'fixo', 500, ''], mode);
        assert.deepEqual(await edit({ feeType: '', feeAmount: '' }), pro ? [null, '', '', ''] : [KEPT_FINANCE_MESSAGE, 'fixo', 500, '']);
        assert.deepEqual(await edit({ feeAmount: '700' }), pro ? [null, 'fixo', 700, ''] : [KEPT_FINANCE_MESSAGE, 'fixo', 500, '']);
        assert.deepEqual(await edit({ stage: 'Recursal', caseValue: '' }), [null, 'fixo', 500, 'Recursal'], 'sem mexer nos honorários não há aviso');
      });
    }, [], pro ? PRO : {});
  });
}

test('REV41J-OBS-03: o formulário informa como o registro estava antes da edição', async () => {
  assert.notEqual(KEPT_FINANCE_MESSAGE, REFUSED_FINANCE_MESSAGE);
  const portal = await read('js/portal.js');
  const [taken, flushed, used] = ['const recordBefore = { ...this.modalMode.defaults };', "message: 'Não foi possível salvar: o mesmo dado mudou em outro lugar.", 'refusalNotice(Store, clientCollection, sentRecord, recordBefore)'].map(text => portal.indexOf(text));
  assert.ok(taken > 0 && taken < flushed && flushed < used, `${taken} ${flushed} ${used}`);
});

// ============================================================================
// REV41J-OBS-04 — proteções que estavam sem teste
// ============================================================================

const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));

/** Monta o formulário de verdade, em uma página de mentira, e devolve o HTML dos campos. */
function mount(mode, fields, defaults) {
  const nodes = new Map();
  const node = id => nodes.get(id) || nodes.set(id, {
    id, innerHTML: '', textContent: '', hidden: false, dataset: {}, style: {}, classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, before() {}, contains: () => true, querySelector: () => null, querySelectorAll: () => []
  }).get(id);
  const saved = Object.fromEntries(['document', 'CSS', 'setTimeout'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { activeElement: null, body: node('body'), documentElement: { dataset: { ui: 'v2' } }, getElementById: node, querySelector: node, querySelectorAll: () => [], createElement: node, addEventListener() {} } });
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: String } });
  Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: () => 0 });
  try {
    createModal({ escapeHtml }).open(mode, 'Editar processo', '', fields, defaults);
    return node('modalFields').innerHTML;
  } finally {
    for (const [name, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  }
}
const controlOf = (html, name) => new RegExp(`<(?:input|select|textarea)[^>]* name="${name}"[^>]*>`).exec(html)?.[0] || '';

test('REV41J-OBS-04: honorário só para consulta aparece desativado, e o motivo não é um campo', () => {
  const kept = officeCase('p1', { feeType: 'fixo', feeAmount: 500, feeNotes: 'Combinado', requisitionType: 'rpv', caseValue: 1000 });
  const tab = { store: { state: { processes: [kept], contacts: [], tasks: [], configuration: {} } } };
  const auth = included => ({ currentWorkspace: { financeIncluded: included }, currentUser: { permissions: ['finance.write'] } });
  const formHtml = included => { const { fields, defaults } = formOf(tab, auth(included)).open(kept); return { fields, html: mount('process', fields, defaults) }; };

  const blocked = formHtml(false);
  const kinds = new Set();
  for (const { name, type } of financeOf(blocked.fields)) {
    const control = controlOf(blocked.html, name);
    assert.match(control, / disabled[ >]/, `${name}: ${control}`);
    kinds.add(type === 'select' || type === 'textarea' ? type : 'input');
  }
  assert.deepEqual([...kinds].sort(), ['input', 'select', 'textarea'], 'os três tipos de campo foram conferidos');
  for (const name of ['client', 'caseValue', 'stage']) assert.doesNotMatch(controlOf(blocked.html, name), / disabled[ >]/, `${name} continua editável`);
  const reason = escapeHtml(blocked.fields.find(({ type }) => type === 'notice').label);
  assert.ok(reason.length > 40);
  assert.ok(blocked.html.includes(`<p class="field field-notice full" id="field-financeNotice">${reason}</p>`), 'o aviso é texto');
  assert.equal(blocked.html.split(reason).length - 1, 1);
  assert.equal(controlOf(blocked.html, 'financeNotice'), '', 'o aviso não vai no envio');

  const free = formHtml(true);
  assert.equal(financeOf(free.fields).length, PROCESS_FINANCE_FORM_FIELDS.length);
  assert.doesNotMatch(free.html, / disabled[ >]|field-notice/);
});

test('REV41J-OBS-04: a exportação da auditoria aparece só para quem o servidor autoriza', async () => {
  const names = Object.keys(ROLES);
  await scenario(async ({ context, people, inBothModes }) => {
    const shownTo = user => {
      const audit = [];
      const documentRef = {
        documentElement: { dataset: {} },
        querySelectorAll: selector => (selector.includes('#btnExportAuditLog') ? [0, 1, 2].map(() => ({ classList: { toggle: (name, on) => audit.push([name, on]) } })) : [])
      };
      const app = portalMethods(['isSecretaryRestricted', 'canExportAudit', 'isJudicialIntegrationRestricted', 'applyRoleNavigation'], { document: documentRef, window: {}, isSecretaryRestricted: planAccess.isSecretaryRestricted });
      app.applyRoleNavigation(user);
      assert.equal(audit.length, 3);
      assert.ok(audit.every(([name, on]) => name === 'hidden' && on === audit[0][1]));
      return !audit[0][1];
    };
    const compare = async label => {
      const seen = {};
      for (const [name, person] of Object.entries(people)) {
        const [{ currentUser }, response] = await Promise.all([authOf(context, person), fetch(context.url('/api/audit/export'), { headers: person.headers })]);
        assert.ok([200, 403].includes(response.status), `${name}: ${response.status}`);
        seen[name] = shownTo(currentUser);
        assert.equal(seen[name], response.status === 200, `${label}: ${name}`);
        assert.equal(seen[name], canReadAuditTrail(currentUser) && !isSecretaryWorkspaceRestricted(currentUser), name);
      }
      return seen;
    };
    await inBothModes(async mode => {
      const seen = await compare(mode);
      assert.equal(Object.keys(seen).length, names.length + 1);
      assert.deepEqual([seen.titular, seen.gestor, seen.secretaria, seen.estagiario], [true, true, false, false]);
    });
    // Com a permissão avulsa, o estagiário passa a exportar; a secretária, não.
    for (const name of ['secretaria', 'estagiario']) await grant(context, people, name, ['audit.read']);
    await inBothModes(async mode => {
      const seen = await compare(`${mode}, com audit.read`);
      assert.deepEqual([seen.secretaria, seen.estagiario], [false, true]);
    });
    assert.equal(shownTo(null), false);
  }, names);
  const page = await read('index.html');
  const view = page.slice(page.indexOf('id="view-audit"'), page.indexOf('</section>', page.indexOf('id="view-audit"')));
  for (const part of ['id="btnExportAuditLog"', 'audit-export-note', 'audit-export-hint']) assert.ok(view.includes(part), part);
});

test('REV41J-OBS-04: pontos aparecem com vírgula em Tarefas e no Painel', () => {
  delete globalThis.KellerAuth; // sessão deixada pelas abas dos testes anteriores
  const task = { id: 't1', title: 'Contestação', status: 'triagem', points: 1.5, priority: 'normal', deadline: '2099-01-02', responsible: 'Ana Teste' };
  const columns = [{ id: 'triagem', title: 'Triagem', color: '#DFBE6A' }];
  const common = { escapeHtml, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, daysUntil: () => 5, initials: () => 'AT' };
  const audits = [];
  const opened = [];
  const elements = { dashboardTaskList: { innerHTML: '', querySelectorAll: () => [], addEventListener() {} } };
  const documentRef = { getElementById: id => elements[id] || null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'classic' } } };
  const store = {
    state: { tasks: [task], processes: [], contacts: [], intimations: [], terms: [], agenda: [], leads: [], settings: {}, configuration: { taskDefinitions: [{ name: 'Contestação', points: 2.5, area: 'Cível' }] } },
    upsert: (collection, record) => record, save() {}, audit: (action, detail) => audits.push(detail)
  };
  const options = { store, documentRef, windowRef: { clearInterval() {}, setInterval: () => 0 }, ...common, decodeHtmlEntities: String, isTerminalStatus: () => false, getCurrentUserName: () => 'Ana Teste', openModal: (...args) => opened.push(args[3]), closeModal() {}, showToast() {}, onRenderAll() {} };
  const tasks = createTasksFeature(options);
  tasks.saveTask({ ...task }, task);
  tasks.openTaskModal({});
  createDashboardFeature({ store, documentRef, ...common, formatCurrency: String, isTerminalStatus: () => false, getUntreatedCount: () => 0 }).renderTasks();
  const shown = {
    'cartão clássico': tasks.renderCard(task), 'auditoria da tarefa': audits.join(' '), 'modelos de tarefa': JSON.stringify(opened[0].map(({ options: list }) => list || [])),
    'lista de tarefas': renderTaskListRow({ task, columns, activeTaskId: null, elapsedLabel: '', sourceLabel: 'Interna', ...common }),
    'cartão de tarefas': renderTaskCard({ task, columns, activeTaskId: null, elapsedLabel: '', sourceLabel: 'Interna', ...common }),
    'tarefas do Painel': elements.dashboardTaskList.innerHTML
  };
  for (const [place, html] of Object.entries(shown)) {
    assert.match(html, /\b[12],5 (?:pts|pontos)/, `${place}: ${html.slice(0, 300)}`);
    assert.doesNotMatch(html, /\b[12]\.5 (?:pts|pontos)/, place);
  }
});

test('REV41J-OBS-04: o campo de senha de Configurações tem o estilo dos demais', () => {
  const form = 'section#view-configuration article.office-card form.office-form label';
  for (const viewport of [390, 861, 1250]) {
    const [password, text, other] = ['password', 'text', 'range'].map(type => styleOf(`${form} input[type="${type}"]`, viewport));
    assert.deepEqual(password, text, `${viewport} px`);
    assert.equal(password.width, '100%');
    assert.match(password.border, /^1px solid /);
    assert.notDeepEqual(other, password, 'a conferência distingue o tipo do campo');
  }
});

test('REV41J-OBS-04: Atendimentos mede a própria largura', async () => {
  const shell = 'section#view-leads div.leads-v2-shell';
  assert.match(await read('js/views/ui-v2/leads-presenter.js'), /<div class="leads-v2-shell">/);
  for (const viewport of [861, 901, 1250]) assert.equal(styleOf(shell, viewport).container, 'lead-shell / inline-size', `${viewport} px`);
  // Sem a medida própria, nenhuma regra de `@container lead-shell` valeria.
  const item = `${shell} div.lead-pipeline-item`;
  assert.equal(styleOf(item, 861, { 'lead-shell': 557 })['flex-direction'], 'column');
  assert.equal(styleOf(item, 861)['flex-direction'], undefined);
});
