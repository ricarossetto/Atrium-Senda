/** Rodada 40B — termo de monitoramento privado não é identificado para a equipe: R40A-P2-01. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { neutralizeSourceDetails, sharedTermFailure, sharedTermLabel } from '../lib/office/monitoring-scope.mjs';
import { baseState } from './r39-office.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';

const CNJ = '5007777-12.2099.8.21.0001';
const PRIVATE_TERMS = [
  { id: 'termo-processo', type: 'process', name: 'Processo acompanhado', registration: `Processo ${CNJ}`, processNumber: CNJ.replace(/\D/g, ''), active: true },
  { id: 'termo-oab', type: 'oab', name: 'Advogada Particular', registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP', active: true }
];
const OFFICE_TERM = { id: 'termo-escritorio', type: 'oab', name: 'Advogada Teste', registration: 'OAB/RS 111222', oabNumber: '111222', oabUf: 'RS', active: true, scope: 'office' };
const leaks = text => /5007777|777888/.test(text);

test('R40A-P2-01: andamento, eventos e fontes não identificam o termo privado, com o DJEN fora do ar e respondendo', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r40b-djen-'));
  const modeFile = path.join(directory, 'modo');
  await writeFile(modeFile, 'fail');
  const { context, people } = await officeWithMembers(['associada', 'estagiario', 'operacoes'], {
    env: offlineEnv({ R40B_DJEN_FILE: modeFile, KELLER_SKIP_COLLECTOR_ENV: 'false' })
  });
  try {
    const { associada, estagiario, operacoes, titular } = people;
    await titular.save(state => { state.terms = [OFFICE_TERM]; });
    await associada.save(state => { state.terms.push(...PRIVATE_TERMS.map(term => ({ ...term, scope: 'private', privateOwnerUserId: associada.id }))); });

    for (const mode of ['fail', 'ok']) {
      await writeFile(modeFile, mode);
      const seen = [];
      let finished = false;
      const sync = titular.post('/api/sync', {}).then(async res => { finished = true; return { status: res.status, text: await res.text() }; });
      while (!finished) {
        seen.push(await (await estagiario.get('/api/sync/status')).text());
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      const answer = await sync;
      assert.equal(answer.status, 200, answer.text.slice(0, 300));
      assert.equal(leaks(answer.text), false, `resposta da sincronização (${mode})`);
      assert.ok(seen.some(text => text.includes('monitoramento privado')), `o andamento passou pelo termo privado (${mode})`);
      assert.ok(seen.some(text => text.includes('OAB/RS 111222')), 'o termo do escritório continua identificado');
      assert.equal(leaks(seen.join('\n')), false, `andamento (${mode})`);
      for (const person of [estagiario, operacoes, titular]) {
        for (const route of ['/api/sync/status', '/api/events', '/api/state', '/api/integrations/judicial', '/api/system/diagnostic']) {
          assert.equal(leaks(await (await person.get(route)).text()), false, `${person.name} em ${route} (${mode})`);
        }
      }
      const source = (await titular.state()).state.sources.find(item => item.id === 'djen-cnj');
      if (mode === 'fail') {
        assert.equal(source.status, 'attention');
        assert.match(source.detail, /monitoramento privado: consulta não concluída/);
        assert.match(source.detail, /OAB\/RS 111222: DJEN respondeu HTTP 400/);
        const mine = await (await associada.get('/api/djen/capture-errors')).text();
        assert.ok(leaks(mine), 'a dona vê na fila qual termo falhou');
        assert.equal(leaks(await (await titular.get('/api/djen/capture-errors')).text()), false);
      } else assert.equal(source.status, 'ok');
    }
  } finally {
    await context.end();
    await rm(directory, { recursive: true, force: true });
  }
});

test('R40A-P2-01: detalhe de fonte gravado por versão anterior deixa de identificar o termo privado', async () => {
  const { context, people } = await officeWithMembers(['associada']);
  try {
    const owner = people.associada.id;
    await context.stop();
    await context.writeState(baseState({
      terms: [OFFICE_TERM, ...PRIVATE_TERMS.map(term => ({ ...term, scope: 'private', privateOwnerUserId: owner }))],
      sources: [{ id: 'djen-cnj', name: 'DJEN', status: 'attention', detail: `0 publicações lidas; processo ${CNJ}: DJEN respondeu HTTP 400 para o processo 50077771220998210001. | OAB/SP 777888: coleta parcial | OAB/RS 111222: coleta parcial` }]
    }));
    await context.start();
    await context.login();
    const { state } = await context.state();
    const { detail } = state.sources.find(item => item.id === 'djen-cnj');
    assert.equal(leaks(detail), false);
    assert.match(detail, /OAB\/RS 111222: coleta parcial/);
    assert.equal(leaks(await (await context.get('/api/search?q=777888')).text().then(text => JSON.stringify(JSON.parse(text).results))), false);
  } finally {
    await context.end();
  }
});

test('R40A-P2-01: rótulos dos termos e limpeza dos detalhes', async () => {
  const [byProcess, byOab] = PRIVATE_TERMS.map(term => ({ ...term, scope: 'private', privateOwnerUserId: 'dona' }));
  for (const term of [byProcess, byOab]) {
    assert.equal(sharedTermLabel(term), 'monitoramento privado');
    assert.equal(sharedTermFailure(term, `DJEN respondeu HTTP 400 para OAB 777888/SP, ${CNJ}`), 'monitoramento privado: consulta não concluída');
  }
  assert.equal(sharedTermFailure({ ...byProcess, scope: 'office' }, 'coleta parcial'), `processo ${CNJ}: coleta parcial`);
  const clean = (detail, terms) => neutralizeSourceDetails([{ id: 'djen', detail }], { terms })[0].detail;
  assert.equal(clean('OAB/SP 777888: coleta parcial', [{ ...byOab }, { ...byOab, id: 'x', oabUf: 'RS', registration: 'OAB/RS 777888', scope: 'office' }]), 'monitoramento privado: coleta parcial', 'mesmo número em outra UF é outro termo');
  assert.equal(clean(`processo ${CNJ.slice(0, 15)}`, []), 'termo monitorado', 'texto cortado no meio do número');
  assert.equal(clean('processo 1/3 lido', []), 'processo 1/3 lido');
  const server = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /DataJud: [^`]*\$\{number\}/, 'o andamento do DataJud não leva o número do processo');
});
