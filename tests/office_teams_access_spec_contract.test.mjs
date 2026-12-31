/**
 * Rodada 64B — P4-R63C-02: contrato documental de `specs/office-teams-access.md`
 * com o código real (skipMfa no cadastro geral, rotas já implementadas sem
 * "futura" e referências de linha atuais em `lib/http/office-routes.mjs`).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const spec = await readFile(new URL('../specs/office-teams-access.md', import.meta.url), 'utf8');
const officeRoutes = await readFile(new URL('../lib/http/office-routes.mjs', import.meta.url), 'utf8');
const securitySource = await readFile(new URL('../lib/security.mjs', import.meta.url), 'utf8');
const specLines = spec.split('\n');
const routeLines = officeRoutes.split('\n');

test('P4-R63C-02: linha de skipMfa descreve a MFA opcional aceita no cadastro geral', () => {
  const row = specLines.find(line => line.startsWith('| `POST /api/auth/register` + `POST /api/auth/register/verify`'));
  assert.ok(row, 'linha das rotas de cadastro precisa existir na tabela');
  assert.doesNotMatch(row, /skipMfa`? apenas no fluxo de instala[çc][ãa]o\/teste/i,
    'skipMfa não pode ser restrito a instalação/teste: o código aceita no cadastro geral');
  assert.match(row, /skipMfa/, 'a linha precisa continuar citando skipMfa');
  assert.match(row, /opcional|decis[ãa]o do operador/i, 'a linha deve refletir a política de MFA opcional');
  assert.match(securitySource, /async verifyRegisteredUser\(\{ setupToken, code, skipMfa \}\)/,
    'código precisa aceitar skipMfa no cadastro geral');
  assert.match(securitySource, /async finishWorkspaceRegistration\(\{ setupToken, code, skipMfa \}\)/);
  assert.match(securitySource, /async finishSetup\(\{ setupToken, code, skipMfa \}\)/);
});

test('P4-R63C-02: rotas implementadas não permanecem como futura na spec', () => {
  assert.match(officeRoutes, /url\.pathname === '\/api\/office\/access-audit'/);
  assert.match(officeRoutes, /url\.pathname === '\/api\/office\/monitoring'/);
  assert.match(officeRoutes, /url\.pathname === '\/api\/me\/private-monitoring'/);
  assert.match(officeRoutes, /url\.pathname\.match\(\/\^\\\/api\\\/office\\\/roles/);
  for (const route of ['/api/office/roles', '/api/office/monitoring', '/api/me/private-monitoring', '/api/office/access-audit']) {
    const rows = specLines.filter(line => line.startsWith('|') && line.includes(route));
    assert.ok(rows.length > 0, `spec precisa listar ${route}`);
    for (const row of rows) {
      assert.doesNotMatch(row, /\*\*futura\*\*|FUTURE/i, `${route} já está implementada e não pode constar como futura: ${row}`);
    }
    assert.ok(rows.some(row => /existente|CURRENT/i.test(row)), `${route} precisa estar marcada como existente/CURRENT`);
  }
});

test('P4-R63C-02: referências de linha da tabela de rotas apontam para os handlers atuais', () => {
  const lineNumber = needle => {
    const index = routeLines.findIndex(line => line.includes(needle));
    assert.ok(index >= 0, `trecho não encontrado em lib/http/office-routes.mjs: ${needle}`);
    return index + 1;
  };
  const rowFor = prefix => {
    const row = specLines.find(line => line.startsWith(prefix));
    assert.ok(row, `linha da tabela de rotas não encontrada: ${prefix}`);
    return row;
  };
  const refs = [
    ['| `GET /api/office`', ["req.method === 'GET' && url.pathname === '/api/office')"]],
    ['| `PATCH /api/office`', ["req.method === 'PATCH' && url.pathname === '/api/office')"]],
    ['| `PATCH /api/office/members/:id`', ['const memberMatch = url.pathname.match(']],
    ['| `POST /api/office/members/:id/offboard`', ['const offboardMatch = url.pathname.match(']],
    ['| `GET/POST/PATCH/DELETE /api/office/roles`', ['const roleMatch = url.pathname.match(']],
    ['| `GET/POST /api/office/teams`', ["req.method === 'GET' && url.pathname === '/api/office/teams')", 'const match = url.pathname.match(/^\\/api\\/office\\/teams']],
    ['| `GET/PATCH /api/office/monitoring`', ["const monitoringRoute = url.pathname === '/api/office/monitoring'"]],
    ['| `GET/PATCH /api/me/private-monitoring`', ["const monitoringRoute = url.pathname === '/api/office/monitoring'"]],
    ['| `GET /api/office/access-audit`', ["url.pathname === '/api/office/access-audit'"]]
  ];
  for (const [prefix, needles] of refs) {
    const row = rowFor(prefix);
    const referencedLines = new Set();
    for (const match of row.matchAll(/lib\/http\/office-routes\.mjs:([\d,\-]+)/g)) {
      for (const part of match[1].split(',')) {
        const [start, end] = part.split('-').map(Number);
        for (let line = start; line <= (end || start); line += 1) referencedLines.add(line);
      }
    }
    for (const needle of needles) {
      assert.ok(referencedLines.has(lineNumber(needle)),
        `${prefix} precisa referenciar a linha atual ${lineNumber(needle)}: ${row}`);
    }
  }
});
