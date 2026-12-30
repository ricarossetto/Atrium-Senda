# Recorrência de compromissos

Status: **CURRENT** (compromissos; tarefas permanecem `FUTURE`)

## Purpose

Registrar séries recorrentes de compromissos da Agenda com escopo de edição explícito, sem inferir prazos e sem duplicar ocorrências no Store.

## Canonical authority

- Motor puro: `js/core/recurrence.js` (regras, expansão, materialização, edição por escopo).
- Consumidor: `js/features/agenda.js` (modal, save, render e mini calendário).
- Testes: `tests/recurrence.test.mjs`, `tests/agenda_recurrence.test.mjs`, `tests/hardening_r41b_recorrencia.test.mjs`, `tests/hardening_r41b_acesso.test.mjs`, `tests/ui_v2_agenda.mjs`.

## Invariants

- O registro mestre guarda `recurrence: { rule, seriesId, startDate }` e, quando nasceu de uma divisão, `splitFrom` com o `id` da série de origem; ocorrências são **virtuais** (`id = seriesId::YYYY-MM-DD`) materializadas na leitura — nunca persistidas em massa.
- Exceções são itens próprios com `recurrence.exceptionOf` + `occurrenceDate`; cancelamento de uma ocorrência é tombstone `skipped: true`, sem apagar o mestre.
- **A exceção é de quem é a série**: herda do mestre o acervo, a dona e a autoria. No servidor, exceção sem escopo de uma série particular é gravada e lida como particular da mesma dona, também a que já estava gravada; quem não é a dona não cria exceção nela. Vale também quando a série só é particular pelo processo, pelo contato ou pela publicação (`applyMonitoringScopes` e `enforceImmutablePrivateScopes`).
- A exceção é identificada pela série e pela data de origem, e não pelo `id`: depois de uma divisão, ela conserva o `id` antigo.
- **Mudança de data**: em `following`, `series` e na edição do compromisso original, a data digitada desloca o início da série pela mesma diferença de dias. O fim por data acompanha, e a quantidade não muda. A ocorrência remarcada fica na data escolhida; a que só mudou de texto acompanha a série.
- **A ocorrência aberta recebe o que foi digitado**: em `following` e `series`, se ela já tinha sido editada sozinha, a exceção continua a mesma e recebe os campos e a data do formulário. As outras ocorrências já editadas conservam o próprio texto e o próprio horário, inclusive em “Toda a série”: a pessoa as alterou de propósito, e quem quer mudá-las abre cada uma.
- **Em `enforced`, só altera a série quem a alcança**: exceção nova de série que não existe ou que a pessoa não vê é recusada (`discardedCollections`), e a exceção que passaria para outra série ou outro dia volta à versão gravada (`restoredRecords`). Sem isso, quem não vê a série cancelaria um dia dela na agenda de todos. A série criada na mesma gravação vale (`mergeVisibleClientState`, `lib/office/access-control.mjs`).
- **A divisão vale inteira ou não vale**, nos dois modos de acesso: “Esta e as seguintes” encerra a série na véspera e cria outra. Se o servidor recusa a nova por qualquer motivo, se a antiga não fica encerrada (a mudança dela foi recusada, ou quem divide perdeu o acesso a ela), ou se a nova tiraria da equipe uma série do escritório ao ligá-la a um processo particular, a nova não entra, a antiga e as ocorrências já editadas voltam à versão gravada (`restoredRecords`), a auditoria não registra a divisão e o formulário avisa. Se um colega já dividiu a série e a tela estava desatualizada, vale a divisão dele, e a segunda é desfeita. O aviso serve a todos esses casos e não diz qual foi: a série mudou ou não aceita os dados (`DISCARDED_SERIES_MESSAGE`, `js/core/client-reconciliation.js`). Divisões seguidas no mesmo envio são desfeitas juntas (`undoIncompleteSplits`, `lib/office/series-split.mjs`). Sem isso, o encerramento gravado sozinho apagaria as ocorrências futuras da agenda de todos, e a série nova gravada sozinha as mostraria em dobro. A série de origem que foi excluída ou deixou de repetir não impede a continuação.
- **Dona da ocorrência editada e da série dividida**: o servidor usa a da série gravada, e não a que a tela informa. Com duas edições no mesmo envio (dividir de novo a série nova, ou editar uma ocorrência dela), ele segue a origem de uma em uma até chegar à série gravada. Se quem gravou não vê essa série, ou se ela é particular, a dona dela não é herdada. Em `enforced`, se quem gravou só veria o registro como dona (por exemplo, ao retirar o processo), ela passa a ser a dona, e a dona da série de origem entra em `followerUserIds` para continuar a vê-lo.
- `changedIds` traz tudo o que precisa ser gravado, inclusive as exceções que passaram para a nova série.
- Editar uma ocorrência exige escopo explícito: `single` (somente a ocorrência), `following` (esta e as seguintes, dividindo a série) ou `series` (toda a série). O formulário só oferece escopo quando a ocorrência pertence a uma série.
- Cada ocorrência é ancorada na data inicial: mensal no dia 31 usa o último dia disponível do mês e volta ao 31 quando existir; `until` e `count` limitam a expansão, com teto de 60 ocorrências por série.
- A Agenda marca a ocorrência como "Série recorrente" e não cria prazo, `fatalDeadline`, tarefa ou intimação a partir da recorrência.
- Tarefas recorrentes permanecem `FUTURE`: conclusão por ocorrência, timesheet e Kanban exigem contrato próprio e não devem ser inferidos a partir deste motor.

## Allowed operations

- Criar compromisso com repetição (diária, semanal, mensal, anual) e editar/encerrar a repetição no mestre ("Não repetir" remove a série a partir do mestre).
- Materializar a série na janela visível (dia selecionado, próximos 120 dias na lista, mês exibido no mini calendário).
- Aplicar patch por escopo preservando histórico de auditoria (`Compromisso atualizado (ocorrência da série)`, `Série de compromissos dividida`, `Série de compromissos atualizada`).

## Forbidden operations

- Persistir ocorrências virtuais no Store, duplicar o mestre ou alterar itens sem escopo declarado.
- Tratar recorrência como prazo judicial, gerar tarefa automática ou sugerir ciência.
- Editar série a partir de ocorrência sem registrar o escopo aplicado.

## Failure semantics

- Escopo inválido, mestre inexistente ou data inválida: nenhuma alteração é aplicada (`ok: false`).
- Divisão "esta e as seguintes" na primeira ocorrência é recusada; a alteração deve ser de série inteira. O formulário continua aberto e diz para escolher “Toda a série”.
- Série inexistente na edição de ocorrência não cria registros.
- Edição que não gravou nada nunca mostra mensagem de sucesso (`refusalMessage`, `js/features/agenda.js`).

## Persistence semantics

- Somente o Store oficial (`state.agenda`) é usado, com `store.upsert` e auditoria; nenhuma migration e nenhum estado paralelo.
- O motor é puro e não lê disco, rede ou estado global.
