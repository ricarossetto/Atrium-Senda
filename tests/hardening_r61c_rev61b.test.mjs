/**
 * Rodada 61C — correções da revisão independente da Rodada 61B (R61C-02 e R61C-03):
 * - R61C-02: POST /api/integrations/inpi/scan respeita o gate de monitoramento (opt-out exige inpi-rpi active:true).
 * - R61C-03: Estado/Profissão seguem doubtful/withheld como os campos pessoais, sem aviso no modelo oficial.
 * 100% Node, sem navegador, sem rede externa e com dados sintéticos.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInpiHttpHandler } from '../lib/http/inpi-routes.mjs';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const PASSWORD = 'Senha-Teste-R61C-2026!';
const PROBE_FIXTURE = new URL('./fixtures/inpi-scan-probe.mjs', import.meta.url).href;
const DEFAULT_SOURCES = [
  { id: 'external-calendar', name: 'Agenda Externa (Webcal)', short: 'CAL', method: 'Webcal/iCal', status: 'planned', lastCheck: null, detail: 'Sintética' },
  { id: 'djen-cnj', name: 'DJEN / CNJ Oficial', short: 'CNJ', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Sintética' },
  { id: 'datajud-cnj', name: 'DataJud / CNJ', short: 'DJD', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Sintética' },
  { id: 'inpi-rpi', name: 'INPI / RPI Marcas', short: 'INPI', method: 'RPI Semanal (Terças)', status: 'ok', lastCheck: null, detail: 'Monitoramento semanal de marcas, despachos e termos' }
];

async function setupAccount(baseUrl, { username, enableMonitoring }) {
  const setupRes = await postJson(`${baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Advogada Teste R61C',
    email: `${username}@example.test`,
    workspaceName: 'Escritório Teste R61C',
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
  assert.equal(verified.user.judicialMonitoringEnabled, enableMonitoring);
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  return { verified, headers: { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken } };
}

async function seedDefaultSources(baseUrl, headers) {
  const envelope = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: headers.Cookie } }).then(response => response.json());
  const response = await postJson(`${baseUrl}/api/state`, {
    revision: envelope.revision ?? null,
    state: {
      ...(envelope.state || {}),
      sources: DEFAULT_SOURCES,
      terms: [],
      processes: [],
      intimations: [],
      contacts: [],
      tasks: []
    }
  }, headers);
  assert.equal(response.status, 200, await response.clone().text());
}

async function activateInpiSource(baseUrl, headers) {
  const envelope = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: headers.Cookie } }).then(response => response.json());
  const response = await postJson(`${baseUrl}/api/state`, {
    revision: envelope.revision ?? null,
    state: {
      ...(envelope.state || {}),
      sources: (envelope.state?.sources || []).map(source => source?.id === 'inpi-rpi' ? { ...source, active: true } : source)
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

function buildScanHandler({ service, monitoringPreference, session = { username: 'admin', role: 'admin' }, state = { sources: [] }, withCallback = true }) {
  const csrfChecks = [];
  const handler = createInpiHttpHandler({
    service,
    assertAuthenticated: (_req, requireCsrf) => {
      csrfChecks.push(Boolean(requireCsrf));
      return session;
    },
    ...(withCallback ? { getMonitoringPreference: () => monitoringPreference } : {}),
    readStateEnvelope: async () => ({ state, revision: 'revision-synthetic' }),
    persistStateEnvelope: async () => {},
    readJson: async () => ({ limit: 1, force: true }),
    json: (res, code, body) => {
      res.statusCode = code;
      res.body = body;
    }
  });
  return { handler, csrfChecks };
}

test('R61C-02: rota administrativa de scan respeita o gate de monitoramento e o opt-in inpi-rpi active:true', async () => {
  let scanCalls = 0;
  const mockService = {
    getStatus: async () => ({ ok: true }),
    getDashboardData: async () => ({ matches: [], statistics: {} }),
    getAllMonitors: async () => ({ all: [], automatic: [], custom: [] }),
    runScan: async ({ limit, force }) => {
      scanCalls += 1;
      return { ok: true, skipped: false, syncedToIntimations: 0, newIntimations: [], limit, force };
    },
    syncMatchesToState: async () => ({ added: 0, newIntimations: [] }),
    reconcileDashboardToState: async () => ({ added: 0, newIntimations: [] })
  };
  const scanUrl = new URL('http://localhost/api/integrations/inpi/scan');

  // Monitoramento desativado e fonte legada sem active:true: não chama o scanner.
  const blocked = buildScanHandler({ service: mockService, monitoringPreference: false, state: { sources: [{ id: 'inpi-rpi' }] } });
  const blockedRes = {};
  assert.equal(await blocked.handler({ method: 'POST' }, blockedRes, scanUrl), true);
  assert.equal(scanCalls, 0, 'monitoramento desativado sem active:true não pode chamar runScan');
  assert.equal(blockedRes.statusCode, 200);
  assert.equal(blockedRes.body.skipped, true);
  assert.equal(blockedRes.body.reason, 'monitoring-disabled');
  assert.deepEqual(blocked.csrfChecks, [true], 'rota de scan continua exigindo CSRF');

  // Monitoramento desativado, mas fonte habilitada explicitamente no estado: executa.
  const activeSource = buildScanHandler({ service: mockService, monitoringPreference: false, state: { sources: [{ id: 'inpi-rpi', active: true }] } });
  const activeRes = {};
  assert.equal(await activeSource.handler({ method: 'POST' }, activeRes, scanUrl), true);
  assert.equal(activeRes.statusCode, 200);
  assert.notEqual(activeRes.body.skipped, true);
  assert.equal(scanCalls, 1, 'fonte inpi-rpi active:true mantém a varredura manual');

  // Monitoramento aceito: fluxo anterior preservado mesmo sem active:true.
  const accepted = buildScanHandler({ service: mockService, monitoringPreference: true, state: { sources: [{ id: 'inpi-rpi' }] } });
  const acceptedRes = {};
  assert.equal(await accepted.handler({ method: 'POST' }, acceptedRes, scanUrl), true);
  assert.equal(acceptedRes.statusCode, 200);
  assert.notEqual(acceptedRes.body.skipped, true);
  assert.equal(scanCalls, 2, 'monitoramento aceito mantém a varredura manual');

  // Fallback pela sessão quando o handler não recebe o callback do servidor.
  const sessionBlocked = buildScanHandler({ service: mockService, session: { username: 'admin', role: 'admin', judicialMonitoringEnabled: false }, state: { sources: [{ id: 'inpi-rpi' }] }, withCallback: false });
  const sessionRes = {};
  assert.equal(await sessionBlocked.handler({ method: 'POST' }, sessionRes, scanUrl), true);
  assert.equal(sessionRes.body.skipped, true);
  assert.equal(scanCalls, 2, 'fallback da sessão também bloqueia o scanner');
});

test('R61C-02: HTTP de POST /api/integrations/inpi/scan não aciona o scanner no opt-out sem fonte ativa e mantém os fluxos permitidos', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'r61c-scan-'));
  try {
    const envFor = probe => ({
      BETA_DISABLE_AUTOMATIONS: 'true',
      ATRIUM_INPI_SCAN_PROBE: probe,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import="${PROBE_FIXTURE}"`].filter(Boolean).join(' ')
    });

    const probeOff = path.join(tmp, 'off.log');
    let server = await startTestServer({ env: envFor(probeOff) });
    try {
      const { headers } = await setupAccount(server.baseUrl, { username: 'r61c_sem_monitor', enableMonitoring: false });
      await seedDefaultSources(server.baseUrl, headers);

      let response = await postJson(`${server.baseUrl}/api/integrations/inpi/scan`, { limit: 1 }, headers);
      assert.equal(response.status, 200, await response.clone().text());
      let payload = await response.json();
      assert.deepEqual(await probeLines(probeOff), [], 'scanner INPI não pode ser acionado no opt-out sem active:true');
      assert.equal(payload.skipped, true, 'sem monitoramento e sem active:true a rota deve pular a varredura');
      assert.equal(payload.reason, 'monitoring-disabled');

      await activateInpiSource(server.baseUrl, headers);
      response = await postJson(`${server.baseUrl}/api/integrations/inpi/scan`, { limit: 1 }, headers);
      assert.equal(response.status, 200, await response.clone().text());
      payload = await response.json();
      assert.notEqual(payload.skipped, true, 'fonte inpi-rpi active:true libera a varredura manual');
      assert.equal((await probeLines(probeOff)).length, 1, 'fonte ativa aciona o scanner uma vez');
    } finally {
      await server.stop();
    }

    const probeOn = path.join(tmp, 'on.log');
    server = await startTestServer({ env: envFor(probeOn) });
    try {
      const { headers } = await setupAccount(server.baseUrl, { username: 'r61c_com_monitor', enableMonitoring: true });
      await seedDefaultSources(server.baseUrl, headers);
      const response = await postJson(`${server.baseUrl}/api/integrations/inpi/scan`, { limit: 1 }, headers);
      assert.equal(response.status, 200, await response.clone().text());
      const payload = await response.json();
      assert.notEqual(payload.skipped, true, 'monitoramento aceito mantém a varredura manual');
      assert.equal((await probeLines(probeOn)).length, 1, 'monitoramento aceito aciona o scanner uma vez');
    } finally {
      await server.stop();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

const readContacts = content => parseUploadedSpreadsheet({ filename: 'contatos-teste.csv', content });

test('R61C-03: Estado e Profissão depois de outra pessoa geram o mesmo aviso de dono que os campos pessoais', async () => {
  const result = await readContacts('Nome;CPF;Réu;Estado;Profissão\nAna Teste;000.000.001-91;Bia Teste;SP;Médico');
  assert.equal(result.contacts.length, 1);
  assert.deepEqual(
    [result.contacts[0].name, result.contacts[0].state, result.contacts[0].profession],
    ['Ana Teste', 'SP', 'Médico']
  );
  assert.deepEqual(result.unusedColumns, [], 'as colunas são importadas com aviso, não descartadas caladas');
  assert.equal(result.notices.length, 1, 'Estado e Profissão depois de Réu precisam de aviso');
  assert.match(result.notices[0], /“Estado”, depois de “Réu”/);
  assert.match(result.notices[0], /“Profissão”, depois de “Réu”/);

  const mixed = await readContacts('Nome;CPF;Réu;Telefone;Estado\nAna Teste;000.000.001-91;Bia Teste;51900000001;SP');
  assert.equal(mixed.notices.length, 1);
  assert.match(mixed.notices[0], /“Telefone”, depois de “Réu”/);
  assert.match(mixed.notices[0], /“Estado”, depois de “Réu”/, 'o aviso não pode citar só Telefone e omitir Estado');

  const uncertain = await readContacts('Nome;Titular;CPF;Estado\nAna Teste;Bia Teste;000.000.001-91;SP');
  assert.equal(uncertain.notices.length, 1);
  assert.match(uncertain.notices[0], /“CPF”, depois de “Titular”/);
  assert.match(uncertain.notices[0], /“Estado”, depois de “Titular”/);

  const withheld = await readContacts('Autor;Profissão;Cuidador;Ocupação\nAna Teste;;Bia Teste;Médico');
  assert.deepEqual(withheld.withheldColumns, ['Ocupação'], 'Profissão/Ocupação ao lado de título incerto fica retido como o campo pessoal equivalente');
  assert.equal(withheld.contacts[0].profession || '', '');
  assert.equal(withheld.notices.length, 1);
  assert.match(withheld.notices[0], /“Ocupação”, depois de “Cuidador”/);
  assert.match(withheld.notices[0], /não serão importados/);
});

test('R61C-03: modelo oficial e planilhas sem outra pessoa continuam importando Estado e Profissão sem avisos indevidos', async () => {
  const official = await readContacts('Nome;CPF/CNPJ;Telefone / WhatsApp;E-mail;Cidade;Estado;Profissão\nAna Teste;000.000.001-91;51900000001;ana@example.test;Porto Alegre;RS;Dentista\nBia Teste;000.000.002-72;51900000002;bia@example.test;Canoas;RS;Aposentada');
  assert.deepEqual([official.notices, official.unusedColumns, official.withheldColumns], [[], [], []]);
  assert.deepEqual(official.contacts.map(contact => [contact.name, contact.state, contact.profession]), [
    ['Ana Teste', 'RS', 'Dentista'],
    ['Bia Teste', 'RS', 'Aposentada']
  ]);

  const simple = await readContacts('Nome;Estado;Profissão\nAna Teste;RS;Dentista');
  assert.deepEqual([simple.notices, simple.unusedColumns, simple.withheldColumns], [[], [], []]);
  assert.deepEqual([simple.contacts[0].state, simple.contacts[0].profession], ['RS', 'Dentista']);
});
