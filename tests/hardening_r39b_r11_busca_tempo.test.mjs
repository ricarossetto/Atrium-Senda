/**
 * Rodada 39B-R11 — as regras novas da busca (REV39B-R10-OBS-01 a OBS-03) custam na proporção do tamanho: trechos com
 * intervalo de fila, telefone na primeira linha, nome antes da senha e senha embaixo de "Senhas →".
 *
 * Mede tempo: rode sozinha. 100% Node puro, zero Chromium/Playwright, dados sintéticos de até 40 mil caracteres.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { hideSecrets, prepareSecretHiding } from '../lib/search-secrets.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { signInOwnerAndIntern } from './r39b-users.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const fill = (unit, size) => unit.repeat(Math.ceil(size / unit.length));

prepareSecretHiding();

/** Menor tempo entre as tentativas; para quando uma fica dentro do limite ou passa tanto dele que repetir não muda nada. */
function fastest(run, limit) {
  let ms = Infinity;
  for (let attempt = 0; attempt < 4 && ms >= limit; attempt += 1) {
    const startedAt = performance.now();
    run();
    ms = Math.min(ms, performance.now() - startedAt);
    if (limit && ms > limit * 3) break;
  }
  return ms;
}

const LABELS = [
  'senhas do dia: 1000-1500 ', 'lista de senhas: 1000-1500, ', 'senhas do dia: 1000-1500\n', 'lista de senhas:\nosvaldo (51) 99999-8888\n', 'senhas:\nligar para osvaldo (51) 99999-8888\n', 'senhas: pardal\n', 'senhas: pardal\nosvaldo ',
  'senha - código do (', 'senha - código do (portal) ', 'senha --> 1. ', 'senha: 1. osvaldo ', 'senha - gov.br: abc123 | ', 'senhas -\n', 'senha \u2192\n', 'senhas \u2192', 'senha '
];
const UNITS = [
  ' ', '\t', 'a', '1', 'a ', '1000-1500, ', '1000-1500 ', '7391-6284 / ', '(51) 99999-8888\n', 'osvaldo a1b2c\n', 'osvaldo / ', 'osvaldo: 4821\n', '(', '(2) ', 'inss: abc123 | ', 'osvaldo: abc123 | ', '\u2192\n', 'senhas \u2192\n', 'senha -\n', 'senha - ( ', 'senha - (a) abc123 ', '1. osvaldo ', '\n '
];
const ENDINGS = [' b', '\n[2] rubro', ' - b'];

test('OBS-01 a OBS-03: nenhuma repetição faz a leitura recomeçar, com 20 mil caracteres', () => {
  for (const label of LABELS) {
    for (const unit of UNITS) {
      for (const ending of ENDINGS) {
        const text = label + fill(unit, 20_000) + ending;
        const ms = fastest(() => hideSecrets(text), 150);
        assert.ok(ms < 150, `${JSON.stringify(label + unit)}… ${JSON.stringify(ending)} levou ${Math.round(ms)} ms`);
      }
    }
  }
});

test('OBS-01 a OBS-03: quatro vezes o tamanho custa perto de quatro vezes o tempo', () => {
  for (const [label, unit] of [
    ['lista de senhas: ', '1000-1500, 7391-6284, '], ['lista de senhas:\nosvaldo (51) 99999-8888\n', 'osvaldo a1b2c\n'], ['senhas: pardal\n', 'osvaldo / a1b2c / '], ['', 'senha - código do (portal) a1b2c '], ['', 'senha --> 1. osvaldo 7391\n'],
    ['', 'senhas \u2192\npardal\n'], ['', 'senhas do dia: 1000-1500 rubro\n'], ['senha - gov.br: abc123', ' | osvaldo: abc123']
  ]) {
    const run = size => {
      const text = `${label}${fill(unit, size)} b`;
      return () => hideSecrets(text);
    };
    const small = fastest(run(10_000), 0);
    // No quadrado, seriam dezesseis vezes.
    const allowed = small * 9 + 15;
    const ms = fastest(run(40_000), allowed);
    assert.ok(ms < allowed, `${JSON.stringify(label + unit)}: ${small.toFixed(1)} ms com 10 mil caracteres e ${ms.toFixed(1)} ms com 40 mil`);
  }
});

test('OBS-01 a OBS-03: pela rota real, a tarefa com 19,9 mil caracteres desses não para o servidor na busca do titular', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signInOwnerAndIntern(server);
    const save = async (tasks, headers) => {
      const { state, revision } = await (await fetch(`${server.baseUrl}/api/state`, { headers })).json();
      const saved = await postJson(`${server.baseUrl}/api/state`, { state: { ...state, tasks: [...(state?.tasks || []), ...tasks] }, revision }, headers);
      assert.equal(saved.status, 200, await saved.text());
    };
    const tasks = [['Lista de senhas: ', '1000-1500, 7391-6284, '], ['Senhas: pardal\n', 'Osvaldo / Rubro@77\n'], ['', 'Senha - código do (portal) Rubro@77\n'], ['Senhas \u2192\n', 'Bradesco: 4821\n']]
      .map(([label, unit], index) => ({ id: `longa-${index}`, title: `Tarefa Teste ${index} de Osvaldo`, notes: (label + fill(unit, 19_800)).slice(0, 19_900) }));
    await save(tasks, intern);
    // Cada gravação refaz o índice, e a busca seguinte lê os textos de novo. Vale a melhor de três medições.
    let best = Infinity;
    for (let attempt = 0; attempt < 3 && best >= 300; attempt += 1) {
      if (attempt) await save([{ id: `repete-${attempt}`, title: 'Tarefa comum' }], owner);
      let isOver = false;
      const search = fetch(`${server.baseUrl}/api/search?q=osvaldo`, { headers: owner }).finally(() => { isOver = true; });
      let worst = 0;
      while (!isOver) {
        const startedAt = performance.now();
        assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
        worst = Math.max(worst, performance.now() - startedAt);
        await pause(5);
      }
      const { results } = await (await search).json();
      assert.deepEqual(results.map(item => item.id).filter(id => id.startsWith('longa-')).sort(), tasks.map(task => task.id));
      assert.doesNotMatch(JSON.stringify(results), /rubro|7391/i);
      best = Math.min(best, worst);
    }
    assert.ok(best < 300, `na busca, /api/health esperou ${Math.round(best)} ms`);
  } finally {
    await server.stop();
  }
});
