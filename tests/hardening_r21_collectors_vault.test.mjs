import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, readFile, writeFile, copyFile, readdir, mkdir, utimes } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as xlsxModule from 'xlsx';

import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { JudicialCredentialManager, assertValidPortalKey } from '../lib/judicial/credential-manager.mjs';
import { parseTotpUri, runTotpSandbox } from '../lib/judicial/totp-sandbox.mjs';
import { createModernizedPfx, runA1Sandbox, sweepStaleModernizedPfx } from '../lib/judicial/a1-sandbox.mjs';
import { TjrsSidecarClient, reconcileTjrsSnapshot } from '../lib/judicial/tjrs-sidecar-client.mjs';
import { collectDjen, decodeHtmlEntities, djenInternals, validDjenItem } from '../collector/adapters/djen.mjs';
import { collectDatajud } from '../collector/adapters/datajud.mjs';
import { normalizeDomicilioComunicacao } from '../lib/judicial/domicilio/domicilio-normalizer.mjs';
import { createDomicilioClient, DomicilioError } from '../lib/judicial/domicilio/domicilio-client.mjs';
import { createEprocPublicSearchRuntime } from '../lib/judicial/eproc/enrichment/public-search-runtime.mjs';
import { createDirectHttpTransport, normalizeTransportAllowlist } from '../lib/judicial/eproc/public-search/http-transport.mjs';
import { parseEprocMovements } from '../lib/judicial/eproc/parsers/movement-parser.mjs';
import { parseEprocDocuments } from '../lib/judicial/eproc/parsers/document-parser.mjs';
import { parseEprocProcessReportXls } from '../lib/judicial/eproc/importers/spreadsheet-importer.mjs';
import { looksLikeSecrecySignal } from '../lib/judicial/secrecy-signal.mjs';
import { parseCnj } from '../lib/judicial/eproc/cnj-resolver.mjs';
import { TjspAdapter } from '../lib/judicial/omni/adapters/tjsp-adapter.mjs';
import { TjrsAdapter } from '../lib/judicial/omni/adapters/tjrs-adapter.mjs';
import { TjdftAdapter } from '../lib/judicial/omni/adapters/tjdft-adapter.mjs';
import { assertSafeUrl, HttpTransport } from '../lib/judicial-intelligence/core/http.mjs';
import { DatajudClient } from '../lib/judicial-intelligence/providers/datajud/client.mjs';
import { PdpjClient } from '../lib/judicial-intelligence/providers/pdpj/client.mjs';
import { computeMergePlan } from '../lib/publications/intimation-merge-engine.mjs';
import { applyPublicationWorkAction } from '../lib/publications/publication-workflow.mjs';
import { taskDeadlineOwnership, planSourceDeadlineSync } from '../lib/publications/source-deadline-sync.mjs';
import { filterCaptureErrorsForSession } from '../lib/judicial/djen-capture-errors.mjs';
import { startTestServer, postJson, freshTotp } from './helpers.mjs';

function patchJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

const XLSX = xlsxModule.default || xlsxModule;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeValidCnj(seq = '5001234', year = '2025', j = '8', tr = '21', orig = '0001') {
  const base = BigInt(`${seq}${year}${j}${tr}${orig}00`);
  const dv = String(98n - (base % 97n)).padStart(2, '0');
  return `${seq}-${dv}.${year}.${j}.${tr}.${orig}`;
}

const VALID_CNJ_TJRS = makeValidCnj('5001234', '2025', '8', '21', '0001');
const VALID_CNJ_DIGITS = VALID_CNJ_TJRS.replace(/\D/g, '');

// ============================================================================
// EIXO 1 — Cofre A1/Credenciais, AAD, TOTP e RBAC
// ============================================================================

test('R21A-P1-08 & R21A-P1-09: removePortalCredentials escopado e isolamento por AAD no cofre judicial', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r21-vault-'));
  t.after(async () => { await rm(tmpDir, { recursive: true, force: true }); });

  const secDir = path.join(tmpDir, 'sec');
  const security = new SecurityManager({
    dataDirectory: secDir,
    sessionSecret: randomBytes(32).toString('base64url'),
    encryptionKey: randomBytes(32).toString('base64')
  });
  await security.init();

  const dirA = path.join(tmpDir, 'ws-a');
  const dirB = path.join(tmpDir, 'ws-b');
  const cmA = new JudicialCredentialManager({ dataDirectory: dirA, securityManager: security, workspaceId: 'ws-a', allowLegacyRootFallback: false, allowEnvironmentFallback: false });
  const cmB = new JudicialCredentialManager({ dataDirectory: dirB, securityManager: security, workspaceId: 'ws-b', allowLegacyRootFallback: false, allowEnvironmentFallback: false });

  await cmA.savePortalCredentials('tjrs-eproc-1g', {
    username: 'adv.teste',
    password: 'SecretPassword123!',
    identityId: 'id-lawyer-1',
    workspaceId: 'ws-a'
  });

  // Copia o envelope cifrado do workspace A para o workspace B: AAD distinto deve impedir descriptografia
  await cmB.init();
  await copyFile(path.join(dirA, 'judicial-integrations.json'), path.join(dirB, 'judicial-integrations.json'));
  await assert.rejects(
    () => cmB.readRawSecrets(),
    /Falha ao abrir as credenciais judiciais criptografadas/i,
    'Cofre cifrado de ws-a não pode ser descriptografado no contexto de ws-b (AAD)'
  );

  // Remoção escopada por workspaceId + identityId
  const removed = await cmA.removePortalCredentials('tjrs-eproc-1g', { identityId: 'id-lawyer-1', workspaceId: 'ws-a' });
  assert.equal(removed.removed, true);
  const after = await cmA.getPortalCredentials('tjrs-eproc-1g', 'id-lawyer-1', 'ws-a');
  assert.equal(after, null, 'Credencial escopada deve ser removida efetivamente');

  // Remoção inexistente reporta removed: false
  const again = await cmA.removePortalCredentials('tjrs-eproc-1g', { identityId: 'id-lawyer-1', workspaceId: 'ws-a' });
  assert.equal(again.removed, false);

  // Chaves reservadas rejeitadas
  for (const bad of ['constructor', '__proto__', 'prototype', '../etc/passwd']) {
    assert.throws(() => assertValidPortalKey(bad), err => err.statusCode === 400);
  }
});

test('R21A-P2-04: TOTP rejeita hotp/parâmetros inválidos e A1 sandbox mascara CPF e não vaza pfxPath', async () => {
  assert.throws(() => parseTotpUri('otpauth://hotp/Tribunal:adv?secret=JBSWY3DPEHPK3PXP&counter=1'), /apenas TOTP/i);
  assert.throws(() => parseTotpUri('otpauth://totp/Tribunal:adv?secret=JBSWY3DPEHPK3PXP&digits=abc&period=-10'), /digits/i);
  assert.throws(() => parseTotpUri('otpauth://totp/Tribunal:adv?secret=JBSWY3DPEHPK3PXP&period=5'), /period/i);

  const badAlgo = runTotpSandbox({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA256', digits: 6, period: 30 });
  assert.equal(badAlgo.operational, false);
  const badDigits = runTotpSandbox({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 7, period: 30 });
  assert.equal(badDigits.operational, false);
  const badPeriod = runTotpSandbox({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: -10 });
  assert.equal(badPeriod.operational, false);

  // REV21B-BLK-04: digits=8 e period=60 não suportados pelo gerador atual (SHA1 / 6 dígitos / 30s)
  const parsed8d60s = parseTotpUri('otpauth://totp/Tribunal:adv?secret=JBSWY3DPEHPK3PXP&digits=8&period=60');
  const res8d60s = runTotpSandbox(parsed8d60s.account);
  assert.equal(res8d60s.operational, false, 'runTotpSandbox não pode aprovar falsamente digits=8/period=60');
  assert.equal(runTotpSandbox({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 8, period: 30 }).operational, false);
  assert.equal(runTotpSandbox({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 60 }).operational, false);
  assert.equal(runTotpSandbox({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 }).operational, true);

  const fakePath = '/tmp/segredo-interno-inexistente/cert-privado-12345.pfx';
  const a1Res = await runA1Sandbox({ pfxPath: fakePath, passphrase: 'senha' });
  assert.equal(a1Res.operational, false);
  const serialized = JSON.stringify(a1Res);
  assert.equal(serialized.includes(fakePath), false, 'Mensagem pública do sandbox A1 não pode expor caminho físico em disco');

  // REV21B-BLK-05: falha em createModernizedPfx deixa 0 diretórios atrium-a1-* órfãos em tmpdir()
  const beforeTmp = new Set((await readdir(os.tmpdir())).filter(name => name.startsWith('atrium-a1-')));
  await assert.rejects(() => createModernizedPfx({ pfxPath: fakePath, passphrase: 'senha' }));
  const afterTmp = (await readdir(os.tmpdir())).filter(name => name.startsWith('atrium-a1-') && !beforeTmp.has(name));
  assert.equal(afterTmp.length, 0, `Falha de createModernizedPfx deixou diretórios órfãos: ${afterTmp.join(', ')}`);

  // REV21B-BLK-05: sweepStaleModernizedPfx remove diretórios atrium-a1-* vencidos em tmpRoot isolado
  const sweepRoot = await mkdtemp(path.join(os.tmpdir(), 'senda-r21-sweep-'));
  try {
    const staleDir = path.join(sweepRoot, 'atrium-a1-stale-test');
    const freshDir = path.join(sweepRoot, 'atrium-a1-fresh-test');
    await mkdir(staleDir, { recursive: true });
    await writeFile(path.join(staleDir, 'atrium-modern-123.pfx'), 'synthetic');
    await mkdir(freshDir, { recursive: true });
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(staleDir, oldTime, oldTime);

    const sweepSummary = await sweepStaleModernizedPfx({ tmpRoot: sweepRoot, maxAgeMs: 60 * 60 * 1000 });
    assert.equal(sweepSummary.removed, 1);
    const remaining = await readdir(sweepRoot);
    assert.deepEqual(remaining, ['atrium-a1-fresh-test']);
  } finally {
    await rm(sweepRoot, { recursive: true, force: true });
  }

  // Verifica estaticamente que a1-sandbox usa maskCpf no step x509Cert e createPrivateTempDirectory para modernPfx
  const a1Src = await readFile(path.join(ROOT, 'lib/judicial/a1-sandbox.mjs'), 'utf8');
  assert.match(a1Src, /maskCpf\(pfxValidation\.subject/);
  assert.doesNotMatch(a1Src, /path\.join\(tmpdir\(\),\s*`atrium-modern-/);
});

// ============================================================================
// EIXO 2 — Coletores, Parsers e ReDoS
// ============================================================================

test('R21A-P1-04: reconcileTjrsSnapshot preserva secrecy: true quando snapshot omite isSecret', () => {
  const existing = {
    id: 'proc-sec-1',
    number: VALID_CNJ_TJRS,
    secrecy: true,
    tjrsCollector: { payloadHash: 'a'.repeat(64) }
  };
  const snapshotWithoutSecrecy = {
    metadata: { cnj: VALID_CNJ_DIGITS, court: 'TJRS' },
    parties: [],
    movements: [],
    provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2026-06-01T10:00:00Z', sha256Payload: 'b'.repeat(64) }
  };
  const res = reconcileTjrsSnapshot(existing, snapshotWithoutSecrecy);
  assert.equal(res.process.secrecy, true, 'Omissão de isSecret não pode remover secrecy: true');

  const snapshotExplicitFalse = {
    ...snapshotWithoutSecrecy,
    metadata: { cnj: VALID_CNJ_DIGITS, court: 'TJRS', isSecret: false },
    provenance: { ...snapshotWithoutSecrecy.provenance, sha256Payload: 'c'.repeat(64) }
  };
  const resExplicit = reconcileTjrsSnapshot(existing, snapshotExplicitFalse);
  assert.equal(resExplicit.process.secrecy, false, 'Declaração explícita isSecret: false deve atualizar processo coberto');
});

test('R21A-P1-05: ausência de ReDoS quadrático em djen.htmlToText e domicilio-normalizer.communicationText', () => {
  const hostile = '<script '.repeat(15_000) + 'texto final';

  const t0 = performance.now();
  const djenOut = djenInternals.htmlToText(hostile);
  const djenMs = performance.now() - t0;
  assert.ok(djenMs < 500, `djen.htmlToText demorou ${djenMs.toFixed(1)}ms (possível ReDoS)`);
  assert.equal(typeof djenOut, 'string');

  const t1 = performance.now();
  const domOut = normalizeDomicilioComunicacao({
    numeroComunicacao: '9001',
    numeroProcesso: VALID_CNJ_DIGITS,
    texto: hostile
  });
  const domMs = performance.now() - t1;
  assert.ok(domMs < 500, `domicilio-normalizer demorou ${domMs.toFixed(1)}ms (possível ReDoS)`);
  assert.ok(domOut);
});

test('R21A-P2-01: createEprocPublicSearchRuntime delega ao transporte endurecido sem mismatch de assinatura', async () => {
  const runtime = await createEprocPublicSearchRuntime({
    env: { EPROC_PUBLIC_KEY_ENABLED: '1' },
    logger: { warn: () => {} }
  });
  assert.equal(runtime.enabled, true);
  assert.equal(runtime.state, 'ready');
  assert.equal(typeof runtime.client.searchByProcessKey, 'function');

  // Chama searchByProcessKey com portal inválido ou fetch mock via runtime: nunca deve falhar com "[object Object]"
  const res = await runtime.client.searchByProcessKey({
    cnj: VALID_CNJ_TJRS,
    accessKey: 'TESTKEY999999',
    portalId: 'portal-inexistente-teste'
  });
  assert.equal(res.ok, false);
  assert.doesNotMatch(String(res.error || ''), /\[object Object\]/);
});

test('R21A-P2-05 & R21A-P2-09: bloqueio de URIs perigosas nos parsers eproc/domicílio e níveis de sigilo 2..5', () => {
  const movHtml = `
    <table id="tblEventos">
      <tr><th>Evento</th><th>Data/Hora</th><th>Descrição</th><th>Documentos</th></tr>
      <tr>
        <td>1</td><td>01/06/2026 10:00:00</td><td>Intimação</td>
        <td>
          <a href="javascript:alert('documento')">Malicioso</a>
          <a href="javascript&colon;alert(1)//documento">EntidadeColon</a>
          <a href="data&colon;text/html,x#documento">EntidadeData</a>
          <a href="vbscript&colon;msgbox('documento')">EntidadeVbs</a>
          <a href="&#x6a;avascript&colon;alert(1)//documento">EntidadeMista</a>
          <a href="javascript&amp;colon;alert(1)//documento">DoubleEncode</a>
          <a href="controlador.php?acao=acessar_documento&amp;id=42">Válido</a>
        </td>
      </tr>
    </table>
  `;
  const movs = parseEprocMovements(movHtml);
  assert.equal(movs.length, 1);
  assert.equal(movs[0].documents.length, 1, 'Apenas o link seguro do eproc deve ser aceito em parseEprocMovements');
  assert.equal(movs[0].documents.some(d => String(d.url || '').includes('acao=acessar_documento')), true);

  const docHtml = `
    <a href="data:text/html;base64,PHNjcmlwdD4=#download">DataMal</a>
    <a href="vbscript:msgbox('download')">VbsMal</a>
    <a href="javascript&colon;alert(1)//download">EntidadeColonDoc</a>
    <a href="data&colon;text/html,x#download">EntidadeDataDoc</a>
    <a href="vbscript&colon;msgbox('download')">EntidadeVbsDoc</a>
    <a href="&#x6a;avascript&colon;alert(1)//download">EntidadeMistaDoc</a>
    <a href="javascript&amp;colon;alert(1)//download">DoubleEncodeDoc</a>
    <a href="controlador.php?acao=acessar_documento&amp;id_documento=99">Doc Seguro</a>
  `;
  const docs = parseEprocDocuments(docHtml);
  assert.equal(docs.length, 1, 'Apenas o link seguro do eproc deve ser aceito em parseEprocDocuments');
  assert.equal(docs.some(d => String(d.accessUrl || '').includes('id_documento=99')), true);

  // Planilha XLS com hyperlink javascript: e data inválida 31/02/2026
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Processo', 'Classe', 'Autor', 'Réu', 'Localidade', 'Assunto', 'Último Evento', 'Data/Hora', 'Distribuição', 'Valor'],
    [VALID_CNJ_TJRS, 'CÍVEL', 'Autor Teste', 'Réu Teste', 'Porto Alegre', 'Contrato', 'Despacho', '31/02/2026 10:00:00', '10/05/2026 14:30:00', '1000']
  ]);
  ws['A2'].l = { Target: 'javascript:alert(1)' };
  XLSX.utils.book_append_sheet(wb, ws, 'Processos');
  const xlsBuf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' });
  const parsedXls = parseEprocProcessReportXls(xlsBuf, { portalId: 'tjrs-eproc-1g' });
  assert.equal(parsedXls.length, 1);
  assert.equal(parsedXls[0].publicUrl, '', 'Hyperlink javascript: deve ser descartado');
  assert.equal(parsedXls[0].lastEventAt, null, 'Data impossível 31/02/2026 deve retornar null');
  assert.equal(parsedXls[0].distributionAt, '2026-05-10T14:30:00-03:00', 'Data válida deve usar offset de Brasília -03:00');

  // Domicílio: HTML inline sem tags estruturais + links externos + nivelSigilo: null
  const dom = normalizeDomicilioComunicacao({
    numeroComunicacao: '9002',
    numeroProcesso: VALID_CNJ_DIGITS,
    texto: '<img src=x onerror=alert(1)><svg onload=alert(2)> Intimação urgente',
    linksDocumentos: ['https://evil.example.test/malware.exe', 'https://pje.tjrs.jus.br/doc/123'],
    nivelSigilo: null
  });
  assert.doesNotMatch(dom.fullText, /<img|<svg|onerror|onload/i);
  assert.deepEqual(dom.sourceDocuments, ['https://pje.tjrs.jus.br/doc/123']);
  assert.equal(dom.domicilioMeta.nivelSigilo, null);

  // Secrecy signal níveis 2..5
  for (const lvl of [1, 2, 3, 4, 5]) {
    assert.equal(looksLikeSecrecySignal(`Sigilo: ${lvl}`), true, `Sigilo: ${lvl} deve ser reconhecido`);
  }
  assert.equal(looksLikeSecrecySignal('Sigilo: 0'), false);
});

test('R21A-P2-06 & R21A-P3-03: DJEN rejeita id nulo, count NaN não faz loop, decodeHtmlEntities sem dupla decodificação e limite de corpo no DataJud', async () => {
  assert.equal(validDjenItem({ id: null, numeroprocessocommascara: VALID_CNJ_TJRS }), false);
  assert.equal(validDjenItem({ id: '', numeroprocessocommascara: VALID_CNJ_TJRS }), false);
  assert.equal(validDjenItem({ id: '12345', numeroprocessocommascara: VALID_CNJ_TJRS }), true);

  let pageCalls = 0;
  const target = { processes: [], intimations: [], contacts: [], tasks: [] };
  await collectDjen(
    { id: 'djen', name: 'DJEN', numeroOab: '000000', ufOab: 'RS', maxPages: 5, requestSpacingMs: 1 },
    { monitoredTerm: { id: 't1', name: 'Advogada Teste', oabNumber: '000000', oabUf: 'RS' } },
    target,
    {
      sleep: async () => {},
      fetchImpl: async () => {
        pageCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify({
            count: 'invalid-count',
            items: [{ id: '101', numeroprocessocommascara: VALID_CNJ_TJRS, data_disponibilizacao: '2026-06-01', texto: 'Intimação' }]
          })
        };
      }
    }
  );
  assert.equal(pageCalls, 1, 'count não-numérico não deve causar loop até maxPages');

  // Dupla decodificação & cutoff inválido
  assert.equal(decodeHtmlEntities('&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  const win = djenInternals.saoPauloDateWindow(2, '2026-02-31');
  assert.notEqual(win.start, '2026-02-31', 'Data impossível 2026-02-31 não deve ser aceita como cutoffDate');

  // DataJud body limit
  const djTarget = { processes: [{ id: 'p1', number: VALID_CNJ_TJRS }], intimations: [], contacts: [], tasks: [] };
  const djRes = await collectDatajud(
    { id: 'datajud', name: 'DataJud', maxResponseBytes: 1024, maxAttempts: 1 },
    { monitoredTerm: {} },
    djTarget,
    {
      sleep: async () => {},
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '9999999' }),
        text: async () => JSON.stringify({ hits: { hits: [] } })
      })
    }
  );
  assert.equal(djRes.failed, 1, 'DataJud deve rejeitar resposta acima do teto de bytes');
});

test('R21A-P3-01 & R21A-P3-02: parseCnj valida Módulo 97 e TjspAdapter falha fechado em página de manutenção', async () => {
  const valid = parseCnj(VALID_CNJ_TJRS);
  assert.equal(valid.checkDigitValid, true);
  const invalid = parseCnj('5001234-00.2025.8.21.0001');
  assert.equal(invalid.checkDigitValid, false);
  assert.equal(parseCnj('5001234-00.2025.8.21.0001', { strictCheckDigit: true }), null);

  const tjsp = new TjspAdapter({
    customFetch: async () => ({
      status: 200,
      text: async () => '<html><body>Sistema em manutenção temporária</body></html>'
    })
  });
  const tjspRes = await tjsp.collectProcess('1002222-33.2024.8.26.0100');
  assert.equal(tjspRes.success, false, 'Página de manutenção do TJSP não pode retornar success: true');
});

// ============================================================================
// EIXO 3 — SSRF, Transportes HTTP, Adapters e Sidecar TJRS
// ============================================================================

test('R21A-P1-07, R21A-P2-07 & R21A-P3-04: bloqueios de SSRF, DNS rebinding, path traversal, 307 cross-origin e header de chave', async () => {
  // HttpTransport / assertSafeUrl
  assert.throws(() => assertSafeUrl('https://127.0.0.1.nip.io/admin', { requireHttps: true }), /bloqueado/i);
  assert.throws(() => assertSafeUrl('http://169.254.169.254/latest/meta-data/', { allowLoopback: true }), /bloqueado/i);
  assert.throws(() => assertSafeUrl('http://10.0.0.1/internal', { allowLoopback: true }), /bloqueado/i);
  assert.doesNotThrow(() => assertSafeUrl('http://127.0.0.1:3100/health', { allowLoopback: true }));

  const dnsBlockedTransport = new HttpTransport({
    fetchImpl: async () => { throw new Error('não deveria conectar'); },
    lookup: async () => [{ address: '169.254.169.254', family: 4 }],
    requireHttps: true
  });
  await assert.rejects(
    () => dnsBlockedTransport.request('https://portal.example.test/api'),
    err => err.code === 'FORBIDDEN'
  );

  // TjrsAdapter: bloqueia sidecar não-loopback e usa header X-Atrium-Access-Key
  assert.throws(() => new TjrsAdapter({ sidecarUrl: 'http://169.254.169.254/latest/meta-data' }), TypeError);
  const tjrsCalls = [];
  const tjrsAdapter = new TjrsAdapter({
    sidecarUrl: 'http://127.0.0.1:3100',
    customFetch: async (url, opts) => {
      tjrsCalls.push({ url: String(url), opts });
      return { status: 200, json: async () => ({ metadata: { cnj: VALID_CNJ_DIGITS } }) };
    }
  });
  await tjrsAdapter.collectProcess(VALID_CNJ_TJRS, { accessKey: 'SECRET_KEY_12345' });
  assert.equal(tjrsCalls[0].url.includes('chaveAcesso'), false);
  assert.equal(tjrsCalls[0].opts.headers['X-Atrium-Access-Key'], 'SECRET_KEY_12345');

  // DatajudClient rejeita alias fora da allowlist
  const djClient = new DatajudClient({
    transport: { request: async () => { throw new Error('não deveria chamar rede'); } },
    apiKey: 'fake-key'
  });
  await assert.rejects(() => djClient.searchAlias('../_cluster/health#', {}), err => err.code === 'INVALID_ARGUMENT');

  // PdpjClient rejeita path traversal
  const pdpj = new PdpjClient({
    transport: { request: async () => { throw new Error('não deveria chamar rede'); } },
    tokenProvider: async () => 'fake-jwt'
  });
  await assert.rejects(() => pdpj.documentBinaryRaw(VALID_CNJ_TJRS, '../../../../../v2/admin/users#'), err => err.code === 'INVALID_ARGUMENT');
  await assert.rejects(() => pdpj.processRaw('../../admin'), err => err.code === 'INVALID_ARGUMENT');

  // DomicilioClient rejeita HTTP não-jus.br e path traversal em getJson
  assert.throws(
    () => createDomicilioClient({ baseUrl: 'http://evil.example.test/domicilio' }),
    err => err instanceof DomicilioError && err.code === 'DOMICILIO_BASE_URL_INVALID'
  );
  const domClient = createDomicilioClient({ fetchImpl: async () => { throw new Error('não deveria chamar rede'); } });
  assert.throws(
    () => domClient.getJson({ accessToken: 'tok', tenantId: 'ten' }, '/api/v1/../../secret'),
    err => err instanceof DomicilioError && err.code === 'DOMICILIO_PATH_INVALID'
  );

  // TjdftAdapter não interpola proc.id malicioso
  const tjdftUrls = [];
  const tjdft = new TjdftAdapter({
    customFetch: async (url) => {
      tjdftUrls.push(String(url));
      return { status: 200, json: async () => [{ id: '../../actuator/env#', numero: '00012345620248070001' }] };
    }
  });
  await tjdft.collectProcess('0001234-56.2024.8.07.0001');
  assert.equal(tjdftUrls.length, 1, 'proc.id malicioso não deve disparar segunda requisição');

  // eproc DirectHttpTransport: rejeita 127.0.0.1, localhost e sufixos de DNS rebinding na allowlist e bloqueia 307 cross-origin de POST
  const allow = normalizeTransportAllowlist(['127.0.0.1', 'localhost', '127.0.0.1.nip.io', 'portal.internal', 'app.local', 'eproc1g.tjrs.jus.br']);
  assert.equal(allow.has('127.0.0.1'), false);
  assert.equal(allow.has('localhost'), false);
  assert.equal(allow.has('127.0.0.1.nip.io'), false);
  assert.equal(allow.has('portal.internal'), false);
  assert.equal(allow.has('app.local'), false);
  assert.equal(allow.has('eproc1g.tjrs.jus.br'), true);

  let bodyCancelled = false;
  const eprocTransport = createDirectHttpTransport({
    allowlist: ['eproc1g.tjrs.jus.br', 'other.tjrs.jus.br'],
    fetchImpl: async () => ({
      status: 307,
      headers: new Headers({ location: 'https://other.tjrs.jus.br/capture' }),
      body: { cancel: async () => { bodyCancelled = true; } }
    })
  });
  await assert.rejects(
    () => eprocTransport.request({
      url: 'https://eproc1g.tjrs.jus.br/externo_controlador.php',
      method: 'POST',
      form: { txtNumChaveDocumento: 'SUPER_SECRET_KEY' },
      secrets: ['SUPER_SECRET_KEY']
    }),
    err => err.code === 'REDIRECT_BLOCKED'
  );
  assert.equal(bodyCancelled, true, 'Corpo de redirect deve ser cancelado');

  // TjrsSidecarClient: header X-Atrium-Access-Key + limite de bytes em #post
  const sidecarCalls = [];
  const sidecar = new TjrsSidecarClient({
    fetchImpl: async (url, opts) => {
      sidecarCalls.push({ url: new URL(String(url)), opts });
      if (opts.method === 'POST') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(20_000_000) }),
          text: async () => '{}'
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          metadata: { cnj: VALID_CNJ_DIGITS, court: 'TJRS' },
          parties: [],
          movements: [],
          provenance: { source: 'TJRS_PUBLIC', queryTimestamp: '2026-06-01T10:00:00Z' }
        })
      };
    }
  });
  await sidecar.getProcess(VALID_CNJ_TJRS, { accessKey: 'CHAVE-HEADER-123' });
  assert.equal(sidecarCalls[0].url.searchParams.get('chaveAcesso'), null);
  assert.equal(sidecarCalls[0].opts.headers['X-Atrium-Access-Key'], 'CHAVE-HEADER-123');
  await assert.rejects(
    () => sidecar.collectProcess(VALID_CNJ_TJRS, { accessKey: 'CHAVE-HEADER-123' }),
    err => err.code === 'INVALID_RESPONSE'
  );
});

// ============================================================================
// EIXO 4 — Publicações, Fusão, Prazo Humano e Sigilo/RBAC de Intimações
// ============================================================================

test('R21A-P1-01, R21A-P1-06 & R21A-P2-08: fusão preserva sigilo, registra conflito humano e normaliza caixa de deadlineSource', () => {
  const eprocIntim = {
    id: 'eproc:tjrs:1001',
    source: 'eproc',
    process: VALID_CNJ_TJRS,
    event: 'Intimação de Sentença',
    sourceReportedAt: '2026-06-01'
  };
  const domSecretIntim = {
    id: 'domicilio:9001',
    source: 'Domicílio Eletrônico (PDPJ)',
    process: VALID_CNJ_TJRS,
    event: 'Intimação de Sentença',
    sourceReportedAt: '2026-06-01',
    domicilioMeta: { segredoJustica: true, nivelSigilo: 2 },
    segredoJustica: true,
    restricted: true
  };
  const plan = computeMergePlan(eprocIntim, domSecretIntim);
  assert.equal(plan.mergeable, true);
  assert.equal(plan.merged.restricted, true);
  assert.equal(plan.merged.segredoJustica, true);
  assert.equal(plan.merged.domicilioMeta?.segredoJustica, true);
  assert.equal(plan.merged.domicilioMeta?.nivelSigilo, 2);

  // Conflito entre dois prazos manuais distintos
  const humanPlan = computeMergePlan(
    { ...eprocIntim, id: 'eproc:1', deadline: '2026-06-15', deadlineSource: 'manual' },
    { ...domSecretIntim, id: 'dom:1', deadline: '2026-06-18', deadlineSource: 'manual' }
  );
  assert.equal(humanPlan.merged.deadlineConflict?.reason, 'merged-human-deadline-divergence');
  assert.equal(humanPlan.merged.deadlineConflict?.loserDeadline, '2026-06-18');

  // REV21B-OBS-06: registro com humanConfirmedAt prevalece como prazo humano mesmo se deadlineSource === 'eproc'
  const confirmedPlan = computeMergePlan(
    { ...eprocIntim, id: 'eproc:c1', deadline: '2026-06-20', deadlineSource: 'eproc', humanConfirmedAt: '2026-06-02T10:00:00Z' },
    { ...domSecretIntim, id: 'dom:c2', deadline: '2026-06-25', deadlineSource: 'manual' }
  );
  assert.equal(confirmedPlan.merged.deadlineConflict?.reason, 'merged-human-deadline-divergence');

  // Case-insensitive deadlineSource ('EPROC'): kUpper em DJEN não deve ser tratado como manual
  const upperPlan = computeMergePlan(
    { ...eprocIntim, id: 'djen:u1', source: 'DJEN', deadline: '2026-06-10', deadlineSource: 'EPROC', sourceReportedDeadlineAt: '2026-06-10', sourceReportedDeadlineSource: 'eproc' },
    { ...eprocIntim, id: 'eproc:u2', source: 'eproc', deadline: '2026-06-25', deadlineSource: 'eproc', sourceReportedDeadlineAt: '2026-06-25', sourceReportedDeadlineSource: 'eproc' }
  );
  assert.equal(upperPlan.merged.deadline, '2026-06-25');

  // taskDeadlineOwnership e planSourceDeadlineSync preservam prazo confirmado por humano
  const confirmedTask = {
    id: 'task-1',
    intimationId: 'eproc:tjrs:1001',
    deadline: '2026-07-10',
    deadlineSource: 'conferencia',
    humanConfirmedAt: '2026-06-02T10:00:00Z',
    sourceReportedDeadlineAt: '2026-07-10'
  };
  assert.equal(taskDeadlineOwnership(confirmedTask), 'human');
  const syncPlan = planSourceDeadlineSync(
    {
      settings: { deadlineMode: 'auto' },
      intimations: [{ id: 'eproc:tjrs:1001', source: 'eproc', sourceReportedDeadlineAt: '2026-07-15', sourceReportedDeadlineSource: 'eproc' }],
      tasks: [confirmedTask]
    },
    { nowIso: '2026-06-03T12:00:00Z' }
  );
  assert.equal(syncPlan.updates.length, 0, 'Prazo confirmado por humano jamais pode ser sobrescrito');
  assert.equal(syncPlan.conflicts.length, 1, 'Divergência da fonte deve gerar deadlineConflict');
  assert.equal(syncPlan.conflicts[0].humanValue, '2026-07-10');
  assert.equal(syncPlan.conflicts[0].sourceValue, '2026-07-15');
});

test('R21A-P1-02: applyPublicationWorkAction protege sigilo do Domicílio e evita tarefas órfãs', () => {
  const state = {
    processes: [{ id: 'p-1', number: VALID_CNJ_TJRS, secrecy: false }],
    intimations: [
      {
        id: 'domicilio:sec-1',
        process: VALID_CNJ_TJRS,
        domicilioMeta: { segredoJustica: true, nivelSigilo: 2 }
      },
      {
        id: 'eproc:rest-office-1',
        process: VALID_CNJ_TJRS,
        scope: 'office',
        restricted: true
      }
    ],
    tasks: [],
    agenda: []
  };

  const r1 = applyPublicationWorkAction(state, 'domicilio:sec-1', {
    id: 'act-1',
    type: 'appointment',
    title: 'Audiência Sigilosa Domicílio',
    date: '2026-07-01',
    time: '14:00'
  }, { actorName: 'Admin Teste', actorUserId: 'usr-admin-1', nowIso: '2026-06-01T10:00:00Z' });
  assert.equal(r1.entity.restricted, true);
  assert.equal(r1.entity.scope, 'private');
  assert.equal(r1.entity.privateOwnerUserId, 'usr-admin-1');
  assert.equal(r1.entity.title, 'Compromisso de publicação restrita');

  const r2 = applyPublicationWorkAction(state, 'eproc:rest-office-1', {
    id: 'act-2',
    type: 'deadline',
    title: 'Prazo Restrito',
    deadline: '2026-07-10'
  }, { actorName: 'Admin Teste', actorUserId: 'usr-admin-1', nowIso: '2026-06-01T10:00:00Z' });
  assert.equal(r2.entity.restricted, true);
  assert.equal(r2.entity.scope, 'private');
  assert.equal(r2.entity.privateOwnerUserId, 'usr-admin-1', 'Tarefa restrita nunca pode nascer órfã sem privateOwnerUserId');
  assert.equal(r2.entity.title, 'Conferir publicação restrita');
});

test('R21A-P1-03, P1-02, P1-06, P1-08, P2-02, P2-03, P2-10, P3-05: isolamento HTTP RBAC, sigilo, prazo manual e reset do cofre', async (t) => {
  const srv = await startTestServer({ env: { ATRIUM_MOCK_SMTP: 'true' } });
  t.after(async () => { await srv.stop(); });

  // Setup master_admin
  const setupRes = await postJson(`${srv.baseUrl}/api/auth/setup`, {
    username: 'master.r21',
    displayName: 'Master R21 Teste',
    password: 'Master-R21-Password!'
  });
  assert.equal(setupRes.status, 200);
  const setupData = await setupRes.json();
  const verifyRes = await postJson(`${srv.baseUrl}/api/auth/setup/verify`, {
    setupToken: setupData.setupToken,
    code: generateTotp(setupData.manualSecret)
  });
  assert.equal(verifyRes.status, 200);
  const masterVerify = await verifyRes.json();
  const masterCookie = verifyRes.headers.get('set-cookie').split(';')[0];
  const masterHeaders = { Cookie: masterCookie, 'X-CSRF-Token': masterVerify.csrfToken };

  let masterStepUsed = 0;
  function masterStepUpCode(secret) {
    const current = Math.floor(Date.now() / 30000);
    const step = Math.max(current - 1, masterStepUsed + 1);
    masterStepUsed = step;
    return generateTotp(secret, step);
  }

  async function createAndLoginUser({ username, displayName, email, officeRoleId = 'associate', memberKind = 'lawyer' }) {
    const password = 'User-R21-Password!';
    const regRes = await postJson(`${srv.baseUrl}/api/auth/register`, {
      username,
      displayName,
      email,
      password,
      officeRoleId,
      memberKind
    }, masterHeaders);
    assert.equal(regRes.status, 200, `Falha ao registrar ${username}`);
    const registration = await regRes.json();

    const verRes = await postJson(`${srv.baseUrl}/api/auth/register/verify`, {
      setupToken: registration.setupToken,
      code: await freshTotp(registration.manualSecret)
    });
    assert.equal(verRes.status, 200, `Falha ao verificar MFA de ${username}`);

    const usersRes = await fetch(`${srv.baseUrl}/api/auth/users`, { headers: { Cookie: masterCookie } });
    const usersBody = await usersRes.json();
    const user = usersBody.users.find(item => item.username === username);
    assert.ok(user, `Usuário ${username} não encontrado`);

    const manageRes = await postJson(`${srv.baseUrl}/api/auth/users/manage`, {
      userId: user.id,
      status: 'active',
      role: 'collaborator',
      officeRoleId,
      memberKind,
      password: 'Master-R21-Password!',
      code: masterStepUpCode(setupData.manualSecret)
    }, masterHeaders);
    assert.equal(manageRes.status, 200, `Falha ao ativar ${username}`);

    const loginRes = await postJson(`${srv.baseUrl}/api/auth/login`, {
      username,
      password,
      code: await freshTotp(registration.manualSecret)
    });
    assert.equal(loginRes.status, 200, `Falha ao autenticar ${username}`);
    const loginBody = await loginRes.json();
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    return { cookie, headers: { Cookie: cookie, 'X-CSRF-Token': loginBody.csrfToken }, userId: user.id };
  }

  const secretary = await createAndLoginUser({
    username: 'sec.r21',
    displayName: 'Secretaria Teste',
    email: 'sec.r21@example.test',
    officeRoleId: 'secretary',
    memberKind: 'staff'
  });
  const intern = await createAndLoginUser({
    username: 'intern.r21',
    displayName: 'Estagiario Teste',
    email: 'intern.r21@example.test',
    officeRoleId: 'intern',
    memberKind: 'staff'
  });
  const assocA = await createAndLoginUser({
    username: 'assoc.a.r21',
    displayName: 'Advogada A Teste',
    email: 'assoc.a@example.test',
    officeRoleId: 'associate',
    memberKind: 'lawyer'
  });
  const assocB = await createAndLoginUser({
    username: 'assoc.b.r21',
    displayName: 'Advogado B Teste',
    email: 'assoc.b@example.test',
    officeRoleId: 'associate',
    memberKind: 'lawyer'
  });

  // R21A-P2-03 & REV21B-BLK-03 & REV21B-OBS-05: secretary e intern bloqueados em rotas de integração/diagnóstico/sync-status
  const restrictedIntegrationEndpoints = [
    '/api/integrations/judicial',
    '/api/integrations/judicial/diagnostics',
    '/api/integrations/eproc/status',
    '/api/judicial/sync-status',
    '/api/eproc/sync/status',
    '/api/integrations/eproc/sync/status'
  ];
  for (const ep of restrictedIntegrationEndpoints) {
    const rSec = await fetch(`${srv.baseUrl}${ep}`, { headers: { Cookie: secretary.cookie } });
    assert.equal(rSec.status, 403, `secretary deveria receber 403 em ${ep}`);
    const rInt = await fetch(`${srv.baseUrl}${ep}`, { headers: { Cookie: intern.cookie } });
    assert.equal(rInt.status, 403, `intern deveria receber 403 em ${ep}`);
  }
  const assocStatus = await fetch(`${srv.baseUrl}/api/integrations/judicial`, { headers: { Cookie: assocA.cookie } });
  assert.equal(assocStatus.status, 200, 'advogado associado deve continuar com acesso de leitura a /api/integrations/judicial');

  // R21A-P2-03: chaves reservadas rejeitadas em /2fa e /credentials
  const bad2fa = await postJson(`${srv.baseUrl}/api/integrations/judicial/2fa`, {
    portalId: 'constructor',
    secret: 'JBSWY3DPEHPK3PXP'
  }, masterHeaders);
  assert.equal(bad2fa.status, 400, 'portalId=constructor deve ser rejeitado com 400');

  // R21A-P1-08: resetJudicialConnections limpa portalCredentials
  const saveCred = await postJson(`${srv.baseUrl}/api/integrations/judicial/credentials`, {
    portalId: 'tjrs-eproc-1g',
    username: 'adv.teste',
    password: 'SecretPassword123!'
  }, masterHeaders);
  assert.equal(saveCred.status, 200);
  const resetRes = await postJson(`${srv.baseUrl}/api/integrations/judicial/reset`, {
    confirm: 'ZERAR_ACESSOS_JUDICIAIS'
  }, masterHeaders);
  assert.equal(resetRes.status, 200);
  const diagRes = await fetch(`${srv.baseUrl}/api/integrations/judicial/diagnostics`, { headers: { Cookie: masterCookie } });
  const diagBody = await diagRes.json();
  const anyCredAfterReset = (diagBody.diagnostics?.portals || []).some(p => p.credentialsConfigured);
  assert.equal(anyCredAfterReset, false, 'Reset judicial deve limpar portalCredentials');

  // R21A-P1-08: RBAC Omni runs/daily e watchlist
  const secDaily = await postJson(`${srv.baseUrl}/api/integrations/omni/runs/daily`, {}, secretary.headers);
  assert.equal(secDaily.status, 403, 'secretary não pode acionar omni/runs/daily');
  const internWatch = await postJson(`${srv.baseUrl}/api/integrations/omni/watchlist`, { cnj: VALID_CNJ_TJRS }, intern.headers);
  assert.equal(internWatch.status, 403, 'intern não pode alterar omni/watchlist');

  // Popula estado sintético para testar Eixo 4
  const stateRes = await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: masterCookie } });
  const stateEnv = await stateRes.json();
  const state = stateEnv.state || { processes: [], intimations: [], tasks: [], contacts: [], agenda: [], terms: [], communications: [], settings: {} };

  // Cria equipe A com assocA
  const teamRes = await postJson(`${srv.baseUrl}/api/office/teams`, {
    name: 'Equipe A Teste',
    memberUserIds: [assocA.userId]
  }, masterHeaders);
  const teamBody = await teamRes.json();
  const teamAId = teamBody.team?.id || 'team-a';

  const privCnj = makeValidCnj('5009999', '2025', '8', '21', '0001');
  state.processes = [
    { id: 'proc-teamA', number: VALID_CNJ_TJRS, title: 'Processo Equipe A', teamId: teamAId, secrecy: true, secrecyLevel: 2 }
  ];
  const todayIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  state.intimations = [
    { id: 'domicilio:sec-1', process: VALID_CNJ_TJRS, processId: 'proc-teamA', source: 'Domicílio Eletrônico (PDPJ)', sourceReportedDeadlineAt: '2026-07-20', sourceReportedDeadlineSource: 'domicilio', domicilioMeta: { segredoJustica: true, nivelSigilo: 2 }, treatmentStatus: 'untreated', disponibilizadoEm: todayIso },
    { id: 'djen:linked-sec-proc', process: VALID_CNJ_TJRS, processId: 'proc-teamA', source: 'DJEN', title: 'Publicação Processo Sigiloso', treatmentStatus: 'untreated', disponibilizadoEm: todayIso },
    { id: 'djen:priv-link', process: privCnj, processId: 'proc-privA', source: 'DJEN', scope: 'office', treatmentStatus: 'untreated', disponibilizadoEm: todayIso }
  ];
  state.communications = [
    { id: 'comm-1', processNumber: VALID_CNJ_TJRS, processId: 'proc-teamA', text: 'Comunicação Equipe A' },
    { id: 'comm-noprocnum', processId: 'proc-teamA', text: 'Comunicação sem processNumber' }
  ];
  state.tasks = [
    { id: 't-dup-1', title: 'Prazo duplicado', publicationId: 'djen:linked-sec-proc', process: VALID_CNJ_TJRS, status: 'pending' },
    { id: 't-dup-2', title: 'Prazo duplicado', publicationId: 'djen:linked-sec-proc', process: VALID_CNJ_TJRS, status: 'pending' }
  ];
  const putRes = await postJson(`${srv.baseUrl}/api/state`, { state, revision: stateEnv.revision }, masterHeaders);
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  let rev = putBody.revision;

  // assocA cria seu próprio processo privado (proc-privA)
  const assocAStateEnv = await (await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: assocA.cookie } })).json();
  assocAStateEnv.state.processes.push({
    id: 'proc-privA',
    number: privCnj,
    title: 'Processo Privado A',
    scope: 'private',
    privateOwnerUserId: assocA.userId
  });
  const assocASave = await postJson(`${srv.baseUrl}/api/state`, {
    state: assocAStateEnv.state,
    revision: assocAStateEnv.revision
  }, assocA.headers);
  assert.equal(assocASave.status, 200);
  rev = (await assocASave.json()).revision;

  // R21A-P1-02, P1-06 & REV21B-BLK-01: POST /api/publications/:id/task com payload completo do frontend
  // preserva prazo manual mesmo quando sourceReportedDeadlineSource === 'domicilio'
  const taskDomRes = await postJson(`${srv.baseUrl}/api/publications/${encodeURIComponent('domicilio:sec-1')}/task`, {
    revision: rev,
    task: {
      title: 'Protocolar recurso',
      deadline: '2026-07-15',
      deadlineSource: '',
      sourceReportedDeadlineAt: '2026-07-20',
      sourceReportedDeadlineSource: 'domicilio'
    }
  }, masterHeaders);
  assert.equal(taskDomRes.status, 201);
  const taskDomBody = await taskDomRes.json();
  assert.equal(taskDomBody.task.deadline, '2026-07-15', 'Prazo manual explícito do usuário não pode ser apagado quando frontend envia sourceReportedDeadlineSource=domicilio');
  assert.equal(taskDomBody.task.restricted, true, 'Tarefa de publicação sigilosa do Domicílio deve ser restricted: true');
  rev = taskDomBody.revision;

  // REV21B-BLK-01: quando deadlineSource === 'domicilio', o prazo continua bloqueado/zerado
  const taskDomBlockedRes = await postJson(`${srv.baseUrl}/api/publications/${encodeURIComponent('domicilio:sec-1')}/task`, {
    revision: rev,
    task: {
      title: 'Prazo automático bloqueado',
      deadline: '2026-07-20',
      deadlineSource: 'domicilio',
      sourceReportedDeadlineAt: '2026-07-20',
      sourceReportedDeadlineSource: 'domicilio'
    }
  }, masterHeaders);
  assert.equal(taskDomBlockedRes.status, 201);
  const taskDomBlockedBody = await taskDomBlockedRes.json();
  assert.equal(taskDomBlockedBody.task.deadline, '', 'Prazo com deadlineSource=domicilio deve permanecer zerado');
  rev = taskDomBlockedBody.revision;

  const taskSecProcRes = await postJson(`${srv.baseUrl}/api/publications/${encodeURIComponent('djen:linked-sec-proc')}/task`, {
    revision: rev,
    task: { title: 'Petição Sigilosa' }
  }, masterHeaders);
  assert.equal(taskSecProcRes.status, 201);
  const taskSecProcBody = await taskSecProcRes.json();
  assert.equal(taskSecProcBody.task.restricted, true, 'Tarefa de publicação ligada a processo sigiloso deve herdar restricted: true');
  assert.equal(taskSecProcBody.task.title, 'Conferir publicação restrita');
  rev = taskSecProcBody.revision;

  // R21A-P1-03: secretary bloqueada em /api/judicial/communications e /api/djen/capture-errors
  const secComms = await (await fetch(`${srv.baseUrl}/api/judicial/communications`, { headers: { Cookie: secretary.cookie } })).json();
  assert.deepEqual(secComms.items, [], 'secretary não pode ler comunicações judiciais');
  const secCommOne = await fetch(`${srv.baseUrl}/api/judicial/communications/comm-1`, { headers: { Cookie: secretary.cookie } });
  assert.equal(secCommOne.status, 404);

  // R21A-P2-02: /api/tasks/duplicate-groups bloqueia secretary no modo shadow; /funnel-weekly exclui publicação ligada a processo privado
  const secDup = await (await fetch(`${srv.baseUrl}/api/tasks/duplicate-groups`, { headers: { Cookie: secretary.cookie } })).json();
  assert.equal((secDup.groups || []).length, 0, 'secretary não pode ver grupos de tarefas de publicações');

  const funnelAssocB = await (await fetch(`${srv.baseUrl}/api/publications/funnel-weekly`, { headers: { Cookie: assocB.cookie } })).json();
  // djen:priv-link (ligada a proc-privA de outro usuário) e djen:orphan-priv (private sem dono) não devem entrar no funil
  assert.equal(funnelAssocB.current?.received, 2, 'Funil no modo shadow deve excluir publicações vinculadas a processos privados de terceiros');

  // R21A-P3-05: tratamento de publicação vinculada a processo privado de colega falha fechado (403)
  const privTreat = await postJson(`${srv.baseUrl}/api/publications/${encodeURIComponent('djen:priv-link')}/treatment`, {
    action: 'mark_treated',
    revision: rev
  }, assocB.headers);
  assert.equal(privTreat.status, 403, 'Publicação vinculada a processo privado de terceiro deve falhar fechado em /treatment');

  // Ativa modo enforced para testar isolamento entre equipes
  const modeRes = await patchJson(`${srv.baseUrl}/api/office`, { accessMode: 'enforced' }, masterHeaders);
  assert.equal(modeRes.status, 200);

  // R21A-P1-03: assocB em enforced não vê comm-noprocnum (ligada a proc-teamA por processId)
  const assocBComms = await (await fetch(`${srv.baseUrl}/api/judicial/communications`, { headers: { Cookie: assocB.cookie } })).json();
  assert.deepEqual(assocBComms.items, [], 'assocB em enforced não pode ver comunicação vinculada via processId à Equipe A');

  // R21A-P1-03 & REV21B-OBS-03: filterCaptureErrorsForSession em enforced oculta termo de processo de outra equipe,
  // mantém termo visível para membro da própria equipe e recalcula lastRun.termCount mesmo com hiddenCount === 0
  const captureErrorsQueue = {
    version: 1,
    lastRun: { at: '2026-06-01T10:00:00Z', trigger: 'scheduled', termCount: 2, failedCount: 2 },
    terms: [
      { termId: 't-priv', scope: 'private', privateOwnerUserId: assocA.userId, name: 'Privado A', attempts: 1 },
      { termId: 't-teamA', scope: 'office', processNumber: VALID_CNJ_DIGITS, name: 'Processo Equipe A', attempts: 1 }
    ]
  };
  const teamsFixture = [{ id: teamAId, memberIds: [assocA.userId] }];
  const stateWithAssignedTeam = {
    ...state,
    processes: state.processes.map(proc => proc.id === 'proc-teamA' ? { ...proc, assignedTeamIds: [teamAId] } : proc)
  };
  const filteredErrs = filterCaptureErrorsForSession(
    captureErrorsQueue,
    {
      session: { id: assocB.userId, username: 'assoc.b.r21', role: 'associate' },
      state: stateWithAssignedTeam,
      teams: teamsFixture,
      accessMode: 'enforced'
    }
  );
  assert.equal(filteredErrs.terms.length, 0);
  assert.equal(filteredErrs.lastRun.termCount, 0);
  assert.equal(filteredErrs.lastRun.failedCount, 0);

  const assocAErrs = filterCaptureErrorsForSession(
    captureErrorsQueue,
    {
      session: { id: assocA.userId, username: 'assoc.a.r21', role: 'associate' },
      state: stateWithAssignedTeam,
      teams: teamsFixture,
      accessMode: 'enforced'
    }
  );
  assert.equal(assocAErrs.terms.length, 2, 'assocA deve ver seu termo privado e o termo da própria equipe');

  const noFailHiddenTerms = filterCaptureErrorsForSession(
    { version: 1, lastRun: { at: '2026-06-01T10:00:00Z', trigger: 'auto', termCount: 1, failedCount: 0 }, terms: [] },
    {
      session: { id: assocB.userId, username: 'assoc.b.r21', role: 'associate' },
      terms: [{ id: 'priv-1', scope: 'private', privateOwnerUserId: assocA.userId }],
      state: stateWithAssignedTeam,
      teams: teamsFixture,
      accessMode: 'enforced'
    }
  );
  assert.equal(noFailHiddenTerms.lastRun.termCount, 0, 'lastRun.termCount não deve vazar contagem de termos privados de terceiros mesmo quando hiddenCount === 0');

  // R21A-P2-10: bypass de 21 dígitos em enrich-single bloqueado com 404
  const bypassRes = await postJson(`${srv.baseUrl}/api/integrations/eproc/processes/enrich-single`, {
    processNumber: `0${VALID_CNJ_TJRS}`
  }, assocB.headers);
  assert.equal(bypassRes.status, 404, 'CNJ com 21 dígitos não pode atravessar cnjIsVisible');

  // R21A-P1-08: assocB sem acesso a proc-teamA bloqueado em tjrs-sidecar/processes/access-key com 404
  const tjrsKeyRes = await postJson(`${srv.baseUrl}/api/integrations/tjrs-sidecar/processes/access-key`, {
    processNumber: VALID_CNJ_TJRS,
    accessKey: 'CHAVE-SINTETICA-123'
  }, assocB.headers);
  assert.equal(tjrsKeyRes.status, 404, 'assocB sem acesso ao processo deve receber 404 em tjrs-sidecar/processes/access-key');

  // REV21B-OBS-01: intern e secretary bloqueados com 403 para CNJ não cadastrado em tjrs-sidecar/processes/access-key
  const unregisteredTjrsCnj = makeValidCnj('5098765', '2025', '8', '21', '0001');
  const internUnregRes = await postJson(`${srv.baseUrl}/api/integrations/tjrs-sidecar/processes/access-key`, {
    processNumber: unregisteredTjrsCnj,
    accessKey: 'CHAVE-SINTETICA-999'
  }, intern.headers);
  assert.equal(internUnregRes.status, 403, 'intern não pode consultar CNJ não cadastrado em tjrs-sidecar/processes/access-key');
  const secUnregRes = await postJson(`${srv.baseUrl}/api/integrations/tjrs-sidecar/processes/access-key`, {
    processNumber: unregisteredTjrsCnj,
    accessKey: 'CHAVE-SINTETICA-999'
  }, secretary.headers);
  assert.equal(secUnregRes.status, 403, 'secretary não pode consultar CNJ não cadastrado em tjrs-sidecar/processes/access-key');
});
