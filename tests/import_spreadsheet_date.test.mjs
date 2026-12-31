/**
 * Rodada 43H — CLI de importação de planilha grava o dia civil de São Paulo.
 *
 * Em madrugada UTC (domingo 27/12/2026 23h30 em São Paulo, 2026-12-28T02:30:00.000Z), o CLI
 * `scripts/import-spreadsheet.mjs` deve gravar 2026-12-27 (dia civil de São Paulo) em
 * `registeredAt` de contatos, `registeredAt`/`lastMovementAt` de processos e na data padrão
 * de tarefa/agenda sem data na planilha — e não 2026-12-28 (dia UTC). Data informada na
 * planilha continua prevalecendo. Relógio fixo no processo filho via `--import`, sem rede,
 * sem navegador e somente dados sintéticos.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { SecurityManager } from '../lib/security.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_SECRET = randomBytes(48).toString('base64url');
const ENCRYPTION_KEY = randomBytes(32).toString('base64');
const FIXED_NOW = '2026-12-28T02:30:00.000Z';
const SP_DAY = '2026-12-27';
const UTC_DAY = '2026-12-28';

/** Relógio fixo para o processo filho: `new Date()` e `Date.now()` respondem por FIXED_NOW. */
function clockPreload(fixedNow) {
  const source = `
    const RealDate = Date;
    const fixed = Date.parse(process.env.SENDA_FIXED_NOW);
    class FixedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(fixed);
        else super(...args);
      }
      static now() { return fixed; }
    }
    globalThis.Date = FixedDate;
  `;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

async function withDataDirectory(label, run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `senda-r43h-${label}-`));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function scriptEnv(dataDirectory, fixedNow) {
  const env = {
    ...process.env,
    KELLER_SKIP_COLLECTOR_ENV: 'true',
    ATRIUM_ENV_FILE: path.join(os.tmpdir(), 'senda-r43h-sem-env'),
    AUTH_SESSION_SECRET: SESSION_SECRET,
    AUTH_ENCRYPTION_KEY: ENCRYPTION_KEY,
    ATRIUM_DATA_DIR: dataDirectory,
    SENDA_FIXED_NOW: fixedNow
  };
  delete env.JURISFLOW_DATA_DIR;
  delete env.KELLER_DATA_DIR;
  return env;
}

async function writeWorkbook(file, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Dados');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  await workbook.xlsx.writeFile(file);
}

function runImport(dataDirectory, fixedNow, files) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import', clockPreload(fixedNow),
      path.join(ROOT, 'scripts', 'import-spreadsheet.mjs'),
      ...files
    ], { cwd: ROOT, env: scriptEnv(dataDirectory, fixedNow), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout, stderr, output: stdout + stderr }));
    child.stdin.end();
  });
}

async function readState(dataDirectory) {
  const envelope = JSON.parse(await readFile(path.join(dataDirectory, 'app-state.json'), 'utf8'));
  const manager = new SecurityManager({ dataDirectory, sessionSecret: SESSION_SECRET, encryptionKey: ENCRYPTION_KEY, secureCookies: false });
  return JSON.parse(manager.decrypt(envelope.encrypted));
}

test('R43H: CLI grava o dia civil de São Paulo em relógio deslocado (02:30Z de 28/12 = 23:30 SP de 27/12)', () => withDataDirectory('data', async dataDirectory => {
  const contacts = path.join(dataDirectory, 'contatos.xlsx');
  const processes = path.join(dataDirectory, 'processos.xlsx');
  const activities = path.join(dataDirectory, 'atividades.xlsx');
  await writeWorkbook(contacts, ['Nome', 'CPF/CNPJ', 'E-mail', 'Celular'], [['Contato Teste', '00000000000', 'teste@example.test', '000000000']]);
  await writeWorkbook(processes, ['Nome do cliente', 'Número do processo', 'Tribunal', 'Último andamento'], [['Contato Teste', '0000000-00.2026.8.21.0000', 'TJRS', 'Movimento teste']]);
  await writeWorkbook(activities, ['Compromisso'], [['Audiência Teste']]);

  const result = await runImport(dataDirectory, FIXED_NOW, [contacts, processes, activities]);
  assert.equal(result.code, 0, result.output);
  const state = await readState(dataDirectory);

  const contact = state.contacts.find(item => item.name === 'Contato Teste');
  assert.equal(contact.registeredAt, SP_DAY, `registeredAt do contato deve ser o dia de São Paulo (${SP_DAY}), não o dia UTC (${UTC_DAY})`);

  const process = state.processes.find(item => item.number === '0000000-00.2026.8.21.0000');
  assert.equal(process.registeredAt, SP_DAY, `registeredAt do processo deve ser o dia de São Paulo (${SP_DAY}), não o dia UTC (${UTC_DAY})`);
  assert.equal(process.lastMovementAt, SP_DAY, `lastMovementAt do processo deve ser o dia de São Paulo (${SP_DAY}), não o dia UTC (${UTC_DAY})`);

  assert.equal(state.tasks.length, 1);
  assert.equal(state.agenda.length, 1);
  assert.equal(state.tasks[0].deadline, SP_DAY, `data padrão da tarefa deve ser o dia de São Paulo (${SP_DAY}), não o dia UTC (${UTC_DAY})`);
  assert.equal(state.agenda[0].date, SP_DAY, `data padrão do compromisso deve ser o dia de São Paulo (${SP_DAY}), não o dia UTC (${UTC_DAY})`);
  assert.equal(state.agenda[0].time, '09:00', 'horário padrão continua 09:00');
  assert.equal(state.tasks[0].createdAt, FIXED_NOW, 'createdAt continua sendo o instante completo do relógio');
  assert.equal(state.audit[0].at, FIXED_NOW, 'auditoria continua registrando o instante completo do relógio');
}));

test('R43H: data informada na planilha prevalece e o dia civil de São Paulo vira na meia-noite local', () => withDataDirectory('limites', async dataDirectory => {
  const activities = path.join(dataDirectory, 'atividades-data.xlsx');
  await writeWorkbook(activities, ['Data', 'Compromisso'], [['17/08/2026', 'Audiência com data Teste']]);
  const explicit = await runImport(dataDirectory, FIXED_NOW, [activities]);
  assert.equal(explicit.code, 0, explicit.output);
  let state = await readState(dataDirectory);
  assert.equal(state.tasks[0].deadline, '17/08/2026', 'data da planilha prevalece sobre a data padrão');
  assert.equal(state.agenda[0].date, '17/08/2026', 'data da planilha prevalece na agenda');

  // 03:00Z de 28/12 já é 00:00 de 28/12 em São Paulo: o dia civil local passa a ser 28/12.
  const afterMidnight = path.join(dataDirectory, 'atividades-sem-data.xlsx');
  await writeWorkbook(afterMidnight, ['Compromisso'], [['Audiência após meia-noite Teste']]);
  const boundary = await runImport(dataDirectory, '2026-12-28T03:00:00.000Z', [afterMidnight]);
  assert.equal(boundary.code, 0, boundary.output);
  state = await readState(dataDirectory);
  const task = state.tasks.find(item => item.title === 'Audiência após meia-noite Teste');
  assert.equal(task.deadline, UTC_DAY, 'às 00:00 de São Paulo o dia civil local já é 28/12');
  assert.equal(state.agenda.find(item => item.title === 'Audiência após meia-noite Teste').date, UTC_DAY);
}));

test('R43H: CLI importa o helper de dia civil de São Paulo e não mantém helper de dia UTC', () => {
  const source = readFileSync(new URL('../scripts/import-spreadsheet.mjs', import.meta.url), 'utf8');
  assert.match(
    source,
    /import\s*\{\s*todayIsoInSaoPaulo\s*\}\s*from\s*'\.\.\/lib\/core\/strict-date\.mjs';/,
    'scripts/import-spreadsheet.mjs deve importar todayIsoInSaoPaulo de lib/core/strict-date.mjs'
  );
  assert.doesNotMatch(source, /\bfunction\s+today\s*\(/, 'helper today() em UTC deve ter sido removido');
  assert.doesNotMatch(source, /\btoday\s*\(\s*\)/, 'nenhum ponto do CLI pode chamar today() em UTC');
  assert.doesNotMatch(source, /toISOString\(\)\.slice\(\s*0\s*,\s*10\s*\)/, 'CLI não pode derivar dia civil de toISOString() em UTC');
});
