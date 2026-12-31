import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';

import { assertSafeSpreadsheetBuffer } from '../lib/spreadsheet-guard.mjs';
import { discardedFinanceCollections } from '../lib/office/finance-entry-scope.mjs';
import { buildPjeInventoryWorkbook, readPjeInventoryXls } from '../lib/judicial/pje/report/pje-report.mjs';
import { redactErrorReportText } from '../lib/admin/error-report.mjs';
import { buildProductivityCsv } from '../js/core/task-performance.js';
import { buildCivelCsv } from '../js/views/ui-v2/calculations-civel-suite.js';
import {
  contactGroupKey,
  contactScopeKey,
  findStrongDuplicateIndexes,
  rewireContactReferences
} from '../js/core/contact-identity.js';
import { applyPlan, planWorkspace } from '../scripts/dedupe-contacts.mjs';
import { createContactsFeature } from '../js/features/contacts.js';
import { generateTotp } from '../lib/security.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// ---------------------------------------------------------------------------
// Helpers sintéticos para construir arquivos ZIP/XLSX adversariais em memória
// ---------------------------------------------------------------------------
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildCustomZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const method = entry.method ?? 8;
    const compData = method === 8 ? deflateRawSync(rawData) : rawData;
    const crc = crc32(rawData);
    const lhUncomp = entry.lhUncompressedSize ?? rawData.length;
    const cdUncomp = entry.cdUncompressedSize ?? rawData.length;
    const lhComp = entry.lhCompressedSize ?? compData.length;
    const cdComp = entry.cdCompressedSize ?? compData.length;

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(lhComp, 18);
    lh.writeUInt32LE(lhUncomp, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);

    localParts.push(lh, compData);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(cdComp, 20);
    cd.writeUInt32LE(cdUncomp, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    centralParts.push(cd);
    offset += lh.length + compData.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// ---------------------------------------------------------------------------
// 1. Testes Unitários (R27A-P1-02, P1-04, P2-02, P3-01, P3-02)
// ---------------------------------------------------------------------------
test('R27A-P1-02: assertSafeSpreadsheetBuffer bloqueia ZIP bomb forjado (100B -> 20MB) em < 200ms, razão >100:1, traversal e excesso de entradas', async () => {
  const twentyMb = Buffer.alloc(20 * 1024 * 1024, 0x41);

  // Caso A: CD e LH forjados para 100 bytes enquanto DEFLATE real expande 20 MB
  const spoofedZip = buildCustomZip([{
    name: 'xl/sharedStrings.xml',
    data: twentyMb,
    lhUncompressedSize: 100,
    cdUncompressedSize: 100
  }]);
  const startedAt = performance.now();
  assert.throws(
    () => assertSafeSpreadsheetBuffer(spoofedZip, { filename: 'bomba.xlsx', requireZipForXlsx: true }),
    err => err.statusCode === 400
  );
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 200, `Rejeição de ZIP bomb forjado demorou ${elapsedMs.toFixed(1)}ms (teto 200ms).`);

  // Caso B: cabeçalho honesto mas razão de compressão > 100:1
  const highRatioZip = buildCustomZip([{
    name: 'xl/sharedStrings.xml',
    data: twentyMb
  }]);
  assert.throws(
    () => assertSafeSpreadsheetBuffer(highRatioZip, { filename: 'ratio.xlsx', requireZipForXlsx: true }),
    err => err.statusCode === 400
  );

  // Caso C: discrepância entre Local Header e Central Directory
  const mismatchZip = buildCustomZip([{
    name: 'xl/workbook.xml',
    data: Buffer.from('<workbook/>', 'utf8'),
    lhUncompressedSize: 11,
    cdUncompressedSize: 99
  }]);
  assert.throws(
    () => assertSafeSpreadsheetBuffer(mismatchZip, { filename: 'mismatch.xlsx', requireZipForXlsx: true }),
    err => err.statusCode === 400
  );

  // Caso D: entrada com path traversal (../, \, /)
  for (const evilName of ['../../evil.xml', 'xl\\evil.xml', '/etc/passwd']) {
    const traversalZip = buildCustomZip([{ name: evilName, data: Buffer.from('<x/>', 'utf8') }]);
    assert.throws(
      () => assertSafeSpreadsheetBuffer(traversalZip, { filename: 'traversal.xlsx', requireZipForXlsx: true }),
      err => err.statusCode === 400,
      `Deveria rejeitar entrada ZIP insegura: ${evilName}`
    );
  }

  // Caso E: excesso de entradas ZIP (> 256)
  const manyEntries = Array.from({ length: 260 }, (_, idx) => ({
    name: `xl/sheet_${idx}.xml`,
    data: Buffer.from('<s/>', 'utf8')
  }));
  const manyZip = buildCustomZip(manyEntries);
  assert.throws(
    () => assertSafeSpreadsheetBuffer(manyZip, { filename: 'muitas.xlsx', requireZipForXlsx: true }),
    err => err.statusCode === 400
  );

  // Caso F: XLSX legítimo pequeno é aceito
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Cliente'], ['Cliente Teste']]), 'Sheet1');
  const validXlsx = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const checked = assertSafeSpreadsheetBuffer(validXlsx, { filename: 'valido.xlsx', requireZipForXlsx: true });
  assert.equal(checked.length, validXlsx.length);

  // Caso G: readPjeInventoryXls também aplica assertSafeSpreadsheetBuffer
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'senda-r27b-pje-'));
  try {
    const bombPath = path.join(tmpDir, 'bomba.xlsx');
    await writeFile(bombPath, spoofedZip);
    await assert.rejects(
      () => readPjeInventoryXls(bombPath),
      err => err.statusCode === 400
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // REV27B-OBS-03: entrada Deflate de 0 byte quando o saldo restante do orçamento é exatamente 0
  const exactBudgetZip = buildCustomZip([
    { name: 'xl/data.bin', data: Buffer.alloc(64, 0x42), method: 0 },
    { name: 'xl/empty.xml', data: Buffer.alloc(0), method: 8 }
  ]);
  const checkedExact = assertSafeSpreadsheetBuffer(exactBudgetZip, {
    filename: 'exact-budget.xlsx',
    requireZipForXlsx: true,
    maxUncompressedBytes: 64
  });
  assert.equal(checkedExact.length, exactBudgetZip.length);

  // Entrada que declara 0 byte mas infla 1+ byte continua rejeitada mesmo com saldo 0
  const forgedEmptyZip = buildCustomZip([
    { name: 'xl/data.bin', data: Buffer.alloc(64, 0x42), method: 0 },
    { name: 'xl/forged-empty.xml', data: Buffer.from('X', 'utf8'), method: 8, lhUncompressedSize: 0, cdUncompressedSize: 0 }
  ]);
  assert.throws(
    () => assertSafeSpreadsheetBuffer(forgedEmptyZip, {
      filename: 'forged-empty.xlsx',
      requireZipForXlsx: true,
      maxUncompressedBytes: 64
    }),
    err => err.statusCode === 400
  );
});

test('R27A-P2-02: buildPjeInventoryWorkbook neutraliza Spreadsheet Formula Injection preservando números', () => {
  const wb = buildPjeInventoryWorkbook({
    portalId: 'pje-sintetico',
    expedientes: {
      situations: [
        { label: "=CMD|' /C calc'!A0", count: 5 },
        { label: '-123.45', count: 1 },
        { label: '＝1+1', count: 1 },
        { label: '＋1+1', count: 1 },
        { label: '－1+1', count: 1 },
        { label: '＠SUM(A1)', count: 1 },
        { label: '\u200B=1+1', count: 1 },
        { label: '\uFEFF+1+1', count: 1 },
        { label: '\u0000＠SUM(A1)', count: 1 }
      ],
      processes: [
        { processNumber: '5000001-00.2026.8.21.0001', summary: '=HYPERLINK("http://evil.test","click")', lastDate: '2026-12-22' }
      ],
      expedientes: [
        { situation: '+1+1', jurisdiction: '@SUM(A1:A2)', processNumber: '5000001-00.2026.8.21.0001', summary: '|calc', rowId: '\u0000=2+2' }
      ],
      groups: []
    },
    acervo: { processes: [] }
  });

  const expSheet = wb.Sheets.Expedientes;
  assert.equal(expSheet.A2.v, "'=CMD|' /C calc'!A0");
  assert.equal(expSheet.B2.v, 5);
  assert.equal(expSheet.A3.v, '-123.45');
  assert.equal(expSheet.A4.v, "'＝1+1");
  assert.equal(expSheet.A5.v, "'＋1+1");
  assert.equal(expSheet.A6.v, "'－1+1");
  assert.equal(expSheet.A7.v, "'＠SUM(A1)");
  assert.equal(expSheet.A8.v, "'\u200B=1+1");
  assert.equal(expSheet.A9.v, "'\uFEFF+1+1");
  assert.equal(expSheet.A10.v, "'＠SUM(A1)");

  const procSheet = wb.Sheets['Expedientes Processos'];
  assert.equal(procSheet.B2.v, '\'=HYPERLINK("http://evil.test","click")');

  const detSheet = wb.Sheets['Expedientes Detalhe'];
  assert.equal(detSheet.A2.v, "'+1+1");
  assert.equal(detSheet.B2.v, "'@SUM(A1:A2)");
  assert.equal(detSheet.E2.v, "'|calc");
  assert.equal(detSheet.G2.v, "'=2+2");
});

test('R27A-P3-02: csvCell neutraliza \\u0000= e | em task-performance.js e calculations-civel-suite.js', () => {
  const prodCsv = buildProductivityCsv({
    rows: [
      { responsible: '\u0000=1+1', completed: 1, points: 10, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 },
      { responsible: '|calc', completed: 1, points: 10, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 },
      { responsible: '-120,50', completed: 1, points: 10, goal: null, reach: null, avgDurationMinutes: null, avgDelayDays: null, timeLoggedMinutes: 0, pending: 0, late: 0 }
    ],
    completions: []
  });
  assert.ok(prodCsv.includes(`"'=1+1";`), 'Deve remover NUL e neutralizar =1+1');
  assert.ok(prodCsv.includes(`"'|calc";`), 'Deve neutralizar pipe inicial');
  assert.ok(prodCsv.includes('\n-120,50;'), 'Deve preservar número negativo puro');

  const civelCsv = buildCivelCsv({
    modalidade: 'planilha_debito',
    itens: [
      { especie: 'debito', descricao: '\u0000=CMD()', data: '2026-01-01', valorOriginal: 100, fatorCorrecao: 1, valorCorrigido: 100, juros: 0, total: 100 },
      { especie: 'debito', descricao: '|calc', data: '2026-01-01', valorOriginal: -50, fatorCorrecao: 1, valorCorrigido: -50, juros: 0, total: -50 }
    ]
  });
  assert.ok(civelCsv.includes(`;"'=CMD()";`), 'Cível CSV deve neutralizar \\u0000=');
  assert.ok(civelCsv.includes(`;"'|calc";`), 'Cível CSV deve neutralizar |');
  assert.ok(!civelCsv.includes('\u0000'), 'Cível CSV não deve preservar byte NUL');
});

test('R27A-P1-04: deduplicação e upsertExternalContact isolam scope/owner e rewireContactReferences religa leads/expenses/rules sem auto-merge', () => {
  const privA = { id: 'c-priv-adva', name: 'Cliente Sintético', document: '111.222.333-44', scope: 'private', privateOwnerUserId: 'u-adva', registeredAt: '2025-01-01', notes: 'SIGILO_ADVA' };
  const officeC = { id: 'c-office', name: 'Cliente Sintético', document: '111.222.333-44', scope: 'office', registeredAt: '2026-01-01' };
  const officeDup = { id: 'c-office-2', name: 'Cliente Sintético', document: '111.222.333-44', scope: 'office', registeredAt: '2026-02-01' };

  assert.equal(contactScopeKey(privA), 'private:u-adva');
  assert.equal(contactScopeKey(officeC), 'office');
  assert.notEqual(contactGroupKey(privA), contactGroupKey(officeC));
  assert.deepEqual(findStrongDuplicateIndexes([privA, officeC], officeC), []);
  assert.deepEqual(findStrongDuplicateIndexes([privA, officeC, officeDup], officeC), [1, 2]);

  const state = {
    contacts: [structuredClone(privA), structuredClone(officeC), structuredClone(officeDup)],
    processes: [{ id: 'p-office', contactId: 'c-office-2' }],
    tasks: [],
    agenda: [],
    events: [],
    documents: [{ id: 'd-1', ownerType: 'contact', ownerId: 'c-office-2' }],
    leads: [{ id: 'lead-1', contactId: 'c-office-2' }],
    officeExpenses: [{ id: 'exp-1', contactId: 'c-office-2' }],
    officeImportRules: [{ id: 'rule-1', linkId: 'contact:c-office-2' }],
    audit: []
  };
  const plan = planWorkspace(state);
  assert.equal(plan.autoGroups.length, 1);
  assert.equal(plan.autoGroups[0].keeperId, 'c-office');
  assert.deepEqual(plan.autoGroups[0].removedIds, ['c-office-2']);
  assert.equal(plan.refsToMove, 5);

  const applied = applyPlan(state, plan);
  assert.equal(applied.removed, 1);
  assert.equal(applied.moved, 5);
  assert.equal(state.contacts.length, 2, 'Contato privado e guardião do escritório devem permanecer separados.');
  assert.ok(state.contacts.some(c => c.id === 'c-priv-adva' && c.scope === 'private'));
  assert.equal(state.processes[0].contactId, 'c-office');
  assert.equal(state.documents[0].ownerId, 'c-office');
  assert.equal(state.leads[0].contactId, 'c-office');
  assert.equal(state.officeExpenses[0].contactId, 'c-office');
  assert.equal(state.officeImportRules[0].linkId, 'contact:c-office');

  // Auto-merge protection: keeperId dentro de loserIds não move nada
  assert.equal(rewireContactReferences(state, 'c-office', ['c-office']), 0);

  // upsertExternalContact não colapsa registro externo de escritório sobre contato privado
  const fakeStore = { state: { contacts: [structuredClone(privA)] } };
  const contactsFeature = createContactsFeature({
    store: fakeStore,
    documentRef: null,
    normalizeText: v => String(v || '').toLowerCase(),
    escapeHtml: v => String(v || ''),
    formatDate: v => String(v || ''),
    sortRecords: list => list,
    updateTableSortHeaders: () => {}
  });
  const upserted = contactsFeature.upsertExternalContact({
    name: 'Cliente Sintético',
    document: '111.222.333-44',
    source: 'DataJud',
    scope: 'office'
  });
  assert.notEqual(upserted.id, 'c-priv-adva');
  assert.equal(fakeStore.state.contacts.length, 2);

  // REV27B-BLK-01: contatos scope: 'private' órfãos (sem dono) nunca produzem chave
  // compartilhável, não se agrupam em planWorkspace, não retornam match em
  // findStrongDuplicateIndexes e não colapsam em upsertExternalContact.
  const orphan1 = { id: 'c-priv-orphan-1', name: 'Contato Órfão', document: '111.222.333-44', scope: 'private', registeredAt: '2025-01-01', notes: 'SIGILO_ORFAO_1' };
  const orphan2 = { id: 'c-priv-orphan-2', name: 'Contato Órfão', document: '111.222.333-44', scope: 'private', registeredAt: '2026-01-01', notes: 'SIGILO_ORFAO_2' };
  assert.equal(contactScopeKey(orphan1), '');
  assert.equal(contactGroupKey(orphan1), '');
  assert.deepEqual(findStrongDuplicateIndexes([orphan1, orphan2, officeC], orphan1), []);
  assert.deepEqual(findStrongDuplicateIndexes([orphan1, orphan2, officeC], officeC), []);
  const orphanPlan = planWorkspace({ contacts: [orphan1, orphan2, officeC] });
  assert.equal(orphanPlan.autoGroups.length, 0, 'Contatos privados órfãos nunca devem ser agrupados para fusão.');
  assert.equal(orphanPlan.reviewGroups.length, 0, 'Contatos privados órfãos nunca devem ser agrupados para revisão.');

  const orphanStore = { state: { contacts: [structuredClone(orphan1), structuredClone(officeC)] } };
  const orphanContactsFeature = createContactsFeature({
    store: orphanStore,
    documentRef: null,
    normalizeText: v => String(v || '').toLowerCase(),
    escapeHtml: v => String(v || ''),
    formatDate: v => String(v || ''),
    sortRecords: list => list,
    updateTableSortHeaders: () => {}
  });
  const upsertedOrphan = orphanContactsFeature.upsertExternalContact({
    name: 'Contato Órfão',
    document: '111.222.333-44',
    scope: 'private',
    source: 'Teste'
  });
  assert.notEqual(upsertedOrphan.id, 'c-priv-orphan-1', 'upsertExternalContact não pode colapsar em contato privado órfão.');
  assert.notEqual(upsertedOrphan.id, 'c-office', 'upsertExternalContact privado órfão não pode colapsar em contato do escritório.');
  assert.equal(orphanStore.state.contacts.length, 3);
});

test('REV27B-OBS-02: discardedFinanceCollections reporta officeImportRules quando apenas linkId contact:... é alterado', () => {
  const official = {
    contacts: [
      { id: 'c1', name: 'Contato Um', scope: 'office' },
      { id: 'c2', name: 'Contato Dois', scope: 'office' }
    ],
    processes: [],
    officeImportRules: [
      { id: 'rule-c1', pattern: 'PAGAMENTO', direction: 'out', linkId: 'contact:c1', createdByUserId: 'u-fin' }
    ]
  };
  const submitted = {
    officeImportRules: [
      { id: 'rule-c1', pattern: 'PAGAMENTO', direction: 'out', linkId: 'contact:c2', createdByUserId: 'u-fin' }
    ]
  };
  const discarded = discardedFinanceCollections({
    submitted,
    official,
    user: { id: 'u-assoc', role: 'user', officeRoleId: 'associate', permissions: [] },
    teams: [],
    visibleOnly: false
  });
  assert.deepEqual(discarded, ['officeImportRules']);
});

test('R27A-P3-01: redactErrorReportText corrige grupo de captura e mascara caminhos, otpauth e CPF sem pontuação', () => {
  const input = [
    'Erro em /home/usuario/segredo/app-state.json e C:\\Users\\Teste\\cert.pfx',
    'otpauth://totp/ATRIUM:usuario?secret=JBSWY3DPEHPK3PXP&issuer=ATRIUM',
    'token=ABC123456 bearer: XYZ987654 CPF 12345678900 cpf: 123.456.789-00 email teste@example.test'
  ].join('\n');
  const redacted = redactErrorReportText(input);
  assert.ok(!redacted.includes('$1:'), 'Não pode gravar literal $1: na saída.');
  assert.ok(redacted.includes('token: [removido]'));
  assert.ok(redacted.includes('bearer: [removido]'));
  assert.ok(!redacted.includes('/home/usuario/segredo'));
  assert.ok(!redacted.includes('C:\\Users\\Teste'));
  assert.ok(!redacted.includes('otpauth://'));
  assert.ok(!redacted.includes('JBSWY3DPEHPK3PXP'));
  assert.ok(!redacted.includes('12345678900'));
  assert.ok(!redacted.includes('123.456.789-00'));
  assert.ok(!redacted.includes('teste@example.test'));
});

// ---------------------------------------------------------------------------
// 2. Testes HTTP ao Vivo (R27A-P1-01, P1-03, P1-05, P2-01, P2-03..07, P3-03)
// ---------------------------------------------------------------------------
async function createMember(server, master, { username, email, officeRoleId, memberKind }) {
  const res = await postJson(`${server.baseUrl}/api/auth/register`, {
    username,
    displayName: `Teste ${username}`,
    email,
    password: 'Senha-Membro-R27B-2026!',
    officeRoleId,
    ...(memberKind ? { memberKind } : {})
  }, master.headers);
  const reg = await res.json();
  assert.equal(res.status, 200, JSON.stringify(reg));

  const ver = await postJson(`${server.baseUrl}/api/auth/register/verify`, {
    setupToken: reg.setupToken,
    code: await freshTotp(reg.manualSecret)
  });
  assert.equal(ver.status, 200, JSON.stringify(await ver.clone().json()));

  const usersRes = await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: master.cookie } });
  const member = (await usersRes.json()).users.find(u => u.username === username);
  assert.ok(member, `Usuário ${username} não encontrado.`);

  const approve = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
    userId: member.id,
    status: 'active',
    ...master.nextStepUp()
  }, master.headers);
  assert.equal(approve.status, 200, JSON.stringify(await approve.json()));

  const loginRes = await postJson(`${server.baseUrl}/api/auth/login`, {
    username,
    password: 'Senha-Membro-R27B-2026!',
    code: await freshTotp(reg.manualSecret)
  });
  const login = await loginRes.json();
  assert.equal(loginRes.status, 200, JSON.stringify(login));
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  return {
    id: login.user.id,
    username,
    cookie,
    csrf: login.csrfToken,
    headers: { Cookie: cookie, 'X-CSRF-Token': login.csrfToken }
  };
}

test('R27B HTTP: validação integral de RBAC, escopo privado, portfolio, CSV, depth=3000, search side-channel e integrações', async () => {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'senda-r27b-http-'));
  const server = await startTestServer({
    dataDirectory,
    env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' }
  });

  try {
    const masterPassword = 'Senha-Master-R27B-2026!';
    const setupRes = await postJson(`${server.baseUrl}/api/auth/setup`, {
      username: 'master_r27b',
      displayName: 'Titular Sintético',
      email: 'master.r27b@example.test',
      workspaceName: 'Escritório Sintético R27B',
      password: masterPassword
    });
    const setup = await setupRes.json();
    assert.equal(setupRes.status, 200, JSON.stringify(setup));
    const verifyRes = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
      setupToken: setup.setupToken,
      code: generateTotp(setup.manualSecret)
    });
    const verified = await verifyRes.json();
    assert.equal(verifyRes.status, 200, JSON.stringify(verified));
    const masterCookie = verifyRes.headers.get('set-cookie').split(';')[0];
    const recoveryCodes = [...(verified.recoveryCodes || [])];
    const master = {
      id: verified.user.id,
      password: masterPassword,
      manualSecret: setup.manualSecret,
      cookie: masterCookie,
      csrf: verified.csrfToken,
      headers: { Cookie: masterCookie, 'X-CSRF-Token': verified.csrfToken },
      nextStepUp: () => ({ password: masterPassword, code: recoveryCodes.shift() || generateTotp(setup.manualSecret) })
    };

    const advA = await createMember(server, master, { username: 'adva_r27b', email: 'adva@example.test', officeRoleId: 'associate', memberKind: 'lawyer' });
    const advB = await createMember(server, master, { username: 'advb_r27b', email: 'advb@example.test', officeRoleId: 'associate', memberKind: 'lawyer' });
    const intern = await createMember(server, master, { username: 'intern_r27b', email: 'intern@example.test', officeRoleId: 'intern', memberKind: 'staff' });
    const finance = await createMember(server, master, { username: 'fin_r27b', email: 'fin@example.test', officeRoleId: 'finance', memberKind: 'staff' });
    const secretary = await createMember(server, master, { username: 'sec_r27b', email: 'sec@example.test', officeRoleId: 'secretary', memberKind: 'staff' });

    // Seed estado do escritório (2 processos, 1 contato, 1 tarefa, 1 despesa, 1 evento de auditoria)
    const initialEnv = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
    const seedState = {
      ...(initialEnv.state || {}),
      processes: [
        { id: 'proc-off-1', number: '5000001-11.2026.8.21.0001', client: 'CANARY_OFFICE_PROC', responsible: 'Titular Sintético', feeType: 'fixo', feeAmount: 50000, scope: 'office' },
        { id: 'proc-off-2', number: '5000002-22.2026.8.21.0001', client: 'Cliente Escritório Dois', responsible: 'Titular Sintético', feeType: 'fixo', feeAmount: 25000, scope: 'office' }
      ],
      contacts: [
        { id: 'cont-off-1', name: 'Contato Escritório', document: '111.222.333-44', scope: 'office' }
      ],
      tasks: [
        { id: 'task-off-1', title: 'Tarefa Escritório', status: 'pendente', scope: 'office' }
      ],
      officeExpenses: [
        { id: 'exp-off-1', description: 'CANARY_FIN_EXPENSE_R27B', amount: 1500, status: 'pago', date: '2026-12-20' }
      ],
      audit: [
        { id: 'aud-secret-1', at: '2026-12-22T10:00:00.000Z', action: 'ADMIN_USER_RBAC_UPDATE', detail: 'CANARY_AUDIT_R27B', actor: 'Titular Sintético' }
      ]
    };
    let saveRes = await postJson(`${server.baseUrl}/api/state`, { state: seedState, revision: initialEnv.revision }, master.headers);
    assert.equal(saveRes.status, 200, await saveRes.clone().text());

    // R27A-P2-05 (antes de advA criar registros privados): search não expõe entryCount
    const searchBeforeRes = await fetch(`${server.baseUrl}/api/search?q=CANARY_OFFICE_PROC`, { headers: { Cookie: advB.cookie } });
    const searchBefore = await searchBeforeRes.json();
    assert.equal(searchBeforeRes.status, 200);
    assert.equal('entryCount' in (searchBefore.index || {}), false, 'GET /api/search não deve expor index.entryCount.');
    assert.equal(searchBefore.index.healthy, true);
    assert.equal(searchBefore.index.visibleCount, searchBefore.results.length);

    const searchShortRes = await fetch(`${server.baseUrl}/api/search?q=a`, { headers: { Cookie: advB.cookie } });
    const searchShort = await searchShortRes.json();
    assert.equal('entryCount' in (searchShort.index || {}), false, 'GET /api/search curto não deve expor index.entryCount.');

    // advA cria processo, contato e tarefa privados
    const advAEnv = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: advA.cookie } })).json();
    const advAState = structuredClone(advAEnv.state);
    advAState.processes.push({
      id: 'proc-priv-adva',
      number: '5009999-99.2026.8.21.0001',
      client: 'CANARY_PRIV_ADVA',
      responsible: 'Teste adva_r27b',
      feeType: 'fixo',
      feeAmount: 99999,
      scope: 'private',
      privateOwnerUserId: advA.id
    });
    advAState.contacts.push({
      id: 'cont-priv-adva',
      name: 'Contato Privado AdvA',
      scope: 'private',
      privateOwnerUserId: advA.id
    });
    advAState.tasks.push({
      id: 'task-priv-adva',
      title: 'Tarefa Privada AdvA',
      status: 'pendente',
      scope: 'private',
      privateOwnerUserId: advA.id
    });
    saveRes = await postJson(`${server.baseUrl}/api/state`, { state: advAState, revision: advAEnv.revision }, advA.headers);
    assert.equal(saveRes.status, 200, await saveRes.clone().text());

    // R27A-P2-05 (depois de advA criar privados): resposta de advB não sofre side-channel
    const searchAfterRes = await fetch(`${server.baseUrl}/api/search?q=CANARY_OFFICE_PROC`, { headers: { Cookie: advB.cookie } });
    const searchAfter = await searchAfterRes.json();
    assert.equal('entryCount' in (searchAfter.index || {}), false);
    assert.equal(searchAfter.index.visibleCount, searchBefore.index.visibleCount);

    // R27A-P1-01: GET /api/admin/overview NÃO vaza contagens de registros privados de advA
    const overviewRes = await fetch(`${server.baseUrl}/api/admin/overview`, { headers: { Cookie: master.cookie } });
    const overview = await overviewRes.json();
    assert.equal(overviewRes.status, 200);
    assert.equal(overview.counts.processes, 2, 'Overview não deve contar processo privado de advA.');
    assert.equal(overview.counts.contacts, 1, 'Overview não deve contar contato privado de advA.');
    assert.equal(overview.counts.tasks, 1, 'Overview não deve contar tarefa privada de advA.');

    // R27A-P2-06 (em shadow): intern e advB não recebem audit nem financeiro indevido em /api/state e /api/search
    const internStateRes = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: intern.cookie } })).json();
    assert.deepEqual(internStateRes.state.audit, [], 'intern não pode ver audit em shadow.');
    assert.deepEqual(internStateRes.state.officeExpenses, [], 'intern não pode ver officeExpenses em shadow.');
    assert.equal(internStateRes.state.processes.find(p => p.id === 'proc-off-1')?.feeAmount, undefined, 'intern não pode ver feeAmount em shadow.');

    const advBStateRes = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: advB.cookie } })).json();
    assert.deepEqual(advBStateRes.state.audit, [], 'associate sem audit.read não pode ver audit em shadow.');

    const internAuditSearch = await (await fetch(`${server.baseUrl}/api/search?q=CANARY_AUDIT_R27B`, { headers: { Cookie: intern.cookie } })).json();
    assert.equal(internAuditSearch.results.length, 0, 'intern não pode buscar audit em shadow.');
    const internFinSearch = await (await fetch(`${server.baseUrl}/api/search?q=CANARY_FIN_EXPENSE_R27B`, { headers: { Cookie: intern.cookie } })).json();
    assert.equal(internFinSearch.results.length, 0, 'intern não pode buscar financeiro em shadow.');

    // R27A-P1-03 (em shadow): intern NÃO consegue criar novo processo via POST /api/state
    const internCreateShadow = structuredClone(internStateRes.state);
    internCreateShadow.processes.push({ id: 'proc-intern-shadow', number: '5008881-11.2026.8.21.0001', client: 'Plantado Shadow', scope: 'office' });
    const internSaveShadowRes = await postJson(`${server.baseUrl}/api/state`, { state: internCreateShadow, revision: internStateRes.revision }, intern.headers);
    const internSaveShadow = await internSaveShadowRes.json();
    assert.equal(internSaveShadowRes.status, 200);
    assert.ok((internSaveShadow.discardedCollections || []).includes('processes'), 'Criação de processo por intern em shadow deve reportar processes em discardedCollections.');
    const afterInternShadow = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
    assert.equal(afterInternShadow.state.processes.some(p => p.id === 'proc-intern-shadow'), false, 'Processo criado por intern em shadow não pode persistir.');

    // R27A-P1-05: JSON aninhado depth=3000 retorna HTTP 400 (nunca 500)
    const deepPayload = '{"state":' + '{"a":'.repeat(3000) + '1' + '}'.repeat(3000) + '}';
    const deepRes = await fetch(`${server.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...master.headers },
      body: deepPayload
    });
    assert.equal(deepRes.status, 400, `JSON depth=3000 deveria retornar 400, retornou ${deepRes.status}`);

    // R27A-P2-04: officeExpenses.date inválida (9999-99-99) -> 400; officeImportRules.linkId privado alheio -> 400
    const finEnv = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: finance.cookie } })).json();
    const badDateState = structuredClone(finEnv.state);
    badDateState.officeExpenses.push({ id: 'exp-bad-date', description: 'Data Inválida', amount: 10, status: 'pago', date: '9999-99-99' });
    const badDateRes = await postJson(`${server.baseUrl}/api/state`, { state: badDateState, revision: finEnv.revision }, finance.headers);
    assert.equal(badDateRes.status, 400, 'officeExpenses com data 9999-99-99 deve retornar 400.');

    const privLinkState = structuredClone(finEnv.state);
    privLinkState.officeImportRules = [{
      id: 'rule-priv-ref',
      pattern: 'PRIVREF',
      direction: 'out',
      linkId: 'process:proc-priv-adva',
      tags: ['priv']
    }];
    const privLinkRes = await postJson(`${server.baseUrl}/api/state`, { state: privLinkState, revision: finEnv.revision }, finance.headers);
    assert.equal(privLinkRes.status, 400, 'officeImportRules apontando para processo privado alheio deve retornar 400.');

    // REV27B-OBS-01: officeImportRules referenciando contato/processo recém-criado e visível
    // no mesmo POST /api/state deve ser aceito (200), enquanto inexistente ou privado alheio segue 400.
    const sameFlushState = structuredClone(finEnv.state);
    sameFlushState.contacts.push({
      id: 'cont-same-flush',
      name: 'Contato Mesmo Flush',
      scope: 'office'
    });
    sameFlushState.officeImportRules = [{
      id: 'rule-same-flush',
      pattern: 'SAMEFLUSH',
      direction: 'out',
      linkId: 'contact:cont-same-flush',
      tags: ['ok']
    }];
    const sameFlushRes = await postJson(`${server.baseUrl}/api/state`, { state: sameFlushState, revision: finEnv.revision }, finance.headers);
    assert.equal(sameFlushRes.status, 200, `officeImportRules com contato criado no mesmo POST deve retornar 200: ${await sameFlushRes.clone().text()}`);
    const afterSameFlush = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: finance.cookie } })).json();
    assert.equal(afterSameFlush.state.officeImportRules.find(r => r.id === 'rule-same-flush')?.linkId, 'contact:cont-same-flush');

    const badContactLinkState = structuredClone(afterSameFlush.state);
    badContactLinkState.officeImportRules.push({
      id: 'rule-priv-contact-ref',
      pattern: 'PRIVCREF',
      direction: 'out',
      linkId: 'contact:cont-priv-adva',
      tags: ['priv']
    });
    const badContactLinkRes = await postJson(`${server.baseUrl}/api/state`, { state: badContactLinkState, revision: afterSameFlush.revision }, finance.headers);
    assert.equal(badContactLinkRes.status, 400, 'officeImportRules apontando para contato privado alheio deve retornar 400.');

    // REV27B-BLK-02: em modo shadow, intern com permissionOverrides ['finance.read', 'finance.write']
    // e também apenas ['finance.write'] mantém simetria leitura/escrita em GET -> POST /api/state
    // e preserva 100% do financeiro oficial do escritório.
    const internFinBoth = await createMember(server, master, { username: 'intern_fin_rw', email: 'intern.rw@example.test', officeRoleId: 'intern', memberKind: 'staff' });
    const internFinWriteOnly = await createMember(server, master, { username: 'intern_fin_w', email: 'intern.w@example.test', officeRoleId: 'intern', memberKind: 'staff' });
    for (const [member, overrides] of [
      [internFinBoth, ['finance.read', 'finance.write']],
      [internFinWriteOnly, ['finance.write']]
    ]) {
      const patchRes = await fetch(`${server.baseUrl}/api/office/members/${member.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...master.headers },
        body: JSON.stringify({ permissionOverrides: overrides, ...master.nextStepUp() })
      });
      assert.equal(patchRes.status, 200, `PATCH /api/office/members/${member.id} falhou: ${await patchRes.clone().text()}`);

      const readEnv = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: member.cookie } })).json();
      assert.ok(readEnv.state.officeExpenses.some(e => e.id === 'exp-off-1'), `intern com ${overrides.join(',')} deve ler officeExpenses em shadow.`);
      assert.equal(readEnv.state.processes.find(p => p.id === 'proc-off-1')?.feeAmount, 50000, `intern com ${overrides.join(',')} deve ler feeAmount em shadow.`);

      const edited = structuredClone(readEnv.state);
      const targetTask = edited.tasks.find(t => t.id === 'task-off-1');
      targetTask.title = `Tarefa Editada por ${member.username}`;
      const writeRes = await postJson(`${server.baseUrl}/api/state`, { state: edited, revision: readEnv.revision }, member.headers);
      assert.equal(writeRes.status, 200, `POST /api/state por ${member.username} falhou: ${await writeRes.clone().text()}`);

      const masterCheck = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
      assert.ok(masterCheck.state.officeExpenses.some(e => e.id === 'exp-off-1'), `officeExpenses deve permanecer intacto após POST de ${member.username}.`);
      assert.equal(masterCheck.state.processes.find(p => p.id === 'proc-off-1')?.feeAmount, 50000, `feeAmount deve permanecer intacto após POST de ${member.username}.`);
      assert.equal(masterCheck.state.officeImportRules.find(r => r.id === 'rule-same-flush')?.linkId, 'contact:cont-same-flush', `officeImportRules deve permanecer intacto após POST de ${member.username}.`);
    }

    // R27A-P2-03: POST /api/import/spreadsheet com CSV RFC 4180, __proto__/constructor/prototype e NUL/BiDi
    const trickyCsv = [
      'Número do Processo;Nome do Cliente;Valor da Causa;__proto__;constructor;prototype',
      '5003003-33.2026.8.21.0001;Cliente\u0000\u202ETeste;1500,00;polluted;bad;bad2',
      '5003005-55.2026.8.21.0001;"Silva; Ltda";2500,00;x;y;z'
    ].join('\n');
    const importRes = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
      filename: 'teste.csv',
      content: trickyCsv
    }, master.headers);
    const importBody = await importRes.json();
    assert.equal(importRes.status, 200, JSON.stringify(importBody));
    const proc0 = importBody.processes.find(p => p.number === '5003003-33.2026.8.21.0001');
    const proc1 = importBody.processes.find(p => p.number === '5003005-55.2026.8.21.0001');
    assert.equal(proc0.client, 'ClienteTeste', 'NUL e BiDi devem ser removidos.');
    assert.equal(proc1.client, 'Silva; Ltda', 'Campo CSV entre aspas com ; deve ser preservado.');
    assert.equal(proc1.economicValue, 2500, 'Valor da Causa após campo com ; deve ser preservado.');
    const previewKeys = Object.keys(importBody.preview?.[0] || {});
    assert.equal(previewKeys.includes('__proto__'), false);
    assert.equal(previewKeys.includes('constructor'), false);
    assert.equal(previewKeys.includes('prototype'), false);

    // R27A-P2-07: finance bloqueado (403) em /api/integrations/judicial e /diagnostics
    for (const ep of ['/api/integrations/judicial', '/api/integrations/judicial/diagnostics']) {
      const finJud = await fetch(`${server.baseUrl}${ep}`, { headers: { Cookie: finance.cookie } });
      assert.equal(finJud.status, 403, `finance deve receber 403 em ${ep}`);
      const intJud = await fetch(`${server.baseUrl}${ep}`, { headers: { Cookie: intern.cookie } });
      assert.equal(intJud.status, 403, `intern deve receber 403 em ${ep}`);
      const advJud = await fetch(`${server.baseUrl}${ep}`, { headers: { Cookie: advA.cookie } });
      assert.equal(advJud.status, 200, `associate deve receber 200 em ${ep}`);
    }

    // R27A-P3-03: intern bloqueado (403) em POST /api/import/spreadsheet; secretary aceito (200); rate limit 429
    const internImport = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
      filename: 'pequena.csv',
      content: 'Nome;Telefone\nCliente Teste;51999999999\n'
    }, intern.headers);
    assert.equal(internImport.status, 403, 'intern deve receber 403 em POST /api/import/spreadsheet.');

    const secImport = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
      filename: 'pequena.csv',
      content: 'Nome;Telefone\nCliente Teste;51999999999\n'
    }, secretary.headers);
    assert.equal(secImport.status, 200, 'secretary autorizada deve receber 200 em POST /api/import/spreadsheet.');

    let got429 = false;
    for (let i = 0; i < 22; i += 1) {
      const rlRes = await postJson(`${server.baseUrl}/api/import/spreadsheet`, {
        filename: 'rl.csv',
        content: 'Nome;Telefone\nCliente Teste;51999999999\n'
      }, advA.headers);
      if (rlRes.status === 429) { got429 = true; break; }
    }
    assert.equal(got429, true, 'POST /api/import/spreadsheet deve aplicar rate limit (429).');

    // Alterna para modo enforced e valida R27A-P2-01 (finance portfolio) e R27A-P1-03 (intern)
    const enforceRes = await fetch(`${server.baseUrl}/api/office`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...master.headers },
      body: JSON.stringify({ accessMode: 'enforced', ...master.nextStepUp() })
    });
    assert.equal(enforceRes.status, 200);

    // R27A-P2-01: finance vê carteira do escritório em enforced (75000), sem privado de advA (99999)
    const portfolioRes = await fetch(`${server.baseUrl}/api/office/finance/portfolio`, { headers: { Cookie: finance.cookie } });
    const portfolio = await portfolioRes.json();
    assert.equal(portfolioRes.status, 200);
    assert.equal(portfolio.totals.processes, 2, 'finance deve ver os 2 processos do escritório em enforced.');
    assert.equal(portfolio.totals.fees, 75000, 'finance deve ver R$ 75.000,00 sem somar processo privado de advA.');

    // R27A-P1-03 (enforced): intern continua bloqueado de criar processo
    const internEnfEnv = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: intern.cookie } })).json();
    const internCreateEnf = structuredClone(internEnfEnv.state);
    internCreateEnf.processes.push({ id: 'proc-intern-enforced', number: '5008882-22.2026.8.21.0001', client: 'Plantado Enforced', scope: 'office' });
    const internSaveEnfRes = await postJson(`${server.baseUrl}/api/state`, { state: internCreateEnf, revision: internEnfEnv.revision }, intern.headers);
    const internSaveEnf = await internSaveEnfRes.json();
    assert.equal(internSaveEnfRes.status, 200);
    assert.ok((internSaveEnf.discardedCollections || []).includes('processes'));
    const afterInternEnf = await (await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: master.cookie } })).json();
    assert.equal(afterInternEnf.state.processes.some(p => p.id === 'proc-intern-enforced'), false);
  } finally {
    await server.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
