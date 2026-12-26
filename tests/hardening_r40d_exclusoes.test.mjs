/**
 * Rodada 40D — REV40C-OBS-01: a lista de processos excluídos não revela processo particular, só o
 * dono do item a altera, e cada exclusão vale apenas para o acervo de onde o processo saiu.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createProcessesFeature } from '../js/features/processes.js';
import { mergeSuppressions, settingsVisibleTo, stampSuppressionScopes, suppressionRules } from '../lib/office/process-suppressions.mjs';
import { postJson } from './helpers.mjs';
import { baseState } from './r39-office.mjs';
import { officeWithMembers, offlineEnv, ROLES } from './r40b-office.mjs';

const TOKEN = 'token-coletor-sintetico-r40d';
const PRIVATE_CNJ = '5006666-12.2099.8.21.0001';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const OTHER_CNJ = '5003333-30.2099.8.21.0001';
const digits = value => value.replace(/\D/g, '');
const KEY = 'processDiscoverySuppressions';
const listOf = async person => (await person.state()).state.settings[KEY] || [];
const numbers = list => list.map(item => `${item.scope}:${item.cnj}`).sort();
const OFFICE_TERM = { id: 'termo-escritorio', type: 'oab', name: 'Advogada Teste', registration: 'OAB/RS 111222', oabNumber: '111222', oabUf: 'RS', active: true, scope: 'office' };
const privateTerm = owner => ({ id: 'termo-particular', type: 'oab', name: 'Advogada Particular', registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP', active: true, scope: 'private', privateOwnerUserId: owner });
const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const djenItem = (id, cnj, { oab = '777888', uf = 'SP', nome = 'Advogada Particular' } = {}) => ({
  id, numeroprocessocommascara: cnj, data_disponibilizacao: day, siglaTribunal: 'TJRS', nomeOrgao: 'Vara Teste', tipoComunicacao: 'Intimação', nomeClasse: 'Procedimento comum',
  texto: `Texto sintético da comunicação ${id}.`, destinatarios: [{ nome: `Parte Teste ${id}`, polo: 'A' }], destinatarioadvogados: [{ advogado: { nome, numero_oab: oab, uf_oab: uf } }]
});

/** Escritório com DJEN sintético: `answer` troca o que cada OAB ou processo devolve. */
async function officeWithDjen(names, extra = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r40d-djen-'));
  const file = path.join(directory, 'djen.json');
  await writeFile(file, '{}');
  const { context, people } = await officeWithMembers(names, {
    env: offlineEnv({
      NODE_OPTIONS: `--import=${new URL('./r40d-offline.mjs', import.meta.url).href}`, R40D_DJEN_FILE: file, KELLER_SKIP_COLLECTOR_ENV: 'false', COLLECTOR_INGEST_TOKEN: TOKEN, ATRIUM_SENDA_UNLOCK_PRO_DEV: '1', ...extra
    })
  });
  const sync = async () => {
    const res = await people.titular.post('/api/sync', {});
    assert.equal(res.status, 200, (await res.clone().text()).slice(0, 300));
  };
  return { context, people, sync, answer: value => writeFile(file, JSON.stringify(value)), end: async () => { await context.end(); await rm(directory, { recursive: true, force: true }); } };
}

/** A tela de verdade, com o Store trocado por um que grava pela rota. */
async function screenOf(person) {
  const loaded = await person.state();
  const toasts = [];
  const store = {
    state: loaded.state, revision: loaded.revision, lastFlush: null,
    audit(action, detail, target) { this.state.audit.unshift({ id: `tela-${this.state.audit.length}`, at: new Date().toISOString(), action, detail, ...(target ? { entityType: target.type, entityId: target.id } : {}) }); },
    async flush() {
      const res = await person.post('/api/state', { state: this.state, revision: this.revision });
      const body = await res.json();
      this.revision = body.revision || this.revision;
      this.lastFlush = { discardedCollections: body.discardedCollections || [] };
      // Mesmo contrato de js/core/store.js: o que foi recusado volta à versão do servidor.
      if (this.lastFlush.discardedCollections.length) for (const name of this.lastFlush.discardedCollections) this.state[name] = (await person.state()).state[name];
      return res.ok;
    }
  };
  const feature = createProcessesFeature({
    store, documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'v2' } } }, normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders: () => {}, openModal: () => {}, showToast: (text, kind) => toasts.push([kind, text]), secureFetch: async () => ({ json: async () => ({}) }), getLinkedTasks: () => [], getLinkedIntimations: () => [],
    isTerminalStatus: () => false, exportJson: () => {}, confirmProcessDeletion: number => number, requestProcessReenable: () => ''
  });
  feature.render = () => [];
  return { store, feature, toasts };
}
const excludeOnScreen = async (person, cnj, scope) => {
  const { store, feature, toasts } = await screenOf(person);
  const item = store.state.processes.find(record => digits(record.number) === digits(cnj) && (record.scope === 'private') === (scope === 'private'));
  assert.ok(item, `${person.name} vê o processo ${scope}`);
  assert.equal(await feature.deleteProcess(item), true, JSON.stringify(toasts));
};

test('REV40C-OBS-01: excluir processo particular pela tela não mostra o número a nenhum outro perfil, e a coleta do escritório continua', async () => {
  const office = await officeWithDjen(Object.keys(ROLES));
  try {
    const { context, people, sync, answer } = office;
    const { titular, gestor, associada } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(privateTerm(associada.id)); });
    await answer({ 777888: [djenItem(101, PRIVATE_CNJ), djenItem(102, OTHER_CNJ)] });
    await sync();
    const mine = (await associada.state()).state.processes;
    assert.deepEqual(mine.map(item => [digits(item.number), item.scope]).sort(), [[digits(OTHER_CNJ), 'private'], [digits(PRIVATE_CNJ), 'private']]);

    await excludeOnScreen(associada, PRIVATE_CNJ, 'private');
    const [own] = await listOf(associada);
    assert.deepEqual([own.cnj, own.scope, own.privateOwnerUserId, own.source !== '', own.reason], [digits(PRIVATE_CNJ), 'private', associada.id, true, 'user-deleted']);

    // Os outros nove perfis, em todas as rotas que devolvem estado ou configuração.
    const everyone = Object.values(people).filter(person => person !== associada);
    assert.equal(everyone.length, 9);
    const nobodyReads = async moment => {
      for (const person of everyone) {
        assert.deepEqual(await listOf(person), [], `${person.name}, ${moment}`);
        for (const route of ['/api/state', '/api/events', '/api/audit/export', '/api/admin/audit?limit=200', '/api/office/access-audit', '/api/sync/status', '/api/system/diagnostic', '/api/admin/diagnostic', `/api/search?q=5006666`]) {
          const text = await (await person.get(route)).text();
          assert.equal(/5006666/.test(route.includes('search') ? JSON.stringify(JSON.parse(text).results || []) : text), false, `${person.name} em ${route}, ${moment}`);
        }
      }
    };
    await nobodyReads('depois da exclusão');
    const { revision } = await titular.state();
    const res = await fetch(context.url('/api/documents/settings'), { method: 'PATCH', headers: { ...titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ template: '', revision }) });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.equal(/5006666/.test(text), false, 'a rota que devolve a configuração usa o mesmo filtro');

    // Para a dona, a exclusão continua valendo, na sincronização e no coletor.
    await sync();
    const held = async person => (await person.state()).state.processes.filter(item => digits(item.number) === digits(PRIVATE_CNJ)).map(item => item.scope);
    assert.deepEqual(await held(associada), [], 'a coleta não traz de volta o que a dona excluiu');
    const ingest = await postJson(context.url('/api/ingest'), { processes: [{ id: 'djen:x', number: PRIVATE_CNJ, source: 'DJEN/CNJ', scope: 'private', privateOwnerUserId: associada.id }] }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal((await ingest.json()).imported, 0);
    assert.equal((await titular.post('/api/system/rebuild-runtime', {})).status, 200);
    assert.deepEqual(await held(associada), []);

    // O escritório passa a acompanhar o mesmo processo e o recebe.
    await titular.save(state => { state.terms.push({ id: 'termo-processo', type: 'process', name: 'Processo acompanhado', processNumber: digits(PRIVATE_CNJ), registration: `Processo ${PRIVATE_CNJ}`, active: true, scope: 'office' }); });
    await answer({ 777888: [djenItem(101, PRIVATE_CNJ), djenItem(102, OTHER_CNJ)], [digits(PRIVATE_CNJ)]: [djenItem(103, PRIVATE_CNJ, { oab: '333444', uf: 'RS', nome: 'Advogado Outro' })] });
    await sync();
    assert.deepEqual(await held(titular), ['office'], 'a exclusão particular não impede a descoberta do escritório');
    assert.deepEqual(await held(gestor), ['office']);
    for (const person of everyone) assert.deepEqual(await listOf(person), [], person.name);
    assert.deepEqual(numbers(await listOf(associada)), [`private:${digits(PRIVATE_CNJ)}`], 'o item da dona continua gravado');

    // A dona reativa a própria descoberta pela tela.
    const { feature, toasts } = await screenOf(associada);
    assert.equal(await feature.reenableProcessDiscovery(PRIVATE_CNJ), true, JSON.stringify(toasts));
    assert.deepEqual(await listOf(associada), []);
  } finally {
    await office.end();
  }
});

test('REV40C-OBS-01: ninguém apaga, altera ou cria exclusão no lugar de outra pessoa', async () => {
  const office = await officeWithDjen(Object.keys(ROLES));
  try {
    const { context, people } = office;
    const { titular, gestor, associada, contratada, estagiario, socio } = people;
    const process = (id, cnj, extra = {}) => ({ id, number: cnj, source: 'DJEN/CNJ', client: 'Cliente Teste', ...extra });
    await titular.save(state => { state.processes = [process('p-off', OFFICE_CNJ), process('p-off-2', OTHER_CNJ)]; });
    await associada.save(state => { state.processes.push(process('p-assoc', PRIVATE_CNJ, { scope: 'private', privateOwnerUserId: associada.id })); });
    await contratada.save(state => { state.processes.push(process('p-contr', '5004444-44.2099.8.21.0001', { scope: 'private', privateOwnerUserId: contratada.id })); });
    await excludeOnScreen(associada, PRIVATE_CNJ, 'private');
    // Aba da versão anterior: exclui o processo e manda o item sem escopo.
    await contratada.save(state => {
      state.processes = state.processes.filter(item => item.id !== 'p-contr');
      state.settings[KEY] = [...(state.settings[KEY] || []), { cnj: '50044444420998210001', deletedAt: '2026-12-26T10:00:00.000Z', source: 'DJEN', reason: 'user-deleted' }];
    });
    await excludeOnScreen(socio, OFFICE_CNJ, 'office');

    const expected = { associada: [`office:${digits(OFFICE_CNJ)}`, `private:${digits(PRIVATE_CNJ)}`], contratada: [`office:${digits(OFFICE_CNJ)}`, 'private:50044444420998210001'] };
    const intact = async moment => {
      for (const person of Object.values(people)) assert.deepEqual(numbers(await listOf(person)), expected[person.name] || [`office:${digits(OFFICE_CNJ)}`], `${person.name}, ${moment}`);
    };
    await intact('depois das exclusões');
    assert.equal((await listOf(socio))[0].deletedByUserId, socio.id);
    assert.equal('deletedByUserId' in (await listOf(estagiario))[0], false, 'quem excluiu não é informado aos demais');

    // Cada perfil salva a lista vazia, sem a lista, ou só outra configuração.
    for (const person of [estagiario, people.secretaria, people.paralegal, people.operacoes, associada, contratada]) {
      const own = (await listOf(person)).filter(item => item.scope === 'private');
      const answer = await person.save(state => { state.settings[KEY] = own; });
      assert.ok(answer.discardedCollections.includes('settings'), `${person.name}: a tela é avisada de que a mudança foi recusada`);
      await person.save(state => { delete state.settings[KEY]; });
      await person.save(state => { state.settings.kanbanColumns = [{ id: person.name, title: 'A fazer' }]; });
      await intact(`depois de ${person.name}`);
    }
    // Alterar e forjar também não funciona: escopo, dono, número e identificador alheios.
    const [shared] = await listOf(estagiario);
    const forged = [
      { ...shared, cnj: digits(OTHER_CNJ) }, { ...shared, scope: 'private', privateOwnerUserId: estagiario.id, deletedAt: '2000-01-01T00:00:00.000Z' },
      { cnj: digits(OTHER_CNJ), scope: 'office' }, { cnj: digits(PRIVATE_CNJ), scope: 'private', privateOwnerUserId: associada.id }, { cnj: '50099999920998210001', scope: 'private', privateOwnerUserId: titular.id },
      null, 'texto', 42, { cnj: '1' }, { cnj: { a: 1 } }
    ];
    await estagiario.save(state => { state.settings[KEY] = forged; });
    for (const person of [titular, gestor, socio, people.operacoes]) assert.deepEqual(numbers(await listOf(person)), [`office:${digits(OFFICE_CNJ)}`], `${person.name} depois da lista forjada`);
    assert.deepEqual(numbers(await listOf(associada)), expected.associada);
    assert.equal((await listOf(titular))[0].deletedAt, shared.deletedAt, 'o item do escritório não mudou');
    assert.ok((await listOf(estagiario)).every(item => item.scope === 'office' || item.privateOwnerUserId === estagiario.id));
    // O escritório continua descobrindo o número que o estagiário tentou impedir.
    const ingest = await postJson(context.url('/api/ingest'), { processes: [process('novo', '5009999-99.2099.8.21.0001')] }, { Authorization: `Bearer ${TOKEN}` });
    assert.equal((await ingest.json()).imported, 1);

    // Pela tela, o colega recebe a recusa; quem excluiu e quem administra conseguem reativar.
    const denied = await screenOf(associada);
    assert.equal(await denied.feature.reenableProcessDiscovery(OFFICE_CNJ), false);
    assert.match(denied.toasts.at(-1)[1], /só pode ser reativada por quem o excluiu ou por quem administra/);
    assert.equal((await titular.state()).state.audit.some(entry => entry.action === 'Descoberta processual reativada'), false, 'a auditoria não registra o que não aconteceu');
    const author = await screenOf(socio);
    assert.equal(await author.feature.reenableProcessDiscovery(OFFICE_CNJ), true, JSON.stringify(author.toasts));
    assert.deepEqual(numbers(await listOf(titular)), []);
    await excludeOnScreen(gestor, OTHER_CNJ, 'office');
    const admin = await screenOf(titular);
    assert.equal(await admin.feature.reenableProcessDiscovery(OTHER_CNJ), true, JSON.stringify(admin.toasts));
    assert.deepEqual(numbers(await listOf(associada)), [`private:${digits(PRIVATE_CNJ)}`], 'o gestor não altera o item particular nem quando muda a lista');
  } finally {
    await office.end();
  }
});

test('REV40C-OBS-01: exclusão do escritório vale para a equipe toda, e o acesso por processo limita quem lê o número', async () => {
  const office = await officeWithDjen(['associada', 'socio', 'gestor']);
  try {
    const { context, people, sync, answer } = office;
    const { titular, associada, socio, gestor } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(privateTerm(associada.id)); });
    await answer({ 111222: [djenItem(201, OFFICE_CNJ, { oab: '111222', uf: 'RS', nome: 'Advogada Teste' })] });
    await sync();
    await excludeOnScreen(titular, OFFICE_CNJ, 'office');
    await sync();
    const held = async (person, cnj) => (await person.state()).state.processes.filter(item => digits(item.number) === digits(cnj)).map(item => item.scope);
    assert.deepEqual(await held(titular, OFFICE_CNJ), [], 'o processo do escritório também não volta');
    // O escritório tem publicação deste processo: a descoberta particular também entraria no acervo dele.
    await answer({ 777888: [djenItem(202, OFFICE_CNJ)] });
    await sync();
    assert.deepEqual([await held(associada, OFFICE_CNJ), await held(titular, OFFICE_CNJ)], [[], []]);
    // Sem publicação do escritório, a OAB particular da associada descobre o processo só para ela.
    await titular.save(state => { state.processes.push({ id: 'p-avulso', number: OTHER_CNJ, source: 'DJEN/CNJ', client: 'Cliente Teste' }); });
    await excludeOnScreen(titular, OTHER_CNJ, 'office');
    await answer({ 777888: [djenItem(203, OTHER_CNJ)] });
    await sync();
    assert.deepEqual([await held(associada, OTHER_CNJ), await held(titular, OTHER_CNJ)], [['private'], []]);

    assert.equal(numbers(await listOf(associada)).length, 2);
    const res = await fetch(context.url('/api/office'), { method: 'PATCH', headers: { ...titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessMode: 'enforced' }) });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual([(await listOf(associada)).length, (await listOf(socio)).length, (await listOf(gestor)).length, (await listOf(titular)).length], [0, 0, 2, 2]);
    // Quem não vê o item não o apaga ao salvar, e não é avisado de que ele existe.
    const answerOf = await socio.save(state => { state.settings.guidedTourSeen = true; });
    assert.equal((answerOf.discardedCollections || []).includes('settings'), false);
    assert.equal((await listOf(titular)).length, 2);
  } finally {
    await office.end();
  }
});

test('REV40C-OBS-01: itens antigos, sem dono, não aparecem para quem não os criou, não se perdem e continuam valendo', async () => {
  const office = await officeWithDjen(['associada', 'estagiario', 'gestor']);
  try {
    const { context, people } = office;
    const { titular, associada } = people;
    const excluded = (id, cnj, actor) => ({ id, at: '2026-12-01T10:00:00.000Z', action: 'Processo excluído', detail: `${cnj} · registros vinculados preservados e desvinculados`, actor });
    const legacy = [
      { cnj: digits(PRIVATE_CNJ), deletedAt: '2026-12-01T10:00:00.000Z', source: 'DJEN', reason: 'user-deleted' },
      { cnj: digits(OFFICE_CNJ), deletedAt: '2026-12-01T10:00:00.000Z', source: 'DJEN', reason: 'user-deleted' },
      digits(OTHER_CNJ)
    ];
    await context.stop();
    await context.writeState(baseState({
      terms: [OFFICE_TERM, privateTerm(associada.id)], settings: { officeName: 'Escritório Teste', [KEY]: legacy },
      audit: [excluded('a-1', PRIVATE_CNJ, 'Pessoa Teste associada'), excluded('a-2', OFFICE_CNJ, 'Advogada Teste')]
    }));
    await context.start();
    await context.login();
    Object.assign(titular.headers, context.headers);
    for (const name of ['associada', 'estagiario', 'gestor']) {
      const res = await postJson(context.url('/api/auth/login'), { username: `${name}.r40b`, password: 'Senha-Membro-R40B-2026!' });
      Object.assign(people[name].headers, { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await res.json()).csrfToken });
    }
    const read = async () => Object.fromEntries(await Promise.all(Object.values(people).map(async person => [person.name, numbers(await listOf(person))])));
    const expected = { associada: [`restricted:${digits(PRIVATE_CNJ)}`], titular: [`restricted:${digits(OFFICE_CNJ)}`], estagiario: [], gestor: [] };
    assert.deepEqual(await read(), expected, 'só quem excluiu vê o próprio item; sem autor conhecido, ninguém');
    // Salvar por qualquer pessoa preserva os três e grava a marcação.
    for (const person of Object.values(people)) await person.save(state => { state.settings.guidedTourSeen = true; if (person.name === 'estagiario') state.settings[KEY] = []; });
    assert.deepEqual(await read(), expected);
    const manager = await context.crypto();
    const { readFile } = await import('node:fs/promises');
    const stored = JSON.parse(manager.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted)).settings[KEY];
    assert.deepEqual(stored.map(item => [item.cnj, item.scope, item.restrictedToUserId]), [[digits(PRIVATE_CNJ), 'restricted', associada.id], [digits(OFFICE_CNJ), 'restricted', titular.id], [digits(OTHER_CNJ), 'restricted', '']]);

    const ingest = async cnj => (await (await postJson(context.url('/api/ingest'), { processes: [{ id: `novo-${cnj}`, number: cnj, source: 'DJEN/CNJ' }] }, { Authorization: `Bearer ${TOKEN}` })).json()).imported;
    for (const cnj of [PRIVATE_CNJ, OFFICE_CNJ, OTHER_CNJ]) assert.equal(await ingest(cnj), 0, 'sem saber de quem é, a exclusão antiga continua valendo');
    // Acompanhar pelo número é o pedido expresso para o processo voltar, mesmo sem ver o item.
    await titular.save(state => { state.terms.push({ id: 'termo-numero', type: 'process', processNumber: digits(OTHER_CNJ), active: true, scope: 'office', updatedAt: new Date().toISOString() }); });
    assert.equal(await ingest(OTHER_CNJ), 1);
    assert.equal(await ingest(PRIVATE_CNJ), 0);
    const { feature, toasts } = await screenOf(titular);
    assert.equal(await feature.reenableProcessDiscovery(OFFICE_CNJ), true, JSON.stringify(toasts));
    assert.equal(await ingest(OFFICE_CNJ), 1, 'quem excluiu pode reativar');
  } finally {
    await office.end();
  }
});

test('REV40C-OBS-01: regras por acervo', () => {
  const item = (cnj, extra) => ({ id: `i-${cnj}-${extra.scope}`, cnj: digits(cnj), deletedAt: '2026-12-10T00:00:00.000Z', ...extra });
  const own = { scope: 'private', privateOwnerUserId: 'dona' };
  const rules = (list, extra = {}, options) => suppressionRules({ settings: { [KEY]: list }, ...extra }, options);
  const record = (scope, owner) => ({ number: PRIVATE_CNJ, ...(scope ? { scope } : {}), ...(owner ? { privateOwnerUserId: owner } : {}) });
  const verdicts = built => [record('office'), record(), record('private', 'dona'), record('private', 'colega')].map(built.blocks);
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, own)])), [false, false, true, false]);
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'office' })])), [true, true, false, false]);
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'restricted', restrictedToUserId: 'dona' })])), [true, true, true, false]);
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'restricted' })])), [true, true, true, true]);
  assert.deepEqual(verdicts(rules([])), [false, false, false, false]);
  // O dono gravado pelo nome de usuário é a mesma pessoa.
  assert.equal(rules([item(PRIVATE_CNJ, { ...own, privateOwnerUserId: 'dona.login' })], {}, { members: [{ id: 'dona', username: 'dona.login' }] }).blocks(record('private', 'dona')), true);
  // Processo sem escopo é de quem é a publicação que o cita, no acervo ou ainda na coleta.
  const publication = { id: 'pub', process: PRIVATE_CNJ, source: 'DJEN', ...own };
  const discovered = { id: 'datajud:1', number: PRIVATE_CNJ, source: 'DataJud / CNJ' };
  assert.equal(rules([item(PRIVATE_CNJ, own)], { intimations: [publication] }).blocks(discovered), true);
  assert.equal(rules([item(PRIVATE_CNJ, own)], {}, { publications: [publication] }).blocks(discovered), true);
  assert.equal(rules([item(PRIVATE_CNJ, own)], { intimations: [publication, { ...publication, id: 'pub-2', scope: 'office', privateOwnerUserId: undefined }] }).blocks(discovered), false);
  // Publicação do escritório leva o processo para o acervo dele: a exclusão do escritório alcança a descoberta particular.
  const officePublication = { intimations: [{ id: 'pub-3', process: PRIVATE_CNJ, source: 'DJEN', scope: 'office', monitoredTermIds: ['t-1'] }], terms: [{ ...OFFICE_TERM, id: 't-1' }] };
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'office' })], officePublication)), [true, true, true, true]);
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, own)], officePublication)), [false, false, true, false]);
  // Processo que está no acervo hoje continua sendo atualizado; o de outro acervo não conta.
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'restricted' })], { processes: [record('office')] })), [false, false, true, true]);
  // Termo de processo salvo depois da exclusão antiga libera só o acervo dele; o anterior não.
  const term = (updatedAt, extra) => ({ id: 't', type: 'process', processNumber: digits(PRIVATE_CNJ), updatedAt, ...extra });
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'restricted' })], { terms: [term('2026-12-11T00:00:00.000Z', { scope: 'office' })] })), [false, false, true, true]);
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'restricted' })], { terms: [term('2026-12-09T00:00:00.000Z', { scope: 'office' })] })), [true, true, true, true]);
  assert.deepEqual(verdicts(rules([item(PRIVATE_CNJ, { scope: 'office' })], { terms: [term('2026-12-11T00:00:00.000Z', { scope: 'office' })] })), [true, true, false, false], 'a exclusão nova só sai por quem pode mudá-la');

  // Marcação dos antigos: só o registro informado prova que era do escritório, e a leitura se repete igual.
  const audit = [
    { action: 'Processo excluído', detail: `${PRIVATE_CNJ} · registros`, ...own }, { action: 'Processo excluído', detail: `${OFFICE_CNJ} · registros`, scope: 'office', entityType: 'process', entityId: 'p' },
    { action: 'Processo excluído', detail: `${OTHER_CNJ} · registros`, scope: 'office', actor: 'Fulana' }
  ];
  const state = { audit, settings: { outro: 1, [KEY]: [{ cnj: PRIVATE_CNJ }, OFFICE_CNJ, { cnj: OTHER_CNJ }, { cnj: PRIVATE_CNJ, ...own }, null] } };
  const stamped = stampSuppressionScopes(state, { members: [{ id: 'u-1', displayName: 'Fulana' }] });
  assert.deepEqual(stamped.settings[KEY].map(entry => [entry.scope, entry.privateOwnerUserId || entry.restrictedToUserId || '']), [['private', 'dona'], ['office', ''], ['restricted', 'u-1'], ['private', 'dona'], ['restricted', '']]);
  assert.deepEqual(stampSuppressionScopes(state, { members: [{ id: 'u-1', displayName: 'Fulana' }] }), stamped);
  assert.equal(stampSuppressionScopes(stamped), stamped);
  assert.equal(stampSuppressionScopes({ settings: {} }).settings[KEY], undefined);
  assert.deepEqual([settingsVisibleTo(stamped.settings, null)[KEY].length, settingsVisibleTo(stamped.settings, { id: 'dona' })[KEY].length, settingsVisibleTo(undefined, null)], [1, 3, undefined]);

  // Quem tem o mesmo número nos dois acervos e exclui um só, grava a exclusão só dele.
  const both = { processes: [{ id: 'a', number: PRIVATE_CNJ, scope: 'office' }, { id: 'b', number: PRIVATE_CNJ, ...own }], settings: { [KEY]: [] } };
  const save = (nextProcesses, submitted, extra = {}) => mergeSuppressions({ current: both, nextProcesses, submitted, user: { id: 'dona' }, ...extra }).list.map(entry => entry.scope);
  assert.deepEqual(save([both.processes[0]], [{ cnj: PRIVATE_CNJ, scope: 'office' }]), ['private']);
  assert.deepEqual(save([both.processes[1]], [{ cnj: PRIVATE_CNJ }]), ['office']);
  assert.deepEqual(save([], [{ cnj: PRIVATE_CNJ }]), ['office', 'private']);
  assert.deepEqual(save([], [{ cnj: PRIVATE_CNJ, scope: 'private' }]), ['private']);
  assert.deepEqual(save(both.processes, [{ cnj: PRIVATE_CNJ }], { canManage: true }), ['restricted'], 'sem processo retirado e sem escopo, só quem pediu vê');
  assert.deepEqual(save(both.processes, undefined), []);
});
