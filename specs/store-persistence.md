# Store e persistência

Status: **CURRENT**

## Purpose

Manter uma autoridade única de estado com concorrência otimista, migração determinística e escrita recuperável.

## Canonical authority

`js/core/store.js`, `js/core/api.js`, `server.mjs` e `lib/state-migrations.mjs`.

## Invariants

- Um único Store no frontend.
- `revision` e `expectedRevision` protegem contra lost update.
- Schema/dataVersion atuais são validados; schema futuro é rejeitado. Versão corrente: **v13** (leitura tolerante de registros antigos; `migrate12To13`).
- A gravação continua estrita: `POST /api/state` recusa registro fora do formato, e o erro informa a coleção e o identificador. A tolerância vale somente ao abrir ou restaurar dados que já existiam.
- Escritas são serializadas, coalescidas quando previsto e atômicas no backend.

## Allowed operations

- `Store.upsert`, `Store.save` e `Store.flush` pelos contratos existentes.
- Migração forward explícita, com defaults seguros e preservação de campos.

## Forbidden operations

- Segundo Store, persistência paralela, ocultação de 409 ou falso sucesso.
- Migration destrutiva sem backup, validação e teste de restauração.

## State model

Estado oficial versionado, metadados do servidor, revision e estados operacionais de save/sync.

A coleção opcional `calculations` guarda os cálculos salvos do módulo de Cálculos: cada registro exige `id`, `tipo` (`civel`, `trabalhista`, `previdenciario`), `entrada` e `resultado`, com autor e data opcionais. O servidor valida a coleção em `validateAppState` (máximo de 200 registros e 150k caracteres por registro) e a sanitização remove chaves perigosas e compacta a memória mensal de cálculos extensos, sinalizando `memoriaCompactada` sem alterar totais. Ausência da coleção significa lista vazia; nenhum dado legado é movido.

### Abertura de estados de versões anteriores

`lib/legacy-state-normalizer.mjs` ajusta o que versões anteriores aceitavam e a validação atual recusa: textos acima do limite, situação `contato` de lead (vira `novo`), honorários negativos ou escritos como `R$ 1.500,00`, datas de processo legadas em `DD/MM/AAAA` (viram ISO, preservando o original em `legacy<Campo>`) e itens nulos. O valor anterior fica no próprio registro, em `legacy<Campo>`, e cada ajuste consta em `migrationHistory` e na auditoria com coleção e identificador. Registro sem conserto possível sai do estado e vai, cifrado, para `recovery/isolated-records-*.json`. Isso vale para a abertura, para a restauração e para a importação de dados anteriores (`POST /api/state/import-legacy`); as duas últimas informam a quantidade e o arquivo em `isolatedRecords` e `isolatedFile`. A cópia do estado original é feita antes de qualquer ajuste. As regras de validação ficam em `lib/state-record-rules.mjs`, usadas pela abertura e pela gravação.

### Tamanho da gravação feita pela tela

- `POST /api/state` aceita 16 MB por envio (`MAX_CLIENT_STATE_BYTES`). `documents` e `communications` nunca viajam. As publicações também não: a tela envia em `changedIntimations` só as que criou ou alterou, e o servidor recompõe a lista a partir do acervo, com a mesma visibilidade da leitura. Com o mesmo `id` no escritório e no particular, cada alteração vale para a publicação do próprio acervo (`recordKey`), dos dois lados. Publicação ausente nunca é apagada.
- A lista completa em `state.intimations` continua aceita (primeira gravação e clientes antigos), mas não junto com `changedIntimations` (`400`).
- A comparação usa a última versão lida ou gravada pela tela (`intimationsBaseline`), que não avança quando a tela só adota a revisão do servidor.
- Quando o servidor recusa parte de uma coleção (`discardedCollections`), a tela busca a versão gravada (`adoptStateAfterRefusal`, `js/core/store.js`) e reaplica nela o que a pessoa editou enquanto a gravação corria (`rebaseStateAfterSave`, `js/core/state-rebase.js`). O servidor confere de novo na gravação seguinte. Limite: um lançamento novo recusado inteiro e editado nesse intervalo não é mantido.
  - A reaplicação vale para o estado inteiro: todas as listas, `settings` e `configuration`, campo a campo. A leitura pode trazer o que outra pessoa salvou no intervalo; adotar a revisão nova com o resto antigo faria a gravação seguinte desfazer ou apagar o trabalho dela.
  - Se as duas pessoas mudaram a mesma informação para valores diferentes, só as coleções recusadas são trocadas e a revisão continua a da própria gravação. A gravação seguinte recebe `409` e o conflito é informado. Dentro de uma coleção recusada, vale o que está na tela, porque não há como separar a recusa da mudança de outra pessoa.
  - Testes: `tests/hardening_r40i_gravacao.test.mjs` e `tests/hardening_r40j_concorrencia.test.mjs`.
- A partir de 80% do limite, a resposta traz `sizeWarning` e a tela avisa uma vez por sessão. Acima, `413`: a tela mantém as alterações e diz que não foram salvas.

### Dados derivados e diagnóstico

- O runtime (`runtime.json`) é derivado, mas pode ter coletas que ainda não chegaram ao acervo. Recriá-lo (`POST /api/system/rebuild-runtime` e `POST /api/admin/actions/rebuild-runtime`, a mesma função em `lib/runtime-rebuild.mjs`) grava primeiro no acervo as publicações, os processos e os contatos que só estavam nele, refaz as três coleções a partir do acervo e mantém eventos, tarefas e situação das fontes. As duas rotas registram auditoria.
- O número informado e auditado é o de registros que passaram dos dados derivados para o acervo, somadas todas as tentativas. A conta é feita dentro da própria gravação: alteração de outra pessoa, coleta ou outra recriação no mesmo momento não entra nela. Duas recriações ao mesmo tempo nunca contam o mesmo registro.
- A recriação é recusada com o acervo em recuperação (`423`), ilegível (`503`) ou se uma coleta continuar gravando (`409`). O runtime não muda em nenhum desses casos, nem em falha ao consolidar. Se uma tentativa já tinha guardado coletas no acervo, a mensagem e a auditoria (`Dados derivados recriados em parte`) dizem quantas; só sem nenhuma a resposta afirma que nada foi alterado.
- Processo ou contato retirado do acervo pela gravação do estado (`POST /api/state`) sai também do runtime, para a recriação não o trazer de volta. Só sai a cópia do mesmo acervo: excluir o processo particular não retira o processo do escritório com o mesmo número, nem o contrário. Processo com descoberta suprimida em `settings.processDiscoverySuppressions` também não volta para o acervo de onde saiu (`specs/office-teams-access.md`, invariante 10). Limites: não há registro permanente de remoção de contato, então uma coleta nova da mesma fonte o inclui de novo; o mesmo vale para o que foi retirado antes da 3.6.1 e para remoção feita durante a própria recriação ou durante uma sincronização.
- Testes: `tests/hardening_r40b_diagnostico.test.mjs`, `tests/hardening_r40c_recriar.test.mjs` e `tests/hardening_r40d_recriar.test.mjs`.
- O diagnóstico (`lib/system-diagnostic.mjs`) informa a situação e o motivo quando o acervo não abre; as contagens vêm `null`, e a tela mostra “Indisponível”, nunca zero. O motivo não inclui a mensagem técnica do erro, que pode citar trecho do arquivo.
- `stateBytes` e `nearLimit` medem o acervo inteiro para qualquer perfil; as contagens são só do que a pessoa pode ver. A partir de 80%, a tela de diagnóstico mostra `sizeWarning`.
- A última cópia é a de data mais recente entre `backups/` e `migrations/pre-migration/`, pela mesma lista da tela Cópias de segurança. Arquivos de recuperação são contados à parte.
- `GET /api/admin/diagnostic` confere as chaves que o servidor usa (`AUTH_ENCRYPTION_KEY` e `AUTH_SESSION_SECRET`) e o provedor de IA ativo, sem expor valores.

### Formato e vínculo das cópias de segurança

- `atrium-encrypted-backup-v2` é o formato gerado. O identificador do escritório entra nos dados autenticados da cifra (AAD) e no conteúdo (`__backupWorkspaceId`); a cópia só abre no escritório de origem. Como o identificador é sorteado na instalação e fica em `security.json`, a cópia não restaura em instalação nova, mesmo com a mesma `AUTH_ENCRYPTION_KEY`. A recuperação em outro computador exige a pasta de dados inteira e o `.env` (`docs/INSTALLATION.md`). Um fluxo para adotar a cópia em instalação vazia é decisão de produto em aberto e não existe hoje; nenhum texto pode prometê-lo.
- `atrium-encrypted-backup-v1` foi emitido até a versão 3.6.0 sem esse vínculo. Só é aceito em instalação com um único escritório, com reautenticação e `allowLegacyBackup: true`, depois de conferidos checksum e estrutura do estado. Com mais de um escritório, a resposta é 400.
- Uma cópia leva e traz de volta um acervo de até 64 MB (`MAX_STORED_STATE_BYTES`); o corpo da restauração aceita esse tamanho em base64, mais 2 MB de envelope. Acima disso, criar a cópia responde `413` e orienta a guardar a pasta de dados inteira. A partir de 80%, a criação devolve `sizeWarning`, e o diagnóstico mostra `stateBytes`, `stateLimitBytes` e `nearLimit`.
- Com o estado em `RECOVERY_REQUIRED`, criar cópia responde 423, para não gravar um arquivo vazio como se fosse íntegro. Restaurar uma cópia sem registros nessa situação exige `confirmEmptyRestore: true`.
- Antes de sobrescrever, a restauração guarda o acervo atual. Se ele abre, vira cópia cifrada em `backups/safety-snapshot-pre-restore-*`. Se não abre (`FUTURE_SCHEMA_ERROR` ou `RECOVERY_REQUIRED`), o arquivo vai como está para `recovery/app-state-pre-restore-*.json`, e a resposta traz `preservedFile`. Se a cópia falhar, a restauração é cancelada com `503` e nada muda.
- Documentos sem arquivo e arquivos sem documento são conferidos na restauração (`specs/document-management.md`, “Restauração de cópia de segurança”), e o marcador do DJEN recua para a data da cópia (`specs/publication-treatment.md`).
- Senha ou código que não confere responde `403` com `REAUTH_REQUIRED` e a mensagem “A senha ou o código de autenticação não conferem. Nada foi alterado.”, sem dizer qual dos dois está errado. Sem senha nem código, a mensagem pede os dados.
- Criação, restauração e exclusão são registradas na auditoria do escritório.

### Acervo que não abre

- Arquivo do acervo ilegível com o servidor ligado: `GET /api/state` responde `503` com o código `STATE_UNREADABLE`. A tela trata a resposta como `RECOVERY_REQUIRED`, igual ao que acontece depois de reiniciar. Se já havia um acervo aberto na aba, ele não é trocado. Outra falha `5xx` ou a falta de conexão continua como falha de carga, com a opção de repetir.
- Nessa situação, a tela de bloqueio oferece a recuperação a quem pode resolver (`recoverySections`, em `js/features/configuration.js`): o administrador vê o diagnóstico, e o administrador principal vê também as cópias de segurança e a restauração. Nenhuma outra seção nem outra tela abre. O servidor confere a permissão em cada rota, como sempre.
- Restaurar por essa tela segue o fluxo comum: o arquivo ilegível é guardado em `recovery/` antes da troca.
- Testes: `tests/hardening_r41b_telas.test.mjs`.

### Memória e tempo de resposta

O acervo é lido, validado, cifrado e gravado inteiro, no processo que atende as requisições. O pico medido foi de cerca de 0,2 GB com 1 MB, 1 GB com 30 MB e 1,4 a 1,7 GB com 58 MB; nesse último caso, `/api/health` esperou até 3,3 segundos durante a gravação. O requisito fica em `docs/INSTALLATION.md`. Reduzir esses números exige gravar por partes ou em outra thread, o que muda o formato ou a concorrência da persistência e depende de missão própria.

### Cópias guardadas no servidor

`lib/backup-files.mjs` e `lib/http/backup-files-routes.mjs`. Todas as rotas exigem o administrador principal; as que alteram também exigem CSRF, confirmação de senha e `confirm: true`.

- `GET /api/system/backup/files` lista as cópias manuais e preventivas (`backups/`), as feitas antes de importar planilha pelo terminal (`backups/pre-import-*`), as feitas antes de atualização ou com `state-doctor backup` (`migrations/pre-migration/`) e os arquivos de recuperação (`recovery/`). O prazo de guarda vale para todas, menos as de recuperação. Só entram arquivos comuns com nome gerado pelo ATRIUM; `orphan-documents.json` e atalhos ficam de fora. A remoção de contatos duplicados (`scripts/dedupe-contacts.mjs`) guarda uma pasta inteira em `backups/dedupe-*`, com documentos e chaves cifradas: ela não aparece na lista nem entra no prazo, e quem administra o servidor precisa excluí-la à mão.
- `POST …/files/delete` exclui um item. O identificador é comparado com a lista montada na hora, nunca usado como caminho.
- `POST …/files/retention` grava o prazo de guarda em `backup-policy.json`: sem prazo (padrão), 30, 90, 180 ou 365 dias. O prazo vale ao salvar, na partida, a cada 12 horas e depois de criar ou restaurar uma cópia. As três cópias mais recentes ficam, qualquer que seja a idade, e os arquivos de `recovery/` só saem por exclusão manual.
- Quem não é o administrador principal vê na tela só a informação de que não tem acesso (`403`), sem cor de erro e sem “Tentar de novo”. Falha de rede, do servidor ou de sessão continua como erro, com a opção de repetir.
- Gerar e restaurar cópia aparecem só para o administrador principal, o mesmo perfil que as rotas exigem.
- A lista e o prazo aparecem à medida que cada leitura chega. O resultado de cada ação sai em uma linha de aviso fixa, lida pelo leitor de tela, e a falta de conexão tem mensagem própria do ATRIUM.
- Arquivo de prazo ausente ou ilegível vale como guarda sem prazo. Com o acervo em `RECOVERY_REQUIRED` ou `FUTURE_SCHEMA_ERROR`, nada é excluído, e a exclusão manual responde `423`.

## Security boundary

O arquivo de estado é privado e cifrado; ator, role e revision autoritativos vêm do backend.

## Failure semantics

409 exige recarga/resolução; falha de flush permanece visível e impede confirmação de sucesso.

No fluxo de análise operacional, `canonicalRefreshPending` bloqueia o salvamento enquanto a releitura após auditoria não for confirmada. Edições concorrentes (dirty) são preservadas no navegador com a revisão anterior; adotar apenas a revisão da auditoria não resolve o conflito. Recarga comum recusa dirty. Descarte exige confirmação humana explícita vinculada ao fingerprint, revisão e identidade/workspace; mudança antes ou durante a leitura invalida a confirmação. Cancelar/Escape não consulta nem descarta. Falha de rede, envelope inválido, mudança de sessão ou falha de normalização conserva o snapshot e a trava. Somente recarga confirmada substitui o estado pelas informações oficiais: as edições locais aceitas para descarte são perdidas, sem rebase, merge ou recuperação automática. A UI deve permitir conferência antes dessa escolha, e não repetir o plano para corrigir a atualização pendente.

## Persistence semantics

POST persistente usa revision esperada, temp+rename/serialização e resposta com nova revision.

A configuração de agenda externa em `/api/calendar/configure` é uma mutação oficial do backend: valida e lê o feed antes da única gravação do Store, persiste os campos e a auditoria com a revisão esperada e devolve a nova revisão e a URL normalizada. O frontend adota essa resposta sem executar um segundo `save` ou `flush`.

## Relevant tests

`tests/store_module.mjs`, `tests/hardening_r40b_diagnostico.test.mjs`, `tests/hardening_r39_restauracao.test.mjs`, `tests/hardening_r39_acervo_grande.test.mjs`, `tests/hardening_r39b_r2_limites.test.mjs`, `tests/hardening_r39_copias_guardadas.test.mjs`, `tests/hardening_r39_copias_tela.test.mjs`, `tests/hardening_r39b_r2_copias_terminal.test.mjs`, `tests/large_state_persistence.mjs`, `tests/jev-analyzer-frontend.test.mjs`, `tests/ui_v2_operational_analysis.mjs`, `tests/state_migrations.mjs`, `tests/runtime_recovery.mjs`, `tests/backup_restore.mjs`, `tests/hardening_r30_websec_migrations_scripts.test.mjs`, `tests/sync_result_contract.mjs`, `tests/external_calendar_feature.mjs` e `tests/calculation_persistence.mjs`.
