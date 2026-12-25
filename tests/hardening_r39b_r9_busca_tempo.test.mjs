/**
 * Rodada 39B-R9 — REV39B-R8-BLK-01: palavra longa depois de "a seguinte" e espaços depois da marca de lista são
 * lidos uma vez só. Uma tarefa de 20 mil caracteres não pode parar o servidor durante a busca.
 *
 * Os finais trazem outra palavra depois da repetição: é ela que fazia a leitura recomeçar a cada letra ou espaço.
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos de até 40 mil caracteres por campo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SearchIndex } from '../lib/search-index.mjs';
import { hideSecrets } from '../lib/search-secrets.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';

const fill = (unit, size) => unit.repeat(Math.ceil(size / unit.length));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Menor tempo entre as tentativas. Para quando uma fica dentro do limite ou passa tanto dele que repetir não muda nada. */
async function fastest(run, limit) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 4 && ms >= limit; attempt += 1) {
    const startedAt = performance.now();
    await run();
    ms = Math.min(ms, performance.now() - startedAt);
    if (limit && ms > limit * 3) break;
  }
  return ms;
}

/** Os textos da revisão, com o rótulo, a repetição e o final. */
const REPORTED = [
  ['Senha é a seguinte ', 'a', ' b'], ['Senhas são as seguintes ', 'a1', ' b'], ['Senha é o seguinte ', '(a', ' b'], ['Senha é a seguinte ', 'eproc/', ' b'], ['Senha é a seguinte ', '1234-', ' b'],
  ['Senhas são as seguintes - ', '\t', ' - b'], ['Senhas são as seguintes - ', ' ', ' - b'], ['senha -> ', ' ', '\n[2] rubro'], ['senha -> ', '\t', '\n[2] rubro']
];
const LABELS = [
  'Senha é a seguinte ', 'Senha é a seguinte - ', 'Senha é a seguinte: ', 'Senha é a seguinte', 'Senhas são as seguintes ', 'Senhas são as seguintes - ', 'Senhas são as seguintes - - ', 'Senha é o seguinte ', 'Senha será a seguinte ',
  'Senha é a seguinte\n', 'Senhas são as seguintes -\n', 'Senhas são as seguintes\n1. ', 'senha --> ', 'Passo 1: senha -> passo ', 'senhas:\na\n#2 ', 'senhas: a, fone ', 'senha nubank: 4821 atualizado até ',
  'senha -> ', 'senha -> - ', 'senha: - ', 'senha: - 1. ', 'senha:\n1. ', 'senha:\n- [2] ', 'senhas:\n-> ', 'senhas:\n[1] ', 'senha nubank:\n- ', 'senha inss - ', 'senha é ', 'senha ', 'token -> ', 'token: - ', ''
];
const UNITS = [' ', '\t', ' \t', 'a', '1', 'a1', 'é', '(a', '- ', '->', 'eproc/', '1234-', 'a ', '\r\n', '[2] ', '>> ', '{2} ', '#2 ', '4004-0001 '];
const ENDINGS = [' b', ' - b', '\n[2] rubro', ' [oculto]', '\n- b', '!'];

// As primeiras chamadas só montam as expressões, uma vez por processo, e não medem a leitura.
for (const text of ['Senhas são as seguintes - pardal\n- rubro', 'Senha é pardal \u2192 fim']) for (let round = 0; round < 3; round += 1) hideSecrets(text);

test('BLK-01: os textos da revisão caem para poucos milissegundos, com 20 e com 40 mil caracteres', async () => {
  for (const [label, unit, ending] of REPORTED) {
    for (const [size, limit] of [[20_000, 60], [40_000, 120]]) {
      const text = label + fill(unit, size) + ending;
      const ms = await fastest(() => hideSecrets(text), limit);
      assert.ok(ms < limit, `${JSON.stringify(label + unit)}… ${JSON.stringify(ending)} com ${size} caracteres levou ${Math.round(ms)} ms`);
    }
  }
});

test('BLK-01: outra palavra, traço ou item depois da repetição não faz a leitura recomeçar', async () => {
  for (const label of LABELS) {
    for (const unit of UNITS) {
      for (const ending of ENDINGS) {
        const text = label + fill(unit, 20_000) + ending;
        const ms = await fastest(() => hideSecrets(text), 150);
        assert.ok(ms < 150, `${JSON.stringify(label + unit)}… ${JSON.stringify(ending)} levou ${Math.round(ms)} ms`);
      }
    }
  }
});

test('BLK-01: quatro vezes o tamanho custa perto de quatro vezes o tempo', async () => {
  for (const [label, unit, ending] of REPORTED) {
    const run = size => {
      const text = label + fill(unit, size) + ending;
      return () => hideSecrets(text);
    };
    const small = await fastest(run(10_000), 0);
    // No quadrado, seriam dezesseis vezes.
    const allowed = small * 9 + 15;
    const ms = await fastest(run(40_000), allowed);
    assert.ok(ms < allowed, `${JSON.stringify(label + unit)}: ${small.toFixed(1)} ms com 10 mil caracteres e ${ms.toFixed(1)} ms com 40 mil`);
  }
});

const HOSTILE = [`Senha é a seguinte ${fill('a', 19_870)} b`, `Senhas são as seguintes - ${fill('\t', 19_860)} - b`];

test('BLK-01: a tarefa com esse conteúdo é indexada em milissegundos, e o resto segue localizável', async () => {
  const state = {
    tasks: HOSTILE.map((text, index) => ({ id: `hostil-${index}`, title: 'Falar com perito Osvaldo', notes: text, description: text })),
    documents: [{ id: 'pdf', name: 'laudo.pdf', ownerType: 'contact', ownerId: 'c1', intelligence: { ocr: { checksum: 'leitura-teste' } } }]
  };
  let index;
  const ms = await fastest(async () => {
    index = new SearchIndex({ defaultPrompts: [], loadOcrText: async () => `${HOSTILE.join('\n')}\nPerito Osvaldo`, now: () => '2026-12-25T12:00:00.000Z' });
    await index.ensure({ revision: 'r1', state });
  }, 250);
  assert.ok(ms < 250, `a indexação levou ${Math.round(ms)} ms`);
  assert.deepEqual(index.search('perito osvaldo').map(item => item.id).sort(), ['hostil-0', 'hostil-1', 'pdf']);
});

test('BLK-01: pela rota real, a tarefa salva pelo estagiário não para o servidor na busca do titular, nem depois de outra gravação', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const limit = 400;
    const save = async (tasks, headers) => {
      const { state, revision } = await (await fetch(`${server.baseUrl}/api/state`, { headers })).json();
      const response = await postJson(`${server.baseUrl}/api/state`, { state: { ...state, tasks: [...(state?.tasks || []), ...tasks] }, revision }, headers);
      assert.equal(response.status, 200, await response.text());
    };
    /** Pior espera de `/api/health` enquanto o titular busca. */
    const worstHealth = async () => {
      let isOver = false;
      const search = fetch(`${server.baseUrl}/api/search?q=osvaldo`, { headers: owner }).finally(() => { isOver = true; });
      let worst = 0;
      while (!isOver) {
        const startedAt = performance.now();
        assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
        worst = Math.max(worst, performance.now() - startedAt);
        await pause(5);
      }
      const response = await search;
      assert.equal(response.status, 200);
      return { worst, ids: (await response.json()).results.map(item => item.id).sort() };
    };
    await save([{ id: 'comum-0', title: 'Falar com Osvaldo' }], owner);
    await worstHealth();
    await save(HOSTILE.map((text, index) => ({ id: `hostil-${index}`, title: `Tarefa Teste ${index}`, notes: text, description: text })), intern);
    // Cada gravação refaz o índice, e a busca seguinte lê os textos de novo.
    let best = Infinity;
    for (let attempt = 0; attempt < 3 && best >= limit; attempt += 1) {
      const { worst, ids } = await worstHealth();
      assert.ok(ids.includes('comum-0'), ids.join());
      best = Math.min(best, worst);
      if (worst >= limit) await save([{ id: `repete-${attempt}`, title: 'Tarefa comum' }], owner);
    }
    assert.ok(best < limit, `na primeira busca, /api/health esperou ${Math.round(best)} ms`);
    best = Infinity;
    for (let attempt = 0; attempt < 3 && best >= limit; attempt += 1) {
      await save([{ id: `comum-${attempt + 1}`, title: 'Outra tarefa comum de Osvaldo' }], owner);
      const { worst, ids } = await worstHealth();
      assert.ok(ids.includes(`comum-${attempt + 1}`), ids.join());
      best = Math.min(best, worst);
    }
    assert.ok(best < limit, `depois de outra gravação, /api/health esperou ${Math.round(best)} ms`);
  } finally {
    await server.stop();
  }
});
