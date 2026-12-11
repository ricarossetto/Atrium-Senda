// Rename atômico com nova tentativa curta para bloqueios transitórios do Windows.
//
// No Windows, `rename` sobre um destino aberto por outro processo (antivírus,
// indexador de busca, backup ou um servidor órfão lendo o arquivo) falha com
// EPERM/EBUSY/EACCES por alguns milissegundos. Repetir com espera curta resolve
// o caso transitório; erros persistentes continuam sendo relançados ao chamador,
// que nunca deve fingir sucesso.
import { rename as fsRename } from 'node:fs/promises';

export const RENAME_RETRY_CODES = Object.freeze(['EPERM', 'EBUSY', 'EACCES']);
export const RENAME_RETRY_DELAYS_MS = Object.freeze([25, 50, 100, 200, 400]);

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function renameWithRetry(source, target, {
  rename = fsRename,
  sleep = defaultSleep,
  delays = RENAME_RETRY_DELAYS_MS,
  retryCodes = RENAME_RETRY_CODES
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(source, target);
    } catch (error) {
      if (!retryCodes.includes(error?.code) || attempt >= delays.length) throw error;
      await sleep(delays[attempt]);
    }
  }
}
