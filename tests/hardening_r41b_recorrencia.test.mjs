/**
 * Rodadas 41B e 41C — R41A-P2-01, R41A-P2-05, R41A-P2-06, REV41B-BLK-02, REV41B-OBS-04 a OBS-06: a ocorrência
 * editada continua sendo de quem é a série; dividir a série preserva a remarcação futura; a data nova vale; e a edição recusada não é dada como salva. Agenda, Store e
 * servidor reais.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyRecurrenceEdit, expandOccurrences, materializeCollection } from '../js/core/recurrence.js';
import { createAgendaFeature } from '../js/features/agenda.js';
import { enforceImmutablePrivateScopes } from '../lib/office/access-control.mjs';
import { applyMonitoringScopes } from '../lib/office/monitoring-scope.mjs';
import { CNJ, RESERVED, own, ownProcess, scenario } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';

const YEAR = { from: '2099-01-01', to: '2099-12-31' };
const agendaOf = store => createAgendaFeature({
  store, documentRef: { getElementById: () => null, documentElement: { dataset: { ui: 'v2' } } }, openModal: () => {}, showToast: () => {},
  formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, classifyIntimation: () => ({ label: 'Ato', css: 'neutral' }), getIntimationParties: () => [],
  onOpenTask: () => {}, onOpenIntimation: () => {}, presenter: null
});
function memoryStore(agenda = []) {
  return {
    state: { agenda, contacts: [], processes: [], tasks: [], intimations: [] },
    upsert(collection, record) {
      const index = this.state[collection].findIndex(item => item.id === record.id);
      if (index >= 0) this.state[collection][index] = { ...this.state[collection][index], ...record };
      else this.state[collection].unshift(record);
      return record;
    },
    audit() {}
  };
}
const shown = (store, count = 5) => materializeCollection(store.state.agenda, YEAR).sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`)).slice(0, count).map(item => `${item.date} ${item.time || ''}`.trim());
const occurrence = (store, date) => {
  const found = materializeCollection(store.state.agenda, YEAR).find(item => item.date === date);
  assert.ok(found, `ocorrência em ${date}`);
  return found;
};
/** Segundas de março de 2099, às 9h. */
const mondays = (more = {}) => {
  const store = memoryStore();
  const agenda = agendaOf(store);
  const master = agenda.saveRecord({ title: 'Reunião', date: '2099-03-02', time: '09:00', recurrenceFrequency: 'weekly', ...more }, {});
  return { store, agenda, master };
};

test('R41A-P2-01: a ocorrência de série particular continua particular, no estado, na busca, na auditoria e para quem não é dona', async () => {
  await scenario(async ({ context, people, read, write, inBothModes }) => {
    const { associada: dona, gestor } = people;
    const secretText = 'Sigilo Digitado Teste';
    await inBothModes(async mode => {
      for (const [label, link, keepsProcess] of [
        ['ligada ao processo, limpa na ocorrência', { process: CNJ, processId: 'p-dona' }, false],
        ['ligada ao processo, mantida', { process: CNJ, processId: 'p-dona' }, true],
        ['sem vínculo', {}, false]
      ]) {
        await write({ audit: [], processes: [ownProcess(dona.id)], agenda: [{ id: 'serie', title: 'Reunião reservada', date: '2099-03-02', time: '09:00', ...link, ...own(dona.id), recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: 'serie', startDate: '2099-03-02' } }] });
        const tab = await openTab(dona, context.url);
        const agenda = agendaOf(tab.store);
        const target = occurrence(tab.store, '2099-03-09');
        const fields = { title: secretText, date: '2099-03-09', time: '10:00', description: RESERVED, ...(keepsProcess ? link : { client: '', process: '', processId: '', contactId: '' }) };
        assert.ok(agenda.saveRecord({ ...fields, recurrenceScope: 'single' }, target), label);
        await tab.flush();
        const where = `${mode}: ${label}`;
        const exception = (await read()).agenda.find(item => item.recurrence?.exceptionOf === 'serie');
        assert.deepEqual([exception?.title, exception?.scope, exception?.privateOwnerUserId], [secretText, 'private', dona.id], where);
        assert.ok((await dona.state()).state.agenda.some(item => item.title === secretText), where);
        for (const route of ['/api/state', `/api/search?q=${encodeURIComponent(secretText)}`, `/api/search?q=${encodeURIComponent(RESERVED)}`]) {
          // A busca devolve o texto procurado: quem denuncia o vazamento é o registro.
          const answer = await (await gestor.get(route)).text();
          assert.equal(answer.includes(exception.id) || (route === '/api/state' && answer.includes(secretText)), false, `${where}: ${route}`);
        }
      }
      // O navegador antigo não manda o escopo, e a exceção que já vazou deixa de aparecer na leitura.
      const master = { id: 'serie', title: 'Reunião reservada', date: '2099-03-02', ...own(dona.id), recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: 'serie', startDate: '2099-03-02' } };
      const loose = { id: 'exc', title: secretText, date: '2099-03-09', recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-09' } };
      await write({ audit: [], agenda: [master] });
      await dona.save(state => { state.agenda.push(structuredClone(loose)); });
      assert.deepEqual([(await read()).agenda.find(item => item.id === 'exc')?.scope, (await gestor.state()).state.agenda.length], ['private', 0], mode);
      await write({ audit: [], agenda: [master, { ...loose, scope: 'office' }] });
      assert.equal(JSON.stringify((await gestor.state()).state).includes(secretText), false, `${mode}: exceção gravada antes da correção`);
      // Quem não é dona não pendura exceção na série alheia.
      await write({ audit: [], agenda: [master] });
      await gestor.save(state => { state.agenda.push({ ...loose, id: 'intrusa' }); });
      assert.equal((await read()).agenda.some(item => item.id === 'intrusa' && item.scope === 'private'), false, mode);
      assert.equal((await dona.state()).state.agenda.some(item => item.id === 'intrusa'), false, mode);
    });
  });
});

test('R41A-P2-01: no navegador, a exceção nasce com o acervo e a autoria da série, e a edição do escritório não muda de acervo', () => {
  const { store, agenda, master } = mondays();
  Object.assign(store.state.agenda[0], { scope: 'private', privateOwnerUserId: 'u-1', createdByUserId: 'u-1', createdBy: 'Pessoa Teste' });
  agenda.saveRecord({ title: 'Outra', date: '2099-03-09', recurrenceScope: 'single' }, occurrence(store, '2099-03-09'));
  const exception = store.state.agenda.find(item => item.recurrence?.exceptionOf === master.id);
  assert.deepEqual([exception.scope, exception.privateOwnerUserId, exception.createdByUserId, exception.createdBy], ['private', 'u-1', 'u-1', 'Pessoa Teste']);
  const series = { id: 's', scope: 'office', recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: 's', startDate: '2099-03-02' } };
  const { agenda: [, kept] } = applyMonitoringScopes({ terms: [], processes: [], intimations: [], agenda: [series, { id: 'e', recurrence: { exceptionOf: 's', occurrenceDate: '2099-03-09' } }] });
  assert.notEqual(kept.scope, 'private');
});

test('R41A-P2-05: dividir a série mantém a remarcação e o cancelamento de ocorrências futuras', () => {
  const { store, agenda, master } = mondays();
  agenda.saveRecord({ title: 'Remarcada', date: '2099-03-31', time: '14:00', recurrenceScope: 'single' }, occurrence(store, '2099-03-30'));
  const cancel = applyRecurrenceEdit({ items: store.state.agenda, masterId: master.id, occurrenceDate: '2099-03-23', scope: 'single', remove: true });
  store.upsert('agenda', cancel.items.find(item => item.id === cancel.exceptionId));
  agenda.saveRecord({ title: 'Reunião nova', date: '2099-03-16', time: '09:00', recurrenceScope: 'following' }, occurrence(store, '2099-03-16'));
  assert.deepEqual(shown(store), ['2099-03-02 09:00', '2099-03-09 09:00', '2099-03-16 09:00', '2099-03-31 14:00', '2099-04-06 09:00']);
  // Editar de novo a mesma ocorrência altera a exceção que já existe, em vez de criar outra.
  agenda.saveRecord({ title: 'Remarcada de novo', date: '2099-04-01', time: '15:00', recurrenceScope: 'single' }, occurrence(store, '2099-03-31'));
  assert.deepEqual(shown(store).slice(3), ['2099-04-01 15:00', '2099-04-06 09:00']);
  assert.equal(store.state.agenda.filter(item => item.recurrence?.exceptionOf).length, 2);
});

test('R41A-P2-06: a data nova vale para toda a série, para as seguintes e para o compromisso original', () => {
  let { store, agenda } = mondays();
  agenda.saveRecord({ title: 'Reunião', date: '2099-03-10', time: '09:00', recurrenceScope: 'series' }, occurrence(store, '2099-03-09'));
  assert.deepEqual(shown(store, 3), ['2099-03-03 09:00', '2099-03-10 09:00', '2099-03-17 09:00'], 'de segunda para terça, desde o início');

  ({ store, agenda } = mondays());
  agenda.saveRecord({ title: 'Reunião', date: '2099-03-18', time: '09:00', recurrenceScope: 'following' }, occurrence(store, '2099-03-16'));
  assert.deepEqual(shown(store, 4), ['2099-03-02 09:00', '2099-03-09 09:00', '2099-03-18 09:00', '2099-03-25 09:00'], 'de segunda para quarta, a partir da terceira');

  ({ store, agenda } = mondays());
  agenda.saveRecord({ title: 'Remarcada', date: '2099-03-27', time: '14:00', recurrenceScope: 'single' }, occurrence(store, '2099-03-23'));
  agenda.saveRecord({ title: 'Texto próprio', date: '2099-03-16', time: '11:00', recurrenceScope: 'single' }, occurrence(store, '2099-03-16'));
  agenda.saveRecord({ title: 'Reunião', date: '2099-03-03', time: '09:00', recurrenceFrequency: 'weekly' }, store.state.agenda.find(item => item.recurrence?.seriesId && !item.recurrence.exceptionOf));
  assert.deepEqual(shown(store), ['2099-03-03 09:00', '2099-03-10 09:00', '2099-03-17 11:00', '2099-03-27 14:00', '2099-03-31 09:00'], 'a remarcada fica na data escolhida, e a que só mudou de texto acompanha a série');

  // Sem mudar a data, nada se desloca, nem quando a ocorrência aberta não é a primeira.
  ({ store, agenda } = mondays());
  agenda.saveRecord({ title: 'Outro título', date: '2099-03-16', time: '09:00', recurrenceScope: 'series' }, occurrence(store, '2099-03-16'));
  assert.deepEqual([shown(store, 2), store.state.agenda[0].date], [['2099-03-02 09:00', '2099-03-09 09:00'], '2099-03-02']);
});

test('R41A-P2-06: com fim por data ou por quantidade, a mudança de dia não perde nem inventa ocorrência', () => {
  for (const limit of [{ until: '2099-03-30' }, { count: 5 }]) {
    for (const scope of ['series', 'following']) {
      const master = { id: 's', title: 'Reunião', date: '2099-03-02', recurrence: { rule: { frequency: 'weekly', interval: 1, ...limit }, seriesId: 's', startDate: '2099-03-02' } };
      const result = applyRecurrenceEdit({ items: [master], masterId: 's', occurrenceDate: '2099-03-16', scope, patch: { date: '2099-03-17' }, createId: () => 'nova' });
      assert.equal(result.ok, true);
      const dates = materializeCollection(result.items, YEAR).map(item => item.date).sort();
      const expected = scope === 'series'
        ? ['2099-03-03', '2099-03-10', '2099-03-17', '2099-03-24', '2099-03-31']
        : ['2099-03-02', '2099-03-09', '2099-03-17', '2099-03-24', '2099-03-31'];
      assert.deepEqual(dates, expected, `${scope} ${JSON.stringify(limit)}`);
    }
  }
  assert.equal(expandOccurrences({ frequency: 'weekly', interval: 1 }, { startDate: '2099-03-02', from: '2099-03-02', to: '2099-03-16' }).length, 3);
});

test('R41A-P2-06: “Esta e as seguintes” na primeira ocorrência não grava e explica o que escolher', async () => {
  const { store, agenda } = mondays();
  const before = structuredClone(store.state.agenda);
  assert.equal(agenda.saveRecord({ title: 'Outra', date: '2099-03-04', recurrenceScope: 'following' }, occurrence(store, '2099-03-02')), null);
  assert.deepEqual(store.state.agenda, before);
  assert.match(agenda.refusalMessage(), /^Alteração não salva: .*“Toda a série”/);
  assert.equal(agenda.saveRecord({ title: 'Outra', date: '2099-03-02', recurrenceScope: 'single' }, { id: 'inexistente::2099-03-02' }), null);
  assert.match(agenda.refusalMessage(), /^Alteração não salva: /);
  // O portal para no aviso, sem gravar nem confirmar.
  const { readFile } = await import('node:fs/promises');
  const portal = await readFile(new URL('../js/portal.js', import.meta.url), 'utf8');
  const branch = portal.slice(portal.indexOf("this.modalMode.mode === 'agenda'"), portal.indexOf('Registro salvo com sucesso'));
  assert.match(branch, /if \(!savedRecord\) \{\s*this\.showFormNotice\(getAgendaFeature\(\)\.refusalMessage\(\)\);\s*return;\s*\}/);
});

/** Segundas de março, com a de `date` já editada sozinha: 14:00, título "Exc" e, se pedido, outro dia. */
function withEdited(date, movedTo = date) {
  const scene = mondays();
  scene.agenda.saveRecord({ title: 'Exc', date: movedTo, time: '14:00', location: 'Sala 1', recurrenceScope: 'single' }, occurrence(scene.store, date));
  return scene;
}
const lines = (store, count = 5) => materializeCollection(store.state.agenda, YEAR).sort((a, b) => a.date.localeCompare(b.date)).slice(0, count).map(item => `${item.date.slice(5)} ${item.time} ${item.title}`);

test('REV41B-BLK-02: “Esta e as seguintes” altera a ocorrência aberta que já tinha sido editada, com e sem mudança de data', () => {
  // [data digitada, o que a agenda mostra a partir da ocorrência aberta]
  for (const [typed, expected] of [
    ['2099-03-16', ['03-16 10:00 NOVO', '03-23 10:00 NOVO', '03-30 10:00 NOVO']],
    ['2099-03-17', ['03-17 10:00 NOVO', '03-24 10:00 NOVO', '03-31 10:00 NOVO']],
    ['2099-03-13', ['03-13 10:00 NOVO', '03-20 10:00 NOVO', '03-27 10:00 NOVO']]
  ]) {
    const { store, agenda } = withEdited('2099-03-16');
    assert.deepEqual(lines(store, 3), ['03-02 09:00 Reunião', '03-09 09:00 Reunião', '03-16 14:00 Exc']);
    assert.ok(agenda.saveRecord({ title: 'NOVO', date: typed, time: '10:00', location: '', recurrenceScope: 'following' }, occurrence(store, '2099-03-16')));
    assert.deepEqual(lines(store), ['03-02 09:00 Reunião', '03-09 09:00 Reunião', ...expected], typed);
    assert.equal(occurrence(store, typed).location, '', 'campo apagado no formulário');
    assert.equal(store.state.agenda.filter(item => item.recurrence?.exceptionOf).length, 1, 'a exceção é a mesma');
  }
});

test('REV41B-BLK-02: a ocorrência remarcada e aberta fica na data digitada, e as exceções posteriores não mudam', () => {
  for (const [typed, opened, next] of [['2099-03-18', '03-18', '03-24'], ['2099-03-19', '03-19', '03-24'], ['2099-03-16', '03-16', '03-21']]) {
    // De segunda 16 para quarta 18, e outra exceção no dia 30.
    const { store, agenda } = withEdited('2099-03-16', '2099-03-18');
    agenda.saveRecord({ title: 'Futura', date: '2099-04-01', time: '15:00', recurrenceScope: 'single' }, occurrence(store, '2099-03-30'));
    agenda.saveRecord({ title: 'NOVO', date: typed, time: '10:00', recurrenceScope: 'following' }, occurrence(store, '2099-03-18'));
    const all = lines(store, 6);
    assert.ok(all.includes(`${opened} 10:00 NOVO`), `${typed}: ${all}`);
    assert.ok(all.includes('04-01 15:00 Futura'), `${typed}: ${all}`);
    assert.equal(all.some(line => /Exc/.test(line)), false, typed);
    if (typed === '2099-03-18') assert.deepEqual(all.slice(2, 4), ['03-18 10:00 NOVO', '03-23 10:00 NOVO'], 'sem mudar a data, a série continua às segundas');
    else assert.ok(all.includes(`${next} 10:00 NOVO`), `${typed}: ${all}`);
  }
});

test('REV41B-OBS-06: “Toda a série”, aberta por uma ocorrência já editada, altera também essa ocorrência; outra já editada fica como estava', () => {
  for (const [typed, expected] of [
    ['2099-03-16', ['03-02 10:00 NOVO', '03-09 10:00 NOVO', '03-16 10:00 NOVO', '03-23 14:00 Outra', '03-30 10:00 NOVO']],
    ['2099-03-17', ['03-03 10:00 NOVO', '03-10 10:00 NOVO', '03-17 10:00 NOVO', '03-24 14:00 Outra', '03-31 10:00 NOVO']]
  ]) {
    const { store, agenda } = withEdited('2099-03-16');
    agenda.saveRecord({ title: 'Outra', date: '2099-03-23', time: '14:00', recurrenceScope: 'single' }, occurrence(store, '2099-03-23'));
    agenda.saveRecord({ title: 'NOVO', date: typed, time: '10:00', recurrenceScope: 'series' }, occurrence(store, '2099-03-16'));
    assert.deepEqual(lines(store), expected, typed);
  }
  // Sem exceção na data aberta, nada além da série é gravado.
  const { store, master } = mondays();
  const plain = applyRecurrenceEdit({ items: store.state.agenda, masterId: master.id, occurrenceDate: '2099-03-16', scope: 'series', patch: { title: 'NOVO' } });
  assert.deepEqual(plain.changedIds, [master.id]);
});

test('REV41B-OBS-04: o servidor grava a exceção como particular da dona da série e não a aceita de outra pessoa', () => {
  const series = { id: 'serie', scope: 'private', privateOwnerUserId: 'dona', recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: 'serie', startDate: '2099-03-02' } };
  const exception = { id: 'exc', title: 'Texto', ownerUserId: 'outra', recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-09' } };
  const stored = user => enforceImmutablePrivateScopes({ agenda: [series] }, { agenda: [structuredClone(series), structuredClone(exception)] }, { user }).agenda.slice(1);
  const [kept] = stored({ id: 'dona' });
  assert.deepEqual([kept.scope, kept.privateOwnerUserId, kept.ownerUserId], ['private', 'dona', undefined]);
  assert.deepEqual([stored({ id: 'gestor' }), stored(null)], [[], []]);
  // O vínculo particular da série, sem escopo próprio, vale do mesmo modo.
  const linked = { ...series, scope: 'office', privateOwnerUserId: undefined, process: CNJ };
  const state = { processes: [ownProcess('dona')], agenda: [linked] };
  const viaProcess = user => enforceImmutablePrivateScopes(state, { ...state, agenda: [linked, structuredClone(exception)] }, { user }).agenda.slice(1);
  assert.deepEqual([viaProcess({ id: 'dona' })[0]?.privateOwnerUserId, viaProcess({ id: 'gestor' }).length], ['dona', 0]);
});

test('REV41B-OBS-05: a exceção antiga de série particular só pela publicação não aparece para a gestão, no estado nem na busca', async () => {
  await scenario(async ({ context, people, write, inBothModes }) => {
    const { associada: dona, gestor } = people;
    const secretText = 'Sigilo Publicação Teste';
    const master = { id: 'serie', title: 'Reunião reservada', date: '2099-03-02', intimationId: 'pub', recurrence: { rule: { frequency: 'weekly', interval: 1 }, seriesId: 'serie', startDate: '2099-03-02' } };
    const exception = { id: 'exc', title: secretText, date: '2099-03-09', recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-09' } };
    await inBothModes(async mode => {
      for (const agenda of [[master, exception], [exception, master]]) {
        await write({ audit: [], intimations: [{ id: 'pub', source: 'Manual', title: 'Publicação', text: 'Texto sintético', treatmentStatus: 'untreated', ...own(dona.id) }], agenda });
        assert.equal(JSON.stringify((await gestor.state()).state).includes(secretText), false, mode);
        assert.equal((await (await gestor.get(`/api/search?q=${encodeURIComponent(secretText)}`)).text()).includes('"exc"'), false, mode);
        assert.ok((await dona.state()).state.agenda.some(item => item.id === 'exc'), `${mode}: a dona continua vendo`);
      }
    });
    assert.ok(context);
  });
});
