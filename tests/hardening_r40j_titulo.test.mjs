/** Rodada 40J — REV40I-OBS-03: nome particular ao lado de "moral" ou da parte contrária, e nome de devoção em "-ção". */
import assert from 'node:assert/strict';
import test from 'node:test';

import { releaseReservedClients } from '../lib/office/reserved-client.mjs';
import { withoutClientName } from '../lib/office/title-client.mjs';

const NAME = 'Ana Lima';
const CNJ = '5006666-12.2099.8.21.0001';
const REMOVED = [
  ['ação ana lima bradesco s/a', 'ação bradesco s/a'], ['Ação Ana Lima Bradesco S/A', 'Ação Bradesco S/A'], ['ação ana lima banco do brasil', 'ação banco do brasil'], ['ação ana lima caixa econômica', 'ação caixa econômica'], ['ana lima itaú', 'itaú'],
  ['Dano moral ana lima', 'Dano moral'], ['Dano Moral Ana Lima', 'Dano Moral'], ['dano moral ana lima', 'dano moral'], ['Ana Lima Dano Moral', 'Dano Moral'], ['Danos morais ana lima', 'Danos morais'], ['Danos Morais Ana Lima', 'Danos Morais'], ['danos materiais ana lima', 'danos materiais'], ['Dano estético Ana Lima', 'Dano estético'],
  // Formatos das rodadas anteriores.
  ['Reintegração Ana Lima', 'Reintegração'], ['ana lima manutenção de posse', 'manutenção de posse'], ['Ana Lima Danos Morais', 'Danos Morais'], ['Ação de Ana Lima contra o INSS', 'Ação contra o INSS'], ['ação de ana lima contra o inss', 'ação contra o inss']
];
const KEPT = [
  'Ação de Ana Lima do Coração de Jesus', 'ação de ana lima do coração de jesus', 'AÇÃO DE ANA LIMA DO CORAÇÃO DE JESUS', 'Ana Lima Coração', 'Ana Lima da Exaltação da Cruz', 'Ana Lima da Concepção', 'ana lima concepcao', 'Ana Lima da Adoração', 'Ana Lima da Bênção', 'Ana Lima da Consagração', 'Ana Lima Conceição', 'ana lima assunção', 'Ana Lima da Ressurreição',
  'ação ana lima souza', 'Ação de Ana Lima Souza', 'Morais Ana Lima', 'morais ana lima', 'Ana Lima Morais', 'ana lima dos santos',
  // Limite declarado: a empresa que não está na lista é lida como sobrenome, porque pode ter o nome de outra pessoa.
  'ação ana lima souza ltda', 'ação ana lima xyz s/a'
];

test('REV40I-OBS-03: o nome sai ao lado de "moral" e da parte contrária, e o de outra pessoa não perde um pedaço', () => {
  for (const [title, expected] of REMOVED) {
    assert.equal(withoutClientName(title, NAME), expected, title);
    assert.equal(withoutClientName(expected, NAME), expected, `de novo: ${expected}`);
  }
  for (const title of KEPT) assert.equal(withoutClientName(title, NAME), title, title);
});

test('REV40I-OBS-03: a coleta usa a mesma regra no título do processo do escritório', () => {
  const own = { scope: 'private', privateOwnerUserId: 'dona' };
  for (const [title, expected] of [REMOVED[0], REMOVED[5], [KEPT[0], KEPT[0]]]) {
    const state = { processes: [{ id: 'p-dona', number: CNJ, client: NAME, title: NAME, ...own }, { id: 'p-escritorio', number: CNJ, client: '', title, scope: 'office' }], contacts: [], intimations: [], tasks: [] };
    releaseReservedClients(state, [CNJ]);
    assert.deepEqual(state.processes.map(item => item.title), [NAME, expected]);
  }
});

test('REV40I-OBS-03: título longo e repetido não fica lento', () => {
  for (const unit of ['danos morais ana lima ', 'ana lima coração ', 'danos     ']) {
    const title = unit.repeat(Math.ceil(1_000 / unit.length)).slice(0, 1_000);
    const start = performance.now();
    withoutClientName(title, NAME);
    assert.ok(performance.now() - start < 1_000, `${unit}: ${(performance.now() - start).toFixed(0)} ms`);
  }
});
