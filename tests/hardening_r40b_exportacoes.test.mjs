/**
 * Rodada 40B — exportações.
 * R40A-P2-02 (CSV seguro), R40A-P2-03 (formato brasileiro), R40A-P2-04 (auditoria completa) e
 * R40A-P3-09 (cabeçalho, cortes e ordem). A leitura das planilhas usa o SheetJS.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import XLSX from 'xlsx';

import { buildCsv, csvCell } from '../js/core/csv.js';
import { buildProductivityCsv, computeProductivityReport, sortProductivityRows } from '../js/core/task-performance.js';
import { createAuditFeature } from '../js/features/audit.js';
import { buildCivelCsv } from '../js/views/ui-v2/calculations-civel-suite.js';
import { renderReportsWorkspace } from '../js/views/ui-v2/reports-presenter.js';
import { baseState } from './r39-office.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const cells = (csv, options = {}) => {
  const book = XLSX.read(csv, { type: 'string', raw: true, ...options });
  return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true, defval: '' });
};
const formulas = csv => {
  const found = [];
  for (const FS of [';', ',', '\t']) {
    const book = XLSX.read(csv, { type: 'string', FS });
    for (const cell of Object.values(book.Sheets[book.SheetNames[0]])) {
      if (cell?.f || (cell?.t === 's' && /^\s*[=+@|]/.test(cell.v))) found.push(`${FS === '\t' ? 'tab' : FS} ${cell.f || cell.v}`);
    }
  }
  return found;
};
const ATTACKS = ['=1+1', ' =1+1', '+1+cmd', '-1+cmd|x', '@SUM(A1)', '|calc', '\t=1+1', '\r=1+1', '\u0000=1+1', '＝1+1', 'Nome;=1+1', 'Nome,=1+1', 'Nome\n=1+1', 'Nome\r\n@SUM(A1)', 'Nome\t+1+cmd', 'a";=1+1;"', 'a, "=1+1'];

test('R40A-P2-02: nenhum texto vira fórmula, em qualquer separador, e o conteúdo é preservado', () => {
  for (const attack of ATTACKS) {
    const csv = buildCsv([['Nome', 'Valor'], [attack, 1]]);
    assert.deepEqual(formulas(csv), [], JSON.stringify(attack));
    const [, [text, value]] = cells(csv, { FS: ';' });
    assert.equal(String(value), '1', `a célula não se divide: ${JSON.stringify(attack)}`);
    assert.equal(String(text).replace(/'/g, '').replace(/\r/g, ''), attack.replace(/[\r\u0000]/g, ''), JSON.stringify(attack));
  }
  assert.equal(csvCell(-120.5), '-120,5');
  for (const number of ['-120,50', '-1.234,56', '25%', '1452,60']) assert.equal(csvCell(number), number, 'número continua número');
  assert.equal(csvCell('saldo; -120,50'), '"saldo; -120,50"');
  for (const text of ['\t-50', '\r-50', ' =1+1']) assert.equal(csvCell(text), `"'${text}"`, 'o apóstrofo vem antes de tudo');
  assert.equal(csvCell('Silva; Souza'), '"Silva; Souza"');
  assert.equal(csvCell('diz "oi"'), '"diz ""oi"""');
  assert.deepEqual([csvCell(null), csvCell(undefined), csvCell(NaN), csvCell('')], ['', '', '', '']);
});

test('R40A-P2-02: os dois geradores usam a função única, inclusive em cálculos cíveis', async () => {
  for (const file of ['js/core/task-performance.js', 'js/views/ui-v2/calculations-civel-suite.js']) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /core\/csv\.js|'\.\/csv\.js/);
    assert.doesNotMatch(source, /function csvCell/);
  }
  const csv = buildCivelCsv({
    modalidade: 'planilha_debito',
    itens: ATTACKS.map(descricao => ({ especie: 'debito', descricao, data: '2026-01-01', valorOriginal: '-50.25', fatorCorrecao: '1', valorCorrigido: '100.5', juros: '0', total: '100.5' }))
  });
  assert.deepEqual(formulas(csv), []);
  const rows = cells(csv, { FS: ';' });
  assert.equal(rows.length, ATTACKS.length + 1);
  for (const row of rows.slice(1)) assert.deepEqual([row.length, row[4], row[9]], [10, '-50,25', '100,5']);
});

const NOW = new Date('2026-12-25T15:30:00-03:00');
const done = (id, extra = {}) => ({
  id, title: `Tarefa ${id}`, status: 'concluida', responsible: 'Equipe A', completedBy: 'Advogada Teste', taskDefinition: 'Recurso', points: 10,
  client: 'Cliente Teste', process: '5000001-02.2026.8.21.0001', createdAt: '2026-12-10T12:00:00.000Z', completedAt: '2026-12-10T15:00:00.000Z', deadline: '2026-12-08', ...extra
});

test('R40A-P2-03 e R40A-P3-09: o CSV abre em português, com cabeçalho, horário de Brasília e textos inteiros', () => {
  const long = { title: 'T'.repeat(350), client: 'C'.repeat(350), process: `Autos ${'9'.repeat(60)}` };
  const report = computeProductivityReport([
    done('noite', { completedAt: '2026-12-11T01:15:00.000Z' }),
    done('longa', { ...long, completedAt: '2026-12-09T15:00:00.000Z' }),
    done('digitos', { process: '50000010220268210001', completedAt: '2026-12-08T15:00:00.000Z' })
  ], { configuration: {}, now: NOW });
  const csv = buildProductivityCsv(report, { now: NOW });
  assert.ok(csv.startsWith('\uFEFF"Relatório de produtividade"'), 'BOM para os acentos');
  const rows = cells(csv, { FS: ';' });
  const value = label => rows.find(row => row[0] === label)?.[1];
  assert.match(value('Período'), /^.*01\/12\/2026 a 25\/12\/2026$/);
  assert.deepEqual([value('Responsável'), value('Tipo de atividade')], ['Todos', 'Todos']);
  assert.equal(value('Emitido em'), '25/12/2026 15:30 (horário de Brasília)');
  assert.equal(value('Conclusões do período'), '3');

  const summary = rows[rows.findIndex(row => row[0] === 'Produtividade por responsável') + 2];
  assert.deepEqual([summary[0], summary[6]], ['Equipe A', String(report.rows[0].avgDelayDays).replace('.', ',')]);
  assert.match(summary[6], /^\d+,\d$/, 'vírgula decimal');
  const list = rows.slice(rows.findIndex(row => row[0] === 'Conclusões do período') + 2);
  assert.deepEqual(list.map(row => row[6]), ['10/12/2026 22:15', '09/12/2026 12:00', '08/12/2026 12:00']);
  assert.deepEqual([list[1][2], list[1][4], list[1][5]], [long.title, long.client, long.process], 'nada é cortado');
  assert.equal(list[2][5], '5000001-02.2026.8.21.0001', 'vinte dígitos não viram número arredondado');

  const filtered = computeProductivityReport([done('a')], { configuration: {}, now: NOW, responsible: 'Equipe A', taskType: 'Recurso' });
  const head = cells(buildProductivityCsv(filtered, { now: NOW }), { FS: ';' });
  assert.deepEqual([head[2], head[3]].map(row => row[1]), ['Equipe A', 'Recurso']);
});

test('R40A-P3-09: a ordem não depende do acervo e é a mesma da tela', () => {
  const tasks = [
    done('3', { title: 'Beta', responsible: 'Bruno', points: 5 }), done('1', { title: 'Alfa', responsible: 'Ana', points: 5 }), done('2', { title: 'Alfa', responsible: 'Caio', points: 9 }),
    // Mesmo instante, escrito em outro fuso.
    done('0', { title: 'Zeta', responsible: 'Ana', points: 1, completedAt: '2026-12-10T13:00:00.000-03:00' })
  ];
  const report = list => computeProductivityReport(list, { configuration: {}, now: NOW });
  const csv = buildProductivityCsv(report(tasks), { now: NOW });
  assert.equal(buildProductivityCsv(report([...tasks].reverse()), { now: NOW }), csv);
  assert.deepEqual(report(tasks).completions.map(item => item.id), ['0', '1', '2', '3']);

  for (const sort of [{ key: 'points', dir: 'desc' }, { key: 'points', dir: 'asc' }, { key: 'responsible', dir: 'asc' }, { key: 'completed', dir: 'desc' }]) {
    const expected = sortProductivityRows(report(tasks).rows, sort).map(row => row.responsible);
    const rows = cells(buildProductivityCsv(report(tasks), { sort, now: NOW }), { FS: ';' });
    const start = rows.findIndex(row => row[0] === 'Produtividade por responsável') + 2;
    assert.deepEqual(rows.slice(start, start + 3).map(row => row[0]), expected);
    const html = renderReportsWorkspace({ report: report(tasks), sort });
    const summary = html.slice(html.indexOf('<tbody>'));
    assert.deepEqual([...expected].sort((left, right) => summary.indexOf(left) - summary.indexOf(right)), expected, `tela: ${sort.key} ${sort.dir}`);
  }
});

test('R40A-P2-04: a auditoria exportada vem inteira do servidor e respeita o perfil', async () => {
  const { context, people } = await officeWithMembers(['gestor', 'associada', 'secretaria']);
  try {
    const { titular, gestor, associada, secretaria } = people;
    await context.stop();
    const at = index => new Date(Date.UTC(2026, 0, 1) + index * 3_600_000).toISOString();
    const audit = Array.from({ length: 1000 }, (_, index) => ({ id: `aud-${index}`, at: at(index), action: 'Configuração atualizada', detail: `Evento sintético ${index}`, actor: 'Advogada Teste', source: 'server' })).reverse();
    audit[10] = { ...audit[10], action: 'Processo cadastrado', detail: '5000009-02.2026.8.21.0001 · SENTINELA-PARTICULAR', entityType: 'process', entityId: 'proc-p' };
    await context.writeState(baseState({
      audit, processes: [{ id: 'proc-p', number: '5000009-02.2026.8.21.0001', client: 'SENTINELA-PARTICULAR', scope: 'private', privateOwnerUserId: gestor.id }]
    }));
    await context.start();

    const ledger = async person => (await person.get('/api/audit/export')).json();
    const own = await ledger(gestor);
    assert.deepEqual([own.format, own.total, own.events.length, own.retentionLimit], ['atrium-audit-export', 1000, 1000, 1000]);
    assert.deepEqual(own.period, { from: at(0), to: at(999) });
    assert.ok(JSON.stringify(own).includes('SENTINELA-PARTICULAR'));
    const other = await ledger(titular);
    assert.equal(other.total, 999, 'o evento de registro particular não é contado para os demais');
    assert.ok(!JSON.stringify(other).includes('SENTINELA'));
    assert.deepEqual(other.events.map(entry => entry.id), (await titular.state()).state.audit.map(entry => entry.id), 'mesma visão da tela');
    assert.equal((await fetch(context.url('/api/audit/export'))).status, 401);
    const refused = await secretaria.get('/api/audit/export');
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).message, /não tem permissão/);
    const seen = (await associada.state()).state.audit.length;
    const associate = await associada.get('/api/audit/export');
    assert.equal(associate.status === 403 ? 0 : (await associate.json()).total, seen, 'a exportação nunca mostra mais que a tela');
  } finally {
    await context.end();
  }
});

test('R40A-P2-04: a tela exporta o que o servidor devolve e informa a falha', async () => {
  const exported = [];
  const toasts = [];
  const feature = loadLedger => createAuditFeature({
    store: { state: { audit: [{ id: 'local' }] } }, documentRef: { getElementById: () => null }, getIsoDate: () => '2026-12-25', loadLedger,
    exportJson: (data, name) => exported.push([data, name]), showToast: (message, type) => toasts.push([message, type])
  });
  const ledger = { total: 1000, events: [] };
  assert.equal(await feature(async () => ledger).export(), true);
  assert.deepEqual(exported, [[ledger, 'atrium-auditoria-2026-12-25.json']]);
  assert.deepEqual(toasts.pop(), ['Auditoria exportada: 1.000 eventos.', 'success']);
  assert.equal(await feature(async () => { throw new Error('Sem conexão.'); }).export(), false);
  assert.equal(exported.length, 1, 'na falha, nenhum arquivo parcial é baixado como se fosse completo');
  assert.deepEqual(toasts.pop(), ['Não foi possível exportar a auditoria. Sem conexão.', 'error']);
  const portal = await readFile(new URL('../js/portal.js', import.meta.url), 'utf8');
  assert.match(portal, /loadLedger: createLedgerLoader\(\{[\s\S]{0,300}\/api\/audit\/export/);
});
