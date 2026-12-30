/** Rodada 40C — a exportação da auditoria só gera arquivo com tudo gravado: REV40B-OBS-01. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createAuditFeature, createLedgerLoader } from '../js/features/audit.js';
import { buildAuditExport } from '../lib/http/audit-export-route.mjs';
import { RESTRICTED_AUDIT_DETAIL } from '../lib/office/audit-scope.mjs';

const ledger = { total: 2, events: [{ id: 'a' }, { id: 'b' }] };
const answer = (body, { ok = true } = {}) => ({ ok, json: async () => { if (body instanceof Error) throw body; return body; } });

/** Exporta como a tela faz e devolve o que a pessoa vê: arquivos baixados e aviso. */
async function exportWith({ flush = async () => true, response = answer(ledger) }) {
  const files = [];
  const toasts = [];
  let requests = 0;
  const feature = createAuditFeature({
    store: { state: { audit: [{ id: 'local' }] } }, documentRef: { getElementById: () => null }, getIsoDate: () => '2026-12-26',
    loadLedger: createLedgerLoader({ flush, fetchLedger: async () => { requests += 1; return response; } }),
    exportJson: data => files.push(data), showToast: (message, type) => toasts.push([message, type])
  });
  const done = await feature.export();
  return { done, files, toasts, requests };
}

test('REV40B-OBS-01: gravação pendente que falhou mostra o erro, não consulta o servidor e não gera arquivo', async () => {
  for (const flush of [async () => false, async () => undefined, async () => { throw new Error('Sem conexão.'); }]) {
    const { done, files, toasts, requests } = await exportWith({ flush });
    assert.deepEqual([done, files.length, requests, toasts.length, toasts[0][1]], [false, 0, 0, 1, 'error']);
    assert.match(toasts[0][0], /^Não foi possível exportar a auditoria\. /);
  }
  const { toasts } = await exportWith({ flush: async () => false });
  assert.match(toasts[0][0], /ainda não foram salvas no servidor/);
});

test('REV40B-OBS-01: resposta recusada, ilegível ou incompleta também não vira arquivo; com tudo gravado, o arquivo sai', async () => {
  for (const response of [answer({ message: 'Sem permissão.' }, { ok: false }), answer(new Error('JSON cortado')), answer({}), answer({ total: 3, events: [{ id: 'a' }] }), answer(null)]) {
    const { done, files, toasts } = await exportWith({ response });
    assert.deepEqual([done, files.length, toasts.length, toasts[0][1]], [false, 0, 1, 'error']);
  }
  const { done, files, toasts, requests } = await exportWith({});
  assert.deepEqual([done, files, requests, toasts], [true, [ledger], 1, [['Auditoria exportada: 2 eventos.', 'success']]]);
  const portal = await readFile(new URL('../js/portal.js', import.meta.url), 'utf8');
  assert.match(portal, /createLedgerLoader\(\{\s*flush: \(\) => Store\.flush\(\),/, 'a tela usa a gravação de verdade');
});

test('REV40B-OBS-01: detailsHidden conta só o detalhe que esta pessoa não leu', () => {
  const result = buildAuditExport([
    { id: 'a', at: '2026-12-20T10:00:00.000Z', scope: 'restricted', detail: 'texto de quem praticou a ação' },
    { id: 'b', at: '2026-12-21T10:00:00.000Z', scope: 'restricted', detail: RESTRICTED_AUDIT_DETAIL }, { id: 'c', scope: 'office', detail: 'x' }
  ]);
  assert.deepEqual([result.total, result.detailsHidden], [3, 1]);
});
