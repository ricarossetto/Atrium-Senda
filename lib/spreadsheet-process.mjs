/**
 * Lê planilha enviada por pessoa em um processo separado, com teto de memória e de tempo.
 *
 * A conferência prévia recusa em milissegundos os arquivos hostis conhecidos. Para os que ainda não
 * se conhecem, o que garante o serviço é o isolamento: o pior arquivo ocupa ou derruba só o processo
 * que o lê, e o servidor continua atendendo todos os escritórios.
 */
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CnisExtratoError } from './calc/cnis-extrato.mjs';
import { erroDaPlanilhaCnis } from './calc/cnis-planilha.mjs';
import { sanitizeDocumentFilename } from './documents/document-service.mjs';
import { assertSpreadsheetEnvelope, refuseSpreadsheet } from './spreadsheet-guard.mjs';

const CHILD_FILE = fileURLToPath(new URL('./spreadsheet-process-child.mjs', import.meta.url));
export const SPREADSHEET_PROCESS_LIMITS = Object.freeze({
  timeoutMs: 40_000,
  memoryMb: 1_024,
  running: 2,
  waiting: 8,
  responseBytes: 64 * 1024 * 1024,
  // O resultado do CNIS ainda recebe avisos no servidor, então precisa ser pequeno: 5.000 linhas usam cerca de 2 MB.
  cnisResponseBytes: 4 * 1024 * 1024
});
/** O processo recebe só o que precisa para iniciar; chaves e senhas do servidor não vão junto. */
const ENVIRONMENT = ['PATH', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'TZ', 'LANG', 'LC_ALL'];

const busy = () => Object.assign(new Error('O servidor já está lendo outras planilhas. Aguarde alguns instantes e envie de novo.'), { statusCode: 429, code: 'SPREADSHEET_BUSY' });
const unavailable = () => Object.assign(new Error('Não foi possível iniciar a leitura da planilha. Aguarde alguns instantes e envie de novo.'), { statusCode: 503, code: 'SPREADSHEET_UNAVAILABLE' });
const tooSlow = () => refuseSpreadsheet('A leitura da planilha demorou demais e foi interrompida. Divida o conteúdo em arquivos menores e envie de novo.', 'SPREADSHEET_TOO_SLOW');
const tooHeavy = () => refuseSpreadsheet('A planilha exige memória demais para ser lida e não foi processada. Divida o conteúdo em arquivos menores e envie de novo.', 'SPREADSHEET_TOO_HEAVY');

const children = new Set();
const queue = [];
let running = 0;

process.once('exit', () => { for (const child of children) child.kill('SIGKILL'); });

function rebuildError({ name, message, ...details }) {
  if (name === 'CnisExtratoError') return new CnisExtratoError(message);
  const error = Object.assign(new Error(message), Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined)));
  if (name) error.name = name;
  return error;
}

/** Devolve os bytes do JSON que o processo montou, sem interpretar nem converter. */
function readInChild(task, input, { timeoutMs, memoryMb, responseBytes, childFile }) {
  return new Promise((resolve, reject) => {
    const child = fork(childFile, [], {
      serialization: 'advanced',
      execArgv: [`--max-old-space-size=${memoryMb}`],
      env: Object.fromEntries(ENVIRONMENT.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true
    });
    children.add(child);
    let started = false;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, tooSlow()), timeoutMs);
    child.on('message', message => {
      if (message.started) started = true;
      else if (message.error) finish(reject, rebuildError(message.error));
      else finish(resolve, message.body);
    });
    child.on('error', () => finish(reject, unavailable()));
    child.on('exit', () => {
      children.delete(child);
      // Terminou sem responder: depois de receber o arquivo, foi a leitura que esgotou a memória.
      finish(reject, started ? tooHeavy() : unavailable());
    });
    child.send({ task, input, responseBytes }, error => { if (error) finish(reject, unavailable()); });
  });
}

/** Lê com poucos processos por vez; os envios seguintes esperam a vez e o excesso recebe 429. */
async function run(task, input, options = {}) {
  const settings = { ...SPREADSHEET_PROCESS_LIMITS, childFile: CHILD_FILE, ...options };
  if (running >= settings.running) {
    if (queue.length >= settings.waiting) throw busy();
    await new Promise(resolve => queue.push(resolve));
  } else {
    running += 1;
  }
  try {
    return await readInChild(task, input, settings);
  } finally {
    // A vaga passa direto para quem espera; só volta a ficar livre se não houver ninguém.
    if (queue.length) queue.shift()();
    else running -= 1;
  }
}

/** Arquivo vazio, truncado ou grande demais é recusado aqui mesmo, sem abrir um processo. */
function assertEnvelope({ base64, filename }) {
  if (typeof base64 === 'string' && base64) assertSpreadsheetEnvelope(Buffer.from(base64, 'base64'), { filename, requireZipForXlsx: true });
}

/**
 * Lê a planilha de Importar dados: `{ filename, base64 }` ou `{ filename, content }` com texto separado.
 * Devolve os bytes da resposta HTTP, montados no processo separado: o servidor só os repassa.
 */
export async function readImportedSpreadsheetJson(input, options) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return run('import', input, options);
  const filename = typeof input.filename === 'string' && input.filename.trim() ? sanitizeDocumentFilename(input.filename, 'planilha') : '';
  assertEnvelope({ ...input, filename });
  return run('import', { ...input, filename }, options);
}

/** A mesma leitura, já como objeto, para quem não vai repassar a resposta. */
export async function readImportedSpreadsheet(input, options) {
  return JSON.parse(await readImportedSpreadsheetJson(input, options));
}

/** Lê a planilha do CNIS, em arquivo ou texto separado, com as mesmas recusas de `parseCnisPlanilha`. */
export async function readCnisSpreadsheet(input, options) {
  try {
    assertEnvelope(input);
  } catch (error) {
    throw erroDaPlanilhaCnis(error);
  }
  return JSON.parse(await run('cnis', input, { responseBytes: SPREADSHEET_PROCESS_LIMITS.cnisResponseBytes, ...options }));
}
