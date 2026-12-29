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
import { assertSpreadsheetEnvelope, decodeSpreadsheetBase64, refuseSpreadsheet } from './spreadsheet-guard.mjs';

const CHILD_FILE = fileURLToPath(new URL('./spreadsheet-process-child.mjs', import.meta.url));
const WATCHDOG = new URL('./spreadsheet-process-watchdog.mjs', import.meta.url).href;
export const SPREADSHEET_PROCESS_LIMITS = Object.freeze({
  timeoutMs: 40_000,
  // Só a memória do JavaScript (heap). O arquivo, o conteúdo descompactado e a resposta ficam fora desta conta.
  memoryMb: 1_024,
  running: 2,
  waiting: 8,
  // Cada pessoa tem uma leitura em andamento e até esta quantidade à espera.
  waitingPerUser: 2,
  waitMs: 60_000,
  responseBytes: 64 * 1024 * 1024,
  // O resultado do CNIS ainda recebe avisos no servidor, então precisa ser pequeno: 5.000 linhas usam cerca de 2 MB.
  cnisResponseBytes: 4 * 1024 * 1024
});
const RETRY_AFTER_SECONDS = 15;
/** O processo recebe só o que precisa para iniciar; chaves e senhas do servidor não vão junto. */
const ENVIRONMENT = ['PATH', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'TZ', 'LANG', 'LC_ALL'];

const busy = message => Object.assign(new Error(message), { statusCode: 429, code: 'SPREADSHEET_BUSY', retryAfter: RETRY_AFTER_SECONDS });
const serverBusy = () => busy('O servidor já está lendo outras planilhas. Aguarde alguns instantes e envie de novo.');
const userBusy = () => busy('Você já tem outras planilhas em leitura. Aguarde a conclusão e envie de novo.');
const unavailable = () => Object.assign(new Error('Não foi possível iniciar a leitura da planilha. Aguarde alguns instantes e envie de novo.'), { statusCode: 503, code: 'SPREADSHEET_UNAVAILABLE' });
const canceled = () => Object.assign(new Error('O envio da planilha foi cancelado.'), { statusCode: 499, code: 'SPREADSHEET_CANCELED' });
const tooSlow = () => refuseSpreadsheet('A leitura da planilha demorou demais e foi interrompida. Divida o conteúdo em arquivos menores e envie de novo.', 'SPREADSHEET_TOO_SLOW');
const tooHeavy = () => refuseSpreadsheet('A planilha exige memória demais para ser lida e não foi processada. Divida o conteúdo em arquivos menores e envie de novo.', 'SPREADSHEET_TOO_HEAVY');

const children = new Set();
const active = new Set();
/** Leituras concluídas cuja resposta a pessoa ainda não recebeu. */
const delivering = new Set();
const queue = [];
/** Relógio da fila: avança a cada envio que chega e a cada leitura que termina. */
let moment = 0;

process.once('exit', () => { for (const child of children) child.kill('SIGKILL'); });

/** Processos abertos, leituras em andamento e envios à espera. */
export function spreadsheetReadings() {
  return { processes: children.size, active: active.size, waiting: queue.length };
}

function rebuildError({ name, message, ...details }) {
  if (name === 'CnisExtratoError') return new CnisExtratoError(message);
  const error = Object.assign(new Error(message), Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined)));
  if (name) error.name = name;
  return error;
}

/** Devolve os bytes do JSON que o processo montou, sem interpretar nem converter. */
function readInChild(task, input, { timeoutMs, memoryMb, responseBytes, childFile, execPath, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(canceled());
    let child;
    try {
      child = fork(childFile, [], {
        execPath,
        serialization: 'advanced',
        execArgv: [`--max-old-space-size=${memoryMb}`, '--import', WATCHDOG],
        env: Object.fromEntries(ENVIRONMENT.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true
      });
    } catch {
      return reject(unavailable());
    }
    children.add(child);
    let started = false;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      child.kill('SIGKILL');
      // Quem não chegou a iniciar só emite "error", nunca "exit": a baixa é feita aqui, para os dois casos.
      children.delete(child);
      settle(value);
    };
    const cancel = () => finish(reject, canceled());
    const timer = setTimeout(() => finish(reject, tooSlow()), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('message', message => {
      if (message.started) started = true;
      else if (message.error) finish(reject, rebuildError(message.error));
      else finish(resolve, message.body);
    });
    child.on('error', () => finish(reject, unavailable()));
    // Terminou sem responder: depois de receber o arquivo, foi a leitura que esgotou a memória.
    child.on('exit', () => finish(reject, started ? tooHeavy() : unavailable()));
    // Sem o canal, o processo não iniciou e o aviso chega por "error".
    if (child.connected) child.send({ task, input, responseBytes }, error => { if (error) finish(reject, unavailable()); });
  });
}

/** Leituras em andamento do escritório. Sem escritório informado, cada envio conta como se fosse de um diferente. */
const readingsOf = office => (office ? [...active].filter(entry => entry.office === office).length : 0);

/**
 * De quem é a vez: do escritório com menos leituras em andamento e, no empate, do que está há mais tempo sem ser
 * atendido. Dentro do escritório, a regra é a mesma entre as pessoas. Quem ainda não foi atendido conta desde a
 * chegada. Quem reenvia sem parar volta para o fim, então nenhum escritório, grande ou pequeno, fica sem leitura.
 */
const byTurn = (a, b) => readingsOf(a.office) - readingsOf(b.office) || a.officeSince - b.officeSince || a.userSince - b.userSince || a.arrival - b.arrival;

/** Terminada uma leitura, os envios que restam da mesma pessoa e do mesmo escritório passam a esperar desde agora. */
function countServed({ user, office }) {
  moment += 1;
  for (const entry of queue) {
    if (user && entry.user === user) entry.userSince = moment;
    if (office && entry.office === office) entry.officeSince = moment;
  }
}

/**
 * Quem cede o lugar quando a fila passa do limite: primeiro, quem ainda tem outro envio na frente (à espera, em leitura
 * ou em entrega), a começar por quem tem mais. Se todos forem o único envio de uma pessoa, não entra quem chegou, a não
 * ser que seja de um escritório sem nenhum outro envio: sem isso, dez contas de um só escritório impediriam os demais
 * de importar enquanto insistissem.
 */
function lastInTurn(newcomer) {
  const present = [...active, ...delivering, ...queue];
  const ahead = (entry, key) => present.filter(other => entry[key] && other[key] === entry[key] && other.arrival < entry.arrival).length;
  const [last] = queue
    .map(entry => ({ entry, user: ahead(entry, 'user'), office: ahead(entry, 'office') }))
    .filter(({ user }) => user > 0)
    .sort((a, b) => b.user - a.user || b.office - a.office || b.entry.arrival - a.entry.arrival);
  return last?.entry ?? lastOfLargestOffice(newcomer) ?? newcomer;
}

/**
 * O envio mais recente do escritório com mais envios lendo ou à espera. Só cede para quem é de escritório sem nenhum, e
 * escritório com um envio só não cede: cada um mantém pelo menos o seu.
 */
function lastOfLargestOffice(newcomer) {
  const count = office => [...active, ...queue].filter(entry => entry.office === office).length;
  if (!newcomer.office || count(newcomer.office) > 1) return undefined;
  const [largest] = queue
    .filter(entry => entry.office && count(entry.office) > 1)
    .sort((a, b) => count(b.office) - count(a.office) || b.arrival - a.arrival);
  return largest;
}

/** Inicia quem pode ler agora: uma leitura ou entrega por pessoa. */
function startNext() {
  const busyUsers = new Set([...active, ...delivering].map(entry => entry.user).filter(Boolean));
  const [next] = queue
    .filter(entry => active.size < entry.running && !busyUsers.has(entry.user))
    .sort(byTurn);
  if (!next) return;
  queue.splice(queue.indexOf(next), 1);
  active.add(next);
  next.start();
  startNext();
}

/**
 * O prazo de espera pela vez. Fica parado enquanto a pessoa ainda recebe a resposta anterior: quem segura a vez é ela
 * mesma, a entrega tem prazo próprio, e o envio repetido já cede o lugar quando a fila enche. Sem isso, duas respostas
 * abandonadas em sequência gastariam sozinhas o prazo da terceira planilha.
 */
function waitingClock(limitMs, onExpire) {
  let leftMs = limitMs;
  let startedAt;
  let timer;
  const pause = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    leftMs -= performance.now() - startedAt;
  };
  const resume = () => {
    if (timer) return;
    startedAt = performance.now();
    timer = setTimeout(onExpire, Math.max(0, leftMs));
  };
  return { pause, resume };
}

const isReceiving = user => Boolean(user) && [...delivering].some(entry => entry.user === user);
const waitsOf = user => (user ? queue.filter(entry => entry.user === user) : []);

/**
 * Espera a vez. Sai da fila quem cancela, quem espera demais e quem excede os limites. Com a fila cheia, o envio
 * repetido de uma pessoa cede o lugar ao primeiro de outra.
 */
function takeTurn({ user, office, running, waiting, waitingPerUser, waitMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(canceled());
    const others = [...active, ...delivering, ...queue];
    if (user && others.filter(entry => entry.user === user).length > waitingPerUser) return reject(userBusy());
    moment += 1;
    const entry = { user, office, running, arrival: moment, userSince: moment, officeSince: moment };
    const stopWaiting = () => {
      entry.clock.pause();
      signal?.removeEventListener('abort', cancel);
    };
    entry.leave = error => {
      stopWaiting();
      queue.splice(queue.indexOf(entry), 1);
      reject(error);
    };
    const cancel = () => entry.leave(canceled());
    entry.clock = waitingClock(waitMs, () => entry.leave(serverBusy()));
    if (!isReceiving(user)) entry.clock.resume();
    signal?.addEventListener('abort', cancel, { once: true });
    entry.start = () => {
      stopWaiting();
      resolve(entry);
    };
    queue.push(entry);
    startNext();
    if (queue.length > waiting) lastInTurn(entry).leave(serverBusy());
  });
}

/**
 * Lê com poucos processos por vez. `user` e `office` dividem as vagas entre as pessoas, `signal`
 * libera a vaga quando quem enviou desconecta, e `delivered` espera a pessoa receber a resposta: a vaga
 * de leitura já está livre para os outros, mas a próxima planilha da mesma pessoa aguarda.
 */
async function run(task, input, options = {}) {
  const settings = { ...SPREADSHEET_PROCESS_LIMITS, childFile: CHILD_FILE, execPath: process.execPath, ...options };
  const turn = await takeTurn(settings);
  let isCanceled = false;
  try {
    return await readInChild(task, input, settings);
  } catch (error) {
    isCanceled = error.code === 'SPREADSHEET_CANCELED';
    throw error;
  } finally {
    active.delete(turn);
    // Leitura cancelada não conta como atendimento.
    if (!isCanceled) countServed(turn);
    if (settings.delivered) {
      delivering.add(turn);
      for (const entry of waitsOf(turn.user)) entry.clock.pause();
      settings.delivered().finally(() => {
        delivering.delete(turn);
        if (!isReceiving(turn.user)) for (const entry of waitsOf(turn.user)) entry.clock.resume();
        startNext();
      });
    }
    startNext();
  }
}

/** Arquivo vazio, truncado ou grande demais é recusado aqui mesmo, sem abrir um processo. */
function assertEnvelope({ base64, filename }) {
  if (typeof base64 === 'string' && base64) assertSpreadsheetEnvelope(decodeSpreadsheetBase64(base64), { filename, requireZipForXlsx: true });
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
