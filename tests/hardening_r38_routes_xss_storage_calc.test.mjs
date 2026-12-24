/**
 * Rodada 38B — Regressão dos 14 achados da auditoria R38A:
 * matriz de rotas HTTP, frontend (HTML, armazenamento, timers) e fuzz das calculadoras.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { auditLegacyHtmSheet, MAX_HTM_CARACTERES } from '../lib/calc/civel-htm-import.mjs';
import { buildAmortizacaoCalculation } from '../lib/calc/civel-amortizacao.mjs';
import { buildCorrecaoCalculation } from '../lib/calc/civel-correcao.mjs';
import { buildJurosTvmCalculation } from '../lib/calc/civel-juros-tvm.mjs';
import { buildReajusteCalculation } from '../lib/calc/civel-reajuste.mjs';
import { buildSfhCalculation } from '../lib/calc/civel-sfh.mjs';
import { buildCivelCalculation } from '../lib/calc/civel.mjs';
import { parseDec } from '../lib/calc/decimal.mjs';
import { CalculationRecordError, validateCalculationRecord } from '../lib/calc/persistence.mjs';
import { buildPrevidenciarioCalculation } from '../lib/calc/previdenciario.mjs';
import { calcularPeriodoGraca, calcularTempoContribuicao } from '../lib/calc/tempo-contribuicao.mjs';
import { buildTrabalhistaCalculation } from '../lib/calc/trabalhista.mjs';
import { parseCnisText } from '../lib/calc/cnis.mjs';
import { parseCnisExtrato } from '../lib/calc/cnis-extrato.mjs';
import { avaliarQualidadeTexto } from '../lib/calc/cnis-pdf.mjs';
import { handleJudicialRoute } from '../lib/http/judicial-routes.mjs';
import { redactEprocSecrets } from '../lib/judicial/eproc/key-redaction.mjs';
import { canTreatPublications, filterShadowRestrictedState } from '../lib/office/access-control.mjs';
import { CURRENT_SCHEMA_VERSION, runStateMigrations } from '../lib/state-migrations.mjs';
import { renderCalculationsWorkspace } from '../js/views/ui-v2/calculations-presenter.js';
import { SecurityManager } from '../lib/security.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

const ADMIN_PASSWORD = 'Senha-Titular-R38B-2026!';
const MEMBER_PASSWORD = 'Senha-Membro-R38B-2026!';

function sessionFrom(response, body) {
  const headers = { Cookie: response.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': body.csrfToken };
  return { id: body.user?.id, headers };
}

async function setupMaster(baseUrl) {
  let res = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'titular.r38', displayName: 'Advogada Titular Teste', email: 'titular.r38@example.test', password: ADMIN_PASSWORD
  });
  const setup = await res.json();
  assert.equal(res.status, 200, JSON.stringify(setup));
  res = await postJson(`${baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, skipMfa: true });
  const verified = await res.json();
  assert.equal(res.status, 200, JSON.stringify(verified));
  return sessionFrom(res, verified);
}

async function login(baseUrl, username) {
  const res = await postJson(`${baseUrl}/api/auth/login`, { username, password: MEMBER_PASSWORD });
  const body = await res.json();
  assert.equal(res.status, 200, `login de ${username}: ${JSON.stringify(body)}`);
  return sessionFrom(res, body);
}

/** Cadastra pela tela do escritório, ativa e entra, como no uso real. */
async function createMember(baseUrl, master, username, officeRoleId) {
  let res = await postJson(`${baseUrl}/api/auth/register`, {
    username, displayName: `Pessoa Teste ${username}`, email: `${username}@example.test`, password: MEMBER_PASSWORD, officeRoleId
  }, master.headers);
  const registration = await res.json();
  assert.equal(res.status, 200, `cadastro de ${username}: ${JSON.stringify(registration)}`);
  res = await postJson(`${baseUrl}/api/auth/register/verify`, { setupToken: registration.setupToken, skipMfa: true });
  assert.equal(res.status, 200, `verificação de ${username}: ${await res.clone().text()}`);
  const { users } = await (await fetch(`${baseUrl}/api/auth/users`, { headers: master.headers })).json();
  const userId = users.find(user => user.username === username)?.id;
  assert.ok(userId, `${username} deve existir`);
  res = await postJson(`${baseUrl}/api/auth/users/manage`, { userId, status: 'active', password: ADMIN_PASSWORD }, master.headers);
  assert.equal(res.status, 200, `ativação de ${username}: ${await res.clone().text()}`);
  return { ...(await login(baseUrl, username)), id: userId };
}

function elapsed(run) {
  const startedAt = performance.now();
  try {
    run();
  } catch (error) {
    // Entrada adversa pode ser recusada; o que se mede aqui é o tempo.
    if (!/^(Cnis|HtmImport)/.test(error?.name)) throw error;
  }
  return performance.now() - startedAt;
}

// Folga ampla para máquina sob carga: as mesmas entradas levavam de 1,3 s a vários minutos.
const MAX_BLOCK_MS = 1_500;

// ============================================================================
// LOTE 1 — R38A-P1-01, R38A-P1-02 e R38A-P2-07
// ============================================================================

const fill = (piece, size) => piece.repeat(Math.ceil(size / piece.length)).slice(0, size);

test('R38A-P1-01: importar HTM tem custo linear nas entradas adversas do relatório e no teto de tamanho', () => {
  for (const piece of ['<script', '<script>', '<tr>', '<title>', '<style>', '<svg>', '<!--', '<', '</', '<a "', '<a b="', '<a ', '<table><tr><td>', '<tr><td>1', '&#x', '<p style="color:rgb(1)">']) {
    for (const size of [160_000, MAX_HTM_CARACTERES]) {
      const ms = elapsed(() => auditLegacyHtmSheet(fill(piece, size)));
      assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(piece)} com ${size} caracteres levou ${Math.round(ms)} ms`);
    }
  }
  const digitos = elapsed(() => auditLegacyHtmSheet(`<table><tr><td>01/01/2024</td><td>x</td><td>${'1'.repeat(400_000)}</td></tr></table>`));
  assert.ok(digitos < MAX_BLOCK_MS, `célula com dígitos em sequência levou ${Math.round(digitos)} ms`);
});

test('R38A-P1-01: arquivo acima do teto é recusado com 413 e planilha legítima mantém a extração', () => {
  assert.throws(
    () => auditLegacyHtmSheet('a'.repeat(MAX_HTM_CARACTERES + 1)),
    error => error.name === 'HtmImportCivelError' && error.statusCode === 413 && /1 MB/.test(error.message)
  );
  const linhas = Array.from({ length: 1_500 }, (_, index) =>
    `<tr><td>10/01/2024</td><td>Parcela ${index + 1}</td><td align=right>R$ 1.234,56</td></tr>`).join('');
  const result = auditLegacyHtmSheet(
    `<html><head><title>Planilha &amp; Teste</title></head><body><table><tr><td><table><tr><td>Autor</td><td>Cliente Teste</td></tr>${linhas}`
    + '<tr><td>Total</td><td>10/01/2024</td><td>9.999,99</td></tr></table></td></tr></table></body></html>'
  );
  assert.equal(result.pageTitle, 'Planilha & Teste');
  assert.deepEqual(result.summaryRows, [{ rotulo: 'Autor', valor: 'Cliente Teste' }]);
  assert.equal(result.extractedItems.length, 1_500);
  assert.deepEqual(result.extractedItems[1_499], {
    id: 'htm-1500', especie: 'debito', descricao: 'Parcela 1500', data: '2024-01-10', valor: '1234.56', jurosDe: '2024-01-10'
  });
  assert.ok(result.repairedHtml.includes('<td align="right">R$ 1.234,56</td>'));
});

test('R38A-P1-02: leitura do CNIS tem custo linear com dígitos em sequência e no teto do texto', () => {
  const cnpjsDistintos = Array.from({ length: 50_000 }, (_, index) => String(10_000_000_000_000 + index)).join('\n');
  const entradas = {
    'dígitos em uma linha': '1'.repeat(400_000),
    'dígitos em linhas no limite': `${'1'.repeat(1_999)}\n`.repeat(200),
    'milhares em sequência': `${'111.'.repeat(499)}\n`.repeat(200),
    'dígito e vírgula': '1,'.repeat(200_000),
    'CNPJs distintos': cnpjsDistintos
  };
  for (const [rotulo, texto] of Object.entries(entradas)) {
    for (const parse of [parseCnisText, parseCnisExtrato]) {
      const ms = elapsed(() => parse(texto));
      assert.ok(ms < MAX_BLOCK_MS, `${parse.name} com ${rotulo} levou ${Math.round(ms)} ms`);
    }
  }
  const qualidade = elapsed(() => avaliarQualidadeTexto('111.'.repeat(100_000)));
  assert.ok(qualidade < MAX_BLOCK_MS, `avaliarQualidadeTexto levou ${Math.round(qualidade)} ms`);
});

test('R38A-P1-02: valores válidos continuam lidos e número maior que o limite não é truncado', () => {
  const valores = {
    '01/2020 1.500,00': '1500.00',
    '01/2020;1500,50': '1500.50',
    '01/2020,1.234.567,89': '1234567.89',
    '01/2020 R$2500.75': '2500.75',
    'Remuneração 01/2020......1.045,00': '1045.00'
  };
  for (const [linha, salario] of Object.entries(valores)) {
    assert.equal(parseCnisText(linha).competencias[0].salario, salario, linha);
  }
  // Antes, a leitura poderia recomeçar no meio do número e registrar um valor menor.
  assert.throws(() => parseCnisText(`01/2020 ${'9'.repeat(13)},00`), /Nenhuma competência/);
  const comLinhaLonga = parseCnisText(`01/2020 1.500,00\n02/2020 ${'x'.repeat(2_001)} 1.600,00`);
  assert.deepEqual(comLinhaLonga.resumo, { reconhecidas: 1, ignoradas: 1, duplicadas: 0 });

  const extrato = parseCnisExtrato(`11.111.111/0001-11 Empresa Teste 01/01/2020\n01/2020 1.500,00\n02/2020 -1.600,00\n${'x'.repeat(2_001)}`);
  assert.deepEqual(extrato.competencias.map(item => item.salario), ['1500.00']);
  assert.ok(extrato.avisos.some(aviso => /1 linha longa demais foi ignorada/.test(aviso)));
  assert.ok(extrato.avisos.some(aviso => /negativa/.test(aviso)));
});

/**
 * Confere a saída por gramática fechada: cada "<" precisa iniciar uma tag da lista,
 * com atributos da lista entre aspas e sem "<", ">" ou aspas no valor. Uma saída
 * assim tem uma única leitura possível em qualquer navegador.
 */
const SAFE_TAG = /^<(?:!DOCTYPE html|\/?(?:html|head|body|title|meta|div|p|br|hr|strong|b|em|i|u|s|strike|blockquote|pre|code|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|th|td|caption|colgroup|col|h[1-6]|span|small|big|sup|sub|font|center|address|a)(?: (?:align|valign|dir|lang|bgcolor|width|height|id|border|cellpadding|cellspacing|bordercolor|colspan|rowspan|nowrap|scope|span|color|face|size|noshade|text|link|vlink|href|name|style|charset|http-equiv|content)(?:="[^"<>]*")?)*)>/;

function assertInertHtml(html, label) {
  let index = html.indexOf('<');
  while (index !== -1) {
    const tag = SAFE_TAG.exec(html.slice(index, index + 5_000));
    assert.ok(tag, `${label}: marcação fora da lista em ${html.slice(index, index + 80)}`);
    for (const [, url] of tag[0].matchAll(/ href="([^"]*)"/g)) {
      assert.match(url, /^(?:https?:|mailto:|#|[^:&]*$|[^:&]*[/?#])/i, `${label}: endereço inseguro ${url}`);
    }
    index = html.indexOf('<', index + tag[0].length);
  }
}

test('R38A-P2-07: o .htm reparado é remontado por lista permitida e neutraliza todos os vetores do relatório', () => {
  const vetores = [
    '<a a=b" onclick="alert(1)" href="javascript:alert(1)">x</a>',
    '<img =" onerror="alert(1)" src=x>',
    '<<img src=x onerror=alert(1)>',
    '<textarea><img title="</textarea><img src=x onerror=alert(1)>">',
    '<title><img title="</title><img src=x onerror=alert(1)>">',
    '<noscript><img title="</noscript><img src=x onerror=alert(1)>">',
    '<xmp><img title="</xmp><img src=x onerror=alert(1)>">',
    '<!--><img src=x onerror=alert(1)>-->',
    '<!-- --!><img src=x onerror=alert(1)>',
    '<![CDATA[><img src=x onerror=alert(1)>]]>',
    '<?x ><img src=x onerror=alert(1)>',
    '</p a="><img src=x onerror=alert(1)>">',
    '<scr<script>ipt>alert(1)</script>',
    '<script>alert(1)</script foo="bar"><b>fim</b>',
    '<svg><style><img src=x onerror=alert(1)></style></svg>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></table></math>',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe><object data="data:text/html,x"></object><embed src=x>',
    '<form action="javascript:alert(1)"><button formaction="javascript:alert(1)">x</button><input autofocus onfocus=alert(1)></form>',
    '<table background="javascript:alert(1)"><td background="https://externo.example.test/p.png">x</td></table>',
    '<div style="position:fixed;inset:0;background:url(https://externo.example.test/p.png)">x</div>',
    '<p style="width:expression(alert(1))">x</p>',
    '<details open ontoggle=alert(1)>x</details><video src=x onerror=alert(1)></video>',
    '<p id="x"onmouseover="alert(1)">x</p>',
    '<p align="a&quot; onclick=&quot;alert(1)">x</p>'
  ];
  for (const vetor of vetores) {
    const { repairedHtml } = auditLegacyHtmSheet(`<html><body>${vetor}</body></html>`);
    assertInertHtml(repairedHtml, vetor);
    assert.doesNotMatch(repairedHtml, /externo\.example\.test/, vetor);
  }
});

test('R38A-P2-07: endereços ofuscados viram "#" e links, estilo e estrutura legítimos permanecem', () => {
  for (const href of [
    'javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', '&#106;avascript:alert(1)', 'java&#x09;script:alert(1)',
    'javascript&colon;alert(1)', '&#x000000000000006a;avascript&#x000000000000003a;alert(1)', 'javascript&#58alert(1)',
    'vbscript:x', 'data:text/html,x', 'blob:x', 'file:///etc/passwd', '&desconhecida;script:x'
  ]) {
    const { repairedHtml } = auditLegacyHtmSheet(`<a href="${href}">x</a>`);
    assert.equal(repairedHtml, '<a href="#">x</a>', href);
  }
  const legitimo = '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN"><html><head><meta charset="iso-8859-1"><title>Cálculo <b>1</b></title></head>'
    + '<body bgcolor=#FFFFFF><font face="Arial, Helvetica" size=2><a href="http://exemplo.test/x?a=1&amp;b=2">Ref</a> 3 < 5 &amp; ok'
    + '<table border=1 cellpadding="2"><tr><td colspan=2 nowrap style="COLOR: #333; mso-x:1; font-family:&quot;Courier New&quot;">Total</td></tr></table></font></body></html>';
  assert.equal(
    auditLegacyHtmSheet(legitimo).repairedHtml,
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Cálculo &lt;b&gt;1&lt;/b&gt;</title></head>'
    + '<body bgcolor="#FFFFFF"><font face="Arial, Helvetica" size="2"><a href="https://exemplo.test/x?a=1&amp;b=2">Ref</a> 3 &lt; 5 &amp; ok'
    + '<table border="1" cellpadding="2"><tr><td colspan="2" nowrap style="color:#333;font-family:\'Courier New\'">Total</td></tr></table></font></body></html>'
  );
});

test('R38A-P1-01/P1-02: no servidor real, /api/health responde durante as entradas adversas enviadas pelo estágio', async () => {
  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    const intern = await createMember(server.baseUrl, master, 'estagio.lote1', 'intern');
    const casos = [
      ['/api/calc/civel/importar-htm', { html: fill('<script', 96_000) }, 200],
      ['/api/calc/civel/importar-htm', { html: fill('<tr>', 160_000) }, 200],
      ['/api/calc/civel/importar-htm', { html: fill('<title>', 160_000) }, 200],
      ['/api/calc/civel/importar-htm', { html: fill('<script>', 160_000) }, 200],
      ['/api/calc/civel/importar-htm', { html: 'a'.repeat(MAX_HTM_CARACTERES + 1) }, 413],
      ['/api/calc/civel/importar-htm', { html: 'a'.repeat(3_000_000) }, 413],
      ['/api/calc/cnis/importar', { content: '1'.repeat(40_000), texto: '1'.repeat(40_000) }, 400],
      ['/api/calc/cnis/parse', { content: '1'.repeat(400_000), texto: '1'.repeat(400_000) }, 400]
    ];
    for (const [rota, corpo, status] of casos) {
      const startedAt = performance.now();
      const pendente = postJson(`${server.baseUrl}${rota}`, corpo, intern.headers);
      const saudes = await Promise.all([0, 10, 30, 60].map(async espera => {
        await new Promise(resolve => setTimeout(resolve, espera));
        const inicio = performance.now();
        assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
        return performance.now() - inicio;
      }));
      const res = await pendente;
      const total = performance.now() - startedAt;
      const rotulo = `${rota} ${JSON.stringify(corpo).slice(0, 30)}`;
      assert.equal(res.status, status, `${rotulo}: ${(await res.text()).slice(0, 200)}`);
      assert.ok(total < MAX_BLOCK_MS, `${rotulo} levou ${Math.round(total)} ms`);
      assert.ok(Math.max(...saudes) < MAX_BLOCK_MS, `/api/health esperou ${Math.round(Math.max(...saudes))} ms durante ${rotulo}`);
    }
  } finally {
    await server.stop();
  }
});

// ============================================================================
// LOTE 2 — R38A-P2-01, R38A-P2-02, R38A-P2-03 e R38A-P3-01
// ============================================================================

const CNJ_TESTE = '5000101-34.2026.8.21.7000';
const CAMPOS_FINANCEIROS = ['feeType', 'feeAmount', 'requisitionAmount', 'feeInstallments'];

async function readState(baseUrl, session) {
  const res = await fetch(`${baseUrl}/api/state`, { headers: session.headers });
  assert.equal(res.status, 200);
  return res.json();
}

async function writeState(baseUrl, session, patch) {
  const current = await readState(baseUrl, session);
  const res = await postJson(`${baseUrl}/api/state`, { state: { ...current.state, ...patch }, revision: current.revision }, session.headers);
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

test('R38A-P2-01/P2-02/P3-01: matriz papel × rota no servidor real', async () => {
  const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  try {
    const { baseUrl } = server;
    const master = await setupMaster(baseUrl);
    const associate = await createMember(baseUrl, master, 'associado.lote2', 'associate');
    const intern = await createMember(baseUrl, master, 'estagio.lote2', 'intern');
    const secretary = await createMember(baseUrl, master, 'secretaria.lote2', 'secretary');

    await writeState(baseUrl, master, {
      configuration: { taskDefinitions: [{ name: 'Elaborar Petição', points: 10 }] },
      intimations: ['int-1', 'int-2'].map(id => ({
        id, externalId: id, title: `TITULO-RESERVADO-${id}`, source: 'eproc', process: CNJ_TESTE, publishedAt: '2027-01-10', treatmentStatus: 'untreated'
      })),
      tasks: ['int-1', 'int-2'].map(id => ({
        id: `conf-${id}`, title: 'Conferir prazo', status: 'triagem', intimationId: id, sourceIntimationId: id,
        source: 'eproc', deadlineSource: 'eproc', sourceReportedDeadlineAt: '2027-01-30', process: CNJ_TESTE
      })),
      financialEntries: [{ id: 'fin-1', description: 'Honorários Confidenciais Contrato Alpha', type: 'receita', amount: 5000, date: '2027-01-05' }],
      officeExpenses: [{ id: 'exp-1', description: 'Despesa Confidencial Beta', amount: 300, date: '2027-01-06', status: 'pago' }]
    });

    // P2-01 — criar e desfazer providência seguem as rotas irmãs.
    const providencia = id => ({ publicationId: id, action: 'recorrer', definitionName: 'Elaborar Petição', deadline: '2027-02-01' });
    const semAcesso = { secretaria: secretary, estágio: intern };
    for (const [papel, session] of Object.entries(semAcesso)) {
      const res = await postJson(`${baseUrl}/api/tasks/from-publication`, providencia('int-1'), session.headers);
      const corpo = await res.text();
      assert.equal(res.status, 403, `${papel}: ${corpo}`);
      assert.doesNotMatch(corpo, /TITULO-RESERVADO/, papel);
      const irma = await postJson(`${baseUrl}/api/publications/int-1/task`, {}, session.headers);
      assert.equal(irma.status, 403, `${papel} na rota irmã`);
    }
    let { state } = await readState(baseUrl, master);
    assert.equal(state.tasks.length, 2, 'nenhuma tarefa pode ter sido criada');
    assert.ok(state.tasks.every(task => task.status === 'triagem' && !task.deadline), 'nenhuma conferência pode ter sido concluída');

    let res = await postJson(`${baseUrl}/api/tasks/from-publication`, providencia('int-1'), associate.headers);
    const criada = await res.json();
    assert.equal(res.status, 201, JSON.stringify(criada));
    assert.equal(criada.completedTaskId, 'conf-int-1', 'para quem pode tratar, a conferência continua sendo concluída');
    for (const [papel, session] of Object.entries(semAcesso)) {
      const desfazer = await postJson(`${baseUrl}/api/tasks/from-publication/undo`, { createdTaskId: criada.task.id }, session.headers);
      assert.equal(desfazer.status, 403, `${papel} não pode desfazer`);
      assert.match((await desfazer.json()).message, /não tem permissão para tratar/, papel);
    }
    res = await postJson(`${baseUrl}/api/tasks/from-publication/undo`, { createdTaskId: criada.task.id }, associate.headers);
    assert.equal(res.status, 200, 'quem trata publicações continua podendo desfazer');

    // P2-02 — correção com alvo financeiro exige acesso ao financeiro, com a mesma resposta para ID existente ou não.
    const correcoes = [
      { scope: 'finance', entryId: 'fin-1' },
      { scope: 'financial_triage', entryId: 'exp-1' },
      { schemaId: 'financial_triage', entryId: 'fin-1' },
      { schemaId: 'financial_triage', scope: 'tasks', taskId: 'conf-int-1' },
      { scope: 'finance', entryId: 'inexistente' }
    ];
    for (const alvo of correcoes) {
      res = await postJson(`${baseUrl}/api/ai-classifier/correct`, { ...alvo, questionKey: 'bucket', label: 'honorarios' }, associate.headers);
      const corpo = await res.text();
      assert.equal(res.status, 403, `${JSON.stringify(alvo)}: ${corpo}`);
      assert.doesNotMatch(corpo, /Confidencia/, JSON.stringify(alvo));
    }
    res = await postJson(`${baseUrl}/api/ai-classifier/correct`, { scope: 'finance', entryId: 'fin-1', questionKey: 'bucket', label: 'honorarios' }, master.headers);
    assert.equal(res.status, 200, await res.clone().text());

    // P3-01 — leituras do PJe com a restrição das rotas irmãs.
    for (const rota of [
      '/api/integrations/judicial/pje', '/api/integrations/judicial/pje/portals', '/api/integrations/judicial/pje/jobs/inexistente',
      '/api/integrations/judicial', '/api/integrations/eproc/status'
    ]) {
      for (const [papel, session] of Object.entries(semAcesso)) {
        assert.equal((await fetch(`${baseUrl}${rota}`, { headers: session.headers })).status, 403, `${papel} em ${rota}`);
      }
      const esperado = rota.endsWith('/inexistente') ? 404 : 200;
      assert.equal((await fetch(`${baseUrl}${rota}`, { headers: associate.headers })).status, esperado, `associado em ${rota}`);
    }
    for (const [papel, session] of Object.entries(semAcesso)) {
      res = await postJson(`${baseUrl}/api/integrations/eproc/processes/enrich-single`, { processNumber: CNJ_TESTE }, session.headers);
      assert.equal(res.status, 403, `${papel} em enrich-single`);
    }
  } finally {
    await server.stop();
  }
});

test('R38A-P2-01: secretaria não trata publicação nem com a permissão avulsa', () => {
  assert.equal(canTreatPublications({ role: 'collaborator', officeRoleId: 'secretary', permissions: ['publications.treat'] }), false);
  assert.equal(canTreatPublications({ role: 'collaborator', officeRoleId: 'paralegal', permissions: ['publications.treat'] }), true);
  assert.equal(canTreatPublications({ role: 'collaborator', officeRoleId: 'intern', permissions: [] }), false);
  assert.equal(canTreatPublications({ role: 'admin', permissions: [] }), true);
  assert.equal(canTreatPublications(null), false);
});

test('R38A-P2-03: enrich-single recusa secretaria e estágio sem acionar o A1 e projeta o processo como GET /api/state', async () => {
  const processo = {
    id: 'p1', number: CNJ_TESTE, client: 'Cliente Teste', scope: 'office', accessKey: 'CHAVE-SINTETICA',
    feeType: 'fixo', feeAmount: 55_000, requisitionAmount: 120_000, feeInstallments: [{ id: 'parc-1', amount: 1_000 }]
  };
  const perfis = {
    secretaria: { officeRoleId: 'secretary', permissions: [] },
    estágio: { officeRoleId: 'intern', permissions: [] },
    associado: { officeRoleId: 'associate', permissions: ['publications.treat'] }
  };
  for (const [papel, perfil] of Object.entries(perfis)) {
    let coletas = 0;
    let resposta = null;
    const session = { id: `u-${perfil.officeRoleId}`, role: 'collaborator', workspaceId: 'ws-r38', ...perfil };
    await handleJudicialRoute({
      CLOUD_MODE: false,
      PUBLIC_ERROR_CODES: new Set(),
      assertAuthenticated: () => session,
      currentWorkspaceId: () => 'ws-r38',
      security: {
        listTeams: () => [],
        officeProfile: () => ({ accessMode: 'shadow' }),
        hasOfficePermission: (user, permission) => user.permissions.includes(permission),
        state: { defaultWorkspaceId: 'ws-r38' }
      },
      readJson: async () => ({ processId: 'p1' }),
      readAppStateEnvelope: async () => ({ state: { processes: [structuredClone(processo)] }, revision: 'rev-1' }),
      resolveEprocPortalForProcess: () => 'tjrs-eproc-1g',
      judicialOrchestratorForCurrentWorkspace: async () => ({
        requestEprocSync: async () => {
          coletas += 1;
          return { completed: true, job: { portals: [{ portalId: 'tjrs-eproc-1g', state: 'COMPLETED' }] } };
        }
      }),
      redactEprocSecrets,
      json: (_res, status, payload) => { resposta = { status, payload }; }
    }, { method: 'POST' }, {}, new URL('http://127.0.0.1/api/integrations/eproc/processes/enrich-single'));

    if (papel === 'associado') {
      assert.equal(resposta.status, 200);
      assert.equal(coletas, 1);
      assert.equal(resposta.payload.process.client, 'Cliente Teste');
      assert.equal(resposta.payload.process.accessKey, undefined);
      const leitura = filterShadowRestrictedState({ processes: [structuredClone(processo)] }, session, { teams: [] }).processes[0];
      for (const campo of CAMPOS_FINANCEIROS) assert.deepEqual(resposta.payload.process[campo], leitura[campo], campo);
    } else {
      assert.equal(resposta.status, 403, papel);
      assert.equal(coletas, 0, `${papel} não pode acionar o certificado do escritório`);
      for (const campo of CAMPOS_FINANCEIROS) assert.doesNotMatch(JSON.stringify(resposta.payload), new RegExp(campo), `${papel}: ${campo}`);
    }
  }
});

// ============================================================================
// LOTE 3 — R38A-P2-04
// ============================================================================

async function assertManagerAccess(baseUrl, session, label) {
  const esperado = {
    'GET /api/admin/overview': () => fetch(`${baseUrl}/api/admin/overview`, { headers: session.headers }),
    'POST /api/auth/register': () => postJson(`${baseUrl}/api/auth/register`, {
      username: `novo.${label}`, displayName: 'Pessoa Nova Teste', email: `novo.${label}@example.test`, password: MEMBER_PASSWORD, officeRoleId: 'associate'
    }, session.headers)
  };
  for (const [rota, chamar] of Object.entries(esperado)) {
    const res = await chamar();
    assert.equal(res.status, 200, `${label} em ${rota}: ${(await res.text()).slice(0, 200)}`);
  }
}

test('R38A-P2-04: gestor chega às rotas administrativas por cadastro, convite e conta já existente', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r38b-gestor-'));
  const env = { AUTH_SESSION_SECRET: randomBytes(48).toString('base64url'), AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const start = () => startTestServer({ dataDirectory, preserveDataDirectory: true, env });
  const securityFile = path.join(dataDirectory, 'security.json');
  const readUsers = async () => JSON.parse(await readFile(securityFile, 'utf8')).users;
  const roleOf = async username => (await readUsers()).find(user => user.username === username)?.role;
  let server = await start();
  try {
    const master = await setupMaster(server.baseUrl);

    // Cadastro pela tela.
    const manager = await createMember(server.baseUrl, master, 'gestora.cadastro', 'office_manager');
    assert.equal(await roleOf('gestora.cadastro'), 'admin');
    await assertManagerAccess(server.baseUrl, manager, 'cadastro');
    const associate = await createMember(server.baseUrl, master, 'associada.lote3', 'associate');
    assert.equal(await roleOf('associada.lote3'), 'collaborator');
    assert.equal((await fetch(`${server.baseUrl}/api/admin/overview`, { headers: associate.headers })).status, 403);

    // Convite: a conta entra direto como ativa, com verificação em duas etapas. Esta edição
    // não expõe rota de convite, então o aceite usa a autoridade de contas com o servidor parado.
    await server.stop();
    const security = new SecurityManager({
      dataDirectory, sessionSecret: env.AUTH_SESSION_SECRET, encryptionKey: env.AUTH_ENCRYPTION_KEY, secureCookies: false
    });
    await security.init();
    const { inviteToken } = await security.createTeamInvitation({
      displayName: 'Gestora Convidada Teste', email: 'gestora.convite@example.test', officeRoleId: 'office_manager'
    });
    const aceite = await security.acceptTeamInvitation({ inviteToken, username: 'gestora.convite', password: MEMBER_PASSWORD });
    const segredo = security.decrypt(security.state.pendingRegistrations.at(-1).encryptedTotp);
    const conclusao = await security.verifyRegisteredUser({ setupToken: aceite.setupToken, code: await freshTotp(segredo) });
    assert.equal(conclusao.status, 'active');
    assert.equal(await roleOf('gestora.convite'), 'admin');
    server = await start();
    const res = await postJson(`${server.baseUrl}/api/auth/login`, {
      username: 'gestora.convite', password: MEMBER_PASSWORD, code: await freshTotp(segredo)
    });
    const logada = await res.json();
    assert.equal(res.status, 200, JSON.stringify(logada));
    await assertManagerAccess(server.baseUrl, sessionFrom(res, logada), 'convite');

    // Conta gravada pela versão anterior: a carga corrige e a segunda carga não muda nada.
    await server.stop();
    const legado = JSON.parse(await readFile(securityFile, 'utf8'));
    for (const user of legado.users) if (user.username.startsWith('gestora.')) user.role = 'collaborator';
    await writeFile(securityFile, JSON.stringify(legado));
    server = await start();
    assert.equal(await roleOf('gestora.cadastro'), 'admin');
    assert.equal(await roleOf('gestora.convite'), 'admin');
    assert.equal(await roleOf('associada.lote3'), 'collaborator');
    assert.equal(await roleOf('titular.r38'), 'master_admin');
    await assertManagerAccess(server.baseUrl, await login(server.baseUrl, 'gestora.cadastro'), 'existente');
  } finally {
    await server.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('R38A-P2-04: correção na carga é idempotente, respeita permissão avulsa e não rebaixa ninguém', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r38b-carga-'));
  const options = { dataDirectory, sessionSecret: randomBytes(32).toString('base64url'), encryptionKey: randomBytes(32).toString('base64'), secureCookies: false };
  try {
    const conta = (username, extra) => ({ id: `usr-${username}`, username, displayName: `Pessoa ${username}`, email: `${username}@example.test`, status: 'active', permissionOverrides: [], ...extra });
    await writeFile(path.join(dataDirectory, 'security.json'), JSON.stringify({
      configured: true,
      username: 'titular',
      users: [
        conta('titular', { role: 'master_admin', officeRoleId: 'office_principal' }),
        conta('gestora', { role: 'collaborator', officeRoleId: 'office_manager' }),
        conta('avulsa', { role: 'collaborator', officeRoleId: 'operations', permissionOverrides: ['office.manage'] }),
        conta('legada', { role: 'admin', officeRoleId: 'associate' }),
        conta('inativa', { role: 'collaborator', officeRoleId: 'office_manager', status: 'inactive' }),
        conta('estagio', { role: 'collaborator', officeRoleId: 'intern' })
      ]
    }));
    const papeis = manager => Object.fromEntries(manager.state.users.map(user => [user.username, `${user.role}/${user.status}`]));
    const primeira = new SecurityManager(options);
    await primeira.init();
    const esperado = {
      titular: 'master_admin/active', gestora: 'admin/active', avulsa: 'admin/active',
      legada: 'admin/active', inativa: 'admin/inactive', estagio: 'collaborator/active'
    };
    assert.deepEqual(papeis(primeira), esperado);
    assert.deepEqual(primeira.hydrateOfficeAccess(), { changed: false });
    const gravado = await readFile(path.join(dataDirectory, 'security.json'), 'utf8');
    const segunda = new SecurityManager(options);
    await segunda.init();
    assert.deepEqual(papeis(segunda), esperado);
    assert.equal(await readFile(path.join(dataDirectory, 'security.json'), 'utf8'), gravado, 'a segunda carga não regrava o arquivo');

    // Administrar o escritório não é herdar a titularidade: sem promoção feita por alguém, o
    // titular continua sem poder se excluir. `legada` já era administradora e sai do cenário.
    segunda.state.users = segunda.state.users.filter(user => user.username !== 'legada');
    await assert.rejects(segunda.deleteCurrentUserAccount('titular'), error => error.statusCode === 409);
    assert.equal(papeis(segunda).titular, 'master_admin/active');
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// LOTE 4 — R38A-P2-05: cálculo salvo não injeta HTML na tela
// ---------------------------------------------------------------------------

const INJECAO = '1<a class="x-inj" href="https://externo.example.test/entrar">Sessão expirada</a>';
const escapeHtmlTeste = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const moedaTeste = value => `R$ ${Number(value).toFixed(2)}`;
const serieTeste = () => ['2024-01', '2024-02', '2024-03', '2024-04'].map(period => ({ period, value: parseDec('0.50') }));

function resultadosReais() {
  const correcao = buildCorrecaoCalculation({ valor: '1000.00', dataInicial: '2024-01-01', dataFinal: '2024-04-01', serie: 'IPCA', proRata: true, expurgarDeflacao: false }, { seriesRows: serieTeste });
  const amortizacao = buildAmortizacaoCalculation({ sistema: 'COMPARATIVO', valorBem: '1000.00', taxaJuros: '1.00', periodicidadeTaxa: 'mensal', prazoMeses: 3 });
  const sfh = buildSfhCalculation({ sistema: 'SACRE', valorImovel: '120000.00', valorFinanciado: '100000.00', taxaJurosAnualNominalPct: '12.00', trMensalPct: '0.50', prazoAnos: 1, usarArredondamentoBancario: true });
  const tvm = buildJurosTvmCalculation({ ratePct: '1', basis: 'mes', tvm: { solveFor: 'pmt', capitalizacao: 'composto', timing: 'vencido', pv: '1000', fv: '0', ratePct: '1', nper: '3' } });
  const reajuste = buildReajusteCalculation({ valorInicial: '1000.00', competenciaInicio: '2024-01', competenciaFim: '2024-04', periodicidadeMeses: 2, serie: 'IPCA', congelarDeflacao: true }, { seriesRows: serieTeste });
  const judicial = buildCivelCalculation({
    atualizacaoAte: '2024-04-30', correcao: { tipo: 'sem' }, juros: { tipo: 'percentual-fixo', percentual: '0.5' },
    jurosCompensatorios: { percentual: '0.5', incidirMoratoriosSobreCompensatorios: true },
    multaContratual: { percentual: '2', base: 'debitos-atualizados' }, art523: 'multa_e_honorarios_10', custasFinais: '10.00',
    itens: [{ id: 'item-1', especie: 'debito', descricao: 'Título', data: '2024-01-31', valor: '1000.00' }]
  });
  const trabalhista = buildTrabalhistaCalculation({ salario: '3000.00', admissao: '2024-03-10', desligamento: '2026-04-15', tipoDesligamento: 'sem_justa_causa', diasTrabalhados: 15, aviso: 'indenizado', feriasVencidas: 1, saldoFgts: '1000.00' });
  const competencias = ['01', '02', '03', '04', '05', '06'].map(mes => ({ competencia: `2004-${mes}`, salario: '2000.00' }));
  const previdenciario = buildPrevidenciarioCalculation({ sexo: 'feminino', corrigirSalarios: true, referenciaCorrecao: '2025-02', dataNascimento: '1965-05-10', dataReferencia: '2025-02-28', competencias });
  return { civel: { correcao, amortizacao, sfh, tvm, reajuste, judicial }, trabalhista: { trabalhista }, previdenciario: { previdenciario } };
}

/** Caminhos de todos os valores finais do objeto, inclusive nulos. */
function folhas(value, base = []) {
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, child]) => folhas(child, [...base, key]));
  return [base];
}

function comValor(value, caminho, novo) {
  const copia = structuredClone(value);
  let alvo = copia;
  for (const key of caminho.slice(0, -1)) alvo = alvo[key];
  alvo[caminho.at(-1)] = novo;
  return copia;
}

test('R38A-P2-05: texto em qualquer campo do resultado aparece como texto, sem criar elemento', () => {
  let conferidos = 0;
  let exibidos = 0;
  const conferir = (html, onde) => {
    assert.ok(!html.includes('<a class="x-inj"'), `${onde} criou um elemento na tela`);
    conferidos += 1;
    if (html.includes('&lt;a class=')) exibidos += 1;
  };
  for (const [aba, casos] of Object.entries(resultadosReais())) {
    for (const [nome, resultado] of Object.entries(casos)) {
      const render = result => renderCalculationsWorkspace({ aba, resultAba: aba, etapa: 'resultado', result, escapeHtml: escapeHtmlTeste, formatCurrency: moedaTeste });
      assert.match(render(resultado), /<h3>(?:Resumo|Equivalência)/, `${nome} deve ser exibido`);
      for (const caminho of folhas(resultado)) conferir(render(comValor(resultado, caminho, INJECAO)), `${nome}: ${caminho.join('.')}`);
    }
  }
  // Os blocos que acompanham o resultado previdenciário seguem a mesma regra.
  const acompanhamentos = {
    tempo: { resultado: {
      tempo: calcularTempoContribuicao({ dataReferencia: '2026-01-31', vinculos: [
        { inicio: '2015-01-01', fim: '2024-12-31', empresa: 'Empresa Teste' },
        { inicio: '2024-06-01', fim: '2025-03-31', tipo: 'contribuinte_individual' }
      ] }),
      qualidade: calcularPeriodoGraca({ ultimaContribuicao: '2025-06-15', contribuicoesMeses: 130, dataReferencia: '2026-01-31' })
    } },
    complementar: { resultado: { pcd: {
      elegivel: false, tempoMinimoMeses: 300, carenciaMinimaMeses: 180, rmi: '1000.00', avisos: ['Aviso'],
      requisitos: [{ requisito: 'Tempo', cumprido: false, faltamMeses: 10, atualMeses: 290, minimoMeses: 300 }]
    } } }
  };
  const { previdenciario } = resultadosReais().previdenciario;
  for (const [chave, estado] of Object.entries(acompanhamentos)) {
    for (const caminho of folhas(estado)) {
      conferir(renderCalculationsWorkspace({
        aba: 'previdenciario', resultAba: 'previdenciario', etapa: 'resultado', result: previdenciario,
        [chave]: comValor(estado, caminho, INJECAO), escapeHtml: escapeHtmlTeste, formatCurrency: moedaTeste
      }), `${chave}: ${caminho.join('.')}`);
    }
  }
  assert.ok(conferidos > 300, `cobertura de campos: ${conferidos}`);
  assert.ok(exibidos > 150, `campos que chegam à tela como texto: ${exibidos}`);
});

const CAMPOS_NUMERICOS = [
  ['correcao', ['diasCorridos']], ['correcao', ['passos', 0, 'diasCobertos']], ['correcao', ['passos', 0, 'diasNoMes']],
  ['amortizacao', ['cronograma', 0, 'parcela']],
  ['sfh', ['prazoMeses']], ['sfh', ['cronograma', 0, 'mes']], ['sfh', ['cronograma', 0, 'anoContrato']],
  ['reajuste', ['ciclos', 0, 'ciclo']],
  ['judicial', ['memoria', 0, 'meses', 0, 'dias']], ['judicial', ['memoria', 0, 'meses', 0, 'diasNoMes']]
];

test('R38A-P2-05: gravação exige número nos campos numéricos e aceita todo resultado real', () => {
  const casos = resultadosReais();
  const registro = (tipo, resultado) => ({ id: 'calc-r38', tipo, entrada: {}, resultado });
  for (const [tipo, resultados] of Object.entries(casos)) {
    for (const [nome, resultado] of Object.entries(resultados)) assert.equal(validateCalculationRecord(registro(tipo, resultado)), true, nome);
  }
  for (const [nome, caminho] of CAMPOS_NUMERICOS) {
    const original = caminho.reduce((alvo, key) => alvo?.[key], casos.civel[nome]);
    assert.equal(typeof original, 'number', `${nome}.${caminho.join('.')} vem do motor como número`);
    for (const invalido of [INJECAO, 'doze', '', {}, [], true, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => validateCalculationRecord(registro('civel', comValor(casos.civel[nome], caminho, invalido))), CalculationRecordError, `${caminho.join('.')} = ${String(invalido)}`);
    }
    // Registro antigo com número em texto ou campo ausente continua válido.
    for (const valido of [String(original), null, undefined]) {
      assert.equal(validateCalculationRecord(registro('civel', comValor(casos.civel[nome], caminho, valido))), true);
    }
  }
});

test('R38A-P2-05: servidor recusa o cálculo adulterado; acervo antigo abre com o registro separado', async () => {
  const { amortizacao } = resultadosReais().civel;
  const registro = { id: 'calc-r38', tipo: 'civel', titulo: 'PRICE', entrada: {}, resultado: amortizacao };
  const adulterado = { ...registro, id: 'calc-r38-adulterado', resultado: comValor(amortizacao, ['cronograma', 0, 'parcela'], INJECAO) };

  // Acervo gravado antes da correção: só o registro adulterado sai, e a segunda abertura não muda nada.
  const aberto = runStateMigrations({ schemaVersion: CURRENT_SCHEMA_VERSION, calculations: [adulterado, registro] }, 'teste');
  assert.deepEqual(aberto.state.calculations.map(item => item.id), ['calc-r38']);
  assert.equal(aberto.isolatedRecords.length, 1);
  const reaberto = runStateMigrations(structuredClone(aberto.state), 'teste');
  assert.deepEqual(reaberto.state.calculations, aberto.state.calculations);
  assert.equal(reaberto.isolatedRecords.length, 0);

  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    const estagio = await createMember(server.baseUrl, master, 'estagio.calculo', 'intern');
    const antes = await readState(server.baseUrl, estagio);
    const recusado = await postJson(`${server.baseUrl}/api/state`, { state: { ...antes.state, calculations: [adulterado] }, revision: antes.revision }, estagio.headers);
    assert.ok(recusado.status >= 400 && recusado.status < 500, `HTTP ${recusado.status}: ${await recusado.clone().text()}`);
    assert.ok(!JSON.stringify((await readState(server.baseUrl, master)).state).includes('x-inj'));
    await writeState(server.baseUrl, estagio, { calculations: [registro] });
    assert.equal((await readState(server.baseUrl, master)).state.calculations.length, 1);
  } finally {
    await server.stop();
  }
});
