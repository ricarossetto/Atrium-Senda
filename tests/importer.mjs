import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import ExcelJS from 'exceljs';
import { SecurityManager, generateTotp } from '../lib/security.mjs';
import { sanitizeRecord } from '../lib/state-sanitize.mjs';
import { postJson, startTestServer } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(path.join(os.tmpdir(), 'jurisflow-import-test-'));
const sessionSecret = randomBytes(48).toString('base64url');
const encryptionKey = randomBytes(32).toString('base64');
const env = { ...process.env, JURISFLOW_DATA_DIR: temp, KELLER_DATA_DIR: temp, AUTH_SESSION_SECRET: sessionSecret, AUTH_ENCRYPTION_KEY: encryptionKey };

try {
  const contacts = path.join(temp, 'contatos.xlsx');
  const processes = path.join(temp, 'processos.xlsx');
  const activities = path.join(temp, 'atividades.xlsx');
  await workbook(contacts, ['Nome', 'CPF/CNPJ', 'E-mail', 'Celular'], [['Contato Teste', '00000000000', 'teste@example.invalid', '000000000']]);
  await workbook(processes, ['Nome do cliente', 'Número do processo', 'Tribunal', 'Último andamento'], [['Contato Teste', '0000000-00.2026.8.21.0000', 'TJRS', 'Movimento teste']]);
  await workbook(activities, ['Prioridade', 'Data', 'Hora', 'Compromisso', 'Destinatário', 'Processo (CNJ)', 'Pontuação'], [['Alta', '17/08/2026', '09:30', 'AGRAVO DE INSTRUMENTO', 'Advogado', '0000000-00.2026.8.21.0000', 90]]);

  await run(['scripts/import-spreadsheet.mjs', contacts, processes, activities]);
  await run(['scripts/import-spreadsheet.mjs', '--config-stdin'], JSON.stringify({ taskDefinitions: [{ name: 'AGRAVO DE INSTRUMENTO', points: 90 }], users: [{ name: 'Usuário Teste', role: 'Administrador' }] }) + '\n');

  const serialized = await readFile(path.join(temp, 'app-state.json'), 'utf8');
  assert.equal(serialized.includes('Contato Teste'), false, 'PII não pode aparecer em texto puro no arquivo de estado');
  const envelope = JSON.parse(serialized);
  const manager = new SecurityManager({ dataDirectory: temp, sessionSecret, encryptionKey, secureCookies: false });
  await manager.init();
  const state = JSON.parse(manager.decrypt(envelope.encrypted));
  assert.equal(state.contacts.length, 1);
  assert.equal(state.processes.length, 1);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.agenda.length, 1);
  assert.equal(state.tasks[0].points, 90);
  assert.equal(state.tasks[0].fatalDeadline, '');
  assert.equal(state.configuration.taskDefinitions.length, 1);

  // Regressão de higiene UTF-8: remover null byte e caracteres de override direcional Unicode.
  const sanitized = sanitizeRecord({
    title: 'Processo\u0000 \u202Efdp.exe\u202C \u2066texto\u2069 limpo',
    tags: ['a\u0000b', '\u202Aok\u202B']
  });
  assert.equal(sanitized.title, 'Processo fdp.exe texto limpo');
  assert.deepEqual(sanitized.tags, ['ab', 'ok']);

  // Regressão HTTP: POST /api/import/spreadsheet sem base64/content ou com conteúdo inválido deve retornar 400 (nunca 500).
  const httpServer = await startTestServer();
  try {
    const setupRes = await postJson(`${httpServer.baseUrl}/api/auth/setup`, {
      username: 'import.admin',
      displayName: 'Admin Import Teste',
      email: 'import.admin@example.test',
      password: 'Senha-Import-2026!'
    });
    const setup = await setupRes.json();
    const verifyRes = await postJson(`${httpServer.baseUrl}/api/auth/setup/verify`, {
      setupToken: setup.setupToken,
      code: generateTotp(setup.manualSecret)
    });
    const verified = await verifyRes.json();
    const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie, 'X-CSRF-Token': verified.csrfToken };

    const missingDataRes = await postJson(`${httpServer.baseUrl}/api/import/spreadsheet`, { filename: 'vazia.xlsx' }, headers);
    assert.equal(missingDataRes.status, 400, 'Payload sem base64/content deve retornar HTTP 400.');

    const emptyTextRes = await postJson(`${httpServer.baseUrl}/api/import/spreadsheet`, { filename: 'vazia.csv', content: '   \n  ' }, headers);
    assert.equal(emptyTextRes.status, 400, 'Arquivo de texto vazio deve retornar HTTP 400.');

    const nullBodyRes = await postJson(`${httpServer.baseUrl}/api/import/spreadsheet`, null, headers);
    assert.equal(nullBodyRes.status, 400, 'Corpo null em /api/import/spreadsheet deve retornar HTTP 400.');

    const invalidBase64TypeRes = await postJson(`${httpServer.baseUrl}/api/import/spreadsheet`, { filename: 'bad.xlsx', base64: 12345 }, headers);
    assert.equal(invalidBase64TypeRes.status, 400, 'Campo base64 não-string deve retornar HTTP 400.');

    const invalidContentTypeRes = await postJson(`${httpServer.baseUrl}/api/import/spreadsheet`, { filename: 'bad.csv', content: { raw: 'a,b' } }, headers);
    assert.equal(invalidContentTypeRes.status, 400, 'Campo content não-string deve retornar HTTP 400.');
  } finally {
    await httpServer.stop();
  }

  console.log('✓ Importador de planilhas: XLSX, deduplicação, pontuação, criptografia, higiene UTF-8 e validação HTTP 400 validados.');
} finally {
  const resolved = path.resolve(temp);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(resolved).startsWith('jurisflow-import-test-')) throw new Error('Diretório temporário inesperado; limpeza cancelada.');
  await rm(resolved, { recursive: true, force: true });
}

async function workbook(file, headers, rows) {
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet('Dados');
  sheet.addRow(headers); rows.forEach(row => sheet.addRow(row)); await book.xlsx.writeFile(file);
}

async function run(args, input = '') {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(stderr || `Importador encerrou com código ${code}`)));
    child.stdin.end(input);
  });
}
