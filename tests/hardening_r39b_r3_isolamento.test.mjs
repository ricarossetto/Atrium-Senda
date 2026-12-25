/**
 * Rodada 39B-R3 — REV39B-R2-BLK-01 a BLK-04 e OBS-03: ler uma planilha nunca para o servidor.
 *
 * As rotas leem em um processo separado. Aqui se prova que um arquivo que ocupa ou derruba esse
 * processo não atinge o servidor, e que as provas da revisão são recusadas com /api/health livre.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos e pequenos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { SPREADSHEET_PROCESS_LIMITS, readCnisSpreadsheet, readImportedSpreadsheet } from '../lib/spreadsheet-process.mjs';
import { postJson, startTestServer } from './helpers.mjs';
import { CNIS, CONTACTS, MAX_BLOCK_MS, cyclicOle, fanOle, withParts, workbookBuffer } from './spreadsheet-fixtures.mjs';

const childFile = fileURLToPath(new URL('./fixtures/spreadsheet-child-stub.mjs', import.meta.url));
const stub = (behavior, options = {}) => readImportedSpreadsheet({ behavior, ...options.input }, { childFile, ...options });
const upload = (buffer, filename) => ({ filename, base64: buffer.toString('base64') });

/** Maior intervalo em que este processo ficou sem atender nada enquanto `work` rodava. */
async function longestPause(work) {
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 5);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  return Math.max(longest, performance.now() - last);
}

test('leitura que não termina é interrompida no tempo limite, sem parar quem pediu', async () => {
  const pause = await longestPause(() => assert.rejects(stub('loop', { timeoutMs: 1_500 }), { statusCode: 400, code: 'SPREADSHEET_TOO_SLOW' }));
  assert.ok(pause < 1_000, `o servidor ficou ${Math.round(pause)} ms sem atender`);
});

test('leitura que esgota a memória derruba só o próprio processo', async () => {
  await assert.rejects(stub('memory', { memoryMb: 48 }), { statusCode: 400, code: 'SPREADSHEET_TOO_HEAVY' });
});

test('processo que não inicia vira indisponibilidade, e não planilha inválida', async () => {
  await assert.rejects(stub('silent'), { statusCode: 503, code: 'SPREADSHEET_UNAVAILABLE' });
});

test('o processo não recebe chaves nem senhas do servidor', async () => {
  process.env.AUTH_ENCRYPTION_KEY_TESTE = 'sintetico';
  try {
    const names = await stub('environment');
    assert.ok(names.includes('PATH') || names.includes('Path'));
    assert.deepEqual(names.filter(name => /KEY|SECRET|TOKEN|PASS|AUTH|NODE_OPTIONS|JURISFLOW|ATRIUM/i.test(name)), []);
  } finally {
    delete process.env.AUTH_ENCRYPTION_KEY_TESTE;
  }
});

test('envios simultâneos esperam a vez, e o excesso recebe 429 em vez de acumular', async () => {
  const total = SPREADSHEET_PROCESS_LIMITS.running + SPREADSHEET_PROCESS_LIMITS.waiting;
  const answers = Array.from({ length: total }, () => stub('wait', { input: { ms: 50 } }));
  await assert.rejects(stub('wait', { input: { ms: 50 } }), { statusCode: 429, code: 'SPREADSHEET_BUSY' });
  assert.deepEqual(await Promise.all(answers), Array(total).fill(50));
  // As vagas voltam a ficar livres, inclusive depois de uma leitura que falhou.
  await assert.rejects(stub('silent'), { statusCode: 503 });
  assert.equal((await readImportedSpreadsheet(upload(workbookBuffer(CONTACTS), 'c.xlsx'))).contacts.length, 1);
});

test('a recusa e o resultado chegam iguais aos da leitura direta', async () => {
  await assert.rejects(readImportedSpreadsheet(upload(cyclicOle(CONTACTS), 'c.xls')), { statusCode: 400, code: 'SPREADSHEET_MALFORMED' });
  await assert.rejects(readImportedSpreadsheet(null), { statusCode: 400, message: 'Dados de planilha inválidos.' });
  await assert.rejects(readCnisSpreadsheet(upload(cyclicOle(CNIS), 'c.xls')), { name: 'CnisExtratoError', message: /registros internos inválidos/ });
  assert.equal((await readCnisSpreadsheet(upload(workbookBuffer(CNIS), 'c.xlsx'))).resumo.competencias, 2);
});

const OWNER_PASSWORD = 'Senha-Titular-R39B-2026!';
const INTERN_PASSWORD = 'Senha-Estagio-R39B-2026!';

async function signIn(server) {
  let res = await postJson(`${server.baseUrl}/api/auth/setup`, { username: 'titular.r39r3', displayName: 'Advogada Teste', email: 'titular.r39r3@example.test', password: OWNER_PASSWORD });
  const { setupToken } = await res.json();
  res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken, skipMfa: true });
  const owner = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await res.json()).csrfToken };

  const username = 'estagio.r39r3';
  res = await postJson(`${server.baseUrl}/api/auth/register`, { username, displayName: 'Estagiário Teste', email: `${username}@example.test`, password: INTERN_PASSWORD, officeRoleId: 'intern' }, owner);
  await postJson(`${server.baseUrl}/api/auth/register/verify`, { setupToken: (await res.json()).setupToken, skipMfa: true });
  const { users } = await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: owner })).json();
  await postJson(`${server.baseUrl}/api/auth/users/manage`, { userId: users.find(user => user.username === username).id, status: 'active', password: OWNER_PASSWORD }, owner);
  res = await postJson(`${server.baseUrl}/api/auth/login`, { username, password: INTERN_PASSWORD });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return { owner, intern: { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': body.csrfToken } };
}

const xml = (table, styles = '') => Buffer.from(`<?xml version="1.0"?><Workbook xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${styles}<Worksheet ss:Name="A"><Table>${table}<Row><Cell ss:StyleID="a"><Data ss:Type="String">x</Data></Cell></Row></Table></Worksheet></Workbook>`);
const comments = '<comment ref="A1" authorId="0"><text><t>x</t></text></comment>'.repeat(10_001);
const dense = `<worksheet><sheetData>${`<row>${'<c><v>1</v></c>'.repeat(1_000)}</row>`.repeat(960)}</sheetData></worksheet>`;

/** As provas da revisão, na menor forma que ainda reproduzia a parada. */
const HOSTILE = {
  'cadeia OLE em círculo': cyclicOle(CNIS),
  'leque OLE 300 × 300': fanOle(CNIS, 300, 300),
  'coluna na posição 4.294.967.295': xml('<Column ss:Index="4294967295"/>'),
  'estilo que herda de si mesmo': xml('', '<Styles><Style ss:ID="a" ss:Parent="a"></Style></Styles>'),
  'repetições que se anulam': xml('<Column ss:Span="-900000000"/><Column ss:Span="900000000"/>'),
  'comentários demais': withParts(workbookBuffer(CNIS), { '/xl/comments1.xml': `<comments><commentList>${comments}</commentList></comments>` }),
  'marcas sem fim no ZIP': withParts(workbookBuffer(CNIS), { '/xl/x.xml': '<tr '.repeat(524_288) }),
  'marcas sem fim no HTML': Buffer.from(`<html>${'<tr '.repeat(384_000)}`),
  '960 mil células em UTF-16': withParts(workbookBuffer(CNIS), { '/xl/worksheets/sheet1.xml': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(dense, 'utf16le')]) })
};

test('as provas da revisão são recusadas nas duas rotas com /api/health livre, também para o estágio', async () => {
  const server = await startTestServer();
  try {
    const { owner, intern } = await signIn(server);
    const large = [['Nome', 'Telefone'], ...Array.from({ length: 20_000 }, (_, index) => [`Cliente Teste ${index}`, `5199${index}`])];
    const envios = [
      ...Object.entries(HOSTILE).flatMap(([label, buffer]) => [
        [label, '/api/import/spreadsheet', owner, upload(buffer, 'c.xls'), 400],
        [label, '/api/calc/cnis/importar', intern, upload(buffer, 'c.xls'), 400]
      ]),
      ['planilha legítima', '/api/calc/cnis/importar', intern, upload(workbookBuffer(CNIS), 'c.xlsx'), 200],
      ['planilha legítima de 20 mil linhas', '/api/import/spreadsheet', owner, upload(workbookBuffer(large), 'c.xlsx'), 200]
    ];
    for (const [label, route, headers, body, status] of envios) {
      let worst = Infinity;
      for (let attempt = 0; attempt < 3 && worst >= MAX_BLOCK_MS; attempt += 1) {
        let done = false;
        const answer = postJson(`${server.baseUrl}${route}`, body, headers).finally(() => { done = true; });
        let longest = 0;
        while (!done) {
          const startedAt = performance.now();
          assert.equal((await fetch(`${server.baseUrl}/api/health`)).status, 200);
          longest = Math.max(longest, performance.now() - startedAt);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const res = await answer;
        const payload = await res.json();
        assert.equal(res.status, status, `${label} em ${route}: ${JSON.stringify(payload).slice(0, 300)}`);
        if (status === 400) assert.match(payload.message, /não foi processada/, label);
        worst = Math.min(worst, longest);
      }
      if (process.env.R39B_R3_MEDIDAS) console.log(`${label} em ${route}: /api/health até ${Math.round(worst)} ms`);
      assert.ok(worst < MAX_BLOCK_MS, `${label} em ${route}: /api/health esperou ${Math.round(worst)} ms`);
    }
  } finally {
    await server.stop();
  }
});
