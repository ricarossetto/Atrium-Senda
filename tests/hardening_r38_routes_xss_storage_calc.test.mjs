/**
 * Rodada 38B — Regressão dos 14 achados da auditoria R38A:
 * matriz de rotas HTTP, frontend (HTML, armazenamento, timers) e fuzz das calculadoras.
 * Rodada 38B-R2 — achados R38C-F-01 a F-04 e observações REV38B-OBS-01 a OBS-06.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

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
import { lerLinhaCnis, parseCnisText } from '../lib/calc/cnis.mjs';
import { parseCnisExtrato } from '../lib/calc/cnis-extrato.mjs';
import { avaliarQualidadeTexto } from '../lib/calc/cnis-pdf.mjs';
import { parseCnisPlanilha } from '../lib/calc/cnis-planilha.mjs';
import { createAiClassifierHttpHandler } from '../lib/http/ai-classifier-routes.mjs';
import { handleJudicialRoute } from '../lib/http/judicial-routes.mjs';
import { redactEprocSecrets } from '../lib/judicial/eproc/key-redaction.mjs';
import { canTreatPublications, filterShadowRestrictedState } from '../lib/office/access-control.mjs';
import { CURRENT_SCHEMA_VERSION, runStateMigrations } from '../lib/state-migrations.mjs';
import { MAX_FEEDBACK_ENTRIES, retainFeedbackEntries } from '../lib/feedback-retention.mjs';
import { describesRefusedConfiguration, protectConfiguration } from '../lib/office/configuration-guard.mjs';
import { officeDefaultData } from '../lib/office/office-defaults.mjs';
import { MAX_TASK_CATALOG_SIZE, MAX_TASK_MODEL_ADDITIONS, MAX_TASK_MODEL_INSTRUCTIONS, MAX_TASK_MODEL_TEXT, protectTaskDefinitions } from '../lib/tasks/task-catalog-guard.mjs';
import { createGlobalSearch } from '../js/components/global-search.js';
import { UI_MODE_KEY, createUiMode } from '../js/views/ui-v2/mode.js';
import { sameTaskModelName, taskModelNameKey, visibleTaskModelName } from '../js/core/task-model-name.js';
import { DELETE_CONFIRMATION_DELAY_MS, LIST_SETTLE_DELAY_MS, configurationChangeRefused, createConfigurationFeature } from '../js/features/configuration.js';
import { createCalculationsFeature } from '../js/features/calculations.js';
import { createModal } from '../js/components/modal.js';
import { createReauthRunner } from '../js/core/reauth.js';
import { createGoogleCalendarFeature } from '../js/features/google-calendar.js';
import { createTasksFeature } from '../js/features/tasks.js';
import { renderCalculationsWorkspace, renderLc142Workspace } from '../js/views/ui-v2/calculations-presenter.js';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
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

/** Repete a medida, até três vezes, só quando ela passa do limite: um pico de carga da máquina não reprova, e a leitura lenta passa do limite nas três. */
function menorDeTres(run) {
  let ms = Infinity;
  for (let i = 0; i < 3 && ms >= MAX_BLOCK_MS; i += 1) ms = Math.min(ms, elapsed(run));
  return ms;
}

// ============================================================================
// LOTE 1 — R38A-P1-01, R38A-P1-02 e R38A-P2-07
// ============================================================================

const fill = (piece, size) => piece.repeat(Math.ceil(size / piece.length)).slice(0, size);

test('R38A-P1-01: importar HTM tem custo linear nas entradas adversas do relatório e no teto de tamanho', () => {
  for (const piece of ['<script', '<script>', '<tr>', '<title>', '<style>', '<svg>', '<!--', '<', '</', '<a "', '<a b="', '<a ', '<table><tr><td>', '<tr><td>1', '&#x', '<p style="color:rgb(1)">']) {
    for (const size of [160_000, MAX_HTM_CARACTERES]) {
      const ms = menorDeTres(() => auditLegacyHtmSheet(fill(piece, size)));
      assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(piece)} com ${size} caracteres levou ${Math.round(ms)} ms`);
    }
  }
  const digitos = menorDeTres(() => auditLegacyHtmSheet(`<table><tr><td>01/01/2024</td><td>x</td><td>${'1'.repeat(400_000)}</td></tr></table>`));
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
      const ms = menorDeTres(() => parse(texto));
      assert.ok(ms < MAX_BLOCK_MS, `${parse.name} com ${rotulo} levou ${Math.round(ms)} ms`);
    }
  }
  const qualidade = menorDeTres(() => avaliarQualidadeTexto('111.'.repeat(100_000)));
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
      ['/api/calc/cnis/parse', { content: '1'.repeat(400_000), texto: '1'.repeat(400_000) }, 400],
      // REV38B-R2-BLK-01: competência seguida só de espaços ou tabulações, 195 e 395 linhas.
      ...['/api/calc/cnis/parse', '/api/calc/cnis/importar'].flatMap(rota =>
        [[' ', 195], ['\t', 195], [' ', 395], ['\t', 395]].map(([vazio, linhas]) => [rota, { texto: linhasVazias(vazio, linhas) }, 200]))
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

test('R38C-F-02: "Salvo em" e as datas da LC 142 saem no fuso de quem lê, em pt-BR', () => {
  const fusoAnterior = process.env.TZ;
  const base = { escapeHtml: escapeHtmlTeste, formatCurrency: moedaTeste };
  const salvos = createdAt => renderCalculationsWorkspace({ ...base, salvos: [{ id: 'calc-1', tipo: 'civel', titulo: 'Cálculo teste', createdAt, valor: '10.00' }] });
  try {
    process.env.TZ = 'America/Sao_Paulo';
    assert.match(salvos('2026-12-24T09:00:00.000Z'), /<td>24\/12\/2026,? 06:00<\/td>/);
    assert.match(salvos('2026-12-24T01:30:00.000Z'), /<td>23\/12\/2026,? 22:30<\/td>/, 'a virada do dia também acompanha o fuso');
    assert.match(salvos('2026-12-24'), /<td>24\/12\/2026<\/td>/, 'data sem horário não muda de dia');
    for (const invalido of [undefined, null, '', 'ontem', 42n]) assert.match(salvos(invalido), /<td>—<\/td>/);
    const lc142 = renderLc142Workspace({ ...base, etapa: 'hipoteses', hipoteses: [{ id: 'h1', titulo: 'Hipótese teste', atualizadoEm: '2026-12-24T09:00:00.000Z' }] });
    assert.match(lc142, /Atualizada em<\/dt><dd>24\/12\/2026,? 06:00</);
    const relatorios = renderLc142Workspace({
      ...base, etapa: 'relatorios', cenarioCalculado: { calculadoEm: '2026-12-24T09:00:00.000Z', resumo: { grau: 'leve' } },
      relatorio: { tipo: 'detailed', preview: { tipo: 'detailed', calculadoEm: '2026-12-24T09:00:00.000Z' } }
    });
    assert.equal(relatorios.match(/Calculado em<\/dt><dd>24\/12\/2026,? 06:00</g)?.length, 2);
  } finally {
    if (fusoAnterior === undefined) delete process.env.TZ; else process.env.TZ = fusoAnterior;
  }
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

// ---------------------------------------------------------------------------
// LOTE 5 — R38A-P2-06 e R38A-P3-05: fim da sessão no navegador
// ---------------------------------------------------------------------------

const lerFonte = nome => readFile(new URL(`../${nome}`, import.meta.url), 'utf8');

/** Página mínima com os módulos reais de autenticação, tarefas e Google Agenda. */
async function abrirPagina({ responder = () => ({ ok: true }) } = {}) {
  const usuario = { id: 'usr-teste', username: 'advogada.teste', displayName: 'Advogada Teste', role: 'collaborator', workspaceId: 'ws-teste' };
  const relogio = { agora: Date.parse('2026-12-24T12:00:00.000Z') };
  const intervalos = new Map();
  const esperas = new Map();
  const avisos = [];
  const chamadas = [];
  const elementos = new Map();
  const rolagens = [];
  const elemento = id => {
    const classes = new Set(id === 'appShell' ? ['hidden'] : []);
    return {
      id, value: '', textContent: '', innerHTML: '', className: '', dataset: {}, style: {}, disabled: false,
      elements: new Proxy({}, { get: (campos, nome) => (typeof nome === 'string' ? campos[nome] ||= elemento(nome) : undefined) }),
      classList: { add: (...n) => n.forEach(c => classes.add(c)), remove: (...n) => n.forEach(c => classes.delete(c)), contains: c => classes.has(c), toggle: (c, on = !classes.has(c)) => { if (on) classes.add(c); else classes.delete(c); return on; } },
      addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null, replaceChildren() {}, append() {}, appendChild() {},
      focus() {}, reset() {}, setCustomValidity() {}, scrollIntoView(opcoes) { rolagens.push({ id, ...opcoes }); }, closest: () => null, querySelector: () => null, querySelectorAll: () => []
    };
  };
  const byId = id => { if (!elementos.has(id)) elementos.set(id, elemento(id)); return elementos.get(id); };
  const alvo = new EventTarget();
  const janela = {
    document: {
      readyState: 'loading', documentElement: elemento('html'), body: elemento('body'), hidden: false,
      getElementById: byId, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: elemento
    },
    addEventListener: alvo.addEventListener.bind(alvo), removeEventListener: alvo.removeEventListener.bind(alvo), dispatchEvent: alvo.dispatchEvent.bind(alvo),
    CustomEvent, URL, URLSearchParams, Headers, Response, FormData, console, structuredClone,
    location: { href: 'http://localhost/', search: '', hash: '', pathname: '/', reload() {} },
    history: { replaceState() {}, pushState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: {},
    setInterval: (run, ms) => { const id = intervalos.size + esperas.size + 1000 + Math.random(); intervalos.set(id, { run, ms }); return id; },
    clearInterval: id => intervalos.delete(id),
    setTimeout: (run, ms) => { const id = esperas.size + Math.random(); esperas.set(id, { run, ms }); return id; },
    clearTimeout: id => esperas.delete(id),
    fetch: async (url, options = {}) => {
      chamadas.push({ url: String(url), method: options.method || 'GET' });
      const custom = await responder(String(url), options);
      if (custom instanceof Response) return custom;
      const corpo = String(url).endsWith('/api/auth/status')
        ? { configured: true, authenticated: true, csrfToken: 'csrf-teste', user: usuario, workspace: { id: 'ws-teste', name: 'Escritório Teste' } }
        : custom;
      return new Response(JSON.stringify(corpo), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  };
  janela.window = janela;
  vm.createContext(janela);
  vm.runInContext(await lerFonte('js/auth.js'), janela);

  // Estado do escritório com gravação pelo mesmo caminho de rede (401 encerra a sessão).
  const gravados = [];
  const Store = {
    stateStatus: 'READY',
    state: { tasks: [{ id: 'tarefa-1', title: 'Minuta teste', status: 'triagem', timeLogs: [] }], configuration: {}, audit: [], settings: {} },
    persistedFingerprint: null,
    persistenceFingerprint() { return JSON.stringify(this.state); },
    audit(action, detail) { this.state.audit.push({ action, detail }); },
    save() {},
    async flush() {
      const enviado = this.persistenceFingerprint();
      if (enviado === this.persistedFingerprint) return true;
      const resposta = await janela.AtriumAuth.secureFetch('/api/state', { method: 'POST', body: enviado });
      if (!resposta.ok) return false;
      gravados.push(JSON.parse(enviado));
      this.persistedFingerprint = enviado;
      return true;
    },
    clearSession() { this.stateStatus = null; this.state = { tasks: [], configuration: {}, audit: [], settings: {} }; this.persistedFingerprint = null; }
  };
  Store.persistedFingerprint = Store.persistenceFingerprint();
  // `avisos` guarda tudo o que foi anunciado; `avisosNaTela`, o que continua visível.
  const avisosNaTela = [];
  const showToast = (mensagem, tipo) => { avisos.push({ mensagem, tipo }); avisosNaTela.push({ mensagem, tipo }); };
  const tarefas = createTasksFeature({
    store: Store, documentRef: janela.document, windowRef: janela, navigatorRef: {}, escapeHtml: String, formatDate: String,
    formatMinutes: String, totalTimeMinutes: () => 0, daysUntil: () => 0, decodeHtmlEntities: String, initials: String,
    isTerminalStatus: () => false, getCurrentUserName: () => janela.AtriumAuth.currentUser?.displayName, showToast, now: () => relogio.agora
  });
  tarefas.renderKanban = () => {};
  const agenda = createGoogleCalendarFeature({ documentRef: janela.document, windowRef: janela, secureFetch: (...args) => janela.AtriumAuth.secureFetch(...args), showToast });
  janela.KellerCentral = { App: { stopTimeSheet: opcoes => tarefas.stopTimeSheet(opcoes) }, Store };

  // A limpeza de sessão e os dois ouvintes são os do próprio portal, não uma cópia.
  const portal = await lerFonte('js/portal.js');
  const inicio = portal.indexOf('  const clearClientSession = ');
  const fim = portal.indexOf("getSystemStatusComponent().setState('reauth'", inicio);
  assert.ok(inicio > 0 && fim > inicio, 'limpeza de sessão localizada no portal');
  const trecho = `${portal.slice(inicio, fim)}});`;
  const nada = () => {};
  new Function('window', 'App', 'Store', 'getTasksFeature', 'getGoogleCalendarFeature', 'clearCompletionNotifications', 'resetOfficeDirectoryCache',
    'resetTaskTriageForTests', 'resetProcessTriageForTests', 'documentsFeature', 'assistantFeature', 'getOfficeIdentityFeature', 'scrubAppShellDom', 'Toast',
    `let sessionCleared = false; let fieldTeamMembersAt = 0;\n${trecho}`)(
    janela, { stopSyncProgressPolling: nada, closeModal: nada }, Store, () => tarefas, () => agenda, nada, nada, nada, nada, null, null, () => ({ close: nada }), nada, { clear: () => { avisosNaTela.length = 0; } }
  );

  await janela.AtriumAuth.init();
  assert.equal(janela.AtriumAuth.currentUser?.username, 'advogada.teste', 'sessão sintética aberta');
  chamadas.length = 0;
  return { janela, Store, tarefas, agenda, relogio, intervalos, esperas, avisos, avisosNaTela, rolagens, chamadas, gravados, auth: janela.AtriumAuth, avisoLogin: () => byId('authFeedback').textContent };
}

const MINUTO = 60_000;

test('R38A-P2-06: logout voluntário grava o cronômetro antes de limpar o estado', async () => {
  const pagina = await abrirPagina();
  pagina.tarefas.startTimeSheet('tarefa-1');
  pagina.avisos.length = 0;
  pagina.relogio.agora += 45 * MINUTO;
  await pagina.auth.logout();

  assert.equal(pagina.gravados.length, 1);
  const [log] = pagina.gravados[0].tasks[0].timeLogs;
  assert.equal(log.minutes, 45);
  assert.equal(log.author, 'Advogada Teste');
  assert.equal(pagina.gravados[0].tasks[0].timeSpentMinutes, 45);
  const ordem = pagina.chamadas.map(chamada => chamada.url);
  assert.ok(ordem.indexOf('/api/state') < ordem.indexOf('/api/auth/logout'), `gravação antes do encerramento: ${ordem}`);
  assert.deepEqual(pagina.avisos, [{ mensagem: 'TimeSheet: 45 min adicionados à tarefa.', tipo: 'success' }]);
  assert.equal(pagina.tarefas.activeTimeSheetTaskId, null);
  assert.equal(pagina.intervalos.size, 0, 'nenhum cronômetro continua');
  assert.deepEqual(pagina.Store.state.tasks, [], 'o estado foi limpo');
  assert.equal(pagina.avisoLogin(), 'Sessão encerrada com segurança.');
});

test('R38A-P2-06: logout com gravação recusada não anuncia sucesso e informa o tempo perdido', async () => {
  const pagina = await abrirPagina({ responder: url => (url === '/api/state' ? new Response('{}', { status: 500 }) : { ok: true }) });
  pagina.tarefas.startTimeSheet('tarefa-1');
  pagina.avisos.length = 0;
  pagina.relogio.agora += 45 * MINUTO;
  await pagina.auth.logout();
  assert.equal(pagina.avisos.some(aviso => aviso.tipo === 'success'), false);
  assert.equal(pagina.avisoLogin(), 'Sessão encerrada. O tempo do cronômetro (45 min) não foi salvo. Anote e lance na tarefa depois de entrar.');
  assert.equal(pagina.intervalos.size, 0);
});

test('R38A-P2-06: sessão expirada ou encerrada em outra aba avisa que o tempo não foi salvo', async () => {
  const cenarios = {
    'qualquer requisição recebe 401': async pagina => { await pagina.auth.secureFetch('/api/qualquer'); },
    'o próprio envio do tempo recebe 401': async pagina => { await pagina.tarefas.stopTimeSheet(); },
    'logout com a sessão já vencida': async pagina => { await pagina.auth.logout(); }
  };
  for (const [nome, encerrar] of Object.entries(cenarios)) {
    const pagina = await abrirPagina({ responder: url => (url === '/api/auth/status' ? {} : new Response('{}', { status: 401 })) });
    pagina.tarefas.startTimeSheet('tarefa-1');
    pagina.avisos.length = 0;
    pagina.relogio.agora += 45 * MINUTO;
    await encerrar(pagina);
    assert.match(pagina.avisoLogin(), /^Sessão (?:expirada|encerrada)\. O tempo do cronômetro \(45 min\) não foi salvo\./, nome);
    assert.deepEqual(pagina.avisos, [], `${nome}: nenhum aviso de sucesso`);
    assert.equal(pagina.gravados.length, 0);
    assert.equal(pagina.intervalos.size, 0, nome);
  }

  const outraAba = await abrirPagina();
  outraAba.tarefas.startTimeSheet('tarefa-1');
  outraAba.relogio.agora += 12 * MINUTO;
  outraAba.janela.dispatchEvent(Object.assign(new Event('storage'), { key: 'atrium:auth-event', newValue: JSON.stringify({ type: 'logout', source: 'outra-aba', nonce: 'n1' }) }));
  assert.equal(outraAba.avisoLogin(), 'Sessão encerrada em outra aba. O tempo do cronômetro (12 min) não foi salvo. Anote e lance na tarefa depois de entrar.');

  const semCronometro = await abrirPagina({ responder: url => (url === '/api/auth/status' ? {} : new Response('{}', { status: 401 })) });
  await semCronometro.auth.secureFetch('/api/qualquer');
  assert.doesNotMatch(semCronometro.avisoLogin(), /cronômetro/, 'sem cronômetro não há aviso de perda');
});

test('R38A-P2-06: sucesso só depois da gravação; tarefa ausente e falha são declaradas', async () => {
  let liberar;
  const pagina = await abrirPagina({ responder: url => (url === '/api/state' ? new Promise(resolve => { liberar = () => resolve({ ok: true }); }) : { ok: true }) });
  pagina.tarefas.startTimeSheet('tarefa-1');
  pagina.avisos.length = 0;
  pagina.relogio.agora += 5 * MINUTO;
  const parada = pagina.tarefas.stopTimeSheet();
  assert.equal(pagina.intervalos.size, 0, 'o relógio para na hora');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pagina.avisos, [], 'nada é anunciado enquanto o servidor não responde');
  liberar();
  assert.deepEqual(await parada, { minutes: 5, saved: true, recorded: true });
  assert.equal(pagina.avisos.at(-1).tipo, 'success');

  // Prova original da auditoria: a tarefa não existe mais no estado.
  pagina.tarefas.startTimeSheet('tarefa-1');
  pagina.avisos.length = 0;
  pagina.relogio.agora += 45 * MINUTO;
  pagina.Store.state.tasks = [];
  assert.deepEqual(await pagina.tarefas.stopTimeSheet(), { minutes: 45, saved: false, recorded: false });
  assert.equal(pagina.avisos.length, 1);
  assert.equal(pagina.avisos[0].tipo, 'error');
  assert.match(pagina.avisos[0].mensagem, /45 min\) não foi salvo/);

  // Falha temporária seguida de gravação completa: nada se perdeu e o fim da sessão não alarma.
  let falhar = true;
  const instavel = await abrirPagina({ responder: url => (url === '/api/state' && falhar ? new Response('{}', { status: 503 }) : { ok: true }) });
  instavel.tarefas.startTimeSheet('tarefa-1');
  instavel.avisos.length = 0;
  instavel.relogio.agora += 7 * MINUTO;
  assert.equal((await instavel.tarefas.stopTimeSheet()).saved, false);
  assert.match(instavel.avisos[0].mensagem, /7 min\) ainda não foi salvo/);
  falhar = false;
  assert.equal(await instavel.Store.flush(), true);
  assert.equal(instavel.gravados[0].tasks[0].timeLogs[0].minutes, 7);
  await instavel.auth.logout();
  assert.equal(instavel.avisoLogin(), 'Sessão encerrada com segurança.');
});

test('R38C-F-01: sair com falha de gravação deixa só o aviso da tela de entrada, à vista', async () => {
  const falha = url => (url === '/api/state' ? new Response('{}', { status: 503 }) : { ok: true });
  const pagina = await abrirPagina({ responder: falha });
  pagina.tarefas.startTimeSheet('tarefa-1');
  pagina.avisos.length = 0;
  pagina.relogio.agora += MINUTO;
  await pagina.auth.logout();
  assert.deepEqual(pagina.avisos, [], 'nenhum aviso temporário manda manter a página aberta');
  assert.deepEqual(pagina.avisosNaTela, []);
  assert.equal(pagina.avisoLogin(), 'Sessão encerrada. O tempo do cronômetro (1 min) não foi salvo. Anote e lance na tarefa depois de entrar.');
  assert.deepEqual(pagina.rolagens, [{ id: 'authFeedback', block: 'nearest', behavior: 'auto' }], 'a tela rola até o aviso');

  // Tarefa que não existe mais: quem informa os minutos é a tela de entrada.
  const semTarefa = await abrirPagina();
  semTarefa.tarefas.startTimeSheet('tarefa-1');
  semTarefa.avisos.length = 0;
  semTarefa.relogio.agora += 3 * MINUTO;
  semTarefa.Store.state.tasks = [];
  await semTarefa.auth.logout();
  assert.deepEqual(semTarefa.avisos, []);
  assert.match(semTarefa.avisoLogin(), /\(3 min\) não foi salvo/);

  // Sem cronômetro, a alteração que o servidor recusou também não vira "com segurança".
  const semCronometro = await abrirPagina({ responder: falha });
  semCronometro.Store.state.tasks[0].title = 'Minuta alterada';
  await semCronometro.auth.logout();
  assert.equal(semCronometro.avisoLogin(), 'Sessão encerrada. As últimas alterações não foram salvas no servidor.');
  assert.equal(semCronometro.rolagens.length, 1);
});

test('R38C-F-01, R38D-F-04: fora do logout o aviso continua; o fim da sessão, por qualquer via, limpa os avisos', async () => {
  const pagina = await abrirPagina({ responder: url => (url === '/api/state' ? new Response('{}', { status: 503 }) : { ok: true }) });
  pagina.tarefas.startTimeSheet('tarefa-1');
  pagina.avisosNaTela.length = 0;
  pagina.relogio.agora += 2 * MINUTO;
  await pagina.tarefas.stopTimeSheet();
  assert.equal(pagina.avisosNaTela.length, 1);
  assert.match(pagina.avisosNaTela[0].mensagem, /\(2 min\) ainda não foi salvo no servidor\. Mantenha esta página aberta/);
  pagina.janela.dispatchEvent(Object.assign(new Event('storage'), { key: 'atrium:auth-event', newValue: JSON.stringify({ type: 'logout', source: 'outra-aba', nonce: 'n2' }) }));
  assert.deepEqual(pagina.avisosNaTela, [], 'encerrada em outra aba');
  assert.match(pagina.avisoLogin(), /^Sessão encerrada em outra aba\. .*\(2 min\) não foi salvo/);
  assert.equal(pagina.rolagens.length, 1);

  const expirada = await abrirPagina({ responder: url => (url === '/api/auth/status' ? {} : new Response('{}', { status: 401 })) });
  expirada.tarefas.startTimeSheet('tarefa-1');
  assert.equal(expirada.avisosNaTela.length, 1);
  await expirada.auth.secureFetch('/api/qualquer');
  assert.deepEqual(expirada.avisosNaTela, [], 'sessão expirada');
  assert.equal(expirada.rolagens.length, 1);

  const comum = await abrirPagina();
  await comum.auth.logout();
  assert.equal(comum.avisoLogin(), 'Sessão encerrada com segurança.');
  // R38D-F-04: em 1250 × 860 o aviso de sucesso nascia em 941 px, fora da área visível.
  assert.deepEqual(comum.rolagens, [{ id: 'authFeedback', block: 'nearest', behavior: 'auto' }], 'a saída sem perda também mostra o aviso');
  assert.match(comum.janela.document.getElementById('authFeedback').className, /\bsuccess\b/);
  const outraAba = await abrirPagina();
  outraAba.janela.dispatchEvent(Object.assign(new Event('storage'), { key: 'atrium:auth-event', newValue: JSON.stringify({ type: 'logout', source: 'outra-aba', nonce: 'n3' }) }));
  assert.equal(outraAba.avisoLogin(), 'Sessão encerrada em outra aba.');
  assert.equal(outraAba.rolagens.length, 1);

  // O componente real esvazia a região e a aplicação repassa a opção do encerramento.
  const { Toast } = await import('../js/components/toast.js');
  const anterior = globalThis.document;
  let limpou = 0;
  globalThis.document = { getElementById: id => (id === 'toastRegion' ? { replaceChildren: () => { limpou += 1; } } : null) };
  try { Toast.clear(); } finally { if (anterior === undefined) delete globalThis.document; else globalThis.document = anterior; }
  assert.equal(limpou, 1);
  assert.match(await lerFonte('js/portal.js'), /stopTimeSheet\(options\) \{\s*return getTasksFeature\(\)\.stopTimeSheet\(options\);/);
});

test('REV38B-R2-OBS-04: atualização de tela pendente não é anunciada como perda na saída', async () => {
  const perda = 'Sessão encerrada. As últimas alterações não foram salvas no servidor.';
  // `Store` real: o servidor conclui a operação e a busca do estado novo, logo depois, falha.
  const { Store } = await import('../js/core/store.js');
  const oficial = { settings: {}, configuration: {}, tasks: [{ id: 'tarefa-1', title: 'Minuta teste', timeLogs: [] }], intimations: [], processes: [], audit: [] };
  const anteriores = { KellerAuth: globalThis.KellerAuth, dispatchEvent: globalThis.dispatchEvent };
  const cenario = async (alterar = () => {}) => {
    let leituras = 0;
    const pagina = await abrirPagina({
      responder: (url, options) => {
        if (url !== '/api/state') return { ok: true };
        if (options.method === 'POST') return { ok: true, revision: 'rev-2' };
        leituras += 1;
        return leituras === 1 ? { stateStatus: 'READY', state: structuredClone(oficial), revision: 'rev-1' } : new Response('{}', { status: 503 });
      }
    });
    Store.clearSession();
    Store.state = null;
    globalThis.KellerAuth = pagina.auth;
    globalThis.dispatchEvent = () => true;
    assert.equal(await Store.load(), true);
    const operacao = await Store.canonicalMutation(async () => ({ sourceRevision: 'rev-1' }));
    assert.equal(operacao.reason, 'refresh');
    assert.equal(Store.canonicalRefreshPending, true);
    pagina.janela.KellerCentral.Store = Store;
    alterar(Store);
    assert.equal(await Store.flush(), false, 'o envio continua barrado enquanto a tela não é atualizada');
    await pagina.auth.logout();
    return pagina;
  };
  try {
    const semPerda = await cenario();
    assert.equal(semPerda.avisoLogin(), 'Sessão encerrada com segurança.');
    assert.match(semPerda.janela.document.getElementById('authFeedback').className, /^auth-feedback\s+success$/, 'aviso de sucesso, não de perda');
    assert.equal(semPerda.rolagens.length, 1);
    // Com alteração feita nesta tela depois da operação, a perda existe e é dita.
    const comPerda = await cenario(store => { store.state.tasks[0].title = 'Minuta alterada'; });
    assert.equal(comPerda.avisoLogin(), perda);
    assert.equal(comPerda.rolagens.length, 1);
    // Sem estado confirmado para comparar, vale a cautela.
    const semBase = await cenario(store => { store.persistedFingerprint = null; });
    assert.equal(semBase.avisoLogin(), perda);
  } finally {
    for (const [nome, valor] of Object.entries(anteriores)) {
      if (valor === undefined) delete globalThis[nome]; else globalThis[nome] = valor;
    }
    Store.clearSession();
  }

  // O tempo do cronômetro que não pôde ser enviado continua informado.
  const comTempo = await abrirPagina();
  comTempo.Store.flush = async () => false;
  comTempo.tarefas.startTimeSheet('tarefa-1');
  comTempo.relogio.agora += 4 * MINUTO;
  await comTempo.auth.logout();
  assert.match(comTempo.avisoLogin(), /\(4 min\) não foi salvo/);
});

test('R38C-F-04: a etiqueta de tempo do Kanban tem respiro lateral e não estica no celular', async () => {
  const css = await lerFonte('css/views/ui-v2/tasks.css');
  const regra = seletor => css.split(`html[data-ui="v2"] ${seletor} {`)[1]?.split('}')[0] || '';
  const etiqueta = regra('.task-timelog');
  const [, lateral] = /padding: 2px (\d+)px;/.exec(etiqueta) || [];
  assert.ok(Number(lateral) >= 6, `respiro lateral: ${lateral}px`);
  // No celular a linha vira coluna com `stretch`; sem isto a etiqueta ocupa a largura toda.
  assert.match(etiqueta, /align-self: flex-start;/);
  assert.match(regra('.task-timelog.is-empty'), /padding-inline: 0;/, 'o texto sem moldura continua alinhado ao cartão');
});

test('R38A-P3-05: a consulta periódica do Google Agenda para no logout e volta no novo login', async () => {
  const consultas = pagina => pagina.chamadas.filter(chamada => chamada.url === '/api/google-calendar/status').length;
  const pagina = await abrirPagina({ responder: url => (url.includes('google-calendar') ? { connected: true, configured: true, account: 'agenda@example.test' } : { ok: true }) });
  await pagina.agenda.init();
  assert.deepEqual([...pagina.intervalos.values()].map(item => item.ms), [120_000]);
  const [periodica] = pagina.intervalos.values();
  const antes = consultas(pagina);
  periodica.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(consultas(pagina), antes + 1, 'com sessão, a consulta acontece');

  await pagina.auth.logout();
  assert.equal(pagina.intervalos.size, 0, 'o temporizador foi cancelado');
  const depois = consultas(pagina);
  periodica.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(consultas(pagina), depois, 'nem um disparo atrasado consulta depois do logout');

  assert.equal(await pagina.agenda.resumeSession(), true);
  assert.equal(pagina.intervalos.size, 1);
  assert.equal(await pagina.agenda.resumeSession(), false, 'não duplica o temporizador');
  assert.equal(pagina.intervalos.size, 1);
  assert.match(await lerFonte('js/portal.js'), /void getGoogleCalendarFeature\(\)\.resumeSession\(\);/);

  // Logout durante a inicialização: a resposta que chega depois não religa a consulta.
  let responderStatus;
  const lenta = await abrirPagina({ responder: url => (url.includes('google-calendar') ? new Promise(resolve => { responderStatus = () => resolve({ connected: true }); }) : { ok: true }) });
  const inicializacao = lenta.agenda.init();
  await new Promise(resolve => setImmediate(resolve));
  await lenta.auth.logout();
  responderStatus();
  await inicializacao;
  assert.equal(lenta.intervalos.size, 0);
});

// ---------------------------------------------------------------------------
// LOTE 6 — R38A-P3-02, R38A-P3-03 e R38A-P3-04: gravação honesta e catálogo
// ---------------------------------------------------------------------------

const CATALOGO = [{ name: 'Elaborar Petição', points: 10, phase: 'Judicial' }, { name: 'Analisar Decisão', points: 5 }];

test('R38A-P3-02: catálogo aceita só inclusão pura de quem não administra o escritório', () => {
  const novo = { name: 'Modelo da equipe', points: 3 };
  const aceito = protectTaskDefinitions(CATALOGO, [...CATALOGO, novo]);
  assert.deepEqual(aceito, { taskDefinitions: [...CATALOGO, novo], reverted: false });
  assert.deepEqual(protectTaskDefinitions(CATALOGO, structuredClone(CATALOGO)).reverted, false);
  assert.deepEqual(protectTaskDefinitions(undefined, [novo]), { taskDefinitions: [novo], reverted: false }, 'primeiro catálogo');
  const barrados = {
    substituição: [{ name: 'SUBSTITUIDO' }], exclusão: [CATALOGO[0]], vazio: [], ausente: undefined, 'não é lista': { name: 'x' },
    edição: [{ ...CATALOGO[0], points: 999 }, CATALOGO[1]], reordenação: [CATALOGO[1], CATALOGO[0]],
    'edição junto com inclusão': [{ ...CATALOGO[0], name: 'Outro' }, CATALOGO[1], novo],
    'nome repetido': [...CATALOGO, { name: ' ELABORAR peticao ' }], 'sem nome': [...CATALOGO, {}], 'texto solto': [...CATALOGO, 'x'],
    'nome longo': [...CATALOGO, { name: 'x'.repeat(121) }]
  };
  for (const [caso, enviado] of Object.entries(barrados)) {
    assert.deepEqual(protectTaskDefinitions(CATALOGO, enviado), { taskDefinitions: CATALOGO, reverted: true }, caso);
  }
});

test('REV38B-OBS-05: inclusão tem teto por envio e nome visualmente repetido é recusado', () => {
  const modelos = (total, prefixo = 'Modelo') => Array.from({ length: total }, (_, index) => ({ name: `${prefixo} ${index + 1}`, points: 1 }));
  const recusado = { taskDefinitions: CATALOGO, reverted: true };
  assert.equal(protectTaskDefinitions(CATALOGO, [...CATALOGO, ...modelos(MAX_TASK_MODEL_ADDITIONS)]).reverted, false, 'até o teto');
  assert.deepEqual(protectTaskDefinitions(CATALOGO, [...CATALOGO, ...modelos(MAX_TASK_MODEL_ADDITIONS + 1)]), recusado);
  assert.deepEqual(protectTaskDefinitions(CATALOGO, [...CATALOGO, ...modelos(5_000)]), recusado, 'reprodução da revisão');
  const cheio = modelos(MAX_TASK_CATALOG_SIZE);
  assert.equal(protectTaskDefinitions(cheio, [...cheio, { name: 'Mais um' }]).reverted, true, 'envios repetidos também param no teto do catálogo');
  assert.equal(protectTaskDefinitions(cheio, structuredClone(cheio)).reverted, false, 'catálogo grande sem inclusão não é recusado');

  const base = [{ name: 'Conferir prazo' }];
  const disfarces = {
    'espaço de largura zero': 'Conferir\u200b prazo', 'BOM no meio da palavra': 'Confe\ufeffrir prazo', 'juntor': 'Conferir\u200d prazo',
    'hífen condicional': 'Con\u00adferir prazo', 'marca de direção': '\u202aConferir prazo\u202c', 'controle': 'Conferir\u0007 prazo',
    'espaço inseparável': 'Conferir\u00a0prazo', 'espaço dobrado': 'Conferir  prazo', 'tabulação': 'Conferir\tprazo', 'quebra de linha': 'Conferir\nprazo',
    'seletor de variação': 'Conferir\ufe0f prazo', 'preenchedor': 'Conferir\u3164 prazo', 'largura cheia': 'Ｃonferir prazo', 'acento combinado': 'Conferi\u0301r prazo'
  };
  for (const [caso, name] of Object.entries(disfarces)) {
    assert.deepEqual(protectTaskDefinitions(base, [...base, { name }]), { taskDefinitions: base, reverted: true }, caso);
  }
  assert.equal(protectTaskDefinitions(base, [...base, { name: '\u200b\u2060' }]).reverted, true, 'nome só com caracteres invisíveis');
  assert.equal(protectTaskDefinitions(base, [...base, { name: 'Novo' }, { name: 'No\u200bvo' }]).reverted, true, 'repetição dentro do próprio envio');
  for (const name of ['Conferir prazos', 'Conferir prazo 2', 'Análise de 1º grau', 'Réplica (JEC)', '確認']) {
    assert.equal(protectTaskDefinitions(base, [...base, { name }]).reverted, false, `nome legítimo: ${name}`);
  }
  assert.equal(visibleTaskModelName(' Conferir\u200b \u00a0 prazo\n'), 'Conferir prazo');

  // Escritório ainda sem catálogo: o navegador envia o catálogo de fábrica inteiro.
  const seed = officeDefaultData().taskDefinitions;
  assert.ok(seed.length > MAX_TASK_MODEL_ADDITIONS, 'o catálogo de fábrica é maior que o teto por envio');
  assert.equal(protectTaskDefinitions(undefined, [...seed, { name: 'Modelo da equipe' }], { seed }).reverted, false);
  assert.equal(protectTaskDefinitions(undefined, modelos(5_000), { seed }).reverted, true);
  assert.equal(globalThis.OFFICE_DEFAULT_DATA, undefined, 'a leitura dos dados de fábrica não cria variável global');
});

test('REV38B-R2-OBS-05: teto de tamanho vale para todo o modelo e nome disfarçado por caractere raro é recusado', () => {
  const base = [{ name: 'Conferir prazo' }, { name: 'Réplica - JEC' }];
  const recusado = { taskDefinitions: base, reverted: true };
  const incluir = modelo => protectTaskDefinitions(base, [...base, modelo]);

  // Reproduções da revisão: 3 MB em campo extra e um milhão de espaços à esquerda do nome.
  const grandes = {
    'campo extra': { name: 'Novo', extra: 'x'.repeat(3_000_000) }, 'nome com espaços': { name: `${' '.repeat(1_000_000)}Novo` }, 'nome com invisíveis': { name: `Novo${'\u200b'.repeat(200)}` },
    'instruções': { name: 'Novo', instructions: 'x'.repeat(MAX_TASK_MODEL_INSTRUCTIONS + 1) }, 'área': { name: 'Novo', area: 'x'.repeat(MAX_TASK_MODEL_TEXT + 1) },
    'lista dentro do modelo': { name: 'Novo', extra: Array(20_000).fill(1) }, 'nome do campo': { name: 'Novo', ['x'.repeat(20_000)]: 1 },
    'muitos campos': { name: 'Novo', ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`c${i}`, 'x'.repeat(200)])) }, 'nome que não é texto': { name: { toString: 'x' } }
  };
  for (const [caso, modelo] of Object.entries(grandes)) assert.deepEqual(incluir(modelo), recusado, caso);
  const completo = {
    name: 'N'.repeat(120), points: 10, phase: 'Judicial', area: 'Cível', slaDays: 5, priority: 'normal', defaultRole: 'Advogado Titular', requireDocument: 'sim',
    status: 'ativo', difficulty: 'normal', estimatedMinutes: 30, instructions: 'Conferir "autos"\n'.repeat(290)
  };
  assert.ok(completo.instructions.length <= MAX_TASK_MODEL_INSTRUCTIONS);
  assert.equal(incluir(completo).reverted, false, 'formulário completo cabe nos limites');
  // O que já está no catálogo oficial, mesmo grande, não impede uma inclusão comum.
  const antigo = [{ name: 'Modelo antigo', instructions: 'x'.repeat(50_000) }];
  assert.equal(protectTaskDefinitions(antigo, [...antigo, { name: 'Novo' }]).reverted, false);

  const disfarces = {
    'U+2065': 'Conferir\u2065 prazo', 'U+1D159': 'Conferir\u{1d159} prazo', 'uso privado': 'Conferir\ue000 prazo', 'uso privado, plano 15': 'Conferir\u{f0000} prazo', 'uso privado, plano 16': '\u{100000}Conferir prazo',
    'etiqueta': 'Conferir\u{e0041} prazo', 'substituto solto': 'Conferir\ud800 prazo', 'sem caractere atribuído': 'Conferir\u0378 prazo', 'preenchedor khitan': 'Conferir\u{16fe4} prazo', 'hieróglifo vazio': 'Conferir\u{13441} prazo',
    'marcador de objeto': 'Conferir\ufffc prazo', 'separador mongol': 'Conferir\u180b prazo', 'braile vazio': 'Conferir\u2800 prazo',
    'С cirílico': '\u0421onferir prazo', 'о cirílico': 'C\u043enferir praz\u043e', 'omicron grego': 'C\u03bfnferir prazo', 'i sem pingo': 'Confer\u0131r prazo', 'meia-risca': 'Réplica \u2013 JEC', 'sinal de menos': 'Réplica \u2212 JEC'
  };
  for (const [caso, name] of Object.entries(disfarces)) assert.deepEqual(incluir({ name }), recusado, caso);
  // Alfabeto misturado na palavra é recusado mesmo sem par conhecido; só invisíveis raros não formam nome.
  for (const name of ['\u13dfonferir prazos', 'Confer\u0456r pr\u0430zos', '\u{1d159}\ue000\u2065']) assert.deepEqual(incluir({ name }), recusado, JSON.stringify(name));

  for (const name of ['Conferir prazos', 'Conferência de prazo', 'Ação de usucapião', 'Impugnação à contestação', 'Análise de 1º grau', 'Réplica (JEC) — 2ª vara', 'Pós-audiência: ata & mídia', "Cópia d'água 10 µg", 'Contrarrazões / REsp', '確認', 'Возражение']) {
    const aceito = incluir({ name });
    assert.equal(aceito.reverted, false, `nome legítimo: ${name}`);
    assert.equal(aceito.taskDefinitions.at(-1).name, name, 'o nome é gravado como foi escrito');
  }
  assert.notEqual(taskModelNameKey('Réplica JEC'), taskModelNameKey('Réplica JEF'));
  assert.equal(visibleTaskModelName(' Ação\u2065 de\ue000 cobrança – 1º grau\n'), 'Ação de cobrança – 1º grau');

  // Recusar não custa: nem o texto de 3 MB nem o nome de um milhão de espaços é percorrido na comparação.
  const ms = menorDeTres(() => { for (let i = 0; i < 20; i += 1) { incluir(grandes['campo extra']); incluir(grandes['nome com espaços']); } });
  assert.ok(ms < MAX_BLOCK_MS, `${Math.round(ms)} ms`);
});

test('REV38B-R3-OBS-05: letra sozinha de outro alfabeto e versalete não passam por nome novo', () => {
  const base = [{ name: 'Conferir o prazo' }, { name: 'Medir 10 \u00b5g' }];
  const recusado = { taskDefinitions: base, reverted: true };
  const incluir = name => protectTaskDefinitions(base, [...base, { name }]);

  // O "o" sozinho em outros alfabetos: reproduções da revisão e letras fora da tabela de mesmo desenho.
  const letrasO = {
    'armênia': '\u0585', 'armênia maiúscula': '\u0555', 'copta': '\u2c9f', 'copta maiúscula': '\u2c9e', 'lisu': '\ua4f3', 'georgiana': '\u10ff', 'cirílica': '\u043e', 'grega': '\u03bf', 'sigma grego': '\u03c3',
    'versalete': '\u1d0f', 'versalete deitado': '\u1d11', 'fonética': '\u2c7a', 'gótica': '\uab3d', 'mianmar': '\u101d', 'hebraica': '\u05e1', 'árabe': '\u0647', 'tifinague': '\u2d54', 'deseret': '\u{1042c}', 'osage': '\u{104ea}',
    'zero devanágari': '\u0966', 'zero árabe': '\u0665', 'zero tailandês': '\u0e50', 'zero ideográfico': '\u3007', 'coreana': '\u3147', 'malaiala': '\u0d20'
  };
  for (const [caso, letra] of Object.entries(letrasO)) assert.deepEqual(incluir(`Conferir ${letra} prazo`), recusado, caso);
  // Cherokee não tem "o"; as letras de mesmo desenho entram nas outras posições.
  const palavras = {
    'cherokee': 'Conferir o p\u13a1azo', 'cherokee minúscula': 'Conferir o p\uab71azo', 'versalete O': 'C\u1d0fnferir o prazo', 'versalete Z': 'Conferir o pra\u1d22o', 'versalete em toda a palavra': '\u1d04\u1d0f\u0274\ua730\u1d07\u0280\u026a\u0280 o prazo',
    'georgiana na palavra': 'C\u10ffnferir o prazo', 'armênia na palavra': 'C\u0585nferir o prazo', 'nome inteiro em lisu': '\ua4da\ua4f3\ua4e0\ua4dd\ua4f0\ua4e3\ua4f2\ua4e3 \ua4f3 \ua4d1\ua4e3\ua4ee\ua4dc\ua4f3',
    'mi grego': 'Medir 10 \u03bcg', 'unidade com u': 'Medir 10 ug'
  };
  for (const [caso, name] of Object.entries(palavras)) assert.deepEqual(incluir(name), recusado, caso);
  // Letra de outro alfabeto no lugar da latina é recusada mesmo sem outro nome igual no catálogo.
  for (const name of ['Revisar \u0585 contrato', 'Revisar \u0435 assinar', 'Revisar c\u10ffntrato', 'Revisar \u{1042c}\u{1045d} contratos', 'Rever \u3007 contrato']) assert.deepEqual(incluir(name), recusado, JSON.stringify(name));

  const legitimos = [
    'Dosagem 10 \u03bcg', 'Dosagem 20 \u00b5g', 'Laudo: 5 \u03bcmol/L e 3 \u03bcm', '10\u03bcg por dia', 'Fator \u03b2', 'Perícia – partícula \u03b1', 'Procuração (доверенность)', 'Procuração (доверенность в суд)', 'Reunião 確認', 'Tradução עברית', 'Contrato Ελλάδα',
    'Conferir os prazos', 'Petição nº 2 (1ª via)', 'Audiência às 14h30', 'Cópia d\u02bcágua', 'Etapa ① – triagem', 'Honorários: 30% s/ êxito', 'Ação c/c indenização', 'Διαδικασία', 'Հայաստան', 'საქართველო', 'Возражение'
  ];
  for (const name of legitimos) {
    const aceito = incluir(name);
    assert.equal(aceito.reverted, false, `nome legítimo: ${name}`);
    assert.equal(aceito.taskDefinitions.at(-1).name, name, 'o nome é gravado como foi escrito');
  }
  // A lista de fábrica continua sem repetição pela chave nova, e quem inclui pela tela vê a mesma chave.
  const seed = officeDefaultData().taskDefinitions;
  assert.equal(new Set(seed.map(item => taskModelNameKey(item.name))).size, new Set(seed.map(item => item.name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase())).size);
  assert.equal(protectTaskDefinitions([], structuredClone(seed), { seed }).reverted, false);
  assert.equal(taskModelNameKey('C\u1d0fnferir \u0585 pra\u1d22o'), taskModelNameKey('Conferir o prazo'));
});

test('REV38B-R4-OBS-04: palavra que mistura alfabetos e palavra só de letras parecidas não disfarçam o nome', () => {
  const base = [{ name: 'Conferir os prazos' }, { name: 'Conferir o prazo do AR' }];
  const recusado = { taskDefinitions: base, reverted: true };
  const incluir = name => protectTaskDefinitions(base, [...base, { name }]);

  const disfarces = {
    'zero ideográfico e ѕ cirílico': 'Conferir \u3007\u0455 prazos', 'samekh hebraico e ѕ cirílico': 'Conferir \u05e1\u0455 prazos', 'zero tailandês e ѕ cirílico': 'Conferir \u0e50\u0455 prazos',
    'zero árabe e ѕ cirílico': 'Conferir \u0665\u0455 prazos', 'samekh hebraico e s armênio': 'Conferir \u05e1\u054f prazos', 'algarismo e letra tailandeses': 'Conferir \u0e50\u0e23 prazos', 'algarismo e letra devanágaris': 'Conferir \u0966\u093d prazos',
    'letra sozinha e ԁо cirílico': 'Conferir \u3007 prazo \u0501\u043e AR', 'samekh sozinho e ԁо cirílico': 'Conferir \u05e1 prazo \u0501\u043e AR', 'palavra estrangeira de outro alfabeto': 'Conferir \u3007 prazo (договор)',
    'letra sozinha longe da palavra do mesmo alfabeto': 'Revisar \u0435 assinar o договор'
  };
  for (const [caso, name] of Object.entries(disfarces)) assert.deepEqual(incluir(name), recusado, caso);

  // Trecho inteiro em outro alfabeto continua aceito, inclusive com preposição de uma letra e escrita que mistura silabários.
  for (const name of ['Procuração (доверенность в суд)', 'Minuta: договор о поставке', 'Reunião 確認する', 'Contrato サービス契約', 'Contato 김', 'Contrato СССР', 'Ata ٢٠٢٦', 'Tradução עברית', 'Fator β']) {
    assert.equal(incluir(name).reverted, false, `nome legítimo: ${name}`);
  }
});

test('REV38B-R4-OBS-05: caixa não diferencia nome em outro alfabeto e letra sem par latino pode aparecer sozinha', async () => {
  const recusa = (oficial, name) => {
    const base = [{ name: oficial }];
    const resposta = protectTaskDefinitions(base, [...base, { name }]);
    assert.deepEqual(resposta.reverted ? resposta.taskDefinitions : resposta.taskDefinitions.slice(0, 1), base);
    return resposta.reverted;
  };
  for (const [maiusculas, minusculas] of [['ДОГОВОР', 'договор'], ['ΔΙΚΑΣΙΑ', 'δικασια'], ['ΛΟΓΟΣ', 'λογος'], ['ՊԱՅՄԱՆԱԳԻՐ', 'պայմանագիր'], ['Contrato ДОГОВОР', 'CONTRATO договор'], ['Διαδικασία', 'ΔΙΑΔΙΚΑΣΙΑ']]) {
    assert.equal(recusa(maiusculas, minusculas), true, `${minusculas} com ${maiusculas} no catálogo`);
    assert.equal(recusa(minusculas, maiusculas), true, `${maiusculas} com ${minusculas} no catálogo`);
    // As duas grafias no mesmo envio também são repetição.
    assert.equal(protectTaskDefinitions([], [{ name: maiusculas }, { name: minusculas }]).reverted, true);
  }
  // Nenhuma letra dos alfabetos com caixa fica diferente da sua maiúscula.
  const diferentes = [];
  for (let codigo = 0x41; codigo < 0x2_0000; codigo += 1) {
    const letra = String.fromCodePoint(codigo);
    if (!/\p{Ll}/u.test(letra) || !/[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Coptic}\p{Script=Cherokee}]/u.test(letra)) continue;
    const maiuscula = letra.toUpperCase();
    if (maiuscula !== letra && [...maiuscula].length === 1 && maiuscula.toLowerCase() === letra && !sameTaskModelName(`${letra}ж`, `${maiuscula}Ж`)) diferentes.push(letra);
  }
  assert.deepEqual(diferentes, []);
  // Nomes diferentes continuam diferentes.
  for (const [um, outro] of [['договор', 'доверенность'], ['Fator β', 'Fator γ'], ['Contato 李', 'Contato 王'], ['Visto Ш', 'Visto Щ'], ['Vara', 'Nara']]) assert.equal(recusa(um, outro), false, `${um} e ${outro}`);

  const legitimos = [
    'Contato 李', 'Reunião 会', 'Contrato (и)', 'Visto Ш', 'Visto Я', 'β2microglobulina', 'Exame de β2microglobulina sérica', 'α1antitripsina', 'β2-microglobulina', 'Exame TNF-α', '10 Ω', 'Item №5', 'Etapa Ⅱ', 'Desvio σ', '李 (contrato)'
  ];
  for (const name of legitimos) assert.equal(recusa('Conferir o prazo', name), false, `nome legítimo: ${name}`);
  // A folga não reabre os disfarces: letra que lembra uma latina, traço, moldura, algarismo ou letra dentro da palavra.
  const disfarces = [
    'Revisar 口 contrato', 'Revisar 囗 contrato', 'Revisar 〇 contrato', 'Revisar 工 e II', 'Silva 乂 Souza', 'Revisar є assinar', 'Revisar э assinar', 'Revisar ө contrato', 'Revisar ҩ contrato', 'Revisar ѻ contrato', 'Revisar ㅇ contrato', 'Revisar ס contrato',
    'Etapa З', 'Etapa ч', 'Bolеtim β2', 'Bβ2oletim', 'βoletim', 'Δção', 'Сontrato (и)', 'Conferir о prazo'
  ];
  for (const name of disfarces) assert.equal(recusa('Conferir o prazo', name), true, `disfarce: ${name}`);

  // A tela usa a mesma leitura e avisa antes de enviar.
  const avisos = [];
  const store = { state: { tasks: [], configuration: { taskDefinitions: [{ name: 'ДОГОВОР' }] }, audit: [] }, audit() { return null; }, save() { assert.fail('nome repetido não é gravado'); } };
  const tela = createTasksFeature({ store, documentRef: { getElementById: () => null }, windowRef: {}, escapeHtml: String, showToast: mensagem => avisos.push(mensagem) });
  assert.equal(await tela.saveTaskModelDefinition({ querySelector: seletor => (seletor === '#newTaskModelName' ? { value: 'договор' } : null), classList: { add() {} } }, null), false);
  assert.deepEqual(avisos, ['Já existe um modelo de tarefa com este nome.']);
});

test('REV38B-R5-OBS-03: ideograma e letra que lembram letra latina e sigma final não passam por nome novo', () => {
  const base = [{ name: 'Conferir os prazos' }, { name: 'Conferir o prazo do AR' }, { name: 'Etapa 1' }];
  const incluir = name => protectTaskDefinitions(base, [...base, { name }]);
  // Reproduções da revisão e variações do mesmo tipo, também na forma de radical, que o Unicode iguala ao ideograma.
  const disfarces = [
    'Conferir 日 prazo do AR', 'Conferir 吕 prazos', 'Revisar 巳 assinar', 'Etapa 卜', 'Etapa 十', 'Conferir Ф prazo do AR', 'Conferir ф prazo do AR', 'Conferir ος prazos', 'Conferir σς prazos', 'Conferir oς prazos',
    'Conferir 曰 prazo do AR', 'Conferir 回 prazo do AR', 'Réplica 一 JEC', 'Etapa 丁', 'Etapa 己', 'Etapa 乙', 'Etapa 人', 'Etapa 卄', 'Etapa 尸', 'Conferir \u2f47 prazo do AR', 'Etapa \u2f17', 'Etapa ъ'
  ];
  for (const name of disfarces) assert.deepEqual(incluir(name), { taskDefinitions: base, reverted: true }, `disfarce: ${name}`);

  // Nomes aceitos continuam aceitos, com o ideograma sozinho, em palavra ou ao lado de palavra no mesmo alfabeto.
  const legitimos = [
    'Contato 李', 'Reunião 会', 'Contato 王', 'Contato 张', 'Contato 陈', 'Contato 林', 'Parecer 法', 'Contrato 約', 'Contato 田', 'Contato 金', '李 (contrato)', 'Reunião 確認 日', 'Contato 丁某', 'Contato 김',
    'Contrato (и)', 'Visto Ш', 'Visto Я', 'Visto Ю', 'Fator β', 'Desvio σ', 'Fator Φ', 'Item 囬', 'Item 四', 'Item 円', 'Item 丆', 'Contrato ΛΟΓΟΣ', 'Minuta λόγος', 'Diligência Γιώργος'
  ];
  for (const name of legitimos) assert.equal(incluir(name).reverted, false, `nome legítimo: ${name}`);
  // Só a lista fechada fica de fora: todos os outros ideogramas de uso comum aparecem sozinhos.
  const recusados = [];
  for (let codigo = 0x4e00; codigo <= 0x9fff; codigo += 1) if (incluir(`Contato ${String.fromCodePoint(codigo)}`).reverted) recusados.push(String.fromCodePoint(codigo));
  assert.equal([...recusados].sort().join(''), [...'口囗日曰目回吕呂匚匸冂凵乚几厂一丨丿丶亅亠丁丄丅工十卜七匕千己已巳弓乙乃乇丂人入八卂廾廿卄山屮乂乀乁丫彐巨尸卩尺'].sort().join(''));
  // A caixa continua sem diferenciar nome grego, com qualquer das formas do sigma.
  for (const [um, outro] of [['λογος', 'ΛΟΓΟΣ'], ['λογος', 'λογοσ'], ['ος', 'os'], ['ΟΣ', 'ος']]) assert.equal(sameTaskModelName(um, outro), true, `${um} e ${outro}`);
  assert.equal(sameTaskModelName('λογος', 'λογοι'), false);
});

test('REV38B-R5-OBS-05: palavra só de letras parecidas não libera a letra sozinha ao lado, no mesmo alfabeto', () => {
  const base = [{ name: 'Conferir o prazo do AR' }];
  const incluir = name => protectTaskDefinitions(base, [...base, { name }]).reverted;
  // Nenhum destes nomes repete outro nem mistura alfabetos: só a regra da palavra inteira os recusa.
  for (const name of ['Revisar о ԁо contrato', 'Revisar ԁо о contrato', 'Revisar е ѕео contrato', 'Revisar а о ԁосѕ contrato', 'Revisar օ ոօ contrato', 'Rever С РОС contrato', 'Revisar о и contrato']) assert.equal(incluir(name), true, name);
  // Com uma letra que não tem par latino, a palavra prova que o trecho está no outro alfabeto.
  for (const name of ['Revisar договор о поставке', 'Revisar доверенность в суд', 'Revisar о договоре', 'Revisar պայմանագիր օ']) assert.equal(incluir(name), false, name);
  // A palavra parecida, sem letra sozinha por perto, não é recusada por esta regra.
  assert.equal(incluir('Revisar ԁо contrato'), false);
});

test('REV38B-OBS-05: a tela limpa o nome, acusa a repetição e não anuncia modelo que o servidor recusou', async () => {
  const montar = flush => {
    const avisos = [];
    const aplicados = [];
    const campos = { '#newTaskModelName': { value: '' } };
    const store = {
      state: { tasks: [], configuration: { taskDefinitions: [{ name: 'Conferir prazo' }] }, audit: [] }, lastFlush: null,
      audit() { return null; }, save() {}, flush() { return flush(this); }
    };
    const tela = createTasksFeature({ store, documentRef: { getElementById: () => null }, windowRef: {}, escapeHtml: String, showToast: (mensagem, tipo) => avisos.push({ mensagem, tipo }) });
    tela.applyTaskDefinitionToForm = record => aplicados.push(record.name);
    const incluir = name => {
      campos['#newTaskModelName'].value = name;
      return tela.saveTaskModelDefinition({ querySelector: seletor => campos[seletor] || null, classList: { add() {} } }, null);
    };
    return { store, avisos, aplicados, incluir };
  };
  const aceito = montar(async store => { store.lastFlush = { ok: true, discardedCollections: [] }; return true; });
  assert.equal(await aceito.incluir('Conferir\u200b prazo'), false);
  assert.match(aceito.avisos.at(-1).mensagem, /Já existe um modelo/);
  assert.equal(await aceito.incluir('Minutar\u200b  réplica'), true);
  assert.deepEqual(aceito.aplicados, ['Minutar réplica']);

  const recusado = montar(async store => {
    store.lastFlush = { ok: true, discardedCollections: ['configuration'] };
    store.state.configuration = { taskDefinitions: [{ name: 'Conferir prazo' }] };
    return true;
  });
  assert.equal(await recusado.incluir('Modelo além do teto'), false);
  assert.deepEqual(recusado.aplicados, []);
  assert.equal(recusado.avisos.at(-1).tipo, 'warning');
  assert.match(recusado.avisos.at(-1).mensagem, /não foi incluído/);
});

test('R38A-P3-02/P3-03/P3-04: servidor real preserva catálogo, declara falha de gravação e limita feedback', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r38b-lote6-'));
  const server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  try {
    const { baseUrl } = server;
    const master = await setupMaster(baseUrl);
    // Título próprio e início igual: par para conferência humana, nunca fundido pelo servidor.
    const inicioComum = 'Fica intimada a parte para se manifestar sobre os documentos sintéticos juntados aos autos. '.repeat(3);
    const publicacao = id => ({
      id, externalId: `eproc:${id}`, title: `INTIMAÇÃO SINTÉTICA ${id}`, text: `${inicioComum}Final próprio de ${id}.`, source: 'eproc',
      process: CNJ_TESTE, publishedAt: '2027-01-10', sourceReportedAt: '2027-01-10', treatmentStatus: 'untreated'
    });
    await writeState(baseUrl, master, {
      settings: { aiClassifier: { enabled: true } },
      configuration: { taskDefinitions: CATALOGO, stages: [{ name: 'Etapa oficial' }] },
      intimations: [publicacao('pub-a'), publicacao('pub-b')],
      tasks: ['a', 'b'].map(id => ({ id: `tarefa-${id}`, title: 'PROVIDENCIA SINTETICA', description: 'Conferir o processo sintético.', status: 'triagem', process: CNJ_TESTE }))
    });
    const pessoas = {
      estagio: await createMember(baseUrl, master, 'estagio.lote6', 'intern'),
      associado: await createMember(baseUrl, master, 'associado.lote6', 'associate'),
      operacoes: await createMember(baseUrl, master, 'operacoes.lote6', 'operations')
    };
    const catalogo = async () => (await readState(baseUrl, master)).state.configuration.taskDefinitions;

    // P3-02 — prova original: estágio (e associado) substitui ou esvazia o catálogo.
    for (const papel of ['estagio', 'associado']) {
      for (const taskDefinitions of [[{ name: 'SUBSTITUIDO' }], []]) {
        const { state } = await readState(baseUrl, pessoas[papel]);
        const salvo = await writeState(baseUrl, pessoas[papel], {
          configuration: { ...state.configuration, taskDefinitions },
          audit: [{ id: `aud-${papel}-${taskDefinitions.length}`, action: 'Configuração removida', detail: 'taskDefinitions · Elaborar Petição' }, ...state.audit]
        });
        assert.deepEqual(salvo.discardedCollections, ['configuration'], `${papel} é avisado de que nada mudou`);
        assert.deepEqual(await catalogo(), CATALOGO, papel);
      }
    }
    const { state: aposTentativas } = await readState(baseUrl, master);
    assert.equal(aposTentativas.audit.some(entry => entry.action === 'Configuração removida'), false, 'a auditoria não narra exclusão recusada');
    assert.deepEqual(aposTentativas.configuration.stages, [{ name: 'Etapa oficial' }]);
    const semConfiguracao = await writeState(baseUrl, pessoas.estagio, { configuration: null });
    assert.equal(semConfiguracao.ok, true);
    assert.deepEqual((await readState(baseUrl, master)).state.configuration.stages, [{ name: 'Etapa oficial' }]);

    // Incluir pelo formulário continua permitido e quem administra as configurações altera.
    const daEquipe = { name: 'Modelo da equipe', points: 3 };
    const inclusao = await writeState(baseUrl, pessoas.estagio, { configuration: { ...aposTentativas.configuration, taskDefinitions: [...CATALOGO, daEquipe] } });
    assert.equal(inclusao.discardedCollections, undefined);
    assert.deepEqual(await catalogo(), [...CATALOGO, daEquipe]);
    // REV38B-R2-OBS-05: modelo de 3 MB ou com um milhão de espaços no nome não entra no estado do escritório.
    for (const modelo of [{ name: 'Grande', extra: 'x'.repeat(3_000_000) }, { name: `${' '.repeat(1_000_000)}Espaços` }]) {
      const recusa = await writeState(baseUrl, pessoas.estagio, { configuration: { ...aposTentativas.configuration, taskDefinitions: [...CATALOGO, daEquipe, modelo] } });
      assert.deepEqual(recusa.discardedCollections, ['configuration']);
      assert.deepEqual(await catalogo(), [...CATALOGO, daEquipe]);
    }
    await writeState(baseUrl, pessoas.operacoes, { configuration: { ...aposTentativas.configuration, taskDefinitions: CATALOGO } });
    assert.deepEqual(await catalogo(), CATALOGO, 'operações tem settings.manage');

    // P3-03 — a gravação da calibração falha (há uma pasta no lugar do arquivo).
    const correcoes = {
      '/api/ai-classifier/correct': { schemaId: 'publication_triage', questionKey: 'area', label: 'trabalhista', intimationId: 'pub-a' },
      '/api/ai-classifier/duplicate-dismiss': { aId: 'pub-a', bId: 'pub-b' },
      '/api/ai-classifier/task-duplicate-dismiss': { aId: 'tarefa-a', bId: 'tarefa-b' }
    };
    const calibracao = path.join(dataDirectory, 'ai-calibration.json');
    await rm(calibracao, { recursive: true, force: true });
    await mkdir(calibracao);
    for (const [rota, corpo] of Object.entries(correcoes)) {
      const res = await postJson(`${baseUrl}${rota}`, corpo, master.headers);
      const payload = await res.json();
      assert.equal(res.status, 503, `${rota}: ${JSON.stringify(payload)}`);
      assert.match(payload.message, /Não foi possível gravar/);
      assert.notEqual(payload.ok, true);
    }
    // Com o disco de volta, a mesma pessoa repete e a decisão vale.
    await rm(calibracao, { recursive: true });
    for (const [rota, corpo] of Object.entries(correcoes)) {
      const res = await postJson(`${baseUrl}${rota}`, corpo, master.headers);
      assert.equal(res.status, 200, `${rota}: ${await res.clone().text()}`);
    }
    const gravada = JSON.parse(await readFile(calibracao, 'utf8'));
    assert.equal(Object.keys(gravada.overrides).length, 3, 'as três decisões foram gravadas');

    // P3-04 — limite por pessoa, sem afetar os colegas.
    const enviar = (pessoa, message) => postJson(`${baseUrl}/api/system/feedback`, { type: 'bug', message }, pessoa.headers);
    assert.equal((await enviar(master, 'Registro da titular')).status, 200);
    const respostas = await Promise.all(Array.from({ length: 14 }, (_, index) => enviar(pessoas.estagio, `Repetido ${index}`)));
    const status = respostas.map(res => res.status).sort();
    assert.deepEqual(status, [...Array(10).fill(200), ...Array(4).fill(429)]);
    const barrada = respostas.find(res => res.status === 429);
    assert.ok(Number(barrada.headers.get('retry-after')) > 0);
    assert.match((await barrada.json()).message, /muitos feedbacks/);
    assert.equal((await enviar(pessoas.associado, 'Registro do associado')).status, 200, 'o limite de uma pessoa não alcança a outra');
  } finally {
    await server.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

const CONFIGURACAO = {
  taskDefinitions: CATALOGO,
  actionGroups: [{ name: 'Cível', publicationResponsible: 'Advogada Teste' }],
  actionTypes: [{ name: 'Ação de cobrança', group: 'Cível' }],
  stages: [{ name: 'Etapa oficial' }, { name: 'Recurso' }],
  origins: [{ name: 'Indicação' }],
  goals: [{ group: 'Equipe Teste', pointsGoal: 100 }],
  users: [{ name: 'Advogada Teste', pointsGoal: 100 }],
  inboxSections: ['Todas'],
  notificationAssignments: [{ event: 'Evento teste', responsibles: ['Advogada Teste'] }],
  integrations: [{ name: 'Integração teste', status: 'Ativo' }, { name: 'INPI / RPI Marcas', status: 'Ativo' }]
};
const SECOES_ADMINISTRADAS = Object.keys(CONFIGURACAO).filter(secao => secao !== 'taskDefinitions');

test('REV38B-OBS-06: cada seção da configuração só muda por quem a administra', () => {
  const equipe = { canAddTaskModels: true, defaults: officeDefaultData() };
  const com = mudanca => ({ ...structuredClone(CONFIGURACAO), ...mudanca });
  for (const secao of SECOES_ADMINISTRADAS) {
    const [primeiro, ...resto] = CONFIGURACAO[secao];
    const alterado = typeof primeiro === 'string' ? 'Outra' : { ...primeiro, name: 'Alterado', extra: 1 };
    const tentativas = { vazio: [], substituição: [{ name: 'SUBSTITUIDO' }], edição: [alterado, ...resto], inclusão: [...CONFIGURACAO[secao], { name: 'Incluído' }], ausente: undefined, nulo: null, 'não é lista': { name: 'x' } };
    for (const [caso, valor] of Object.entries(tentativas)) {
      assert.deepEqual(protectConfiguration(CONFIGURACAO, com({ [secao]: valor }), equipe), { configuration: CONFIGURACAO, refused: [secao] }, `${secao}: ${caso}`);
      const administrado = protectConfiguration(CONFIGURACAO, com({ [secao]: valor }), { canManageAll: true });
      assert.deepEqual(administrado, { configuration: com({ [secao]: valor }), refused: [] });
    }
  }
  assert.deepEqual(protectConfiguration(CONFIGURACAO, com({}), equipe), { configuration: CONFIGURACAO, refused: [] }, 'envio sem mudança não é recusa');
  assert.deepEqual(protectConfiguration(CONFIGURACAO, JSON.parse('{"__proto__":[1],"inventada":[1]}'), equipe).configuration, CONFIGURACAO, 'seção inventada não entra');
  assert.deepEqual(protectConfiguration(CONFIGURACAO, null, equipe), { configuration: CONFIGURACAO, refused: [] });

  // Incluir modelo continua valendo mesmo quando outra seção do mesmo envio é recusada.
  const novo = { name: 'Modelo da equipe', points: 3 };
  assert.deepEqual(
    protectConfiguration(CONFIGURACAO, com({ taskDefinitions: [...CATALOGO, novo], stages: [] }), equipe),
    { configuration: com({ taskDefinitions: [...CATALOGO, novo] }), refused: ['stages'] }
  );
  // Permissão de integrações vale só para integrações; secretaria não altera nada.
  const integracoes = [{ name: 'Integração teste', status: 'Pausado' }];
  assert.deepEqual(protectConfiguration(CONFIGURACAO, com({ integrations: integracoes, goals: [] }), { ...equipe, canManageIntegrations: true }),
    { configuration: com({ integrations: integracoes }), refused: ['goals'] });
  assert.deepEqual(protectConfiguration(CONFIGURACAO, com({ taskDefinitions: [...CATALOGO, novo] }), {}), { configuration: CONFIGURACAO, refused: ['taskDefinitions'] });

  // O navegador completa o estado sozinho: não é gravado, mas também não vira aviso de recusa.
  const defaults = officeDefaultData();
  const semeado = com({ integrations: [...CONFIGURACAO.integrations, defaults.integrations[0]] });
  assert.deepEqual(protectConfiguration(CONFIGURACAO, semeado, equipe), { configuration: CONFIGURACAO, refused: [] });
  const { stages, ...semEtapas } = CONFIGURACAO;
  for (const preenchido of [[], defaults.stages]) {
    assert.deepEqual(protectConfiguration(semEtapas, { ...semEtapas, stages: preenchido }, equipe), { configuration: semEtapas, refused: [] });
  }
  assert.ok(stages.length);

  assert.equal(describesRefusedConfiguration({ action: 'Configuração removida', detail: 'stages · Etapa oficial' }, ['stages']), true);
  assert.equal(describesRefusedConfiguration({ action: 'Configuração adicionada', detail: 'taskDefinitions · Modelo' }, ['stages']), false);
  assert.equal(describesRefusedConfiguration({ action: 'Processo atualizado', detail: 'stages · x' }, ['stages']), false);
});

test('REV38B-OBS-01: planilha .htm avisa sobre campos, listas e imagens que ficaram de fora', () => {
  const avisos = html => auditLegacyHtmSheet(html).avisos.filter(aviso => /formulário|lista|imag/i.test(aviso));
  // Prova da revisão: o valor só existe dentro do campo.
  assert.deepEqual(avisos('<table><tr><td>01/01/2024</td><td>Parcela</td><td><input value="1.234,56"></td></tr></table>'), [
    '1 campo de formulário preenchido ficou fora da leitura e do HTML reparado ("1.234,56"). Confira no arquivo original e digite o que faltar.'
  ]);
  const muitos = avisos(`${Array.from({ length: 5 }, (_, i) => `<INPUT type=text value='${i + 1}00,00'>`).join('')}<input type="checkbox" checked><input type="password" value="oculto">`);
  assert.equal(muitos.length, 1);
  assert.match(muitos[0], /^7 campos de formulário preenchidos ficaram .*\("100,00", "200,00", "300,00" e outros\)/);
  assert.doesNotMatch(muitos[0], /oculto/);
  assert.match(avisos('<select><option>A<option selected>B</select>')[0], /^1 lista de opções virou texto corrido/);
  assert.match(avisos('<img src="a.png"><svg><path/></svg><input type="image" src="b.png">')[0], /^3 imagens ou objetos incorporados ficaram/);
  // Nada visível foi perdido: nenhum aviso novo. O texto da área de texto continua no arquivo.
  for (const html of ['<table><tr><td>01/01/2024</td><td>Parcela</td><td>1.234,56</td></tr></table>', '<input><input value=" "><input type="hidden" value="9"><input type=submit value="Enviar">', '<!-- <input value="1"> -->', '<textarea>1.234,56</textarea>']) {
    assert.deepEqual(avisos(html), [], html);
  }
  assert.match(auditLegacyHtmSheet('<textarea>1.234,56</textarea>').repairedHtml, /1\.234,56/);
  // Arquivo no limite: contagem na mesma passagem, exemplos limitados.
  const cheio = '<input value="1">'.repeat(50_000);
  const ms = menorDeTres(() => auditLegacyHtmSheet(cheio));
  assert.ok(ms < MAX_BLOCK_MS, `${Math.round(ms)} ms`);
  assert.ok(avisos(`<input value="${'9'.repeat(5_000)}">`)[0].length < 260);
});

test('REV38B-R2-OBS-06: cada descrição da importação .htm fica acima da própria função', async () => {
  const fonte = await lerFonte('lib/calc/civel-htm-import.mjs');
  assert.match(fonte, /\/\*\*\n \* Audita e repara arquivos \.htm\/\.html(?:(?!\*\/)[\s\S])*\*\/\nexport function auditLegacyHtmSheet\(/);
  assert.match(fonte, /\/\*\* O HTML reparado leva só texto e tabelas[^\n]*\*\/\nfunction avisosDeConteudoDescartado\(/);
});

test('REV38B-OBS-02: CNIS avisa cada valor não reconhecido e não lê "1.500" como 1,50', () => {
  const texto = ['01/2020 1.000,00', '02/2020 1234.567,89', '03/2020.1.500,00', '04/2020 1.500', '05/2020 1500'].join('\n');
  const esperados = [['02/2020', '1234.567,89'], ['03/2020', '1.500,00'], ['04/2020', '1.500'], ['05/2020', '1500']]
    .map(([competencia, valor]) => `Competência ${competencia}: o valor "${valor}" não foi reconhecido e ficou de fora. Confira no extrato e inclua à mão, no formato 1.500,00.`);
  for (const lido of [parseCnisText(texto), parseCnisExtrato(`11.111.111/0001-11 Empresa Teste 01/01/2020\nRemunerações\n${texto}`)]) {
    assert.deepEqual(lido.competencias.map(item => `${item.competencia} ${item.salario}`), ['2020-01 1000.00']);
    assert.deepEqual(lido.avisos.filter(aviso => aviso.startsWith('Competência ')), esperados);
  }
  // Centavos com ponto continuam valendo; cabeçalho, NIT e página não viram valor descartado.
  const semRuido = parseCnisText('01/2020 1500.00\nEmitido em 12/2024 página 300 NIT 123.45678.90-1\n11.111.111/0001-11 Empresa 02/2020');
  assert.equal(semRuido.competencias[0].salario, '1500.00');
  assert.equal(semRuido.avisos.some(aviso => aviso.startsWith('Competência ')), false);
  // Competência sem número algum, na lista de remunerações: um aviso só.
  const vazias = parseCnisExtrato('11.111.111/0001-11 Empresa Teste 01/01/2020\nRemunerações\n01/2020 1.000,00\n02/2020 PREM-EXT\n03/2020');
  assert.ok(vazias.avisos.includes('2 competências estão sem remuneração legível e não foram importadas (02/2020, 03/2020).'));
  // Nada aproveitável: o erro diz qual valor não foi lido.
  for (const parse of [parseCnisText, parseCnisExtrato]) assert.throws(() => parse('02/2020 1.500'), /Nenhuma competência.*"1\.500" não foi reconhecido/);
  // Arquivo inteiro fora do formato não gera milhares de avisos.
  const muitas = parseCnisText(`01/2020 1.000,00\n${'02/2020 1.500\n'.repeat(5_000)}`);
  assert.equal(muitas.avisos.filter(aviso => aviso.startsWith('Competência ')).length, 20);
  assert.ok(muitas.avisos.includes('Mais 4980 valores ficaram de fora pelo mesmo motivo.'));
  for (const linha of ['02/2020 ' + '1.'.repeat(990), '02/2020 ' + '1-'.repeat(990), '02/2020 ' + '1'.repeat(1_900)]) {
    const ms = menorDeTres(() => parseCnisText(`01/2020 1.000,00\n${`${linha}\n`.repeat(190)}`));
    assert.ok(ms < MAX_BLOCK_MS, `${linha.slice(0, 14)} levou ${Math.round(ms)} ms`);
  }
});

/** Entrada da revisão R2: uma linha válida e várias com competência, muito espaço em branco e nenhum valor. */
function linhasVazias(vazio, linhas) {
  return `01/2020 1.000,00\n${`02/2020${vazio.repeat(1_985)}x\n`.repeat(linhas)}`;
}

test('REV38B-R2-BLK-01: linhas com muitos espaços ou tabulações não travam a leitura do CNIS', () => {
  // As duas leituras somadas: a expressão antiga leva o triplo do limite, sem depender de máquina lenta.
  const ms = menorDeTres(() => {
    for (const vazio of [' ', '\t']) {
      const lido = parseCnisExtrato(linhasVazias(vazio, 395));
      assert.deepEqual(lido.competencias.map(item => item.salario), ['1000.00']);
      assert.equal(parseCnisText(linhasVazias(vazio, 195)).resumo.ignoradas, 195);
    }
  });
  assert.ok(ms < MAX_BLOCK_MS, `levou ${Math.round(ms)} ms`);
  // Outras repetições entre a competência e o fim da linha.
  for (const trecho of ['R$ ', '. ', ' .', '- ', '\u00a0', '\u2003', 'R$', ' -', '1 ']) {
    const linha = `02/2020${fill(trecho, 1_985)}x\n`;
    const custo = menorDeTres(() => parseCnisExtrato(`01/2020 1.000,00\n${linha.repeat(395)}`));
    assert.ok(custo < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(custo)} ms`);
  }
  // O valor inteiro logo depois da competência continua no aviso, agora com o sinal.
  const formas = { '1500': '1500', 'R$ 1500': '1500', 'R$1500': '1500', '-1500': '-1500', '.... 1500': '1500', 'R$ -1500': '-1500', ' \t 1500': '1500' };
  for (const [escrito, valor] of Object.entries(formas)) {
    assert.deepEqual(lerLinhaCnis(`02/2020 ${escrito}`).descartadas, [{ competencia: '02/2020', valor }], escrito);
  }
});

test('REV38B-R2-OBS-01: data completa e norma citada não viram competência nos avisos do CNIS', () => {
  const avisosDeLeitura = lido => lido.avisos.filter(aviso => /^Competência |remuneração legível/.test(aviso));
  const linhas = Array.from({ length: 24 }, (_, i) => `${String((i % 12) + 1).padStart(2, '0')}/${2018 + Math.floor(i / 12)} 2.000,00`);
  const extrato = (...extras) => parseCnisExtrato(['11.111.111/0001-11 Empresa Teste 01/01/2018', 'Remunerações', ...linhas, ...extras].join('\n'));

  // Extrato íntegro com a data de emissão no rodapé das 6 páginas.
  const paginas = Array.from({ length: 6 }, (_, i) => `Extrato Previdenciário emitido em 10/12/2026 Página ${i + 1} de 6`);
  const integro = extrato(...paginas);
  assert.equal(integro.competencias.length, 24);
  assert.deepEqual(avisosDeLeitura(integro), []);

  const semAviso = [
    'alterada em 11/1999 pela Lei 9.876', '11/1999 pela Lei 9.876', 'Lei nº 9.876, de 26/11/1999', 'LEI 9.876 de 11/1999', 'Lei Complementar nº 142 de 05/2013',
    'Lei Federal n° 8.213/91, vigente em 07/1991', 'Decreto 3.048/1999 com redação de 06/2020', 'EC 103/2019, em vigor desde 11/2019', 'Portaria Interministerial MPS/MF 12/2020',
    'Instrução Normativa PRES/INSS nº 128 de 03/2022', 'IN 77/2015 em 01/2015', 'Tema 1.102 julgado em 12/2022',
    'emitido em 10-12-2026', 'emitido em 10.12.2026', 'consulta em 1/12/2026 às 10h', 'de 01/02/2018 a 31/12/2019'
  ];
  for (const linha of semAviso) {
    assert.deepEqual(avisosDeLeitura(extrato(linha)), [], linha);
    assert.deepEqual(avisosDeLeitura(parseCnisText([...linhas, linha].join('\n'))), [], linha);
  }

  // Os avisos verdadeiros continuam, inclusive em linha que também cita data ou norma.
  const comValor = {
    '02/2020 1.500': '1.500', '02/2020 1500': '1500', '02/2020 1.500 pago em 10/03/2020': '1.500', '10/03/2020 ref. 02/2020 1.500': '1.500',
    '02/2020 1.500 conforme Lei 9.876': '1.500', 'Lei 9.876 02/2020 1.500': '1.500', '02/2020 1500 (Lei 8.213/91)': '1500', 'MP 02/2020 1.500': '1.500', 'Comercial Lei Ltda 02/2020 1.500': '1.500'
  };
  for (const [linha, valor] of Object.entries(comValor)) {
    const esperado = [`Competência 02/2020: o valor "${valor}" não foi reconhecido e ficou de fora. Confira no extrato e inclua à mão, no formato 1.500,00.`];
    assert.deepEqual(avisosDeLeitura(extrato(linha)), esperado, linha);
    assert.deepEqual(avisosDeLeitura(parseCnisText([...linhas, linha].join('\n'))), esperado, linha);
  }
  assert.deepEqual(avisosDeLeitura(extrato('02/2020 PREM-EXT', '03/2020')), ['2 competências estão sem remuneração legível e não foram importadas (02/2020, 03/2020).']);
  assert.equal(extrato('02/2020 1.700,00 Lei 9.876').competencias.at(-1).salario, '1700.00');

  // Custo por linha também aqui.
  for (const trecho of ['lei ', 'lei n', 'lei 1', 'lei n.', 'IN 1.', '10/12/2026 ', '1/', 'lei          ']) {
    const ms = menorDeTres(() => parseCnisExtrato(`01/2020 1.000,00\n${`02/2020 ${fill(trecho, 1_985)}x\n`.repeat(395)}`));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R2-OBS-02: vírgula de milhar não encolhe o valor e linha com várias competências é lida inteira', () => {
  const lerTexto = linha => parseCnisText(`12/2017 1.000,00\n${linha}`);
  const lerExtrato = linha => parseCnisExtrato(`11.111.111/0001-11 Empresa Teste 01/01/2017\nRemunerações\n12/2017 1.000,00\n${linha}`);
  const lidas = lido => lido.competencias.slice(1).map(item => `${item.competencia} ${item.salario}`);
  const avisos = lido => lido.avisos.filter(aviso => /^Competência |^Linha com várias|remuneração legível/.test(aviso));
  const foraDoFormato = (competencia, valor) => `Competência ${competencia}: o valor "${valor}" não foi reconhecido e ficou de fora. Confira no extrato e inclua à mão, no formato 1.500,00.`;

  for (const ler of [lerTexto, lerExtrato]) {
    // Padrão en-US sem dúvida: milhar com vírgula e centavos com ponto.
    const reconhecidos = {
      '1,500.00': '1500.00', '10,000.00': '10000.00', '1,234,567.89': '1234567.89', 'R$ 1,500.00': '1500.00',
      '1.500,00': '1500.00', '1500,00': '1500.00', '1500.00': '1500.00', '1,50': '1.50', '980,10 PEXT': '980.10'
    };
    for (const [valor, salario] of Object.entries(reconhecidos)) {
      assert.deepEqual(lidas(ler(`02/2020 ${valor}`)), [`2020-02 ${salario}`], valor);
      assert.deepEqual(avisos(ler(`02/2020 ${valor}`)), [], valor);
    }
    // Sem leitura única: fora, com aviso, mesmo que haja outro número adiante.
    for (const valor of ['1234,567', '1,500', '10,000', '1.234,567', '1,500.0', '1,50,000.00', '1500,5']) {
      for (const linha of [`02/2020 ${valor}`, `02/2020 ${valor} 10,00`]) {
        assert.deepEqual(lidas(ler(linha)), [], linha);
        assert.deepEqual(avisos(ler(linha)), [foraDoFormato('02/2020', valor)], linha);
      }
    }

    // Colunas lado a lado, como no extrato do Meu INSS.
    const tres = ler('01/2019 1.000,00 02/2019 1,100.00 PEXT 03/2019 1.200,00');
    assert.deepEqual(lidas(tres), ['2019-01 1000.00', '2019-02 1100.00', '2019-03 1200.00']);
    assert.deepEqual(avisos(tres), []);
    const parcial = ler('01/2019 1.000,00 02/2019 1.500 03/2019 PREM-EXT 04/2019 1.300,00');
    assert.deepEqual(lidas(parcial), ['2019-01 1000.00', '2019-04 1300.00']);
    assert.deepEqual(avisos(parcial), [foraDoFormato('02/2019', '1.500'), '1 competência está sem remuneração legível e não foi importada (03/2019).']);
    // Sem saber de quem é o valor, nada é atribuído.
    for (const linha of ['01/2019 02/2019 1.000,00 1.100,00', '1.000,00 01/2019 1.100,00 02/2019', '01/2019 a 02/2019 1.500,00', '01/2019 1.000,00 02/2019 03/2019 1.200,00']) {
      assert.deepEqual(lidas(ler(linha)), [], linha);
      assert.equal(avisos(ler(linha)).length, 1, linha);
      assert.match(avisos(ler(linha))[0], /^Linha com várias competências \(01\/2019, 02\/2019.*não foi possível saber qual valor é de cada uma e a linha ficou de fora\./, linha);
    }
    // Repetição, intervalo sem valor, documento e data completa não atrapalham a linha comum.
    const comuns = {
      '01/2019 ref. 01/2019 1.000,00': ['2019-01 1000.00'], '1.000,00 01/2019': ['2019-01 1000.00'], '01/2019 1.000,00 NIT 123.45678.02-2019': ['2019-01 1000.00'],
      'pago em 10/02/2019 ref. 01/2019 1.000,00': ['2019-01 1000.00'], '01/01/2019 1.000,00': ['2019-01 1000.00'], '01/2018 a 12/2019': []
    };
    for (const [linha, esperado] of Object.entries(comuns)) {
      assert.deepEqual(lidas(ler(linha)), esperado, linha);
      assert.deepEqual(avisos(ler(linha)), [], linha);
    }
  }
  // Cada indicador fica na sua competência; a repetição na mesma linha é declarada.
  assert.deepEqual(lerExtrato('01/2019 1.000,00 02/2019 1.100,00 PEXT').indicadores.map(item => `${item.competencia} ${item.codigo}`), ['2019-02 PEXT']);
  assert.ok(lerExtrato('01/2019 1.000,00 01/2019 1.100,00').avisos.some(aviso => /^Competência duplicada 01\/2019 no vínculo/.test(aviso)));
  assert.equal(lerTexto('01/2019 1.000,00 01/2019 1.100,00').resumo.duplicadas, 1);
  assert.equal(lerExtrato('Benefícios\nNB 123.456.789-0 01/02/2020 30/06/2020 1,045.00').beneficios[0].valor, '1045.00');
  // Só linhas ambíguas: o erro diz por quê. Muitas: o teto de avisos vale.
  for (const parse of [parseCnisText, parseCnisExtrato]) assert.throws(() => parse('01/2019 02/2019 1.000,00'), /Nenhuma competência.*Linha com várias competências/);
  const muitas = avisos(lerTexto('01/2019 02/2019 1.000,00\n'.repeat(500)));
  assert.equal(muitas.length, 20);
  assert.ok(lerTexto('01/2019 02/2019 1.000,00\n'.repeat(500)).avisos.includes('Mais 480 linhas com várias competências ficaram de fora pelo mesmo motivo.'));

  // A coluna da planilha continua como estava.
  const planilha = parseCnisPlanilha({ content: 'Competência;Remuneração\n01/2020;1.500\n02/2020;1.500,00\n03/2020;1500.5' });
  assert.deepEqual(planilha.competencias.map(item => item.salario), ['1500.00', '1500.00', '1500.50']);

  // Linha cheia de competências: o custo continua proporcional ao tamanho.
  for (const trecho of ['01/2020 ', '01/2020 1,50 ', '1,50 01/2020 ', '1,1', '1,111', '10/12/2026 1,', '01/2020 a ']) {
    const ms = menorDeTres(() => parseCnisExtrato(`01/2020 1.000,00\n${`02/2020 ${fill(trecho, 1_985)}x\n`.repeat(395)}`));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

/** Linha de 2.000 caracteres com o trecho repetido depois de uma letra, `linhas` vezes. */
const linhasRepetidas = (inicio, trecho, linhas) => `01/2020 1.000,00\n${`${fill(`${inicio}${fill(trecho, 1_999)}`, 1_998)}x\n`.repeat(linhas)}`;
const beneficiosRepetidos = (trecho, linhas) => linhasRepetidas('10/12/2026 a', trecho, linhas).replace('\n', '\nBenefícios\n');

test('REV38B-R3-BLK-01: números cercados de pontos e separadores repetidos não travam a leitura do CNIS', () => {
  // Reproduções da revisão somadas: a busca antiga pela vírgula leva mais que o dobro do limite.
  const somadas = menorDeTres(() => {
    for (const linhas of [195, 395]) {
      for (const trecho of ['..1', '1..']) {
        const lido = parseCnisExtrato(linhasRepetidas('02/2020 a', trecho, linhas));
        assert.deepEqual(lido.competencias.map(item => item.salario), ['1000.00']);
      }
    }
  });
  assert.ok(somadas < MAX_BLOCK_MS, `levou ${Math.round(somadas)} ms`);
  // Mesma busca na seção de benefícios, e cada expressão da leitura contra repetições de um a três sinais.
  const sinais = ['1', '.', ',', ' ', '\t', '-', '/', 'a', 'A', 'º', 'nº', 'lei ', 'R$'];
  const trechos = new Set(['...1', '.1.', '1...', 'a..1..1', 'a1..1..', 'EC 1/', '01/2020 ', '10/12/2026 ', '14.30 ', `lei ${'nº'.repeat(8)}`]);
  for (const a of sinais) for (const b of sinais) { trechos.add(a + b); trechos.add(`.${a}${b}`); trechos.add(`1${a}${b}`); }
  // Por linha cheia, a leitura leva até 0,8 ms e a busca quadrática, de 2,2 ms para cima. Vale a menor de até 6 medidas.
  const custaPouco = (rotulo, ler) => {
    let ms = Infinity;
    for (let i = 0; i < 6 && ms >= 60; i += 1) ms = Math.min(ms, elapsed(ler));
    assert.ok(ms < 60, `${rotulo}, 40 linhas: ${Math.round(ms)} ms`);
  };
  const inicios = { 'depois da competência': '02/2020 a', 'colado à competência': '02/2020', 'data completa': '10/12/2026 1,50 a' };
  for (const trecho of trechos) {
    for (const [rotulo, inicio] of Object.entries(inicios)) {
      const texto = linhasRepetidas(inicio, trecho, 40);
      custaPouco(`${rotulo}, ${JSON.stringify(trecho)}`, () => parseCnisExtrato(texto));
    }
    const beneficios = beneficiosRepetidos(trecho, 40);
    custaPouco(`benefícios, ${JSON.stringify(trecho)}`, () => parseCnisExtrato(beneficios));
    const simples = linhasRepetidas('02/2020 a', trecho, 40);
    custaPouco(`texto simples, ${JSON.stringify(trecho)}`, () => parseCnisText(simples));
  }
  // Nome do empregador com separadores repetidos: mesmo defeito, em linha de CNPJ.
  for (const trecho of [';', '|', ';|']) {
    const vinculos = Array.from({ length: 395 }, (_, i) => `11.${String(i).padStart(3, '0')}.111/0001-11 Empresa ${fill(trecho, 1_960)}x`).join('\n');
    const ms = menorDeTres(() => assert.equal(parseCnisExtrato(`01/2020 1.000,00\n${vinculos}`).vinculos.length, 396));
    assert.ok(ms < MAX_BLOCK_MS, `CNPJ com ${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
  assert.equal(parseCnisExtrato('11.111.111/0001-11 Empresa Teste; filial 2;| 01/01/2020\n01/2020 1.000,00').vinculos[0].empregador, 'Empresa Teste; filial 2');
  // O maior valor aceito com vírgula continua sendo encontrado, inclusive depois de número com ponto.
  for (const [linha, valor] of Object.entries({ 'cód. 5.10 999.999.999.999.999,99': '999.999.999.999.999,99', 'cód. 5.10 999999999999,99': '999999999999,99', 'cód. 5.10 1,234,567.89': '1,234,567.89' })) {
    assert.equal(lerLinhaCnis(`02/2020 ${linha}`, { virgulaPrimeiro: true }).lidas[0].valor, valor, linha);
  }
});

test('REV38B-R3-BLK-01: no servidor real, /api/health responde durante os envios da revisão', async () => {
  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    const intern = await createMember(server.baseUrl, master, 'estagio.r4', 'intern');
    const beneficios = beneficiosRepetidos('..1', 395);
    const casos = [
      ['/api/calc/cnis/parse', [linhasRepetidas('02/2020 a', '..1', 395)]], ['/api/calc/cnis/importar', [linhasRepetidas('02/2020 a', '1..', 395)]],
      ['/api/calc/cnis/parse', [beneficios]], ['/api/calc/cnis/parse', Array(8).fill(linhasRepetidas('02/2020 a', '..1', 195))], ['/api/calc/cnis/parse', Array(8).fill(linhasRepetidas('02/2020 a', '..1', 395))]
    ];
    for (const [rota, textos] of casos) {
      const pendentes = textos.map(texto => postJson(`${server.baseUrl}${rota}`, { texto }, intern.headers));
      const saudes = await Promise.all([0, 10, 30, 60, 120].map(async espera => {
        await new Promise(resolve => setTimeout(resolve, espera));
        const inicio = performance.now();
        assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
        return performance.now() - inicio;
      }));
      for (const res of await Promise.all(pendentes)) assert.equal(res.status, 200, rota);
      assert.ok(Math.max(...saudes) < MAX_BLOCK_MS, `/api/health esperou ${Math.round(Math.max(...saudes))} ms com ${textos.length} envio(s) em ${rota}`);
    }
  } finally {
    await server.stop();
  }
});

/** "nº" repetido entre uma palavra de documento e o número, dentro dos 40 caracteres em que ela é procurada. */
const LIGACOES_REPETIDAS = ['nº', 'n°', 'Nº', 'N°', 'no', 'número'];
const linhasComLigacao = (ligacao, linhas, palavra = 'fl') => linhasRepetidas('02/2020 ', `${palavra} ${ligacao.repeat(Math.floor(36 / ligacao.length))}=05/1234 `, linhas);

test('REV38B-R5-BLK-01: "nº" repetido depois de palavra de documento não trava a leitura do CNIS', () => {
  for (const ligacao of LIGACOES_REPETIDAS) {
    // 10 linhas levavam 1 s e 50 linhas, 5 s. Vale a menor de até 6 medidas: a máquina pode estar ocupada.
    for (const [linhas, limite] of [[10, 60], [50, 300]]) {
      const texto = linhasComLigacao(ligacao, linhas);
      for (const [modo, ler] of Object.entries({ extrato: parseCnisExtrato, texto: parseCnisText })) {
        let ms = Infinity;
        for (let i = 0; i < 6 && ms >= limite; i += 1) ms = Math.min(ms, elapsed(() => ler(texto)));
        assert.ok(ms < limite, `${modo}, ${JSON.stringify(ligacao)}, ${linhas} linhas: ${Math.round(ms)} ms`);
      }
    }
  }
  // Demais ligações, sozinhas e aos pares, e outras palavras: nenhuma combinação tem duas leituras.
  const ligacoes = ['n', 'º', '°', 'nº', 'n°', 'no', 'número', 'social', 'de trabalho', 'a ', 'e ', ' ', '1', '.', '-', '/'];
  for (const a of ligacoes) {
    for (const b of ligacoes) {
      const texto = linhasRepetidas('02/2020 ', `contrato ${(a + b).repeat(20).slice(0, 30)}=05/1234 `, 10);
      let ms = Infinity;
      for (let i = 0; i < 6 && ms >= 60; i += 1) ms = Math.min(ms, elapsed(() => parseCnisExtrato(texto)));
      assert.ok(ms < 60, `${JSON.stringify(a + b)}: ${Math.round(ms)} ms`);
    }
  }
  // No teto do extrato (800 mil caracteres), que parava o servidor por cerca de 40 s.
  const teto = linhasComLigacao('nº', 399);
  assert.ok(teto.length > 750_000 && teto.length <= 800_000, `${teto.length} caracteres`);
  const ms = menorDeTres(() => parseCnisExtrato(teto));
  assert.ok(ms < MAX_BLOCK_MS, `no teto levou ${Math.round(ms)} ms`);
  // As ligações continuam valendo: a palavra ainda alcança o número.
  for (const ligacao of ['nº', 'Nº', 'n°', 'n.º', 'no', 'n', 'número', 'Número', 'nºnº']) {
    assert.deepEqual(lidasNaLinha(leiturasDoCnis.texto(`Contrato ${ligacao} 05/1234 01/2020 1.000,00`)), ['2020-01 1000.00'], ligacao);
  }
});

test('REV38B-R5-BLK-01: no servidor real, /api/health responde durante os envios com "nº" repetido', async () => {
  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    const intern = await createMember(server.baseUrl, master, 'estagio.r6', 'intern');
    for (const ligacao of ['nº', 'n°']) {
      for (const [rota, linhas] of [['/api/calc/cnis/parse', 10], ['/api/calc/cnis/importar', 50]]) {
        const pendente = postJson(`${server.baseUrl}${rota}`, { texto: linhasComLigacao(ligacao, linhas) }, intern.headers);
        const saudes = await Promise.all([0, 10, 30, 60, 120].map(async espera => {
          await new Promise(resolve => setTimeout(resolve, espera));
          const inicio = performance.now();
          assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
          return performance.now() - inicio;
        }));
        assert.equal((await pendente).status, 200, rota);
        assert.ok(Math.max(...saudes) <= MAX_BLOCK_MS, `/api/health esperou ${Math.round(Math.max(...saudes))} ms com ${linhas} linhas de ${JSON.stringify(ligacao)} em ${rota}`);
      }
    }
  } finally {
    await server.stop();
  }
});

/** Linhas cheias de número de documento, no teto do envio: o caso mais caro da leitura. */
const DOCUMENTOS_REPETIDOS = ['fl 01/0012 ', 'fl. 01/0012 ', 'contrato nº 01/0012 ', 'nº 01/0012 a ', 'fl 01/0012 1.000,00 '];
const ENVIOS_SIMULTANEOS = 8;

test('REV38B-R6-OBS-04: 390 linhas com número de documento cabem no limite mesmo com oito envios em fila', () => {
  // Cada envio pode usar um oitavo do limite (187,5 ms). Antes, "fl 01/0012" levava de 200 a 240 ms. Vale a menor de até 16
  // medidas, quatro no mínimo. Com a máquina ocupada, o limite acompanha uma tarefa fixa, medida nos mesmos instantes, que
  // leva cerca de 140 ms com ela livre: a leitura custa de 0,7 a 1,15 vez a tarefa; com a busca antiga, "fl 01/0012" custa 1,5 ou mais.
  const linhasFixas = linhasRepetidas('02/2020 ', DOCUMENTOS_REPETIDOS[0], 390).split('\n');
  const tarefaFixa = () => linhasFixas.forEach(linha => { for (let i = 0; i < 8; i += 1) linha.replace(/(?<![\d.])(?<!\d,)[\d.]+[/-]\d[\d./-]*/g, trecho => ' '.repeat(trecho.length)); });
  for (const trecho of DOCUMENTOS_REPETIDOS) {
    const texto = linhasRepetidas('02/2020 ', trecho, 390);
    assert.ok(texto.length > 770_000 && texto.length <= 800_000, `${texto.length} caracteres`);
    let ms = Infinity;
    let tarefa = Infinity;
    const limite = () => Math.max(MAX_BLOCK_MS / ENVIOS_SIMULTANEOS, tarefa * 1.33);
    for (let i = 0; i < 16 && (i < 4 || ms >= limite()); i += 1) {
      ms = Math.min(ms, elapsed(() => parseCnisExtrato(texto)));
      tarefa = Math.min(tarefa, elapsed(tarefaFixa));
    }
    assert.ok(ms < limite(), `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms; limite de ${Math.round(limite())} ms`);
  }
  // A palavra é procurada uma vez por linha, e vale a mais próxima do número: o alcance continua o mesmo.
  const lidas = {
    'Contrato nº 05/1234 01/2020 1.000,00': 1, 'Processo doc nº 05/1234 01/2020 1.000,00': 1, 'fl Empresa 05/1234 1.000,00 01/2020 1.100,00': 0, 'Filial 02/0001 Empresa 03/0001 1.000,00 01/2020 1.100,00': 0,
    [`fl${' '.repeat(24)}05/1234 01/2020 1.000,00`]: 1, [`fl${' '.repeat(25)}05/1234 1.000,00 01/2020 1.100,00`]: 0
  };
  for (const [linha, esperadas] of Object.entries(lidas)) assert.equal(lerLinhaCnis(linha).lidas.length, esperadas, linha);
});

test('REV38B-R6-OBS-04: no servidor real, /api/health responde durante oito envios de linhas com número de documento', async () => {
  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    const intern = await createMember(server.baseUrl, master, 'estagio.r7', 'intern');
    const texto = linhasRepetidas('02/2020 ', DOCUMENTOS_REPETIDOS[0], 390);
    // Vale a melhor de até 3 rodadas: a máquina pode estar ocupada.
    let maior = Infinity;
    for (let rodada = 0; rodada < 3 && maior > MAX_BLOCK_MS; rodada += 1) {
      const pendentes = Array.from({ length: ENVIOS_SIMULTANEOS }, () => postJson(`${server.baseUrl}/api/calc/cnis/importar`, { texto }, intern.headers));
      const saudes = await Promise.all([0, 10, 30, 60, 120, 240, 480].map(async espera => {
        await new Promise(resolve => setTimeout(resolve, espera));
        const inicio = performance.now();
        assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
        return performance.now() - inicio;
      }));
      for (const resposta of await Promise.all(pendentes)) assert.equal(resposta.status, 200);
      maior = Math.max(...saudes);
    }
    assert.ok(maior <= MAX_BLOCK_MS, `/api/health esperou ${Math.round(maior)} ms`);

    // Envio recusado no meio da fila responde o próprio erro e não prende nem troca os seguintes.
    const mistos = await Promise.all(['01/2020 1.000,00', 'sem competência', '02/2020 1.100,00'].map(async linha => {
      const resposta = await postJson(`${server.baseUrl}/api/calc/cnis/importar`, { texto: linha }, intern.headers);
      return [resposta.status, (await resposta.json()).competencias?.[0]?.competencia];
    }));
    assert.deepEqual(mistos, [[200, '2020-01'], [400, undefined], [200, '2020-02']]);
  } finally {
    await server.stop();
  }
});

/** Texto e extrato com uma competência íntegra antes da linha testada; `lidas` e `avisos` só da linha. */
const leiturasDoCnis = {
  texto: linha => parseCnisText(`12/2017 1.000,00\n${linha}`),
  extrato: linha => parseCnisExtrato(`11.111.111/0001-11 Empresa Teste 01/01/2017\nRemunerações\n12/2017 1.000,00\n${linha}`)
};
const lidasNaLinha = lido => lido.competencias.filter(item => item.competencia !== '2017-12').map(item => `${item.competencia} ${item.salario}`);
const avisosDaLinha = lido => lido.avisos.filter(aviso => /^Competência |^Linha com |remuneração legível|^Remuneração negativa/.test(aviso));
const avisoForaDoFormato = (competencia, valor) => `Competência ${competencia}: o valor "${valor}" não foi reconhecido e ficou de fora. Confira no extrato e inclua à mão, no formato 1.500,00.`;

test('REV38B-R3-OBS-01: ano improvável e valor antes da primeira competência deixam a linha de fora, com aviso', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão, com variações: o valor nunca passa para a competência vizinha.
    const ambiguas = {
      '01/2109 1.000,00 02/2020 1.100,00': '01/2109, 02/2020', '01/2020 1.000,00 02/2200 1.100,00': '01/2020, 02/2200', '01/0219 1.000,00 02/2020 1.100,00 03/2020 1.200,00': '01/0219, 02/2020, 03/2020',
      '01/2109 1.000,00 02/2109 1.100,00': '01/2109, 02/2109', '01/2109 02/2020 1.100,00': '01/2109, 02/2020', '01/2020 02/2109 1.100,00': '01/2020, 02/2109', '01/2109 1500 02/2020 1.100,00': '01/2109, 02/2020',
      '2.000,00 01/2020 1.100,00 02/2020 1.200,00': '01/2020, 02/2020', 'R$ 2000.00 01/2020 1.100,00 02/2020 1.200,00': '01/2020, 02/2020', 'Empresa -2.000,00 01/2020 1.100,00 02/2020 1.200,00': '01/2020, 02/2020', '2.000,00 01/2020 02/2020': '01/2020, 02/2020'
    };
    for (const [linha, competencias] of Object.entries(ambiguas)) {
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(lido), [`Linha com várias competências (${competencias}): não foi possível saber qual valor é de cada uma e a linha ficou de fora. Confira no extrato e inclua à mão.`], `${modo}: ${linha}`);
    }
    // Ano improvável depois de tudo e sem valor não muda a leitura; é citado como competência sem valor.
    assert.deepEqual(lidasNaLinha(ler('01/2020 1.000,00 02/2109')), ['2020-01 1000.00'], modo);
    assert.deepEqual(avisosDaLinha(ler('01/2020 1.000,00 02/2109')), ['1 competência está sem remuneração legível e não foi importada (02/2109).'], modo);
    // Documento, matrícula e linha com uma competência só continuam como estavam.
    const inalteradas = {
      '01/2019 1.000,00 NIT 123.45678.02-2109': ['2019-01 1000.00'], 'NIT 123.45678.90-1 01/2019 1.000,00 02/2019 1.100,00': ['2019-01 1000.00', '2019-02 1100.00'],
      'Matrícula 12.345 01/2019 1.000,00 02/2019 1.100,00': ['2019-01 1000.00', '2019-02 1100.00'], '1.000,00 01/2019': ['2019-01 1000.00']
    };
    for (const [linha, esperado] of Object.entries(inalteradas)) {
      assert.deepEqual(lidasNaLinha(ler(linha)), esperado, `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
  }
});

test('REV38B-R3-OBS-02: horário e versão com ponto, ao lado de data completa, não viram remuneração', () => {
  // Extrato íntegro: nem competência nova, nem aviso, nem meses sem contribuição.
  const rodapes = [
    'emitido em 10/12/2026 14.30', 'Extrato emitido em 10/12/2026 às 14.30h', 'versão 5.10 de 10/12/2026', 'v. 5.10 - 10/12/2026 14.30 - página 1 de 6', '14.30 10/12/2026',
    'de 01/02/2018 a 31/12/2019 14.30', '10-12-2026 9.05', 'emitido em 10.12.2026 14.30.', 'versão 5.10.2 de 10/12/2026 14.30'
  ];
  for (const linha of rodapes) {
    const lido = leiturasDoCnis.extrato(linha);
    assert.deepEqual(lidasNaLinha(lido), [], linha);
    assert.deepEqual(avisosDaLinha(lido), [], linha);
    assert.equal(lido.lacunas.length, 0, linha);
    assert.deepEqual(lidasNaLinha(leiturasDoCnis.texto(linha)), [], linha);
    // Se nada mais é aproveitado, a leitura cai no texto simples, que também não importa o horário.
    for (const parse of [parseCnisText, parseCnisExtrato]) assert.throws(() => parse(linha), /Nenhuma competência/, linha);
  }
  // No extrato, linha só com data completa exige vírgula nos centavos ou milhar; o resto é avisado, não some.
  for (const linha of ['10/12/2026 1.500,00', '10/12/2026 1500,00', '10/12/2026 1,500.00', 'emitido em 10/12/2026 14.30 1.500,00']) {
    for (const [modo, ler] of Object.entries(leiturasDoCnis)) assert.deepEqual(lidasNaLinha(ler(linha)), ['2026-12 1500.00'], `${modo}: ${linha}`);
  }
  assert.deepEqual(lidasNaLinha(leiturasDoCnis.extrato('10/12/2026 1500.00')), []);
  assert.deepEqual(avisosDaLinha(leiturasDoCnis.extrato('10/12/2026 1500.00')), [avisoForaDoFormato('12/2026', '1500.00')]);
  assert.deepEqual(avisosDaLinha(leiturasDoCnis.extrato('10/12/2026 R$ 50.00')), [avisoForaDoFormato('12/2026', '50.00')]);
  assert.deepEqual(lidasNaLinha(leiturasDoCnis.texto('10/12/2026 1500.00')), ['2026-12 1500.00'], 'o texto simples lê como antes');
  // Com mês/ano solto, centavos com ponto continuam valendo nos dois modos.
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const comCompetencia = { '02/2020 1500.00': ['2020-02 1500.00'], '02/2020 14.30': ['2020-02 14.30'], 'pago em 10/03/2020 ref. 02/2020 1500.00': ['2020-02 1500.00'], '1500.00 02/2020': ['2020-02 1500.00'] };
    for (const [linha, esperado] of Object.entries(comCompetencia)) assert.deepEqual(lidasNaLinha(ler(linha)), esperado, `${modo}: ${linha}`);
    // Horário ou versão antes de um intervalo ou de colunas não deixa a linha de fora.
    assert.deepEqual(avisosDaLinha(ler('versão 5.10 período 01/2018 a 12/2019')), [], modo);
    assert.deepEqual(lidasNaLinha(ler('14.30 01/2020 1.000,00 02/2020 1.100,00')), ['2020-01 1000.00', '2020-02 1100.00'], modo);
  }
});

test('REV38B-R3-OBS-03: palavra de norma antes do valor não apaga nem encurta o valor', () => {
  const aviso = (...competencias) => [`${competencias.length} ${competencias.length === 1 ? 'competência está sem remuneração legível e não foi importada' : 'competências estão sem remuneração legível e não foram importadas'} (${competencias.join(', ')}).`];
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Valor em formato aceito é valor, com qualquer separador.
    for (const norma of ['Lei', 'LEI', 'TEMA', 'Decreto', 'Portaria nº', 'Comercial Lei Ltda', 'Súmula']) {
      for (const [valor, salario] of Object.entries({ '1500.00': '1500.00', '1500,00': '1500.00', '1.500,00': '1500.00', '1,500.00': '1500.00', '1,234,567.89': '1234567.89', 'R$ 1500.00': '1500.00', '980.10': '980.10' })) {
        const linha = `02/2020 ${norma} ${valor}`;
        assert.deepEqual(lidasNaLinha(ler(linha)), [`2020-02 ${salario}`], `${modo}: ${linha}`);
        assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
      }
      // Fora dos formatos, o aviso traz o número inteiro, nunca um pedaço dele.
      for (const valor of ['1234.567,89', '1,500', '1234,567', '1,500.0', '1.500,0', '1,50,000.00']) {
        const linha = `02/2020 ${norma} ${valor}`;
        assert.deepEqual(lidasNaLinha(ler(linha)), [], `${modo}: ${linha}`);
        assert.deepEqual(avisosDaLinha(ler(linha)), [avisoForaDoFormato('02/2020', valor)], `${modo}: ${linha}`);
      }
    }
    // Número de norma continua fora da leitura, antes ou depois do valor.
    for (const linha of ['02/2020 1500.00 Lei 9.876', 'Lei 8.212/91 02/2020 1500.00', '02/2020 EC 103/2019 1500.00', '02/2020 Lei 8.212,8.213/91 1.500,00', '02/2020 Lei nº 9.876, de 26/11/1999 1.500,00', '02/2020 Portaria 12.34/2020 1.500,00']) {
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 1500.00'], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
    assert.deepEqual(lidasNaLinha(ler('02/2020 Tema 5.10')), [], `${modo}: número curto fica com a norma`);
    // Competência da lista, com norma só na observação, continua no aviso.
    assert.deepEqual(avisosDaLinha(ler('01/2020 1.000,00 02/2020 PREM-EXT EC 103/2019')), aviso('02/2020'), modo);
    // Citação de norma não é competência da lista.
    for (const linha of ['11/1999 pela Lei 9.876', '11/1999, alterada pela Lei 9.876', '11/1999 vigência da Lei 9.876', '11/2019 – vigência da EC 103/2019', 'desde 11/2019 (EC 103/2019)', 'alterada em 11/1999 pela Lei 9.876', 'EC 103/2019 - 11/2019', 'Portaria 12/2020', '01/2020 1.000,00 conforme Portaria 12/2020']) {
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
  }
  for (const linha of ['02/2020 PREM-EXT EC 103/2019', '02/2020 EC 103/2019', '02/2020 PEXT (EC 103/2019)', '02/2020 recolhimento abaixo do mínimo, conforme EC 103/2019', 'Empresa Teste 02/2020 PREM-EXT EC 103/2019', 'EC 103/2019 02/2020 PSC-MEN-SM-EC103', '02/2020 PREM-EXT Portaria 12/2020']) {
    assert.deepEqual(avisosDaLinha(leiturasDoCnis.extrato(linha)), aviso('02/2020'), linha);
  }
  for (const trecho of ['lei 1,1', 'lei 1.1,', '1.1,1.1,', 'EC 1/1 ', 'lei 1500.00 ', '02/2020 EC 1/1 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R3-OBS-04: remuneração negativa nunca é importada como positiva', async () => {
  const negativa = (competencia, valor) => `Remuneração negativa (${valor}) na competência ${competencia} ignorada; confira no extrato.`;
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const duas = ler('01/2020 -1.000,00 02/2020 -1.100,00');
    assert.deepEqual(lidasNaLinha(duas), [], modo);
    assert.deepEqual(avisosDaLinha(duas), [negativa('01/2020', '-1.000,00'), negativa('02/2020', '-1.100,00')], modo);
    const mista = ler('01/2020 -1.000,00 02/2020 1.100,00');
    assert.deepEqual(lidasNaLinha(mista), ['2020-02 1100.00'], modo);
    assert.deepEqual(avisosDaLinha(mista), [negativa('01/2020', '-1.000,00')], modo);
    // Outras grafias do sinal: antes de "R$" e com os traços que o PDF ou o editor de texto usam.
    const grafias = { '-R$ 1.000,00': '-1.000,00', '-R$1.000,00': '-1.000,00', 'R$ -1.000,00': '-1.000,00', '\u22121.000,00': '-1.000,00', '\u20131.000,00': '-1.000,00', '-1500.00': '-1500.00', '-1,500.00': '-1,500.00' };
    for (const [escrito, valor] of Object.entries(grafias)) {
      assert.deepEqual(lidasNaLinha(ler(`02/2020 ${escrito}`)), [], `${modo}: ${escrito}`);
      assert.deepEqual(avisosDaLinha(ler(`02/2020 ${escrito}`)), [negativa('02/2020', valor)], `${modo}: ${escrito}`);
    }
    // Traço separado do número é separador, não sinal.
    for (const linha of ['02/2020 - 1.000,00', 'Empresa Teste — 02/2020 — 1.000,00', '02/2020 – R$ 1.000,00', '02/2020 - R$ 1.000,00', '02/2020-R$ 1.000,00', '02-2020 R$ 1.000,00']) {
      if (modo === 'extrato' && linha.startsWith('02-')) continue;
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 1000.00'], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
    // Estorno em linha própria não substitui nem duplica a remuneração do mês.
    const estorno = ler('02/2020 1.000,00\n02/2020 -200,00');
    assert.deepEqual(lidasNaLinha(estorno), ['2020-02 1000.00'], modo);
    assert.equal(avisosDaLinha(estorno).length, 1, modo);
    // Arquivo inteiro negativo: teto de avisos, como nos demais.
    const muitas = ler('02/2020 -1.000,00\n'.repeat(500));
    assert.equal(avisosDaLinha(muitas).length, 20, modo);
    assert.ok(muitas.avisos.includes('Mais 480 remunerações negativas ficaram de fora pelo mesmo motivo.'), modo);
  }
  // Só negativos no envio: nem o extrato nem o texto simples importam, e o erro diz por quê.
  const { analisarEntradaCnis } = await import('../lib/http/calc-routes.mjs');
  for (const campo of ['texto', 'content']) {
    for (const conteudo of ['01/2020 -1.000,00 02/2020 -1.100,00', '02/2020 -R$ 1.600,00']) {
      await assert.rejects(() => analisarEntradaCnis({ [campo]: conteudo }), error => error.name === 'CnisError' && /Nenhuma competência.*Remuneração negativa \(-1\.[06]00,00\)/.test(error.message), `${campo}: ${conteudo}`);
    }
  }
  assert.throws(() => parseCnisExtrato('01/2020 -1.000,00'), /Nenhuma competência.*Remuneração negativa/);
  const beneficio = parseCnisExtrato('01/2020 1.000,00\nBenefícios\nNB 123.456.789-0 01/02/2020 30/06/2020 -R$ 1.045,00');
  assert.equal(beneficio.beneficios[0].valor, null);
  assert.ok(beneficio.avisos.includes('Valor negativo (-1.045,00) na seção de benefícios ignorado; confira no extrato.'));
});

test('REV38B-R4-OBS-01: número de documento MM/NNNN não deixa a remuneração de fora', () => {
  const aviso = (...competencias) => [`Linha com várias competências (${competencias.join(', ')}): não foi possível saber qual valor é de cada uma e a linha ficou de fora. Confira no extrato e inclua à mão.`];
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão e variações: a palavra antes do número diz que ele é de documento.
    const documentos = {
      'Filial 02/0001 01/2020 1.000,00': ['2020-01 1000.00'], 'Contrato 05/1234 01/2020 1.000,00 02/2020 1.100,00': ['2020-01 1000.00', '2020-02 1100.00'],
      'Fl. 01/0012 02/2020 1.500,00': ['2020-02 1500.00'], '01/2020 1.000,00 contrato 05/1234': ['2020-01 1000.00'], 'Tel. 11-3456-7890 01/2020 1.000,00': ['2020-01 1000.00'],
      'Contrato de trabalho nº 05/1234 - 01/2020 1.000,00': ['2020-01 1000.00'], 'Fls. 01/0012 a 01/0015 01/2020 1.000,00': ['2020-01 1000.00'], 'Telefone: (51) 11-3456-7890 01/2020 1.000,00': ['2020-01 1000.00'],
      'FILIAL 02/0001 01/2020 1.000,00 02/2020 1.100,00 FL 03/0004': ['2020-01 1000.00', '2020-02 1100.00'], 'Matrícula 07/9999 01/2020 1.000,00': ['2020-01 1000.00'], '01/2020 contrato 05/1234 1.000,00': ['2020-01 1000.00']
    };
    for (const [linha, esperado] of Object.entries(documentos)) {
      assert.deepEqual(lidasNaLinha(ler(linha)), esperado, `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
    // Lembra um ano, não vem depois dessas palavras ou há valor dos dois lados: continua fora, com aviso.
    const duvidosas = {
      '01/2109 1.000,00 02/2020 1.100,00': ['01/2109', '02/2020'], '05/1234 1.000,00 02/2020 1.100,00': ['05/1234', '02/2020'], 'Contrato 05/2109 1.000,00 02/2020 1.100,00': ['05/2109', '02/2020'],
      'Filial 01/0219 1.000,00 02/2020 1.100,00': ['01/0219', '02/2020'], 'Contrato 05/2200 1.000,00 02/2020 1.100,00': ['05/2200', '02/2020'], 'Subcontrato 05/1234 1.000,00 02/2020 1.100,00': ['05/1234', '02/2020'],
      'Filial 02/0001 1.000,00 01/2020 1.100,00': ['02/0001', '01/2020']
    };
    for (const [linha, competencias] of Object.entries(duvidosas)) {
      assert.deepEqual(lidasNaLinha(ler(linha)), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), aviso(...competencias), `${modo}: ${linha}`);
    }
    // Ano provável depois de "contrato" é competência, como antes.
    assert.deepEqual(lidasNaLinha(ler('Contrato 05/2019 1.000,00')), ['2019-05 1000.00'], modo);
  }
  for (const trecho of ['fl. 01/0012 ', '01/0012 ', 'nº 01/0012 a ', 'contrato social de trabalho n 01/0012']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R5-OBS-01: palavra de documento não alcança a competência seguinte nem faz sumir o valor', () => {
  const aviso = (...competencias) => [`Linha com várias competências (${competencias.join(', ')}): não foi possível saber qual valor é de cada uma e a linha ficou de fora. Confira no extrato e inclua à mão.`];
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const duvidosas = {
      // Reproduções da revisão: a palavra não passa por outro valor nem por outro mês/ano.
      'Folha 01/2020 1.000,00 02/1020 1.100,00': ['01/2020', '02/1020'], 'Matrícula 123 01/2020 1.000,00 02/1020 1.100,00': ['01/2020', '02/1020'],
      'Registro 01/2020 1.000,00 02/3020 1.100,00 03/2020 1.200,00': ['01/2020', '02/3020', '03/2020'], '01/2020 1.000,00 fl 02/3020 1.100,00': ['01/2020', '02/3020'],
      'Folha 01/2020 02/1020 1.100,00': ['01/2020', '02/1020'], 'Folha 01/2020 1.500 02/1020 1.100,00': ['01/2020', '02/1020'], 'Folha 01/2109 1.000,00 02/1020 1.100,00': ['01/2109', '02/1020'],
      'Fl 01/1020 1.000,00 02/1020 1.100,00 03/2020 1.200,00': ['01/1020', '02/1020', '03/2020'], 'Folha 01-2020 1.000,00 02/1020 1.100,00': ['01/2020', '02/1020'],
      // Número de documento com valor próprio, em qualquer posição e também fora do formato.
      '01/2020 1.000,00 fl 02/3020 1.100': ['01/2020', '02/3020'], '01/2020 1.000,00 fl 02/3020 1500': ['01/2020', '02/3020'], '01/2020 1.000,00 fl 02/3020 -1.100,00': ['01/2020', '02/3020'],
      '01/2020 1.500 contrato 05/1234 1.100,00': ['01/2020', '05/1234'], '01/2020 contrato 05/1234 1.000,00 02/2020 1.100,00': ['01/2020', '05/1234', '02/2020'], 'Contrato 05/1234 1.500 01/2020 1.100,00': ['05/1234', '01/2020'],
      '01/2020 1.000,00 02/2020 1.100,00 fl 03/3020 1.200,00': ['01/2020', '02/2020', '03/3020'], '01/2020 contrato 05/1234 1.000,00 fl 01/0012 1.100,00': ['01/2020', '05/1234', '01/0012'], '01/2020 contrato 05/1234 1.000,00 1.100,00': ['01/2020', '05/1234'],
      // Valor antes e depois da competência, com documento na linha.
      '2.000,00 01/2020 contrato 05/1234 1.000,00': ['01/2020', '05/1234'], '2.000,00 Matrícula 07/0001 01/2020 1.000,00': ['07/0001', '01/2020'], '2.000,00 01/2020 1.000,00 fl 07/0001': ['01/2020', '07/0001'],
      // Nenhum ano possível na linha: o valor não vai para um deles.
      'Folha 03/0001 1.000,00 02/1234': ['03/0001', '02/1234']
    };
    for (const [linha, competencias] of Object.entries(duvidosas)) {
      if (modo === 'extrato' && linha.includes('01-2020')) continue;
      assert.deepEqual(lidasNaLinha(ler(linha)), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), aviso(...competencias), `${modo}: ${linha}`);
      assert.equal(ler(linha).linhasDeFora, 1, `${modo}: ${linha}`);
    }
    // Um valor só, ou número que continua o do documento: a remuneração é importada, sem aviso.
    const lidas = {
      'Folha 01/2020 1.000,00 fl 02/1020': ['2020-01 1000.00'], 'Matrícula 123 01/2020 1.000,00 02/2020 1.100,00 contrato 05/1020': ['2020-01 1000.00', '2020-02 1100.00'], '01/2020 contrato 05/1234 1.000,00': ['2020-01 1000.00'],
      '01/2020 contrato 05/1234 1.000,00 às 14.30': ['2020-01 1000.00'], 'Filial 02/0001 1.000,00 01/2020': ['2020-01 1000.00'], '1.000,00 contrato 05/1234 01/2020': ['2020-01 1000.00'], 'Contrato 05/1234/2019 01/2020 1.000,00': ['2020-01 1000.00'],
      'Processo 05/1234.2019.8.21.0001 01/2020 1.000,00': ['2020-01 1000.00'], 'Matrícula 12.345 07/9999 01/2020 1.000,00': ['2020-01 1000.00'], 'Fls. 01/0012, 01/0013 e 01/0015 01/2020 1.000,00 02/2020 1.100,00': ['2020-01 1000.00', '2020-02 1100.00'],
      'Contrato 05/1234 CPF 123.456.789-00 01/2020 1.000,00': ['2020-01 1000.00'], 'Contrato 05/1234 de 10/12/2019 01/2020 1.000,00': ['2020-01 1000.00']
    };
    for (const [linha, esperado] of Object.entries(lidas)) {
      assert.deepEqual(lidasNaLinha(ler(linha)), esperado, `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
  }
  // Toda combinação de palavra, competência e número de documento: com dois valores ou mais, ou todos são lidos ou há aviso.
  for (const palavra of ['', 'Folha ', 'Matrícula 123 ', 'Contrato nº ', 'fl ', 'Empresa ']) {
    for (const segunda of ['02/2020', '02/1020', '02/3020', '02/2109', '02/0001', 'fl 02/3020', 'contrato 02/0001']) {
      for (const fim of ['', ' 03/2020 1.200,00', ' 03/1020 1.200,00', ' fl 03/0001', ' fl 03/0001 1.200,00']) {
        const linha = `${palavra}01/2020 1.000,00 ${segunda} 1.100,00${fim}`;
        for (const virgulaPrimeiro of [false, true]) {
          const { lidas, ambigua } = lerLinhaCnis(linha, { virgulaPrimeiro });
          assert.ok(ambigua || lidas.length === linha.match(/,00/g).length, linha);
        }
      }
    }
  }
  for (const trecho of ['fl 01/0012 1.000,00 ', 'fl 01/0012 ', 'contrato 1.000 1.000 1.000 01/0012 ', 'fl 01/2020 01/0012 ', 'nº 0101010101010101 01/0012 1500 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

const avisoDeSobra = (competencia, lido, ...valores) => `Competência ${competencia}: só o valor ${lido} foi lido, mas a linha também traz ${valores.join('; ')}. Confira no extrato se o valor lido é o da remuneração, e não o da contribuição paga, e se falta uma competência; corrija ou inclua à mão.`;
const avisoMalEscrita = (malEscritas, ...competencias) => `Linha com competência mal escrita (${malEscritas})${competencias.length ? `, ao lado de ${competencias.join(', ')}` : ''}: não foi possível saber de que mês é cada valor e a linha ficou de fora. Confira no extrato e inclua à mão.`;
const avisoDosDoisLados = (competencia, antes, depois) => `Competência ${competencia}: há um valor antes dela (${antes}) e outro depois (${depois}), não foi possível saber qual é a remuneração e a linha ficou de fora. Confira no extrato e inclua à mão.`;

test('REV38B-R6-OBS-01: valor que sobra na linha é avisado quando a competência dele está mal escrita', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão e variações: o primeiro valor continua importado, e o segundo é dito.
    for (const segunda of ['2/2020', 'O2/2020', '02/202O', '13/2020', '00/2020', '02/20200', '02/20', '02 /2020', 'fev/2020', '02.2020', 'l2/2020', '']) {
      const lido = ler(`01/2020 1.000,00 ${segunda} 1.100,00`);
      assert.deepEqual(lidasNaLinha(lido), ['2020-01 1000.00'], `${modo}: ${segunda}`);
      assert.deepEqual(avisosDaLinha(lido), [avisoDeSobra('01/2020', '1.000,00', '1.100,00')], `${modo}: ${segunda}`);
      assert.equal(lido.linhasDeFora, 1, `${modo}: ${segunda}`);
    }
    const casos = {
      // Mesmo valor nos dois meses, negativo, outros formatos, vários e em linha com mais de uma competência.
      '01/2020 1.000,00 2/2020 1.000,00': [['2020-01 1000.00'], [avisoDeSobra('01/2020', '1.000,00', '1.000,00')]],
      '01/2020 1.000,00 2/2020 -1.100,00': [['2020-01 1000.00'], [avisoDeSobra('01/2020', '1.000,00', '-1.100,00')]],
      '01/2020 1.000,00 2/2020 R$ 1,100.00': [['2020-01 1000.00'], [avisoDeSobra('01/2020', '1.000,00', '1,100.00')]],
      '01/2020 1,00 2/2020 2,00 3/2020 3,00': [['2020-01 1.00'], [avisoDeSobra('01/2020', '1,00', '2,00', '3,00')]],
      '01/2020 1,00 2/2020 2,00 3/2020 3,00 4/2020 4,00 5/2020 5,00': [['2020-01 1.00'], [avisoDeSobra('01/2020', '1,00', '2,00', '3,00', '4,00 e outros')]],
      '01/2020 1.000,00 O2/2020 1.100,00 03/2020 1.200,00': [['2020-01 1000.00', '2020-03 1200.00'], [avisoDeSobra('01/2020', '1.000,00', '1.100,00')]],
      '01/2020 1.000,00 02/2020 1.100,00 3/2020 1.200,00': [['2020-01 1000.00', '2020-02 1100.00'], [avisoDeSobra('02/2020', '1.100,00', '1.200,00')]]
    };
    for (const [linha, [lidas, avisos]] of Object.entries(casos)) {
      assert.deepEqual(lidasNaLinha(ler(linha)), lidas, `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), avisos, `${modo}: ${linha}`);
    }
    // Primeiro valor negativo ou zerado: nada entra, e o que sobrou também é dito.
    assert.deepEqual(lidasNaLinha(ler('01/2020 -1.000,00 2/2020 1.100,00')), [], modo);
    assert.equal(avisosDaLinha(ler('01/2020 -1.000,00 2/2020 1.100,00')).length, 2, modo);
    assert.deepEqual(avisosDaLinha(ler('01/2020 0,00 2/2020 1.100,00')), [avisoDeSobra('01/2020', '0,00', '1.100,00')], modo);
    // Zero, percentual, horário, documento, data e norma não são remuneração perdida.
    for (const resto of ['0,00', '11,00%', '7,50 %', 'às 14.30', 'v. 5.10', 'NIT 123.45678.90-1', 'CPF 123.456.789-00', 'pago em 10/02/2020', 'Lei 8.212,8.213/91', 'PREM-EXT', 'fl 05/1234', 'página 300', 'ref. 01/2020']) {
      const lido = ler(`01/2020 1.000,00 ${resto}`);
      assert.deepEqual(lidasNaLinha(lido), ['2020-01 1000.00'], `${modo}: ${resto}`);
      assert.deepEqual(avisosDaLinha(lido), [], `${modo}: ${resto}`);
      assert.equal(lido.linhasDeFora, 0, `${modo}: ${resto}`);
    }
    // Arquivo inteiro assim: o teto de avisos vale.
    const muitas = ler('02/2020 1.000,00 3/2020 1.100,00\n'.repeat(500));
    assert.equal(muitas.avisos.filter(aviso => aviso.includes('só o valor')).length, 20, modo);
    assert.ok(muitas.avisos.includes('Mais 480 competências têm outro valor na linha e foram lidas só em parte. Confira também nelas se o valor lido é o da remuneração, e não o da contribuição paga.'), modo);
    assert.equal(muitas.linhasDeFora, 500, modo);
  }
  for (const trecho of ['2/2020 1.000,00 ', '1,50 ', '1,50% ', '01/2020 1,50 1,50 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R7-OBS-01: competência mal escrita não leva o valor ao mês vizinho', () => {
  const deFora = (modo, ler, linha, aviso) => {
    const lido = ler(linha);
    assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${linha}`);
    assert.deepEqual(avisosDaLinha(lido), [aviso], `${modo}: ${linha}`);
    assert.equal(lido.linhasDeFora, 1, `${modo}: ${linha}`);
  };
  // Cada forma de escrever fevereiro de 2020 (ou nenhum mês) que não é "02/2020".
  const formas = [
    '2/2020', 'O2/2020', 'o2/2020', '02/202O', '02/2O2O', 'O2/2O20', 'l2/2020', 'I2/2020', '0Z/2020', '\u041e2/2020', 'lO/2020', '13/2020', '00/2020', '22/2020', '02 /2020', '02/ 2020', '2 / 2020', '02\\2020', '02\u20442020', '02\uff0f2020',
    '02/20200', '02/202', '002/2020', '2020/02', '2020-02', '02.2020', '2-2020', '13-2020', '02/20', 'fev/2020', 'FEV/2020', 'fev/20', 'fev-2020', 'fev./2020', 'Fev 2020', 'fevereiro/2020', 'mar\u00e7o/2020', '2/2109', '2/0220'
  ];
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    for (const forma of formas) {
      deFora(modo, ler, `01/2020 ${forma} 1.100,00`, avisoMalEscrita(forma, '01/2020'));
      deFora(modo, ler, `${forma} 1.000,00 03/2020`, avisoMalEscrita(forma, '03/2020'));
      deFora(modo, ler, `${forma} 1.000,00 01/2020 1.100,00`, avisoMalEscrita(forma, '01/2020'));
      deFora(modo, ler, `01/2020 ${forma} 1.100,00 03/2020 1.200,00`, avisoMalEscrita(forma, '01/2020', '03/2020'));
      // Sozinha na linha, com valor: antes, a linha sumia.
      deFora(modo, ler, `${forma} 1.100,00`, avisoMalEscrita(forma));
      // Depois de um valor que já tem dono, o primeiro continua importado e o dela é dito.
      const parcial = ler(`01/2020 1.000,00 ${forma} 1.100,00`);
      assert.deepEqual(lidasNaLinha(parcial), ['2020-01 1000.00'], `${modo}: ${forma}`);
      assert.deepEqual(avisosDaLinha(parcial), [avisoDeSobra('01/2020', '1.000,00', '1.100,00')], `${modo}: ${forma}`);
    }
    const linhas = {
      // Reproduções da revisão com outros formatos e posições.
      '1.000,00 2/2020 1.100,00 03/2020': ['2/2020', '03/2020'], '1.000,00 01/2020 2/2020': ['2/2020', '01/2020'], '01/2020 PREM-EXT 2/2020 1.100,00': ['2/2020', '01/2020'], '01/2020 1.500 2/2020 1.100,00': ['2/2020', '01/2020'],
      '01/2020 2/2020 1.500': ['2/2020', '01/2020'], '01/2020 2/2020 -1.100,00': ['2/2020', '01/2020'], '01/2020 2/2020 1 100,00': ['2/2020', '01/2020'], '1.500 2/2020 03/2020': ['2/2020', '03/2020'], '01/2018-2/2019 1.000,00': ['2/2019', '01/2018'],
      '2/2020 1.000,00 3/2020 1.100,00 04/2020 1.200,00': ['2/2020, 3/2020', '04/2020'], '1/2020 1,00 2/2020 2,00 3/2020 3,00 4/2020 4,00': ['1/2020, 2/2020, 3/2020 e outras'], '10/12/2026 2/2020 1.500,00': ['2/2020'],
      'Folha 2/2020 1.100,00 01/2020': ['2/2020', '01/2020'], 'fl 3 2/2020 1.100,00 01/2020': ['2/2020', '01/2020']
    };
    for (const [linha, [mal, ...bem]] of Object.entries(linhas)) deFora(modo, ler, linha, avisoMalEscrita(mal, ...bem));
    // Valor dos dois lados da única competência: não dá para saber qual é o dela.
    for (const [linha, antes, depois] of [['1.000,00 01/2020 1.100,00', '1.000,00', '1.100,00'], ['Fevereiro 1.000,00 01/2020 1.100,00', '1.000,00', '1.100,00'], ['1.000,00 01/2020 1.500', '1.000,00', '1.500'], ['0,00 01/2020 1.100,00', '0,00', '1.100,00'], ['1 500,00 01/2020 900,00', '1 500,00', '900,00']]) {
      deFora(modo, ler, linha, avisoDosDoisLados('01/2020', antes, depois));
    }
    // Percentual e horário antes não são o outro valor nem tomam o lugar da remuneração.
    for (const antes of ['11,00%', '7,50 %', '14.30', 'v. 5.10']) {
      assert.deepEqual(lidasNaLinha(ler(`${antes} 02/2020 1.000,00`)), ['2020-02 1000.00'], `${modo}: ${antes}`);
      assert.deepEqual(avisosDaLinha(ler(`${antes} 02/2020 1.000,00`)), [], `${modo}: ${antes}`);
    }
    // Sem valor próprio, a mal escrita é citada; com número fora do formato, o aviso é o do número.
    const semValor = ler('01/2020 1.000,00 2/2020');
    assert.deepEqual(lidasNaLinha(semValor), ['2020-01 1000.00'], modo);
    assert.deepEqual(avisosDaLinha(semValor), ['1 competência está sem remuneração legível e não foi importada (2/2020).'], modo);
    assert.deepEqual(avisosDaLinha(ler('01/2020 1.000,00 2/2020 1.500')), [avisoForaDoFormato('2/2020', '1.500')], modo);

    // Linha legítima: número de documento, parcela, data, norma, NIT e texto não são competência mal escrita.
    for (const outro of ['contrato 5/2019', 'Contrato nº 5/2019', 'processo 45/2020', 'NF 3/2020', 'fl 2/2020', 'nº 7/2020', 'parcela 02/12', 'Parcela: 02/12', 'em 05/12', '5/1234', 'Tel. 11-3456', 'pago em 5/3/2020', '2020-02-10', '10.02.2020', 'Portaria 5/2020', 'EC 103/2019', 'LC 142/2013', 'NIT 123.45678.90-1', 'CPF 123.456.789-00', '1/12 avos', 'Marcos 2020', 'Outubro', 'maio 5', 'Set-Point 20', 'IREC-LC123', 'S/A', 'página 1/6', 'versão 2.2020.1']) {
      for (const linha of [`${outro} 02/2020 1.000,00`, `02/2020 ${outro} 1.000,00`, `02/2020 1.000,00 ${outro}`]) {
        const lido = ler(linha);
        assert.deepEqual(lidasNaLinha(lido), ['2020-02 1000.00'], `${modo}: ${linha}`);
        assert.deepEqual(avisosDaLinha(lido), [], `${modo}: ${linha}`);
        assert.equal(lido.linhasDeFora, 0, `${modo}: ${linha}`);
      }
    }
    for (const linha of ['Página 1/2020', 'emitido 2/2020', '2/2020 0,00', '2/2020 11,00%', '1/2018 a 12/2019', '01/2018 a 2/2019', 'contrato 5/2019 taxa 10,00']) {
      assert.deepEqual(lidasNaLinha(ler(linha)), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
    // Teto de avisos, por motivo.
    const muitas = ler(`${'01/2020 2/2020 1.100,00\n'.repeat(30)}${'1.000,00 01/2020 1.100,00\n'.repeat(21)}`);
    assert.equal(muitas.avisos.filter(aviso => aviso.startsWith('Linha com competência mal escrita')).length, 20, modo);
    assert.ok(muitas.avisos.includes('Mais 10 linhas com competência mal escrita ficaram de fora pelo mesmo motivo.'), modo);
    assert.ok(muitas.avisos.includes('Mais 1 linha com valor antes e depois da competência ficou de fora pelo mesmo motivo.'), modo);
    assert.equal(muitas.linhasDeFora, 51, modo);
  }
  // Com traço, "02-2020" é competência no texto simples; no extrato, conta como mal escrita.
  assert.deepEqual(lidasNaLinha(leiturasDoCnis.texto('01/2020 1.000,00 02-2020 1.100,00')), ['2020-01 1000.00', '2020-02 1100.00']);
  assert.deepEqual(avisosDaLinha(leiturasDoCnis.extrato('01/2020 02-2020 1.100,00')), [avisoMalEscrita('02-2020', '01/2020')]);
  // Nada aproveitável: o erro diz qual competência não foi entendida.
  for (const parse of [parseCnisText, parseCnisExtrato]) assert.throws(() => parse('2/2020 1.100,00'), /Nenhuma competência.*Linha com competência mal escrita \(2\/2020\)/);
  for (const trecho of ['2/2020 1.000,00 ', 'O2/2020 ', '02/20 ', 'fev/20 ', '02 / ', '2020/02 ', 'contrato 5/2019 ', '1.000,00 01/2020 ', 'O', 'fev', '02-', '2/2', 'parcela 02/12 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R6-OBS-02: em linha com documento, o número fora do formato depois de uma palavra conta como valor', () => {
  const ambigua = (...competencias) => [`Linha com várias competências (${competencias.join(', ')}): não foi possível saber qual valor é de cada uma e a linha ficou de fora. Confira no extrato e inclua à mão.`];
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão e variações: 1.100,00 é do documento e não passa para 01/2020.
    const duvidosas = {
      '01/2020 PREM 1.500 fl 02/3020 1.100,00': ['01/2020', '02/3020'], '01/2020 Salário: 1.500 contrato nº 05/1234 parcela 1.100,00': ['01/2020', '05/1234'],
      '01/2020 PREM 1500 fl 02/3020 1.100,00': ['01/2020', '02/3020'], '01/2020 PREM -1.500 fl 02/3020 1.100,00': ['01/2020', '02/3020'], '01/2020 PREM R$ 1234.567,89 fl 02/3020 1.100,00': ['01/2020', '02/3020'],
      '01/2020 ref. salário base 1,500 PEXT fl 02/3020 1.100,00': ['01/2020', '02/3020'], '01/2020 PREM 1.500 fl 02/3020 1.100,00 03/2020 1.200,00': ['01/2020', '02/3020', '03/2020'], '01/2020 cód. 123 fl 05/1234 1.000,00': ['01/2020', '05/1234']
    };
    for (const [linha, competencias] of Object.entries(duvidosas)) {
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(lido), ambigua(...competencias), `${modo}: ${linha}`);
      assert.equal(lido.linhasDeFora, 1, `${modo}: ${linha}`);
    }
    // Número improvável repetido, com um valor antes e outro depois: desde a R7-OBS-01, a linha fica de fora.
    const repetido = ler('Folha 1.100,00 02/3020 Empresa 02/3020 1.200,00');
    assert.deepEqual(lidasNaLinha(repetido), [], modo);
    assert.deepEqual(avisosDaLinha(repetido), [avisoDosDoisLados('02/3020', '1.100,00', '1.200,00')], modo);
    assert.equal(repetido.linhasDeFora, 1, modo);
    // Palavra, documento, data ou número curto entre os dois não são valor.
    for (const meio of ['PREM-EXT', 'CPF 123.456.789-00', 'parcela 2', '13º salário', 'de 10/02/2020', '']) {
      const linha = `01/2020 ${meio} contrato 05/1234 1.000,00`;
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-01 1000.00'], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
    }
  }
  for (const trecho of ['PREM 1.500 fl 01/0012 ', 'PREM 15 fl 01/0012 ', '01/2020 PREM 1.500 fl 01/0012 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

/** PDF mínimo com camada de texto, uma linha por linha do extrato. */
function pdfSintetico(linhas) {
  const escrito = linhas.map(linha => `(${linha.replace(/[\\()]/g, '\\$&')}) Tj T*`).join('\n');
  const conteudo = Buffer.from(`BT /F1 9 Tf 12 TL 40 800 Td\n${escrito}\nET`, 'latin1');
  const objetos = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${conteudo.length}>>\nstream\n${conteudo.toString('latin1')}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>'];
  let pdf = '%PDF-1.4\n';
  const posicoes = objetos.map((objeto, indice) => { const posicao = pdf.length; pdf += `${indice + 1} 0 obj\n${objeto}\nendobj\n`; return String(posicao).padStart(10, '0'); });
  const inicio = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${posicoes.map(posicao => `${posicao} 00000 n \n`).join('')}trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${inicio}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}
const CABECALHO_DO_PDF = ['Extrato Previdenciário de contribuição e remuneração do segurado, com relações previdenciárias', 'Segurada Teste, documento sintético da empresa de teste, sem dados de pessoa real', '11.111.111/0001-11 Empresa Teste 01/01/2018', 'Remunerações'];

test('REV38B-R7-OBS-02: no leiaute de contribuinte individual, entra o salário de contribuição, não a contribuição', async () => {
  const { analisarEntradaCnis } = await import('../lib/http/calc-routes.mjs');
  const avisoDoSalario = (total, competencia, salario, contribuicao, lidasAssim = '') => `${total} ${total === 1 ? 'competência traz' : 'competências trazem'} data de pagamento, contribuição e salário de contribuição, como no extrato de contribuinte individual: foi lido o salário de contribuição, e não a contribuição paga (em ${competencia}, ${salario}, e não ${contribuicao}).${lidasAssim && ` Competências lidas assim: ${lidasAssim}.`} Confira no extrato.`;
  const avisosDoLeiaute = lido => lido.avisos.filter(aviso => /data de pagamento, contribuição/.test(aviso));
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Data de pagamento e dois valores, um deles 5%, 10%, 11% ou 20% do outro: o salário é o maior.
    const inequivocas = {
      '01/2018 10/01/2018 104,94 954,00 IREC-LC123': ['954.00', '954,00', '104,94'], '01/2018 10/01/2018 47,70 954,00': ['954.00', '954,00', '47,70'], '01/2018 10/01/2018 1.129,16 5.645,80': ['5645.80', '5.645,80', '1.129,16'],
      '01/2018 10/01/2018 95,40 954,00': ['954.00', '954,00', '95,40'], '01/2018 10/01/2018 R$ 104,94 R$ 954,00': ['954.00', '954,00', '104,94'], '"01/2018";"10/01/2018";"104,94";"954,00"': ['954.00', '954,00', '104,94'],
      '01/2018 10/01/2018 954,00 104,94': ['954.00', '954,00', '104,94'], '01/2018 10/01/2018 100,00 909,09': ['909.09', '909,09', '100,00'], '01/2018 10/01/2018 104,94 954,00 0,00': ['954.00', '954,00', '104,94']
    };
    for (const [linha, [salario, lido, contribuicao]] of Object.entries(inequivocas)) {
      const leitura = ler(linha);
      assert.deepEqual(lidasNaLinha(leitura), [`2018-01 ${salario}`], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(leitura), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDoLeiaute(leitura), [avisoDoSalario(1, '01/2018', lido, contribuicao)], `${modo}: ${linha}`);
      assert.equal(leitura.linhasDeFora, 0, `${modo}: ${linha}`);
    }
    // Duas competências por linha, e ao lado de competência mal escrita.
    const colunas = ler('01/2018 10/01/2018 104,94 954,00 IREC-LC123 02/2018 15/02/2018 190,80 954,00');
    assert.deepEqual(lidasNaLinha(colunas), ['2018-01 954.00', '2018-02 954.00'], modo);
    assert.deepEqual(avisosDoLeiaute(colunas), [avisoDoSalario(2, '01/2018', '954,00', '104,94', '01/2018, 02/2018')], modo);
    const vizinha = ler('01/2018 10/01/2018 104,94 954,00 2/2018 10/02/2018 104,94 954,00');
    assert.deepEqual(lidasNaLinha(vizinha), ['2018-01 954.00'], modo);
    assert.deepEqual(avisosDaLinha(vizinha), [avisoDeSobra('01/2018', '954,00', '104,94', '954,00')], modo);
    // Sem data, sem a conta das alíquotas ou com mais valores, há dúvida: entra o primeiro, e o aviso diz o que conferir.
    const duvidosas = {
      '01/2018 104,94 954,00 IREC-LC123': ['954,00'], '01/2018 10/01/2018 104,94 960,00': ['960,00'], '01/2018 10/01/2018 104,94 954,00 12,00': ['954,00', '12,00'], '01/2018 pago em 10/01/2018 104,94 954,00': ['954,00'], '01/2018 10/01/2018 104,94 PREM 954,00': ['954,00']
    };
    for (const [linha, sobras] of Object.entries(duvidosas)) {
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2018-01 104.94'], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [avisoDeSobra('01/2018', '104,94', ...sobras)], `${modo}: ${linha}`);
      assert.deepEqual(avisosDoLeiaute(ler(linha)), [], `${modo}: ${linha}`);
    }
    // Da 21ª em diante só há contagem, e ela também diz o que conferir.
    const muitas = ler(Array.from({ length: 24 }, (_, i) => `${String((i % 12) + 1).padStart(2, '0')}/${2018 + Math.floor(i / 12)} 104,94 954,00`).join('\n'));
    assert.equal(muitas.avisos.filter(aviso => aviso.includes('só o valor')).length, 20, modo);
    assert.ok(muitas.avisos.includes('Mais 4 competências têm outro valor na linha e foram lidas só em parte. Confira também nelas se o valor lido é o da remuneração, e não o da contribuição paga.'), modo);
    // Linha comum com data e um valor só não muda.
    assert.deepEqual(lidasNaLinha(ler('02/2020 10/03/2020 1.500,00')), ['2020-02 1500.00'], modo);
  }
  // Reprodução da revisão: PDF de 12 linhas, em que todas entravam com a contribuição.
  const linhas = Array.from({ length: 12 }, (_, i) => `${String(i + 1).padStart(2, '0')}/2018    10/${String(i + 1).padStart(2, '0')}/2018    104,94    954,00    IREC-LC123`);
  const lido = await analisarEntradaCnis({ filename: 'cnis-sintetico.pdf', base64: pdfSintetico([...CABECALHO_DO_PDF, ...linhas]).toString('base64') });
  assert.equal(lido.modo, 'texto');
  assert.deepEqual([...new Set(lido.competencias.map(item => item.salario))], ['954.00']);
  assert.equal(lido.competencias.length, 12);
  assert.deepEqual(avisosDoLeiaute(lido), [avisoDoSalario(12, '01/2018', '954,00', '104,94', `${Array.from({ length: 10 }, (_, i) => `${String(i + 1).padStart(2, '0')}/2018`).join(', ')} e mais 2`)]);
  assert.equal(lido.linhasDeFora, 0);
  // Limite declarado: a extração do PDF junta os espaços, e o código ao lado de valor menor que mil fica de fora.
  const comCodigo = await analisarEntradaCnis({ filename: 'cnis-sintetico.pdf', base64: pdfSintetico([...CABECALHO_DO_PDF, ...linhas, '01/2019    30    500,00', '02/2019    30    1.500,00']).toString('base64') });
  assert.ok(comCodigo.avisos.includes(avisoForaDoFormato('01/2019', '30 500,00')));
  assert.equal(comCodigo.competencias.at(-1).salario, '1500.00');
  for (const trecho of ['01/01/2018 104,94 954,00 01/2018 ', '10/01/2018 104,94 954,00 ', '10/01/2018 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R7-OBS-03: "nº" colado ao número continua sendo palavra de documento', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão: as duas primeiras ficavam de fora, e a terceira citava 05/1234 no aviso.
    const lidas = {
      'Benefício nº05/1234 01/2020 1.000,00': ['2020-01 1000.00'], '01/2020 1.000,00 Acordo nº05/1234 02/2020 1.100,00': ['2020-01 1000.00', '2020-02 1100.00'], '01/2020 1.000,00 nº05/1234': ['2020-01 1000.00'],
      'Benefício N°05/1234 01/2020 1.000,00': ['2020-01 1000.00'], 'contrato nº05/1234 01/2020 1.000,00': ['2020-01 1000.00'], '01/2020 nº05/1234 1.000,00': ['2020-01 1000.00'], 'nº05/1234 a nº06/1234 01/2020 1.000,00': ['2020-01 1000.00'],
      'Contrato nº12 05/1234 01/2020 1.000,00': ['2020-01 1000.00']
    };
    for (const [linha, esperado] of Object.entries(lidas)) {
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), esperado, `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(lido), [], `${modo}: ${linha}`);
      assert.equal(lido.linhasDeFora, 0, `${modo}: ${linha}`);
    }
    // Estas duas não eram lidas nem avisadas.
    for (const linha of ['1.500 nº05/1234 a 03/2020', '1.500 01/2020 EC 103/2019 nº05/1234']) {
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(lido), [avisoForaDoFormato(linha.match(/0[13]\/2020/)[0], '1.500')], `${modo}: ${linha}`);
      assert.equal(lido.linhasDeFora, 1, `${modo}: ${linha}`);
    }
  }
  // Colado a outro número, "nº" é dele. As demais palavras só valem separadas do número.
  assert.deepEqual(lerLinhaCnis('nº12 05/1234 1.000,00 01/2020').ambigua, ['05/1234', '01/2020']);
  assert.deepEqual(lerLinhaCnis('nºEmpresa 05/1234 1.000,00 01/2020').ambigua, ['05/1234', '01/2020']);
  for (const trecho of ['nº01/0012 ', 'nº1 01/0012 ', 'fl nº12 01/0012 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 390)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R4-OBS-02: traço colado à segunda data de um intervalo não vira sinal negativo', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão, com cada traço, colado ou não à primeira data.
    for (const traco of ['-', '\u2013', '\u2212', '\u2010', '\u2014']) {
      for (const separador of [` ${traco}`, traco, `${traco} `, ` ${traco} `]) {
        const intervalos = {
          [`01/03/2018${separador}31/12/2019`]: [], [`02/2020 1.000,00 pago em 01/03/2020${separador}31/03/2020`]: ['2020-02 1000.00'], [`02/2020 pago 01/03/2020${separador}31/03/2020 1.000,00`]: ['2020-02 1000.00']
        };
        for (const [linha, esperado] of Object.entries(intervalos)) {
          assert.deepEqual(lidasNaLinha(ler(linha)), esperado, `${modo}: ${linha}`);
          assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
        }
      }
    }
    // O sinal continua valendo na mesma linha, e número ligado por hífen a outro não é data.
    const negativo = ler('02/2020 \u20131.000,00 pago em 01/03/2020 \u201331/03/2020');
    assert.deepEqual(lidasNaLinha(negativo), [], modo);
    assert.match(avisosDaLinha(negativo).join(), /^Remuneração negativa \(-1\.000,00\)[^,]*$/, modo);
    assert.equal(avisosDaLinha(ler('02/2020 1.000,00 prot. 123-10/12/2026')).length, 1, modo);
  }
});

test('REV38B-R4-OBS-03: valor negativo entre aspas, depois de sinal ou com outros traços não entra como positivo', async () => {
  const tracos = ['-', '\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212', '\ufe58', '\ufe63', '\uff0d'];
  const negativo = /^Remuneração negativa \(-1\.000,00\) na competência 02\/2020 ignorada; confira no extrato\.$/;
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    for (const traco of tracos) {
      const valor = `${traco}1.000,00`;
      const grafias = [
        `02/2020 ${valor}`, `02/2020${valor}`, `02/2020:${valor}`, `02/2020: ${valor}`, `02/2020=${valor}`, `02/2020 [${valor}]`, `02/2020 {${valor}}`, `02/2020,${valor}`, `02/2020;${valor}`, `"02/2020";"${valor}"`, `02/2020,'${valor}'`,
        `02/2020,\u201c${valor}\u201d`, `02/2020,"${traco}R$ 1.000,00"`, `02/2020:${traco}R$ 1.000,00`, `02/2020 [${traco}R$1.000,00]`, `02/2020 R$ ${traco} 1.000,00`, `02/2020 R$${traco}1.000,00`, `02/2020;"R$ ${traco} 1.000,00"`, `${valor} 02/2020`
      ];
      for (const linha of grafias) {
        assert.deepEqual(lidasNaLinha(ler(linha)), [], `${modo}: ${linha}`);
        assert.equal(avisosDaLinha(ler(linha)).length, 1, `${modo}: ${linha}`);
        assert.match(avisosDaLinha(ler(linha))[0], negativo, `${modo}: ${linha}`);
      }
      // Separador, coluna vazia da planilha, intervalo e notações declaradas como positivas continuam iguais.
      const positivas = [`02/2020 ${traco} 1.000,00`, `02/2020${traco}R$ 1.000,00`, `02/2020 ${traco} R$ 1.000,00`, `02/2020 R$ ${traco} R$ 1.000,00`, `02/2020 1.000,00${traco}`, '02/2020 (1.000,00)', '02/2020 [1.000,00]', '02/2020,"R$ 1.000,00"', `02/2020 1.000,00 NIT 123.45678.90${traco}1`];
      for (const linha of positivas) {
        assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 1000.00'], `${modo}: ${linha}`);
        assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
      }
      for (const separador of [traco, ` ${traco}`, ` ${traco} `]) assert.deepEqual(avisosDaLinha(ler(`01/2018${separador}12/2019`)), [], `${modo}: intervalo com ${separador}`);
    }
  }
  const beneficio = parseCnisExtrato('01/2020 1.000,00\nBenefícios\nNB 123.456.789-0 01/02/2020 30/06/2020 R$ - 1.045,00');
  assert.equal(beneficio.beneficios[0].valor, null);
  const { analisarEntradaCnis } = await import('../lib/http/calc-routes.mjs');
  await assert.rejects(() => analisarEntradaCnis({ texto: '02/2020,"\u2014R$ 1.600,00"' }), /Nenhuma competência.*Remuneração negativa \(-1\.600,00\)/);
  for (const trecho of ['\u2212', '\u2014R$ ', 'R$ - ', 'R$-', '\u22121.', '"-']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R5-OBS-02: valor negativo com espaços do formato contábil, outros contextos ou sinal sobrescrito não entra como positivo', async () => {
  const tracos = ['-', '\u2013', '\u2014', '\u2212', '\uff0d', '\u207b', '\u208b'];
  const negativo = /^Remuneração negativa \(-1\.000,00\) na competência 02\/2020 ignorada; confira no extrato\.$/;
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    for (const traco of tracos) {
      const grafias = [`02/2020 ${traco}1.000,00`, `02/2020${traco}1.000,00`, `02/2020 R$ ${traco}1.000,00`];
      for (const espacos of [' '.repeat(4), ' '.repeat(20), '\t\t', '\u00a0'.repeat(6), '\u2009'.repeat(5)]) grafias.push(`02/2020 ${traco}R$${espacos}1.000,00`, `02/2020 R$ ${traco}${espacos}1.000,00`, `02/2020 R$${espacos}${traco} 1.000,00`, `02/2020 R$${espacos}${traco}1.000,00`);
      for (const abre of ['«', '‹', '„', '‚', '<', '>', '/', '|', '"', '(', '[', '*', '_', '\\', '`']) grafias.push(`02/2020 ${abre}${traco}R$ 1.000,00`, `02/2020 ${abre}${traco}1.000,00`);
      grafias.push(`02/2020/${traco}R$ 1.000,00`, `02/2020 «${traco}R$ 1.000,00»`, `<td>02/2020</td><td>${traco}R$ 1.000,00</td>`);
      for (const linha of grafias) {
        const lido = ler(linha);
        assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${JSON.stringify(linha)}`);
        assert.equal(avisosDaLinha(lido).length, 1, `${modo}: ${JSON.stringify(linha)}`);
        assert.match(avisosDaLinha(lido)[0], negativo, `${modo}: ${JSON.stringify(linha)}`);
      }
      // Separadores e notações declaradas como positivas continuam iguais.
      const positivas = [
        '02/2020 (1.000,00)', `02/2020 1.000,00${traco}`, `02/2020 ${traco} 1.000,00`, `02/2020${traco}R$ 1.000,00`, `02/2020 ${traco} R$    1.000,00`, `02/2020 Empresa S.A.${traco}R$ 1.000,00`, `02/2020 (ref.)${traco}R$ 1.000,00`,
        `02/2020 «Empresa»${traco}R$ 1.000,00`, `02/2020 ${traco}${traco}${traco}R$ 1.000,00`, '02/2020 R$      1.000,00', '«02/2020» «R$ 1.000,00»'
      ];
      for (const linha of positivas) {
        assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 1000.00'], `${modo}: ${linha}`);
        assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${linha}`);
      }
      assert.deepEqual(avisosDaLinha(ler(`01/03/2018 ${traco}31/12/2019`)), [], `${modo}: intervalo com ${traco}`);
    }
    assert.deepEqual(lidasNaLinha(ler('02/2020 (1.500,00)')), ['2020-02 1500.00'], modo);
    assert.deepEqual(lidasNaLinha(ler('02/2020 1.500,00-')), ['2020-02 1500.00'], modo);
  }
  const beneficio = parseCnisExtrato('01/2020 1.000,00\nBenefícios\nNB 123.456.789-0 01/02/2020 30/06/2020 -R$      1.045,00');
  assert.equal(beneficio.beneficios[0].valor, null);
  for (const trecho of ['-R$', '-R$      ', `R$${' '.repeat(20)}-`, `R$ -${' '.repeat(20)}`, ' '.repeat(20), '\u207b', '«-', '14.30 ']) {
    for (const inicio of ['02/2020 ', '10/12/2026 1,50 R$']) {
      const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas(inicio, trecho, 395)));
      assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(inicio + trecho)} levou ${Math.round(ms)} ms`);
    }
  }
});

test('REV38B-R6-OBS-03: sinal invisível e "(-)" não deixam entrar valor negativo como positivo', () => {
  const negativo = ['Remuneração negativa (-1.000,00) na competência 02/2020 ignorada; confira no extrato.'];
  const invisiveis = ['\u00ad', '\u200b', '\u200d', '\u2060', '\ufeff', '\u200e', '\u202a', '\ufe0e', '\u0001', '\u200b\u2060'];
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // O hífen invisível vale como traço, e caractere invisível não separa o sinal do número nem do "R$".
    const grafias = ['\u00ad1.000,00', '\u00adR$ 1.000,00', 'R$ \u00ad1.000,00', 'R$\u00ad 1.000,00', '"\u00ad1.000,00"'];
    for (const traco of ['-', '\u2013', '\u2212', '\u00ad']) {
      for (const invisivel of invisiveis) grafias.push(`${traco}${invisivel}1.000,00`, `${traco}${invisivel}R$ 1.000,00`, `R$ ${traco}${invisivel}1.000,00`, `R$${invisivel}${traco}1.000,00`, `${invisivel}${traco}1.000,00`);
      grafias.push(`(${traco}) 1.000,00`, `(${traco})1.000,00`, `(${traco} 1.000,00)`, `(${traco}1.000,00)`, `( ${traco} ) 1.000,00`, `(${traco}) R$ 1.000,00`, `R$ (${traco}) 1.000,00`, `R$ (${traco} 1.000,00)`, `(${traco} R$ 1.000,00)`, `PREM (${traco})   1.000,00`);
    }
    for (const grafia of grafias) {
      for (const linha of [`02/2020 ${grafia}`, `${grafia} 02/2020`]) {
        assert.deepEqual(lidasNaLinha(ler(linha)), [], `${modo}: ${JSON.stringify(linha)}`);
        assert.deepEqual(avisosDaLinha(ler(linha)), negativo, `${modo}: ${JSON.stringify(linha)}`);
      }
    }
    // Valor legítimo: separador, notações declaradas como positivas, coluna vazia e caractere invisível sem sinal.
    const positivas = [
      '02/2020 \u00ad 1.000,00', 'Empre\u00adsa Teste 02/2020 1.000,00', '02/2020\u200b1.000,00', '02/2020 \u200b1.000,00', '02/2020 R$\u200b1.000,00', '02/2020 1.000,00\u200b', '02/2020 (1.000,00)', '02/2020 (R$ 1.000,00)', '02/2020 1.000,00-', '02/2020 1.000,00 (-)',
      '02/2020 (ref. - 1.000,00)', '02/2020 (PREM) 1.000,00', `02/2020 -R$${' '.repeat(21)}1.000,00`, '01/03/2018 \u00ad31/12/2019 02/2020 1.000,00'
    ];
    for (const linha of positivas) {
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 1000.00'], `${modo}: ${JSON.stringify(linha)}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${JSON.stringify(linha)}`);
    }
    assert.deepEqual(lidasNaLinha(ler('01/2020 1.000,00 (-) 02/2020 1.100,00')), ['2020-01 1000.00', '2020-02 1100.00'], `${modo}: "(-)" de coluna vazia`);
  }
  const beneficio = parseCnisExtrato('01/2020 1.000,00\nBenefícios\nNB 123.456.789-0 01/02/2020 30/06/2020 (-) 1.045,00');
  assert.equal(beneficio.beneficios[0].valor, null);
  assert.ok(beneficio.avisos.includes('Valor negativo (-1.045,00) na seção de benefícios ignorado; confira no extrato.'));
  for (const trecho of ['\u00ad', '\u200b', '-\u00ad', '-\u200b', '(\u200b', '(-', '(-) ', `(${' '.repeat(20)}`, `(-${' '.repeat(20)})`, 'R$ (-) ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R6-OBS-03: milhar separado por espaço não entra só com os três últimos algarismos', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const foraDoFormato = {
      '1 500,00': '1 500,00', '1\u00a0500,00': '1 500,00', '1\u202f500,00': '1 500,00', '1\u2009500,00': '1 500,00', '1\u200b500,00': '1 500,00', '10 500,00': '10 500,00', '1 234 567,89': '1 234 567,89', '1 500.00': '1 500.00', '1 234.567,89': '1 234.567,89',
      'R$ 1 500,00': '1 500,00', '-1 500,00': '-1 500,00', '(-) 1 500,00': '-1 500,00', '1. 500,00': '1. 500,00', 'PREM 1 500,00': '1 500,00', 'Lei 1 500,00': '1 500,00'
    };
    for (const [escrito, valor] of Object.entries(foraDoFormato)) {
      for (const linha of [`02/2020 ${escrito}`, `${escrito} 02/2020`]) {
        const lido = ler(linha);
        assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${JSON.stringify(linha)}`);
        assert.deepEqual(avisosDaLinha(lido), [avisoForaDoFormato('02/2020', valor)], `${modo}: ${JSON.stringify(linha)}`);
        assert.equal(lido.linhasDeFora, 1, `${modo}: ${JSON.stringify(linha)}`);
      }
    }
    // Várias competências, data completa, sobra e valor antes da primeira competência.
    assert.deepEqual(avisosDaLinha(ler('01/2020 1 500,00 02/2020 1 600,00')), [avisoForaDoFormato('01/2020', '1 500,00'), avisoForaDoFormato('02/2020', '1 600,00')], modo);
    assert.deepEqual(avisosDaLinha(ler('10/12/2026 1 500,00')), [avisoForaDoFormato('12/2026', '1 500,00')], modo);
    assert.deepEqual(avisosDaLinha(ler('02/2020 1.000,00 3/2020 1 100,00')), [avisoDeSobra('02/2020', '1.000,00', '1 100,00')], modo);
    assert.deepEqual(avisosDaLinha(ler('02/2020 PREM 1 500,00 900,00')), [avisoDeSobra('02/2020', '900,00', '1 500,00')], modo);
    assert.match(avisosDaLinha(ler('1 500,00 01/2020 1.100,00 02/2020 1.200,00')).join(), /^Linha com várias competências \(01\/2020, 02\/2020\)[^,]*$/, modo);
    assert.match(avisosDaLinha(ler('01/2020 1.000,00 fl 05/1234 1 500,00')).join(), /^Linha com várias competências \(01\/2020, 05\/1234\)[^,]*$/, modo);
    // Colunas legítimas ao lado do valor continuam sendo lidas.
    const lidas = {
      '1 02/2020 500,00': '500.00', '02/2020 500,00': '500.00', '02/2020  1  500,00': '500.00', '02/2020 1\t500,00': '500.00', '02/2020 001 500,00': '500.00', '02/2020 2019 500,00': '500.00', '02/2020 30 1.500,00': '1500.00', '02/2020 1 50,00': '50.00',
      '02/2020 1.500,00 30': '1500.00', '02/2020 CPF 123.456.789-1 500,00': '500.00', '02/2020 fl 05/12 500,00': '500.00', '02/2020 1) 500,00': '500.00', '02/2020 1.500,00 1 500': '1500.00'
    };
    for (const [linha, salario] of Object.entries(lidas)) {
      assert.deepEqual(lidasNaLinha(ler(linha)), [`2020-02 ${salario}`], `${modo}: ${JSON.stringify(linha)}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${JSON.stringify(linha)}`);
    }
  }
  const beneficio = parseCnisExtrato('01/2020 1.000,00\nBenefícios\nNB 123.456.789-0 01/02/2020 30/06/2020 1 045,00');
  assert.equal(beneficio.beneficios[0].valor, null);
  assert.ok(beneficio.avisos.includes('Valor (1 045,00) na seção de benefícios não reconhecido; confira no extrato.'));
  for (const trecho of ['1 ', '1 1', '1 111', '1 111 111 111 ', '1 111,', '-1 111,', '1. ', '1 500,00 ', '1\u200b111', '01/2020-1 111,', '01/2020 1 500,00 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R7-OBS-04: algarismos do indicador ("IREC-LC123") não são milhar nem número solto', () => {
  const ambigua = (...competencias) => [`Linha com várias competências (${competencias.join(', ')}): não foi possível saber qual valor é de cada uma e a linha ficou de fora. Confira no extrato e inclua à mão.`];
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão e variações: o indicador antes, depois ou entre colunas.
    const lidas = {
      '01/2020 IREC-LC123 998,00': ['2020-01 998.00'], '01/2020 PREM-EXT IREC-LC123 filial 02/0001 1.000,00': ['2020-01 1000.00'], 'IREC-LC123 998,00 01/2020': ['2020-01 998.00'], '01/2020 998,00 IREC-LC123': ['2020-01 998.00'],
      '01/2020 PSC-MEN-SM-EC103 998,00': ['2020-01 998.00'], '01/2020 IREC-LC123 998,00 02/2020 IREC-LC123 700,00 03/2020 IREC-LC123 1.000,00': ['2020-01 998.00', '2020-02 700.00', '2020-03 1000.00'],
      '01/2020 998,00 IREC-LC123 02/2020 700,00 IREC-LC123': ['2020-01 998.00', '2020-02 700.00'], '01/2020 IREC-LC123 contrato 05/1234 998,00': ['2020-01 998.00']
    };
    for (const [linha, esperado] of Object.entries(lidas)) {
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), esperado, `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(lido), [], `${modo}: ${linha}`);
    }
    // Arquivo inteiro com o indicador antes de valor menor que mil: era recusado.
    assert.equal(ler(Array.from({ length: 12 }, (_, i) => `${String(i + 1).padStart(2, '0')}/2020 IREC-LC123 998,00`).join('\n')).competencias.length, 13, modo);
    // O que não é indicador continua de fora, com aviso: código solto, milhar com espaço e "R$" lido como "RS".
    for (const [escrito, valor] of Object.entries({ '1 500,00': '1 500,00', '30 500,00': '30 500,00', '123 998,00': '123 998,00', 'IREC-LC123 1 500,00': '1 500,00', 'RS1 500,00': '1 500,00', 'RS150 500,00': '150 500,00', 'PREM1 500,00': '1 500,00' })) {
      assert.deepEqual(lidasNaLinha(ler(`02/2020 ${escrito}`)), [], `${modo}: ${escrito}`);
      assert.deepEqual(avisosDaLinha(ler(`02/2020 ${escrito}`)), [avisoForaDoFormato('02/2020', valor)], `${modo}: ${escrito}`);
    }
    for (const meio of ['cód. 123', 'PREM 1500', 'PREM1500', 'RS150', 'PREM1.500', '1.500 IREC-LC123']) assert.deepEqual(avisosDaLinha(ler(`01/2020 ${meio} fl 05/1234 1.000,00`)), ambigua('01/2020', '05/1234'), `${modo}: ${meio}`);
  }
  for (const trecho of ['LC123 ', 'LC123', 'LC1 111 ', 'RS111 111 ', 'LC123 fl 01/0012 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R7-OBS-06: caractere usado como marca interna e separadores raros de milhar não mudam o valor lido', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // U+E000 no texto é invisível: não esconde o valor, o sinal nem o aviso de sobra.
    for (const linha of ['02/2020 \ue0001.000,00', '02/2020 PREM \ue0001.000,00', '\ue0001.000,00 02/2020', '02/2020 R$\ue0001.000,00', '\ue00002/2020 1.000,00']) {
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 1000.00'], `${modo}: ${JSON.stringify(linha)}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [], `${modo}: ${JSON.stringify(linha)}`);
    }
    assert.deepEqual(avisosDaLinha(ler('02/2020 -\ue0001.000,00')), ['Remuneração negativa (-1.000,00) na competência 02/2020 ignorada; confira no extrato.'], modo);
    assert.deepEqual(avisosDaLinha(ler('01/2020 1.000,00 PREM \ue0001.100,00')), [avisoDeSobra('01/2020', '1.000,00', '1.100,00')], modo);
    // Separadores de milhar que entravam como 500,00: fora, com aviso.
    for (const separador of ['\ue000', "'", '\u2019', '\u200b\u200b', '\u3000', '\u205f', '\u1680', ' \u200b', '\u200b ']) {
      assert.deepEqual(lidasNaLinha(ler(`02/2020 1${separador}500,00`)), [], `${modo}: ${JSON.stringify(separador)}`);
      assert.deepEqual(avisosDaLinha(ler(`02/2020 1${separador}500,00`)), [avisoForaDoFormato('02/2020', '1 500,00')], `${modo}: ${JSON.stringify(separador)}`);
    }
    // Aspas simples de coluna não são separador de milhar.
    for (const linha of ["'02/2020';'500,00'", "'02/2020','1','500,00'"]) assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 500.00'], `${modo}: ${linha}`);
    // Limite declarado: estas grafias de negativo continuam lidas como positivas.
    for (const escrito of ['-(1.000,00)', '[-] 1.000,00', '-\u200b\u200b\u200b\u200b\u200b1.000,00']) assert.deepEqual(lidasNaLinha(ler(`02/2020 ${escrito}`)), ['2020-02 1000.00'], `${modo}: ${JSON.stringify(escrito)}`);
  }
  for (const trecho of ['\ue000', "1'", "1'111", '1\u200b\u200b111', '\u200b \u200b', '1 \u200b']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R8-OBS-01: só "LC" e "EC" antes de três algarismos são indicador; "Rs123 456,78" não entra como 456,78', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão: entravam como 456,78, sem aviso. "PREC" e "BEC" terminam em "EC", mas não são indicador.
    for (const palavra of ['Rs', 'rs', 'RS', 'R$', 'BRL', 'Valor', 'PREM', 'PREC', 'BEC', 'Sal.Rs', 'lc']) {
      const lido = ler(`02/2020 ${palavra}123 456,78`);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${palavra}`);
      assert.deepEqual(avisosDaLinha(lido), [avisoForaDoFormato('02/2020', '123 456,78')], `${modo}: ${palavra}`);
      assert.equal(lido.linhasDeFora, 1, `${modo}: ${palavra}`);
    }
    for (const indicador of ['IREC-LC123', 'PSC-MEN-SM-EC103', 'LC123', 'EC103', 'PREM-EXT IREC-LC123']) {
      const lido = ler(`02/2020 ${indicador} 998,00`);
      assert.deepEqual(lidasNaLinha(lido), ['2020-02 998.00'], `${modo}: ${indicador}`);
      assert.deepEqual(avisosDaLinha(lido), [], `${modo}: ${indicador}`);
      assert.equal(lido.linhasDeFora, 0, `${modo}: ${indicador}`);
    }
  }
});

test('REV38B-R8-OBS-03: data, escala, fração, lote e acordo coletivo não são competência mal escrita, e hora vai até 23', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Reproduções da revisão e variações: a linha ficava de fora, e o valor é da única competência dela.
    const contextos = [
      'pago 10/03', 'Pago: 10/03', 'pago dia 10/03', 'pagamento 10/03', 'pgto. 10/03', 'data pagto 10/03', 'quitado 10/03', 'vencimento 10/03', 'venc. 10/03', 'data 10/03', 'escala 12/36', 'Escala de revezamento 12/36', 'jornada 12/36', 'regime de 12/36',
      'plantão 12/24', '13º 10/12', '13o 10/12', '13º salário 10/12', 'décimo terceiro 10/12', '10/12 avos', '10/12 de 13º', 'proporcional 10/12', 'dias 10/30', 'lote 02/12', 'Lote: 02/12', 'Acordo coletivo 5/2019', 'acordo coletivo de trabalho 5/2019',
      'Convenção coletiva 5/2019', 'dissídio coletivo 5/2019', 'CCT 5/2019', 'ACT 2019/02'
    ];
    for (const contexto of contextos) {
      for (const linha of [`02/2020 ${contexto} 1.500,00`, `${contexto} 02/2020 1.500,00`, `02/2020 1.500,00 ${contexto}`]) {
        const lido = ler(linha);
        assert.deepEqual(lidasNaLinha(lido), ['2020-02 1500.00'], `${modo}: ${linha}`);
        assert.deepEqual(avisosDaLinha(lido), [], `${modo}: ${linha}`);
        assert.equal(lido.linhasDeFora, 0, `${modo}: ${linha}`);
      }
    }
    // Sem competência alguma, não há o que avisar.
    for (const linha of ['Lote 02/12 1.000,00', 'Escala 12/36 1.000,00', 'pago 10/03 1.000,00', 'Acordo coletivo 5/2019 1.000,00']) assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha)), ler(linha).linhasDeFora], [[], [], 0], `${modo}: ${linha}`);
    // As mal escritas de verdade continuam de fora: sem a palavra, com outra palavra, com ano que não é mês nem doze avos,
    // e quando a palavra é de um número anterior.
    const malEscritas = {
      '02/20': '02/20', '10/03': '10/03', 'PREM-EXT 02/20': '02/20', 'ref. 02/20': '02/20', 'competência 02/20': '02/20', 'pago 02/20': '02/20', 'vencimento 02/20': '02/20', '13º 02/20': '02/20', 'pago 5/2019': '5/2019', 'escala 5/2019': '5/2019', 'lote 5/2019': '5/2019',
      'Acordo 5/2019': '5/2019', 'pago 10/03 02/20': '02/20', 'lote 12 02/20': '02/20', 'repago 10/03': '10/03'
    };
    for (const [trecho, escrita] of Object.entries(malEscritas)) {
      const lido = ler(`01/2020 ${trecho} 1.100,00`);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${trecho}`);
      assert.deepEqual(avisosDaLinha(lido), [avisoMalEscrita(escrita, '01/2020')], `${modo}: ${trecho}`);
    }
    // Hora vai até 23. Fora disso, o número é valor: antes da competência e com outro depois, a linha fica de fora e os
    // dois são citados, do mesmo modo com ponto ou vírgula nos centavos (decisão da R9).
    for (const antes of ['85.50', '85,50', '24.00', '99.99', '100.50']) {
      const lido = ler(`${antes} 01/2020 1.000,00`);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${antes}`);
      assert.deepEqual(avisosDaLinha(lido), [avisoDosDoisLados('01/2020', antes, '1.000,00')], `${modo}: ${antes}`);
      assert.equal(lido.linhasDeFora, 1, `${modo}: ${antes}`);
      const sobra = ler(`01/2020 1.000,00 ${antes}`);
      assert.deepEqual(lidasNaLinha(sobra), ['2020-01 1000.00'], `${modo}: ${antes}`);
      assert.deepEqual(avisosDaLinha(sobra), [avisoDeSobra('01/2020', '1.000,00', antes)], `${modo}: ${antes}`);
    }
    for (const horario of ['0.15', '08.30', '14.30', '23.59', 'v. 5.10']) {
      for (const linha of [`${horario} 01/2020 1.000,00`, `01/2020 1.000,00 ${horario}`]) assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha))], [['2020-01 1000.00'], []], `${modo}: ${linha}`);
    }
  }
  // Em linha só com data completa, vale a regra dos centavos com ponto: entra no texto simples e gera aviso no extrato.
  assert.deepEqual(lidasNaLinha(leiturasDoCnis.texto('10/12/2026 85.50')), ['2026-12 85.50']);
  assert.deepEqual(avisosDaLinha(leiturasDoCnis.extrato('10/12/2026 85.50')), [avisoForaDoFormato('12/2026', '85.50')]);
  for (const trecho of ['pago 10/03 ', 'escala 12/36 ', '10/12 avos ', '13º 10/12 ', 'acordo coletivo 5/2019 ', 'acordo coletivo ', '85.50 ', '10/03 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R8-OBS-02: outras formas mal escritas também não levam o valor ao mês vizinho', () => {
  const formas = [
    'Q2/2020', 'q2/2020', 'B2/2020', 'D2/2020', 'Q2/202O', '2/20', '2/19', '2/98', '13/20', '00/20', '19/20', '2020/2', '1998/9', '02\u20132020', '02\u20142020', '02\u22122020', '2\u20132020', 'fev\u20132020', '2020\u201302'
  ].map(forma => [forma, forma]);
  // O caractere não aparece na tela: o aviso precisa dizer que ele está lá.
  for (const forma of ['02\u200b/2020', '02/\u200b2020', '0\u200b2/2020', '02/20\u200b20', '02\u2060/\u20602020', '02\u00ad/2020', '2\u200b/2020', '02\ue000/2020']) formas.push([forma, `${forma.replace(/[^\d/]/g, '')} com caractere invisível`]);
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const deFora = (linha, aviso) => {
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${JSON.stringify(linha)}`);
      assert.deepEqual(avisosDaLinha(lido), [aviso], `${modo}: ${JSON.stringify(linha)}`);
      assert.equal(lido.linhasDeFora, 1, `${modo}: ${JSON.stringify(linha)}`);
    };
    for (const [forma, dita] of formas) {
      deFora(`01/2020 ${forma} 1.100,00`, avisoMalEscrita(dita, '01/2020'));
      deFora(`${forma} 1.000,00 03/2020`, avisoMalEscrita(dita, '03/2020'));
      deFora(`${forma} 1.100,00`, avisoMalEscrita(dita));
      const parcial = ler(`01/2020 1.000,00 ${forma} 1.100,00`);
      assert.deepEqual(lidasNaLinha(parcial), ['2020-01 1000.00'], `${modo}: ${JSON.stringify(forma)}`);
      assert.deepEqual(avisosDaLinha(parcial), [avisoDeSobra('01/2020', '1.000,00', '1.100,00')], `${modo}: ${JSON.stringify(forma)}`);
    }
    // Número comum com forma parecida: o valor continua sendo da única competência da linha.
    for (const outro of ['15/03', '1/12', '1/12 avos', '2/05', '5/30', '15/30', 'parcela 2/20', 'quota 1/24', 'item 13/20', 'contrato 2/20', 'escala 5/20', 'página 1/20', 'pago em 5/03/20', 'processo 2020/2', 'Portaria 2020/2', '2020/2/10', '05\u201303\u20132020', '5\u20131234', '3/20%', 'B2/1234',
      'AB2/2020', 'Q2', '1/200', '01/02/20', '\u200b02/2020', '02/2020\u200b', '05\u200b/1234']) {
      const linha = `02/2020 ${outro} 1.000,00`;
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), ['2020-02 1000.00'], `${modo}: ${JSON.stringify(linha)}`);
      assert.deepEqual(avisosDaLinha(lido), [], `${modo}: ${JSON.stringify(linha)}`);
    }
    // Número com barra e sem valor ("1/20" de página) não é competência que falta.
    assert.deepEqual(avisosDaLinha(ler('02/2020 1.000,00 1/20')), [], modo);
    // Limite declarado na especificação: estas formas não são reconhecidas.
    for (const forma of ['02l2020', 'l/2020', '2O20/02', '02/2 020', '02/2.020', '02:2020', '02//2020', '022020', '2/3020', 'FEV 20', 'fev  2020', 'fev / 2020', 'fev2020', '02 2020', 'fevereiro de 2020', '2/05']) {
      assert.deepEqual(lidasNaLinha(ler(`01/2020 ${forma} 1.100,00`)), ['2020-01 1100.00'], `${modo}: ${JSON.stringify(forma)}`);
    }
  }
  for (const trecho of ['Q2/2020 ', '2/20 ', '13/20 ', '2020/2 ', '02\u20132020 ', '02\u200b/2020 ', '0\u200b\u200b\u200b\u200b', '2\u200b/', '02\u200b/202', '02\u2013', 'fev\u2013']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R8-OBS-04: leitura de contribuinte individual diz quais competências, exige só dois valores, data que existe e alíquota conhecida', () => {
  const avisosDoLeiaute = lido => lido.avisos.filter(aviso => /data de pagamento, contribuição/.test(aviso));
  const mes = indice => `${String((indice % 12) + 1).padStart(2, '0')}/${2018 + Math.floor(indice / 12)}`;
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // O aviso lista as competências, até dez, e conta o restante.
    const listadas = total => avisosDoLeiaute(ler(Array.from({ length: total }, (_, i) => `${mes(i)} 10/01/2018 104,94 954,00`).join('\n')))[0];
    assert.match(listadas(1), /^1 competência traz .*\(em 01\/2018, 954,00, e não 104,94\)\. Confira no extrato\.$/, modo);
    assert.match(listadas(2), /^2 competências trazem .*\. Competências lidas assim: 01\/2018, 02\/2018\. Confira no extrato\.$/, modo);
    const dez = Array.from({ length: 10 }, (_, i) => mes(i)).join(', ');
    assert.ok(listadas(10).endsWith(`Competências lidas assim: ${dez}. Confira no extrato.`), modo);
    assert.ok(listadas(24).startsWith('24 competências trazem') && listadas(24).endsWith(`Competências lidas assim: ${dez} e mais 14. Confira no extrato.`), modo);
    // Arquivo misto: a coincidência da revisão é localizável. Competência repetida conta uma vez.
    assert.match(avisosDoLeiaute(ler('03/2019 1.000,00\n04/2019 10/05/2019 500,00 5.000,00\n05/2019 10/06/2019 104,94 954,00\n05/2019 10/06/2019 104,94 954,00'))[0], /^2 competências .*Competências lidas assim: 04\/2019, 05\/2019\. /, modo);

    // Número fora do formato ao lado dos dois valores também é um terceiro: vale o primeiro, e o aviso cita os demais.
    for (const [linha, ...sobras] of [
      ['01/2018 10/01/2018 104,94 954,00 1.500', '954,00', '1.500'], ['01/2018 10/01/2018 104,94 954,00 PREM 1,500', '954,00', '1,500'], ['01/2018 10/01/2018 104,94 954,00 1234.567,89', '954,00', '1234.567,89'], ['01/2018 10/01/2018 104,94 954,00 1 500,00', '954,00', '1 500,00'],
      ['1.500 01/2018 10/01/2018 104,94 954,00', '954,00', '1.500']
    ]) {
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2018-01 104.94'], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [avisoDeSobra('01/2018', '104,94', ...sobras)], `${modo}: ${linha}`);
      assert.equal(ler(linha).linhasDeFora, 1, `${modo}: ${linha}`);
      assert.deepEqual(avisosDoLeiaute(ler(linha)), [], `${modo}: ${linha}`);
    }
    // Zero, código, percentual, horário, documento, norma e data não são um terceiro valor.
    for (const resto of ['0,00', '0.000', '1007', 'item 1.1', '11,00%', '11.000%', '14.30', 'NIT 123.45678.90-1', 'CPF 123.456.789-00', 'Lei 8.212', 'IREC-LC123', '10.02.2018']) {
      const linha = `01/2018 10/01/2018 104,94 954,00 ${resto}`;
      assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha)), ler(linha).linhasDeFora], [['2018-01 954.00'], [], 0], `${modo}: ${linha}`);
    }

    const avisado = (linha, sobra) => {
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2018-01 104.94'], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [avisoDeSobra('01/2018', '104,94', sobra)], `${modo}: ${linha}`);
      assert.deepEqual(avisosDoLeiaute(ler(linha)), [], `${modo}: ${linha}`);
    };
    // Data de pagamento que não existe não confirma o leiaute.
    for (const data of ['99/99/9999', '00/01/2018', '10/00/2018', '32/01/2018', '31/04/2018', '29/02/2018', '10/13/2018', '10/01/1018', '10/01/2109']) avisado(`01/2018 ${data} 104,94 954,00`, '954,00');
    for (const data of ['29/02/2020', '31/12/2018', '10.01.2018', '10-01-2018', '01/01/1930']) assert.deepEqual(lidasNaLinha(ler(`01/2018 ${data} 104,94 954,00`)), ['2018-01 954.00'], `${modo}: ${data}`);

    // Alíquotas de 5%, 10%, 11% e 20%, com um centavo de diferença para mais ou para menos. Nenhuma outra.
    for (const contribuicao of ['50,00', '49,99', '50,01', '100,00', '99,99', '100,01', '110,00', '109,99', '110,01', '200,00', '199,99', '200,01']) {
      const linha = `01/2018 10/01/2018 ${contribuicao} 1.000,00`;
      assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha))], [['2018-01 1000.00'], []], `${modo}: ${linha}`);
    }
    const foraDaLista = ['49,98', '50,02', '99,98', '100,02', '109,98', '110,02', '199,98', '200,02', ...[1, 2, 3, 4, 6, 7, 7.5, 8, 9, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 25, 27, 27.5, 30, 31, 50, 100].map(aliquota => (aliquota * 10).toFixed(2).replace('.', ',').replace(/^1000,/, '1.000,'))];
    for (const contribuicao of foraDaLista) {
      const linha = `01/2018 10/01/2018 ${contribuicao} 1.000,00`;
      assert.deepEqual(lidasNaLinha(ler(linha)), [`2018-01 ${contribuicao.replace('.', '').replace(',', '.')}`], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(ler(linha)), [avisoDeSobra('01/2018', contribuicao, '1.000,00')], `${modo}: ${linha}`);
    }
  }
  for (const trecho of ['01/2018 10/01/2018 104,94 954,00 1.500 ', '01/01/2018 104,94 954,00 01/2018 ', '1.500 ', '1.1 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 10/01/2020 104,94 954,00 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R8-OBS-05: competência mal escrita com valor sem centavos é avisada, e acento não separa milhar', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Sozinha na linha, antes nada era lido nem dito.
    for (const [linha, escrita] of Object.entries({ '2/2020 1.500': '2/2020', '2/2020 1500': '2/2020', '2/2020 R$ 1.500': '2/2020', '2/2020 PREM 1.500': '2/2020', '1.500 2/2020': '2/2020', '2/2020 1234.567,89': '2/2020', 'O2/2020 1,500': 'O2/2020', '02/20 1.500': '02/20', '2/2020 1.500 3/2020 1.600': '2/2020, 3/2020', '2/2020 3/2020 1.500': '2/2020, 3/2020' })) {
      const lido = ler(linha);
      assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${linha}`);
      assert.deepEqual(avisosDaLinha(lido), [avisoMalEscrita(escrita)], `${modo}: ${linha}`);
      assert.equal(lido.linhasDeFora, 1, `${modo}: ${linha}`);
    }
    // Sem número que possa ser valor, continua sem aviso.
    for (const linha of ['2/2020', '02.2020', 'emitido 2/2020', 'Página 1/2020', '2/2020 0,00', '2/2020 0.000', '2/2020 11,00%', '2/2020 11.000%', '2/2020 14.30', '2/2020 fl 12', '2/2020 item 1.1', '2/2020 NIT 123.45678.90-1', '2/2020 CPF 123.456.789-00', 'Lei 8.212 2/2020', 'contrato 5/2019 1.500', 'lote 02/12 1.500', '02/20 1500']) {
      assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha)), ler(linha).linhasDeFora], [[], [], 0], `${modo}: ${linha}`);
    }
    // Acento, aspa simples e sinal de minuto no lugar do ponto de milhar: entravam como 500,00.
    for (const separador of ['`', '\u00b4', '\u2018', '\u2032', '\u2019', "'", '\u201b', '\u02bc', '\uff07']) {
      for (const [escrito, dito] of [[`1${separador}500,00`, '1 500,00'], [`R$ 1${separador}234${separador}567,89`, '1 234 567,89'], [`-1${separador}500,00`, '-1 500,00']]) {
        const lido = ler(`02/2020 ${escrito}`);
        assert.deepEqual(lidasNaLinha(lido), [], `${modo}: ${escrito}`);
        assert.deepEqual(avisosDaLinha(lido), [avisoForaDoFormato('02/2020', dito)], `${modo}: ${escrito}`);
        assert.equal(lido.linhasDeFora, 1, `${modo}: ${escrito}`);
      }
    }
    // Em volta da coluna, as mesmas aspas não mudam a leitura.
    for (const linha of ['\u201802/2020\u2019;\u2018500,00\u2019', '`02/2020`,`1`,`500,00`', '02/2020 \u00b4500,00\u00b4']) {
      assert.deepEqual(lidasNaLinha(ler(linha)), ['2020-02 500.00'], `${modo}: ${linha}`);
    }
  }
  // Arquivo todo assim: o erro diz a causa.
  for (const parse of [parseCnisText, parseCnisExtrato]) assert.throws(() => parse('2/2020 1.500\n3/2020 1.600'), /Nenhuma competência.*Linha com competência mal escrita \(2\/2020\)/);
  for (const trecho of ['1`', '1`111', '1\u00b4111 ', '\u2018', '2/2020 1.500 ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('2/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R9-OBS-01: ao lado de "13º", só doze avos é fração; "02/20 13º" não leva o valor ao mês vizinho', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const deFora = (linha, escrita, ...bem) => {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoMalEscrita(escrita, ...bem)], 1], `${modo}: ${linha}`);
    };
    // Reproduções da revisão e variações.
    for (const depois of ['13º', '13º salário', '13°', '13o', 'de 13º', 'do 13º']) {
      deFora(`01/2020 02/20 ${depois} 1.100,00`, '02/20', '01/2020');
      deFora(`11/2020 12/20 ${depois} 1.100,00`, '12/20', '11/2020');
      deFora(`12/20 ${depois} 1.100,00`, '12/20');
      deFora(`01/2020 2/20 ${depois} 1.100,00`, '2/20', '01/2020');
    }
    for (const outro of ['10/12 de 13º', '10/12 do 13º', '10/12 13º', '10/12 13º salário', '01/12 13º', '10/12 avos', '13º 10/12', '08/30 avos']) {
      for (const linha of [`02/2020 ${outro} 1.500,00`, `${outro} 02/2020 1.500,00`, `02/2020 1.500,00 ${outro}`]) assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha))], [['2020-02 1500.00'], []], `${modo}: ${linha}`);
    }
  }
});

test('REV38B-R9-OBS-02: "vencimentos", "pago", "regime" e "lote" não calam o aviso de um possível mês vizinho', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const casos = {
      // Reproduções da revisão.
      '01/2012 vencimentos 02/12': '02/12', '01/2020 pago 02/12': '02/12', '01/2020 regime 02/20': '02/20', '01/2020 lote 02/20': '02/20',
      // Mesma família.
      '02/2020 vencimentos 10/03': '10/03', '01/2012 pago 02/12': '02/12', '01/2020 vencimento 02/12': '02/12', '01/2020 em 02/20': '02/20', '01/2020 escala 02/20': '02/20', '01/2020 jornada 02/20': '02/20', '01/2020 regime 2/20': '2/20', '05/2020 regime 06/18': '06/18',
      '02/2020 regime 12/20': '12/20', '01/2020 lote 2/20': '2/20', '01/2020 pago 13/20': '13/20', '02/2020 pago 10/01': '10/01', '01/2020 parcela 1 de 2/20': '2/20', '01/2020 dia 02/20': '02/20', '01/2020 recebido 02/20': '02/20'
    };
    for (const [inicio, escrita] of Object.entries(casos)) {
      const lido = ler(`${inicio} 1.100,00`);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoMalEscrita(escrita, inicio.slice(0, 7))], 1], `${modo}: ${inicio}`);
    }
    // Data até três meses depois da competência, inclusive na virada do ano; escala comum; numeração longe do mês da linha ou do próprio mês dela.
    for (const [competencia, contexto] of [['02/2020', 'pago 10/02'], ['02/2020', 'pago 10/05'], ['12/2019', 'pago 10/01'], ['11/2019', 'vencimento 05/02'], ['02/2020', 'regime 12/36'], ['02/2020', 'escala 12/24'], ['02/2020', 'jornada 12/60'], ['02/2020', 'escala 6/18'], ['02/2020', 'lote 02/12'], ['02/2020', 'em 05/12'], ['02/2020', 'lote 02/20']]) {
      for (const linha of [`${competencia} ${contexto} 1.500,00`, `${contexto} ${competencia} 1.500,00`, `${competencia} 1.500,00 ${contexto}`]) {
        const lido = ler(linha);
        assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[`${competencia.slice(3)}-${competencia.slice(0, 2)} 1500.00`], [], 0], `${modo}: ${linha}`);
      }
    }
  }
});

test('REV38B-R9-OBS-03: dias, empréstimo, nível, turma e outros números comuns não deixam o valor de fora', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const contextos = [
      // Reproduções da revisão.
      'dias trabalhados 15/28', 'empréstimo 3/24', 'consignado 13/24', 'parcela 1 de 2/20', '1/24', 'seq 1/15', 'classe 3/15', 'nível 2/20', 'turma 2020/2', 'sala B2/2020', 'recebido 10/03', 'depósito 10/03', 'pagamento - 10/03', '13º sal. 10/12', '13ª 10/12', 'acordo coletivo n. 5/2019',
      // Variações.
      'Dias trabalhados: 15/29', 'dias úteis 2/20', 'trabalhados 15/28', 'EMPRESTIMO 13/24', 'empréstimo consignado 3/24', 'financiamento 3/24', 'seq. 1/15', 'sequência 1/15', 'nivel 2/20', 'quadro 3/15', 'faixa 2/20', 'turma 2/2020', 'semestre 2020/2', 'recebimento 10/03', 'recebida: 10/03',
      'deposito 10/03', 'depositado 10/03', 'creditado 10/03', 'crédito 10/03', 'pagamento \u2013 10/03', 'pago: 10/03', '13ª sal. 10/12', 'décimo terceiro sal. 10/12', '10/12 de 13ª', 'acordo coletivo n\u00ba 5/2019', 'acordo coletivo número 5/2019', 'convenção coletiva n 5/2019', 'CCT n. 5/2019', '13/24', '24/24', '10/24'
    ];
    for (const contexto of contextos) {
      for (const linha of [`02/2020 ${contexto} 1.500,00`, `${contexto} 02/2020 1.500,00`, `02/2020 1.500,00 ${contexto}`]) {
        const lido = ler(linha);
        assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [['2020-02 1500.00'], [], 0], `${modo}: ${linha}`);
      }
    }
    // Sem palavra que explique, ou com a palavra de outro número, continua de fora; "1/24" também, perto de 2024 ou com zero.
    for (const [linha, escrita, ...bem] of [
      ['01/2020 2/20 1.100,00', '2/20', '01/2020'], ['02/2024 1/24 1.500,00', '1/24', '02/2024'], ['12/2022 1/24 1.500,00', '1/24', '12/2022'], ['02/2020 01/24 1.500,00', '01/24', '02/2020'], ['02/2020 1/23 1.500,00', '1/23', '02/2020'], ['1/24 1.500,00', '1/24'],
      ['02/2020 15/28 1.500,00', '15/28', '02/2020'], ['01/2020 nível superior 2/20 1.100,00', '2/20', '01/2020'], ['01/2020 13º sal. 02/20 1.100,00', '02/20', '01/2020'], ['01/2020 desnível 2/20 1.100,00', '2/20', '01/2020'],
      ['01/2020 acordo coletivo anterior 5/2019 1.100,00', '5/2019', '01/2020']
    ]) {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoMalEscrita(escrita, ...bem)], 1], `${modo}: ${linha}`);
    }
    // Sem competência na linha, não há valor a resgatar: a palavra nova não cala o aviso que já existia.
    for (const [antes, escrita] of [['recebido', '09/11'], ['depósito', '10/03'], ['pagamento -', '10/03'], ['parcela 1 de', '2/20'], ['nível', '2/20'], ['dias trabalhados', '04/20'], ['turma', '2020/2'], ['acordo coletivo n.', '5/2019'], ['13º sal.', '10/12']]) {
      const lido = ler(`${antes} ${escrita} 1.500,00`);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoMalEscrita(escrita)], 1], `${modo}: ${antes} ${escrita}`);
    }
    // Número de documento emitido não é remuneração; valor com centavos continua avisado.
    for (const linha of ['emitido 2/2020 12345', 'Emitido em 2/2020 12345', 'emissão: 2/2020 1500', 'expedida em 2/2020 123']) assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha)), ler(linha).linhasDeFora], [[], [], 0], `${modo}: ${linha}`);
    for (const linha of ['emitido 2/2020 1.500,00', 'emitido 2/2020 1.500', '2/2020 12345']) assert.deepEqual(avisosDaLinha(ler(linha)), [avisoMalEscrita('2/2020')], `${modo}: ${linha}`);
  }
  for (const trecho of ['dias trabalhados 15/28 ', 'pagamento - 10/03 ', '1/24 ', 'acordo coletivo n. 5/2019 ', 'lote 02/20 ', 'n. ', '- - ', 'parcela 1 de ']) {
    const ms = menorDeTres(() => parseCnisExtrato(linhasRepetidas('02/2020 ', trecho, 395)));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R9-OBS-04: formas vizinhas de mês/ano mal escrito também não levam o valor ao mês vizinho', () => {
  const sempre = ['O2/20', 'o2/20', 'Q2/20', 'D2/20', 'I2/20', '2020-2', '2020\u20132', 'Q2\u20132020', 'B2-2020', 'S2/2020', 'C2/2020', '02|2020', '2|2020', '02_2020'].map(forma => [forma, forma]);
  for (const forma of ['02\u200b/20', '0\u200b2/20', '02/2\u20600', 'fev\u200b/2020', '0\u200b\u200b\u200b\u200b\u200b2/2020', '02\u200b\\2020', '02\u200b.2020', 'Q2\u200b/2020', '2020\u200b/2', '02\u2013\u200b2020', '02/\u00ad20']) sempre.push([forma, `${forma.replace(/[\u200b\u2060\u00ad]/g, '')} com caractere invisível`]);
  // Também podem ser faixa, data ou fração: só contam perto da competência da linha.
  const curtas = ['02-20', '2-20', '2\u201320', '02\u201420', '02\\20', '02/ 20', '2 /20', '2 / 20', '20/2', '2/2O'];
  const deFora = (lido, avisos, rotulo) => assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], avisos, 1], rotulo);
  const lida = (ler, linha, esperado, rotulo) => {
    const lido = ler(linha);
    assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[esperado], [], 0], `${rotulo}: ${JSON.stringify(linha)}`);
  };
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    for (const [forma, dita] of [...sempre, ...curtas.map(curta => [curta, curta])]) {
      const rotulo = `${modo}: ${JSON.stringify(forma)}`;
      deFora(ler(`01/2020 ${forma} 1.100,00`), [avisoMalEscrita(dita, '01/2020')], rotulo);
      deFora(ler(`${forma} 1.000,00 03/2020`), [avisoMalEscrita(dita, '03/2020')], rotulo);
      const parcial = ler(`01/2020 1.000,00 ${forma} 1.100,00`);
      assert.deepEqual([lidasNaLinha(parcial), avisosDaLinha(parcial)], [['2020-01 1000.00'], [avisoDeSobra('01/2020', '1.000,00', '1.100,00')]], rotulo);
    }
    for (const [forma, dita] of sempre) deFora(ler(`${forma} 1.100,00`), [avisoMalEscrita(dita)], `${modo}: ${JSON.stringify(forma)}`);
    for (const [competencia, forma] of [['01/2012', '2/12'], ['12/2011', '1/12'], ['01/2005', '2/05'], ['05/2020', '02-20'], ['11/2019', '2/ 20']]) deFora(ler(`${competencia} ${forma} 1.100,00`), [avisoMalEscrita(forma, competencia)], `${modo}: ${competencia} ${forma}`);
    // Longe da competência, no mesmo mês ou explicada pela palavra ao lado, a forma curta é outro número.
    for (const forma of [...curtas, '06-20', '10-20', '2/12', '1/12', '2/05', '20/8', '12/ 36', '15/03', 'pago 20/2', 'dia 20/2', 'dia 20/3', 'parcela 3-20', 'escala 12-36', '05\u200b/1234', '2/05\u200b', '02-20%', '02-20-1', '2020-2-1', 'S2/1234', '02|20']) lida(ler, `02/2020 ${forma} 1.000,00`, '2020-02 1000.00', modo);
    lida(ler, '06/2020 02-20 1.000,00', '2020-06 1000.00', modo);
    // O número depois do mês/ano não é milhar dele: em "03/ 13 564,72", "13" é o ano, e 564,72 não some.
    for (const forma of ['03/ 13', '3 / 13', '03\u201313', '03\\13', '2013\u20133', 'mar\u201313']) {
      const parcial = ler(`05/2013 8.806,97 ${forma} 564,72`);
      assert.deepEqual([lidasNaLinha(parcial), avisosDaLinha(parcial)], [['2013-05 8806.97'], [avisoDeSobra('05/2013', '8.806,97', '564,72')]], `${modo}: ${JSON.stringify(forma)}`);
      deFora(ler(`05/2013 ${forma} 564,72`), [avisoMalEscrita(forma, '05/2013')], `${modo}: ${JSON.stringify(forma)}`);
    }
    // Caractere invisível fora do mês/ano não junta o que é separado.
    for (const linha of ['02/2020\u200b1.000,00', '02/2020 15/03\u200b 1.000,00', '\u200b\u200b02/2020\u200b 1.000,00']) lida(ler, linha, '2020-02 1000.00', modo);
    deFora(ler('01/2020 02/20\u200b1.100,00'), [avisoMalEscrita('02/20', '01/2020')], modo);
  }
  for (const trecho of ['O2/20 ', '2020-2 ', '02_2020 ', '02-20 ', '2 / 20 ', '20/2 ', '2/12 ', '02-20 01/2020 ', '2\u200b/\u200b20 ', '0\u200b\u200b\u200b\u200b\u200b', '\u200b', '2/2020\u200b']) {
    const linhas = linhasRepetidas('02/2020 ', trecho, 395);
    const ms = menorDeTres(() => parseCnisExtrato(linhas));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R9-OBS-05: outros sinais no milhar e inteiro longe da competência mal escrita são avisados', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    // Entravam como 500,00.
    for (const separador of ['\u00b7', '\u2219', '"', '\u201c', '\u201d', '\u2033', '_', '|', '\u00a8', '\u00b4\u00b4', "''", '` ', ' `', '" ', '\u00b7 ', '.\u00b7', '\u200b\u00b7\u200b']) {
      const ponto = separador.startsWith('.') ? '.' : '';
      for (const [escrito, dito] of [[`1${separador}500,00`, `1${ponto} 500,00`], [`R$ 1${separador}234${separador}567,89`, `1${ponto} 234${ponto} 567,89`], [`-1${separador}500,00`, `-1${ponto} 500,00`], [`1 234${separador}567,89`, `1 234${ponto} 567,89`]]) {
        const lido = ler(`02/2020 ${escrito}`);
        assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoForaDoFormato('02/2020', dito)], 1], `${modo}: ${JSON.stringify(escrito)}`);
      }
    }
    // Em volta da coluna, ou com mais espaço, os mesmos sinais só separam.
    for (const linha of ['02/2020 |1|500,00|', '|02/2020|1|500,00|', '02/2020|1|500,00', '02/2020 | 1| 500,00|', '02/2020 | 30 | 500,00 |', '1|02/2020|500,00', '02/2020 "1" 500,00', '"02/2020" "1" "500,00"', '02/2020 \u201c1\u201d 500,00', '02/2020 \u201c1\u201d500,00', "02/2020 '1' 500,00",
      '02/2020 `1`,`500,00`', '02/2020 _1_ 500,00', '02/2020 1  500,00', '02/2020 \u00b7500,00', '02/2020 PREM|500,00', '02/2020 IREC-LC123|500,00', '02/2020 001|500,00', '02/2020 1||500,00']) {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [['2020-02 500.00'], [], 0], `${modo}: ${linha}`);
    }
    // Depois de uma coluna cercada, o milhar com espaço continua de fora.
    assert.deepEqual(lidasNaLinha(ler('02/2020 |12|234 567,89|')), [], modo);

    for (const linha of ['2/2020 PREM 1500', '1500 2/2020', '2/2020 PREM-EXT IREC-LC123 1500', '2/2020 PEXT; R$ 1500', '1500 PREM 2/2020', 'R$ 1500 2/2020', '2/2020 PSC-MEN-SM-EC103 998']) {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoMalEscrita('2/2020')], 1], `${modo}: ${linha}`);
    }
    for (const linha of ['2/2020 fl 1500', '2/2020 NIT 12345', '2/2020 PROCESSO 1500', '2/2020 PREM 2020', '2/2020 PREM 12', '2/2020 PREM 1500/2019', '2/2020 PREM 11,00%', '2/2020 IREC-LC123', '2/2020 PREM', 'fl 1500 2/2020', '2020 2/2020', '0012 2/2020', 'emitido 2/2020 PREM 1500', '02/20 PREM 1500', '1500 02/20']) {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [], 0], `${modo}: ${linha}`);
    }
  }
  for (const [inicio, trecho] of [['02/2020 ', '1\u00b7500,00 '], ['02/2020 ', '1" 500,00 '], ['02/2020 ', '1|'], ['02/2020 ', '|1|500,00|'], ['02/2020 ', '\u00b4\u00b4'], ['02/2020 ', '1\u00b7500'], ['02/2020 ', '| '], ['2/2020 ', 'PREM '], ['2/2020 ', 'PREM-EXT 1500 '], ['', '1500 2/2020 '], ['1500 ', ' ']]) {
    const linhas = linhasRepetidas(inicio, trecho, 395);
    const ms = menorDeTres(() => parseCnisExtrato(linhas));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

/** Mês/ano mal escrito repetido, sem competência reconhecida na linha: antes, cada um lia o resto da linha até o fim. */
const FORMAS_SEM_COMPETENCIA = ['02\u20132020 ', 'Q2\u20132020 ', '2\u20132020 ', 'fev\u201320 ', '2020-2 ', '2/2020 ', '2\u200b/2020 '];

test('REV38B-R10-BLK-01: linhas só com mês/ano mal escrito não travam a leitura do CNIS', () => {
  for (const trecho of FORMAS_SEM_COMPETENCIA) {
    for (const linhas of [195, 395]) {
      const texto = linhasRepetidas('', trecho, linhas);
      // A menor de até três medidas: a máquina pode estar ocupada. Antes, 395 linhas levavam cerca de 6.000 ms.
      let ms = Infinity;
      for (let i = 0; i < 3 && ms > MAX_BLOCK_MS / 2; i += 1) ms = Math.min(ms, elapsed(() => assert.deepEqual(parseCnisExtrato(texto).competencias.map(item => item.salario), ['1000.00'])));
      assert.ok(ms <= MAX_BLOCK_MS, `${JSON.stringify(trecho)}, ${linhas} linhas: ${Math.round(ms)} ms`);
    }
  }
  // Outra coisa entre as formas, ou só no fim da linha.
  for (const [inicio, trecho] of [['', '02\u20132020, '], ['', '02\u20132020 R$ '], ['', '02\u20132020 PREM '], ['', '2/2020 3/20 '], ['1500 ', '02\u20132020 '], ['emitido ', '02\u20132020 '], [`${'02\u20132020 '.repeat(120)}R$`, ' ']]) {
    const texto = linhasRepetidas(inicio, trecho, 395);
    const ms = menorDeTres(() => parseCnisExtrato(texto));
    assert.ok(ms <= MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
  // A leitura não muda: o inteiro é avisado mesmo depois de outra forma mal escrita, e a palavra no caminho o separa.
  const casos = {
    '2/2020 3/2020 1500': '2/2020, 3/2020', '2/2020 3/20 1500': '2/2020, 3/20', '2/2020 3/20 4/20 R$ 1500': '2/2020, 3/20, 4/20', '2/2020 R$ 3/20 1500': '2/2020, 3/20', '2/2020 - 3/20 - 1500': '2/2020, 3/20', '2/2020 PREM 3/20 1500': '2/2020, 3/20', '2/2020 a 3/2020 1500': '2/2020, 3/2020',
    '2/2020 a 3/20 1500': null, '2/2020 3/20 fl 1500': null, '2/2020 3/20 0000': null, '2/2020 3/20': null, 'emitido 2/2020 3/20 1500': null, '3/20 4/20 1500': null, '2/2020 12 3/20 1500': null
  };
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    for (const [linha, escritas] of Object.entries(casos)) {
      assert.deepEqual([lidasNaLinha(ler(linha)), avisosDaLinha(ler(linha))], [[], escritas ? [avisoMalEscrita(escritas)] : []], `${modo}: ${linha}`);
    }
  }
});

test('REV38B-R10-BLK-01: no servidor real, /api/health responde durante o envio de linhas só com mês/ano mal escrito', async () => {
  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    const intern = await createMember(server.baseUrl, master, 'estagio.r11', 'intern');
    for (const trecho of FORMAS_SEM_COMPETENCIA.slice(0, 5)) {
      for (const [rota, linhas] of [['/api/calc/cnis/parse', 195], ['/api/calc/cnis/parse', 395], ['/api/calc/cnis/importar', 395]]) {
        // Vale a melhor de até 3 rodadas: a máquina pode estar ocupada.
        let maior = Infinity;
        for (let rodada = 0; rodada < 3 && maior > MAX_BLOCK_MS; rodada += 1) {
          const pendente = postJson(`${server.baseUrl}${rota}`, { texto: linhasRepetidas('', trecho, linhas) }, intern.headers);
          const saudes = await Promise.all([0, 10, 30, 60, 120].map(async espera => {
            await new Promise(resolve => setTimeout(resolve, espera));
            const inicio = performance.now();
            assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
            return performance.now() - inicio;
          }));
          assert.equal((await pendente).status, 200, rota);
          maior = Math.max(...saudes);
        }
        assert.ok(maior <= MAX_BLOCK_MS, `/api/health esperou ${Math.round(maior)} ms com ${linhas} linhas de ${JSON.stringify(trecho)} em ${rota}`);
      }
    }
  } finally {
    await server.stop();
  }
});

test('REV38B-R10-OBS-03: "nível 02/20", "sala 2/2020" e "1/24" não calam o aviso de um possível mês vizinho, e escala, data e semestre voltam a ser lidos', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const deFora = {
      // Reproduções da revisão.
      '01/2020 nível 02/20': '02/20', '01/2020 classe 02/20': '02/20', '01/2020 faixa 02/20': '02/20', '01/2020 quadro 02/20': '02/20', '01/2020 trabalhado 02/20': '02/20', '01/2020 sala 2/2020': '2/2020', '01/2020 bloco O2/2020': 'O2/2020',
      '01/2020 quadra 2/2020': '2/2020', '01/2020 conjunto 2/2020': '2/2020', '01/2020 semestre 2/2020': '2/2020', '01/2020 turma 2020/02': '2020/02', '12/2021 1/24': '1/24',
      // Mesma família: as demais palavras, outras formas de escrever, e até doze meses para os dois lados.
      '01/2020 dias trabalhados 02/20': '02/20', '01/2020 empréstimo 02/20': '02/20', '01/2020 consignado 02/20': '02/20', '01/2020 financiamento 02/20': '02/20', '01/2020 seq 02/20': '02/20', '01/2020 ano letivo 2020/2': '2020/2', '01/2020 sala 02/20': '02/20',
      '01/2020 sala fev/2020': 'fev/2020', '01/2020 turma 2020-2': '2020-2', '01/2020 sala 1/2021': '1/2021', '01/2020 sala 1/2019': '1/2019', '03/2020 turma 2020/02': '2020/02', '01/2021 1/24': '1/24', '08/2020 turma 2020/1': '2020/1',
      // Escala, data e semestre continuam em dúvida quando podem ser o mês ao lado.
      '09/2020 escala 10/20': '10/20', '05/2018 regime 6/18': '6/18', '01/2020 S2/2020': 'S2/2020', '12/2019 S1/2020': 'S1/2020', '01/2021 S3/2020': 'S3/2020', '02/2020 pago 10/01': '10/01', '01/2020 código 2/20': '2/20', '01/2020 CNAE 02-20': '02-20'
    };
    for (const [inicio, escrita] of Object.entries(deFora)) {
      const lido = ler(`${inicio} 1.100,00`);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoMalEscrita(escrita, inicio.slice(0, 7))], 1], `${modo}: ${inicio}`);
    }
    for (const [competencia, contexto] of [
      // Reproduções da revisão: eram lidas antes da R10.
      ['02/2020', 'escala 10/14'], ['02/2020', 'turno 10/20'], ['02/2020', 'regime 6/18'], ['02/2020', 'pago 10/08'], ['02/2020', 'S1/2020'], ['05/2015', 'CNAE 6-15'],
      // Mesma família.
      ['02/2020', 'plantão 11/13'], ['02/2020', 'jornada 12/20'], ['02/2020', 'regime de 8/16'], ['08/2020', 'S2/2020'], ['06/2020', 'S1/2020'], ['02/2020', 'vencimento 15/08'], ['05/2015', 'cód. 6-15'], ['05/2015', 'CBO 6-15'], ['03/2020', 'turma 2020/1'], ['08/2020', 'semestre 2/2020'],
      // Longe da competência, no mesmo mês ou sem zero, continua sendo numeração.
      ['02/2020', 'nível 02/12'], ['02/2020', 'nível 02/20'], ['01/2020', 'nível 2/20'], ['02/2020', 'sala 2/2020'], ['01/2020', 'sala 2/2022'], ['01/2020', 'sala 13/2020'], ['01/2020', 'parcela 02/20'], ['12/2020', '1/24']
    ]) {
      for (const linha of [`${competencia} ${contexto} 1.500,00`, `${contexto} ${competencia} 1.500,00`, `${competencia} 1.500,00 ${contexto}`]) {
        const lido = ler(linha);
        assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[`${competencia.slice(3)}-${competencia.slice(0, 2)} 1500.00`], [], 0], `${modo}: ${linha}`);
      }
    }
    // Sem competência na linha, o aviso continua.
    for (const [antes, escrita] of [['escala', '10/14'], ['regime', '6/18'], ['', 'S1/2020'], ['sala', '2/2020'], ['nível', '02/20']]) assert.deepEqual(avisosDaLinha(ler(`${antes} ${escrita} 1.500,00`)), [avisoMalEscrita(escrita)], `${modo}: ${antes} ${escrita}`);
  }
  for (const trecho of ['nível 02/20 ', 'sala 2/2020 ', 'turma 2020/1 ', 'S1/2020 ', 'escala 10/14 ', 'pago 10/08 ', 'CNAE 6-15 ', '01/2020 sala 2/2020 ']) {
    const linhas = linhasRepetidas('02/2020 ', trecho, 395);
    const ms = menorDeTres(() => parseCnisExtrato(linhas));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('REV38B-R10-OBS-04: milhar com sinal dentro de coluna cercada fica de fora com aviso, e indicador com pontuação não esconde o inteiro', () => {
  for (const [modo, ler] of Object.entries(leiturasDoCnis)) {
    const milhar = (linha, dito, competencia = '02/2020') => {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoForaDoFormato(competencia, dito)], 1], `${modo}: ${JSON.stringify(linha)}`);
    };
    // Reproduções da revisão e os demais pares de sinais: o que cerca a coluna é um, o que separa o milhar é outro.
    for (const linha of ['02/2020 "1\u00b7500,00"', '02/2020 |1\u00b7500,00|', '02/2020 |1_500,00|', '02/2020 "R$ 1\u00b7500,00"', '"02/2020";"1\u00b7500,00"', '|02/2020|1\u00b7500,00|', '02/2020 \u201c1\u00b7500,00\u201d', "02/2020 '1_500,00'", '02/2020 _1\u00b7500,00_', '02/2020 \u00a81\u00b7500,00\u00a8',
      '02/2020 |1"500,00|', '02/2020 "1|500,00"', "02/2020 '1\"500,00'", '02/2020 "PREM" 1\u00b7500,00']) milhar(linha, '1 500,00');
    milhar('02/2020 "1\u00b7234\u00b7567,89"', '1 234 567,89');
    milhar('02/2020 "-1\u00b7500,00"', '-1 500,00');
    // Outros sinais, e três ou mais seguidos.
    for (const separador of ['\u2022', '\u2027', '\u00b8', '~', '\u02dc', '\u30fb', '\u00b4\u00b4\u00b4', "'''", '\u00b7\u00b7\u00b7', '____', ' \u00b4\u00b4', '\u00b4 \u00b4 \u00b4 ']) {
      milhar(`02/2020 1${separador}500,00`, '1 500,00');
      milhar(`1${separador}500,00 02/2020`, '1 500,00');
      milhar(`02/2020 |1${separador}500,00|`, '1 500,00');
    }
    // O mesmo tipo de sinal dos dois lados do número cerca a coluna, e sinal com espaço dos dois lados separa colunas.
    for (const linha of ['02/2020 |1|500,00|', '02/2020 "1" 500,00', '02/2020 "1""500,00"', '02/2020 "1" "500,00"', '02/2020 \u201c1\u201d500,00', '02/2020 \u00a81\u00a8500,00', '02/2020 _1_500,00', '02/2020 |R$ 1|500,00|', '02/2020 1 \u00b7 500,00', '02/2020 \u2022 1 \u2022 500,00', '02/2020 \u2022500,00', '02/2020 ~500,00',
      '"02/2020","1","500,00"', '"02/2020"|"1"|"500,00"']) {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [['2020-02 500.00'], [], 0], `${modo}: ${linha}`);
    }

    for (const linha of ['2/2020 PREM: 1500', '2/2020 (PREM) 1500', '2/2020 PREM - 1500', '2/2020 [PREM] 1500', '2/2020: PREM 1500', '2/2020 (PREM-EXT): R$ 1500', '2/2020 PREM \u2013 1500', '2/2020 PREM. 1500', '1500 - 2/2020', '1500 (PREM) 2/2020']) {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [avisoMalEscrita('2/2020')], 1], `${modo}: ${linha}`);
    }
    for (const linha of ['2/2020 fl: 1500', '2/2020 (NIT) 12345', '2/2020 PREM: 2020', '2/2020 (PREM) 12', '2/2020 PREM - 1500/2019', '2/2020 PREM: 11,00%', '2/2020 (PREM)', 'emitido 2/2020 (PREM) 1500', '02/20 PREM: 1500']) {
      const lido = ler(linha);
      assert.deepEqual([lidasNaLinha(lido), avisosDaLinha(lido), lido.linhasDeFora], [[], [], 0], `${modo}: ${linha}`);
    }
  }
  for (const [inicio, trecho] of [['02/2020 ', '"1\u00b7500,00" '], ['02/2020 ', '1\u00b4\u00b4\u00b4'], ['02/2020 ', '1\u00b7'], ['02/2020 ', '\u00b4'], ['02/2020 ', '|R$ '], ['02/2020 ', '~'], ['2/2020 ', '(PREM) - '], ['2/2020 ', 'PREM: '], ['2/2020 ', '- '], ['', '1500 - 2/2020 ']]) {
    const linhas = linhasRepetidas(inicio, trecho, 395);
    const ms = menorDeTres(() => parseCnisExtrato(linhas));
    assert.ok(ms < MAX_BLOCK_MS, `${JSON.stringify(trecho)} levou ${Math.round(ms)} ms`);
  }
});

test('R38D-F-06: avisos do CNIS mostram a competência como mês/ano e concordam no singular', () => {
  const um = parseCnisExtrato('05/2020 1.000,00 PEXT\n06/2020 -1.000,00\n07/2020 0,00\n05/2020 1.000,00');
  for (const aviso of [
    'Remuneração negativa (-1.000,00) na competência 06/2020 ignorada; confira no extrato.', 'Remuneração zerada ou não positiva (0,00) na competência 07/2020 ignorada; confira no extrato.',
    'Competência duplicada 05/2020 no vínculo 1; mantida uma ocorrência.',
    '1 indicador de pendência encontrado; a conferência é manual e nenhum período é corrigido automaticamente.'
  ]) assert.ok(um.avisos.includes(aviso), `${aviso}\n${um.avisos.join('\n')}`);
  assert.ok(parseCnisExtrato('05/2020 1.000,00').avisos.includes('1 competência sem vínculo identificado foi agrupada em "Vínculo não identificado".'));
  // A contagem é a das competências agrupadas, não a de vínculos criados.
  assert.ok(parseCnisExtrato('05/2020 1.000,00\n06/2020 1.000,00\n07/2020 1.000,00').avisos.includes('3 competências sem vínculo identificado foram agrupadas em "Vínculo não identificado".'));
  assert.ok(parseCnisExtrato('05/2020 1.000,00 PEXT\n06/2020 1.000,00 PEXT').avisos.some(aviso => /^2 indicadores de pendência encontrados;/.test(aviso)));
  assert.ok(parseCnisPlanilha({ content: 'Competência;Remuneração\n01/2020;1.000,00\n02/2020;' }).avisos.includes('1 linha sem competência ou remuneração foi ignorada.'));
  // Nenhum aviso das leituras mostra a competência no formato interno (AAAA-MM).
  const variados = '11.111.111/0001-11 Empresa Teste\nRemunerações\n01/2020 1.000,00\n01/2020 1.000,00\n02/2020 -1,00\n03/2020 1.500\n04/2020\n05/2020 06/2020 1,00\n07/2020 0,00';
  for (const lido of [parseCnisText(variados), parseCnisExtrato(variados)]) assert.doesNotMatch(lido.avisos.join('\n'), /\b(?:19|20)\d{2}-\d{2}\b/);
});

test('R38D-F-02: o painel do CNIS continua aberto depois da leitura, com os avisos à vista', async () => {
  const { importarCnisOficialOuLocal } = await import('../lib/http/calc-routes.mjs');
  const montar = async () => {
    const ouvintes = {};
    const rolagens = [];
    const avisos = [];
    const workspace = {
      innerHTML: '', dataset: {}, addEventListener: (tipo, ouvinte, captura) => { (ouvintes[tipo] ||= []).push({ ouvinte, captura }); }, querySelectorAll: () => [],
      querySelector: seletor => (workspace.innerHTML.includes(seletor.slice(1, -1)) ? { scrollIntoView: opcoes => rolagens.push({ seletor, ...opcoes }) } : null)
    };
    const tela = createCalculationsFeature({
      documentRef: { getElementById: id => (id === 'calculationsWorkspace' ? workspace : null), querySelector: () => null, querySelectorAll: () => [], defaultView: {}, addEventListener() {} },
      escapeHtml: escapeHtmlTeste, formatCurrency: moedaTeste, renderWorkspace: renderCalculationsWorkspace, showToast: (mensagem, tipo) => avisos.push({ mensagem, tipo }),
      secureFetch: async (rota, { body } = {}) => {
        if (rota !== '/api/calc/cnis/importar') return { ok: true, json: async () => ({ series: [], tabelas: { resumo: { total: 0 } } }) };
        try { const lido = await importarCnisOficialOuLocal({ body: JSON.parse(body) }); return { ok: true, json: async () => lido }; }
        catch (erro) { return { ok: false, json: async () => ({ message: erro.message }) }; }
      }
    });
    tela.init();
    await tela.reloadCatalog();
    tela.switchTab('previdenciario');
    tela.abrirFluxoPrevidenciario('rmi');
    const painel = () => /<details class="calc-import" data-prev-import( open)?>[\s\S]*?<\/details>/.exec(workspace.innerHTML);
    // A pessoa abre ou fecha o painel: o navegador dispara "toggle" no próprio elemento, sem subir.
    const alternar = open => ouvintes.toggle.filter(item => item.captura === true).forEach(({ ouvinte }) => ouvinte({ target: { open, matches: seletor => seletor === '[data-prev-import]' } }));
    return { tela, painel, alternar, rolagens, avisos, workspace };
  };

  // Reprodução da conferência: 7 linhas, das quais 2 são aproveitáveis.
  const pagina = await montar();
  assert.equal(pagina.painel()[1], undefined, 'começa fechado');
  pagina.alternar(true);
  pagina.tela.state.previdenciario.textoCnis = ['Remunerações', '01/2020 1.000,00', '02/2020 1234.567,89', '03/2020 1.500', '04/2020 -1.000,00', '05/2020 PREM-EXT', '06/2020 07/2020 1.200,00', '08/2020 1.100,00'].join('\n');
  const leitura = pagina.tela.importarCnis();
  assert.equal(pagina.painel()[1], ' open', 'o painel não fecha enquanto lê');
  assert.equal((await leitura).ok, true);
  assert.equal(pagina.painel()[1], ' open');
  assert.match(pagina.painel()[0], /<ul class="calc-memoria-lista" data-prev-import-avisos aria-label="Avisos da leitura do CNIS">/);
  for (const trecho of ['02/2020: o valor &quot;1234.567,89&quot;', '03/2020: o valor &quot;1.500&quot;', 'Remuneração negativa (-1.000,00) na competência 04/2020', '1 competência está sem remuneração legível', 'Linha com várias competências (06/2020, 07/2020)']) {
    assert.ok(pagina.painel()[0].includes(trecho), `aviso visível: ${trecho}\n${pagina.painel()[0]}`);
  }
  assert.deepEqual(pagina.rolagens, [{ seletor: '[data-prev-import-avisos]', block: 'nearest', behavior: 'auto' }]);
  assert.deepEqual(pagina.avisos, [{ mensagem: '2 competências extraídas. 5 linhas ficaram de fora, no todo ou em parte: confira os avisos antes de calcular.', tipo: 'warning' }]);

  // Quem fecha o painel não o vê reabrir sozinho; uma leitura nova mostra os avisos de novo.
  pagina.alternar(false);
  pagina.tela.abrirFluxoPrevidenciario('rmi');
  assert.equal(pagina.painel()[1], undefined);
  pagina.tela.state.previdenciario.textoCnis = '01/2020 1.000,00\n02/2020 -1.000,00';
  await pagina.tela.importarCnis();
  assert.equal(pagina.painel()[1], ' open');
  assert.equal(pagina.avisos.at(-1).mensagem, '1 competência extraída. 1 linha ficou de fora, no todo ou em parte: confira os avisos antes de calcular.');

  // Tudo aproveitado: a mensagem de antes. Leitura recusada: sem rolagem, com o erro na tela e o painel aberto.
  pagina.tela.state.previdenciario.textoCnis = '01/2020 1.000,00\n02/2020 1.100,00';
  await pagina.tela.importarCnis();
  assert.deepEqual(pagina.avisos.at(-1), { mensagem: '2 competências extraídas; confira antes de calcular.', tipo: 'success' });
  const rolagens = pagina.rolagens.length;
  pagina.tela.state.previdenciario.textoCnis = 'nada';
  assert.equal((await pagina.tela.importarCnis()).ok, false);
  assert.equal(pagina.rolagens.length, rolagens);
  assert.equal(pagina.painel()[1], ' open');
  assert.match(pagina.workspace.innerHTML, /role="alert">Nenhuma competência/);

  // A contagem é a mesma nas três leituras.
  assert.equal(parseCnisText('01/2020 1.000,00\n02/2020 1.500\n03/2020 04/2020 1,00\n05/2020 0,00\ncabeçalho').linhasDeFora, 3);
  assert.equal(parseCnisExtrato(`01/2020 1.000,00 02/2020 1.500\n${'x'.repeat(2_001)}\nEmitido em 10/12/2026`).linhasDeFora, 2);
  assert.equal(parseCnisPlanilha({ content: 'Competência;Remuneração\n01/2020;1.000,00\n02/2020;' }).linhasDeFora, 1);
});

test('REV38B-R5-OBS-04: no celular, a rolagem até os avisos do CNIS desconta a barra inferior fixa', async () => {
  const ler = arquivo => readFile(new URL(`../css/views/ui-v2/${arquivo}`, import.meta.url), 'utf8').then(css => css.replace(/\/\*[\s\S]*?\*\//g, ''));
  const [calculos, shell, tokens] = await Promise.all(['calculations.css', 'shell.css', 'tokens.css'].map(ler));
  // Blocos `@media` de até 860 px, com as chaves equilibradas.
  const ate860 = css => [...css.matchAll(/@media \(max-width: 860px\) \{/g)].map(({ index }) => {
    let fim = css.indexOf('{', index) + 1;
    for (let abertas = 1; abertas > 0; fim += 1) abertas += css[fim] === '{' ? 1 : css[fim] === '}' ? -1 : 0;
    return css.slice(index, fim);
  }).join('\n');
  const regra = (css, seletor) => css.split('}').filter(bloco => bloco.split('{').at(-2)?.trim().endsWith(seletor)).map(bloco => bloco.split('{').at(-1)).join(';');
  // Altura em px sem safe area, que entra somada dos dois lados.
  const px = expressao => [...expressao.replace(/var\((--v2-space-[\w-]+)\)/g, (_, nome) => new RegExp(`${nome}:\\s*(\\d+px)`).exec(tokens)[1]).matchAll(/(\d+)px/g)].reduce((soma, [, valor]) => soma + Number(valor), 0);

  const reserva = /scroll-margin-bottom:\s*([^;]+);/.exec(regra(ate860(calculos), '.calc-import [data-prev-import-avisos]'))?.[1];
  assert.ok(reserva, 'a lista de avisos reserva a barra inferior até 860 px');
  assert.match(reserva, /--atrium-safe-bottom/);
  const barra = regra(ate860(shell), '.v2-mobile-nav');
  assert.match(barra, /position: fixed;[\s\S]*bottom: 0;/, 'a barra continua fixa no rodapé');
  const respiro = px('var(--v2-space-1-5)');
  const altura = respiro * 2 + Number(/min-height: (\d+)px/.exec(regra(ate860(shell), '.v2-mobile-nav button'))[1]) + 1;
  assert.ok(altura >= 60, `altura da barra: ${altura}px`);
  assert.ok(px(reserva) >= altura, `reserva de ${px(reserva)}px para barra de ${altura}px`);
  // Fora do celular não há barra, e a rolagem fica como estava. O seletor é o que a tela procura.
  assert.equal(calculos.split('data-prev-import-avisos').length - 1, 1, 'a regra existe só na faixa do celular');
  assert.match(await readFile(new URL('../js/features/calculations.js', import.meta.url), 'utf8'), /querySelector\?\.\('\[data-prev-import-avisos\]'\)\?\.scrollIntoView\?\.\(\{ block: 'nearest'/);
});

// Tela de Configurações com listeners reais; o clique é simulado pelo seletor que o código procura.
function telaDeConfiguracoes({ usuario = null, flush = async () => ({ ok: true }), redesenho = 0, janela } = {}) {
  const elementos = Object.fromEntries(['configurationSearch', 'configurationTabs', 'newConfigurationButton', 'configurationList', 'configurationHeading', 'configurationCount'].map(id => {
    const classes = new Set();
    const ouvintes = {};
    return [id, {
      id, innerHTML: '', textContent: '', value: '', ouvintes, closest: () => null, addEventListener: (tipo, ouvinte) => { ouvintes[tipo] ||= ouvinte; },
      classList: { toggle: (nome, ligar) => (ligar ? classes.add(nome) : classes.delete(nome)), contains: nome => classes.has(nome) }
    }];
  }));
  const focos = [];
  const rolagens = [];
  elementos.configurationList.querySelector = seletor => (elementos.configurationList.innerHTML.includes(seletor.slice(1, -1)) ? { focus: () => focos.push(seletor), scrollIntoView: opcoes => rolagens.push([seletor, opcoes.block]) } : null);
  const avisos = [];
  const modais = [];
  const gravacoes = [];
  const store = {
    state: { configuration: structuredClone(CONFIGURACAO), audit: [], contacts: [] }, lastFlush: null, audit: acao => gravacoes.push(acao), save() {},
    async flush() { const resultado = await flush(store); store.lastFlush = resultado; return Boolean(resultado?.ok); }
  };
  const relogio = { agora: 1_000 };
  // Processador lento: cada redesenho da lista gasta esse tempo.
  let conteudo = '';
  Object.defineProperty(elementos.configurationList, 'innerHTML', { get: () => conteudo, set: valor => { conteudo = valor; relogio.agora += redesenho; } });
  const tela = createConfigurationFeature({
    store, now: () => relogio.agora, getCurrentUser: () => usuario, openModal: (...args) => modais.push(args), showToast: (mensagem, tipo) => avisos.push({ mensagem, tipo }),
    documentRef: { defaultView: janela, documentElement: { dataset: { ui: 'v2' } }, activeElement: null, body: null, getElementById: id => elementos[id] || null, querySelectorAll: () => [], querySelector: () => null }
  });
  tela.init();
  // `dadoEm` é o instante em que a pessoa clicou; o clique que espera na fila é tratado depois.
  const clicar = (atributo, valor = '', dadoEm = relogio.agora) => elementos.configurationList.ouvintes.click({
    preventDefault() {}, stopPropagation() {}, timeStamp: dadoEm,
    target: { closest: seletor => (seletor === '[data-delete-confirmation]' && /^data-(?:confirm|cancel)-delete-config$/.test(atributo) ? {} : seletor === `[${atributo}]` ? { dataset: { [atributo.replace(/^data-/, '').replace(/-(\w)/g, (_, letra) => letra.toUpperCase())]: String(valor) } } : null) }
  });
  const abrir = secao => { tela.section = secao; tela.render(); return elementos.configurationList.innerHTML; };
  // Quem lê a pergunta e decide leva mais que o intervalo de proteção.
  const confirmar = () => { relogio.agora += DELETE_CONFIRMATION_DELAY_MS; return clicar('data-confirm-delete-config'); };
  return { tela, store, elementos, focos, rolagens, avisos, modais, gravacoes, relogio, clicar, confirmar, abrir };
}

test('R38C-F-03: excluir item das configurações pede confirmação na própria linha', async () => {
  const { store, elementos, focos, avisos, gravacoes, relogio, clicar, confirmar, abrir } = telaDeConfiguracoes();
  const lista = () => elementos.configurationList.innerHTML;
  const nomes = () => store.state.configuration.taskDefinitions.map(item => item.name);
  const originais = nomes();
  abrir('taskDefinitions');
  assert.doesNotMatch(lista(), /data-confirm-delete-config/);

  clicar('data-delete-config', 0);
  assert.deepEqual(nomes(), originais, 'o primeiro clique não exclui');
  assert.match(lista(), new RegExp(`aria-label="Confirmar exclusão de ${originais[0]}"`));
  assert.equal(lista().match(/data-confirm-delete-config/g).length, 1);
  assert.equal(focos.at(-1), '[data-cancel-delete-config]', 'o teclado continua no item, na opção que não exclui');

  clicar('data-cancel-delete-config');
  assert.deepEqual(nomes(), originais);
  assert.doesNotMatch(lista(), /data-confirm-delete-config/);
  assert.equal(focos.at(-1), '[data-delete-config="0"]');

  // A confirmação vale para o item: lista alterada por outra pessoa cancela o pedido.
  relogio.agora += LIST_SETTLE_DELAY_MS;
  clicar('data-delete-config', 0);
  assert.match(lista(), /data-confirm-delete-config/);
  store.state.configuration.taskDefinitions.reverse();
  await confirmar();
  assert.deepEqual(nomes(), [...originais].reverse());
  store.state.configuration.taskDefinitions.reverse();

  // Clique duplo em "Confirmar exclusão" remove um item só.
  clicar('data-delete-config', 0);
  confirmar();
  confirmar();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(nomes(), originais.slice(1));
  assert.deepEqual(gravacoes, ['Configuração removida']);
  assert.deepEqual(avisos.map(aviso => aviso.tipo), ['success']);

  // Trocar de seção descarta o pedido.
  clicar('data-delete-config', 0);
  elementos.configurationTabs.ouvintes.click({ target: { closest: () => ({ dataset: { configSection: 'stages' } }) } });
  assert.doesNotMatch(abrir('taskDefinitions'), /data-confirm-delete-config/);

  // A busca digitada continua valendo depois do pedido.
  elementos.configurationSearch.value = 'nada parecido';
  clicar('data-delete-config', 0);
  assert.match(lista(), /Nenhum item/);
});

test('REV38B-R2-OBS-03: toque duplo, clique repetido e tecla segurada não confirmam a exclusão', async () => {
  const { store, elementos, focos, modais, relogio, clicar, confirmar, abrir } = telaDeConfiguracoes();
  const lista = elementos.configurationList;
  const nomes = () => store.state.configuration.taskDefinitions.map(item => item.name);
  const originais = nomes();
  abrir('taskDefinitions');

  // Reprodução da revisão: dois acionamentos seguidos. O segundo não exclui e a pergunta continua na tela.
  for (const intervalo of [0, 2, 300, DELETE_CONFIRMATION_DELAY_MS - 303]) {
    if (intervalo === 0) clicar('data-delete-config', 0);
    relogio.agora += intervalo;
    await clicar('data-confirm-delete-config');
    assert.deepEqual(nomes(), originais, `${intervalo} ms`);
    assert.match(lista.innerHTML, /data-confirm-delete-config/);
  }
  // Depois do intervalo a mesma pergunta vale, sem pedir de novo.
  relogio.agora += 400;
  await clicar('data-confirm-delete-config');
  assert.deepEqual(nomes(), originais.slice(1));
  relogio.agora += LIST_SETTLE_DELAY_MS;

  // Cancelar vale na hora e um novo pedido recomeça o intervalo.
  clicar('data-delete-config', 0);
  clicar('data-cancel-delete-config');
  assert.doesNotMatch(lista.innerHTML, /data-confirm-delete-config/);
  relogio.agora += 5_000;
  clicar('data-delete-config', 0);
  await clicar('data-confirm-delete-config');
  assert.deepEqual(nomes(), originais.slice(1));
  assert.equal(focos.at(-1), '[data-cancel-delete-config]');

  // Enter ou espaço segurado: a repetição não aciona nenhum botão da exclusão; a primeira pressão continua valendo.
  const tecla = (key, repeat, seletorAtivo) => {
    let impedida = false;
    lista.ouvintes.keydown({ key, repeat, preventDefault: () => { impedida = true; }, target: { closest: seletor => (seletor.split(', ').includes(seletorAtivo) ? {} : null) } });
    return impedida;
  };
  for (const key of ['Enter', ' ']) {
    for (const alvo of ['[data-delete-config]', '[data-delete-confirmation]']) {
      assert.equal(tecla(key, true, alvo), true, `${key} segurado em ${alvo}`);
      assert.equal(tecla(key, false, alvo), false, `${key} em ${alvo}`);
    }
    assert.equal(tecla(key, true, '.config-row-open'), false);
  }
  assert.equal(tecla('Tab', true, '[data-delete-confirmation]'), false);

  // O segundo toque no celular cai na pergunta: não abre a edição do item nem desfaz o pedido.
  clicar('data-delete-confirmation');
  assert.equal(modais.length, 0);
  assert.match(lista.innerHTML, /role="group" aria-label="Excluir [^"]+\?" data-delete-confirmation><span class="configuration-delete-question" aria-hidden="true">Excluir este item\?<\/span>/);
  assert.match(lista.innerHTML, /aria-label="Cancelar exclusão de [^"]+">Cancelar</);
  await confirmar();
  assert.deepEqual(nomes(), originais.slice(2));

  // Até 440 px a pergunta ocupa a linha do antigo "Excluir" (44 px) e empurra os botões para baixo.
  const css = await lerFonte('css/views/ui-v2/configuration.css');
  const celular = css.slice(css.indexOf('@media (max-width: 440px)'), css.indexOf('@media (prefers-reduced-motion'));
  const alturaExcluir = /\.btn-delete-config-row \{ width: 100%; min-height: (\d+)px; \}/.exec(celular)?.[1];
  const pergunta = /\.configuration-delete-question \{([^}]*)\}/.exec(celular)?.[1] || '';
  assert.match(pergunta, /flex: 1 0 100%;/);
  assert.equal(/min-height: (\d+)px/.exec(pergunta)?.[1], alturaExcluir);
  assert.match(celular, /> \.configuration-row-actions \{ flex-wrap: wrap; \}/);
});

test('R38D-F-01: clique duplo em "Confirmar exclusão" não alcança o item que sobe para o lugar', async () => {
  // O que pode ficar sob o segundo clique depois do redesenho: situação, edição, exclusão e a própria pergunta.
  const alvos = [['data-toggle-status', 0], ['data-config-index', 0], ['data-delete-config', 0], ['data-confirm-delete-config', ''], ['data-toggle-status', 1]];
  for (const intervalo of [0, 120, 250, 500, LIST_SETTLE_DELAY_MS - 1]) {
    for (const [atributo, valor] of alvos) {
      const caso = `${atributo}="${valor}" depois de ${intervalo} ms`;
      const pagina = telaDeConfiguracoes();
      const definicoes = () => structuredClone(pagina.store.state.configuration.taskDefinitions);
      const esperado = definicoes().slice(1);
      pagina.abrir('taskDefinitions');
      pagina.clicar('data-delete-config', 0);
      const exclusao = pagina.confirmar();
      assert.doesNotMatch(pagina.elementos.configurationList.innerHTML, /data-confirm-delete-config/, 'a lista já foi redesenhada quando o segundo clique chega');
      pagina.relogio.agora += intervalo;
      await pagina.clicar(atributo, valor);
      assert.equal(await exclusao, undefined);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(definicoes(), esperado, caso);
      assert.deepEqual(pagina.gravacoes, ['Configuração removida'], caso);
      assert.deepEqual(pagina.avisos.map(aviso => aviso.mensagem), ['Item removido com sucesso.'], caso);
      assert.equal(pagina.modais.length, 0, caso);
      assert.doesNotMatch(pagina.elementos.configurationList.innerHTML, /data-confirm-delete-config/, caso);
    }
  }

  // Passado o instante, o clique seguinte vale normalmente, inclusive outra exclusão.
  const pagina = telaDeConfiguracoes();
  const nomes = () => pagina.store.state.configuration.taskDefinitions.map(item => item.name);
  const originais = nomes();
  pagina.abrir('taskDefinitions');
  pagina.clicar('data-delete-config', 0);
  await pagina.confirmar();
  await new Promise(resolve => setImmediate(resolve));
  pagina.relogio.agora += LIST_SETTLE_DELAY_MS;
  await pagina.clicar('data-toggle-status', 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pagina.store.state.configuration.taskDefinitions[0].status, 'inativo');
  pagina.clicar('data-config-index', 0);
  assert.equal(pagina.modais.length, 1);
  pagina.clicar('data-delete-config', 0);
  await pagina.confirmar();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(nomes(), originais.slice(2));
  // Trocar de seção não espera.
  pagina.elementos.configurationTabs.ouvintes.click({ target: { closest: () => ({ dataset: { configSection: 'stages' } }) } });
  assert.equal(pagina.tela.section, 'stages');

  // Falha na gravação: o item volta, as linhas descem, e o clique que chega nesse instante também é ignorado.
  let responder;
  const instavel = telaDeConfiguracoes({ flush: () => new Promise(resolve => { responder = resolve; }) });
  instavel.abrir('taskDefinitions');
  instavel.clicar('data-delete-config', 0);
  instavel.confirmar();
  instavel.relogio.agora += 5_000;
  responder({ ok: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(instavel.store.state.configuration.taskDefinitions.length, originais.length);
  instavel.clicar('data-toggle-status', 0);
  assert.deepEqual(instavel.gravacoes, ['Configuração removida']);
  assert.equal(instavel.store.state.configuration.taskDefinitions[0].status, CONFIGURACAO.taskDefinitions[0].status);
});

test('R38E-F-01: com a página lenta, vale o instante em que o clique foi dado, e a espera conta do fim do redesenho', async () => {
  const vizinhos = [['data-toggle-status', 0], ['data-config-index', 0], ['data-delete-config', 0]];
  const terminar = () => new Promise(resolve => setImmediate(resolve));
  const excluir = pagina => {
    pagina.abrir('taskDefinitions');
    pagina.clicar('data-delete-config', 0);
    return pagina.confirmar();
  };
  const intocado = (pagina, caso) => {
    assert.deepEqual(pagina.store.state.configuration.taskDefinitions, structuredClone(CONFIGURACAO.taskDefinitions).slice(1), caso);
    assert.deepEqual(pagina.gravacoes, ['Configuração removida'], caso);
    assert.equal(pagina.modais.length, 0, caso);
    assert.doesNotMatch(pagina.elementos.configurationList.innerHTML, /data-confirm-delete-config/, caso);
  };
  // Medidas da rodada 38E: cliques no mesmo instante, tratado 866 ms depois; e com 206 ms de diferença, tratado aos 740 ms.
  for (const [entreCliques, atraso] of [[0, 866], [206, 740], [206, 3_000], [650, 9_000]]) {
    for (const [atributo, valor] of vizinhos) {
      const pagina = telaDeConfiguracoes({ redesenho: 300 });
      pagina.abrir('taskDefinitions');
      pagina.clicar('data-delete-config', 0);
      pagina.relogio.agora += DELETE_CONFIRMATION_DELAY_MS;
      const primeiro = pagina.relogio.agora;
      const exclusao = pagina.clicar('data-confirm-delete-config');
      await terminar();
      pagina.relogio.agora = Math.max(pagina.relogio.agora, primeiro + atraso);
      pagina.clicar(atributo, valor, primeiro + entreCliques);
      await exclusao;
      await terminar();
      intocado(pagina, `${atributo}: dado ${entreCliques} ms depois, tratado aos ${atraso} ms`);
    }
  }

  // Redesenho mais longo que a espera: o clique dado logo depois de a lista mudar ainda é ignorado.
  for (const [depois, vale] of [[1, false], [LIST_SETTLE_DELAY_MS - 1, false], [LIST_SETTLE_DELAY_MS, true]]) {
    const pagina = telaDeConfiguracoes({ redesenho: 2_000 });
    let fimDoRedesenho;
    pagina.store.flush = async () => { fimDoRedesenho = pagina.relogio.agora; return true; };
    excluir(pagina);
    fimDoRedesenho = pagina.relogio.agora;
    await terminar();
    pagina.relogio.agora = Math.max(pagina.relogio.agora, fimDoRedesenho + depois);
    pagina.clicar('data-config-index', 0, fimDoRedesenho + depois);
    assert.equal(pagina.modais.length, vale ? 1 : 0, `${depois} ms depois do redesenho`);
  }

  // O navegador ainda precisa montar e pintar as linhas: até lá, nenhum clique na lista vale, e a espera recomeça dali.
  const quadros = [];
  const pagina = telaDeConfiguracoes({ janela: { requestAnimationFrame: chamar => quadros.push(chamar), setTimeout: chamar => quadros.push(chamar) } });
  excluir(pagina);
  await terminar();
  pagina.relogio.agora += 5_000;
  pagina.clicar('data-toggle-status', 0);
  intocado(pagina, 'antes de a tela ser pintada');
  while (quadros.length) quadros.shift()();
  pagina.relogio.agora += LIST_SETTLE_DELAY_MS - 1;
  pagina.clicar('data-toggle-status', 0);
  intocado(pagina, 'logo depois de pintada');
  pagina.relogio.agora += 1;
  pagina.clicar('data-config-index', 0);
  assert.equal(pagina.modais.length, 1, 'passada a espera, o clique vale');

  // Clique duplo em "Excluir" com a página lenta: o segundo não confirma, não edita nem alterna a situação.
  for (const atributo of ['data-confirm-delete-config', 'data-config-index', 'data-toggle-status']) {
    const lenta = telaDeConfiguracoes({ redesenho: 1_500 });
    lenta.abrir('taskDefinitions');
    const primeiro = lenta.relogio.agora;
    lenta.clicar('data-delete-config', 0);
    lenta.relogio.agora += DELETE_CONFIRMATION_DELAY_MS + 200;
    await lenta.clicar(atributo, atributo === 'data-confirm-delete-config' ? '' : 0, primeiro + 150);
    assert.deepEqual(lenta.store.state.configuration.taskDefinitions, CONFIGURACAO.taskDefinitions, atributo);
    assert.deepEqual([lenta.modais.length, lenta.gravacoes.length], [0, 0], atributo);
    assert.match(lenta.elementos.configurationList.innerHTML, /data-confirm-delete-config/, `${atributo}: a pergunta continua na tela`);
  }

  // Relógio do evento ausente, em outra base ou parado (computador suspenso): vale o instante em que o clique é tratado.
  for (const carimbo of [null, 0, Number.NaN, Date.now(), 1]) {
    const outra = telaDeConfiguracoes();
    excluir(outra);
    await terminar();
    outra.clicar('data-config-index', 0, carimbo);
    assert.equal(outra.modais.length, 0, `carimbo ${carimbo}: dentro da espera`);
    outra.relogio.agora += 60_000;
    outra.clicar('data-config-index', 0, carimbo);
    assert.equal(outra.modais.length, 1, `carimbo ${carimbo}: depois da espera`);
  }
});

test('REV38B-R10-OBS-01: clique duplo em "Cancelar" não alcança a linha que sobe para o lugar', async () => {
  const terminar = () => new Promise(resolve => setImmediate(resolve));
  const cancelar = pagina => {
    pagina.abrir('taskDefinitions');
    pagina.clicar('data-delete-config', 0);
    pagina.relogio.agora += 5_000;
    pagina.clicar('data-cancel-delete-config');
    assert.doesNotMatch(pagina.elementos.configurationList.innerHTML, /data-confirm-delete-config/, 'a pergunta fecha no primeiro clique');
    return pagina.relogio.agora;
  };
  const intocado = (pagina, caso) => {
    assert.deepEqual(pagina.store.state.configuration, CONFIGURACAO, caso);
    assert.deepEqual([pagina.modais.length, pagina.gravacoes.length, pagina.avisos.length], [0, 0, 0], caso);
    assert.doesNotMatch(pagina.elementos.configurationList.innerHTML, /data-confirm-delete-config/, caso);
  };
  // O vizinho de baixo e o próprio item: exclusão, edição e situação.
  const alvos = [1, 0].flatMap(linha => ['data-delete-config', 'data-config-index', 'data-toggle-status'].map(atributo => [atributo, linha]));
  for (const redesenho of [0, 300]) {
    for (const intervalo of [0, 180, 350, LIST_SETTLE_DELAY_MS - 1]) {
      for (const [atributo, linha] of alvos) {
        const pagina = telaDeConfiguracoes({ redesenho });
        const fim = cancelar(pagina);
        // Tratado bem depois: vale o instante em que o clique foi dado.
        pagina.relogio.agora = fim + (redesenho ? 3_000 : intervalo);
        await pagina.clicar(atributo, linha, fim + intervalo);
        await terminar();
        intocado(pagina, `${atributo}="${linha}", ${intervalo} ms depois, redesenho de ${redesenho} ms`);
      }
    }
  }

  // Passada a espera, "Excluir" do mesmo item volta a perguntar e a excluir; editar também funciona.
  const pagina = telaDeConfiguracoes();
  cancelar(pagina);
  assert.equal(pagina.focos.at(-1), '[data-delete-config="0"]', 'o foco volta ao "Excluir" do item');
  pagina.relogio.agora += LIST_SETTLE_DELAY_MS;
  pagina.clicar('data-config-index', 1);
  assert.equal(pagina.modais.length, 1);
  pagina.clicar('data-delete-config', 0);
  assert.match(pagina.elementos.configurationList.innerHTML, /data-confirm-delete-config/);
  await pagina.confirmar();
  await terminar();
  assert.deepEqual(pagina.store.state.configuration.taskDefinitions, CONFIGURACAO.taskDefinitions.slice(1));

  // Enquanto o navegador não pinta as linhas, nenhum clique vale; a espera conta da pintura.
  const quadros = [];
  const lenta = telaDeConfiguracoes({ janela: { requestAnimationFrame: chamar => quadros.push(chamar), setTimeout: chamar => quadros.push(chamar) } });
  cancelar(lenta);
  lenta.relogio.agora += 5_000;
  lenta.clicar('data-delete-config', 1);
  intocado(lenta, 'antes de a tela ser pintada');
  while (quadros.length) quadros.shift()();
  lenta.relogio.agora += LIST_SETTLE_DELAY_MS - 1;
  lenta.clicar('data-delete-config', 1);
  intocado(lenta, 'logo depois de pintada');
  lenta.relogio.agora += 1;
  lenta.clicar('data-delete-config', 0);
  assert.match(lenta.elementos.configurationList.innerHTML, /data-confirm-delete-config/, 'passada a espera, o clique vale');
});

/** Declarações que valem para o seletor nessa largura de janela, na ordem do arquivo (sem calcular especificidade). */
function estiloNaLargura(css, seletor, largura) {
  const vale = condicao => condicao.split(' and ').every(parte => {
    const [, limite, valor] = /\((min|max)-width: (\d+)px\)/.exec(parte) || [];
    return limite ? (limite === 'min' ? largura >= Number(valor) : largura <= Number(valor)) : parte.trim() === '@media';
  });
  const limpo = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const estilo = {};
  // Um bloco @media por vez; fora dele, a regra vale sempre.
  for (const [, condicao, bloco, seletores, corpo] of limpo.matchAll(/(@media[^{]+)\{((?:[^{}]*\{[^{}]*\})*)\s*\}|([^{}@]+)\{([^{}]*)\}/g)) {
    if (condicao && !vale(condicao.replace('@media ', '@media and ').trim())) continue;
    for (const [, nomes, declaracoes] of condicao ? bloco.matchAll(/([^{}]+)\{([^{}]*)\}/g) : [[null, seletores, corpo]]) {
      if (!nomes.split(/,\s*(?=html)/).some(nome => nome.trim() === `html[data-ui="v2"] ${seletor}`)) continue;
      for (const declaracao of declaracoes.split(';')) {
        const [propriedade, ...valor] = declaracao.split(':');
        if (valor.length) estilo[propriedade.trim()] = valor.join(':').trim();
      }
    }
  }
  return estilo;
}

test('R38E-F-02: a confirmação de exclusão mostra o nome do item em qualquer largura', async () => {
  const css = await lerFonte('css/views/ui-v2/configuration.css');
  const pedido = '#configurationList > [data-config-index]:has(> [data-delete-confirmation])';
  const acoes = '#configurationList > [data-config-index] > .configuration-row-actions[data-delete-confirmation]';
  for (const largura of [390, 440, 441, 700, 760, 860, 861, 900, 1000, 1024, 1100, 1240, 1250, 1920]) {
    // O nome e a área quebram em linhas; não são cortados com reticências.
    const texto = estiloNaLargura(css, `${pedido} .config-row-info :is(strong, span)`, largura);
    assert.deepEqual([texto['white-space'], texto.overflow, texto['overflow-wrap']], ['normal', 'visible', 'anywhere'], `${largura}px`);
    if (largura <= 440) {
      assert.equal(estiloNaLargura(css, '#configurationList > .configuration-row', largura)['flex-direction'], 'column', `${largura}px`);
    } else if (largura <= 1240) {
      assert.equal(estiloNaLargura(css, pedido, largura)['flex-wrap'], 'wrap', `${largura}px`);
      // Os botões ocupam a linha de baixo inteira e também quebram, para não passar da borda.
      assert.deepEqual([estiloNaLargura(css, acoes, largura).flex, estiloNaLargura(css, acoes, largura)['flex-wrap']], ['1 0 100%', 'wrap'], `${largura}px`);
      assert.equal(estiloNaLargura(css, '#configurationList [data-delete-confirmation] > .configuration-delete-question', largura).display, 'block', `${largura}px`);
    } else {
      assert.equal(estiloNaLargura(css, pedido, largura)['flex-wrap'], undefined, `${largura}px: tudo em uma linha`);
    }
  }
  // Os seletores correspondem ao HTML da tela, e a linha comum não muda.
  const { clicar, abrir, elementos, rolagens } = telaDeConfiguracoes();
  assert.doesNotMatch(abrir('taskDefinitions'), /data-delete-confirmation/);
  clicar('data-delete-config', 0);
  // A linha cresce: na borda da lista ou atrás da barra inferior, a tela rola até os botões.
  assert.deepEqual(rolagens, [['[data-delete-confirmation]', 'nearest']]);
  const margem = largura => estiloNaLargura(css, '#configurationList [data-delete-confirmation]', largura)['scroll-margin-bottom'];
  assert.deepEqual([390, 860, 861].map(margem), ['calc(96px + var(--atrium-safe-bottom, 0px))', 'calc(96px + var(--atrium-safe-bottom, 0px))', undefined]);
  const linha = /<article class="configuration-row" role="listitem" data-config-index="0">[\s\S]*?<\/article>/.exec(elementos.configurationList.innerHTML)[0];
  assert.match(linha, /<span class="config-row-info"><strong>[^<]+<\/strong><span>[^<]+<\/span><span class="config-points">/);
  assert.match(linha, /<div class="configuration-row-actions"[^>]* data-delete-confirmation><span class="configuration-delete-question"[^>]*>[^<]+<\/span><button[^>]*data-confirm-delete-config[\s\S]*<\/button><\/div>\s*<\/article>$/);
});

/** Largura do texto em px, somando os avanços da fonte da interface (tabelas `cmap` formato 4 e `hmtx`). */
async function medidorDeTexto(peso) {
  const fonte = await readFile(new URL(`../assets/fonts/inter-${peso}.ttf`, import.meta.url));
  const tabela = {};
  for (let i = 0; i < fonte.readUInt16BE(4); i += 1) tabela[fonte.toString('latin1', 12 + i * 16, 16 + i * 16)] = fonte.readUInt32BE(20 + i * 16);
  let mapa;
  for (let i = 0; i < fonte.readUInt16BE(tabela.cmap + 2); i += 1) {
    const inicio = tabela.cmap + fonte.readUInt32BE(tabela.cmap + 8 + i * 8);
    if (fonte.readUInt16BE(inicio) === 4) mapa = inicio;
  }
  const trechos = fonte.readUInt16BE(mapa + 6) / 2;
  const glifo = codigo => {
    for (let i = 0; i < trechos; i += 1) {
      if (codigo > fonte.readUInt16BE(mapa + 14 + i * 2)) continue;
      const inicio = fonte.readUInt16BE(mapa + 16 + trechos * 2 + i * 2);
      const soma = fonte.readInt16BE(mapa + 16 + trechos * 4 + i * 2);
      const posicao = mapa + 16 + trechos * 6 + i * 2;
      const desvio = fonte.readUInt16BE(posicao);
      assert.ok(codigo >= inicio, `a fonte tem o caractere ${codigo}`);
      return desvio ? (fonte.readUInt16BE(posicao + desvio + (codigo - inicio) * 2) + soma) & 0xffff : (codigo + soma) & 0xffff;
    }
    return 0;
  };
  const ultimo = fonte.readUInt16BE(tabela.hhea + 34) - 1;
  const avanco = letra => fonte.readUInt16BE(tabela.hmtx + Math.min(glifo(letra.codePointAt(0)), ultimo) * 4);
  return (texto, tamanho) => [...texto].reduce((total, letra) => total + avanco(letra), 0) / fonte.readUInt16BE(tabela.head + 18) * tamanho;
}

test('REV38B-R10-OBS-02: de 441 a 1240 px, a pergunta e os dois botões cabem na mesma linha', async () => {
  const css = await lerFonte('css/views/ui-v2/configuration.css');
  const tokens = Object.fromEntries([...(await lerFonte('css/views/ui-v2/tokens.css')).matchAll(/(--v2-space-\d+): (\d+)px/g)].map(([, nome, valor]) => [nome, Number(valor)]));
  const px = valor => { const [, nome, numero] = /^(?:var\((--v2-space-\d+)\)|(\d+)(?:px)?)$/.exec(valor) || []; return nome ? tokens[nome] : Number(numero); };
  const medir = { 400: await medidorDeTexto(400), 700: await medidorDeTexto(700) };
  const { clicar, abrir, elementos } = telaDeConfiguracoes();
  abrir('taskDefinitions');
  clicar('data-delete-config', 0);
  const bloco = /data-delete-confirmation>([\s\S]*?)<\/div>/.exec(elementos.configurationList.innerHTML)[1];
  const pergunta = /configuration-delete-question"[^>]*>([^<]+)</.exec(bloco)[1];
  const botoes = [...bloco.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(([, texto]) => texto);
  assert.deepEqual([pergunta, botoes], ['Excluir este item?', ['Confirmar exclusão', 'Cancelar']]);

  // O que sobra da janela para a linha, pelas larguras de lista da rodada 38E (medidas de 900 a 1180 px, calculadas nas demais): sem menu lateral até 860 px,
  // com o menu até 900 px e, dali em diante, com as seções também ao lado.
  const disponivel = largura => largura - (largura <= 860 ? 82 : largura <= 900 ? 349 : 616);
  const espaco = px(estiloNaLargura(css, '#configurationList > [data-config-index] > .configuration-row-actions', 1000).gap);
  const linhasDaPergunta = (tamanho, cabe) => {
    let linhas = 1;
    let atual = '';
    for (const palavra of pergunta.split(' ')) {
      if (medir[400](palavra, tamanho) > cabe) return Number.POSITIVE_INFINITY;
      const junto = atual ? `${atual} ${palavra}` : palavra;
      if (medir[400](junto, tamanho) <= cabe) atual = junto;
      else { linhas += 1; atual = palavra; }
    }
    return linhas;
  };
  // O estilo só muda nos limites declarados no arquivo: uma leitura por faixa, e a conta em cada largura.
  const limites = [...new Set([...css.matchAll(/\((min|max)-width: (\d+)px\)/g)].map(([, tipo, valor]) => Number(valor) + (tipo === 'max' ? 1 : 0)))];
  const estilos = new Map();
  const estilosEm = largura => {
    const faixa = limites.filter(limite => largura >= limite).length;
    if (!estilos.has(faixa)) estilos.set(faixa, ['.button', '.configuration-delete-question'].map(alvo => estiloNaLargura(css, `#configurationList [data-delete-confirmation] > ${alvo}`, largura)));
    return estilos.get(faixa);
  };
  for (let largura = 441; largura <= 1240; largura += 1) {
    const [botao, texto] = estilosEm(largura);
    // Os botões não encolhem nem quebram o rótulo; a pergunta fica com o que sobra e não empurra ninguém para baixo.
    assert.deepEqual([botao.flex, botao['white-space'], texto.flex, texto['min-width'], texto.display], ['0 0 auto', 'nowrap', '1 1 0', '0', 'block'], `${largura}px`);
    for (const [estilo, propriedade] of [[texto, 'overflow'], [texto, 'text-overflow'], [texto, 'white-space'], [botao, 'overflow'], [botao, 'display']]) assert.equal(estilo[propriedade], undefined, `${largura}px: nada é cortado nem escondido`);
    assert.ok(px(botao['font-size']) >= 12 && px(texto['font-size']) >= 12, `${largura}px: letra legível`);
    const ocupado = botoes.reduce((total, rotulo) => total + espaco + 2 + 2 * px(botao['padding-inline']) + medir[botao['font-weight']](rotulo, px(botao['font-size'])), 0);
    const sobra = disponivel(largura) - ocupado;
    assert.ok(sobra > 0, `${largura}px: os dois botões cabem lado a lado`);
    const linhas = linhasDaPergunta(px(texto['font-size']), sobra);
    // Até duas linhas de texto não passam da altura do botão.
    assert.ok(linhas <= 2 && linhas * px(texto['font-size']) * Number(texto['line-height']) <= 40, `${largura}px: pergunta em ${linhas} linhas, com ${sobra.toFixed(1)} px`);
    if (largura <= 900 || largura > 960) assert.equal(linhas, 1, `${largura}px: a pergunta fica em uma linha`);
  }
  // Fora da faixa nada muda: até 440 px os botões descem e têm 44 px; acima de 1240 px, tudo fica na linha do item.
  for (const largura of [390, 440, 1241, 1920]) assert.deepEqual(estiloNaLargura(css, '#configurationList [data-delete-confirmation] > .button', largura), {}, `${largura}px`);
  assert.equal(estiloNaLargura(css, '#configurationList > [data-config-index] > .configuration-row-actions .button', 440)['min-height'], '44px');
});

test('R38E-F-03: de 768 a 1240 px, os filtros da lista de Tarefas não se sobrepõem nem passam da borda', async () => {
  const css = await lerFonte('css/views/ui-v2/tasks.css');
  const html = await lerFonte('index.html');
  // Larguras medidas na rodada 38E, com folga no contador para "1000 exibidas".
  const MINIMO = { search: 200, situacao: 150, ordenar: 180, mine: 189, count: 100 };
  const [folga, encaixe] = [12, 26];
  const itens = [['search', '.task-list-search'], ['situacao', null], ['ordenar', null], ['mine', '.task-list-mine'], ['count', '.task-list-visible-count']];
  const painel = /<div class="task-list-controls">([\s\S]*?)<\/div>\s*<div class="task-list"/.exec(html)[1];
  assert.deepEqual(['task-list-search', 'taskListStatusFilter', 'taskListSort', 'task-list-mine', 'task-list-visible-count', 'task-bulk-assign'].map(nome => painel.indexOf(nome)).toSorted((a, b) => a - b),
    ['task-list-search', 'taskListStatusFilter', 'taskListSort', 'task-list-mine', 'task-list-visible-count', 'task-bulk-assign'].map(nome => painel.indexOf(nome)), 'a ordem dos controles é a que a grade supõe');

  /** Distribui os controles nas linhas da grade, como o navegador: cada um na próxima coluna livre ou na que a regra pede. */
  const linhas = largura => {
    const colunas = estiloNaLargura(css, '.task-list-controls', largura)['grid-template-columns'].replace(/repeat\((\d+), (minmax\([^)]*\))\)/, (_, vezes, faixa) => Array(Number(vezes)).fill(faixa).join(' ')).match(/minmax\([^)]*\)|auto/g);
    const resultado = [[]];
    let coluna = 0;
    for (const [nome, seletor] of itens) {
      const pedida = seletor && (estiloNaLargura(css, `.task-list-controls > ${seletor}`, largura)['grid-column'] ?? (largura <= 767 ? estiloNaLargura(css, seletor, largura)['grid-column'] : undefined));
      const inicio = pedida === '1 / -1' || pedida === '1' ? 0 : pedida === '-2 / -1' ? colunas.length - 1 : coluna;
      if (inicio < coluna || coluna >= colunas.length) { resultado.push([]); coluna = 0; }
      const destino = pedida ? inicio : coluna;
      resultado.at(-1).push({ nome, coluna: destino, toda: pedida === '1 / -1' });
      coluna = pedida === '1 / -1' ? colunas.length : destino + 1;
    }
    return { colunas, linhas: resultado };
  };
  for (const largura of [768, 800, 860, 861, 880, 900, 960, 961, 1000, 1024, 1100, 1180, 1240, 1250, 1280, 1440, 1920]) {
    const util = largura - (largura >= 861 ? 240 : 0) - (largura >= 1024 ? 40 : 42) - encaixe;
    const grade = linhas(largura);
    // Mínimo de cada coluna: o maior dos controles que ficam só nela.
    const minimos = grade.colunas.map((_, indice) => Math.max(0, ...grade.linhas.flat().filter(item => !item.toda && item.coluna === indice).map(item => MINIMO[item.nome])));
    const total = minimos.reduce((soma, valor) => soma + valor, 0) + folga * (grade.colunas.length - 1);
    assert.ok(total <= util, `${largura}px: os filtros pedem ${total}px e há ${util}px (${JSON.stringify(grade.linhas.map(linha => linha.map(item => item.nome)))})`);
    for (const linha of grade.linhas) assert.equal(new Set(linha.map(item => item.coluna)).size, linha.length, `${largura}px: dois controles na mesma célula`);
    // Nenhuma linha empurra outra: a atribuição em lote, quando aparece, tem a linha dela.
    if (largura <= 1240) assert.equal(estiloNaLargura(css, '.task-list-controls > .task-bulk-assign', largura)['grid-column'], '1 / -1');
  }
  assert.deepEqual([1250, 1024, 900, 860].map(largura => linhas(largura).linhas.map(linha => linha.map(item => item.nome).join('+'))), [
    ['search+situacao+ordenar+mine+count'],
    ['search+situacao+ordenar', 'mine+count'],
    ['search', 'situacao+ordenar', 'mine+count'],
    ['search+situacao+ordenar', 'mine+count']
  ]);
  // Celular: a regra que já existia, uma coluna só.
  for (const largura of [390, 760, 767]) assert.equal(estiloNaLargura(css, '.task-list-controls', largura)['grid-template-columns'], 'minmax(0, 1fr)', `${largura}px`);
});

test('R38D-F-05: Escape na busca fecha a lista, depois devolve o foco; a inicialização troca a apresentação guardada', async () => {
  // Contrato que as suítes de navegador conferem, exercitado aqui no componente real.
  const documentoAnterior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const ouvintes = {};
  const documento = { activeElement: null, addEventListener() {}, getElementById: id => elementos[id] ?? null };
  const elemento = (extra = {}) => {
    const classes = new Set();
    const atributos = new Map();
    return {
      dataset: {}, value: '', innerHTML: '', isConnected: true, getClientRects: () => [{}], closest: () => null, querySelector: () => null, querySelectorAll: () => [],
      classList: { add: nome => classes.add(nome), remove: nome => classes.delete(nome), contains: nome => classes.has(nome), toggle: (nome, valor) => (valor ? classes.add(nome) : classes.delete(nome)) },
      setAttribute: (nome, valor) => atributos.set(nome, String(valor)), removeAttribute: nome => atributos.delete(nome), getAttribute: nome => atributos.get(nome) ?? null,
      addEventListener() {}, focus() { const anterior = documento.activeElement; documento.activeElement = this; this.aoFocar?.({ relatedTarget: anterior }); }, ...extra
    };
  };
  const campo = elemento({ addEventListener: (tipo, ouvir) => { ouvintes[tipo] = ouvir; } });
  campo.aoFocar = evento => ouvintes.focus(evento);
  const elementos = { globalSearch: campo, searchPaletteResults: elemento(), globalSearchPalette: elemento(), profileButton: elemento() };
  elementos.globalSearchPalette.classList.add('hidden');
  Object.defineProperty(globalThis, 'document', { value: documento, configurable: true, writable: true });
  try {
    const busca = createGlobalSearch({ getState: () => ({ contacts: [{ id: 'c1', name: 'Contato Sintético' }] }), normalizeText: texto => String(texto).toLowerCase(), escapeHtml: String, formatDate: String });
    busca.init();
    elementos.profileButton.focus();
    campo.focus();
    campo.value = 'sintético';
    await busca.perform(campo.value);
    assert.equal(elementos.globalSearchPalette.classList.contains('hidden'), false);
    const escape = () => ouvintes.keydown({ key: 'Escape', preventDefault() {} });
    escape();
    assert.equal(elementos.globalSearchPalette.classList.contains('hidden'), true);
    assert.equal(campo.getAttribute('aria-expanded'), 'false');
    assert.equal(documento.activeElement, campo, 'o primeiro Escape não tira o foco do campo');
    assert.equal(campo.value, 'sintético');
    escape();
    assert.equal(documento.activeElement, elementos.profileButton, 'o segundo devolve o foco');
  } finally {
    if (documentoAnterior) Object.defineProperty(globalThis, 'document', documentoAnterior);
    else delete globalThis.document;
  }

  // Quem ajusta a apresentação antiga antes de a inicialização terminar perde o ajuste: a gravação é o sinal de que pode.
  const raiz = { setAttribute(nome, valor) { this[nome] = valor; }, 'data-ui': 'classic' };
  const guardado = new Map([[UI_MODE_KEY, 'classic']]);
  createUiMode({ documentRef: { documentElement: raiz, querySelectorAll: () => [], getElementById: () => null }, storage: { getItem: chave => guardado.get(chave), setItem: (chave, valor) => guardado.set(chave, valor) } }).init();
  assert.equal(raiz['data-ui'], 'v2');
  assert.equal(guardado.get('atrium:ui:mode'), 'v2');
});

test('R38C-F-03: controles de edição seguem a permissão que o servidor aplica', async () => {
  const semPermissao = ['associate', 'contractor', 'support', 'intern', 'finance'].map(officeRoleId => ({ role: 'collaborator', officeRoleId, permissions: ['processes.create'] }));
  const administram = [
    null, { role: 'admin' }, { role: 'master_admin' }, { role: 'collaborator', isPrincipal: true, permissions: [] },
    { role: 'collaborator', officeRoleId: 'manager', permissions: ['office.manage'] }, { role: 'collaborator', officeRoleId: 'operations', permissions: ['settings.manage'] },
    { role: 'collaborator', officeRoleId: 'secretary', permissions: ['office.manage'] }
  ];
  const controles = /config-row-open|data-delete-config|data-toggle-|data-config-index|>Editar /;
  const secoes = ['taskDefinitions', ...SECOES_ADMINISTRADAS].filter(secao => secao !== 'users'); // "Usuários" lista contas de acesso, com regra própria.
  const novoVisivel = tela => !tela.elementos.newConfigurationButton.classList.contains('hidden');
  for (const usuario of administram) {
    const tela = telaDeConfiguracoes({ usuario });
    for (const secao of secoes) {
      assert.match(tela.abrir(secao), /config-row-open[\s\S]*data-delete-config="0"/, `${JSON.stringify(usuario)} × ${secao}`);
      assert.equal(novoVisivel(tela), true);
      assert.doesNotMatch(tela.elementos.configurationCount.textContent, /somente consulta/);
    }
  }
  const secretaria = { role: 'collaborator', officeRoleId: 'secretary', permissions: ['settings.manage'] };
  for (const usuario of [...semPermissao, secretaria]) {
    const tela = telaDeConfiguracoes({ usuario });
    for (const secao of secoes) {
      assert.doesNotMatch(tela.abrir(secao), controles, `${usuario.officeRoleId} × ${secao}`);
      assert.match(tela.elementos.configurationCount.textContent, /somente consulta/);
      assert.equal(novoVisivel(tela), secao === 'taskDefinitions' && usuario !== secretaria, `${usuario.officeRoleId} × incluir em ${secao}`);
    }
    // Clique forçado não abre edição, não pede confirmação e não altera nada.
    const antes = structuredClone(tela.store.state.configuration);
    tela.abrir('taskDefinitions');
    tela.clicar('data-config-index', 0);
    tela.clicar('data-delete-config', 0);
    await tela.confirmar();
    assert.equal(await tela.tela.deleteRecord(0), false);
    assert.equal(await tela.tela.toggleRecordStatus(0), false);
    assert.deepEqual(tela.store.state.configuration, antes);
    assert.equal(tela.modais.length, 0);
    assert.deepEqual(tela.gravacoes, []);
    assert.ok(tela.avisos.every(aviso => aviso.tipo === 'warning'));
    assert.match(tela.tela.refusedMessage('stages'), /não administra as configurações/);
    assert.match(tela.tela.refusedMessage('taskDefinitions'), usuario === secretaria ? /não administra as configurações/ : /pode incluir modelos/);
  }
  // Integrações: quem tem a permissão específica edita só essa seção.
  const integra = telaDeConfiguracoes({ usuario: { role: 'collaborator', officeRoleId: 'associate', permissions: ['integrations.manage'] } });
  assert.match(integra.abrir('integrations'), /data-delete-config/);
  assert.doesNotMatch(integra.abrir('stages'), controles);
  // O portal entrega a pessoa autenticada à tela.
  assert.match(await lerFonte('js/portal.js'), /getCurrentUser: \(\) => window\.AtriumAuth\?\.currentUser/);
});

/** Escritório em Configurações com o pedido de reautenticação da aplicação, ligado a um servidor real. */
async function telaDoEscritorio(baseUrl, headers) {
  const html = { atual: '', botoes: new Map() };
  const marcadas = { atuais: [] };
  const campos = Object.fromEntries(['officeRoleName', 'officeRoleDescription', 'officeRoleFeedback', 'configurationCount', 'configurationHeading'].map(id => [id, { id, value: '', textContent: '', addEventListener() {}, classList: { toggle() {} } }]));
  const rolagens = [];
  campos.officeRoleFeedback.scrollIntoView = opcoes => rolagens.push({ ...opcoes, texto: campos.officeRoleFeedback.textContent });
  const caixa = { querySelectorAll: seletor => (seletor === '[data-office-role-permission]:checked' ? marcadas.atuais.map(value => ({ value })) : []) };
  const formulario = { addEventListener: (tipo, ouvinte) => { formulario[tipo] = ouvinte; } };
  const lista = { get innerHTML() { return html.atual; }, set innerHTML(valor) { html.atual = valor; html.botoes.clear(); }, addEventListener() {}, querySelector: () => null };
  // Cada redesenho cria botões novos, com os atributos que estão no HTML da tela.
  const botoes = seletor => {
    if (!/^\[data-[a-z-]+\]$/.test(seletor)) return [];
    if (!html.botoes.has(seletor)) {
      html.botoes.set(seletor, [...html.atual.matchAll(new RegExp(`<button[^>]*\\s${seletor.slice(1, -1)}="[^>]*>`, 'g'))].map(([marcacao]) => {
        const dataset = Object.fromEntries([...marcacao.matchAll(/data-([a-z-]+)="([^"]*)"/g)].map(([, nome, valor]) => [nome.replace(/-(\w)/g, (_, letra) => letra.toUpperCase()), valor]));
        const botao = { dataset, closest: () => caixa, addEventListener: (tipo, ouvinte) => { botao[tipo] = ouvinte; } };
        return botao;
      }));
    }
    return html.botoes.get(seletor);
  };
  const escolhas = {};
  const pedidos = [];
  const enviados = [];
  const avisos = [];
  const janela = { confirm: () => true, AtriumAuth: { currentWorkspace: { plan: 'basic' } } };
  let responder = null;
  const reautenticacao = createReauthRunner({
    openModal: (modo, titulo, contexto, fields, defaults) => { pedidos.push({ modo, fields }); setImmediate(() => { if (responder) void defaults.onSubmit(responder); else reautenticacao.cancelPrompt(); }); }, closeModal() {}
  });
  const tela = createConfigurationFeature({
    store: { state: { configuration: {}, processes: [], tasks: [], audit: [] } }, showToast: (mensagem, tipo) => avisos.push({ mensagem, tipo }), withReauth: reautenticacao.withReauth,
    documentRef: {
      defaultView: janela, documentElement: { dataset: { ui: 'v2' } }, getElementById: id => (id === 'configurationList' ? lista : id === 'officeRoleForm' && html.atual.includes('id="officeRoleForm"') ? formulario : campos[id] || null),
      querySelectorAll: botoes, querySelector: seletor => escolhas[/^\[data-office-member-(kind|role)=/.exec(seletor)?.[1]] || null
    },
    secureFetch: async (rota, opcoes = {}) => {
      if (opcoes.method) enviados.push({ metodo: opcoes.method, rota, corpo: JSON.parse(opcoes.body || '{}') });
      return fetch(`${baseUrl}${rota}`, { ...opcoes, headers: { ...opcoes.headers, ...headers } });
    }
  });
  tela.section = 'office';
  await tela.loadOfficeData(true);
  tela.render();
  /** Aciona o controle e responde ao pedido de senha e código: `credenciais` nulas cancelam. */
  const acionar = async (run, credenciais) => {
    responder = credenciais;
    pedidos.length = 0; enviados.length = 0; avisos.length = 0; campos.officeRoleFeedback.textContent = '';
    await run();
    return { pedidos: pedidos.length, enviados: enviados.map(({ metodo, corpo }) => `${metodo} ${'password' in corpo ? 'com' : 'sem'} senha`), aviso: campos.officeRoleFeedback.textContent || avisos[0]?.mensagem || '' };
  };
  return {
    headers, html, campos, escolhas, pedidos, rolagens, marcar: permissoes => { marcadas.atuais = permissoes; },
    criar: credenciais => acionar(() => formulario.submit({ preventDefault() {}, currentTarget: caixa }), credenciais),
    salvar: (id, credenciais) => acionar(() => botoes('[data-office-role-save]').find(botao => botao.dataset.officeRoleSave === id).click(), credenciais),
    desativar: (id, credenciais) => acionar(() => botoes('[data-office-role-deactivate]').find(botao => botao.dataset.officeRoleDeactivate === id).click(), credenciais),
    salvarMembro: (id, credenciais) => acionar(() => botoes('[data-office-member-save]').find(botao => botao.dataset.officeMemberSave === id).click(), credenciais)
  };
}

test('R38D-F-03: criar, alterar e desativar papel com permissão crítica pede senha e código e conclui', async () => {
  const cssAnterior = globalThis.CSS;
  globalThis.CSS = { escape: String };
  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    const membro = await createMember(server.baseUrl, master, 'membro.papel', 'associate');
    // Uma confirmação recente libera a sessão por alguns minutos: cada etapa usa uma sessão nova.
    const novaSessao = async (extra = {}) => {
      const res = await postJson(`${server.baseUrl}/api/auth/login`, { username: 'titular.r38', password: ADMIN_PASSWORD, ...extra });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      return telaDoEscritorio(server.baseUrl, sessionFrom(res, body).headers);
    };
    const papeis = async () => (await (await fetch(`${server.baseUrl}/api/office/roles`, { headers: master.headers })).json()).roles.filter(papel => papel.id.startsWith('role-'));
    const certa = { password: ADMIN_PASSWORD, code: '' };
    const errada = { password: 'Senha-Errada-R38B-2026!', code: '' };

    // Criar com permissão crítica.
    let pagina = await novaSessao();
    Object.assign(pagina.campos.officeRoleName, { value: 'Controladoria' });
    pagina.marcar(['roles.manage']);
    assert.deepEqual(await pagina.criar(null), { pedidos: 1, enviados: ['POST sem senha'], aviso: 'Criação cancelada. Nenhum papel foi criado.' });
    assert.deepEqual(await pagina.criar(errada), { pedidos: 1, enviados: ['POST sem senha', 'POST com senha'], aviso: 'Não foi possível criar o papel. Confira a senha e o código do autenticador e tente de novo.' });
    assert.deepEqual(await papeis(), [], 'cancelar ou errar não cria nada');
    assert.equal(pagina.campos.officeRoleName.value, 'Controladoria', 'o formulário fica como estava');
    assert.deepEqual(await pagina.criar(certa), { pedidos: 1, enviados: ['POST sem senha', 'POST com senha'], aviso: '' });
    const [criado] = await papeis();
    assert.deepEqual([criado.name, criado.permissions], ['Controladoria', ['roles.manage']]);
    assert.match(pagina.html.atual, new RegExp(`data-office-role-save="${criado.id}"`), 'a lista mostra o papel criado');
    assert.doesNotMatch(await readFile(path.join(server.dataDirectory, 'security.json'), 'utf8'), /Senha-(?:Titular|Errada)-R38B/, 'a senha não é gravada');
    // Confirmação recente: a ação seguinte não pede de novo.
    pagina.marcar(['roles.manage', 'tasks.read_all']);
    assert.deepEqual(await pagina.salvar(criado.id, null), { pedidos: 0, enviados: ['PATCH sem senha'], aviso: '' });

    // Alterar e desativar.
    pagina = await novaSessao();
    pagina.marcar(['roles.manage', 'members.manage']);
    assert.deepEqual(await pagina.salvar(criado.id, null), { pedidos: 1, enviados: ['PATCH sem senha'], aviso: 'Alteração cancelada. O papel continua como estava.' });
    assert.deepEqual((await papeis())[0].permissions, ['roles.manage', 'tasks.read_all']);
    assert.deepEqual(await pagina.salvar(criado.id, certa), { pedidos: 1, enviados: ['PATCH sem senha', 'PATCH com senha'], aviso: '' });
    assert.deepEqual((await papeis())[0].permissions, ['roles.manage', 'members.manage']);

    // Dar o papel crítico a um membro segue a mesma exigência, na mesma tela.
    pagina = await novaSessao();
    Object.assign(pagina.escolhas, { kind: { value: 'lawyer' }, role: { value: criado.id } });
    assert.deepEqual(await pagina.salvarMembro(membro.id, null), { pedidos: 1, enviados: ['PATCH sem senha'], aviso: 'Alteração cancelada. O membro continua como estava.' });
    assert.deepEqual(await pagina.salvarMembro(membro.id, certa), { pedidos: 1, enviados: ['PATCH sem senha', 'PATCH com senha'], aviso: '' });
    pagina.escolhas.role.value = 'associate';
    assert.equal((await pagina.salvarMembro(membro.id, null)).pedidos, 0);

    pagina = await novaSessao();
    assert.deepEqual(await pagina.desativar(criado.id, null), { pedidos: 1, enviados: ['DELETE sem senha'], aviso: 'Desativação cancelada. O papel continua ativo.' });
    assert.deepEqual(await pagina.desativar(criado.id, errada), { pedidos: 1, enviados: ['DELETE sem senha', 'DELETE com senha'], aviso: 'Não foi possível desativar o papel. Confira a senha e o código do autenticador e tente de novo.' });
    assert.equal((await papeis()).length, 1);
    assert.deepEqual(await pagina.desativar(criado.id, certa), { pedidos: 1, enviados: ['DELETE sem senha', 'DELETE com senha'], aviso: '' });
    assert.deepEqual(await papeis(), []);

    // Sem permissão crítica não há pedido; outra recusa do servidor aparece com o motivo.
    pagina = await novaSessao();
    pagina.campos.officeRoleName.value = 'Apoio';
    pagina.marcar(['tasks.read_all']);
    assert.deepEqual(await pagina.criar(null), { pedidos: 0, enviados: ['POST sem senha'], aviso: '' });
    assert.deepEqual(await pagina.criar(null), { pedidos: 0, enviados: ['POST sem senha'], aviso: 'Já existe um papel com este nome neste escritório.' });
    // O pedido tem senha obrigatória e código só para quem ativou a segunda etapa.
    pagina.marcar(['office.manage']);
    pagina.campos.officeRoleName.value = 'Gestão';
    await pagina.criar(null);
    assert.deepEqual(pagina.pedidos[0].fields.map(({ name, type, required }) => [name, type, required]), [['password', 'password', true], ['code', 'text', false]]);

    // O servidor não afrouxou, em sessão sem confirmação recente: sem senha, com senha errada e em cada rota, a resposta é a mesma.
    const direto = (metodo, rota, corpo, sessao) => fetch(`${server.baseUrl}${rota}`, { method: metodo, headers: { 'Content-Type': 'application/json', ...sessao }, body: JSON.stringify(corpo) });
    const [apoio] = await papeis();
    const { headers: sessaoNova } = await novaSessao();
    for (const [metodo, rota, corpo] of [['POST', '/api/office/roles', { name: 'Direto', permissions: ['settings.manage'] }], ['PATCH', `/api/office/roles/${apoio.id}`, { permissions: ['integrations.manage'] }]]) {
      for (const credencial of [{}, { code: '000000' }, { password: errada.password }]) {
        const res = await direto(metodo, rota, { ...corpo, ...credencial }, sessaoNova);
        assert.deepEqual([res.status, res.headers.get('x-atrium-reauth'), (await res.json()).code], [403, 'required', 'REAUTH_REQUIRED'], `${metodo} ${JSON.stringify(credencial)}`);
      }
    }
    assert.deepEqual((await papeis()).map(papel => [papel.name, papel.permissions]), [['Apoio', ['tasks.read_all']]]);
  } finally {
    await server.stop();
    if (cssAnterior === undefined) delete globalThis.CSS; else globalThis.CSS = cssAnterior;
  }
});

test('R38E-F-04: com vários papéis próprios, a tela rola até o aviso de erro do papel', async () => {
  const cssAnterior = globalThis.CSS;
  globalThis.CSS = { escape: String };
  const server = await startTestServer();
  try {
    const master = await setupMaster(server.baseUrl);
    for (let numero = 1; numero <= 6; numero += 1) {
      const res = await fetch(`${server.baseUrl}/api/office/roles`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...master.headers }, body: JSON.stringify({ name: `Papel Teste ${numero}`, permissions: ['tasks.read_all'] }) });
      assert.ok(res.ok, await res.text());
    }
    const res = await postJson(`${server.baseUrl}/api/auth/login`, { username: 'titular.r38', password: ADMIN_PASSWORD });
    const pagina = await telaDoEscritorio(server.baseUrl, sessionFrom(res, await res.json()).headers);
    const [primeiro] = [...pagina.html.atual.matchAll(/data-office-role-save="([^"]+)"/g)].map(([, id]) => id);
    assert.ok(primeiro);
    // A mensagem vem depois de todos os papéis e do formulário: é por isso que nasce fora da tela.
    assert.ok(pagina.html.atual.indexOf('id="officeRoleFeedback"') > pagina.html.atual.lastIndexOf('data-office-role-save='));
    pagina.marcar(['roles.manage']);
    const { aviso } = await pagina.salvar(primeiro, { password: 'Senha-Errada-R38E-2026!', code: '' });
    assert.equal(aviso, 'Não foi possível salvar o papel. Confira a senha e o código do autenticador e tente de novo.');
    assert.deepEqual(pagina.rolagens, [{ block: 'nearest', behavior: 'auto', texto: aviso }], 'rola uma vez, com a mensagem já escrita');
    // Cancelar também explica o que houve; concluir não rola.
    assert.equal((await pagina.salvar(primeiro, null)).aviso, 'Alteração cancelada. O papel continua como estava.');
    assert.equal(pagina.rolagens.length, 2);
    pagina.marcar(['tasks.read_all']);
    await pagina.salvar(primeiro, null);
    assert.equal(pagina.rolagens.length, 2);
  } finally {
    await server.stop();
    if (cssAnterior === undefined) delete globalThis.CSS; else globalThis.CSS = cssAnterior;
  }
  // A rolagem desconta o topo e a barra inferior, que ficam por cima da página.
  const [, topo, base] = /^(\d+)px calc\((\d+)px \+ var\(--atrium-safe-bottom, 0px\)\)$/.exec(estiloNaLargura(await lerFonte('css/views/ui-v2/configuration.css'), '#view-configuration #officeRoleFeedback', 390)['scroll-margin-block']);
  assert.ok(Number(topo) >= 161 && Number(base) >= 66, `${topo}px e ${base}px`);
  assert.ok(Number(topo) + Number(base) < 844 / 2, 'sobra tela para a mensagem em 390 × 844');
});

test('R38E-F-05: o pedido de senha começa em "Senha de acesso", não no código opcional', async () => {
  const documentoAnterior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const cssAnterior = globalThis.CSS;
  globalThis.CSS = { escape: String };
  const elementos = {};
  const documento = {
    activeElement: null, body: { style: {} }, documentElement: { dataset: { ui: 'v2' } }, querySelector: () => null, querySelectorAll: () => [],
    getElementById: id => (id === 'modalSizeToggle' ? null : (elementos[id] ||= { id, dataset: {}, innerHTML: '', classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, getAttribute: () => null, reset() {}, querySelectorAll: () => [], querySelector: () => null, contains: alvo => elementos.modalFields.campos().some(campo => campo.name === alvo?.name) }))
  };
  /** Campos do HTML da janela, na ordem em que o Tab passa por eles. */
  const campos = () => [...elementos.modalFields.innerHTML.matchAll(/<(input|textarea|select)\b([^>]*)>/g)].map(([, tag, atributos]) => ({ tag, name: /name="([^"]*)"/.exec(atributos)?.[1], type: /type="([^"]*)"/.exec(atributos)?.[1] ?? '', required: /\srequired/.test(atributos) }));
  const combina = (campo, seletor) => {
    const [, tag, resto] = /^(\w+)(.*)$/.exec(seletor.trim()) || [];
    return campo.tag === tag && [...resto.matchAll(/(:not\()?\[type="(\w+)"\]/g)].every(([, nega, tipo]) => (campo.type === tipo) !== Boolean(nega));
  };
  documento.getElementById('modalFields');
  Object.assign(elementos.modalFields, { campos, querySelector: seletor => {
    const campo = campos().find(item => seletor.split(',').some(parte => combina(item, parte)));
    return campo ? { focus: () => { documento.activeElement = campo; } } : null;
  } });
  Object.defineProperty(globalThis, 'document', { value: documento, configurable: true, writable: true });
  try {
    const janela = createModal({ escapeHtml: String });
    const abrir = async acao => {
      documento.activeElement = null;
      acao();
      await new Promise(resolve => setTimeout(resolve, 40));
      return documento.activeElement?.name;
    };
    const reautenticacao = createReauthRunner({ openModal: janela.open, closeModal() {} });
    assert.equal(await abrir(() => { void reautenticacao.promptCredentials(); }), 'password');
    reautenticacao.cancelPrompt();
    // O Tab segue para o código, que continua opcional.
    assert.deepEqual(campos().map(({ name, required }) => [name, required]), [['password', true], ['code', false]]);
    // As outras janelas continuam começando pelo primeiro campo que não é senha.
    const senhaENome = [{ name: 'segredo', label: 'Segredo', type: 'password' }, { name: 'nome', label: 'Nome', type: 'text' }];
    assert.equal(await abrir(() => janela.open('configuration', 'Teste', 'Teste', senhaENome)), 'nome');
  } finally {
    if (cssAnterior === undefined) delete globalThis.CSS; else globalThis.CSS = cssAnterior;
    if (documentoAnterior) Object.defineProperty(globalThis, 'document', documentoAnterior);
    else delete globalThis.document;
  }
});

test('R38E-F-06: as permissões ficam alinhadas ao criar um papel, e a lista de Configurações ocupa a largura até 900 px', async () => {
  const css = await lerFonte('css/views/ui-v2/configuration.css');
  // No formulário, a regra geral dos rótulos (grade) vencia a da permissão: a caixa ia para o centro, e o texto, para baixo.
  assert.equal(estiloNaLargura(css, '#view-configuration .office-form label', 860).display, 'grid');
  const permissao = estiloNaLargura(css, '#view-configuration :is(.office-check, .office-form label.office-check)', 860);
  assert.deepEqual([permissao.display, permissao['align-items'], permissao.gap], ['inline-flex', 'center', '6px']);
  assert.ok(css.indexOf('.office-form label.office-check') > css.indexOf('.office-form label {'));
  const html = await lerFonte('js/features/configuration.js');
  assert.match(html, /<form id="officeRoleForm" class="office-form office-role-body">/);
  assert.match(html, /<label class="office-check"><input type="checkbox" data-office-role-permission/);
  // Em coluna, cada bloco só tinha a largura do próprio conteúdo: a lista parava em 709 px.
  for (const largura of [390, 768, 860, 861, 900]) {
    const tela = estiloNaLargura(css, '#view-configuration.active', largura);
    assert.deepEqual([tela.display, tela['flex-direction'], tela['align-items']], ['flex', 'column', 'stretch'], `${largura}px`);
  }
  assert.deepEqual([estiloNaLargura(css, '#view-configuration.active', 901).display, estiloNaLargura(css, '#view-configuration.active', 901)['align-items']], ['grid', 'start']);
});

test('R38D-F-03: com a segunda etapa ativa, o papel crítico só é criado com o código válido', async () => {
  const server = await startTestServer();
  try {
    let res = await postJson(`${server.baseUrl}/api/auth/setup`, { username: 'titular.mfa', displayName: 'Advogada Titular Teste', email: 'titular.mfa@example.test', password: ADMIN_PASSWORD });
    const setup = await res.json();
    const passo = Math.floor(Date.now() / 30_000);
    res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, code: generateTotp(setup.manualSecret, passo) });
    const verificado = await res.json();
    assert.equal(res.status, 200, JSON.stringify(verificado));
    const pagina = await telaDoEscritorio(server.baseUrl, sessionFrom(res, verificado).headers);
    pagina.campos.officeRoleName.value = 'Controladoria';
    pagina.marcar(['settings.manage']);
    const recusa = 'Não foi possível criar o papel. Confira a senha e o código do autenticador e tente de novo.';
    // Sem código, ou com o código já usado na entrada: o servidor recusa e a tela diz o que conferir.
    for (const code of ['', generateTotp(setup.manualSecret, passo)]) assert.equal((await pagina.criar({ password: ADMIN_PASSWORD, code })).aviso, recusa, code ? 'código usado' : 'sem código');
    assert.deepEqual(await pagina.criar({ password: ADMIN_PASSWORD, code: generateTotp(setup.manualSecret, passo + 1) }), { pedidos: 1, enviados: ['POST sem senha', 'POST com senha'], aviso: '' });
    assert.match(pagina.html.atual, /<strong>Controladoria<\/strong>/);
  } finally {
    await server.stop();
  }
});

test('REV38B-OBS-06: matriz papel × seção no servidor real', async () => {
  const server = await startTestServer();
  try {
    const { baseUrl } = server;
    const master = await setupMaster(baseUrl);
    await writeState(baseUrl, master, { configuration: CONFIGURACAO });
    const oficial = async () => (await readState(baseUrl, master)).state.configuration;
    assert.deepEqual(await oficial(), CONFIGURACAO);

    // Prova da revisão: o associado apagava as etapas. Estágio, financeiro e secretaria idem.
    for (const papel of ['associate', 'intern', 'finance', 'secretary']) {
      const pessoa = await createMember(baseUrl, master, `pessoa.${papel}`, papel);
      const { state } = await readState(baseUrl, pessoa);
      const semMudanca = await writeState(baseUrl, pessoa, { configuration: state.configuration });
      assert.equal(semMudanca.discardedCollections, undefined, `${papel}: envio comum não avisa recusa`);
      for (const secao of SECOES_ADMINISTRADAS) {
        const salvo = await writeState(baseUrl, pessoa, {
          configuration: { ...state.configuration, [secao]: [] },
          audit: [{ id: `aud-${papel}-${secao}`, action: 'Configuração removida', detail: `${secao} · item` }, ...(state.audit || [])]
        });
        assert.deepEqual(salvo.discardedCollections, ['configuration'], `${papel} × ${secao}: a tela é avisada`);
      }
      assert.deepEqual(await oficial(), CONFIGURACAO, papel);
      const modelo = { name: `Modelo de ${papel}`, points: 1 };
      const inclusao = await writeState(baseUrl, pessoa, { configuration: { ...state.configuration, taskDefinitions: [...CATALOGO, modelo] } });
      if (papel === 'secretary') {
        assert.deepEqual(inclusao.discardedCollections, ['configuration'], 'a secretaria não recebe sucesso falso');
        assert.deepEqual(await oficial(), CONFIGURACAO);
      } else {
        assert.equal(inclusao.discardedCollections, undefined);
        assert.deepEqual((await oficial()).taskDefinitions, [...CATALOGO, modelo]);
        await writeState(baseUrl, master, { configuration: CONFIGURACAO });
      }
    }
    assert.equal((await readState(baseUrl, master)).state.audit.some(entry => entry.action === 'Configuração removida'), false);

    // Quem administra continua editando, reordenando e excluindo.
    for (const papel of ['operations', 'office_manager']) {
      const pessoa = await createMember(baseUrl, master, `gestao.${papel}`, papel);
      const editada = { ...CONFIGURACAO, stages: [{ name: `Etapa de ${papel}` }], goals: [], taskDefinitions: [CATALOGO[1]] };
      const salvo = await writeState(baseUrl, pessoa, { configuration: editada });
      assert.equal(salvo.discardedCollections, undefined);
      assert.deepEqual(await oficial(), editada, papel);
      await writeState(baseUrl, master, { configuration: CONFIGURACAO });
    }
  } finally {
    await server.stop();
  }
});

test('REV38B-OBS-06: matriz papel × rota que aciona o Certificado A1', async () => {
  const server = await startTestServer();
  try {
    const { baseUrl } = server;
    const master = await setupMaster(baseUrl);
    const rotas = [
      '/api/integrations/eproc/processes/enrich-single',
      '/api/integrations/eproc/processes/download-autos',
      '/api/integrations/eproc/download-autos'
    ];
    // Sem número de processo, quem passa pela regra de perfil para na validação (400): nenhuma coleta começa.
    const esperado = { intern: 403, secretary: 403, associate: 400, contractor: 400, office_manager: 400 };
    for (const [papel, status] of Object.entries(esperado)) {
      const pessoa = await createMember(baseUrl, master, `a1.${papel}`, papel);
      for (const rota of rotas) {
        const resposta = await fetch(`${baseUrl}${rota}`, { method: 'POST', headers: { ...pessoa.headers, 'Content-Type': 'application/json' }, body: '{}' });
        const corpo = await resposta.json();
        assert.equal(resposta.status, status, `${papel} × ${rota}: ${JSON.stringify(corpo)}`);
        if (status === 403) assert.match(corpo.message, /perfis autorizados/);
      }
    }
    for (const rota of rotas) {
      assert.equal((await fetch(`${baseUrl}${rota}`, { method: 'POST', headers: { ...master.headers, 'Content-Type': 'application/json' }, body: '{}' })).status, 400, `titular × ${rota}`);
    }
  } finally {
    await server.stop();
  }
});

test('REV38B-OBS-08: teste que cai antes do finally não deixa servidor nem pasta de dados', async () => {
  const roteiro = `
    import { startTestServer } from ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)};
    const server = await startTestServer();
    console.log(JSON.stringify([server.baseUrl, server.dataDirectory]));
    throw new Error('navegador ausente');
  `;
  const { spawnSync } = await import('node:child_process');
  const resultado = spawnSync(process.execPath, ['--input-type=module', '--eval', roteiro], { encoding: 'utf8' });
  assert.notEqual(resultado.status, 0);
  assert.match(resultado.stderr, /navegador ausente/, 'a falha original continua visível');
  const [baseUrl, pasta] = JSON.parse(resultado.stdout.trim().split('\n').at(-1));
  await assert.rejects(fetch(`${baseUrl}/api/auth/status`, { signal: AbortSignal.timeout(2_000) }), 'o servidor foi encerrado');
  await assert.rejects(access(pasta), { code: 'ENOENT' });
});

test('REV38B-OBS-03: só feedback aceito consome o limite da pessoa', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r38b2-feedback-'));
  const server = await startTestServer({ dataDirectory });
  try {
    const { baseUrl } = server;
    const master = await setupMaster(baseUrl);
    const enviar = corpo => postJson(`${baseUrl}/api/system/feedback`, corpo, master.headers);
    // Prova da revisão: envios vazios recusados gastavam as vagas dos registros válidos.
    for (const corpo of [...Array(12).fill({ type: 'bug', message: '   ' }), {}]) assert.equal((await enviar(corpo)).status, 400);
    // Falha de gravação também não consome vaga: há uma pasta no lugar do arquivo.
    const arquivo = path.join(dataDirectory, 'feedback', 'beta-feedback.json');
    await mkdir(arquivo, { recursive: true });
    assert.ok((await enviar({ message: 'Sem disco' })).status >= 500);
    await rm(arquivo, { recursive: true });

    const respostas = await Promise.all(Array.from({ length: 13 }, (_, indice) => enviar({ message: `Válido ${indice}` })));
    assert.deepEqual(respostas.map(res => res.status).sort(), [...Array(10).fill(200), ...Array(3).fill(429)]);
    const decimoPrimeiro = await enviar({ message: 'Décimo primeiro' });
    assert.equal(decimoPrimeiro.status, 429);
    assert.ok(Number(decimoPrimeiro.headers.get('retry-after')) > 0);
    assert.equal((await enviar({ message: '' })).status, 400, 'envio inválido continua explicando o erro real');
  } finally {
    await server.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('REV38B-OBS-04: descarte de par que falha não deixa o aprendizado gravado', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'senda-r38b2-descarte-'));
  const server = await startTestServer({ dataDirectory, env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
  try {
    const { baseUrl } = server;
    const master = await setupMaster(baseUrl);
    const inicioComum = 'Fica intimada a parte para se manifestar sobre os documentos sintéticos juntados aos autos. '.repeat(3);
    const publicacao = id => ({
      id, externalId: `eproc:${id}`, title: `INTIMAÇÃO SINTÉTICA ${id}`, text: `${inicioComum}Final próprio de ${id}.`, source: 'eproc',
      process: CNJ_TESTE, publishedAt: '2027-01-10', sourceReportedAt: '2027-01-10', treatmentStatus: 'untreated'
    });
    await writeState(baseUrl, master, {
      settings: { aiClassifier: { enabled: true } },
      intimations: ['pub-a', 'pub-b', 'pub-c'].map(publicacao),
      tasks: ['a', 'b'].map(id => ({ id: `tarefa-${id}`, title: 'PROVIDENCIA SINTETICA', description: 'Conferir o processo sintético.', status: 'triagem', process: CNJ_TESTE }))
    });
    const lerJson = nome => readFile(path.join(dataDirectory, nome), 'utf8').then(JSON.parse, () => null);
    const aprendizado = async () => {
      const { overrides = {}, examples = [] } = await lerJson('ai-calibration.json') || {};
      return { overrides: Object.fromEntries(Object.entries(overrides).filter(([, alvos]) => Object.keys(alvos).length)), examples };
    };
    const pares = {
      '/api/ai-classifier/duplicate-dismiss': { arquivo: 'duplicate-review.json', corpo: { aId: 'pub-a', bId: 'pub-b' }, candidatos: '/api/ai-classifier/duplicate-candidates' },
      '/api/ai-classifier/task-duplicate-dismiss': { arquivo: 'task-duplicate-review.json', corpo: { aId: 'tarefa-a', bId: 'tarefa-b' }, candidatos: '/api/ai-classifier/task-duplicate-candidates' }
    };
    // Um exemplo anterior do escritório precisa sobreviver à compensação.
    assert.equal((await postJson(`${baseUrl}/api/ai-classifier/correct`, { schemaId: 'publication_triage', questionKey: 'area', label: 'trabalhista', intimationId: 'pub-c' }, master.headers)).status, 200);
    for (const [rota, { arquivo, corpo, candidatos }] of Object.entries(pares)) {
      const conferencia = async () => {
        const res = await fetch(`${baseUrl}${candidatos}`, { headers: master.headers });
        assert.equal(res.status, 200);
        const chave = Object.values(corpo).sort().join('|');
        return (await res.json()).pairs.some(par => par.key === chave && par.verdict !== 'diferente');
      };
      assert.equal(await conferencia(), true, `${rota}: o par está na conferência`);
      const antes = await aprendizado();
      const destino = path.join(dataDirectory, arquivo);
      await rm(destino, { recursive: true, force: true });
      await mkdir(destino);
      const falhou = await postJson(`${baseUrl}${rota}`, corpo, master.headers);
      assert.equal(falhou.status, 503, await falhou.clone().text());
      assert.deepEqual(await aprendizado(), antes, `${rota}: 503 não deixa a decisão no aprendizado`);
      await rm(destino, { recursive: true });
      assert.equal(await conferencia(), true, `${rota}: o par continua na conferência`);

      assert.equal((await postJson(`${baseUrl}${rota}`, corpo, master.headers)).status, 200);
      assert.equal(await conferencia(), false);
      assert.notDeepEqual(await aprendizado(), antes, 'a repetição grava as duas partes');
    }
  } finally {
    await server.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('R38A-P3-03: falha na revisão de duplicatas também não responde sucesso e nada é confirmado pela metade', async () => {
  const fonte = await lerFonte('lib/http/ai-classifier-routes.mjs');
  assert.doesNotMatch(fonte, /calibrationStore\.write\([^)]*\)\.catch/, 'nenhuma gravação do aprendizado descarta a falha');
  const recusas = { false: async () => false, exceção: async () => { throw new Error('disco cheio'); } };
  for (const [nome, write] of Object.entries(recusas)) {
    for (const alvo of ['calibrationStore', 'duplicateStore']) {
      const gravado = [];
      const loja = chave => ({ read: async () => null, write: chave === alvo ? write : async () => { gravado.push(chave); return true; } });
      const respostas = [];
      const deps = {
        assertAuthenticated: () => ({ username: 'ana', role: 'admin', workspaceId: 'ws-teste' }),
        assertAdmin: () => ({ username: 'ana', role: 'admin', workspaceId: 'ws-teste' }),
        readJson: async () => ({ aId: 'pub-a', bId: 'pub-b' }),
        json: (res, status, payload) => { respostas.push({ status, payload }); },
        readAppStateEnvelope: async () => ({ revision: 'rev-1', state: {
          settings: { aiClassifier: { enabled: true } }, tasks: [], processes: [], audit: [],
          intimations: ['pub-a', 'pub-b'].map(id => ({
            id, externalId: `eproc:${id}`, title: 'INTIMAÇÃO SINTÉTICA', text: 'Texto sintético para comparar.', source: 'eproc', process: CNJ_TESTE, publishedAt: '2027-01-10', sourceReportedAt: '2027-01-10'
          }))
        } }),
        saveAppStateDirectUnlocked: async () => ({ revision: 'rev-2' }), enqueueAppStateMutation: async operation => operation(), assertRevision: () => {},
        resolveIntimationAlias: (items, id) => items.find(item => item.id === id) || null,
        runSuggest: async () => { throw new Error('sem rede'); }, checkHeadlessAvailable: async () => ({ ok: false }),
        security: { listTeams: () => [], officeProfile: () => ({ accessMode: 'standard' }) },
        ...Object.fromEntries(['triageStore', 'taskTriageStore', 'duplicateStore', 'processTriageStore', 'calibrationStore'].map(chave => [chave, loja(chave)]))
      };
      const handler = createAiClassifierHttpHandler(deps);
      const url = new URL('http://localhost/api/ai-classifier/duplicate-dismiss');
      await assert.rejects(handler({ method: 'POST', url: url.pathname, headers: {} }, {}, url), error => error.statusCode === 503, `${alvo}: ${nome}`);
      assert.deepEqual(respostas, []);
      if (alvo === 'calibrationStore') assert.deepEqual(gravado, [], 'o par continua na conferência');
    }
  }
});

test('R38A-P3-04: quem envia em excesso só perde os próprios registros', () => {
  const de = (user, total) => Array.from({ length: total }, (_, index) => ({ id: `${user}-${index}`, user }));
  const mantidos = retainFeedbackEntries([...de('insistente', 300), ...de('titular', 1), ...de('colega', 5)]);
  assert.equal(mantidos.length, MAX_FEEDBACK_ENTRIES);
  assert.equal(mantidos.filter(entry => entry.user === 'titular').length, 1);
  assert.equal(mantidos.filter(entry => entry.user === 'colega').length, 5);
  assert.equal(mantidos[0].id, 'insistente-0', 'fica o mais recente');
  assert.deepEqual(retainFeedbackEntries(de('titular', 3)), de('titular', 3));
});

test('R38A-P3-02: a tela informa quando o servidor manteve o catálogo', async () => {
  assert.equal(configurationChangeRefused({ lastFlush: { ok: true, discardedCollections: ['configuration'] } }), true);
  for (const store of [undefined, {}, { lastFlush: { ok: true } }, { lastFlush: { discardedCollections: ['financialEntries'] } }]) assert.equal(configurationChangeRefused(store), false);
  const portal = await lerFonte('js/portal.js');
  assert.ok(portal.indexOf('configurationChangeRefused(Store)') < portal.indexOf("this.toast('Registro salvo com sucesso.', 'success')"));
  const avisos = [];
  const store = {
    state: { configuration: { taskDefinitions: structuredClone(CATALOGO) }, audit: [] }, lastFlush: null, audit() {}, save() {},
    async flush() { this.lastFlush = { ok: true, discardedCollections: ['configuration'] }; this.state.configuration.taskDefinitions = structuredClone(CATALOGO); return true; }
  };
  const tela = createConfigurationFeature({ store, documentRef: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] }, windowRef: {}, showToast: (mensagem, tipo) => avisos.push({ mensagem, tipo }) });
  tela.render = () => {};
  assert.equal(await tela.deleteRecord(0), false);
  assert.equal(await tela.toggleRecordStatus(0), false);
  assert.deepEqual(avisos.map(aviso => aviso.tipo), ['warning', 'warning']);
  assert.match(avisos[0].mensagem, /O catálogo do escritório foi mantido/);
});
