/**
 * Rodada 62D — regressões dos P4 conhecidos:
 * - R61D-01: varredura INPI pulada (skipped) não anuncia sucesso e a mensagem não aponta controle inexistente.
 * - DOM-02: normalizador do Domicílio usa a mesma regra conservadora de sigilo do núcleo.
 * - R58B-02: 409 de POST /api/state por revisão obsoleta devolve currentRevision.
 * 100% Node, dados sintéticos, sem navegador e sem fonte externa.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createInpiHttpHandler } from '../lib/http/inpi-routes.mjs';
import { normalizeDomicilioComunicacao } from '../lib/judicial/domicilio/domicilio-normalizer.mjs';
import { createInpiIntegrationFeature } from '../js/features/inpi-integration.js';
import { postJson, startTestServer } from './helpers.mjs';

const PASSWORD = 'Senha-Teste-R62D-2026!';
const CNJ_DIGITS = '50012345620248210001';

async function setupAccount(baseUrl) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'r62d_p4',
    displayName: 'Advogada Teste R62D',
    email: 'r62d_p4@example.test',
    workspaceName: 'Escritório Teste R62D',
    oab: '000000',
    oabUf: 'RS',
    enableMonitoring: false,
    password: PASSWORD
  });
  assert.equal(setupRes.status, 200, await setupRes.clone().text());
  const setup = await setupRes.json();
  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, skipMfa: true });
  assert.equal(verifyRes.status, 200, await verifyRes.clone().text());
  const verified = await verifyRes.json();
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  return { headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken } };
}

test('R61D-01: toast de varredura pulada não usa sucesso e a mensagem não aponta controle inexistente', async () => {
  const scanButton = { disabled: false, innerHTML: '<span>Verificar RPI Agora</span>' };
  const statusPill = { textContent: '', className: '' };
  const toasts = [];
  const mockDoc = {
    getElementById: id => (id === 'btnInpiScanNow' ? scanButton : id === 'inpiStatusPill' ? statusPill : null)
  };
  const responseFor = (url, method) => {
    if (url.includes('/scan')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, skipped: true, reason: 'monitoring-disabled', message: 'O monitoramento automático está desativado. Nenhuma varredura foi iniciada.' }) };
    }
    if (method === 'POST' || url.includes('/data')) return { ok: true, json: async () => ({ generatedAt: null, statistics: {}, matches: [] }) };
    if (url.includes('/status')) return { ok: true, json: async () => ({ ok: true }) };
    if (url.includes('/monitors')) return { ok: true, json: async () => ({ automatic: [], custom: [] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const feature = createInpiIntegrationFeature({
    documentRef: mockDoc,
    windowRef: { KellerAuth: { secureFetch: async (url, options = {}) => responseFor(url, options.method) } },
    showToast: (message, type) => toasts.push({ message, type }),
    store: { state: { sources: [] }, load: async () => {} }
  });
  await feature.triggerScan();
  assert.equal(toasts.length, 1, 'varredura pulada ainda informa o usuário uma vez');
  assert.notEqual(toasts[0].type, 'success', 'resposta skipped não pode sair como sucesso');
  assert.equal(toasts[0].type, 'warning', 'resposta skipped usa aviso');
  assert.match(toasts[0].message, /Nenhuma varredura foi iniciada/);

  const handler = createInpiHttpHandler({
    service: { runScan: async () => { throw new Error('não pode acionar o scanner'); } },
    assertAuthenticated: () => ({ username: 'admin', role: 'admin' }),
    getMonitoringPreference: () => false,
    readStateEnvelope: async () => ({ state: { sources: [] }, revision: 'revision-sintetica' }),
    persistStateEnvelope: async () => {},
    readJson: async () => ({ limit: 1, force: true }),
    json: (res, code, body) => { res.statusCode = code; res.body = body; }
  });
  const res = {};
  await handler({ method: 'POST' }, res, new URL('http://localhost/api/integrations/inpi/scan'));
  assert.equal(res.body.skipped, true);
  assert.equal(res.body.reason, 'monitoring-disabled');
  assert.doesNotMatch(res.body.message, /Ative a fonte INPI \/ RPI/i, 'não orienta controle que a UI não possui');
  assert.match(res.body.message, /monitoramento/i);
});

test('DOM-02: segredoJustica do Domicílio segue a regra conservadora do núcleo', () => {
  const rawBase = {
    numeroComunicacao: '99001',
    numeroProcesso: CNJ_DIGITS,
    dataComunicacao: '2026-09-20',
    tipoComunicacao: 'Intimação'
  };
  for (const value of [true, 'true', 'TRUE', ' true ', 1, '1', 'sim', 'on']) {
    const item = normalizeDomicilioComunicacao({ ...rawBase, segredoJustica: value });
    assert.equal(item.domicilioMeta.segredoJustica, true, `valor ${JSON.stringify(value)} deve marcar segredo de justiça`);
  }
  for (const value of [false, 'false', 'FALSE', 0, '0', '', null, undefined, 'nao', 'off']) {
    const item = normalizeDomicilioComunicacao({ ...rawBase, segredoJustica: value });
    assert.equal(item.domicilioMeta.segredoJustica, false, `valor ${JSON.stringify(value)} não marca segredo de justiça`);
  }
});

test('R58B-02: 409 de POST /api/state por revisão obsoleta devolve currentRevision', async () => {
  const server = await startTestServer({ env: { BETA_DISABLE_AUTOMATIONS: 'true' } });
  try {
    const { headers } = await setupAccount(server.baseUrl);
    const initialEnvelope = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: headers.Cookie } }).then(response => response.json());
    const seeded = await postJson(`${server.baseUrl}/api/state`, {
      revision: initialEnvelope.revision ?? null,
      state: { ...(initialEnvelope.state || {}), terms: [], sources: [], processes: [], intimations: [], contacts: [], tasks: [] }
    }, headers);
    assert.equal(seeded.status, 200, await seeded.clone().text());
    const envelope = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: headers.Cookie } }).then(response => response.json());
    assert.ok(envelope.revision, 'estado inicial precisa de revisão');
    const staleState = { ...envelope.state, settings: { ...(envelope.state?.settings || {}), officeSlogan: 'Alteração sintética R62D' } };
    const conflict = await postJson(`${server.baseUrl}/api/state`, { revision: 'revision-obsoleta-r62d', state: staleState }, headers);
    assert.equal(conflict.status, 409, await conflict.clone().text());
    const conflictBody = await conflict.json();
    assert.equal(conflictBody.code, 'REVISION_CONFLICT', 'código público de conflito de revisão');
    assert.equal(conflictBody.currentRevision, envelope.revision, '409 informa a revisão atual do servidor');
    assert.ok(conflictBody.message, 'mensagem humana preservada');
    const still = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: headers.Cookie } }).then(response => response.json());
    assert.equal(still.revision, envelope.revision, 'gravação recusada não avança a revisão');
    const saved = await postJson(`${server.baseUrl}/api/state`, { revision: envelope.revision, state: staleState }, headers);
    assert.equal(saved.status, 200, await saved.clone().text());
    const savedBody = await saved.json();
    assert.notEqual(savedBody.revision, envelope.revision, 'gravação válida avança a revisão');
  } finally {
    await server.stop();
  }
});
