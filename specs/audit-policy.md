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
- Cada evento tem um alcance, decidido pelo servidor em `lib/office/audit-scope.mjs`: `office` (quem pode ver a auditoria), `private` (só o titular do registro particular) ou `restricted` (a ação aparece para todos, e o detalhe só para quem a praticou, porque o registro não foi localizado). O alcance enviado pelo navegador é ignorado; a tela informa apenas o tipo e o id do registro.
- O alcance é resolvido pelo registro atual e pelo anterior à gravação: excluir ou mudar o vínculo de um registro particular não revela o que já foi auditado. Eventos antigos, sem alcance gravado, são classificados na leitura e regravados no próximo salvamento.
- A mesma regra vale para tela, busca, assistente, exportação e `GET /api/admin/audit`.
- A exportação sai do servidor, em `GET /api/audit/export`, com sessão e a mesma projeção de acesso de `/api/state`: quem não vê a auditoria recebe `403`. O arquivo JSON informa `total`, `period` (`from`/`to`), `exportedAt`, `retentionLimit` e `detailsHidden` (eventos cujo detalhe não foi exibido para esta pessoa), além de `events`. A tela salva o que estiver pendente antes de pedir o arquivo e, em caso de falha, mostra o erro sem gerar um arquivo parcial.
- O servidor guarda até 1.000 eventos. Os registrados pela tela têm uma cota própria, de até 25 por gravação e 300 no total, para que nunca expulsem os registrados pelo servidor; dentro de cada grupo ficam os mais recentes. `retentionLimit` informa o limite total. O navegador mantém até 1.000.
- CPF e CNPJ são mascarados na gravação, na leitura e na tela (`js/core/tax-id-mask.js`). A auditoria de credencial registra só que a chave foi atualizada ou removida, sem parte dela.

## Allowed operations

- Acrescentar evento com ação, detalhe minimizado, ator e timestamp.
- Filtrar, buscar e exportar o conjunto oficial.

## Forbidden operations

- Segredos, tokens, conteúdo excessivo ou PII desnecessária no detail.
- UI inventar ator para operação que o servidor conhece.
- Citar processo, cliente ou termo de monitoramento particular em evento visível ao escritório.
- Reordenar ou apagar silenciosamente para acomodar apresentação.

## State model

Entradas imutáveis por ID com `at`, `action`, `detail` e `actor`; os limites de retenção são aplicados pelo servidor ao gravar.

## Security boundary

Detalhes são escapados na UI e minimizados antes da persistência; export respeita o ledger visível/oficial sem executar HTML.

## Failure semantics

Falha da mutação principal não deve gerar audit de sucesso; operações atômicas não deixam entrada órfã.

## Persistence semantics

Audit integra o estado revisionado ou append autoritativo do servidor, conforme o fluxo existente.

## Relevant tests

`tests/hardening_r40b_auditoria.test.mjs`, `tests/audit_feature.mjs`, `tests/ui_v2_audit.mjs`, `tests/ui_v2_audit_accessibility.mjs`, `tests/ui_v2_audit_pagination.mjs`, `tests/contacts_feature.mjs`.
