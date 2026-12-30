# Política de auditoria

Status: **CURRENT**

## Purpose

Manter ledger de ações relevantes com ator autoritativo, minimização de PII e exportação fiel.

## Canonical authority

`js/core/store.js`, `js/features/audit.js`, `server.mjs`, `lib/office/audit-scope.mjs` (alcance de cada evento), `lib/http/audit-export-route.mjs` (exportação) e `js/views/ui-v2/audit-presenter.js`.

## Invariants

- Novos registros são ordenados do mais recente para o mais antigo.
- Backend usa ator autenticado em mutações autoritativas.
- Filtros/busca/exportação não mutam o ledger.
- O ledger renderiza no máximo uma página por vez (padrão 100 por página; opções 100, 500 ou 1000 no rodapé) para preservar a responsividade com milhares de eventos, sem reordenar nem apagar. Paginação é preferência de apresentação local: filtros, busca e tamanho resetam para a página 1; a navegação entre páginas a preserva. A exportação não depende da página nem da janela do navegador.
- Audit de contatos não inclui CPF/RG/telefone/e-mail/endereço/notas.
- Cada evento tem um alcance, decidido pelo servidor em `lib/office/audit-scope.mjs`: `office` (quem pode ver a auditoria), `private` (só o titular do registro particular) ou `restricted` (a ação aparece para todos, e o detalhe só para quem a praticou, porque não há como afirmar que o texto é do escritório). O alcance enviado pelo navegador é ignorado; a tela informa apenas o tipo e o id do registro (`entityType`/`entityId`).
- **O padrão é `restricted`.** Um evento só é `office` em três casos: aponta para um registro do escritório; a ação está em `OFFICE_ACTIONS`, a lista de ações que nunca citam registro (configuração, equipe, integração, contagens); ou cada trecho do texto foi reconhecido como registro do escritório ou como texto do próprio sistema. Ação nova que não informa o registro nem está na lista sai com o detalhe restrito.
- Toda rota que grava evento sobre registro informa os registros citados com `auditRecords(['task', id], ['publication', id])`. O primeiro fica no evento; os demais servem só para decidir o alcance, e um particular entre eles torna o evento particular. Tarefa ou compromisso recém-criado segue a publicação de origem. Ação em lote gera um evento para cada dono (`groupIdsByAuditScope`).
- O vínculo informado pelo servidor vale por si. O informado pelo navegador é conferido com o texto: se o texto traz número ou título de registro particular, o evento é particular. Número que não está no acervo, como o de um processo apensado, não oculta o evento ligado a registro do escritório, desde que o texto não traga nome, título ou número particular em nenhum ponto. O número de processo particular excluído continua conhecido pela lista de processos excluídos.
- Sem vínculo (eventos antigos e abas na versão anterior), o número do processo não basta: o CNJ de um processo do escritório não libera o título, o cliente ou o motivo que vem junto. Título de registro particular torna o evento particular; trecho não reconhecido, ou nome igual nos dois acervos, deixa o detalhe restrito. Três formatos de versões anteriores apontam o registro sem o vínculo: boletim com a lista completa de publicações (até dez), andamento manual que ainda está gravado em um único processo com aquele número e atendimento com cliente e serviço iguais aos do cadastro. Se o registro mudou, foi excluído ou a lista veio cortada, o detalhe continua restrito.
- Classificar lê o acervo uma vez por gravação ou leitura, e não uma vez por evento. Evento já marcado pela regra atual (`scopeVersion`, `AUDIT_SCOPE_VERSION`) não é relido. Marca de regra anterior, feita por versões de teste da 3.6.1, é refeita uma vez: a de escritório que não se confirma passa a particular ou restrita, e a restrita só muda se o evento for comprovadamente do escritório. Marca particular e evento em que o servidor gravou o registro não mudam. Ao corrigir uma regra que marcava `office` indevidamente, aumente a versão.
- O alcance é resolvido pelo registro atual e pelo anterior à gravação: excluir ou mudar o vínculo de um registro particular não revela o que já foi auditado. Eventos antigos, sem alcance gravado, são classificados na leitura e regravados no próximo salvamento.
- A mesma regra vale para tela, busca, assistente, exportação e `GET /api/admin/audit`.
- “Exportar registro completo” só aparece para quem o servidor atende: administração, `audit.read` ou `office.manage`, e nunca a secretaria sem administração.
- A exportação sai do servidor, em `GET /api/audit/export`, com sessão e a mesma projeção de acesso de `/api/state`: quem não vê a auditoria recebe `403`. O arquivo JSON informa `total`, `period` (`from`/`to`), `exportedAt`, `retentionLimit` e `detailsHidden` (eventos cujo detalhe não foi exibido para esta pessoa), além de `events`. A tela salva o que estiver pendente antes de pedir o arquivo. Se a gravação não for confirmada, se o servidor recusar ou se a resposta vier incompleta, ela mostra o erro e nenhum arquivo é gerado.
- O servidor guarda até 1.000 eventos. Os registrados pela tela têm uma cota própria, de até 25 por gravação e 300 no total, para que nunca expulsem os registrados pelo servidor; dentro de cada grupo ficam os mais recentes. `retentionLimit` informa o limite total. O navegador mantém até 1.000.
- CPF e CNPJ são mascarados na gravação, na leitura e na tela (`js/core/tax-id-mask.js`), com pontuação completa ou parcial, com espaço, tabulação, traço ou barra entre os grupos, ou só com dígitos. Fora da pontuação usual, a sequência precisa ter dígitos verificadores válidos, para não esconder protocolo ou valor. A auditoria de credencial registra só que a chave foi atualizada ou removida, sem parte dela.

## Allowed operations

- Acrescentar evento com ação, detalhe minimizado, ator e timestamp.
- Filtrar, buscar e exportar o conjunto oficial.

## Forbidden operations

- Segredos, tokens, conteúdo excessivo ou PII desnecessária no detail.
- UI inventar ator para operação que o servidor conhece.
- Citar processo, cliente ou termo de monitoramento particular em evento visível ao escritório.
- Gravar evento de registro sem `auditRecords` nem inclusão em `OFFICE_ACTIONS`. O contrato em `tests/hardening_r40c_auditoria.test.mjs` percorre o código e recusa a omissão.
- Reordenar ou apagar silenciosamente para acomodar apresentação.

## State model

Entradas imutáveis por ID com `at`, `action`, `detail` e `actor`; os limites de retenção são aplicados pelo servidor ao gravar.

O servidor atribui `actor` e `at` ao evento enviado pela tela: o autor é o da sessão, e todos os eventos da mesma gravação têm o mesmo horário.

## Security boundary

Detalhes são escapados na UI e minimizados antes da persistência; export respeita o ledger visível/oficial sem executar HTML.

## Failure semantics

Falha da mutação principal não deve gerar audit de sucesso; operações atômicas não deixam entrada órfã.

## Persistence semantics

Audit integra o estado revisionado ou append autoritativo do servidor, conforme o fluxo existente.

## Relevant tests

`tests/hardening_r41b_telas.test.mjs`, `tests/hardening_r40d_auditoria.test.mjs`, `tests/hardening_r40c_auditoria.test.mjs`, `tests/hardening_r40c_exportacao.test.mjs`, `tests/hardening_r40b_auditoria.test.mjs`, `tests/audit_feature.mjs`, `tests/ui_v2_audit.mjs`, `tests/ui_v2_audit_accessibility.mjs`, `tests/ui_v2_audit_pagination.mjs`, `tests/contacts_feature.mjs`.
