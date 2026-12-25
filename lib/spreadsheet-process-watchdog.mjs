/**
 * Encerra o processo que lê a planilha quando o servidor deixa de existir.
 *
 * A leitura ocupa a linha principal do processo, que só notaria o canal fechado ao terminar. Esta
 * conferência roda em uma linha própria, então vale mesmo no meio de uma leitura longa.
 */
import { isMainThread, Worker, workerData } from 'node:worker_threads';

const CHECK_INTERVAL_MS = 500;

function serverIsAlive(pid) {
  // No Linux e no macOS, o processo órfão passa a ter outro pai; no Windows, o número continua o mesmo.
  if (process.ppid !== pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

if (isMainThread) {
  new Worker(new URL(import.meta.url), { execArgv: [], workerData: process.ppid }).unref();
} else {
  setInterval(() => { if (!serverIsAlive(workerData)) process.kill(process.pid, 'SIGKILL'); }, CHECK_INTERVAL_MS);
}
