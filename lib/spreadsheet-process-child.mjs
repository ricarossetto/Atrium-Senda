/**
 * Lado de dentro do processo que lê uma planilha: recebe uma tarefa, responde e termina.
 * Só é iniciado por `spreadsheet-process.mjs`, sem segredos no ambiente.
 */
// Cada tarefa carrega só o que usa: o processo é aberto a cada planilha e precisa iniciar rápido.
const TASKS = {
  import: async input => (await import('./spreadsheet-import.mjs')).parseUploadedSpreadsheet(input),
  cnis: async input => (await import('./calc/cnis-planilha.mjs')).parseCnisPlanilha(input)
};

const send = message => new Promise(resolve => process.send(message, resolve));

// Quem encerra este processo é o servidor, ao receber a resposta: se terminasse sozinho, o aviso de
// término poderia chegar antes de uma resposta grande. Sem o servidor, o canal fecha e ele sai.
process.on('disconnect', () => process.exit());
process.on('message', async ({ task, input }) => {
  try {
    await send({ started: true });
    await send({ result: await TASKS[task](input) });
  } catch (error) {
    const { name, message, statusCode, code, zipGuardReason } = error;
    await send({ error: { name, message, statusCode, code, zipGuardReason } });
  }
});
