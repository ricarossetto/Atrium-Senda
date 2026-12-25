/** Rodada 40B — dados exportados do processo e eventos gerados pela tela: R40A-P3-04, R40A-P3-06 e R40A-P1-01. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createMonitoringFeature } from '../js/features/monitoring.js';
import { createProcessesFeature, PROCESS_DOSSIER_OMISSIONS } from '../js/features/processes.js';
import { Store } from '../js/core/store.js';

const NUMBER = '5001111-10.2099.8.21.0001';
const item = {
  id: 'proc-1', number: NUMBER, client: 'Cliente Teste', scope: 'office', accessKey: 'SEGREDO-1', chaveAcesso: 'SEGREDO-2',
  portal: { senhaPortal: 'SEGREDO-3', chave_de_acesso: 'SEGREDO-4', usuario: 'advogada.teste' }, segredoDeJustica: true
};
const privateMark = { scope: 'private', privateOwnerUserId: 'eu' };

function exportWith(state) {
  const toasts = [];
  let saved = null;
  const feature = createProcessesFeature({
    store: { state: { settings: {}, configuration: {}, processes: [item], ...state }, save() {}, audit() {}, async flush() { return true; } },
    documentRef: { getElementById: () => null, querySelectorAll: () => [], documentElement: { dataset: { ui: 'v2' } } },
    normalizeText: String, escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders() {}, openModal() {}, secureFetch: async () => ({ json: async () => ({}) }), getLinkedTasks: () => [], getLinkedIntimations: () => [],
    isTerminalStatus: () => false, showToast: message => toasts.push(message), exportJson: (dossier, name) => { saved = { dossier, name }; }
  });
  feature.exportProcess(structuredClone(item));
  return { ...saved, toasts };
}

test('R40A-P3-04: o arquivo do processo leva só registros atuais do escritório, sem segredos, e diz o que não leva', () => {
  const { dossier, toasts } = exportWith({
    tasks: [
      { id: 't-ok', process: NUMBER, title: 'Tarefa do escritório' },
      { id: 't-priv', process: NUMBER, title: 'PARTICULAR', ...privateMark },
      { id: 't-lixo', process: NUMBER, title: 'LIXEIRA', active: false, deletedAt: '2026-12-01T00:00:00.000Z' },
      { id: 't-abs', process: NUMBER, title: 'ABSORVIDA', active: false, absorbedInto: 't-ok' }
    ],
    intimations: [
      { id: 'i-ok', process: NUMBER, text: 'Publicação' },
      { id: 'i-priv', process: NUMBER, text: 'PARTICULAR', ...privateMark },
      { id: 'i-abs', process: NUMBER, text: 'ABSORVIDA', mergedInto: 'i-ok' },
      { id: 'i-sup', process: NUMBER, text: 'SUPRIMIDA', captureSuppressed: true }
    ],
    documents: [
      { id: 'd-ok', ownerType: 'process', ownerId: 'proc-1', name: 'contrato.pdf' },
      { id: 'd-lixo', ownerType: 'process', ownerId: 'proc-1', name: 'LIXEIRA.pdf', deletedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'd-priv', ownerType: 'process', ownerId: 'proc-1', name: 'PARTICULAR.pdf', ...privateMark }
    ],
    audit: [
      { id: 'a-ok', action: 'Processo cadastrado', detail: `${NUMBER} · Cliente Teste`, scope: 'office' },
      { id: 'a-id', action: 'Processo atualizado', detail: 'sem número', entityType: 'process', entityId: 'proc-1', scope: 'office' },
      { id: 'a-priv', action: 'Tarefa atribuída', detail: `PARTICULAR · ${NUMBER}`, ...privateMark },
      { id: 'a-rest', action: 'Tarefa excluída', detail: `PARTICULAR · ${NUMBER}`, scope: 'restricted', restrictedToUserId: 'eu' }
    ]
  });
  const ids = list => list.map(entry => entry.id);
  assert.deepEqual(ids(dossier.linked.tasks), ['t-ok']);
  assert.deepEqual(ids(dossier.linked.intimations), ['i-ok']);
  assert.deepEqual(ids(dossier.linked.documents), ['d-ok']);
  assert.deepEqual(ids(dossier.audit), ['a-ok', 'a-id']);
  const text = JSON.stringify(dossier);
  assert.doesNotMatch(text, /PARTICULAR|LIXEIRA|ABSORVIDA|SUPRIMIDA|SEGREDO-/);
  assert.equal(dossier.process.portal.usuario, 'advogada.teste');
  assert.equal(dossier.process.segredoDeJustica, true, 'a marca de segredo de justiça não é segredo de acesso');
  assert.deepEqual(dossier.notIncluded, [...PROCESS_DOSSIER_OMISSIONS]);
  for (const missing of ['agenda', 'financeiros', 'cálculos', 'arquivos', 'particulares', 'lixeira']) assert.ok(dossier.notIncluded.some(entry => entry.includes(missing)), missing);
  assert.match(toasts[0], /Agenda, financeiro, cálculos, arquivos e registros particulares não entram/);
});

test('R40A-P3-06: a auditoria do DataJud registra a troca, sem nenhum trecho da chave', async () => {
  const events = [];
  const feature = createMonitoringFeature({
    store: { state: { settings: {}, terms: [], sources: [] }, audit: (...args) => events.push(args), save() {}, async flush() { return true; } },
    documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null }, showToast() {}, closeModal() {}, openModal() {}, escapeHtml: String, formatDateTime: String
  });
  feature.render = () => {};
  await feature.saveDataJud({ apiKey: 'CHAVE-SINTETICA-0001' });
  await feature.saveDataJud({ apiKey: '' });
  assert.deepEqual(events.map(event => event[1]), ['Chave atualizada.', 'Chave removida.']);
  assert.doesNotMatch(JSON.stringify(events), /CHAVE-SIN/);
});

test('R40A-P1-01: o evento criado pela tela leva o registro citado', async () => {
  const previous = Store.state;
  const save = Store.save;
  try {
    Store.state = { audit: [] };
    Store.save = () => {};
    const entry = Store.audit('Processo cadastrado', NUMBER, { type: 'process', id: 'proc-1' });
    assert.equal(entry.entityType, 'process');
    assert.equal(entry.entityId, 'proc-1');
    assert.equal(Store.audit('Ação', 'texto', 'Advogada Teste').actor, 'Advogada Teste', 'autor na terceira posição continua aceito');
    assert.equal('entityType' in Store.audit('Ação', 'texto'), false);
  } finally {
    Store.state = previous;
    Store.save = save;
  }
  // Toda tela que cita registro do acervo informa qual é.
  const feature = name => readFile(new URL(`../js/features/${name}.js`, import.meta.url), 'utf8');
  for (const [name, action] of [['processes', /'Processo (?:excluído|cadastrado)'|Andamento manual/], ['tasks', /'(?:Tarefa [^']+|TimeSheet registrado)'/], ['contacts', /'Contato [^']+'/], ['leads', /'(?:Atendimento|Novo atendimento)[^']*'/], ['monitoring', /'Termo [^']+'/], ['financial', /'(?:Lançamento financeiro|Despesa)[^']*'/]]) {
    const calls = (await feature(name)).split('\n').filter(line => /store\.audit\(/.test(line) && action.test(line) && !/'Tarefas |'Configuração/.test(line));
    assert.ok(calls.length > 0, name);
    for (const call of calls) assert.match(call, /\{ type: '|financeAuditTarget\(/, `${name}: ${call.trim().slice(0, 120)}`);
  }
});
