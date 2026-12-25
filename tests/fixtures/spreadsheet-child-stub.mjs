/** Faz o papel do processo que lê a planilha, com os defeitos que um arquivo hostil provocaria. */
const behaviors = {
  loop: () => { for (;;); },
  memory: () => { const kept = []; for (;;) kept.push(Array(10_000).fill(kept.length)); },
  environment: () => process.send({ result: Object.keys(process.env) }),
  wait: ({ ms }) => setTimeout(() => process.send({ result: ms }), ms),
  silent: () => process.exit(1)
};
process.on('disconnect', () => process.exit());
process.on('message', ({ input }) => {
  if (input.behavior === 'silent') return behaviors.silent();
  return process.send({ started: true }, () => behaviors[input.behavior](input));
});
