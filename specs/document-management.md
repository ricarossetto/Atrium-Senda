# Documentos

Status: **CURRENT** para catálogo/gerador, acervo binário, preview seguro, extração local supervisionada e conversão textual para PDF; **FUTURE** para classificação, versionamento e colaboração avançada.

## Purpose

Definir o contrato do gerador de minutas e do acervo documental vinculado a clientes/contatos e processos, incluindo derivados locais supervisionados sem misturar texto jurídico gerado, originais binários e resultados de extração.

## Canonical authority

`js/features/documents.js`, `lib/documents/document-service.mjs`, `lib/documents/document-storage-provider.mjs`, `lib/documents/document-intelligence.mjs`, as rotas `/api/documents*` de `server.mjs`, `state.documents` e os nove generators oficiais.

## Invariants

- Ao preparar o nome de arquivo, `sanitizeDocumentFilename` substitui também U+200B, U+200C, U+200D, U+2060 e U+FEFF por hífen. Cobertura em `tests/hardening_r78b_document_filename.test.mjs`.

- Existe uma única `createDocumentsFeature`, com 9 tipos, 4 aliases e 5 cards de catálogo.
- Textos jurídicos permanecem byte a byte protegidos por hashes; preview continua temporário.
- Metadata oficial vive em `state.documents`; bytes nunca são duplicados dentro do estado.
- Cada documento pertence diretamente a exatamente um `contact` ou `process` existente.
- Conteúdo idêntico usa um único blob SHA-256, mesmo quando há referências legítimas por proprietários distintos.
- Regras documentais dependem do contrato `put/get/exists/delete/metadata/health` (com `list` no provider local, para conferência), não de paths ou filesystem; o provider CURRENT é local, privado e cifrado.
- Soft delete precede a exclusão permanente; restore não recria nem altera os bytes.
- A exclusão permanente redige o nome e o nome original do documento purgado em todas as entradas de auditoria que os citem, inclusive a origem de um PDF derivado, sem redigir documentos ativos nem eventos não relacionados. Ao purgar o PDF derivado, o vínculo `sourceDocumentId` é preenchido nas entradas legadas que não o tenham; entrada legada de derivado já ausente só redige o sufixo de origem quando não resta outro documento com o mesmo nome, preservando-se na ambiguidade.
- Padrões de nome aceitam somente `{processo}`, `{cliente}`, `{tipo}`, `{data}`, `{tribunal}` e `{oab}`.
- Preview, OCR e conversão são sempre ações explícitas; renderizar o acervo não inicia processamento.
- OCR nunca substitui o original: o texto derivado usa blob cifrado próprio e metadata rastreia source, checksum, data, motor/versão, idioma, páginas e supervisão.
- Preview decide o formato por magic bytes/conteúdo, não por MIME fornecido pelo navegador, e nunca executa HTML, SVG ou script.
- O acervo renderiza no máximo uma página por vez (padrão 100 por página; opções 100, 500 ou 1000 no rodapé) para preservar a responsividade com milhares de metadatas. Paginação é preferência de apresentação local, sem Store paralelo, revision, request, auditoria ou timer: filtros de Ativos/Lixeira e de proprietário resetam para a página 1; a navegação entre páginas a preserva. O contador do cabeçalho segue exibindo o total do recorte; o foco profundo (`focusDocument`) ajusta a página do documento.
- Na lista do acervo, o nome do arquivo e o aviso de arquivo indisponível aparecem inteiros, com quebra de linha. O leiaute segue a largura do acervo, e não a da janela, porque o menu lateral pode estar recolhido: até 1100 px, as ações ficam abaixo do texto; até 860 px, o formulário de envio fica acima da lista.
- Conversão PDF deste contrato aceita somente texto UTF-8/Markdown inerte e cria novo documento derivado; não promete conversão universal.

## Allowed operations

- Selecionar tipo/contato/processo, gerar preview, editar temporariamente, copiar e baixar `.md`.
- Fazer upload explícito de até 20 MB para cliente/contato ou processo existente.
- Baixar, mover para a lixeira, restaurar e, após confirmação explícita, excluir permanentemente.
- Configurar um padrão de nome de escritório por usuário administrador; sem padrão, preservar o nome original sanitizado.
- Gerar preview inerte de texto UTF-8, PNG, JPEG e WebP; renderizar somente a primeira página de PDF quando Poppler local estiver disponível.
- Extrair texto nativo sem processo externo e executar OCR local explícito em imagens/PDF quando Tesseract (e, para PDF, Poppler) estiver configurado.
- Criar PDF determinístico a partir de texto UTF-8/Markdown inerte como novo documento do mesmo owner.
- Gerar explicitamente, no processo TJRS, um caderno processual derivado do snapshot: índice e um PDF por andamento, todos identificados como derivados, cifrados no provider documental e vinculados ao processo.

## Forbidden operations

- Alterar texto jurídico ou hashes para acomodar UI.
- Sobrescrever silenciosamente conteúdo com mesmo nome ou duplicar o mesmo conteúdo para o mesmo proprietário.
- Persistir bytes ou base64 em `state.documents`, audit, logs, URL ou DOM persistente.
- Expor o diretório de blobs como conteúdo estático ou aceitar traversal no nome/caminho.
- Destruir bytes no soft delete; purgar sem confirmação explícita e sem registro de auditoria.
- Enviar arquivo, página ou texto de cliente a OCR cloud/terceiro, iniciar OCR automático ou usar shell para montar comandos.
- Exibir PDF original, HTML ou SVG como conteúdo ativo; confiar apenas em extensão/MIME; prometer conversão de Office ou qualquer formato arbitrário.
- Apresentar um PDF derivado de andamento como peça original, certidão ou cópia autenticada dos autos.
- FUTURE: classificação automática, versionamento, assinatura, DOCX gerado ou edição colaborativa.

## State model

`state.documents[]` contém, no mínimo: `id`, `name`, `originalName`, `mime`, `size`, `createdAt`, `updatedAt`, `documentDate`, `ownerType`, `ownerId`, `documentType`, `deletedAt`, `deletedBy` e `checksum`. Extrações usam `intelligence.ocr` com referência ao source e ao checksum cifrado do texto, sem incluir o próprio texto. PDFs derivados usam `sourceDocumentId` e `derivation`. `settings.documentNamingTemplate` contém apenas o template validado. Bytes são referenciados pelo checksum e não integram o estado público.

## Security boundary

O servidor é autoridade de ownership, naming, checksum, deduplicação, revisão, lixeira, restore, purge e derivados. O provider CURRENT grava blobs AES-256-GCM no diretório privado de dados com temp+rename e valida checksum sem aceitar traversal; downloads exigem sessão e usam attachment com `application/octet-stream`. Preview aplica `nosniff`, CSP sandbox e somente tipos allowlisted. Processos locais são chamados sem shell, com argumentos separados, temporário privado, limites e cleanup. Toda mutação exige CSRF e revisão atual. Presenter não contém generators nem acessa storage diretamente.

## Failure semantics

Owner ausente/inválido, payload vazio, limite excedido, placeholder desconhecido, checksum duplicado no mesmo owner, colisão de nome, revisão obsoleta e transição inválida falham sem sobrescrever metadata ou bytes existentes. Documento na lixeira não pode ser baixado nem processado antes de restore. Motor OCR/Poppler ausente retorna indisponibilidade operacional clara; formato não suportado retorna 415. Falha de persistência pode deixar somente blob órfão criptografado, nunca apagar referência confirmada.

## Persistence semantics

Metadata e auditoria são gravadas atomicamente no estado criptografado com revisão. Original, texto extraído e PDF derivado são blobs distintos endereçados por checksum; nenhum derivado substitui o source. Um blob só é removido após a metadata ter sido purgada e quando não houver qualquer outra referência ao checksum.

### Restauração de cópia de segurança

- A cópia leva os dados dos documentos, não os arquivos. Ao restaurar, o servidor compara os dois lados antes de gravar e informa os totais na resposta, em `documents` (`unavailable`, `orphans`, `orphanBytes`), e na auditoria.
- Documento sem arquivo recebe `contentUnavailableAt`. Baixar, visualizar, extrair texto ou gerar PDF responde `410` com a orientação. Enviar o mesmo conteúdo para o mesmo proprietário devolve o arquivo ao registro existente. Texto extraído cujo arquivo não existe é removido dos dados, porque pode ser refeito.
- Arquivo sem documento continua cifrado em disco. Os dados do documento que saiu do acervo ficam cifrados em `recovery/orphan-documents.json`, só para identificar o arquivo e dizer se ele é particular.
- `GET /api/system/backup/orphan-documents` lista esses arquivos; `POST …/recover` devolve o documento ao acervo e `POST …/delete` exclui o arquivo definitivamente. As três rotas são só do administrador principal; as duas últimas exigem CSRF e confirmação de senha, conferem de novo a referência dentro da fila de gravação e entram na auditoria. Documento particular de outra pessoa aparece sem nome. O registro da exclusão na auditoria traz só o começo do código do arquivo, nunca o nome.
- Vincular um arquivo ao acervo abre o conteúdo a quem vê o registro escolhido. Por isso `recover` recusa com `409`, e a lista devolve `recoverable: false` com o motivo em `note`, quando:
  - o arquivo não tem dados guardados (por exemplo, depois de restaurar sobre um acervo que não abriu): pode ser de documento particular;
  - o mesmo arquivo é usado por um documento particular e por outro do escritório;
  - o documento é particular e, no acervo atual, o vínculo dele não existe mais ou não é particular da mesma pessoa.
- Nesses casos o arquivo só pode ser excluído. Quem tem o original pode enviá-lo de novo pelo caminho normal, que aplica o sigilo do registro escolhido.
- Lista ilegível não é lista vazia: `GET` informa em `warning`, `recover` responde `423` e a lista não é regravada. Na restauração seguinte, ela é guardada como `recovery/orphan-documents-corrupt-*.json` antes de começar outra (`documents.preservedList`); se isso falhar, a restauração é cancelada com `503`.
- Arquivo sem dados conhecidos só entra na lista depois de 10 minutos, para não confundir com extração ou conversão em andamento.

## Relevant tests

`tests/hardening_r39_restauracao.test.mjs`, `tests/hardening_r39b_r2_documentos.test.mjs`, `tests/hardening_r39b_r12_telas.test.mjs`,

`tests/documents_feature.mjs`, `tests/document_type_ids.mjs`, `tests/document_storage_provider.mjs`, `tests/document_storage.mjs`, `tests/document_intelligence.mjs`, `tests/ui_v2_documents.mjs`, `tests/ui_v2_documents_accessibility.mjs`, `tests/ui_v2_document_storage.mjs`, `tests/ui_v2_document_intelligence.mjs`, `tests/visual_ui_v2_documents.mjs`, `tests/ui_v2_documents_pagination.mjs` e `tests/state_migrations.mjs`.
