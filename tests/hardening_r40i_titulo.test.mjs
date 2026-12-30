/** Rodada 40I — REV40H-OBS-06: palavra de título com maiúscula ao lado do nome e título todo em minúsculas. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { releaseReservedClients } from '../lib/office/reserved-client.mjs';
import { withoutClientName } from '../lib/office/title-client.mjs';

const NAME = 'Ana Lima';
const CNJ = '5006666-12.2099.8.21.0001';

test('REV40H-OBS-06: o nome sai quando a palavra vizinha é do título, com maiúscula ou em minúsculas', () => {
  for (const [title, expected] of [
    ['Reintegração Ana Lima', 'Reintegração'], ['Ana Lima Reintegração de posse', 'Reintegração de posse'], ['ANA LIMA REINTEGRAÇÃO DE POSSE', 'REINTEGRAÇÃO DE POSSE'], ['REINTEGRACAO ANA LIMA', 'REINTEGRACAO'],
    ['Manutenção de Posse Ana Lima', 'Manutenção de Posse'], ['Ana Lima Execuções Fiscais', 'Execuções Fiscais'], ['Rescisão Contratual Ana Lima', 'Rescisão Contratual'], ['Ana Lima Danos Morais', 'Danos Morais'], ['Ana Lima Pedido de Pensão', 'Pedido de Pensão'],
    ['ação ana lima', 'ação'], ['ação de ana lima contra o inss', 'ação contra o inss'], ['aposentadoria rural ana lima', 'aposentadoria rural'], ['ana lima pedido de pensão', 'pedido de pensão'], ['ana lima 2ª fase', '2ª fase'],
    // O nome tem maiúscula: a palavra em minúscula ao lado não é sobrenome.
    ['Ação Ana Lima aposentou-se', 'Ação aposentou-se']
  ]) {
    assert.equal(withoutClientName(title, NAME), expected, title);
    assert.equal(withoutClientName(expected, NAME), expected, `de novo: ${expected}`);
  }
});

test('REV40H-OBS-06: o nome de outra pessoa não perde um pedaço', () => {
  for (const title of [
    'ação ana lima souza', 'ação de ana lima dos santos', 'maria ana lima x inss', 'ação ana limarque', 'Ação de Ana Lima Souza', 'AÇÃO DE ANA LIMA SOUZA',
    // Sobrenomes que terminam como uma palavra de título ou que também são uma.
    'Ana Lima Conceição', 'ANA LIMA CONCEICAO', 'ana lima assunção', 'Ação de Ana Lima Falcão', 'Ana Lima Assumpção', 'Ana Lima Galvão', 'Ana Lima Nascimento', 'Ana Lima Sarmento', 'Ana Lima Morais', 'Ana Lima Câmara',
    // Limite declarado: palavra que não está na lista de título é lida como sobrenome.
    'Fornecimento Ana Lima', 'ana lima fornecimento'
  ]) assert.equal(withoutClientName(title, NAME), title, title);
});

test('REV40H-OBS-06: a coleta usa a mesma regra no título do processo do escritório', () => {
  const own = { scope: 'private', privateOwnerUserId: 'dona' };
  for (const [title, expected] of [['Reintegração Ana Lima', 'Reintegração'], ['ação ana lima souza', 'ação ana lima souza'], ['ana lima', 'Processo judicial']]) {
    const state = { processes: [{ id: 'p-dona', number: CNJ, client: NAME, title: NAME, ...own }, { id: 'p-escritorio', number: CNJ, client: '', title, scope: 'office' }], contacts: [], intimations: [], tasks: [] };
    releaseReservedClients(state, [CNJ]);
    assert.deepEqual(state.processes.map(item => item.title), [NAME, expected]);
  }
});
