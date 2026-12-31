/**
 * Importa planilhas XLSX para o escritório padrão, com o servidor parado.
 *
 * Uso:
 *   node scripts/import-spreadsheet.mjs <arquivo.xlsx> [...]            soma e completa registros
 *   node scripts/import-spreadsheet.mjs --replace-previous <arquivo...> troca o que veio de planilhas anteriores
 *   node scripts/import-spreadsheet.mjs --config-stdin                  lê a configuração em JSON pela entrada padrão
 *   node scripts/import-spreadsheet.mjs --status                        mostra totais, sem gravar
 *
 * Registro existente mantém identificador e campos preenchidos: a planilha só completa o
 * que está em branco. Toda gravação é precedida de cópia restaurável em `backups/`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import ExcelJS from 'exceljs';
import { normalizeContactDocument, normalizeContactName } from '../js/core/contact-identity.js';
import { prepareCliEnvironment, readSecurityDocument } from '../lib/core/cli-environment.mjs';
import { assertInstanceNotRunning } from '../lib/core/instance-lock.mjs';
import { todayIsoInSaoPaulo } from '../lib/core/strict-date.mjs';
import { summarizeNormalization } from '../lib/legacy-state-normalizer.mjs';
import { contar } from '../lib/plural.mjs';
import { SecurityManager } from '../lib/security.mjs';
import { writeIsolatedRecords } from '../lib/state-backup.mjs';
import { readStateFile, writeStateBackup, writeStateFile } from '../lib/state-file.mjs';
import { runStateMigrations } from '../lib/state-migrations.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPERATION = 'Importação de planilhas';
const { version: APP_VERSION } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
const { dataDirectory } = await prepareCliEnvironment(ROOT);
const stateFile = path.join(dataDirectory, 'app-state.json');
// O construtor basta para cifrar e decifrar; `init()` gravaria em security.json.
const security = new SecurityManager({
  dataDirectory,
  sessionSecret: process.env.AUTH_SESSION_SECRET || '',
  encryptionKey: process.env.AUTH_ENCRYPTION_KEY || '',
  secureCookies: false
});

const args = process.argv.slice(2);
const replacePrevious = args.includes('--replace-previous');
const positional = args.filter(entry => entry !== '--replace-previous');
const mode = positional[0];
const readOnly = mode === '--status';
if (!readOnly) assertInstanceNotRunning(dataDirectory, OPERATION);

const stored = await readStateFile(stateFile, security);
const migration = runStateMigrations(stored?.state ?? emptyState(), APP_VERSION);
const state = migration.state;
ensureShape(state);

if (readOnly) {
  console.log(JSON.stringify({
    contacts: state.contacts.length,
    processes: state.processes.length,
    tasks: state.tasks.length,
    agenda: state.agenda.length,
    configuration: Object.fromEntries(Object.entries(state.configuration).map(([key, entry]) => [key, Array.isArray(entry) ? entry.length : 0]))
  }));
} else if (mode === '--config-stdin') {
  const configuration = JSON.parse(await readOneLine());
  if (!isRecord(configuration)) throw new Error('Configuração inválida.');
  const count = Object.values(configuration).reduce((sum, entry) => sum + (Array.isArray(entry) ? entry.length : 0), 0);
  if (count > 5_000) throw new Error('Configuração excede o limite seguro.');
  // Só as listas recebidas são trocadas; as demais permanecem.
  state.configuration = { ...state.configuration, ...configuration };
  for (const term of listOfRecords(configuration.monitoredTerms)) {
    const registration = asText(term.registration);
    updateByKey(state.terms, { active: true, ...term, id: makeId('term', registration || term.name) }, item => registration && asText(item.registration) === registration);
  }
  for (const product of listOfRecords(configuration.sourceProducts)) {
    const id = makeId('source', product.name);
    updateByKey(state.sources, {
      id, name: product.name, short: asText(product.name).slice(0, 3).toUpperCase(), method: product.channel || 'DJEN',
      status: product.status, lastCheck: null, detail: product.status === 'ok' ? 'Painel monitorado' : 'Reconexão necessária na origem'
    }, item => item.id === id);
  }
  state.audit.unshift(audit('Configurações importadas', `${count} itens de configuração consolidados.`, 'Importador local'));
  await saveState({ configurationItems: count });
} else {
  const files = positional.map(entry => path.resolve(entry));
  if (files.length === 0 || files.some(file => !existsSync(file))) throw new Error('Informe os arquivos XLSX para importação.');
  // Todas as planilhas são lidas e reconhecidas antes de qualquer mudança no estado.
  const sheets = [];
  for (const file of files) {
    const rows = await readWorkbook(file);
    const importer = importerFor(new Set(Object.keys(rows[0] || {})));
    if (!importer) throw new Error(`Planilha não reconhecida: ${path.basename(file)}`);
    sheets.push({ rows, importer });
  }
  const counters = { contacts: 0, processes: 0, tasks: 0, agenda: 0, created: 0, matched: 0, removed: 0 };
  if (replacePrevious) {
    for (const collection of ['contacts', 'processes', 'tasks', 'agenda']) {
      const kept = state[collection].filter(item => item.source !== 'Planilha' && item.origin !== 'Planilha');
      counters.removed += state[collection].length - kept.length;
      state[collection] = kept;
    }
  }
  for (const { rows, importer } of sheets) importer(rows, counters);
  state.settings.demoMode = false;
  state.audit.unshift(audit('Planilhas importadas', `${counters.contacts} contatos, ${counters.processes} processos e ${counters.tasks} atividades lidos; ${counters.created} registros novos, ${counters.matched} já existentes preservados${counters.removed ? ` e ${counters.removed} de importações anteriores substituídos` : ''}.`, 'Importador XLSX'));
  await saveState(counters);
}

function importerFor(headers) {
  if (headers.has('CPF/CNPJ') && headers.has('Nome')) return importContacts;
  if ((headers.has('Número do processo') || headers.has('Processo')) && (headers.has('Nome do cliente') || headers.has('Cliente'))) return importProcesses;
  if (headers.has('Compromisso') || headers.has('Tarefa')) return importActivities;
  return null;
}

function importContacts(rows, counters) {
  for (const row of rows) {
    const name = asText(row.Nome || row.nome);
    if (!name) continue;
    const incoming = {
      name,
      document: asText(row['CPF/CNPJ'] || row.Documento || row.documento),
      mobile: asText(row.Celular || row.celular || row.Telefone || row.telefone),
      email: asText(row['E-mail'] || row.Email || row.email),
      city: asText(row.Cidade || row.cidade),
      state: asText(row.Estado || row.UF || row.uf),
      origin: 'Planilha', source: 'Planilha', registeredAt: todayIsoInSaoPaulo()
    };
    addOrComplete(state.contacts, incoming, 'contact', normalizeContactDocument(incoming.document) || name, matchContact(incoming), counters);
    counters.contacts += 1;
  }
}

/**
 * O documento identifica o contato. Sem ele nos dois lados, o nome só vale quando não há
 * homônimo e, se a planilha trouxe documento, quando existe outro vínculo em comum.
 */
function matchContact(incoming) {
  const document = normalizeContactDocument(incoming.document);
  const documentOf = item => normalizeContactDocument(item.document || item.cpf || item.cnpj);
  if (document) {
    const sameDocument = state.contacts.find(item => documentOf(item) === document);
    if (sameDocument) return sameDocument;
  }
  const sameName = state.contacts.filter(item => normalizeContactName(item.name) === normalizeContactName(incoming.name));
  if (!document) return sameName.length === 1 ? sameName[0] : sameName.find(item => !documentOf(item)) || null;
  const candidates = sameName.filter(item => !documentOf(item) && sharesChannel(item, incoming));
  return candidates.length === 1 ? candidates[0] : null;
}

function sharesChannel(left, right) {
  const phones = item => [item.mobile, item.phone].map(value => asText(value).replace(/\D/g, '')).filter(value => value.length >= 8);
  const email = item => asText(item.email).toLowerCase();
  return Boolean(email(left) && email(left) === email(right)) || phones(left).some(value => phones(right).includes(value));
}

function importProcesses(rows, counters) {
  for (const row of rows) {
    const number = asText(row['Número do processo'] || row.Processo || row.numero || row.cnj);
    const client = asText(row['Nome do cliente'] || row.Cliente || row.nome);
    if (!number && !client) continue;
    const key = processKey(number);
    const match = state.processes.find(item => (key
      ? processKey(item.number) === key
      : !processKey(item.number) && asText(item.client) === client));
    addOrComplete(state.processes, {
      number, client: client || 'Cliente não informado',
      court: asText(row.Tribunal || row['Órgão'] || row.comarca || 'TJ'),
      stage: asText(row.Fase || row.Etapa || 'Em andamento'),
      lastMovement: asText(row['Último andamento'] || row.ultimo_andamento || 'Importado via planilha'),
      lastMovementAt: todayIsoInSaoPaulo(), registeredAt: todayIsoInSaoPaulo(),
      monitoring: 'active', source: 'Planilha'
    }, 'proc', number || client, match, counters);
    counters.processes += 1;
  }
}

function importActivities(rows, counters) {
  for (const row of rows) {
    const title = asText(row.Compromisso || row.Tarefa || row.title || row.titulo);
    if (!title) continue;
    const process = asText(row['Processo (CNJ)'] || row.Processo || row.processo);
    const date = asText(row.Data || row.data || todayIsoInSaoPaulo());
    const time = asText(row.Hora || row.hora || '09:00');
    const client = asText(row.Cliente || '');
    const sameEntry = dateField => item => asText(item.title) === title && asText(item[dateField]) === date
      && processKey(item.process) === processKey(process) && asText(item.client) === client;
    addOrComplete(state.tasks, {
      title, client, process, deadline: date, fatalDeadline: '',
      responsible: asText(row['Destinatário'] || row['Responsável'] || 'Advogado'),
      points: Number(row['Pontuação'] || row.Pontos || 0) || 0,
      status: 'triagem', source: 'Planilha', createdAt: new Date().toISOString()
    }, 'task', `${title}:${date}`, state.tasks.find(sameEntry('deadline')), counters);
    addOrComplete(state.agenda, { title, date, time, process, source: 'Planilha', client }, 'agenda', `${title}:${date}`, state.agenda.find(sameEntry('date')), counters);
    counters.tasks += 1;
    counters.agenda += 1;
  }
}

/** Completa os campos em branco do registro encontrado ou cria um novo, com identificador livre. */
function addOrComplete(list, incoming, prefix, seed, match, counters) {
  if (match) {
    for (const [field, value] of Object.entries(incoming)) {
      if (isBlank(match[field]) && !isBlank(value) && !['source', 'origin', 'registeredAt', 'createdAt'].includes(field)) match[field] = value;
    }
    counters.matched += 1;
    return;
  }
  let id = makeId(prefix, seed);
  while (list.some(item => item.id === id)) id = makeId(prefix, `${seed}:${randomBytes(8).toString('hex')}`);
  list.unshift({ id, ...incoming });
  counters.created += 1;
}

/** Atualiza a entrada de mesma chave, sem trocar o identificador já usado por outros registros. */
function updateByKey(list, item, matches) {
  const index = list.findIndex(matches);
  if (index >= 0) list[index] = { ...list[index], ...item, id: list[index].id || item.id };
  else list.unshift(item);
}

async function saveState(summary) {
  // Nova conferência: a leitura das planilhas pode demorar e o servidor ter sido aberto.
  assertInstanceNotRunning(dataDirectory, OPERATION);
  let backup = null;
  if (stored) {
    const accounts = await readSecurityDocument(dataDirectory);
    backup = await writeStateBackup(path.join(dataDirectory, 'backups'), 'pre-import', stored.state, {
      security, appVersion: APP_VERSION, workspaceId: accounts?.defaultWorkspaceId || 'ws-default', createdBy: 'import-spreadsheet', purpose: 'pre-import', sourceRevision: stored.envelope.revision
    });
  }
  const isolatedFile = await writeIsolatedRecords(migration.isolatedRecords, { security, directory: path.join(dataDirectory, 'recovery'), appVersion: APP_VERSION });
  if (migration.adjustments.length) console.error(`[AVISO] ${contar(migration.adjustments.length, 'ajuste', 'ajustes')} em registros antigos: ${summarizeNormalization(migration, 20)}.`);
  if (isolatedFile) console.error(`[AVISO] ${contar(migration.isolatedRecords.length, 'registro sem conserto separado', 'registros sem conserto separados')} em ${isolatedFile}.`);
  await writeStateFile(stateFile, state, { security, appVersion: APP_VERSION });
  console.log(JSON.stringify({ ok: true, ...summary, backup }));
}

function emptyState() {
  return {
    version: 1,
    terms: [{ id: 'term-principal', name: 'Dr(a). Advogado(a) Titular', registration: 'OAB/UF 000000', active: true, primary: true }],
    sources: [], intimations: [], tasks: [], processes: [], agenda: [], contacts: [], audit: [],
    configuration: {}, settings: { demoMode: false, calendarConfigured: false, collectorConfigured: false, dismissedBanner: false }
  };
}

function ensureShape(value) {
  for (const key of ['terms', 'sources', 'intimations', 'tasks', 'processes', 'agenda', 'contacts', 'audit']) if (!Array.isArray(value[key])) value[key] = [];
  if (!isRecord(value.configuration)) value.configuration = {};
  value.settings = { ...emptyState().settings, ...(value.settings || {}) };
  if (!value.terms.length) value.terms.unshift(emptyState().terms[0]);
}

function isRecord(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function listOfRecords(value) { return (Array.isArray(value) ? value : []).filter(isRecord); }
function isBlank(value) { return value === undefined || value === null || value === ''; }
function asText(value) { return typeof value === 'string' ? value.trim() : value != null ? String(value).trim() : ''; }
function processKey(value) { const text = asText(value); return text.replace(/\D/g, '') || text; }
function makeId(prefix, seed) { return `${prefix}-${createHash('sha256').update(String(seed || randomBytes(8).toString('hex'))).digest('hex').slice(0, 12)}`; }
function audit(action, detail, actor = 'Sistema') { return { id: randomBytes(8).toString('hex'), at: new Date().toISOString(), action, detail, actor }; }

async function readOneLine() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  for await (const line of rl) { rl.close(); return line; }
  throw new Error('Nenhuma configuração recebida.');
}

async function readWorkbook(file) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(file);
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];
  const headers = Array.from(sheet.getRow(1).values || []).slice(1).map(asText);
  const rows = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const item = {};
    headers.forEach((header, index) => { item[header] = cellValue(row.getCell(index + 1).value); });
    if (Object.values(item).some(entry => entry !== '')) rows.push(item);
  });
  return rows;
}

function cellValue(input) {
  if (input == null) return '';
  if (input instanceof Date) return input.toISOString();
  if (typeof input === 'object') {
    if ('result' in input) return cellValue(input.result);
    if ('text' in input) return asText(input.text);
    if (Array.isArray(input.richText)) return input.richText.map(part => part.text || '').join('');
  }
  return typeof input === 'number' ? input : asText(input);
}
