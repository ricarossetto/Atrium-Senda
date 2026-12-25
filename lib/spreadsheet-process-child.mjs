/**
 * Lado de dentro do processo que lê uma planilha: recebe uma tarefa, responde e termina.
 * Só é iniciado por `spreadsheet-process.mjs`, sem segredos no ambiente.
 */
import { refuseSpreadsheet } from './spreadsheet-guard.mjs';

// Cada tarefa carrega só o que usa: o processo é aberto a cada planilha e precisa iniciar rápido.
const TASKS = {
  import: async input => ({ ok: true, ...await (await import('./spreadsheet-import.mjs')).parseUploadedSpreadsheet(input) }),
  cnis: async input => (await import('./calc/cnis-planilha.mjs')).parseCnisPlanilha(input)
};

const tooLarge = limit => refuseSpreadsheet(
  `A planilha gera mais de ${Math.floor(limit / 1024 / 1024) || 1} MB de dados para conferência e não foi processada. Divida o conteúdo em arquivos menores e envie de novo.`,
  'SPREADSHEET_TOO_LARGE'
);

function countCharacters(value) {
  if (typeof value === 'string') return value.length;
  if (!value || typeof value !== 'object') return 0;
  let total = 0;
  for (const key in value) total += countCharacters(value[key]);
  return total;
}

/**
 * Bytes da resposta. Um texto guardado uma vez se repete em processos, contatos e tarefas; por isso os
 * caracteres são somados antes de montar o JSON, que poderia não caber na memória.
 */
function encode(result, limit) {
  if (countCharacters(result) > limit) throw tooLarge(limit);
  const body = Buffer.from(JSON.stringify(result));
  if (body.length > limit) throw tooLarge(limit);
  return body;
}

const send = message => new Promise(resolve => process.send(message, resolve));

// Quem encerra este processo é o servidor, ao receber a resposta: se terminasse sozinho, o aviso de
// término poderia chegar antes de uma resposta grande. Sem o servidor, o canal fecha e ele sai.
process.on('disconnect', () => process.exit());
process.on('message', async ({ task, input, responseBytes }) => {
  try {
    await send({ started: true });
    await send({ body: encode(await TASKS[task](input), responseBytes) });
  } catch (error) {
    const { name, message, statusCode, code, zipGuardReason } = error;
    await send({ error: { name, message, statusCode, code, zipGuardReason } });
  }
});
