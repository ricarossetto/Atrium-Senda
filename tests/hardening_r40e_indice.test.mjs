/** Rodada 40E — a coleta lê cada publicação uma vez só para respeitar as exclusões: REV40D-OBS-05. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { suppressionRules } from '../lib/office/process-suppressions.mjs';

const KEY = 'processDiscoverySuppressions';
const EXCLUDED = 400;
const PUBLICATIONS = 15_000;
const cnj = index => `${String(5_000_000 + index).padStart(7, '0')}-12.2099.8.21.0001`;
const digits = value => value.replace(/\D/g, '');
const TERMS = [
  { id: 'termo-escritorio', type: 'oab', registration: 'OAB/RS 111222', oabNumber: '111222', oabUf: 'RS', active: true, scope: 'office' },
  { id: 'termo-dona', type: 'oab', registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP', active: true, scope: 'private', privateOwnerUserId: 'dona' }
];

/** Publicação que conta quantas vezes o número do processo foi lido. */
function counted(record, reads) {
  const { process } = record;
  return Object.defineProperty({ ...record }, 'process', { enumerable: true, get() { reads.total += 1; return process; } });
}

function office({ excluded = EXCLUDED, publications = PUBLICATIONS } = {}) {
  const reads = { total: 0 };
  const list = Array.from({ length: excluded }, (_, index) => ({
    id: `desc-${index}`, cnj: digits(cnj(index)), deletedAt: '2026-12-20T10:00:00.000Z',
    ...(index % 2 ? { scope: 'private', privateOwnerUserId: 'dona' } : { scope: 'office', deletedByUserId: 'titular' })
  }));
  const intimations = Array.from({ length: publications }, (_, index) => counted({
    id: `pub-${index}`, process: cnj(index % (excluded * 5)),
    // Metade dos números excluídos tem publicação do escritório; a outra, só da advogada.
    ...(index % (excluded * 5) % 4 < 2 ? { scope: 'office', matchedTermIds: ['termo-escritorio'] } : { scope: 'private', privateOwnerUserId: 'dona', matchedTermIds: ['termo-dona'] })
  }, reads));
  return { reads, state: { settings: { [KEY]: list }, terms: TERMS, processes: [], intimations } };
}
const collected = excluded => Array.from({ length: excluded * 2 }, (_, index) => ({ id: `coletado-${index}`, number: cnj(index), source: 'DJEN/CNJ' }));

test('REV40D-OBS-05: 400 exclusões e 15 mil publicações: cada publicação é lida uma vez, e o tempo é baixo', () => {
  const { reads, state } = office();
  const start = performance.now();
  const rules = suppressionRules(state);
  assert.equal(reads.total, 0, 'sem processo coletado, nenhuma publicação é lida');
  const kept = rules.keep(collected(EXCLUDED));
  const took = performance.now() - start;
  assert.ok(kept.length >= EXCLUDED && kept.length < EXCLUDED * 2, `${kept.length} mantidos`);
  // Uma leitura para montar o índice; as demais são das poucas publicações dos números excluídos.
  assert.ok(reads.total <= PUBLICATIONS * 3, `${reads.total} leituras para ${PUBLICATIONS} publicações`);
  assert.ok(took < 3_000, `${took.toFixed(0)} ms`);

  const before = reads.total;
  rules.keep(collected(EXCLUDED));
  assert.ok(reads.total - before <= PUBLICATIONS, 'a segunda etapa da mesma coleta não percorre o acervo de novo');
});

test('REV40D-OBS-05: dobrar as exclusões não dobra as leituras', () => {
  const readsFor = excluded => {
    const { reads, state } = office({ excluded, publications: 6_000 });
    suppressionRules(state).keep(collected(excluded));
    return reads.total;
  };
  const [small, large] = [readsFor(100), readsFor(400)];
  assert.ok(large <= small * 1.5, `${small} leituras com 100 exclusões, ${large} com 400`);
});

test('REV40D-OBS-05: o índice decide como a leitura completa, no acervo e fora dele', () => {
  const { state } = office({ excluded: 40, publications: 400 });
  const { intimations } = state;
  // De referência: um escritório por número, só com as publicações dele.
  const reference = record => suppressionRules({ ...state, intimations: intimations.filter(item => item.process === record.number) }).blocks(record);
  const records = [undefined, 'office', 'private'].flatMap(scope => collected(40).map(record => ({ ...record, ...(scope ? { scope } : {}), ...(scope === 'private' ? { privateOwnerUserId: 'dona' } : {}) })));
  const expected = records.map(reference);
  assert.deepEqual(new Set(expected), new Set([true, false]), 'há bloqueados e liberados');
  const inside = suppressionRules(state);
  const outside = suppressionRules({ ...state, intimations: [] }, { publications: intimations });
  const split = suppressionRules({ ...state, intimations: intimations.slice(0, 150) }, { publications: intimations.slice(150) });
  for (const rules of [inside, outside, split]) assert.deepEqual(records.map(rules.blocks), expected);
  // Registro vazio, sem número ou com número de outro formato não quebra o índice.
  assert.equal(suppressionRules({ ...state, intimations: [null, 'x', {}, { process: 12 }, ...intimations] }).blocks(records[0]), expected[0]);
});
