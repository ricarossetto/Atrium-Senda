# Escritório, equipes e acesso por processo

Status: **CURRENT com itens FUTURE** — em 3.0.0 o núcleo do modelo está implementado: catálogo de nove papéis e permissões em `lib/office/role-catalog.mjs`; `memberKind` e `permissionOverrides` persistidos por `lib/security.mjs`; resolução de acesso por processo em `lib/office/access-control.mjs`, aplicada em `/api/state`, `POST /api/state`, busca, `/api/documents`, contexto do assistente e eventos; modo `shadow`/`enforced` por workspace; atribuição de equipe e responsáveis com revisão otimista; concessões individuais; offboarding com transferência de carteira e auditoria; escopo privado de OAB com precedência do escritório. Também estão **CURRENT**: as rotas `/api/office/roles`, `GET/PATCH /api/office/monitoring`, `GET/PATCH /api/me/private-monitoring` e `GET /api/office/access-audit` (`lib/http/office-routes.mjs`), a tela de papéis em Configurações > Escritório e a cobertura de teste do offboarding (`tests/office_offboard.test.mjs`, `tests/hardening_r63c_admin_multitenant.test.mjs`). Seguem **FUTURE**: `409 PROCESS_UNASSIGNED` e contadores filtrados no servidor (**Lote C**); relatório consolidado e carteira do sócio na UI (**Lote E**). O núcleo do acesso do financeiro segregado está **CURRENT**: `canAccessFinancialEntry` aplica o mesmo predicado em `filterOfficeState` e `mergeVisibleClientState`, e `canWriteFinancial` (E-1c) exige `finance.write` ou `office.manage` para gravar — sem esse direito, a versão oficial de `officeExpenses`/`financialEntries` prevalece por inteiro no flush. Fora de qualquer lote: `captureOwner`/`lastCaptureAt` não serão persistidos — a auditoria de quem capturou fica no log de auditoria. Não use esta spec para anunciar como pronto o que está marcado FUTURE.

## Atualização 6.53.0 (22/10/2026)

- Termos de monitoramento têm `scope: office|private` e `privateOwnerUserId`; a UI permite escolher o escopo.
- Publicações, processos e contatos capturados pelo DJEN são marcados com o escopo; escritório vence por CNJ e captura privada não duplica/atualiza registro office.
- O filtro privado é aplicado em `/api/state`, busca e documentos mesmo no modo `shadow`; gestor com `read_all` não vê conteúdo privado de outro membro.
- O perfil do escritório tem `privateMonitoring: allowed|disabled`; desativar bloqueia novas capturas privadas e preserva os dados existentes.
- Digest de publicações e andamentos exclui `scope: private`.
- Identidade externa por dono em captura privada (`djen:<id>:private:<dono>`); a captura do escritório marca a cópia privada com `captureSuppressed` e `canonicalPublicationId`/`canonicalProcessId`.
- Marcadores e fila de falhas DJEN separados por escopo (`djen-sync.json` e `djen-sync-private.json`).
- `/api/events`, grupos de tarefas repetidas e funil semanal não somam registros privados nem suprimidos.
- Contadores do dashboard, relatório de produtividade, contexto do assistente e exportação de processo usam a projeção do escritório (`js/core/office-scope.js`); o escopo privado fica fora de contadores, relatórios, exportações e contexto de IA.
- Tratamento de publicação fora do escopo do usuário é recusado pelo servidor com `403`.

## Purpose

Definir o modelo oficial de escritório, membros, papéis, equipes, atribuição processual e monitoramento por OAB para que o ATRIUM deixe de ser um conjunto de dados compartilhados por todos os usuários do workspace e passe a aplicar acesso por responsabilidade, com o backend como autoridade.

## Modelo em duas camadas

O ATRIUM tem **um perfil de escritório** e **perfis de membros**. Não são dois logins, dois tenants ou dois Stores.

| Camada | O que é | Quem configura | O que enxerga |
|---|---|---|---|
| **Perfil do escritório** (`workspace`) | Contêiner oficial do escritório: membros, equipes, OABs do escritório, processos, publicações, tarefas, clientes, agenda, financeiro e configurações | Principal e gestores (`office.manage`) | Todo o acervo `office`; não enxerga conteúdo do escopo privado dos membros |
| **Perfil do membro** (`user`) | Vínculo de uma pessoa com o escritório; pode ser advogado (`memberKind: lawyer`) ou funcionário (`memberKind: staff`) | O próprio membro edita seus dados; gestor define papel, equipe e acesso | Apenas o que lhe foi atribuído, concedido ou o que sua permissão permite |

- O **principal** (`office_principal`) é único e não pode ser removido pelo próprio escritório; pode haver **vários gestores** (`office_manager`) ao mesmo tempo.
- O gestor **administra** o escritório e os membros; não “entra” na sessão do membro, não lê o escopo privado e não pratica ato processual em nome dele.
- O perfil de escritório é a autoridade do acervo compartilhado; o perfil do membro é a autoridade do escopo privado e da própria conta.
- `memberKind` não concede acesso por si: um advogado associado e um funcionário paralegal podem ter o mesmo processo atribuído, mas permissões diferentes. O que decide é `officeRoleId` + permissões + atribuição.

## Leitura honesta do estado atual

| Capacidade | Estado atual | Autoridade |
|---|---|---|
| Isolamento entre escritórios | **CURRENT** — cada usuário pertence a um workspace; dados e arquivos são separados por workspace | `specs/multi-workspace-cloud.md`, `lib/security.mjs`, `lib/workspaces/workspace-identity.mjs` |
| Papéis | **CURRENT** — catálogo de nove papéis em `lib/office/role-catalog.mjs`, que carrega os dados em `officeRoleId`; papéis legados (`master_admin`, `admin`, `collaborator`) mapeados por `legacyRoleToOfficeRole` | `lib/office/role-catalog.mjs`, `lib/security.mjs:670-676,753-777` |
| Permissões `C` | **CURRENT no backend, FUTURE na tela** — `permissionOverrides` é persistido por `PATCH /api/office/members/:id` (`lib/security.mjs`) e aplicado por `resolveOfficePermissions`; falta a UI da matriz de permissões (Lote B) | `lib/office/role-catalog.mjs`, `lib/security.mjs` |
| Cadastro de integrante | **CURRENT** — o administrador cria a conta (usuário, senha inicial, tipo, papel e equipes) em `POST /api/auth/register`; o membro ativa com o código de configuração e o código do autenticador, e a conta fica pendente até a aprovação | `lib/security.mjs`, `js/features/configuration.js`, `js/auth.js` |
| Interface de gestão | **CURRENT, parcial** — Configurações > Equipe > Escritório reúne membros, equipes, atribuição e offboarding; faltam a matriz de permissões `C` e a aba de monitoramento | `js/features/configuration.js`, `js/views/ui-v2/configuration-presenter.js` |
| Responsáveis do processo | **CURRENT como fronteira de segurança** — `responsibleUserIds`, `assignedTeamIds` e `accessGrants` são resolvidos por `canAccessProcess` no servidor | `lib/office/access-control.mjs:65`, `lib/http/process-access-routes.mjs` |
| Filtro “apenas meus itens” | **CURRENT somente visual** — não altera RBAC; quem decide é o servidor | `specs/task-management.md` |
| Equipes | **CURRENT** — nome, descrição e integrantes; atribuir a equipe ao processo concede acesso pelo resolvedor | `lib/security.mjs:232-258`, `/api/office/teams`, `/api/processes/:id/assignment` |
| ACL por processo/publicação/tarefa | **CURRENT** — `canAccessProcess`, `canAccessTask`, `canAccessPublication`, `canAccessContact`, `canAccessAgenda`, `canAccessDocument`, `canAccessFinancialEntry` e `canAccessSearchResult` | `lib/office/access-control.mjs:65-226` |
| Financeiro | **CURRENT** — `canAccessFinancialEntry` aplica a mesma decisão em `filterOfficeState` e `mergeVisibleClientState`: `canManageFinance` (`finance.read`/`finance.write`/`office.manage`) vê todo o financeiro do escopo `office`; escopo privado continua restrito ao dono. Sem ela, o lançamento segue o processo vinculado por `canAccessProcess` e, sem vínculo, o autor (`createdByUserId`, carimbado pelo servidor). Gravar exige `canWriteFinancial` (`finance.write`/`office.manage`): sem esse direito, o flush mantém a versão oficial das duas coleções. Campos aditivos opcionais em `officeExpenses[]`/`financialEntries[]`: `processId` (`string \| null`) e `createdByUserId` (`string \| null`); ausência vale `null` e não exige migração | `lib/office/access-control.mjs`, `lib/office/finance-entry-scope.mjs` |
| Perfil privado por OAB | **CURRENT** — termos com `scope: private` e `privateOwnerUserId`, captura separada, `privateMonitoring: allowed|disabled` e deduplicação com precedência do escritório | `lib/office/monitoring-scope.mjs`, `collector/adapters/djen.mjs:206-363`, `js/core/office-scope.js` |
| Offboarding | **CURRENT** — transfere processos e tarefas, protege principal e último gestor, desativa preservando autoria e registra auditoria | `lib/http/office-routes.mjs:55-99` |

O que ainda falta é pontual e está listado abaixo na seção “Pendências por lote”, não no modelo em si.

### Onde configurar hoje (3.0.0)

1. Entre como membro com `office.manage` (principal ou gestor).
2. Abra **Configurações**.
3. No grupo **Equipe**, selecione **Escritório**.
4. O painel mostra membros, equipes e o modo de acesso. O cadastro de membro mostra o QR do autenticador, o segredo manual e o código de configuração para o membro ativar a conta.
5. A ficha do membro permite editar tipo e papel, desligar com transferência de carteira. A atribuição de processo fica no inspetor do processo, cartão **Equipe e acesso**.
6. Ainda **não** existem nessa tela: edição de permissões individuais `C`, aba de monitoramento por OAB e consulta de auditoria de acesso. Essas ações estão nos lotes B, D e seguem sem implementação.

O guia operacional curto, com o que já funciona e o que ainda não funciona, está em `docs/office/GUIA_CONFIGURACAO_ESCRITORIO.md`.

### Jornada alvo do gestor

1. Confirmar o perfil do escritório, principal e gestores.
2. Configurar a(s) OAB(s) do escritório.
3. Cadastrar advogados e funcionários, definindo `memberKind`, papel e equipes iniciais, e aprovar as contas ativadas.
4. Criar equipes por área e revisar seus membros.
5. Para cada processo novo, manual ou automático, definir equipe principal, advogados responsáveis e, se necessário, pessoa extra com acesso.
6. Confirmar a atribuição; sem ela, o processo fica na fila do gestor e não aparece para associados/contratados.
7. Revisar a matriz de acesso e ativar o modo `enforced` quando a cobertura estiver comprovada.

O gestor não precisa repetir a atribuição em toda captura: a atribuição existente é preservada. Uma captura nova de processo não atribuído entra na fila, nunca “chuta” responsável por nome, OAB ou área.

## Decisões confirmadas pelo operador (2026-10-20)

- O gestor **não vê conteúdo** do escopo privado; vê apenas existência e contagens agregadas.
- Sócio **não vê financeiro por padrão**; recebe `finance.read`/`finance.write` por concessão explícita do gestor.
- Associado e contratado **podem criar processo sem autorização prévia**; a criação não depende de aprovação. O criador fica como responsável provisório e o gestor confirma ou altera a atribuição depois.


## Implementado em 6.47.0 (histórico)

A seção abaixo registra a entrega original e permanece válida; o estado consolidado é o da tabela acima.

### Cadastro de membro (substituindo o convite por e-mail)

- O administrador cria a conta em `POST /api/auth/register` (usuário, senha inicial, tipo, papel e equipes); a resposta devolve `setupToken`, QR e segredo manual do TOTP.
- O membro ativa a conta na tela de login (Ativar conta) com o código de configuração e o código de 6 dígitos do autenticador (`POST /api/auth/register/verify`). A conta nasce `pending_approval` e só entra após a aprovação no painel de membros.
- O cadastro direto substitui os antigos convites por e-mail (`TEAM_INVITE`) e por link (`/login#invite=`), retirados da edição aberta: o escritório é local e os membros se cadastam no próprio computador.

### Envolvidos em tarefas e publicações

- Tarefas e publicações exibem um bloco compacto com avatares, primeiros nomes e, quando houver correspondência, a equipe do escritório separada por um divisor.
- Tarefa usa `assigneeUserId`, `followerUserIds` e o responsável textual como fallback; publicação prioriza `responsibleUserIds` do processo vinculado e, sem eles, os advogados da própria publicação, com vínculo por OAB.
- A equipe é derivada da maior correspondência entre os membros identificados e `memberIds` das equipes; é **informativa** e não concede acesso.
- O bloco é somente leitura: não altera responsável, tratamento, prazo, ciência ou ACL.
- A mesma identificação aparece na Gestão de tarefas, na Área de trabalho (lista de tarefas) e na lista de Publicações.

### Papéis, membros e atribuição (6.48.0)

- `lib/office/role-catalog.mjs` define nove papéis, `memberKind` compatível e o catálogo de permissões; `security.json` carrega os dados de `officeRoleId`, `memberKind`, `permissionOverrides` e `isPrincipal` sem quebrar usuários legados.
- O painel Escritório permite editar tipo e papel do membro, convidar com tipo/papel/equipe inicial e ativar/desativar o modo `enforced`.
- `PATCH /api/office/members/:id` exige `members.manage`; só o principal nomeia gestores e o último gestor ativo não pode ser rebaixado. O titular (`office_principal`) não pode ser desativado, removido nem rebaixado: qualquer `status` diferente de `active` e qualquer papel diferente de `office_principal` são recusados com **409**. A transferência de titularidade ainda não existe no produto.
- `PATCH /api/processes/:id/assignment` exige `processes.assign`/`office.manage`, valida equipes e membros ativos, atualiza `assignedTeamIds`, `responsibleUserIds`, `responsible` (sincronizado com os nomes da lista oficial), `assignmentStatus` e auditoria com revisão otimista. No flush ordinário (`POST /api/state`), a lista oficial de responsáveis — inclusive vazia, quando há vínculo de atribuição — prevalece sobre o texto legado; processo legado sem vínculo oficial mantém `responsible` como fallback na carteira quando o nome não é reconhecido; `responsible` vazio sem vínculo oficial materializa `responsibleUserIds: []`.
- O inspetor do processo ganhou o cartão **Equipe e acesso** com equipes, advogados responsáveis e explicação do escopo.
- `GET /api/state` filtra processos, tarefas, publicações/comunicações, contatos, agenda, documentos, leads e financeiro quando o modo é `enforced`; `POST /api/state` preserva registros ocultos e campos de atribuição. Busca e `/api/documents` também filtram.
- O padrão de migração é `shadow`: nada é escondido até o gestor confirmar o relatório de cobertura. A ativação é explícita e reversível.

## Definições

- **Perfil do escritório** (também “conta do escritório”): o workspace/tenant. Não é um segundo login. É o contêiner oficial de membros, equipes, processos, publicações, tarefas, clientes, financeiro e configurações.
- **Perfil do membro**: o usuário autenticado dentro do escritório. Todo membro pertence a exatamente um escritório.
- **Tipo de membro** (`memberKind`): `lawyer` (advogado, com OAB própria) ou `staff` (funcionário/apoio, sem OAB profissional). O tipo orienta a ficha e os defaults, mas não substitui papel, permissão ou atribuição.
- **Papel**: modelo de permissões (`office_manager`, `partner`, `associate`, `contractor`, `paralegal`, `intern`, `finance`, `operations`).
- **Permissão**: capacidade nomeada e verificada no backend (`processes.read_all`, `finance.write`, etc.).
- **Equipe**: agrupamento nomeado de membros, com descrição opcional. Equipe não é papel e não concede permissão administrativa por si só. O modelo persistido hoje é `{ id, workspaceId, name, description, memberIds }` (`lib/security.mjs:232-258`, `publicTeam` em `:2129-2138`): **área e líder não existem como campo**; a descrição faz esse papel. Atribuir a equipe ao processo é o que concede acesso.
- **Atribuição processual**: vínculo explícito entre processo e equipe(s), responsável(is) e concessões individuais.
- **Escopo**: `office` (dados do escritório) ou `private` (dados pessoais do membro, fora da operação do escritório).
- **Gestor**: membro com `office.manage`. Pode haver mais de um; o principal (`office_principal`) é único.

## Princípios invariantes

1. **Um escritório por workspace e um workspace por membro.** Não há compartilhamento entre escritórios.
2. **O escritório é um pool compartilhado governado por gestores**, não um login onipotente. “Acesso total do escritório” é uma permissão explícita, não o padrão.
3. **O processo é a fronteira principal de acesso.** Tarefas, publicações, atendimentos, agenda, documentos e comunicações herdam o acesso do processo quando vinculados a ele.
4. **Atribuição é explícita e auditada.** Nenhum processo novo, manual ou automático, ganha responsável por adivinhação. Processo sem atribuição fica na fila de gestão.
5. **Equipe é um pacote de acesso.** Atribuir uma equipe concede acesso aos membros ativos daquela equipe; remover a equipe revoga o acesso na próxima requisição.
6. **Permissão administrativa não implica acesso jurídico.** `office.manage` governa pessoas e configuração; `processes.read_all` e `finance.read` são permissões separadas.
7. **O escopo privado é pessoal.** O gestor vê que o membro possui monitoramento privado e contagens agregadas, mas não vê conteúdo, CNJ, partes, textos ou clientes do escopo privado. Compartilhar um processo privado com o escritório é ação explícita do dono.
8. **Backend é a autoridade.** Filtro de tela, “meus itens” e seleção de responsável no frontend nunca substituem a verificação do servidor.
9. **Compatibilidade não é permissão.** Papéis legados (`master_admin`, `admin`, `collaborator`) continuam aceitos durante a migração, mas o novo contrato usa `officeRoleId` + permissões. O papel legado é sempre derivado do papel do escritório (`officeRoleToLegacyRole`): quem tem `office.manage` recebe `admin` no cadastro, no convite e na edição do membro. Contas de gestor gravadas como `collaborator` por versões anteriores são corrigidas na carga, de forma idempotente e sem rebaixar ninguém.
10. **Nenhuma mudança neste modelo cria prazo, ciência, tratamento automático ou ato processual.** As regras de `specs/human-deadline-policy.md` e `specs/publication-treatment.md` permanecem intactas.

## Papéis e permissões

### Papéis de fábrica

| Papel | Uso | Padrão |
|---|---|---|
| `office_principal` | Titular/controlador do escritório; único; não pode ser removido por outro gestor | todas as permissões, incluindo transferir principal e nomear gestores |
| `office_manager` | Gestor do escritório; pode haver vários | todas as permissões do escritório, exceto as privativas do principal |
| `partner` | Sócio | trabalho nos processos atribuídos/equipes; `processes.read_all` e `finance.read` configuráveis |
| `associate` | Advogado associado | processos/equipes atribuídos; sem financeiro e sem administração por padrão |
| `contractor` | Advogado contratado | apenas processos atribuídos; sem financeiro e sem administração |
| `paralegal` | Funcionário/apoio | tarefas e leitura dos processos atribuídos; tratamento de publicação configurável; sem financeiro |
| `intern` | Estagiário | leitura e tarefas dos processos atribuídos; sem tratamento por padrão |
| `finance` | Financeiro | `finance.read`/`finance.write`; referências mínimas de cliente/processo; sem conteúdo jurídico completo |
| `operations` | Administrativo/operações | configurações e integrações, membros e auditoria conforme delegação; sem conteúdo jurídico ou financeiro por padrão |

`office_principal` e `office_manager` não são a mesma coisa que o `PLATFORM_SUPER_ADMIN` do control plane. O operador da plataforma continua sem acesso a conteúdo jurídico.

Relação com `memberKind`:

- `lawyer`: papéis típicos `partner`, `associate` e `contractor`; pode receber `office_manager`/`office_principal`.
- `staff`: papéis típicos `paralegal`, `intern`, `finance` e `operations`; não recebe OAB profissional nem aparece como advogado responsável de processo.
- Um `staff` pode ser gestor administrativo se tiver `office.manage`, mas continua sem acesso jurídico automático; um `lawyer` associado continua sem financeiro por padrão.
- A interface não deve oferecer papel incompatível com o tipo sem confirmação explícita e justificativa auditada.

### Catálogo inicial de permissões

| Permissão | Efeito |
|---|---|
| `office.manage` | gerir perfil do escritório, membros, papéis e equipes |
| `office.principal` | transferir principal, nomear/remover gestores, última palavra em conflito de gestão |
| `members.manage` | cadastrar, alterar papel, equipes, status e offboarding |
| `roles.manage` | criar/editar papéis e concessões dentro do catálogo |
| `teams.manage` | criar/editar/desativar equipes e membros |
| `processes.read_all` | ler todos os processos do escritório |
| `processes.create` | cadastrar processo; criador fica como responsável provisório até confirmação do gestor |
| `processes.assign` | atribuir equipe, responsáveis e concessões |
| `processes.archive` | arquivar/desarquivar processo |
| `publications.read_all` | ler todas as publicações do escritório |
| `publications.treat` | iniciar análise, tratar ou descartar publicação acessível |
| `tasks.read_all` | ler todas as tarefas do escritório |
| `tasks.assign` | atribuir/reatribuir tarefas |
| `clients.read_all` | ler todos os clientes/contatos do escritório |
| `crm.read_all` | ler todos os atendimentos/leads do escritório |
| `agenda.read_all` | ler toda a agenda do escritório |
| `documents.read_all` | ler todos os documentos do escritório |
| `finance.read` | ler o financeiro do escritório |
| `finance.write` | criar/editar lançamentos financeiros |
| `reports.read_all` | ler relatórios consolidados do escritório |
| `audit.read` | ler a auditoria de acesso e mudanças |
| `integrations.manage` | gerir integrações e cofres |
| `settings.manage` | gerir configurações gerais |
| `ai.use` | usar recursos assistivos dentro do escopo permitido |
| `private_monitoring.self` | habilitar o próprio escopo privado de OAB |

`S` = sim por padrão; `C` = configurável pelo gestor; `N` = não por padrão.

| Permissão | Principal | Gestor | Sócio | Associado | Contratado | Apoio | Estagiário | Financeiro | Operações |
|---|---|---|---|---|---|---|---|---|---|
| `office.manage` | S | S | N | N | N | N | N | N | C |
| `office.principal` | S | N | N | N | N | N | N | N | N |
| `members.invite` | S | S | N | N | N | N | N | N | C |
| `members.manage` | S | S | N | N | N | N | N | N | C |
| `roles.manage` | S | S | N | N | N | N | N | N | N |
| `teams.manage` | S | S | C | N | N | N | N | N | N |
| `processes.read_all` | S | S | C | N | N | N | N | N | N |
| `processes.create` | S | S | S | S | S | N | N | N | N |
| `processes.assign` | S | S | C | N | N | N | N | N | N |
| `publications.read_all` | S | S | C | N | N | N | N | N | N |
| `publications.treat` | S | S | S | S | S | C | N | N | N |
| `tasks.assign` | S | S | S | C | N | N | N | N | N |
| `clients.read_all` | S | S | C | N | N | N | N | S | N |
| `crm.read_all` | S | S | C | C | N | N | N | N | N |
| `finance.read` | S | S | C | N | N | N | N | S | N |
| `finance.write` | S | S | C | N | N | N | N | S | N |
| `audit.read` | S | S | C | N | N | N | N | N | S |
| `integrations.manage` | S | S | N | N | N | N | N | N | C |
| `settings.manage` | S | S | N | N | N | N | N | N | S |
| `ai.use` | S | S | S | S | S | S | N | N | N |
| `private_monitoring.self` | S | S | S | S | S | C | C | N | N |

Esta matriz reproduz o `defaultPermissions` de `lib/office/role-catalog.mjs:33-97`: `S` aparece onde a permissão está no padrão do papel; `C` marca o que o papel não recebe por padrão e pode receber por concessão; `N` é o que não se aplica.

`processes.archive`, `tasks.read_all`, `agenda.read_all`, `documents.read_all` e `reports.read_all` não entram no padrão de nenhum papel além de principal e gestor; ficam disponíveis apenas por concessão explícita (`permissionOverrides`).

Permissões `C` são ajustáveis pelo gestor, mas **ainda não pela tela**. O backend já aceita a lista em `PATCH /api/office/members/:id`: `updateOfficeMember` (`lib/security.mjs:753-777`) grava `permissionOverrides` filtrado por `OFFICE_PERMISSIONS`, e `resolveOfficePermissions` aplica o resultado. A ficha do membro hoje edita apenas tipo e papel; a matriz de permissões `C` é o Lote B. Toda alteração de membro entra na auditoria como atualização de membro. Nenhum papel pode receber permissão fora do catálogo.

### Configurações do escritório no envio do navegador

O navegador envia o estado inteiro em `POST /api/state`. O servidor confere `configuration` seção por seção contra a versão oficial (`lib/office/configuration-guard.mjs`):

| Quem | O que pode alterar |
|---|---|
| titular, `admin`, `master_admin`, `office.manage` ou `settings.manage` | todas as seções |
| `integrations.manage` | `integrations`, além de incluir modelo de tarefa |
| demais papéis | somente incluir modelo em `taskDefinitions` (`specs/task-management.md`) |
| secretaria | nenhuma seção |

Seção alterada, omitida ou criada por quem não a administra mantém a versão oficial, sai da auditoria e volta como `configuration` em `discardedCollections`. O preenchimento automático que o próprio navegador faz ao abrir (seção ausente ou integração de fábrica nova) não é gravado nem tratado como recusa.

A tela de Configurações espelha essa tabela (`configurationAccess` em `js/features/configuration.js`): quem não administra a seção vê os itens com a indicação "somente consulta", sem editar, excluir, alternar situação ou incluir, salvo "Novo tipo de tarefa". Para quem administra, "Excluir" pede confirmação na própria linha ("Confirmar exclusão" ou "Cancelar"). O foco vai para "Cancelar", a confirmação só vale 700 ms depois do pedido, tecla segurada não aciona os botões e, até 440 px, a pergunta ocupa o lugar do "Excluir": toque duplo, clique repetido ou Enter segurado não excluem. O nome do item continua inteiro à vista enquanto a pergunta está aberta: ele quebra em mais linhas, de 441 a 1240 px a pergunta e os dois botões descem juntos para a linha de baixo (a pergunta usa a largura que sobra e quebra dentro dela), e a tela rola até eles quando preciso. Depois da exclusão, a lista ignora cliques até as linhas novas aparecerem na tela e por mais 700 ms: a linha seguinte sobe, e o segundo clique de um clique duplo mudaria a situação dela ou abriria a sua edição. O mesmo vale quando a exclusão falha e o item volta, depois de "Cancelar" (a linha encolhe e as de baixo sobem; passada a espera, "Excluir" do mesmo item volta a responder), e para o segundo clique em "Excluir" que cai fora da pergunta. Nas duas esperas conta o instante em que o clique foi dado (`event.timeStamp`), não o instante em que foi tratado: com a página lenta, ele pode ficar na fila por mais de 700 ms. Trocar de seção ou a lista mudar cancela o pedido. A decisão continua sendo do servidor.

### Quem aciona o Certificado A1

Secretaria e estágio sem `office.manage` recebem `403` em `enrich-single` e nas rotas de `download-autos` que usam o Certificado A1 do escritório. Os demais papéis continuam limitados aos processos que enxergam.

## Atribuição processual

### Campos oficiais

O processo continua no Store oficial. Os campos abaixo são **aditivos** aos atuais:

- `scope`: `office` (padrão) ou `private`.
- `privateOwnerUserId`: obrigatório quando `scope = private`; ausente no escritório.
- `responsibleUserIds`: já existe; continua sendo a lista de responsáveis explícitos, teto 10.
- `assignedTeamIds`: equipes responsáveis, na ordem de prioridade; a primeira é a principal.
- `accessGrants`: concessões individuais `{ userId, reason, grantedBy, grantedAt, expiresAt? }`.
- `assignmentStatus`: `unassigned`, `provisional` ou `assigned`.
- `canonicalProcessId`: usado apenas em registro privado que foi superado por um processo do escritório.
- `captureOwner`: `office` ou `private:<userId>`; descreveria quem atualiza o processo nas capturas. **Não será persistido** — decisão de arquitetura registrada abaixo. Existe apenas como variável local `captureOwnerUserId` em `collector/adapters/djen.mjs:206`; o campo persistido é `privateOwnerUserId`.
- `lastCaptureAt`: data/hora da última captura que tocou o registro. **Não existe e não será criado**; a data disponível é a do registro e a da última versão no app-state.

Por que `captureOwner` não vira campo persistido: auditar "quem capturou" é responsabilidade do log de auditoria, não do registro do processo. O acesso já se resolve com `privateOwnerUserId` no escopo privado e com `scope: office` no escritório. Guardar o autor da captura no processo duplicaria a auditoria e criaria um campo que envelhece com a última captura. O Lote C **não** cria esse campo.

`responsibleUserIds` e `assignedTeamIds` são metadados de atribuição, não a única checagem. O servidor resolve o acesso por uma função única, coberta por testes.

### Resolução de acesso

```
canAccessProcess(user, process):
  se process.workspaceId != user.workspaceId: negar
  se user tem office.manage ou processes.read_all: permitir
  se process.scope = private: permitir somente se privateOwnerUserId = user.id
  se user.id está em responsibleUserIds: permitir
  se user pertence a alguma assignedTeamIds ativa: permitir
  se há accessGrants ativo para user.id: permitir
  negar
```

- `canAccessTask`: tarefa acessível se o processo vinculado for acessível **e** o usuário for `assigneeUserId`, `followerUserIds`, responsável do processo ou tiver `tasks.read_all`. Atribuir tarefa a quem não tem acesso ao processo exige `tasks.assign` + concessão explícita; sem isso, a atribuição é recusada.
- `canAccessPublication`: publicação acessível se o processo vinculado for acessível; publicação sem processo só é visível para gestores/`publications.read_all` e para a fila de triagem.
- `canAccessContact`: contato acessível se vinculado a processo acessível, se for lead de propriedade do usuário ou se o usuário tiver `clients.read_all`/`crm.read_all`.
- `canAccessAgenda`: evento acessível se vinculado a processo acessível, se for do próprio usuário ou se tiver `agenda.read_all`.
- `canAccessDocument`: documento acessível se vinculado a processo/contato acessível ou se tiver `documents.read_all`.
- `canManageFinance` governa **leitura**: `finance.read`, `finance.write` ou `office.manage`. Acesso ao processo **não** concede financeiro. Complementa-o `canAccessFinancialEntry`, que aplica o mesmo predicado em `filterOfficeState` e `mergeVisibleClientState`.
- `canWriteFinancial` governa **gravação** de `officeExpenses`/`financialEntries`: exige `finance.write` ou `office.manage`. `finance.read` sozinho não grava. Sem esse direito, o merge do flush (`mergeVisibleClientState`) e `saveClientAppState` mantêm a versão oficial das duas coleções por inteiro — ler não é gravar. A assimetria "quem grava também lê" é intencional: não faz sentido gravar o que não se pode ver.
- **Papel próprio sem escrita.** Em `shadow` e `enforced`, inclusive no primeiro `POST /api/state`, o servidor preserva processos, tarefas, contatos, agenda, publicações, comunicações, documentos, leads e cálculos quando o papel próprio não tem nenhuma destas permissões operacionais — `office.manage`, `office.principal`, `processes.create`, `processes.assign`, `processes.archive`, `publications.treat`, `tasks.assign` ou `finance.write`. Consulta, IA, monitoramento pessoal e gestão de configurações ou de membros não concedem, por si sós, escrita nesse acervo. Permanecem as regras específicas de termos e financeiro, dos administradores e dos papéis de fábrica. A resposta 200 informa as coleções recusadas em `discardedCollections` e identifica edições ou exclusões revertidas em `restoredRecords`, considerando apenas o que a sessão podia ver. A leitura permanece disponível. Cobertura em `tests/hardening_r78b_readonly_role.test.mjs`.
- `search` e contadores aplicam o mesmo filtro antes de retornar. Não basta esconder no frontend.
- Notificações e boletins usam a mesma audiência. Evento sem processo/responsável vai para gestores e para quem tem `processes.assign`, **não** para todos os membros. Isso substitui o fallback atual de “sem vínculo, todos recebem”.

### Processo novo

- Processo capturado automaticamente: entra como `scope: office`, `assignmentStatus: unassigned`; fica visível para gestores e para `processes.assign`. Não aparece para associados/contratados até atribuição.
- Processo manual criado por membro com `processes.create`: **não exige autorização prévia**; o criador vira responsável provisório (`assignmentStatus: provisional`) e o gestor confirma ou troca a equipe/responsáveis depois. Se o criador não puder ser responsável, o processo nasce `unassigned`.
- Processo já existente: a atribuição é preservada; nova captura não troca responsáveis.
- Processo privado: não entra na fila do escritório e não é contado nos painéis do escritório, exceto em contagem agregada de “monitoramento privado ativo”, sem conteúdo.

### Gravação da tela em `enforced`

- **Quem decide é a versão gravada.** Se a pessoa via o registro, a edição dela vale, mesmo que tire o próprio acesso: delegar uma tarefa avulsa, deixar de seguir, retirar o processo ou passar a responsabilidade. O registro continua no acervo, e a tela informa que ele não aparece mais para ela (`releasedRecords`). Só a ausência do registro no envio conta como exclusão (`mergeVisibleClientState` e `restoreRecordsUnseenByClient`, `lib/office/access-control.mjs`).
- **Exceção: vínculo com processo ou contato que a pessoa não acessa.** Se a edição tira o acesso dela e liga o registro a um processo do escritório ou particular que ela não vê, a versão gravada volta inteira. O mesmo vale ao dar a um processo o número ou o identificador de outro processo do escritório que ela não vê. Nos dois modos, quem aponta para o particular de outra pessoa recebe a mesma resposta.
- **Vale também para publicação.** Quem acessa a publicação pelo processo pode retirar ou trocar esse vínculo na gravação da tela, como em tarefa e compromisso: ela continua no acervo, sai da lista de quem editou e volta em `releasedRecords`. Ligá-la a um processo que a pessoa não acessa continua recusado. Excluir publicação pela gravação da tela não é possível, e tratamento, prazo e ciência seguem as regras próprias de cada um.
- **Ocorrência de série recorrente.** Ela só entra se a série existir e a pessoa puder acessá-la, mesmo sem processo nem contato. A regra está em `specs/recurrence.md`.
- **A recusa sempre aparece.** A coleção volta em `discardedCollections`, o registro volta em `restoredRecords`, o evento sai da auditoria e o formulário continua aberto com o que foi digitado. O aviso é neutro: não cita o processo nem diz que existe um particular.
- **Resumo financeiro do processo.** Em `enforced`, quem tem o financeiro e não acompanha o processo recebe só identificação, honorários e requisição, com a marca `financeSummary`. A marca existe apenas na leitura: o servidor a retira de tudo o que é gravado. O formulário mostra só honorários e requisição; se o perfil ou a edição não os grava, é consulta, sem botão de salvar. O painel de detalhes mostra "Resumo financeiro" no lugar da visibilidade, igual para processo público e sigiloso: este perfil não recebe a marca de sigilo, e "Consulta pública" seria uma afirmação sem base. Se a tela enviar outros campos, eles ficam como estavam: o processo volta em `restoredRecords` quando nada foi gravado, ou em `partialRecords` quando só os dados financeiros foram, e a mensagem diz isso. Datas carimbadas pela tela e valores vazios não contam como alteração. Testes: `tests/hardening_r41l_revisao41k.test.mjs` e `tests/hardening_r41n_telas.test.mjs`.
- **Quem cadastra continua vendo.** Processo novo recebe o responsável provisório antes da conferência de acesso. Contato, atendimento e compromisso novos sem processo, papel ou responsável que já dê acesso recebem `ownerUserId` de quem cadastrou. O campo é do servidor: a tela não o altera nem põe outra pessoa como dona de um registro novo, e ele não torna o registro particular. A continuação de uma série de compromissos segue a dona da série (`specs/recurrence.md`). Em `shadow`, ele não é gravado.
- **Processo e registros no mesmo envio.** Os processos e contatos novos aceitos entram na conferência dos registros que vêm com eles, como em uma planilha. Com número repetido, vale o processo que já estava gravado.
- **Financeiro.** Lançamento que passaria a apontar para o particular de outra pessoa volta à versão gravada, com aviso.
- **Exclusão e edição ao mesmo tempo.** Se outra pessoa excluiu o registro enquanto ele era editado, a exclusão prevalece, sem aviso a quem editava.
- **Limite declarado: a orientação do aviso.** O texto da recusa pede para falar com quem administra, e aparece igual para quem administra. Dizer mais a essa pessoa pode revelar que existe um particular de outra, então a redação depende de decisão de produto.
- **Limite declarado: nome do cliente no título.** Ao retirar do título o nome de um cliente particular, palavras que também são sobrenome contam como título (`lib/office/title-client.mjs`): com a cliente “Ana Lima”, “Ana Lima Moral Garcia” vira “Moral Garcia”. Tirá-las da lista deixaria o nome do particular visível em “Ana Lima dano moral”.
- **Decisão de produto pendente: quem pode excluir e atribuir.** `tasks.assign` e `processes.archive` estão no catálogo, mas nenhum código os consulta: em `enforced`, quem acessa um registro (e não é papel somente leitura, ver acima) pode excluí-lo e trocar o responsável. Em `shadow`, não bloquear é a regra. Até haver decisão, nada muda.
- Testes: `tests/hardening_r41b_acesso.test.mjs`.

## Conclusão de tarefa e notificações

Regra de produto:

- Ao concluir uma tarefa, ela sai da **fila ativa** de todos (lista de abertas, contadores de abertas e coluna de andamento), mas **não é apagada**. Permanece no histórico/“Concluídas” para quem tem acesso ao processo e para a auditoria.
- A transição é autoritativa no backend, com ator da sessão; `completedBy` não pode ser a única prova de autoria. Reabrir e concluir de novo gera um novo evento de conclusão.
- **Notificação no sistema:** os envolvidos recebem uma notificação imediata e durável no central de notificações, com link para a tarefa concluída. “Envolvidos” é a união de:
  - `assigneeUserId`;
  - `followerUserIds`;
  - `responsibleUserIds` do processo vinculado;
  - membros ativos das equipes atribuídas ao processo;
  - criador da tarefa, quando distinto.
  - Sem nenhum envolvido resolvido, a notificação vai para gestores/`tasks.assign`, nunca para o escritório inteiro.
- **E-mail:** um único e-mail consolidado por destinatário, às **19h BRT**, com todas as conclusões do recorte desde o último digest. É **separado do resumo/boletim** de publicações; não entra no boletim das 20h. Sem conclusões no recorte, não há e-mail. A falha de entrega é registrada e não vira sucesso presumido.
- O e-mail contém apenas: título da tarefa, quem concluiu, data/hora, processo/cliente quando acessíveis e link. Não contém texto judicial completo, anexo, prazo inferido ou instrução de ato.
- A notificação e o e-mail respeitam o acesso do destinatário; trocar responsável/equipe depois da conclusão não reenvia o evento para quem perdeu acesso.
- Isso não altera prazo, `fatalDeadline`, tratamento de publicação, ciência judicial ou tarefa de conferência.

Implementação 6.45.3:

- O flush do cliente detecta a transição para `concluida`, o backend grava `completedBy` com o ator da sessão e emite `TASK_COMPLETED`.
- A central consulta `/api/notifications/inbox` e o digest das 19h é enfileirado pelo scheduler de notificações.
- O evento não entra no boletim das 20h e não altera prazo, tratamento ou ciência.
- A fila ativa esconde a tarefa concluída para todos; o histórico continua disponível para quem tem acesso.

## Cadastro e ciclo de vida do membro

### Cadastro de membro

- O administrador cria a conta com usuário, nome, e-mail, senha inicial, tipo, papel e equipe(s) inicial(is) em `POST /api/auth/register` (CSRF + admin; o papel e a permissão concedidos não podem exceder os do ator).
- A resposta mostra QR code, segredo manual do TOTP e código de configuração (válido por 10 minutos); o administrador entrega esses dados ao membro.
- O membro ativa a conta na tela de login (**Ativar conta**) com o código de configuração e o código de 6 dígitos do autenticador (`POST /api/auth/register/verify`, uso único, com limite de tentativas).
- A conta nasce `pending_approval`; o administrador aprova no painel de membros (`POST /api/auth/users/manage`). A aprovação é passo obrigatório — ativação sem aprovação não concede acesso.
- Substitui os antigos convites por e-mail e por link, que ficavam reservados ao produto hospedado (colaboração multi-máquina).

### Ciclo de vida

- Desativar membro: bloqueia login, preserva autoria histórica, retira de equipes ativas e mantém registros.
- Remover membro: exige `members.manage`, step-up/CSRF e plano de transferência de processos/tarefas; nunca apaga autoria. A exclusão legada `POST /api/auth/users/delete` (administrador principal + step-up) limpa os vínculos de processos, tarefas, equipes, concessões individuais (`process.accessGrants`) e termos privados do usuário removido, sem substituto, para não deixar IDs órfãos.
- Último gestor ativo não pode ser removido, rebaixado ou desativado. O titular não pode ser desativado, removido nem rebaixado por nenhum caminho — diretório (`PATCH /api/office/members/:id`), desligamento (`/offboard`), gestão de usuários (`POST /api/admin/users/role`, `/api/auth/users/manage`) ou auto-exclusão (`POST /api/auth/profile/delete`). A recusa é **409** com a mensagem de proteção do titular (`lib/office/role-catalog.mjs`, `PRINCIPAL_PROTECTION_MESSAGE`), aplicada pelo predicado `assertPrincipalMutationAllowed`. A transferência de titularidade é escopo separado e **ainda não está disponível**. Quem virou administrador só pelo papel de gestão (cadastro, convite ou carga da conta) não herda a titularidade quando o titular tenta excluir a própria conta: a tentativa continua recebendo 409.
- Offboarding: lista processos/tarefas do membro; gestor escolhe novos responsáveis/equipes; a transferência é auditada e o membro perde acesso ao concluir. **CURRENT** (`lib/http/office-routes.mjs` e `lib/office/member-offboarding.mjs`): protege o titular e o último gestor, transfere `responsibleUserIds`/`assigneeUserId`/`followerUserIds`, remove concessões individuais (`process.accessGrants`) do alvo e também transfere processos cujo acesso vem de equipe(s) do alvo (atribuindo o substituto e liberando equipes que ficariam vazias, sem tocar em equipes compartilhadas nem em processos privados), desativa preservando autoria e grava auditoria. A UI fica em `js/features/configuration.js`.
- Toda mudança de papel, equipe, concessão ou status entra na auditoria com ator, alvo e antes/depois, sem PII desnecessária. **CURRENT:** os eventos são gravados em `lib/http/office-routes.mjs:138,152,182,193,219,236,248,310,401,409,437` e `lib/http/process-access-routes.mjs:97-102,131`; a consulta paginada (`GET /api/office/access-audit`) é **CURRENT** em `lib/http/office-routes.mjs:72-81`.

## Monitoramento por OAB e escopo privado

### Escopo do escritório

- O escritório tem uma lista `officeOabs`; uma OAB é primária e as demais são adicionais, se o escritório optar por mais de uma. **Estado real em 3.0.0:** `officeOabs` **não existe**; a OAB do escritório continua sendo editada como termo em `appState.terms`. As rotas `GET/PATCH /api/office/monitoring` e `GET/PATCH /api/me/private-monitoring` já existem (`lib/http/office-routes.mjs:107-140`) e operam sobre `appState.terms`; a lista explícita `officeOabs` segue fora do código.
- A captura do escritório usa **somente** as OABs configuradas em `officeOabs`. Não adiciona automaticamente a OAB de cada membro. No caso de um escritório com uma única OAB principal, todas as varreduras do escritório usam essa inscrição; o sistema não deve varrer também a OAB pessoal de cada advogado.
- A OAB do principal é apenas o valor inicial sugerido; o gestor confirma a lista. A OAB de um membro nunca vira OAB do escritório por inferência.
- Processos e publicações capturados por OAB do escritório pertencem ao escopo `office`.
- O membro que também é advogado pode ter sua própria OAB privada, mas ela fica no escopo `private` e não amplia a varredura do escritório.

### Escopo privado

- Cada membro pode habilitar `privateMonitoring` com uma ou mais OABs próprias, se `private_monitoring.self` e a política do escritório permitirem.
- Processos privados têm `scope: private` e `privateOwnerUserId`; somente o dono os vê, além de contagens agregadas para o gestor.
- Se a OAB privada for igual a uma OAB do escritório, o sistema recusa a duplicação e explica que o monitoramento já é do escritório.
- O escritório pode desabilitar o escopo privado por política (`privateMonitoring: disabled`), mas isso não apaga dados privados existentes; apenas impede novas capturas.

### Deduplicação e precedência

A identidade oficial é o número CNJ normalizado. A regra é **escritório vence**:

1. Captura do escritório cria/atualiza o processo `office`.
2. Captura privada de um CNJ que já existe no escritório **não cria duplicata e não atualiza** o registro do escritório. Registra `captureDecision: skipped_office_owned` e, se o membro não tiver acesso ao processo do escritório, informa apenas “já monitorado pelo escritório; solicite acesso ao gestor”.
3. Captura do escritório de um CNJ que existe apenas em escopo privado cria/promove o processo `office`, marca o registro privado com `canonicalProcessId` e `captureSuppressed: true`, preserva notas/histórico privado e entra na fila de atribuição do gestor.
4. Duas capturas privadas do mesmo CNJ por membros diferentes permanecem separadas por dono; não há compartilhamento automático entre escopos privados. Essa é uma limitação consciente de privacidade, não um bug.
5. Publicações seguem a mesma identidade oficial; uma publicação já absorvida pelo escritório não é duplicada no privado.
6. `captureOwner` e `lastCaptureAt` não existem como campo persistido e **não serão criados**: a auditoria de "quem capturou" fica no log de auditoria, e o acesso já se resolve com `privateOwnerUserId`. O job privado pode consultar a OAB, mas o ingestor descarta o CNJ já pertencente ao escritório. **Estado real em 3.0.0:** existe apenas `captureOwnerUserId`, variável local do adaptador (`collector/adapters/djen.mjs:206`); o campo persistido é `privateOwnerUserId`.
7. O agendador executa primeiro o escritório e depois os escopos privados; falha de um escopo não contamina o outro. Cada escopo tem marcador e fila de falhas próprios.
8. O que é comum ao escritório (andamento da sincronização, eventos, situação das fontes, avisos e registros do servidor) nunca cita OAB, nome ou processo de termo privado: usa `sharedTermLabel` e `sharedTermFailure` (`lib/office/monitoring-scope.mjs`), e o detalhe de qualquer fonte (DJEN, DataJud, eproc, coletor) é limpo na leitura por `neutralizeSourceDetails`: OAB com barra, traço ou espaço, UF antes ou depois do número, com ou sem pontuação ou com espaço no meio (“777 888”), e número CNJ com qualquer separador, inclusive dois-pontos, vírgula, ponto e vírgula, barra vertical, sublinhado e travessão, com ou sem a palavra “processo”, só ficam quando são de um termo ou de um processo do escritório. Número solto, que pode ser quantidade, só sai quando é a OAB de um termo privado, também escrita em dois grupos com qualquer sinal no meio (“777, 888”, “777/888”, “777|888”, “777+888”, “(777)888”), ligada por “e” ou “ou”, em qualquer caixa e com ou sem vírgula antes (“777 e 888”, “777, E 888”, “777 e/ou 888”), por entidade de HTML (“777 &amp; 888”) ou com quebra de linha em qualquer ponto. O CNJ cortado logo após o segundo grupo (“5007777;12”) sai quando é o começo de um processo particular. Se vier seguido de unidade ou de contagem (“duração 12345 ms”, “12345 registros”) e sem “OAB”, “inscrição”, “advogado” ou “termo” antes, é medida e continua legível; o mesmo vale depois de “timeout”, “tempo”, “limite”, “porta”, “lote”, “valor”, “R$” ou de um endereço local ou IP (“timeout após 12345”, “porta TCP 12345”, “limite 12345”, “lote 12345”, “valor 12,345”, “127.0.0.1:12345”). Sem a palavra “OAB”, número com UF que não é de termo conhecido só sai se tiver de quatro a sete dígitos, não for ano nem vier depois de “erro”, “HTTP”, “código”, “status”, “porta”, “falha”, “lote”, “edital”, “protocolo”, “remessa”, “arquivo”, “página”, “edição” ou “caderno”: “erro 500/PR” e “lote 12345-SP” continuam legíveis. Limites conhecidos: outro número de quatro a sete dígitos seguido de UF ainda é ocultado, e dois números vizinhos que juntos formam a OAB de um termo privado (“páginas 777, 888”) saem como se fossem ela. “777888 linhas” também sai: linha não conta como medida. Testes: `tests/hardening_r40b_monitoramento.test.mjs`, `tests/hardening_r40c_fontes.test.mjs`, `tests/hardening_r40d_fontes.test.mjs`, `tests/hardening_r40e_fontes.test.mjs`, `tests/hardening_r40f_fontes.test.mjs`, `tests/hardening_r40g_fontes.test.mjs`, `tests/hardening_r40h_fontes.test.mjs` e `tests/hardening_r40i_fontes.test.mjs`.
9. A auditoria segue o registro citado, não o número do processo: tratar, descartar ou criar tarefa a partir de publicação particular gera evento particular mesmo quando o processo também é do escritório (`specs/audit-policy.md`).
10. **Processos excluídos** (`settings.processDiscoverySuppressions`, `lib/office/process-suppressions.mjs`): cada item tem o escopo do processo que saiu, gravado pelo servidor na mesma gravação que o retirou.
   - `private`: só o dono (`privateOwnerUserId`) lê o número, e só a coleta dele é impedida. O escritório continua descobrindo o mesmo processo.
   - `office`: a equipe lê; com acesso `enforced`, só quem lê todos os processos e quem excluiu. Só quem excluiu (`deletedByUserId`) ou administra o escritório reativa a descoberta. Se o escritório tem publicação do processo, a exclusão alcança também a descoberta particular, que entraria no acervo dele.
   - `restricted`: item de versão anterior, sem dono gravado. A leitura procura o dono no evento `Processo excluído` da auditoria. Sem prova de quem é, o item só aparece para quem excluiu, ou para ninguém, e continua impedindo a descoberta como antes. Para o processo voltar, quem excluiu reativa a descoberta, ou o termo de acompanhamento pelo número do processo é cadastrado ou salvo de novo.
   - A gravação do estado preserva todo item que a pessoa não vê ou não pode mudar. Mudança recusada volta em `discardedCollections: ['settings']`. Item novo sem processo retirado só vale para quem pediu; para o escritório, exige administração.
   - O número particular nunca passa a ser do escritório por engano. A mesma aba pode enviar de novo o pedido sem identificador: o item que a pessoa já tem para o número fica como está. O item particular guarda em `requestedAt` a data do pedido que o criou, e é por ela que o reenvio é reconhecido. Um pedido posterior, para o escritório, é outro: se os dados derivados têm o processo do escritório, quem administra cria o item `office`, sem perder o particular, e quem não administra recebe a recusa; se não têm, nada muda. Item declarado `private` não é gravado como `office`. Processo que só está nos dados derivados chega sem escopo, e `mergeSuppressions` o apura pelas publicações e pelos termos antes de decidir; se for do escritório, só a administração cria o item.
   - A resposta a quem pede não depende do que está na lista de outra pessoa: um número livre e um que outra pessoa excluiu recebem a mesma resposta.
   - Nenhum item impede a atualização de processo que está no acervo hoje.
   - A coleta lê cada publicação uma vez para saber de quem são os processos excluídos (`suppressionRules`), e só quando chega um processo com número excluído. Teste: `tests/hardening_r40e_indice.test.mjs`.
   - Testes: `tests/hardening_r40d_exclusoes.test.mjs`, `tests/hardening_r40e_exclusoes.test.mjs` e `tests/hardening_r40f_exclusoes.test.mjs`.
11. **Andamento do DataJud** (`mergeDatajudRecord`, `collector/adapters/datajud.mjs`): o mesmo número pode ter um cadastro do escritório e um particular por pessoa, e cada um é atualizado em separado, em qualquer ordem. A tarefa nasce com o cliente e o escopo do cadastro a que pertence; a do cadastro particular tem identificador próprio, para não se confundir com a do escritório na gravação do estado. Termos, publicações e contatos só contam para o cadastro do mesmo acervo, e a consulta particular não altera contato do escritório. Tarefa antiga do escritório que recebeu o cliente do cadastro particular é corrigida quando chega novo andamento. Na tela, a atualização alcança só o cadastro do mesmo acervo. Teste: `tests/hardening_r40e_datajud.test.mjs`.
12. **Excluir um processo** desfaz só os vínculos dele (`unlinkProcessReferences`, `js/features/processes.js`). O vínculo por `processId`, ou por `ownerId`, diz de qual processo é o registro. O vínculo só pelo número segue o acervo: o registro do escritório continua ligado ao processo do escritório quando alguém exclui o particular, e o contrário também. Registro sem escopo gravado é do escritório se o escritório tiver o processo. Teste: `tests/hardening_r40e_vinculos.test.mjs`.
13. **Coleta do eproc e do PJe** (`lib/office/process-registrations.mjs`): o que o portal informa sobre um número entra no cadastro do próprio acervo, em qualquer ordem da lista.
   - A intimação e a tarefa são do escritório quando ele tem o processo ou quando ninguém tem; senão, de cada pessoa que tem o processo como particular. A do particular leva escopo, dono e `processId`, com o dono no fim do identificador.
   - Cada registro usa só o cliente e o contato do próprio acervo. O particular pode apontar para um contato do escritório, mas não escreve nele.
   - **Reparo de dados antigos** (`lib/office/reserved-client.mjs`): registro da equipe que recebeu o cliente ou o contato de um particular é corrigido na próxima coleta que o alcançar (Painel, relatório e varredura do eproc, PJe e DataJud). O vínculo é o que esconde o registro da equipe, por isso ele nunca sai sozinho: saem juntos o contato, o nome (`client`, `clientName` e o início do título) e o trecho que o justificou (`clientLinkProvenance`), e também o nome copiado para as publicações e tarefas do mesmo número.
   - O nome sai quando é o do contato vinculado ou o de qualquer cliente particular. Fica quando um contato do escritório prova que é dele; se o nome for igual nos dois acervos, só vale o contato já ligado ao número, ao próprio registro ou ao processo do escritório. O processo nunca é comparado com o próprio cliente.
   - O registro que não aponta para o particular e só repete um nome é tratado à parte: perde o nome quando ele saiu de outro registro do número ou quando foi a coleta que o criou. A tela antiga copiava o mesmo nome para a publicação e para a tarefa: por isso, o nome que sai de uma publicação coletada sai também da tarefa e do compromisso que uma pessoa criou no mesmo número. Fica o cliente provado por contato do escritório em qualquer registro do número, o do processo do escritório, o que alguém digitou em um registro do escritório (`clientTypedAt`, item 19) e o da tarefa que uma pessoa criou, mesmo adotada pela coleta, quando nenhuma publicação coletada mostra a cópia. A ordem da lista não muda o resultado, e o `id` repetido nos dois acervos responde pelo do escritório.
   - O contato que o sistema ligou só porque o nome é igual (`autoLinkedBy` com “(nome)”) não prova nada: sai junto com o nome. O vínculo feito por uma pessoa, por documento ou pela IA continua valendo como prova.
   - Se o contato particular foi apagado, o registro que ainda aponta para ele perde só o vínculo, e o cliente digitado ou comprovado fica.
   - O título do processo do escritório perde o nome particular em qualquer posição (“Ação de Fulano contra o INSS” passa a “Ação contra o INSS”), também quando o cliente já tinha sido corrigido ou estava vazio (`withoutClientName`, `lib/office/title-client.mjs`). O nome precisa ser de cliente particular do mesmo número e aparecer inteiro. Fica o do cliente do próprio processo, o provado por contato do escritório e o de quem consta como parte no cadastro. Título que era só o nome vira a classe judicial ou “Processo judicial”. A palavra vizinha ao nome é lida como sobrenome, e então nada sai, se não for palavra de título (“Reintegração”, “Pedido”, “Danos”): há uma lista e a regra dos atos terminados em “-ação” e “-ução”, fora os nomes de devoção como “Conceição”, “Coração” e “Exaltação”. A lista inclui “moral” (“Dano moral”), bancos e palavras de empresa (“Bradesco”, “banco”, “empresa”); “Morais” é sobrenome, menos em “Danos morais”. Com o nome todo em minúsculas, a caixa da vizinha não conta: “ação ana lima souza” fica inteiro. Título de tarefa e de publicação não é alterado.
   - Tarefa, compromisso ou documento sem número gravado usa o do processo a que está ligado por `processId` ou, no documento, por `ownerId`.
   - Limites: se a pessoa renomeou o processo **e** o contato particulares, nada no acervo liga o nome antigo a ela, e a tarefa antiga que só repete esse nome fica como está; quem administra corrige o cliente pela tela. O mesmo vale para o registro sem número e sem vínculo. Apagar por suspeita tiraria da equipe um cliente legítimo. No título, palavra fora da lista (“Fornecimento Ana Lima”) ou empresa que não está nela (“ação ana lima xyz s/a”) mantém o nome, porque “Ana Lima Souza Ltda” pode ser outra parte, e o sobrenome em minúscula depois do nome com maiúsculas (“Ana Lima souza”) fica sozinho. Também fica o nome da tarefa ou do compromisso de pessoa, sem `clientTypedAt`, quando nenhuma publicação coletada do número mostra a cópia. No sentido contrário, a tarefa antiga e legítima, sem essa data, perde o nome se ele for igual ao que saiu da publicação: basta digitá-lo de novo, e a data o protege.
   - Os contatos são indexados por nome uma vez por coleta (`readReservedClients`): nenhum registro percorre a lista inteira de contatos.
   - Se a origem do nome não puder ser confirmada, nada muda: o registro continua oculto, e o nome não é copiado para publicação, tarefa, contato nem resultado da varredura.
   - O relatório do eproc e o inventário do PJe atualizam todos os cadastros ativos do número. As contagens são por número e por item do portal, sem revelar que há um cadastro particular.
   - A tarefa de um acervo não absorve a de outro (`source-deadline-consolidation.mjs`), e os autos baixados entram no cadastro de quem pediu.
   - Quando o número é particular de mais de uma pessoa, tarefa, compromisso, documento e contato que já declaram dono continuam dele (`applyMonitoringScopes`).
   - Testes: `tests/hardening_r40f_eproc_pje.test.mjs`, `tests/hardening_r40g_reparo.test.mjs`, `tests/hardening_r40h_reparo.test.mjs`, `tests/hardening_r40h_titulo.test.mjs`, `tests/hardening_r40i_reparo.test.mjs`, `tests/hardening_r40i_titulo.test.mjs` e `tests/hardening_r40j_titulo.test.mjs`.
14. **Cliente sugerido pela IA** (`inferGroundedClientLinks` em `server.mjs`, `lib/contacts/client-links.mjs` e `js/core/client-reconciliation.js`): cada cadastro do número é um caso, com evidência e contatos só do próprio acervo.
   - O vínculo leva `scope`, `privateOwnerUserId` e `processId`, e só alcança processo, tarefas, compromissos e contatos daquele acervo, no servidor e na tela. Sem acervo declarado, ele é do escritório.
   - O escritório nunca usa contato de uma pessoa; o particular usa os da pessoa e, na falta, os do escritório. O trecho gravado como evidência precisa estar na evidência do próprio cadastro.
   - Teste: `tests/hardening_r40f_clientes_ia.test.mjs`.
15. **Gravação com identificador repetido** (`repeatsHidden` e `officialFinder`, `lib/office/access-control.mjs`): dados de versões anteriores podem ter o mesmo `externalId`, ou até o mesmo `id`, no cadastro do escritório e no particular.
   - Quem não vê o particular grava sem apagar o do escritório: o identificador da fonte só é comparado dentro do mesmo acervo, e nunca contra registro que já estava no acervo e que a pessoa vê.
   - O registro que a pessoa não vê fica como estava, e reenviá-lo ou plantar outro com o mesmo `id` não tem efeito.
   - A identidade de um registro é o `id` com o acervo (`recordKey`, `js/core/office-scope.js`): quem é dona do particular salva os dois, com `ATRIUM_RBAC_MODE` em `shadow` ou em `enforced`, em qualquer ordem da lista, e o financeiro, a auditoria e o tratamento comparam cada um com a própria versão gravada. Vínculo por um `id` repetido responde pelo do escritório (`officeFirstById`).
   - A publicação segue a mesma regra na tela (`changedIntimations`) e no servidor (`applyChangedIntimations`): mudar a de um acervo não altera a do outro. As cópias repetidas que versões anteriores deixaram saem quando a publicação é alterada. A reaplicação de uma alteração depois de conflito (`rebaseCollection`, `js/core/state-rebase.js`) também compara cada registro repetido com o do próprio acervo.
   - Limite: o particular repetido que não tem cliente, contato nem anotações próprias continua sendo unido ao do escritório, com a pessoa mantida como responsável.
   - Testes: `tests/hardening_r40f_gravacao.test.mjs`, `tests/hardening_r40g_gravacao.test.mjs` e `tests/hardening_r40i_acervos.test.mjs`.
16. **Tarefa, prazo e compromisso criados de uma publicação** (`isPublicationRestrictedIn`, `lib/publications/publication-workflow.mjs`): o sigilo vem da própria publicação e dos cadastros do processo no mesmo acervo (`registrationsLinkedTo`), em qualquer ordem da lista.
   - O cadastro particular sigiloso não esconde a tarefa da publicação do escritório; o particular aberto não abre a da publicação de um processo que o escritório marcou como sigiloso.
   - Se o número só existe em outro acervo, o sigilo de lá ainda restringe. O cadastro excluído só responde quando não há outro no acervo.
   - Teste: `tests/hardening_r40g_publicacoes.test.mjs`.
17. **Avisos, boletim e organização automática** (`linkedRegistrations`, `lib/office/process-registrations.mjs`): o registro usa o cadastro do próprio acervo, e a existência de um particular com o mesmo número não cala nem redireciona o aviso do escritório.
   - Prazo, andamento, audiência e publicação do escritório chegam a quem é do processo do escritório, com o cliente e o sigilo dele. Ficam de fora quando o número só existe como particular, quando o vínculo aponta para o particular de alguém ou quando o processo foi excluído.
   - A conclusão de tarefa particular avisa só a pessoa dona. Se o número é particular de mais de uma pessoa e a tarefa não diz de quem é, ninguém é avisado.
   - A tarefa sem responsável recebe o do cadastro do mesmo acervo; a particular pode usar o do escritório, e a do escritório nunca recebe o do particular.
   - Teste: `tests/hardening_r40g_avisos.test.mjs`.
18. **Telas** (`findLinkedProcess` e `linkedProcessFinder`, `js/core/office-scope.js`): publicações, tarefas, painel, atividade, busca e envolvidos procuram o processo pelo vínculo e pelo acervo do registro; nenhuma tela usa o primeiro da lista com o número.
   - Quem tem o próprio particular e vê o do escritório lê, em cada registro, o cliente e os envolvidos do acervo dele. O registro particular pode usar o cadastro do escritório; o do escritório não recebe cliente nem contato do particular.
   - `anyCollection` existe só para abrir ou mostrar o processo a quem já o vê. A única gravação que usa essa opção é a da publicação que a pessoa cadastra em um processo que, para ela, só existe como particular (`linkOwnPublication`): ela recebe o cliente e o vínculo juntos e continua sendo da pessoa.
   - Ao carregar (`ensureShape`, `js/core/store.js`), tarefa e publicação sem cliente recebem o do processo do próprio acervo ou do escritório. Ao salvar um processo, o cliente vai só para os registros do mesmo acervo e não troca o que alguém informou: muda o vazio, o genérico e o que repetia o cliente anterior do processo (`propagateProcessClient`).
   - O número repetido só impede o cadastro dentro do mesmo acervo: quem tem o particular pode cadastrar o do escritório, e o contrário.
   - O formulário de um registro já gravado oferece só processos e contatos do acervo dele ou do escritório (`reachableChoices`). O registro novo pode ser ligado ao particular da pessoa e, nesse caso, é dela. As providências de uma publicação listam só os processos que ela pode usar.
   - Testes: `tests/hardening_r40g_telas.test.mjs`, `tests/hardening_r40h_telas.test.mjs`, `tests/hardening_r40h_gravacao.test.mjs` e `tests/hardening_r40i_gravacao.test.mjs`.
19. **Cliente e vínculo particular na gravação** (`guardClientWrites`, `lib/office/client-write-guard.mjs`): `POST /api/state` e a criação de tarefa a partir de publicação não deixam um registro do escritório receber o cliente, o contato ou o processo particular de quem grava, nem de uma aba antiga.
   - A conferência vem antes de `applyMonitoringScopes`: depois dela, o vínculo já teria escondido o registro da equipe. Vale para processos, tarefas, publicações, comunicações, compromissos e atendimentos.
   - O particular é procurado no que chega e no que está gravado: a aba antiga que o exclui na mesma gravação não deixa o nome, o contato nem o número com a equipe. Excluir o particular e, depois, levar o caso para o escritório continua possível.
   - O processo do escritório cujo cliente foi recusado nesta gravação não serve de prova para os outros registros.
   - Só o campo recusado volta à versão gravada, com a evidência do vínculo; o resto da gravação vale. A coleção vem em `discardedCollections`, a tela busca a versão do servidor e, no formulário, avisa em vez de dizer que salvou tudo, também quando o recusado foi só o número do processo (`clientWasRefused`).
   - O nome é do escritório, e fica, quando o cliente do processo dele é o mesmo ou quando um contato dele está ligado ao número, ao registro ou ao processo. No processo do escritório, o cliente digitado vale; só sai o que veio com o contato particular.
   - Processo, contato, tarefa, publicação, compromisso ou atendimento novo que a regra de acesso ou de acervo descarta inteiro também volta em `discardedCollections` (`trackNewRecords`, `lib/http/state-routes.mjs`), nos dois modos de acesso. O caso comum é o registro só com o número de um processo que a pessoa não acessa. A regra de acesso não muda: o registro continua sem ser gravado, e o evento dele não entra na auditoria. O formulário não diz que salvou e continua aberto com o que foi digitado (`refusalNotice`, `js/core/client-reconciliation.js`). O aviso não cita o processo nem o motivo; no cadastro do próprio processo ou contato, o texto não fala em escolher da lista. Registro absorvido por uma fusão de duplicatas não conta como descarte.
   - Quem não é dona do particular nunca recebe recusa por causa do nome: a resposta revelaria que ele existe. O vínculo com o particular de outra pessoa continua barrado pela regra que impede gravar no acervo alheio.
   - O registro que já estava oculto fica como está até a coleta repará-lo. Se ele deixar de estar oculto na gravação, o nome particular sai junto.
   - `clientTypedAt` é a data em que uma pessoa trocou o cliente de um registro já gravado ou informou, em um registro novo, um cliente que não veio do formulário nem do processo. Na tarefa criada de uma publicação, vale o cliente diferente do da publicação e do processo, e nunca o sugerido pela IA. Só o servidor a grava, e nunca para o cliente particular de quem salva. A coleta mantém o nome que tem essa data (item 13).
   - Limite: em registro sem número de processo e sem vínculo, o nome digitado pela própria pessoa é aceito, porque nada diz de que caso ele é.
   - Testes: `tests/hardening_r40h_gravacao.test.mjs`, `tests/hardening_r40h_telas.test.mjs`, `tests/hardening_r40i_gravacao.test.mjs`, `tests/hardening_r40i_acervos.test.mjs` e `tests/hardening_r40j_descarte.test.mjs`.

`captureDecision` tem **seis valores reais** no código (`collector/adapters/djen.mjs`): `skipped_office_owned` (`:242-243,326`), `skipped_private_other_owner` (`:246,329`), `skipped_private_without_owner` (`:241`), `historical` (`:340`), `added` (`:375`) e `updated` (`:388`). A versão anterior desta spec previa quatro valores — `created`, `updated`, `skipped_office_owned` e `promoted_to_office` — dos quais `created` e `promoted_to_office` não existem: a criação é reportada como `added` e a promoção do privado para o escritório é reportada como `added` no escopo do escritório, com o registro privado marcado por `captureSuppressed`/`canonicalProcessId`.

### Migração do modelo atual

- `appState.terms` existentes migram para `scope: office`, `ownerUserId: null`, preservando IDs e configuração.
- O termo primário criado automaticamente a partir do usuário autenticado deixa de ser recriado em todo login; passa a ser um item do escritório confirmado pelo gestor.
- Processos existentes recebem `scope: office` e `assignedTeamIds: []`; `responsibleUserIds` é preservado.
- Nenhum processo é apagado, fundido ou reatribuído automaticamente. Processos sem responsável entram no relatório de cobertura.

## API alvo

Rotas novas usam sessão autenticada, CSRF em mutação e verificação de permissão no backend. Rotas legadas permanecem como alias de compatibilidade durante a migração.

| Rota | Situação | Uso |
|---|---|---|
| `GET /api/office` | **existente** (`lib/http/office-routes.mjs:155-164`) | perfil do escritório, diretório completo de membros (`publicUser`), equipes, papel atual e permissões da sessão |
| `PATCH /api/office` | **existente** (`lib/http/office-routes.mjs:165-184`) | modo de acesso (`shadow`/`enforced`) e política `privateMonitoring` |
| `GET /api/office/members` | **futura** (Lote B) | diretório com papel, equipes, status e carga; hoje os membros vêm em `GET /api/office` |
| `PATCH /api/office/members/:id` | **existente** (`lib/http/office-routes.mjs:313-402`) | papel, tipo, equipes e status; recusa **409** para o titular |
| `POST /api/office/members/:id/offboard` | **existente** (`lib/http/office-routes.mjs:252-311`) | plano de transferência e desligamento; recusa **409** para o titular |
| `GET/POST/PATCH/DELETE /api/office/roles` | **existente** (`lib/http/office-routes.mjs:196-251`) | papéis e catálogo de permissões; papéis de fábrica em `lib/office/role-catalog.mjs` e papéis próprios persistidos por workspace; a tela de papéis fica em Configurações > Escritório (`js/features/configuration.js`) |
| `GET/POST /api/office/teams` e `PATCH/DELETE /api/office/teams/:id` | **existente** (`lib/http/office-routes.mjs:185-195,404-439`) | equipes, líder e membros |
| `POST /api/auth/register` + `POST /api/auth/register/verify` | **existente** (`server.mjs`) | cadastro direto de membro pelo administrador e ativação com TOTP; `skipMfa` é aceito nos fluxos de instalação e cadastro/registro quando o operador decide manter a MFA opcional (exceto convite legado, que exige TOTP), conforme `lib/security.mjs` (`finishSetup`, `finishWorkspaceRegistration`, `verifyRegisteredUser`). Substitui os antigos convites por e-mail/link; não existe `/api/auth/invitations` (404/405) nem `lib/http/invitation-routes.mjs` |
| Métodos internos de convite (`createTeamInvitation`, `validateTeamInvitation`, `acceptTeamInvitation`, `revokeTeamInvitation`, `resendTeamInvitation`) | **legado interno sem rota HTTP** (`lib/security.mjs`) | mantidos para compatibilidade e testes unitários; não há superfície HTTP nem envio de convite nesta edição |
| `PATCH /api/processes/:id/assignment` | **existente** (`server.mjs:6783`, `lib/http/process-access-routes.mjs:51-104`) | equipe(s), responsáveis e status de atribuição, com revisão otimista. O método é `PATCH`; a versão anterior desta spec grafava `POST` |
| `POST /api/processes/:id/access-grants` | **existente** (`server.mjs:6784`, `lib/http/process-access-routes.mjs:80-92`) | concessão individual com motivo/validade |
| `DELETE /api/processes/:id/access-grants/:userId` | **existente** (`server.mjs:6785`, `handleProcessAccessRevoke` em `lib/http/process-access-routes.mjs:106-133`) | revogação |
| `GET/PATCH /api/office/monitoring` | **existente** (`lib/http/office-routes.mjs:107-140`) | OABs do escritório em `appState.terms` (escopo `office`); `office.manage` no GET/PATCH e revisão otimista no PATCH; `officeOabs` não existe |
| `GET/PATCH /api/me/private-monitoring` | **existente** (`lib/http/office-routes.mjs:107-140`) | OABs privadas do próprio membro em `appState.terms` (`scope: private`); dono vem da sessão; exige `private_monitoring.self` e respeita a política `privateMonitoring` |
| `GET /api/office/access-audit` | **existente** (`lib/http/office-routes.mjs:72-81`) | auditoria de acesso paginada (`audit.read`) sobre o estado visível filtrado |

### Diretório de membros em `GET /api/office` e `GET /api/auth/users` (CURRENT — decisão R51B-P4-03)

- `GET /api/office` devolve `profile`, `members`, `teams`, `currentRole` e `permissions`. `members` é o diretório completo de `security.publicUser` do workspace — `id`, `username`, `displayName`, `email`, `phone`, `avatar`, `oab`, `oabUf`, `judicialMonitoringEnabled` (booleano), `role`, `officeRoleId`, `memberKind`, `permissions`, `permissionOverrides`, `teamIds`, `isPrincipal`, `status`, `mfaEnabled` e `createdAt` — para qualquer membro autenticado do mesmo workspace. `GET /api/auth/users` expõe o mesmo diretório (`users` e `currentRole`) e é a fonte usada pela UI de atribuição, envolvidos, tarefas e Configurações.
- O contrato atual não é escalada de privilégio: os campos são somente leitura e mutações do escritório continuam exigindo `office.manage`/`members.manage`/`roles.manage`/`teams.manage` e CSRF quando aplicável; `publicUser` nunca inclui hash de senha, salt, segredo TOTP, códigos de recuperação ou token de sessão.
- A UI precisa desse diretório para exibir nome, avatar, OAB e equipe dos envolvidos, filtrar membros ativos na atribuição de processos/tarefas/publicações e mostrar o painel do escritório em modo consulta; o cartão de integrante em Configurações também usa o diretório de `/api/auth/users` (`specs/multi-workspace-cloud.md`).
- **Decisão de produto pendente (Ricardo)**: se perfis sem `members.manage` devem receber apenas identificação/atribuição (por exemplo, sem `email`, `phone`, `status` ou `mfaEnabled`), a mudança exige recorte coordenado de `GET /api/office` e `GET /api/auth/users` e ajuste dos consumidores da UI (que usam `status`, `email`, `role`, `avatar`, `oab`/`oabUf` e `teamIds`). Enquanto não houver decisão, o contrato atual permanece documentado e não deve ser quebrado por mudança isolada em uma das rotas. Cobertura do contrato atual: `tests/office_directory_contract.test.mjs`.

Contratos de erro:

- `403 FORBIDDEN`: membro do mesmo escritório sem permissão; não retorna conteúdo.
- `404 NOT_FOUND`: recurso inexistente ou de outro escritório; não revela existência.
- `409 LAST_MANAGER`: tentativa de remover/rebaixar o último gestor. **CURRENT** (`lib/http/office-routes.mjs:265`, resposta `409` com `code: 'LAST_MANAGER'`).
- `409` de proteção do titular: tentativa de desativar, remover ou rebaixar o titular (`office_principal`) por qualquer caminho — `PATCH /api/office/members/:id`, `/offboard`, `POST /api/admin/users/role`, `POST /api/auth/users/manage` e `POST /api/auth/profile/delete`. **CURRENT** — predicado `assertPrincipalMutationAllowed` (`lib/office/role-catalog.mjs`), resposta `409` com `PRINCIPAL_PROTECTION_MESSAGE` e sem campo `code` próprio. A transferência de titularidade não existe nesta versão.
- `409 ROLE_ESCALATION`: tentativa de conceder papel/permissão acima do convidante. **FUTURE — Lote B.**
- `409 TEAM_IN_USE`: exclusão de equipe ainda atribuída a processo. **CURRENT** — `teamInUseInState` (`lib/office/access-control.mjs`) varre todos os processos do workspace, inclusive `scope: private`, e o predicado é injetado em `deleteTeam`; sem predicado a exclusão é recusada (`lib/security.mjs`).
- `409 PROCESS_UNASSIGNED`: operação que exige processo atribuído. **FUTURE — Lote C.**
- `409 REVISION_CONFLICT`: atribuição concorrente; o cliente relê o processo. **FUTURE — Lote C.** Hoje a revisão otimista da atribuição devolve conflito pela checagem existente, sem código de erro próprio.

## Pendências por lote

| Item | Estado | Lote |
|---|---|---|
| Rotas `/api/office/roles` e tela de papéis (permissões por risco) | CURRENT | B |
| `409 ROLE_ESCALATION` no convite e na edição de papel | FUTURE | B |
| `captureOwner` e `lastCaptureAt` persistidos | NÃO SERÁ — auditoria de captura vai para o log de auditoria; acesso usa `privateOwnerUserId` | — |
| `409 REVISION_CONFLICT`, `409 PROCESS_UNASSIGNED` | FUTURE | C |
| Contadores do dashboard filtrados no servidor (hoje o filtro é no cliente: `js/features/dashboard.js:277-281,466,508,597-602`, `js/features/reports.js:65`, `js/portal.js:859-862`, via `js/core/office-scope.js`) | FUTURE | C |
| `deleteTeam` conferir equipe atribuída antes de excluir (`409 TEAM_IN_USE`) | CURRENT | C |
| Cobertura de teste do offboarding (`tests/office_offboard.test.mjs`, `tests/hardening_r63c_admin_multitenant.test.mjs`) | CURRENT | D |
| `GET /api/office/access-audit` | CURRENT | D |
| `GET/PATCH /api/office/monitoring` e `GET/PATCH /api/me/private-monitoring` | CURRENT | D |
| Financeiro segregado por responsável do processo — **núcleo do acesso** | CURRENT (E-1a) | E |
| Financeiro segregado — exigir `finance.write` para gravar (`canWriteFinancial`) | CURRENT (E-1c) | E |
| Financeiro segregado — relatório consolidado e carteira do sócio na UI | FUTURE | E |

## Persistência e migração

- **Identidade, papéis, equipes e convites**: `security.json` do workspace (autoridade de autenticação/RBAC). Não criar Store paralelo.
- **Processo, atribuição, escopo e termos de monitoramento**: `app-state.json` oficial, pelo caminho de mutação/revision existente.
- **Auditoria**: audit oficial do workspace, com eventos de membro, papel, equipe, convite, atribuição, concessão e escopo privado.
- Migração aditiva futura (próxima versão livre de schema; a `v13` passou a ser a leitura tolerante de registros antigos): campos de processo, termos e política de acesso. Backup pré-migração obrigatório. Nenhum campo existente é removido.
- **Campos de processo ausentes por decisão:** `captureOwner` e `lastCaptureAt` não são persistidos e não entram no Lote C; a auditoria de captura fica no log de auditoria e o acesso usa `privateOwnerUserId`. `captureDecision` grava seis valores (`added`, `updated`, `historical`, `skipped_office_owned`, `skipped_private_other_owner`, `skipped_private_without_owner`).
- `security.json` recebe migração idempotente e tolerante a campos ausentes; papéis legados são mapeados para o novo modelo.
- Modo de acesso por workspace: `shadow` (padrão da migração; calcula e mostra cobertura, não bloqueia) e `enforced`. A virada para `enforced` é ato do gestor, com relatório de processos sem atribuição e confirmação.
- Rollback: manter `enforced` reversível para `shadow`; redeployar o SHA anterior; a migration aditiva permanece compatível.

## UI alvo

A gestão precisa sair do control plane e ficar encontrável. **Estado atual (3.0.0):** a tela existe em **Configurações > Equipe > Escritório**, em um painel único com membros, convites, equipes, catálogo de papéis e modo de acesso. Não há abas. O desenho abaixo é o alvo, não a tela de hoje.

- **Configurações > Escritório** com abas: Visão geral, Membros, Convites, Papéis e permissões, Equipes, Monitoramento, Auditoria de acesso.
- Atalho “Gerenciar escritório” no menu do perfil para quem tem `office.manage`.
- Estado vazio explícito: “Seu escritório ainda não tem membros/equipes” + “Convidar primeira pessoa”.
- Convite: formulário com nome, e-mail, papel, equipes e checkbox “Enviar por e-mail”; depois, status e link de fallback.
- Membro: papel, equipes, permissões `C`, carga, status e ações de desligamento.
- Papéis: matriz de permissões com explicação de risco; alterações exigem confirmação e auditoria.
- Equipes: nome, descrição, membros e processos atribuídos. Área e líder só entram se o modelo persistir esses campos; hoje a equipe não os tem.
- Processo: card “Equipe e acesso” no inspetor, com equipe principal, equipes adicionais, responsáveis e concessões. Somente `processes.assign` edita.
- Monitoramento: “OAB do escritório” (gestor) e “Meu monitoramento privado” (membro), com aviso de deduplicação e de que OAB de membro não entra automaticamente no escritório.
- Processo privado: selo “Privado”, sem contagem nos painéis do escritório; gestor vê apenas “monitoramento privado ativo”, sem conteúdo.
- A interface deve seguir `docs/ui-v2/VISUAL_IMPLEMENTATION_GUIDE.md`, com light/dark, 390/860/1440/1920, foco, teclado e estados reais.

## Segurança e privacidade

- Toda leitura e mutação passa por uma função de autorização única; nenhuma rota confia em `role`, `userId` ou lista de IDs enviada pelo frontend.
- CSRF, rate limit, step-up quando aplicável, revisão otimista e auditoria continuam obrigatórios.
- Escopo privado não entra em busca global, contadores, boletins, relatórios, exportações ou contexto de IA do escritório.
- Gestor não pode “assumir” a sessão de um membro. Suporte de plataforma continua separado e sem conteúdo jurídico.
- Convite não contém senha, token não é persistido em claro, link usa fragmento e é removido após o aceite.
- Nenhum e-mail de convite contém conteúdo judicial, anexo ou detalhe de permissão.
- Logs e auditoria não registram texto judicial, CPF/CNPJ, token ou conteúdo privado.

## Não objetivos

- Não alterar prazos, ciência, tratamento, tarefas automáticas ou atos processuais.
- Não treinar modelo com dados de clientes.
- Não criar segundo Store, segundo backend ou banco externo.
- Não permitir compartilhamento entre escritórios.
- Não transformar o control plane da plataforma em ferramenta de leitura jurídica.
- Não implementar papéis com permissões arbitrárias fora do catálogo.

## Critérios de aceite

1. Gestor consegue cadastrar o membro por `POST /api/auth/register` e ativar em `/register/verify`, com papel e equipe iniciais; o cadastro direto substitui os antigos convites por e-mail/link.
2. Associado vê apenas processos, tarefas, publicações, contatos e agenda dos processos atribuídos. No financeiro, vê os lançamentos dos processos que pode acessar e os próprios lançamentos sem vínculo; os demais não aparecem, e o merge do cliente não os reintroduz. Gravar lançamento exige `finance.write` ou `office.manage` (`canWriteFinancial`); quem não grava mantém a versão oficial no flush.
3. Gestor vê o escritório inteiro e consegue atribuir equipe, responsáveis e concessões.
4. Atribuir uma equipe concede acesso aos membros ativos; remover a equipe revoga na próxima requisição.
5. Processo automático sem atribuição não aparece para associado; aparece na fila do gestor.
6. Busca, contadores, notificações e boletins respeitam o mesmo acesso.
7. OAB do escritório captura uma vez; OAB privada do mesmo CNJ não cria duplicata nem atualiza o processo do escritório.
8. Processo privado não aparece para outro membro nem para o gestor; gestor vê apenas contagem agregada.
9. Último gestor não pode ser removido/rebaixado; principal só transfere para membro ativo.
10. Toda mudança de papel/equipe/atribuição aparece na auditoria com ator e antes/depois.
11. Concluir tarefa remove da fila ativa de todos, preserva histórico e notifica todos os envolvidos no sistema.
12. O e-mail de conclusões é único por destinatário, sai às 19h BRT, separado do resumo, e não duplica em retry.
13. Migração preserva dados, `responsibleUserIds` e autoria; modo `shadow` não esconde dados sem confirmação.
14. Rollback para `shadow` e para o SHA anterior é documentado e testado.
15. Matriz visual e de teclado aprovada em light/dark, 390/860/1440/1920, sem overflow, corte ou ação encoberta.
16. O gestor encontra **Configurações > Equipe > Escritório** sem depender de documentação externa e entende, na própria tela, o que já está ativo e o que é próxima fase.
17. Um processo novo, manual ou automático, só aparece para associado/contratado depois de atribuição explícita; a fila de processos sem atribuição é visível ao gestor.
18. Um convite informa `memberKind`, papel e equipe iniciais — **CURRENT** desde 6.48.0 (`lib/security.mjs:308-338`).

## Relevant tests

Existentes que cobrem o domínio (nomes reais em 3.0.0):

- `tests/office_access_resolver.test.mjs` — matriz do resolvedor de acesso.
- `tests/office_teams_http.test.mjs` — CRUD de equipes, vínculo de membros e `409 TEAM_IN_USE` na exclusão de equipe atribuída.
- `tests/hardening_r30_websec_migrations_scripts.test.mjs` e `tests/hardening_r36_collectors_docs_dav_mcp.test.mjs` — métodos internos legados de convite (criação, aceite, reserva, revogação e bloqueio em escritório suspenso), sem rota HTTP.
- `tests/office_access_http.test.mjs` — atribuição HTTP e revisão otimista (substitui o nome original `process_assignment_http`).
- `tests/office_monitoring_scope.test.mjs` — deduplicação do escopo privado (cobre o que a lista original chamava de `private_monitoring_dedup`).
- `tests/private_scope_write_isolation.test.mjs` — isolamento de escrita do escopo privado.
- `tests/ui_v2_second_member_isolation.mjs` — vazamento entre dois membros na UI V2 (cobre `office_scope_leakage` e `ui_v2_process_access`).
- `tests/ui_v2_office_panel.test.mjs` — painel Escritório na UI V2 (substitui `ui_v2_office_members`).
- `tests/visual_ui_v2_configuration_admin.mjs` — cobertura visual parcial do antigo `visual_ui_v2_office_access`.
- `tests/task_completion_notifications.test.mjs` — conclusão de tarefa e digest das 19h (cobre `task_completion_digest`).

Também relevantes, já existentes: `tests/multi_workspace.mjs`, `tests/security.mjs`, `tests/task_delegation.test.mjs`, `tests/ui_v2_tasks.mjs`, `tests/ui_v2_processes.mjs`, `tests/publications_treatment.mjs`, `tests/notification-audience.test.mjs`, `tests/state_migrations.mjs`, `tests/backup_restore.mjs`, `tests/spec_contracts.mjs`.

A criar, com o lote responsável:

- `tests/office_roles_http.test.mjs` — rotas `/api/office/roles`, matriz de permissões e `409 ROLE_ESCALATION`.
- `tests/office_access_migration.test.mjs` — migração aditiva de atribuição e escopo, com backup/restauração (**Lote C**).

Nenhum arquivo de teste existente deve ser renomeado: os registros em `tests/run-all.mjs:533-540,885-892,911-912,179-180,814,819` apontam para os nomes atuais.

## Referências

- `specs/multi-workspace-cloud.md` — isolamento entre escritórios.
- `specs/security-boundaries.md` — RBAC, CSRF, sessão e step-up.
- `specs/process-workspace.md` — carteira e responsáveis atuais.
- `specs/task-management.md` — delegação e filtro “meus itens”.
- `specs/publication-treatment.md` — tratamento e vínculo por OAB atual.
- `specs/email-policy.md` — pipeline transacional e limites de e-mail.
- `docs/development/PLAN_OFFICE_TEAMS_ACCESS.md` — plano de implantação.

## Atualização 6.63.3

Passam a CURRENT os itens abaixo, que as tabelas anteriores desta spec ainda listam como futuros:

- `GET /api/office/access-audit`: auditoria de acesso paginada (`audit.read`).
- `GET/PATCH /api/office/monitoring` (`office.manage`) e `GET/PATCH /api/me/private-monitoring`: OABs do escritório e OABs privadas do próprio membro. O dono do termo privado vem da sessão.
- `GET /api/office/hygiene`: processos que apontam para equipe apagada. É só relatório; não altera nada.
- `GET /api/office/finance/portfolio`: carteira consolidada por responsável (`finance.read`). Ainda sem tela.
- `POST /api/office/principal/transfer`: transferência de titularidade, só pelo titular e com reautenticação. O anterior vira gestor e as sessões dos dois são encerradas. Fora dela, conceder `office_principal` responde `409 PRINCIPAL_TRANSFER_REQUIRED`.
- `409 LAST_MANAGER` e `409 REVISION_CONFLICT` têm código formal.
- `officeStats` no `GET /api/state`: contadores calculados no servidor sobre o estado projetado. O painel ainda usa os seus próprios contadores.
- Campos financeiros do processo não gravam sem `finance.write`.
- **O formulário de processo não pede o que não será gravado.** `publicWorkspace` informa `financeIncluded`, que segue a edição em execução, e não o plano anotado no cadastro do escritório. Sem o Financeiro na edição, ou sem `finance.write` e `office.manage`, o motivo ocupa o lugar de honorários e requisições; valor já cadastrado aparece só para consulta (`financeWriteBlock`, `js/core/plan-access.js`). A secretária sem administração do escritório conta como sem permissão mesmo com `finance.write` avulsa, como no servidor (`preserveSecretaryRestrictedCollections`). A revisão da planilha diz quantos processos têm honorários que não serão gravados, e a importação de JSON, quantos não foram. Se uma tela antiga ainda enviar esses campos, o servidor os devolve como estavam e a tela avisa: processo sem honorários foi salvo sem eles; processo que já os tinha continua como estava, inclusive quando a pessoa apagou o valor (`processFinanceWasRefused`). Testes: `tests/hardening_r41j_revisao41i.test.mjs` e `tests/hardening_r41k_revisao41j.test.mjs`.

Continua FUTURE: tela de permissões finas (B-3), tela da carteira do sócio (E-2) e `409 PROCESS_UNASSIGNED`.

## Atualização 6.63.9

Configurações, Escritório, ganhou a tela de papéis (permissões por risco; papel padrão somente leitura; papel próprio com criar, editar e desativar) e a carteira por responsável, visível para `office.manage` e `finance.read`. O servidor continua decidindo quem concede o quê. Criar, alterar ou desativar papel com permissão sensível (`office.manage`, `roles.manage`, `settings.manage`, `integrations.manage`, `members.manage`), assim como mudar o papel de um membro nesses casos, exige reautenticação: a tela pede a senha e, se a segunda etapa estiver ativa, o código, e repete a ação uma vez. Cancelar ou errar não muda nada e mantém o que foi preenchido; a tela rola até a mensagem, que fica depois da lista de papéis. O pedido começa com o cursor em "Senha de acesso"; o código vem em seguida e é opcional. Testes: `tests/ui_v2_office_roles_portfolio.mjs` e `tests/hardening_r38_routes_xss_storage_calc.test.mjs`.

## Atualização 6.63.11

O painel do escritório mostra a auditoria de acesso (`audit.read` ou `office.manage`) e os processos com equipe excluída (`teams.manage` ou `office.manage`). Só leitura. Teste: `tests/ui_v2_office_roles_portfolio.mjs`.
