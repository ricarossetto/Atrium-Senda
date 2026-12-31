/**
 * Rodada 61B — correções da Rodada 61A:
 * - R61A-01: cadastro sem monitoramento automático não agenda/executa primeiro sync nem scanner INPI.
 * - R61A-02: modelo oficial de contatos (Estado/Profissão) importa state/profession sem colunas descartadas.
 * 100% Node, sem navegador, sem rede externa e com dados sintéticos.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContactsFeature } from '../js/features/contacts.js';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'Senha-Teste-R61B-2026!';
const PROBE_FIXTURE = new URL('./fixtures/inpi-scan-probe.mjs', import.meta.url).href;

async function setupAccount(baseUrl, { username, enableMonitoring }) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Advogada Teste R61B',
    email: `${username}@example.test`,
    workspaceName: 'Escritório Teste R61B',
    oab: '000000',
    oabUf: 'RS',
    enableMonitoring,
    password: PASSWORD
  });
  assert.equal(setupRes.status, 200, await setupRes.clone().text());
  const setup = await setupRes.json();
  const verifyRes = await postJson(`${baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, skipMfa: true });
  assert.equal(verifyRes.status, 200, await verifyRes.clone().text());
  const verified = await verifyRes.json();
  assert.equal(verified.user.judicialMonitoringEnabled, enableMonitoring, 'preferência do onboarding persiste no perfil');
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  return { verified, headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken } };
}

async function seedDefaultSources(baseUrl, headers) {
  const envelope = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: headers.Cookie } }).then(response => response.json());
  const response = await postJson(`${baseUrl}/api/state`, {
    revision: envelope.revision ?? null,
    state: {
      ...(envelope.state || {}),
      sources: [
        { id: 'external-calendar', name: 'Agenda Externa (Webcal)', short: 'CAL', method: 'Webcal/iCal', status: 'planned', lastCheck: null, detail: 'Sintética' },
        { id: 'djen-cnj', name: 'DJEN / CNJ Oficial', short: 'CNJ', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Sintética' },
        { id: 'datajud-cnj', name: 'DataJud / CNJ', short: 'DJD', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Sintética' },
        { id: 'inpi-rpi', name: 'INPI / RPI Marcas', short: 'INPI', method: 'RPI Semanal (Terças)', status: 'ok', lastCheck: null, detail: 'Monitoramento semanal de marcas, despachos e termos' }
      ],
      terms: [],
      processes: [],
      intimations: [],
      contacts: [],
      tasks: []
    }
  }, headers);
  assert.equal(response.status, 200, await response.clone().text());
}

async function probeLines(file) {
  try {
    return (await readFile(file, 'utf8')).split('\n').map(line => line.trim()).filter(Boolean);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

test('R61A-01: cliente só agenda o primeiro sync quando o monitoramento automático foi aceito', async () => {
  const [authSource, portalSource] = await Promise.all([
    readFile(path.join(ROOT, 'js/auth.js'), 'utf8'),
    readFile(path.join(ROOT, 'js/portal.js'), 'utf8')
  ]);
  const directSetCalls = authSource.match(/sessionStorage\.setItem\(['"]atrium_initial_sync_pending['"]/g) || [];
  assert.equal(directSetCalls.length, 1, 'o marcador de primeiro sync só pode ser gravado pelo helper condicional');
  assert.match(authSource, /function initialSyncAllowedFor\(user\) \{[\s\S]*?judicialMonitoringEnabled === true[\s\S]*?\}/);
  assert.match(authSource, /function queueInitialSyncFor\(user\) \{[\s\S]*?if \(!initialSyncAllowedFor\(user\)\)[\s\S]*?removeItem\('atrium_initial_sync_pending'\)[\s\S]*?setItem\('atrium_initial_sync_pending', 'true'\)/);
  const helperBlock = authSource.match(/function initialSyncAllowedFor\(user\) \{[\s\S]*?\n  \}\n\n  function queueInitialSyncFor\(user\) \{[\s\S]*?\n  \}/);
  assert.ok(helperBlock, 'helpers de decisão do primeiro sync presentes em js/auth.js');
  const storage = new Map();
  const sessionStorage = {
    getItem: key => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key)
  };
  const helper = new Function('sessionStorage', `${helperBlock[0]}\nreturn { initialSyncAllowedFor, queueInitialSyncFor };`)(sessionStorage);
  assert.equal(helper.initialSyncAllowedFor({ judicialMonitoringEnabled: true }), true);
  assert.equal(helper.initialSyncAllowedFor({ judicialMonitoringEnabled: false }), false);
  assert.equal(helper.initialSyncAllowedFor({}), false, 'sem escolha explícita não há monitoramento automático');
  assert.equal(helper.queueInitialSyncFor({ judicialMonitoringEnabled: false }), false);
  assert.equal(storage.has('atrium_initial_sync_pending'), false, 'desmarcado não agenda primeiro sync');
  assert.equal(helper.queueInitialSyncFor({ judicialMonitoringEnabled: true }), true);
  assert.equal(storage.get('atrium_initial_sync_pending'), 'true', 'marcado mantém o primeiro sync');
  storage.set('atrium_initial_sync_pending', 'true');
  assert.equal(helper.queueInitialSyncFor({ judicialMonitoringEnabled: false }), false);
  assert.equal(storage.has('atrium_initial_sync_pending'), false, 'desmarcado limpa marcador eventualmente antigo');
  const callSites = authSource.match(/queueInitialSyncFor\(/g) || [];
  assert.ok(callSites.length >= 6, `todos os fluxos de onboarding devem usar o helper condicional (${callSites.length} ocorrências)`);
  assert.ok((portalSource.match(/atrium_initial_sync_pending/g) || []).length >= 4, 'portal mantém consumo e limpeza do marcador');
  assert.equal((portalSource.match(/judicialMonitoringEnabled === true\) void (?:this|App)\.runFirstSync\(\)/g) || []).length, 2, 'os dois consumos do marcador exigem monitoramento aceito');
  assert.match(portalSource, /async runFirstSync\(\) \{\s*if \(window\.AtriumAuth\?\.currentUser\?\.judicialMonitoringEnabled !== true\) return;/);
  assert.match(portalSource, /syncAll\(\{ silent: false, trigger: 'first-access' \}\)/);
});

test('R61A-01: servidor sem monitoramento não inicia primeiro sync nem aciona scanner INPI; com monitoramento mantém o fluxo', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'r61b-sync-'));
  try {
    const probe = path.join(tmp, 'inpi-scan.log');
    const env = {
      BETA_DISABLE_AUTOMATIONS: 'true',
      ATRIUM_INPI_SCAN_PROBE: probe,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import="${PROBE_FIXTURE}"`].filter(Boolean).join(' ')
    };

    // Desmarcado no onboarding: o primeiro sync automático é recusado antes de qualquer coleta.
    let server = await startTestServer({ env });
    try {
      const { headers } = await setupAccount(server.baseUrl, { username: 'r61b_sem_monitor', enableMonitoring: false });
      await seedDefaultSources(server.baseUrl, headers);
      const firstAccess = await postJson(`${server.baseUrl}/api/sync`, {}, { ...headers, 'X-Atrium-Sync-Trigger': 'first-access' });
      assert.equal(firstAccess.status, 200, await firstAccess.clone().text());
      const firstBody = await firstAccess.json();
      assert.equal(firstBody.skipped, true, 'primeiro sync sem monitoramento deve ser pulado');
      assert.equal(firstBody.reason, 'monitoring-disabled');
      assert.deepEqual(await probeLines(probe), [], 'primeiro sync sem monitoramento não pode acionar o scanner INPI');

      // Mesmo um cliente antigo que envie o marcador como manual não dispara o scanner INPI sem opt-in.
      const manual = await postJson(`${server.baseUrl}/api/sync`, {}, { ...headers, 'X-Atrium-Sync-Trigger': 'manual' });
      assert.equal(manual.status, 200, await manual.clone().text());
      const manualBody = await manual.json();
      assert.notEqual(manualBody.skipped, true, 'botão manual continua permitido');
      assert.deepEqual(await probeLines(probe), [], 'workspace sem monitoramento e sem fonte INPI explícita não aciona o scanner');
    } finally {
      await server.stop();
    }

    // Marcado no onboarding: comportamento anterior preservado, incluindo o scanner INPI.
    server = await startTestServer({ env });
    try {
      const { headers } = await setupAccount(server.baseUrl, { username: 'r61b_com_monitor', enableMonitoring: true });
      await seedDefaultSources(server.baseUrl, headers);
      const firstAccess = await postJson(`${server.baseUrl}/api/sync`, {}, { ...headers, 'X-Atrium-Sync-Trigger': 'first-access' });
      assert.equal(firstAccess.status, 200, await firstAccess.clone().text());
      const firstBody = await firstAccess.json();
      assert.notEqual(firstBody.skipped, true, 'monitoramento aceito mantém o primeiro sync automático');
      assert.equal((await probeLines(probe)).length, 1, 'monitoramento aceito aciona o scanner INPI uma vez');
    } finally {
      await server.stop();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('R61A-02: modelo oficial de contatos importa Estado e Profissão sem aviso de colunas descartadas', async () => {
  const server = await startTestServer();
  try {
    const { headers } = await setupAccount(server.baseUrl, { username: 'r61b_contatos', enableMonitoring: false });
    const response = await fetch(`${server.baseUrl}/api/import/template?type=contacts`, { headers: { Cookie: headers.Cookie } });
    assert.equal(response.status, 200);
    const csv = (await response.text()).replace(/^\uFEFF/, '');
    assert.match(csv.split('\n')[0], /Estado;Profissão/);
    const parsed = await parseUploadedSpreadsheet({ filename: 'modelo-contatos-atrium-senda.csv', content: csv });
    assert.deepEqual(parsed.unusedColumns, [], 'modelo oficial não pode apontar colunas descartadas');
    assert.deepEqual(parsed.notices, [], 'modelo oficial não pode gerar aviso de colunas não importadas');
    assert.equal(parsed.contacts.length, 2);
    assert.deepEqual(parsed.contacts.map(contact => [contact.name, contact.state, contact.profession]), [
      ['Maria de Souza', 'RS', 'Servidora Pública'],
      ['João da Silva', 'RS', 'Aposentado']
    ]);
    // O caminho de gravação reaproveitado pelo importador preserva os dois campos no contato.
    const store = { state: { contacts: [] } };
    const contactsFeature = createContactsFeature({ store });
    for (const contact of parsed.contacts) contactsFeature.upsertExternalContact(contact);
    assert.deepEqual(store.state.contacts.map(contact => [contact.name, contact.state, contact.profession]).sort(), [
      ['João da Silva', 'RS', 'Aposentado'],
      ['Maria de Souza', 'RS', 'Servidora Pública']
    ]);
    const trimmed = await parseUploadedSpreadsheet({
      filename: 'contatos.csv',
      content: 'Nome;Estado;Profissão\nAna Teste;  RS  ;  Dentista  '
    });
    const long = 'x'.repeat(600);
    const capped = await parseUploadedSpreadsheet({
      filename: 'contatos-longos.csv',
      content: `Nome;Estado;Profissão\nAna Teste;${long};${long}`
    });
    assert.deepEqual([trimmed.contacts[0].state, trimmed.contacts[0].profession], ['RS', 'Dentista']);
    assert.deepEqual([capped.contacts[0].state.length, capped.contacts[0].profession.length], [500, 500]);
  } finally {
    await server.stop();
  }
});
