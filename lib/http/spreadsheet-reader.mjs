/** Prazo para a pessoa receber a resposta, contado a partir do fim da leitura. */
export const DELIVERY_LIMITS = Object.freeze({
  // Tempo sem receber nada. Quem recebe devagar, mas recebe, não é interrompido por ele. A conexão só confere
  // se houve avanço ao fim de cada intervalo, então a parada é percebida entre 10 e 20 segundos.
  stalledMs: 10_000,
  // Tempo total: 64 MB em uma conexão de cerca de 2 Mbps.
  totalMs: 300_000
});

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
      // O tempo parado é contado pela conexão, que percebe quando parte de uma escrita grande foi aceita.
      response.setTimeout(stalledMs, giveUp);
      response.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    })
  };
}
