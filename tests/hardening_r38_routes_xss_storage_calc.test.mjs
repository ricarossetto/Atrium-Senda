/**
 * Rodada 38B — Regressão dos 14 achados da auditoria R38A:
 * matriz de rotas HTTP, frontend (HTML, armazenamento, timers) e fuzz das calculadoras.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { auditLegacyHtmSheet, MAX_HTM_CARACTERES } from '../lib/calc/civel-htm-import.mjs';
import { parseCnisText } from '../lib/calc/cnis.mjs';
import { parseCnisExtrato } from '../lib/calc/cnis-extrato.mjs';
import { avaliarQualidadeTexto } from '../lib/calc/cnis-pdf.mjs';
import { postJson, startTestServer } from './helpers.mjs';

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
