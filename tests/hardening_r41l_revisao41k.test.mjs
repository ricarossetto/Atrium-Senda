/**
 * Rodada 41L — observações da revisão da 41K: REV41K-OBS-01 a OBS-05.
 *
 * Servidor, Store, formulário, regra de tarefas e `importJson` reais, nos dois modos de acesso. Dados sintéticos, sem
 * navegador e sem rede externa.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { PARTIAL_PROCESS_MESSAGE, RESTORED_RECORD_MESSAGE, refusalNotice } from '../js/core/client-reconciliation.js';
import { applyJsonImport } from '../js/core/json-import.js';
import { PROCESS_FINANCE_FORM_FIELDS, financeBlockReason, importedFinanceWasRefused } from '../js/core/plan-access.js';
import { isoDate } from '../js/core/store.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { projectFinancialProcess } from '../lib/office/access-control.mjs';
import { isPublicationRestrictedIn } from '../lib/publications/publication-workflow.mjs';
import { authOf, importJson } from './json-import-tab.mjs';
import { openTab } from './r40h-tab.mjs';
import { own, scenario } from './r40i-office.mjs';

const PRO = { env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } };
const CASE = '5001111-04.2099.8.21.0001';
const OTHER_CASE = '5002222-68.2099.8.21.0001';
const digits = value => value.replace(/\D/g, '');
const officeCase = (id, more = {}) => ({ id, number: '', client: 'Ana Teste', scope: 'office', assignmentStatus: 'assigned', ...more });
const byId = (list, id) => list.find(item => item.id === id);
const pick = (record, fields) => Object.fromEntries(fields.map(field => [field, record?.[field]]));

/** Registros completos, com tudo o que o arquivo não vai trazer. */
const FULL = {
  processes: officeCase('p1', {
    number: CASE, secrecy: true, secrecyManual: true, monitoring: 'paused', lastMovement: 'Sentença publicada', lastMovementAt: '2098-05-04', source: 'eproc', court: 'TJRS',
    courtUnit: '1ª Vara Cível', stage: 'Inicial', registeredAt: '2098-01-02', createdAt: '2098-01-02T10:00:00.000Z', notes: 'Anotação', originNumbers: ['029/1.12.0001234-5'], caseValue: 1000
  }),
  tasks: { id: 't1', title: 'Contestação', description: 'Minuta', status: 'concluida', priority: 'urgente', responsible: 'Pessoa Teste titular', deadline: '2099-02-03', completedAt: '2098-02-01T10:00:00.000Z', source: 'Interna', notes: 'Feita', processId: 'p1', process: CASE, client: 'Ana Teste', createdAt: '2098-01-03T10:00:00.000Z', scope: 'office' },
  agenda: { id: 'a1', title: 'Audiência de instrução', date: '2099-04-05', time: '14:30', location: 'Sala 2', source: 'Interna', processId: 'p1', process: CASE, client: 'Ana Teste', createdAt: '2098-01-04T10:00:00.000Z', scope: 'office' },
  intimations: { id: 'i1', title: 'Sentença', text: 'Texto sintético da sentença', status: 'lida', unread: false, treatmentStatus: 'in_review', source: 'djen', publishedAt: '2098-05-04', court: 'TJRS', term: 'Advogada Teste', processId: 'p1', process: CASE, client: 'Ana Teste', createdAt: '2098-05-04T10:00:00.000Z', scope: 'office' }
};
const COLLECTIONS = Object.keys(FULL);
const seedFull = () => structuredClone(Object.fromEntries(COLLECTIONS.map(collection => [collection, [FULL[collection]]])));
const known = (state, collection) => pick(byId(state[collection], FULL[collection].id), Object.keys(FULL[collection]));

// ============================================================================
// REV41K-OBS-02 — o arquivo só muda o que traz
// ============================================================================

test('REV41K-OBS-02: registro já cadastrado muda só no que o arquivo traz, nos quatro tipos', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    await inBothModes(async mode => {
      // [campo do arquivo, valor] por tipo: um dado qualquer, para o registro ser alterado de verdade.
      const changes = { processes: { stage: 'Recursal' }, tasks: { description: 'Minuta revista' }, agenda: { location: 'Sala 9' }, intimations: { court: 'TRF4' } };
      for (const collection of COLLECTIONS) {
        await write(seedFull());
        const tab = await openTab(people.titular, context.url);
        const before = await read();
        const result = await importJson(tab, auth, { [collection]: [{ id: FULL[collection].id, ...changes[collection] }] });
        assert.deepEqual([result.type, result.text], ['success', '1 registro importado.'], `${mode} ${collection}`);
        const after = await read();
        for (const name of COLLECTIONS) {
          assert.equal(after[name].length, 1, `${mode} ${collection}: ${name}`);
          assert.deepEqual(known(after, name), { ...known(before, name), ...(name === collection ? changes[name] : {}) }, `${mode} ${collection}: ${name}`);
        }
        assert.deepEqual(known(tab.store.state, collection), known(after, collection), 'a tela mostra o que ficou gravado');
        const [publication] = after.intimations;
        assert.equal(isPublicationRestrictedIn(after.processes, publication), true, `${mode} ${collection}: a publicação do processo sigiloso continua restrita`);
      }
      // O processo também é reconhecido pelo número, sem identificador ou com o de outra instalação.
      for (const identity of [{}, { id: 'arq' }]) {
        await write(seedFull());
        const tab = await openTab(people.titular, context.url);
        await importJson(tab, auth, { processes: [{ ...identity, number: CASE, stage: 'Recursal' }] });
        const after = await read();
        assert.deepEqual(after.processes.map(process => known({ processes: [process] }, 'processes')), [{ ...FULL.processes, stage: 'Recursal' }], mode);
        assert.equal(isPublicationRestrictedIn(after.processes, after.intimations[0]), true);
      }
    });
  }, [], PRO);
});

test('REV41K-OBS-02: o que o arquivo traz continua sendo gravado, e campo vazio não apaga', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    await inBothModes(async mode => {
      await write(seedFull());
      const tab = await openTab(people.titular, context.url);
      const sent = {
        processes: { id: 'p1', client: 'Bia Teste', secrecy: false, monitoring: 'active', lastMovement: 'Acórdão', lastMovementAt: '2098-06-01', source: 'PJe', number: OTHER_CASE },
        agenda: { id: 'a1', title: 'Audiência de conciliação', date: '2099-05-06' },
        intimations: { id: 'i1', title: 'Sentença retificada', description: 'Texto sintético retificado', unread: true, publishedAt: '2098-05-05' },
        tasks: { id: 't1', title: 'Contestação e reconvenção', description: 'Nova minuta' }
      };
      const result = await importJson(tab, auth, Object.fromEntries(COLLECTIONS.map(collection => [collection, [sent[collection]]])));
      assert.deepEqual([result.type, result.text], ['success', '4 registros importados.'], mode);
      let after = await read();
      for (const collection of COLLECTIONS) {
        const { description, ...rest } = sent[collection];
        const expected = collection === 'intimations' ? { ...rest, text: description } : sent[collection];
        assert.deepEqual(pick(byId(after[collection], expected.id), Object.keys(expected)), expected, `${mode} ${collection}`);
      }
      assert.equal(isPublicationRestrictedIn(after.processes, after.intimations[0]), false, 'o arquivo que informa o sigilo vale');

      // Vazio, nulo e lista vazia não são dado: o que estava cadastrado fica.
      await write(seedFull());
      const again = await openTab(people.titular, context.url);
      const empty = Object.fromEntries(COLLECTIONS.map(collection => [collection, [Object.fromEntries(Object.keys(FULL[collection]).map((field, index) => [field, field === 'id' ? FULL[collection].id : ['', null, []][index % 3]]))]]));
      await importJson(again, auth, empty);
      after = await read();
      for (const collection of COLLECTIONS) assert.deepEqual(known(after, collection), FULL[collection], `${mode} ${collection}: vazio`);
    });
  }, [], PRO);
});

test('REV41K-OBS-02: tarefa cadastrada mantém situação, prazo e responsável, e a tela diz isso', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    await inBothModes(async mode => {
      for (const externalId of [undefined, 'fonte:1']) {
        await write({ ...seedFull(), tasks: [{ ...FULL.tasks, ...(externalId ? { externalId } : {}) }] });
        const tab = await openTab(people.titular, context.url);
        const result = await importJson(tab, auth, { tasks: [{ id: 't1', title: 'Contestação revista', status: 'triagem', deadline: '2099-12-31', responsible: 'Outra Pessoa' }] });
        assert.equal(result.text, '1 registro importado. 1 tarefa já cadastrada mantém a situação, o prazo, a prioridade, o responsável e as anotações que tinha: o arquivo não altera esses dados.', mode);
        assert.deepEqual([result.type, result.audit], ['warning', result.text.replace('importado', 'adicionado')]);
        const after = await read();
        assert.deepEqual(after.tasks.map(task => known({ tasks: [task] }, 'tasks')), [{ ...FULL.tasks, title: 'Contestação revista' }], `${mode} ${externalId}`);
        // Com os mesmos valores, nada foi perdido: não há aviso.
        const same = await importJson(tab, auth, { tasks: [{ id: 't1', status: 'concluida', deadline: '2099-02-03' }] });
        assert.deepEqual([same.type, same.text], ['success', '1 registro importado.']);
      }
    });
  }, [], PRO);
});

test('REV41K-OBS-02: registro novo recebe os valores iniciais, e lista simples de publicações segue a mesma regra', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    await inBothModes(async mode => {
      await write(seedFull());
      const tab = await openTab(people.titular, context.url);
      const today = isoDate();
      const result = await importJson(tab, auth, { processes: [{ id: 'n1', client: null }], tasks: [{ id: 'n2', title: '' }], agenda: [{ id: 'n3' }], intimations: [{ id: 'n4' }] });
      assert.equal(result.text, '4 registros importados.', mode);
      let after = await read();
      assert.deepEqual(pick(byId(after.processes, 'n1'), ['client', 'secrecy', 'monitoring', 'source', 'lastMovement', 'lastMovementAt']), { client: 'Cliente não informado', secrecy: false, monitoring: 'active', source: 'Arquivo JSON', lastMovement: 'Importado via JSON', lastMovementAt: today });
      assert.deepEqual(pick(byId(after.tasks, 'n2'), ['title', 'status', 'priority', 'source']), { title: 'Tarefa importada', status: 'triagem', priority: 'normal', source: 'Arquivo JSON' });
      assert.deepEqual(pick(byId(after.agenda, 'n3'), ['title', 'date', 'source']), { title: 'Compromisso importado', date: today, source: 'Arquivo JSON' });
      assert.deepEqual(pick(byId(after.intimations, 'n4'), ['title', 'unread', 'text', 'publishedAt', 'source']), { title: 'Intimação importada', unread: true, text: '', publishedAt: today, source: 'Arquivo JSON' });

      await importJson(tab, auth, [{ id: 'i1', title: 'Sentença retificada', campoQualquer: 'x' }, { title: 'Publicação nova' }, { semTitulo: true }]);
      after = await read();
      assert.deepEqual(known(after, 'intimations'), { ...FULL.intimations, title: 'Sentença retificada' }, mode);
      assert.equal(byId(after.intimations, 'i1').campoQualquer, undefined);
      assert.equal(after.intimations.length, 3);
      assert.equal(after.intimations.find(({ title }) => title === 'Publicação nova').unread, true);
    });
  }, [], PRO);
});

// ============================================================================
// REV41K-OBS-01 — vínculo com o processo do arquivo
// ============================================================================

const LINKED = ['tasks', 'agenda', 'intimations'];
const linkedFile = (processId, suffix = '') => ({
  tasks: [{ id: `ta${suffix}`, title: 'Tarefa do arquivo', processId }], agenda: [{ id: `ag${suffix}`, title: 'Compromisso do arquivo', date: '2099-01-02', processId }],
  intimations: [{ id: `in${suffix}`, title: 'Publicação do arquivo', processId }]
});

test('REV41K-OBS-01: tarefa, compromisso e publicação do arquivo acompanham o processo que já estava cadastrado', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    await inBothModes(async mode => {
      for (const name of ['titular', 'associada']) {
        const auth = await authOf(context, people[name]);
        const mine = { responsibleUserIds: [people[name].id] };
        await write({
          processes: [officeCase('p1', { number: CASE, ...mine }), officeCase('p9', { number: '', client: 'Sem Número Teste', ...mine })],
          tasks: [{ id: 't-antiga', title: 'Tarefa antiga', status: 'triagem', processId: 'p1', scope: 'office' }, { id: 't-outra', title: 'De outro processo', status: 'triagem', processId: 'p9', scope: 'office' }]
        });
        const tab = await openTab(people[name], context.url);
        // Os registros vêm antes do processo no arquivo, e o número vem com outra pontuação: nada disso muda o vínculo.
        const result = await importJson(tab, auth, { ...linkedFile('arq'), processes: [{ id: 'arq', number: digits(CASE), client: 'Ana Teste' }] });
        const label = `${mode} ${name}`;
        assert.deepEqual([result.type, result.text], ['success', '4 registros importados.'], label);
        const after = await read();
        assert.deepEqual(after.processes.map(({ id }) => id).sort(), ['p1', 'p9'], label);
        for (const collection of LINKED) {
          const record = after[collection].find(({ title }) => / do arquivo$/.test(title));
          assert.equal(record?.processId, 'p1', `${label} ${collection}`);
        }
        assert.deepEqual(after.tasks.filter(({ id }) => id.startsWith('t-')).map(({ id, processId }) => [id, processId]).sort(), [['t-antiga', 'p1'], ['t-outra', 'p9']], 'os vínculos que já existiam continuam');

        // Registro já cadastrado, com o identificador do arquivo; e identificador que o arquivo não define fica como veio.
        await importJson(tab, auth, { processes: [{ id: 'arq', number: CASE }], tasks: [{ id: 't-antiga', description: 'x', processId: 'arq' }, { id: 't-nova', title: 'Do acervo', processId: 'p9' }] });
        const again = await read();
        assert.deepEqual(['t-antiga', 't-nova'].map(id => byId(again.tasks, id)?.processId), ['p1', 'p9'], label);
      }
    });
  }, ['associada'], PRO);
});

test('REV41K-OBS-01: processo novo e processo repetido no arquivo', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    await inBothModes(async mode => {
      for (const name of ['titular', 'associada']) {
        const auth = await authOf(context, people[name]);
        await write({});
        const tab = await openTab(people[name], context.url);
        const files = [linkedFile('novo', '1'), linkedFile('copia', '2')];
        const result = await importJson(tab, auth, {
          processes: [{ id: 'novo', number: digits(CASE), client: 'Ana Teste' }, { id: 'copia', number: CASE, stage: 'Recursal' }],
          ...Object.fromEntries(LINKED.map(collection => [collection, files.flatMap(file => file[collection])]))
        });
        assert.equal(result.text, '7 registros importados.', `${mode} ${name}`);
        const after = await read();
        assert.deepEqual(after.processes.map(process => pick(process, ['id', 'number', 'client', 'stage'])), [{ id: 'novo', number: CASE, client: 'Ana Teste', stage: 'Recursal' }], 'um processo, com o número na forma oficial');
        for (const collection of LINKED) assert.deepEqual(after[collection].map(({ processId }) => processId), ['novo', 'novo'], `${mode} ${name} ${collection}`);
      }
    });
  }, ['associada'], PRO);
});

// ============================================================================
// REV41K-OBS-03 — perfil Financeiro com o resumo do processo
// ============================================================================

const formOf = (tab, auth) => {
  const opened = [];
  const toasts = [];
  const submit = { hidden: false };
  const feature = createProcessesFeature({
    store: tab.store, windowRef: { AtriumAuth: auth },
    documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: selector => (selector === '#modalForm footer .button.gold' ? submit : null), documentElement: { dataset: { ui: 'v2' } } },
    normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders: () => {}, openModal: (...args) => opened.push(args), showToast: (text, kind) => toasts.push([kind, text]), secureFetch: async () => ({ ok: true, json: async () => ({}) }),
    getLinkedTasks: () => [], getLinkedIntimations: () => [], isTerminalStatus: () => false, exportJson: () => {}, confirmProcessDeletion: number => number
  });
  feature.render = () => [];
  return { feature, toasts, open(item) { submit.hidden = false; feature.openProcessModal(item); const [, , , fields, defaults, top] = opened.at(-1); return { fields, defaults, top, canSubmit: !submit.hidden }; } };
};
const HIDDEN_CASE = officeCase('p1', { number: CASE, stage: 'Inicial', courtUnit: '1ª Vara Cível', secrecy: true, lastMovement: 'Sentença publicada', feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente' });
const summaryView = async (tab, stored) => [pick(tab.find('processes', 'p1'), ['stage', 'feeAmount']), pick(byId((await stored()).processes, 'p1'), ['stage', 'courtUnit', 'secrecy', 'lastMovement', 'feeAmount', 'financeSummary'])];

for (const pro of [true, false]) {
  test(`REV41K-OBS-03: ${pro ? 'com' : 'sem'} o Financeiro na edição, quem recebe o resumo só edita o que é gravado, e a recusa aparece`, async () => {
    await scenario(async ({ context, people, read, write, inBothModes }) => {
      const auth = await authOf(context, people.financeiro);
      await inBothModes(async mode => {
        const summary = mode === 'enforced';
        await write({ audit: [], processes: [HIDDEN_CASE] });
        const tab = await openTab(people.financeiro, context.url);
        assert.equal(Boolean(tab.find('processes', 'p1').financeSummary), summary, mode);
        assert.deepEqual(await tab.flush(), [], 'gravar sem mudar nada não gera recusa');
        const form = formOf(tab, auth);
        const opened = form.open(tab.find('processes', 'p1'));
        const editable = opened.fields.filter(({ type, disabled }) => type !== 'notice' && !disabled).map(({ name }) => name);
        if (summary) {
          assert.deepEqual(opened.fields.filter(({ type }) => type !== 'notice').map(({ name }) => name).sort(), [...PROCESS_FINANCE_FORM_FIELDS].sort());
          assert.deepEqual(editable.length, pro ? PROCESS_FINANCE_FORM_FIELDS.length : 0);
          assert.equal(opened.canSubmit, pro, 'sem campo que se possa gravar, não há botão de salvar');
          assert.match(opened.top, /Resumo financeiro do processo[\s\S]*5001111-04[\s\S]*Ana Teste[\s\S]*Os demais dados só podem ser alterados por quem acompanha o caso/);
          assert.doesNotMatch(opened.top, /Ainda não informado|Órgão não informado|accessKey/);
        } else {
          for (const name of ['stage', 'courtUnit', 'client']) assert.ok(editable.includes(name), name);
          assert.equal(opened.canSubmit, true);
          assert.match(opened.top, /Resumo rápido do processo/);
        }

        // O formulário grava os honorários e só eles.
        const before = { ...opened.defaults };
        const saved = form.feature.saveProcess({ ...(summary ? {} : { number: CASE, client: 'Ana Teste', stage: 'Inicial', courtUnit: '1ª Vara Cível', secrecy: 'true', lastMovement: 'Sentença publicada' }), feeType: 'fixo', feeAmount: '800', feeStatus: 'pendente' }, opened.defaults);
        if (summary && !pro) {
          assert.equal(saved, null);
          assert.deepEqual(form.toasts.at(-1), ['warning', financeBlockReason({ AtriumAuth: auth })]);
        } else {
          const sent = { ...saved };
          await tab.flush();
          assert.equal(refusalNotice(tab.store, 'processes', sent, before), null, mode);
        }
        const fee = pro ? 800 : 500;
        const stored = { stage: 'Inicial', courtUnit: '1ª Vara Cível', secrecy: true, lastMovement: 'Sentença publicada', feeAmount: fee, financeSummary: undefined };
        assert.deepEqual((await summaryView(tab, read))[1], stored, mode);
        if (summary && pro) assert.equal(form.feature.saveProcess({ feeAmount: '-1' }, opened.defaults), null, 'valor inválido não é gravado');

        // Tela antiga, que ainda envia a etapa: sozinha, junto com honorários, e o que ela carimba em toda edição.
        const edit = async change => {
          const sent = { ...tab.find('processes', 'p1'), updatedAt: new Date().toISOString(), ...change };
          tab.store.upsert('processes', sent);
          tab.store.audit('Processo atualizado', change.stage || 'honorários', { type: 'process', id: 'p1' });
          await tab.flush();
          return [refusalNotice(tab.store, 'processes', sent, { ...HIDDEN_CASE, feeAmount: fee })?.message ?? null, ...await summaryView(tab, read)];
        };
        const [alone, screen, disk] = await edit({ stage: 'Recursal' });
        assert.equal(alone, summary ? RESTORED_RECORD_MESSAGE : null, mode);
        assert.deepEqual([screen.stage, disk.stage], summary ? [undefined, 'Inicial'] : ['Recursal', 'Recursal'], 'a tela mostra o que ficou gravado');
        const { audit } = await read();
        assert.equal(audit.some(({ detail }) => detail === 'Recursal'), !summary, 'a edição recusada não fica na auditoria');
        const [both, , after] = await edit({ stage: 'Execução', feeAmount: 900 });
        if (summary) assert.equal(both, pro ? PARTIAL_PROCESS_MESSAGE : RESTORED_RECORD_MESSAGE);
        assert.deepEqual([after.stage, after.feeAmount], [summary ? 'Inicial' : 'Execução', pro ? 900 : 500]);
        if (pro) assert.equal((await edit({ feeAmount: 950, financialUpdatedAt: 'x', secrecy: false, responsibleUserIds: [], notes: '' }))[0], null, 'valor vazio não é alteração');

        // Andamento e exclusão pelo resumo param antes, com explicação.
        if (summary) {
          const count = form.toasts.length;
          const item = tab.find('processes', 'p1');
          assert.equal(form.feature.openMovementModal(item), false);
          assert.equal(await form.feature.deleteProcess(item), false);
          assert.equal(form.toasts.slice(count).filter(([kind, text]) => kind === 'warning' && /resumo financeiro/.test(text)).length, 2);
          assert.ok(byId((await read()).processes, 'p1'));
        }
      });
    }, ['financeiro'], pro ? PRO : {});
  });
}

test('REV41K-OBS-03: a importação de JSON pelo perfil Financeiro diz o que não foi gravado', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.financeiro);
    await inBothModes(async mode => {
      if (mode !== 'enforced') return;
      await write({ processes: [HIDDEN_CASE] });
      const tab = await openTab(people.financeiro, context.url);
      const both = await importJson(tab, auth, { processes: [{ id: 'arq', number: CASE, stage: 'Recursal', feeAmount: 700 }] });
      assert.deepEqual([both.type, both.text], ['warning', '1 registro importado. 1 processo já cadastrado recebeu só os dados financeiros, porque seu perfil não altera os demais.']);
      assert.deepEqual((await summaryView(tab, read))[1], { ...pick(HIDDEN_CASE, ['stage', 'courtUnit', 'secrecy', 'lastMovement']), feeAmount: 700, financeSummary: undefined });
      const alone = await importJson(tab, auth, { processes: [{ number: CASE, stage: 'Recursal' }] });
      assert.deepEqual([alone.type, alone.text], ['warning', 'Nenhum registro importado. 1 registro não foi gravado, porque seu acesso não permite.']);
      const only = await importJson(tab, auth, { processes: [{ number: CASE, feeAmount: 750 }] });
      assert.deepEqual([only.type, only.text], ['success', '1 registro importado.']);
    });
  }, ['financeiro'], PRO);
});

test('REV41K-OBS-03: os outros perfis continuam com o formulário e o acesso que tinham', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    // Quem importa um arquivo com a marca de resumo não esconde o processo de ninguém.
    await inBothModes(async mode => {
      for (const name of ['titular', 'gestor', 'associada', 'secretaria', 'financeiro']) {
        const auth = await authOf(context, people[name]);
        await write({ processes: [{ ...HIDDEN_CASE, responsibleUserIds: [people[name].id] }, officeCase('p2', { number: OTHER_CASE, stage: 'Inicial' })] });
        const tab = await openTab(people[name], context.url);
        const label = `${mode} ${name}`;
        const sees = Boolean(tab.find('processes', 'p2'));
        assert.equal(sees, mode === 'shadow' || name !== 'associada' && name !== 'secretaria', label);
        assert.equal(Boolean(tab.find('processes', 'p2')?.financeSummary), mode === 'enforced' && name === 'financeiro', label);
        const process = tab.find('processes', 'p1');
        assert.equal(process.financeSummary, undefined, `${label}: quem acompanha o processo não recebe resumo`);
        const form = formOf(tab, auth);
        const { fields, defaults, canSubmit } = form.open(process);
        assert.ok(canSubmit && fields.some(({ name: field, disabled }) => field === 'stage' && !disabled), label);
        tab.store.upsert('processes', { ...process, financeSummary: true });
        const sent = { ...form.feature.saveProcess({ number: CASE, client: 'Ana Teste', stage: 'Recursal', secrecy: 'true' }, defaults) };
        await tab.flush();
        assert.equal(tab.store.lastFlush.partialRecords.length + tab.store.lastFlush.restoredRecords.length, 0, label);
        assert.equal(refusalNotice(tab.store, 'processes', sent, defaults)?.message ?? null, null, label);
        const after = byId((await read()).processes, 'p1');
        assert.deepEqual([after.stage, after.courtUnit, 'financeSummary' in after], ['Recursal', '1ª Vara Cível', false], label);
      }
    });
  }, ['gestor', 'associada', 'secretaria', 'financeiro'], PRO);
  assert.deepEqual(projectFinancialProcess(HIDDEN_CASE), { id: 'p1', number: CASE, client: 'Ana Teste', scope: 'office', feeType: 'fixo', feeAmount: 500, feeStatus: 'pendente', financeSummary: true });
});

// ============================================================================
// REV41K-OBS-04 — proteções que estavam sem teste
// ============================================================================

test('REV41K-OBS-04: com o mesmo número no particular e no escritório, o arquivo altera só o do acervo certo', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    const mine = own(people.titular.id);
    const officeOne = officeCase('po', { number: CASE, stage: 'Inicial', feeAmount: 88 });
    const privateOne = { ...officeCase('pp', { number: CASE, client: 'Reservado Teste', stage: 'Inicial', feeAmount: 77 }), ...mine };
    await inBothModes(async mode => {
      // Nas duas ordens: a posição na lista não decide.
      for (const processes of [[privateOne, officeOne], [officeOne, privateOne]]) {
        for (const [scope, target] of [[{}, 'po'], [{ scope: 'office' }, 'po'], [{ scope: 'private' }, 'pp']]) {
          await write({ processes });
          const tab = await openTab(people.titular, context.url);
          const result = await importJson(tab, auth, { processes: [{ id: 'arq', number: CASE, stage: 'Recursal', ...scope }], tasks: [{ id: 'ta', title: 'Tarefa do arquivo', processId: 'arq' }] });
          const after = await read();
          const label = `${mode} ${JSON.stringify(scope)} ${result.text}`;
          assert.deepEqual(after.processes.map(process => [process.id, process.scope, process.stage, process.feeAmount]).sort(), [['po', 'office', target === 'po' ? 'Recursal' : 'Inicial', 88], ['pp', 'private', target === 'pp' ? 'Recursal' : 'Inicial', 77]], label);
          assert.equal(byId(after.tasks, 'ta').processId, target, label);
        }
      }
      // Só o particular existe: o processo que o arquivo diz ser do escritório não recebe o identificador dele.
      await write({ processes: [privateOne] });
      const tab = await openTab(people.titular, context.url);
      await importJson(tab, auth, { processes: [{ id: 'arq', number: CASE, client: 'Ana Teste', scope: 'office' }] });
      assert.deepEqual((await read()).processes.map(({ id, scope, client }) => [id, scope, client]).sort(), [['arq', 'office', 'Ana Teste'], ['pp', 'private', 'Reservado Teste']], mode);
    });
  }, [], PRO);
});

test('REV41K-OBS-04: honorários de processo repetido no arquivo e parcelas diferentes geram o aviso', async () => {
  await scenario(async ({ context, people, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    // Tela aberta antes de o escritório perder o Financeiro: ela envia, e o servidor devolve.
    const late = { ...auth, currentWorkspace: { financeIncluded: true } };
    const lost = /^1 registro importado\. 1 processo do arquivo tem honorários que não foram gravados\. /;
    await inBothModes(async mode => {
      const parcels = [{ id: 'i1', amount: 100 }, { id: 'i2', amount: 200 }];
      const attempt = async (session, processes) => {
        await write({ processes: [officeCase('p1', { number: CASE, feeInstallments: parcels })] });
        return importJson(await openTab(people.titular, context.url), session, { processes });
      };
      // O valor vem só na primeira das duas linhas do mesmo processo.
      for (const session of [auth, late]) assert.match((await attempt(session, [{ id: 'x', number: CASE, feeAmount: 900 }, { id: 'y', number: CASE, stage: 'Recursal' }])).text, lost, mode);
      // Mesma quantidade de parcelas, com outro valor.
      assert.match((await attempt(late, [{ number: CASE, feeInstallments: [parcels[0], { id: 'i2', amount: 999 }] }])).text, lost, mode);
      assert.equal((await attempt(late, [{ number: CASE, feeInstallments: parcels }])).text, '1 registro importado.', `${mode}: parcelas iguais não são perda`);
    });
  });
});

// ============================================================================
// REV41K-OBS-05 — situação perdida e número sem pontuação
// ============================================================================

test('REV41K-OBS-05: sem o Financeiro, a situação que mudou em processo com honorários gera aviso', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    const reason = financeBlockReason({ AtriumAuth: auth });
    const late = { ...auth, currentWorkspace: { financeIncluded: true } };
    await inBothModes(async mode => {
      const attempt = async (session, current, sent) => {
        await write({ processes: [officeCase('p1', { number: CASE, ...current })] });
        const result = await importJson(await openTab(people.titular, context.url), session, { processes: [{ number: CASE, ...sent }] });
        assert.deepEqual(pick((await read()).processes[0], ['feeAmount', 'feeStatus']), { feeAmount: undefined, feeStatus: undefined, ...current });
        return result.text;
      };
      const kept = { feeAmount: 500, feeStatus: 'pendente' };
      const warning = why => `1 registro importado. 1 processo do arquivo tem honorários que não foram gravados. ${why}`;
      assert.equal(await attempt(auth, kept, { feeStatus: 'quitado' }), warning(reason), mode);
      assert.equal(await attempt(late, kept, { feeStatus: 'quitado' }), warning('O servidor não aceitou esses dados.'), mode);
      assert.equal(await attempt(auth, kept, { feeStatus: 'pendente' }), '1 registro importado.', 'a mesma situação não é perda');
      assert.equal(await attempt(auth, kept, { stage: 'Recursal' }), '1 registro importado.', 'campo ausente não é campo apagado');
      assert.equal(await attempt(auth, { feeStatus: 'em_dia' }, { feeStatus: 'pendente' }), '1 registro importado.', 'situação sozinha não é dado');
    });
  });
  const saved = { feeAmount: 600, feeStatus: 'pendente' };
  assert.equal(importedFinanceWasRefused(saved, { stage: 'x' }, { feeAmount: 500 }), false, 'valor que outra pessoa mudou nesse meio-tempo não é perda do arquivo');
  assert.equal(importedFinanceWasRefused(null, { feeAmount: 1 }), false);
});

test('REV41K-OBS-05: número CNJ sem pontuação é o mesmo processo; os demais só quando iguais', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const auth = await authOf(context, people.titular);
    await inBothModes(async mode => {
      for (const [stored, sent, same] of [
        [CASE, digits(CASE), true], [digits(CASE), CASE, true], [CASE, ` ${CASE} `, true], [CASE, OTHER_CASE, false], ['029/1.12.0001234-5', '02911200012345', false], ['029/1.12.0001234-5', '029/1.12.0001234-5', true]
      ]) {
        await write({ processes: [officeCase('p1', { number: stored, feeAmount: 500 })] });
        const tab = await openTab(people.titular, context.url);
        await importJson(tab, auth, { processes: [{ id: 'z', number: sent, client: 'Ana Teste', stage: 'Recursal' }] });
        const { processes } = await read();
        const label = `${mode}: ${stored} e ${sent}`;
        assert.deepEqual(processes.map(({ id }) => id).sort(), same ? ['p1'] : ['p1', 'z'], label);
        assert.deepEqual(pick(byId(processes, 'p1'), ['number', 'feeAmount', 'stage']), { number: stored, feeAmount: 500, stage: same ? 'Recursal' : undefined }, label);
      }
      // O número que está só em `protocol` também conta, como no formulário.
      await write({ processes: [{ ...officeCase('p1'), protocol: CASE }] });
      await importJson(await openTab(people.titular, context.url), auth, { processes: [{ id: 'z', number: digits(CASE) }] });
      assert.equal((await read()).processes.length, 1, mode);
    });
  }, [], PRO);
});

test('REV41K-OBS-01 e OBS-02: arquivo fora do padrão não interrompe a importação nem cria registro sem identificador', () => {
  const store = { state: { processes: [{ number: CASE, client: 'Sem Id Teste' }, null], tasks: [], agenda: undefined }, save() {} };
  const upsertTask = record => { store.state.tasks.push(record); return record; };
  const { requested } = applyJsonImport(store, { processes: [null, 7, [], { id: '', number: CASE, stage: 'x' }, { externalId: 'e1', client: 'Bia Teste' }], tasks: [{ title: 'T', processId: 'e1' }], agenda: [{ id: null }], intimations: 'x' }, { upsertTask });
  assert.equal(requested.length, 4);
  assert.ok(requested.every(({ id }) => id && id !== 'null' && id !== 'undefined'), JSON.stringify(requested));
  const [created, kept] = store.state.processes;
  assert.deepEqual([kept.client, kept.stage, Boolean(kept.id)], ['Sem Id Teste', 'x', true]);
  assert.equal(store.state.tasks[0].processId, created.id);
  for (const payload of [null, 3, 'x', {}, []]) assert.deepEqual(applyJsonImport(store, payload, { upsertTask }).requested, []);
});
