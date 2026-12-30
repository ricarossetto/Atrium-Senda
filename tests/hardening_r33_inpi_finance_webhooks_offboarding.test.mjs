import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInpiHttpHandler } from '../lib/http/inpi-routes.mjs';
import { InpiService } from '../lib/inpi/inpi-service.mjs';
import {
  MAX_SAFE_MONEY,
  isOptionalFiniteNonNegative,
  isOptionalPercentage,
  officeExpenseProblem,
  validImportRule,
  validRecurringExpense
} from '../lib/state-record-rules.mjs';
import { financePortfolio, mergeScopedTerms } from '../lib/office/office-insights.mjs';
import { applyRecurrenceEdit, expandOccurrences } from '../js/core/recurrence.js';
import { createFinancialFeature } from '../js/features/financial.js';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { processResendWebhook } from '../lib/notifications/webhook-handler.mjs';
import { WebhookVerifier } from '../lib/notifications/webhook-verifier.mjs';
import { createOpaqueTag } from '../lib/notifications/routing-tags.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCANNER_DIR = path.join(ROOT_DIR, 'lib', 'inpi');

function signSvix(secret, svixId, svixTimestamp, rawBody) {
  const keyBuffer = secret.startsWith('whsec_')
    ? Buffer.from(secret.slice(6), 'base64')
    : Buffer.from(secret, 'utf8');
  const sig = createHmac('sha256', keyBuffer)
    .update(`${svixId}.${svixTimestamp}.${rawBody}`)
    .digest('base64');
  return `v1,${sig}`;
}

function cookieHeaderFromResponse(response) {
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  return setCookies.map(item => String(item).split(';')[0]).filter(Boolean).join('; ');
}

function extractCookieValue(response, name) {
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  for (const item of setCookies) {
    const pair = String(item).split(';')[0];
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return '';
}

async function setupAdmin(server, username, password) {
  const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username,
    displayName: 'Titular Teste',
    email: `${username}@example.test`,
    password
  });
  assert.equal(setupRes.status, 200);
  const setup = await setupRes.json();

  const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: await freshTotp(setup.manualSecret)
  });
  assert.equal(verifyRes.status, 200);
  const verified = await verifyRes.json();
  return {
    user: verified.user,
    password,
    secret: setup.manualSecret,
    headers: {
      Cookie: cookieHeaderFromResponse(verifyRes),
      'Content-Type': 'application/json',
      'X-CSRF-Token': verified.csrfToken
    }
  };
}

async function inviteAndActivateMember(server, admin, { username, displayName, officeRoleId, password, trustBrowser = false }) {
  const regRes = await postJson(`${server.baseUrl}/api/auth/register`, {
    username,
    displayName,
    email: `${username}@example.test`,
    password,
    officeRoleId
  }, admin.headers);
  assert.equal(regRes.status, 200, `register ${username} deve retornar 200`);
  const registered = await regRes.json();

  const verRes = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
    setupToken: registered.setupToken,
    code: await freshTotp(registered.manualSecret)
  });
  assert.equal(verRes.status, 200, `register/verify ${username} deve retornar 200`);

  const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: admin.headers.Cookie } });
  const memberUser = (await usersRes.json()).users.find(u => u.username === username);
  assert.ok(memberUser, `membro ${username} deve aparecer em /api/auth/users`);

  const approveRes = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
    userId: memberUser.id,
    status: 'active',
    password: admin.password,
    code: await freshTotp(admin.secret)
  }, admin.headers);
  assert.equal(approveRes.status, 200, `aprovação ${username} deve retornar 200`);

  const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
    username,
    password,
    code: await freshTotp(registered.manualSecret),
    trustBrowser
  });
  assert.equal(loginRes.status, 200, `login ${username} deve retornar 200`);
  const logged = await loginRes.json();

  const sessionCookie = extractCookieValue(loginRes, 'keller_session');
  const trustedCookie = extractCookieValue(loginRes, 'keller_trusted');
  return {
    user: logged.user,
    secret: registered.manualSecret,
    sessionCookie,
    trustedCookie,
    headers: {
      Cookie: [sessionCookie, trustedCookie].filter(Boolean).join('; '),
      'Content-Type': 'application/json',
      'X-CSRF-Token': logged.csrfToken
    }
  };
}

// =========================================================================
// LOTE 1 — INPI & SIDECAR PYTHON (R33A-P1-01, P2-03, P3-01, P3-02, P3-03)
// =========================================================================

test('R33A-P1-01: RBAC em /api/integrations/inpi/* bloqueia secretary/finance/intern em GET e nao-admins em POST /data', async () => {
  const mockService = {
    getStatus: async () => ({ ok: true, sidesystem: 'INPI_RPI_MONITOR' }),
    getDashboardData: async () => ({ matches: [{ id: 'm1' }], statistics: { totalMatches: 1 } }),
    getAllMonitors: async () => ({ all: [], automatic: [], custom: [] }),
    syncMatchesToState: async () => ({ added: 1, newIntimations: [{ id: 'inpi-m1' }] })
  };

  let activeSession = null;
  const handler = createInpiHttpHandler({
    service: mockService,
    assertAuthenticated: () => activeSession,
    readStateEnvelope: async () => ({ state: { intimations: [] }, revision: 'rev-1' }),
    persistStateEnvelope: async () => {},
    readJson: async () => ({}),
    json: (res, code, body) => { res.statusCode = code; res.body = body; }
  });

  const call = async (method, pathname, session) => {
    activeSession = session;
    const res = {};
    try {
      await handler({ method }, res, new URL(`http://localhost${pathname}`));
      return res.statusCode;
    } catch (err) {
      return err.statusCode || 500;
    }
  };

  const roles = {
    admin: { id: 'u-admin', username: 'admin', role: 'admin', officeRoleId: 'office_principal', isPrincipal: true, permissions: ['office.manage', 'publications.read_all'] },
    associate: { id: 'u-assoc', username: 'assoc', role: 'collaborator', officeRoleId: 'associate', permissions: ['publications.treat'] },
    secretary: { id: 'u-sec', username: 'sec', role: 'collaborator', officeRoleId: 'secretary', permissions: [] },
    finance: { id: 'u-fin', username: 'fin', role: 'collaborator', officeRoleId: 'finance', permissions: ['finance.read', 'finance.write'] },
    intern: { id: 'u-int', username: 'intern', role: 'collaborator', officeRoleId: 'intern', permissions: [] }
  };

  for (const pathname of ['/api/integrations/inpi/status', '/api/integrations/inpi/data', '/api/integrations/inpi/monitors']) {
    assert.equal(await call('GET', pathname, roles.admin), 200, `admin deve acessar GET ${pathname}`);
    assert.equal(await call('GET', pathname, roles.associate), 200, `associate deve acessar GET ${pathname}`);
    assert.equal(await call('GET', pathname, roles.secretary), 403, `secretary deve receber 403 em GET ${pathname}`);
    assert.equal(await call('GET', pathname, roles.finance), 403, `finance deve receber 403 em GET ${pathname}`);
    assert.equal(await call('GET', pathname, roles.intern), 403, `intern deve receber 403 em GET ${pathname}`);
  }

  assert.equal(await call('POST', '/api/integrations/inpi/data', roles.admin), 200, 'admin pode sincronizar POST /data');
  assert.equal(await call('POST', '/api/integrations/inpi/data', roles.associate), 403, 'associate não pode sincronizar POST /data');
  assert.equal(await call('POST', '/api/integrations/inpi/data', roles.secretary), 403, 'secretary não pode sincronizar POST /data');
  assert.equal(await call('POST', '/api/integrations/inpi/data', roles.finance), 403, 'finance não pode sincronizar POST /data');
  assert.equal(await call('POST', '/api/integrations/inpi/data', roles.intern), 403, 'intern não pode sincronizar POST /data');
});

test('R33A-P2-03 + R33A-P3-01 + DTD: scanner.py bloqueia file://, HTTP, redirect loopback, trata Content-Length invalido e bloqueia Billion Laughs', () => {
  const pyScript = String.raw`
import io, json, sys, tempfile, zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, sys.argv[1])
import scanner

results = {}

# 1. Bloqueio de file://
try:
    scanner.fetch_text("file:///etc/hostname")
    results["file_blocked"] = False
except RuntimeError as err:
    results["file_blocked"] = "Esquema" in str(err)

# 2. Bloqueio de http:// e loopback
try:
    scanner.fetch_text("http://127.0.0.1:8080/internal")
    results["http_loopback_blocked"] = False
except RuntimeError:
    results["http_loopback_blocked"] = True

# 3. Bloqueio de host fora da allowlist mesmo em https
try:
    scanner.fetch_text("https://evil.example.test/rpi/")
    results["evil_host_blocked"] = False
except RuntimeError:
    results["evil_host_blocked"] = True

# 4. Bloqueio de redirecionamento 302 para loopback / host externo
handler = scanner._SafeInpiRedirectHandler()
req = scanner.urllib.request.Request("https://revistas.inpi.gov.br/rpi/")
try:
    handler.redirect_request(req, None, 302, "Found", {}, "http://127.0.0.1:8080/secret")
    results["redirect_loopback_blocked"] = False
except RuntimeError:
    results["redirect_loopback_blocked"] = True

try:
    handler.redirect_request(req, None, 302, "Found", {}, "https://169.254.169.254/latest/meta-data/")
    results["redirect_metadata_blocked"] = False
except RuntimeError:
    results["redirect_metadata_blocked"] = True

# 5. URL oficial do INPI e permitida pela validacao
results["official_allowed"] = scanner.validate_inpi_url("https://revistas.inpi.gov.br/txt/RM2800.zip") == "https://revistas.inpi.gov.br/txt/RM2800.zip"

# 6. Content-Length: not-a-number em download_file nao lanca ValueError nao tratado
with tempfile.TemporaryDirectory(prefix="senda-r33b-py-") as tmpdir:
    zip_buf = io.BytesIO()
    with zipfile.ZipFile(zip_buf, "w") as zf:
        zf.writestr("RM2800.xml", "<revista numero='2800'></revista>")
    zip_bytes = zip_buf.getvalue()

    class FakeResp:
        def __init__(self, payload):
            self._stream = io.BytesIO(payload)
            self.headers = {"Content-Length": "not-a-number"}
        def read(self, n=-1):
            return self._stream.read(n)
        def __enter__(self):
            return self
        def __exit__(self, *args):
            return False

    dest = Path(tmpdir) / "RM2800.zip"
    with mock.patch.object(scanner, "_open_inpi_url", return_value=FakeResp(zip_bytes)):
        scanner.download_file("https://revistas.inpi.gov.br/txt/RM2800.zip", dest, retries=1, pause=0)
    results["bad_content_length_handled"] = dest.exists() and zipfile.is_zipfile(dest)

    # 7. Billion Laughs / DOCTYPE / ENTITY rejeitado explicitamente antes do parser expandir
    bomb_zip = Path(tmpdir) / "bomb.zip"
    bomb_xml = (
        '<?xml version="1.0"?>'
        '<!DOCTYPE lolz ['
        ' <!ENTITY lol "lol">'
        ' <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;">'
        ']>'
        '<revista><processo numero="1"><marca><nome>&lol2;</nome></marca></processo></revista>'
    )
    with zipfile.ZipFile(bomb_zip, "w") as zf:
        zf.writestr("bomb.xml", bomb_xml)
    try:
        scanner.scan_zip(bomb_zip, {"numero": "2800", "data": "2026-12-22"}, [])
        results["dtd_blocked"] = False
    except RuntimeError as err:
        results["dtd_blocked"] = "DTD/ENTITY" in str(err)

print(json.dumps(results))
`;
  const run = spawnSync('python3', ['-c', pyScript, SCANNER_DIR], { encoding: 'utf8' });
  assert.equal(run.status, 0, `scanner.py probe falhou: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.file_blocked, true, 'file:// deve ser bloqueado');
  assert.equal(out.http_loopback_blocked, true, 'http://127.0.0.1 deve ser bloqueado');
  assert.equal(out.evil_host_blocked, true, 'host fora da allowlist deve ser bloqueado');
  assert.equal(out.redirect_loopback_blocked, true, 'redirect 302 para loopback deve ser bloqueado');
  assert.equal(out.redirect_metadata_blocked, true, 'redirect 302 para IP de metadata deve ser bloqueado');
  assert.equal(out.official_allowed, true, 'URL oficial revistas.inpi.gov.br deve ser permitida');
  assert.equal(out.bad_content_length_handled, true, 'Content-Length: not-a-number não deve lançar ValueError');
  assert.equal(out.dtd_blocked, true, 'XML com <!DOCTYPE/<!ENTITY deve ser rejeitado');
});

test('R33A-P3-02 + R33A-P3-03: InpiService tolera lastRun.startedAt invalido e usa data BRT em convertMatchToIntimation', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r33b-inpi-'));
  try {
    const service = new InpiService({
      dataDir: tmpDir,
      resolveDataDir: () => tmpDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} }
    });

    // R33A-P3-03: quando match.revista.data está vazio, usa getCurrentBrazilDate().dateStr (não UTC)
    service.getCurrentBrazilDate = () => ({ dayOfWeek: 2, hour: 22, dateStr: '2026-12-22' });
    const intimation = service.convertMatchToIntimation({
      id: 'match-brt',
      processo: '900000001',
      revista: { numero: '2800', data: '' },
      marca: { nome: 'MARCA SINTETICA' }
    });
    assert.equal(intimation.publishedAt, '2026-12-22', 'fallback de data deve usar BRT');
    assert.equal(intimation.date, '2026-12-22');

    // R33A-P3-02: lastRun.startedAt corrompido não lança RangeError na terça >= 17h BRT
    await writeFile(path.join(tmpDir, 'inpi-dashboard.json'), JSON.stringify({
      revistas: [{ numero: '2799', data: '2026-12-15' }],
      matches: [],
      lastRun: { startedAt: 'not-a-valid-date' }
    }), 'utf8');
    let scanInvoked = false;
    service.runScan = async () => { scanInvoked = true; return { ok: true, syncedToIntimations: 0 }; };
    await assert.doesNotReject(() => service.checkScheduledRunForWorkspace({ getState: async () => ({}) }));
    assert.equal(scanInvoked, true, 'com lastRun inválido deve seguir com o agendamento sem lançar RangeError');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// LOTE 2 — FINANCEIRO, IMPORTAÇÃO CSV/XLSX E RECORRÊNCIA (P2-04..06, P3-05..06)
// =========================================================================

test('R33A-P2-06: teto monetario 1e12, formato decimal estrito, IDs validos e roundCents sem overflow', () => {
  assert.equal(MAX_SAFE_MONEY, 1e12);
  assert.equal(isOptionalFiniteNonNegative(1e12), true);
  assert.equal(isOptionalFiniteNonNegative(1e12 + 1), false, 'acima de 1e12 deve falhar');
  assert.equal(isOptionalFiniteNonNegative(1e307), false, '1e307 deve falhar');
  assert.equal(isOptionalFiniteNonNegative('0x10'), false, 'string hexadecimal deve falhar');
  assert.equal(isOptionalFiniteNonNegative('1e307'), false, 'notação científica deve falhar');
  assert.equal(isOptionalFiniteNonNegative('Infinity'), false, 'Infinity deve falhar');
  assert.equal(isOptionalFiniteNonNegative('1250.50'), true, 'decimal estrito deve passar');
  assert.equal(isOptionalPercentage('0x10'), false, 'porcentagem hexadecimal deve falhar');

  assert.equal(validRecurringExpense({
    id: '   ',
    description: 'Aluguel',
    amount: 1000,
    dayOfMonth: 5,
    startMonth: '2026-01',
    active: true
  }), false, 'id só com espaços deve falhar em validRecurringExpense');

  assert.equal(validRecurringExpense({
    id: 'x'.repeat(200),
    description: 'Aluguel',
    amount: 1000,
    dayOfMonth: 5,
    startMonth: '2026-01',
    active: true
  }), false, 'id > 160 chars deve falhar em validRecurringExpense');

  assert.equal(validRecurringExpense({
    id: 'rec-1',
    description: 'Aluguel',
    amount: 1e307,
    dayOfMonth: 5,
    startMonth: '2026-01',
    active: true
  }), false, 'amount > 1e12 deve falhar em validRecurringExpense');

  assert.equal(validImportRule({
    id: 'x'.repeat(200),
    pattern: 'TARIFA',
    direction: 'out',
    linkId: 'office'
  }), false, 'id > 160 chars deve falhar em validImportRule');

  assert.ok(officeExpenseProblem({
    id: '   ',
    description: 'Teste',
    amount: 100,
    status: 'pendente'
  }), 'id em branco em officeExpenses deve falhar');

  assert.ok(officeExpenseProblem({
    id: 'exp-1',
    description: 'Teste',
    amount: 1e307,
    status: 'pendente'
  }), 'amount > 1e12 em officeExpenses deve falhar');

  const portfolio = financePortfolio({
    processes: [{ id: 'p1', responsible: 'Advogada Teste', feeAmount: 1e307, requisitionAmount: 1e307 }]
  });
  const serialized = JSON.parse(JSON.stringify(portfolio));
  assert.equal(typeof serialized.totals.fees, 'number', 'totals.fees nunca deve serializar como null');
  assert.equal(Number.isFinite(serialized.totals.fees), true);
  assert.equal(serialized.totals.fees, 1e12);
});

test('R33A-P2-05 + R33A-P3-05: financial.js protege feeAmount contra NaN/negativo, aplica roundCents e compara isPastDate em BRT', () => {
  const elements = new Map();
  const makeEl = (id, value = '') => {
    const el = { id, value, textContent: '', innerHTML: '', dataset: {}, style: {}, classList: { toggle() {}, add() {}, remove() {} } };
    elements.set(id, el);
    return el;
  };
  for (const id of [
    'financialTableBody', 'financialPresentationHost',
    'finMetricHonorarios', 'finMetricRpvCount', 'finMetricExpenses', 'finMetricReceipts',
    'finGrossInput', 'finFeePctInput', 'finSumGross', 'finSumFee', 'finSumNet',
    'finEntryTypeSelect', 'finStatusSelect', 'finDescriptionLabel', 'finDescriptionInput', 'finDateLabel'
  ]) makeEl(id);

  const formattedValues = [];
  const state = {
    processes: [
      { id: 'p-legacy', number: '0000001-00.2026.8.21.0001', client: 'Cliente A', feeAmount: 'R$ 500,00', feeStatus: 'pendente' },
      { id: 'p-neg', number: '0000002-00.2026.8.21.0001', client: 'Cliente B', feeAmount: -500, feeStatus: 'pendente' },
      { id: 'p-a', number: '0000003-00.2026.8.21.0001', client: 'Cliente C', feeAmount: 0.1, feeStatus: 'pendente' },
      { id: 'p-b', number: '0000004-00.2026.8.21.0001', client: 'Cliente D', feeAmount: 0.2, feeStatus: 'pendente' },
      {
        id: 'p-inst',
        number: '0000005-00.2026.8.21.0001',
        client: 'Cliente E',
        feeInstallments: [
          { id: 'i-past', description: 'Vencida', amount: 100, dueDate: '2020-01-01', status: 'pendente' },
          { id: 'i-invalid', description: 'Invalida', amount: 50, dueDate: '2026-02-31', status: 'pendente' }
        ],
        expenses: [
          { id: 'e1', description: 'Custas 1', amount: 0.1, status: 'pendente' },
          { id: 'e2', description: 'Custas 2', amount: 0.2, status: 'pendente' }
        ],
        receipts: [
          { id: 'r1', description: 'Rec 1', amount: 0.1, status: 'recebido' },
          { id: 'r2', description: 'Rec 2', amount: 0.2, status: 'recebido' }
        ]
      }
    ],
    officeExpenses: [],
    contacts: []
  };

  const documentRef = {
    getElementById: id => elements.get(id) || null,
    documentElement: { dataset: {} },
    createElement: () => makeEl('dyn')
  };
  const feature = createFinancialFeature({
    store: { state },
    documentRef,
    escapeHtml: v => String(v ?? ''),
    formatCurrency: val => {
      formattedValues.push(val);
      return `R$ ${val}`;
    },
    normalizeText: v => String(v || '').toLowerCase()
  });

  const capturedRecords = feature.render();

  assert.equal(elements.get('finMetricHonorarios').textContent, 'R$ 150.3', 'NaN/negativo não devem envenenar KPI e 0.1+0.2 deve ser 0.3 exato');
  assert.equal(elements.get('finMetricExpenses').textContent, 'R$ 0.3', 'pendingExpenses deve aplicar roundCents');
  assert.equal(elements.get('finMetricReceipts').textContent, 'R$ 0.3', 'totalReceipts deve aplicar roundCents');
  assert.ok(!formattedValues.some(v => Number.isNaN(v)), 'nenhum valor NaN deve chegar a formatCurrency');

  const pastRec = capturedRecords.find(r => r.id === 'i-past');
  const invalidRec = capturedRecords.find(r => r.id === 'i-invalid');
  assert.equal(pastRec?.statusLabel, 'Vencida', 'data ISO passada deve marcar como Vencida');
  assert.equal(invalidRec?.statusLabel, 'Pendente', 'data impossível 2026-02-31 não deve marcar como Vencida');

  // updateModalSummary com roundCents
  elements.get('finEntryTypeSelect').value = 'rpv';
  elements.get('finGrossInput').value = '100.1';
  elements.get('finFeePctInput').value = '30';
  feature.updateModalSummary();
  assert.equal(elements.get('finSumFee').textContent, 'R$ 30.03');
  assert.equal(elements.get('finSumNet').textContent, 'R$ 70.07');
});

test('R33A-P3-06: applyRecurrenceEdit (scope: following) desconta ocorrencias anteriores em rule.count sem duplicar', () => {
  const items = [{
    id: 'series-1',
    title: 'Audiência Mensal',
    date: '2026-01-31',
    recurrence: {
      rule: { frequency: 'monthly', interval: 1, count: 6 },
      seriesId: 'series-1',
      startDate: '2026-01-31'
    }
  }];

  const split = applyRecurrenceEdit({
    items,
    masterId: 'series-1',
    occurrenceDate: '2026-03-31',
    scope: 'following',
    patch: { title: 'Audiência Mensal (editada)' },
    createId: () => 'series-2'
  });

  assert.equal(split.ok, true);
  const oldMaster = split.items.find(i => i.id === 'series-1');
  const newMaster = split.items.find(i => i.id === 'series-2');
  assert.equal(oldMaster.recurrence.rule.until, '2026-03-30');
  assert.equal(newMaster.recurrence.rule.count, 4, '6 - 2 ocorrências anteriores = 4 restantes');

  const beforeDates = expandOccurrences(oldMaster.recurrence.rule, { startDate: oldMaster.recurrence.startDate });
  const afterDates = expandOccurrences(newMaster.recurrence.rule, { startDate: newMaster.recurrence.startDate });
  assert.equal(beforeDates.length + afterDates.length, 6, 'total combinado deve preservar exatamente 6 ocorrências');
});

// =========================================================================
// LOTE 3 (UNIT) — WEBHOOKS (R33A-P2-02, P3-04, P3-07)
// =========================================================================

test('R33A-P3-07: WebhookVerifier rejeita svix-timestamp com sufixo nao numerico', () => {
  const secret = 'whsec_' + Buffer.from('r33b-synthetic-secret-key-0001').toString('base64');
  const verifier = new WebhookVerifier({ secret });
  const nowSec = Math.floor(Date.now() / 1000);
  const badTs = `${nowSec}abc`;
  const rawBody = JSON.stringify({ type: 'email.delivered', data: {} });
  const sig = signSvix(secret, 'msg_r33b_bad_ts', badTs, rawBody);

  assert.throws(
    () => verifier.verify({
      payload: rawBody,
      headers: {
        'svix-id': 'msg_r33b_bad_ts',
        'svix-timestamp': badTs,
        'svix-signature': sig
      }
    }),
    /svix-timestamp inválido/
  );
});

test('R33A-P2-02 (JSON escalar) + R33A-P3-04 (SUPPRESSED/DELAYED atualizam notification_deliveries)', async () => {
  const secret = 'whsec_' + Buffer.from('r33b-synthetic-secret-key-0002').toString('base64');
  const nowSec = String(Math.floor(Date.now() / 1000));

  for (const scalarBody of ['null', '123', '[]', '"texto"']) {
    const svixId = `msg_scalar_${randomBytes(4).toString('hex')}`;
    const res = await processResendWebhook({
      rawBody: scalarBody,
      headers: {
        'svix-id': svixId,
        'svix-timestamp': nowSec,
        'svix-signature': signSvix(secret, svixId, nowSec, scalarBody)
      },
      getTenantDb: () => null,
      secret,
      logger: { warn: () => {}, error: () => {} }
    });
    assert.equal(res.status, 400, `payload escalar ${scalarBody} deve retornar 400 e não 500`);
  }

  const db = new NotificationDatabase({ inMemory: true });
  try {
    const obxSup = db.enqueueOutbox({
      workspaceId: 'ws-test',
      eventType: 'PUBLICATION_NEW',
      recipient: 'teste@example.test',
      payload: {},
      idempotencyKey: 'r33b-sup-1'
    });
    db.markOutboxSent(obxSup.id, { providerMessageId: 'msg-sup-1' });

    db.updateDeliveryFromWebhook({
      providerMessageId: 'msg-sup-1',
      status: 'SUPPRESSED',
      error: 'Destinatário suprimido'
    });
    const rowSup = db.db.prepare('SELECT status, last_error FROM notification_deliveries WHERE provider_message_id = ?').get('msg-sup-1');
    assert.equal(rowSup.status, 'SUPPRESSED');
    assert.equal(rowSup.last_error, 'Destinatário suprimido');

    const obxDly = db.enqueueOutbox({
      workspaceId: 'ws-test',
      eventType: 'PUBLICATION_NEW',
      recipient: 'teste2@example.test',
      payload: {},
      idempotencyKey: 'r33b-dly-1'
    });
    db.markOutboxSent(obxDly.id, { providerMessageId: 'msg-dly-1' });

    db.updateDeliveryFromWebhook({
      providerMessageId: 'msg-dly-1',
      status: 'DELAYED',
      error: 'Atraso temporário SMTP'
    });
    const rowDly = db.db.prepare('SELECT status, last_error FROM notification_deliveries WHERE provider_message_id = ?').get('msg-dly-1');
    assert.equal(rowDly.status, 'DELAYED');
    assert.equal(rowDly.last_error, 'Atraso temporário SMTP');
  } finally {
    db.close();
  }
});

// =========================================================================
// INTEGRAÇÃO HTTP — R33A-P1-02, P1-03, P2-01, P2-02 (rate limit), P2-04, P2-07
// =========================================================================

test('Integracao HTTP R33B: CSV milhar BR/1e308, offboarding (termo privado + process.responsible), revogacao keller_trusted, webhook tenant fantasma e rate limit 429', async () => {
  const webhookSecret = 'whsec_' + Buffer.from('r33b-integration-webhook-key-99').toString('base64');
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r33b-http-'));
  const server = await startTestServer({
    dataDirectory,
    env: {
      RESEND_WEBHOOK_SECRET: webhookSecret
    }
  });

  try {
    const adminPass = 'Admin-R33b-Sintetico-2026!';
    const memberPass = 'Membro-R33b-Sintetico-2026!';
    const admin = await setupAdmin(server, `admin-r33b-${randomBytes(3).toString('hex')}`, adminPass);

    // --- R33A-P2-04: parseSpreadsheetNumber via POST /api/import/spreadsheet ---
    const csvContent = [
      'Número Processo,Cliente,Valor da Causa',
      '0001001-11.2026.8.21.0001,Cliente Milhar,"R$ 10.000"',
      '0001002-11.2026.8.21.0001,Cliente Milhao,"R$ 1.250.000"',
      '0001003-11.2026.8.21.0001,Cliente Decimal BR,"R$ 10.000,00"',
      '0001004-11.2026.8.21.0001,Cliente Cientifico,"1e308"',
      '0001005-11.2026.8.21.0001,Cliente Lixo,"10abc"'
    ].join('\n');

    const importRes = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
      filename: 'processos-r33b.csv',
      content: csvContent
    }, admin.headers);
    assert.equal(importRes.status, 200);
    const imported = await importRes.json();
    const byClient = new Map((imported.processes || []).map(p => [p.client, p.economicValue]));
    assert.equal(byClient.get('Cliente Milhar'), 10000, '"R$ 10.000" deve importar como 10000');
    assert.equal(byClient.get('Cliente Milhao'), 1250000, '"R$ 1.250.000" deve importar como 1250000');
    assert.equal(byClient.get('Cliente Decimal BR'), 10000, '"R$ 10.000,00" deve importar como 10000');
    assert.equal(byClient.get('Cliente Cientifico'), '', '"1e308" deve ser rejeitado');
    assert.equal(byClient.get('Cliente Lixo'), '', '"10abc" deve ser rejeitado');

    // --- R33A-P1-02 + R33A-P2-07: Offboarding desativa termo privado e atualiza process.responsible ---
    const assoc = await inviteAndActivateMember(server, admin, {
      username: `assoc-r33b-${randomBytes(2).toString('hex')}`,
      displayName: 'Advogada Offboard Teste',
      officeRoleId: 'associate',
      password: memberPass
    });
    const fin = await inviteAndActivateMember(server, admin, {
      username: `fin-r33b-${randomBytes(2).toString('hex')}`,
      displayName: 'Financeiro Substituto Teste',
      officeRoleId: 'finance',
      password: memberPass,
      trustBrowser: true
    });

    // Associada cadastra monitoramento privado OAB/RS 999888
    const privMonRes = await fetch(`${server.baseUrl}/api/me/private-monitoring`, {
      method: 'PATCH',
      headers: assoc.headers,
      body: JSON.stringify({
        terms: [{ oabUf: 'RS', oabNumber: '999888', name: 'Advogada Offboard Teste', active: true }]
      })
    });
    assert.equal(privMonRes.status, 200, 'cadastro de monitoramento privado deve retornar 200');

    // Admin grava processo de escritório atribuído à associada
    const stateGet = await fetch(`${server.baseUrl}/api/state`, { headers: admin.headers });
    const stateEnv = await stateGet.json();
    const nextState = structuredClone(stateEnv.state || {});
    nextState.processes = Array.isArray(nextState.processes) ? nextState.processes : [];
    nextState.processes.push({
      id: 'proc-offboard-r33b',
      number: '0002001-22.2026.8.21.0001',
      client: 'Cliente Carteira Teste',
      responsible: 'Advogada Offboard Teste',
      responsibleUserIds: [assoc.user.id],
      status: 'em_andamento',
      scope: 'office'
    });
    const stateSave = await postJson(`${server.baseUrl}/api/state`, {
      state: nextState,
      revision: stateEnv.revision,
      expectedRevision: stateEnv.revision
    }, admin.headers);
    assert.equal(stateSave.status, 200, JSON.stringify(await stateSave.clone().json().catch(() => ({}))));
    const savedState = await stateSave.json();

    // Admin desliga a associada transferindo para o substituto
    const offboardRes = await postJson(
      `${server.baseUrl}/api/office/members/${encodeURIComponent(assoc.user.id)}/offboard`,
      {
        transferToUserId: fin.user.id,
        expectedRevision: savedState.revision,
        password: adminPass,
        code: await freshTotp(admin.secret)
      },
      admin.headers
    );
    assert.equal(offboardRes.status, 200, `offboard deve retornar 200 (recebeu ${offboardRes.status})`);

    // Verifica que process.responsible foi atualizado no offboarding
    const afterOffRes = await fetch(`${server.baseUrl}/api/state`, { headers: admin.headers });
    const afterOff = await afterOffRes.json();
    const transferredProc = (afterOff.state.processes || []).find(p => p.id === 'proc-offboard-r33b');
    assert.ok(transferredProc, 'processo transferido deve existir');
    assert.deepEqual(transferredProc.responsibleUserIds, [fin.user.id]);
    assert.equal(transferredProc.responsible, 'Financeiro Substituto Teste', 'process.responsible deve ser atualizado no offboarding');

    // Titular agora consegue cadastrar OAB/RS 999888 sem 409 PRIVATE_OAB_CONFLICT (prova que o termo privado do ex-membro foi desativado no estado oficial)
    const reuseOabRes = await fetch(`${server.baseUrl}/api/me/private-monitoring`, {
      method: 'PATCH',
      headers: admin.headers,
      body: JSON.stringify({
        expectedRevision: afterOff.revision,
        terms: [{ oabUf: 'RS', oabNumber: '999888', name: 'Titular Teste', active: true }]
      })
    });
    assert.equal(reuseOabRes.status, 200, `OAB de ex-membro desligado não deve travar com 409 PRIVATE_OAB_CONFLICT: ${JSON.stringify(await reuseOabRes.clone().json().catch(() => ({})))}`);

    // Também validar mergeScopedTerms unitariamente com termo privado inativo
    const mergedTerms = mergeScopedTerms(
      [{ id: 't-old', scope: 'private', ownerUserId: 'u-old', privateOwnerUserId: 'u-old', oabUf: 'SP', oabNumber: '123456', active: false, captureSuppressed: true }],
      [{ oabUf: 'SP', oabNumber: '123456', name: 'Novo Dono', active: true }],
      { scope: 'private', ownerId: 'u-new' }
    );
    assert.ok(mergedTerms.some(t => t.ownerUserId === 'u-new' && t.oabNumber === '123456' && t.active === true));

    // --- R33A-P1-03: Rebaixamento não-admin revoga sessão E keller_trusted ---
    assert.ok(fin.trustedCookie, 'membro financeiro deve possuir keller_trusted antes do rebaixamento');
    const demoteRes = await fetch(`${server.baseUrl}/api/office/members/${encodeURIComponent(fin.user.id)}`, {
      method: 'PATCH',
      headers: admin.headers,
      body: JSON.stringify({ officeRoleId: 'secretary' })
    });
    assert.equal(demoteRes.status, 200, 'rebaixamento finance -> secretary deve retornar 200');

    // Sessão anterior deve estar revogada (401)
    const oldSessRes = await fetch(`${server.baseUrl}/api/state`, {
      headers: { Cookie: fin.sessionCookie }
    });
    assert.equal(oldSessRes.status, 401, 'sessão anterior deve ser revogada após mudança de papel não-admin');

    // Login sem TOTP usando apenas keller_trusted antigo deve ser recusado (não retorna 200)
    const trustedLoginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: fin.user.username,
      password: memberPass
    }, {
      'Content-Type': 'application/json',
      Cookie: fin.trustedCookie
    });
    assert.notEqual(trustedLoginRes.status, 200, 'keller_trusted deve ser revogado ao mudar papel não-admin');

    // --- R33A-P2-01: Webhook para tenant fantasma retorna 404 TENANT_NOT_FOUND e NÃO cria SQLite em disco ---
    const ghostTenantId = 'ws-deadbeef-1111-2222-3333-444455556666';
    const ghostPayload = JSON.stringify({
      type: 'email.delivered',
      data: {
        email_id: 'email_ghost_1',
        tags: [
          { name: 'atrium_tenant', value: createOpaqueTag(ghostTenantId, webhookSecret) },
          { name: 'atrium_outbox', value: createOpaqueTag('outbox-ghost-1', webhookSecret) }
        ]
      }
    });
    const nowSec = String(Math.floor(Date.now() / 1000));
    const ghostSvixId = `msg_ghost_${randomBytes(4).toString('hex')}`;
    const ghostRes = await fetch(`${server.baseUrl}/api/webhooks/resend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': ghostSvixId,
        'svix-timestamp': nowSec,
        'svix-signature': signSvix(webhookSecret, ghostSvixId, nowSec, ghostPayload)
      },
      body: ghostPayload
    });
    assert.equal(ghostRes.status, 404);
    const ghostJson = await ghostRes.json();
    assert.equal(ghostJson.reason, 'TENANT_NOT_FOUND');
    const ghostSqlitePath = path.join(dataDirectory, 'workspaces', ghostTenantId, 'notifications.sqlite');
    assert.equal(existsSync(ghostSqlitePath), false, 'SQLite fantasma não pode ser criado em disco');

    // --- R33A-P2-02: Rate limit em POST /api/webhooks/resend retorna 429 ---
    let got429 = false;
    for (let i = 0; i < 25; i += 1) {
      const rlRes = await fetch(`${server.baseUrl}/api/webhooks/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      if (rlRes.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'POST /api/webhooks/resend deve aplicar rate limit 429');
  } finally {
    await server.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
