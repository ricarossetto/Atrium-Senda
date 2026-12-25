/** Prazo para a pessoa receber a resposta, contado a partir do fim da leitura. */
export const DELIVERY_LIMITS = Object.freeze({
  // Tempo sem nenhum avanço. O servidor não vê cada byte chegar: o sistema guarda alguns megabytes por conexão
  // e só aceita mais depois de entregar cerca de um terço deles (até 1,7 MB, nas medições). Com 10 segundos, quem
  // recebia a 1 Mbps parecia parado. Com 40, quem recebe a partir de uns 350 kbps não é interrompido. A próxima
  // planilha da mesma pessoa aguarda a entrega terminar, sem que isso conte no prazo de espera da fila.
  stalledMs: 40_000,
  // Tempo total: 64 MB em uma conexão de cerca de 2 Mbps.
  totalMs: 300_000
});

/** Partes do prazo de parada: a parada é percebida, no máximo, uma parte depois dele. */
const STALL_CHECKS = 8;

/**
 * Chama `onStalled` depois de `stalledMs` sem avanço. A conexão avisa ao fim de cada parte em que nada foi aceito;
 * quando houve avanço, ela só recomeça a contar, e o aviso seguinte demora mais que uma parte.
 */
function watchStall(response, stalledMs, onStalled) {
  const interval = stalledMs / STALL_CHECKS;
  let quiet = 0;
  let lastAt = 0;
  const check = () => {
    const now = performance.now();
    quiet = now - lastAt < interval * 1.5 ? quiet + 1 : 1;
    lastAt = now;
    if (quiet >= STALL_CHECKS) onStalled();
    else response.setTimeout(interval);
  };
  response.setTimeout(interval, check);
}

/**
 * De quem é a leitura da planilha, quando desistir dela e até quando esperar que a resposta seja recebida.
 * A vaga é liberada se a pessoa desconectar. A resposta não recebida ocupa a memória do servidor, então a
 * conexão parada é encerrada, e a pessoa só tem outra planilha lida depois da entrega.
 */
export function spreadsheetReader(session, response, { stalledMs, totalMs } = DELIVERY_LIMITS) {
  const controller = new AbortController();
  let isClosed = response.destroyed === true;
  if (isClosed) controller.abort();
  response.once?.('close', () => {
    isClosed = true;
    if (!response.writableFinished) controller.abort();
  });
  return {
    user: String(session?.id || session?.userId || session?.username || ''),
    office: String(session?.workspaceId || ''),
    signal: controller.signal,
    /** Inicia o prazo de entrega. Termina quando a resposta foi enviada por inteiro ou a conexão foi encerrada. */
    delivered: () => new Promise(resolve => {
      if (isClosed || !response.once) return resolve();
      const giveUp = () => response.destroy();
      const timer = setTimeout(giveUp, totalMs);
      timer.unref();
      watchStall(response, stalledMs, giveUp);
      response.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    })
  };
}
