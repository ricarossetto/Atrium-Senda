/** De quem é a leitura da planilha e quando desistir dela: a vaga é liberada se a pessoa desconectar. */
export function spreadsheetReader(session, response) {
  const controller = new AbortController();
  if (response.destroyed) controller.abort();
  response.once?.('close', () => { if (!response.writableFinished) controller.abort(); });
  return {
    user: String(session?.id || session?.userId || session?.username || ''),
    office: String(session?.workspaceId || ''),
    signal: controller.signal
  };
}
