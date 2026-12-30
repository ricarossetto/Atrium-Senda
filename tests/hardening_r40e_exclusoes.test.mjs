/**
 * Rodada 40E — REV40D-OBS-01 e 04: o número excluído do acervo particular nunca vira exclusão do escritório,
 * em nenhuma gravação, e a resposta não diz se um número está na lista de outra pessoa.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeSuppressions } from '../lib/office/process-suppressions.mjs';
import { datajudRecord, digits, djenItem, KEY, OFFICE_TERM, officeWithSources, privateTerm, screenOf } from './r40e-office.mjs';

const PRIVATE_CNJ = '5006666-12.2099.8.21.0001';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const OTHER_CNJ = '5003333-30.2099.8.21.0001';
const listOf = async person => (await person.state()).state.settings[KEY] || [];
const shown = list => list.map(item => `${item.scope}:${item.cnj}`).sort();
const held = async (person, cnj) => (await person.state()).state.processes.filter(item => digits(item.number) === digits(cnj)).map(item => item.scope);

test('REV40D-OBS-01 (a): salvar de novo a mesma aba não muda de quem é a exclusão, e o escritório continua descobrindo o processo', async () => {
  const office = await officeWithSources(['gestor', 'estagiario']);
  try {
    const { people, sync, djen, datajud, ingest } = office;
    const { titular, gestor, estagiario } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await gestor.save(state => { state.terms.push(privateTerm(gestor.id)); });
    await djen({ 777888: [djenItem(101, PRIVATE_CNJ)] });
    await sync(gestor);
    assert.deepEqual(await held(gestor, PRIVATE_CNJ), ['private']);

    const tab = await screenOf(gestor);
    await tab.remove(PRIVATE_CNJ, 'private');
    assert.equal(await tab.feature.reenableProcessDiscovery(PRIVATE_CNJ), true, JSON.stringify(tab.toasts));
    // A publicação saiu da janela do DJEN; o DataJud recria o processo na resposta da sincronização.
    await djen({});
    await datajud({ [digits(PRIVATE_CNJ)]: datajudRecord() });
    await tab.applySync(await sync(gestor));
    assert.deepEqual(await held(gestor, PRIVATE_CNJ), ['private']);
    assert.deepEqual(await held(titular, PRIVATE_CNJ), []);

    // Versão anterior: o registro da resposta não trazia escopo, e a tela declarava a exclusão como do escritório.
    for (const record of tab.store.state.processes) { delete record.scope; delete record.privateOwnerUserId; }
    await tab.remove(PRIVATE_CNJ, 'office');
    assert.equal(tab.store.state.settings[KEY].at(-1).scope, 'office', 'a aba declara o que recebeu sem escopo como do escritório');
    const [first] = await listOf(gestor);
    assert.deepEqual([first.scope, first.privateOwnerUserId], ['private', gestor.id]);
    for (const round of [1, 2, 3]) {
      tab.store.state.settings.guidedTourSeen = round;
      assert.equal(await tab.store.flush(), true);
      assert.deepEqual(tab.store.lastFlush.discardedCollections, []);
      assert.deepEqual(await listOf(gestor), [first], `salvamento ${round + 1} da mesma aba: o item continua igual`);
      for (const person of [titular, estagiario]) assert.deepEqual(await listOf(person), [], `${person.name}, salvamento ${round + 1}`);
    }
    // A exclusão é só do acervo do gestor: o escritório ainda descobre o mesmo processo.
    assert.equal(await ingest({ processes: [{ id: 'djen:gestor', number: PRIVATE_CNJ, source: 'DJEN/CNJ', scope: 'private', privateOwnerUserId: gestor.id }] }), 0);
    assert.equal(await ingest({ processes: [{ id: 'coleta-escritorio', number: PRIVATE_CNJ, source: 'DJEN/CNJ', scope: 'office' }] }), 1);
    // A própria aba ainda reativa a descoberta.
    assert.equal(await tab.feature.reenableProcessDiscovery(PRIVATE_CNJ), true, JSON.stringify(tab.toasts));
    assert.deepEqual(await listOf(gestor), []);
  } finally {
    await office.end();
  }
});

test('REV40D-OBS-01 (b) e (c), e OBS-04: gravação direta na rota, com o processo só nos dados derivados', async () => {
  const office = await officeWithSources(['gestor', 'associada', 'contratada', 'estagiario']);
  try {
    const { people, ingest } = office;
    const { titular, gestor, associada, contratada, estagiario } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await gestor.save(state => { state.terms.push(privateTerm(gestor.id)); });
    await associada.save(state => { state.terms.push(privateTerm(associada.id, '555444')); });
    const own = async person => shown((await listOf(person)).filter(item => item.scope === 'private' || item.scope === 'restricted'));
    const everyone = Object.values(people);
    const officeItems = async () => (await Promise.all(everyone.map(listOf))).flat().filter(item => item.scope === 'office');

    // (b) O processo de cada termo particular está só nos dados derivados, sem escopo gravado.
    assert.equal(await ingest({ processes: [
      { id: 'derivado-gestor', number: PRIVATE_CNJ, source: 'DataJud / CNJ', monitoredTermIds: ['termo-particular-777888'] },
      { id: 'derivado-associada', number: OTHER_CNJ, source: 'DataJud / CNJ', monitoredTermIds: ['termo-particular-555444'] }
    ] }), 2);
    await gestor.save(state => { state.settings[KEY] = [{ cnj: digits(PRIVATE_CNJ), scope: 'office' }]; });
    await associada.save(state => { state.settings[KEY] = [{ cnj: digits(OTHER_CNJ), scope: 'office' }]; });
    assert.deepEqual([await own(gestor), await own(associada)], [[`private:${digits(PRIVATE_CNJ)}`], [`private:${digits(OTHER_CNJ)}`]]);
    assert.deepEqual(await officeItems(), []);

    // (c) Declarado particular, com processo do escritório de mesmo número só nos derivados: continua particular.
    assert.equal(await ingest({ processes: [{ id: 'derivado-escritorio', number: OFFICE_CNJ, source: 'DJEN/CNJ', scope: 'office' }] }), 1);
    await contratada.save(state => { state.settings[KEY] = [{ cnj: digits(OFFICE_CNJ), scope: 'private' }]; });
    await gestor.save(state => { state.settings[KEY].push({ cnj: digits(OFFICE_CNJ), scope: 'private' }); });
    // Quem não administra também não impede a descoberta declarando o item como do escritório ou sem escopo.
    const refused = await estagiario.save(state => { state.settings[KEY] = [{ cnj: digits(OFFICE_CNJ), scope: 'office' }]; });
    assert.ok(refused.discardedCollections.includes('settings'), 'a recusa é informada');
    await associada.save(state => { state.settings[KEY].push({ cnj: digits(OFFICE_CNJ) }); });
    assert.deepEqual(await officeItems(), []);
    assert.deepEqual(await listOf(titular), []);
    assert.deepEqual([await own(contratada), await own(estagiario)], [[`private:${digits(OFFICE_CNJ)}`], []]);
    assert.equal(await ingest({ processes: [{ id: 'nova-coleta', number: OFFICE_CNJ, source: 'DJEN/CNJ', scope: 'office' }] }), 1, 'a coleta do escritório não foi impedida');
    assert.ok((await (await titular.get('/api/events')).json()).processes.some(item => digits(item.number) === digits(OFFICE_CNJ)));

    // Quem administra continua impedindo a descoberta para o escritório, e a equipe lê.
    await titular.save(state => { state.settings[KEY] = [{ cnj: digits(OFFICE_CNJ), scope: 'office' }]; });
    assert.deepEqual(shown(await listOf(estagiario)), [`office:${digits(OFFICE_CNJ)}`]);
    assert.equal(await ingest({ processes: [{ id: 'outra-coleta', number: OFFICE_CNJ, source: 'DJEN/CNJ', scope: 'office' }] }), 0);

    // OBS-04: número livre, da própria pessoa e de terceiro têm a mesma resposta para quem pede.
    const FREE = '50088888820998210001';
    const answers = [];
    for (const cnj of [FREE, digits(PRIVATE_CNJ), digits(OTHER_CNJ)]) {
      const before = await listOf(contratada);
      const answer = await contratada.save(state => { state.settings[KEY].push({ cnj }); });
      const added = (await listOf(contratada)).filter(item => !before.some(known => known.id === item.id));
      answers.push([answer.discardedCollections || [], added.map(item => [item.cnj === cnj, item.scope, item.privateOwnerUserId === contratada.id, Object.keys(item).sort().join()])]);
    }
    assert.deepEqual(answers[1], answers[0], 'o que está na lista de outra pessoa não muda a resposta');
    assert.deepEqual(answers[2], answers[0]);
    assert.equal(answers[0][1].length, 1);
    const before = await listOf(contratada);
    await contratada.save(state => { state.settings[KEY].push({ cnj: FREE }, FREE); });
    assert.deepEqual(await listOf(contratada), before, 'o número que já é da própria pessoa não se repete');
    assert.deepEqual([await own(gestor), await own(associada)], [[`private:${digits(OFFICE_CNJ)}`, `private:${digits(PRIVATE_CNJ)}`], [`private:${digits(OFFICE_CNJ)}`, `private:${digits(OTHER_CNJ)}`]], 'os itens das donas continuam iguais');
  } finally {
    await office.end();
  }
});

test('REV40D-OBS-01 e 04: decisão por gravação', () => {
  const cnj = digits(PRIVATE_CNJ);
  const mine = { scope: 'private', privateOwnerUserId: 'eu' };
  const item = (id, extra) => ({ id, cnj, deletedAt: '2026-12-10T00:00:00.000Z', ...extra });
  const save = ({ list = [], processes = [], next = [], submitted, terms = [], intimations = [], ...extra }) => {
    const result = mergeSuppressions({ current: { settings: { [KEY]: list }, processes, terms, intimations }, nextProcesses: next, submitted, user: { id: 'eu' }, ...extra });
    return { ...result, scopes: result.list.map(entry => entry.scope).sort() };
  };
  const officeProcess = { id: 'e', number: PRIVATE_CNJ, scope: 'office' };
  const ownProcess = { id: 'p', number: PRIVATE_CNJ, ...mine };
  for (const canManage of [true, false]) {
    // Reenvio sem identificador: o item da pessoa fica como está, qualquer que seja o escopo que a tela declare.
    for (const scope of ['office', 'private', undefined]) {
      const again = save({ list: [item('meu', mine)], submitted: [{ cnj, ...(scope ? { scope } : {}) }], canManage });
      assert.deepEqual([again.list, again.refused, again.unresolved], [[item('meu', mine)], false, false], `${scope}, administra: ${canManage}`);
    }
    // Declarado particular nunca vira do escritório: retirado do acervo, só nos derivados ou em lugar nenhum.
    assert.deepEqual(save({ processes: [officeProcess], submitted: [{ cnj, scope: 'private' }], canManage }).scopes, ['private']);
    assert.deepEqual(save({ derived: { processes: [officeProcess] }, submitted: [{ cnj, scope: 'private' }], canManage }).scopes, ['private']);
    assert.deepEqual(save({ submitted: [{ cnj, scope: 'private' }], canManage }).scopes, ['private']);
    // Processo dos derivados sem escopo: o termo ou a publicação dizem de quem é.
    const term = { id: 't', type: 'oab', oabNumber: '777888', oabUf: 'SP', ...mine };
    const derived = { processes: [{ id: 'd', number: PRIVATE_CNJ, source: 'DataJud / CNJ', monitoredTermIds: ['t'] }] };
    assert.deepEqual(save({ terms: [term], derived, submitted: [{ cnj, scope: 'office' }], canManage }).scopes, ['private']);
    const publications = [{ id: 'pub', process: PRIVATE_CNJ, source: 'DJEN', ...mine }];
    assert.deepEqual(save({ derived: { processes: [{ id: 'd', number: PRIVATE_CNJ, source: 'DataJud / CNJ' }], publications }, submitted: [{ cnj, scope: 'office' }], canManage }).scopes, ['private']);
    assert.deepEqual(save({ intimations: publications, submitted: [{ cnj, scope: 'office' }], canManage }).scopes, ['private'], 'só a publicação particular sobrou');
    // A mesma exclusão do escritório feita depois, com o particular já excluído, grava as duas.
    assert.deepEqual(save({ list: [item('meu', mine)], processes: [officeProcess], submitted: [item('meu', mine), { cnj, scope: 'office' }], canManage }).scopes, ['office', 'private']);
    assert.deepEqual(save({ processes: [officeProcess, ownProcess], next: [officeProcess], submitted: [{ cnj, scope: 'office' }], canManage }).scopes, ['private']);
    // O que é de terceiro não muda nada: nem a lista visível, nem a recusa, nem a necessidade de consultar os derivados.
    const free = save({ submitted: [{ cnj }], canManage });
    for (const other of [{ scope: 'private', privateOwnerUserId: 'colega' }, { scope: 'restricted', restrictedToUserId: 'colega' }, { scope: 'restricted', restrictedToUserId: '' }]) {
      const taken = save({ list: [item('alheio', other)], intimations: [{ id: 'x', process: PRIVATE_CNJ, source: 'DJEN', scope: 'private', privateOwnerUserId: 'colega' }], submitted: [{ cnj }], canManage });
      assert.deepEqual(taken.list[0], item('alheio', other));
      const visible = taken.list.slice(1).map(({ id: _id, deletedAt: _at, ...entry }) => entry);
      assert.deepEqual([visible, taken.refused, taken.unresolved], [free.list.map(({ id: _id, deletedAt: _at, ...entry }) => entry), free.refused, free.unresolved], JSON.stringify(other));
    }
    // Aba da versão anterior, que guarda a lista inteira com as datas, não copia o que é dos outros.
    const legacy = item('alheio', { scope: 'restricted', restrictedToUserId: 'colega' });
    assert.deepEqual(save({ list: [legacy], submitted: [{ cnj, deletedAt: legacy.deletedAt, source: 'DJEN' }], canManage }).list, [legacy]);
  }
  // Processo do escritório que só está nos derivados: quem administra impede a descoberta; os demais, não.
  assert.deepEqual(save({ derived: { processes: [officeProcess] }, submitted: [{ cnj, scope: 'office' }], canManage: true }).scopes, ['office']);
  const denied = save({ derived: { processes: [officeProcess] }, submitted: [{ cnj, scope: 'office' }] });
  assert.deepEqual([denied.scopes, denied.refused], [[], true]);
  // Retirado do acervo pela própria gravação, continua valendo para o escritório.
  assert.deepEqual(save({ processes: [officeProcess], submitted: [{ cnj, scope: 'office' }] }).scopes, ['office']);
});
