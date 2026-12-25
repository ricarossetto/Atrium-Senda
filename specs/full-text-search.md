# Busca global full-text

Status: **CURRENT**

## Purpose

Localizar conteúdo jurídico e operacional já autorizado em Processos, Contatos, Publicações, Tarefas, Documentos/OCR, Prompts e metadados apropriados de Auditoria.

## Canonical authority

`lib/search-index.mjs`, `lib/search-secrets.mjs` (ocultação de senhas e chaves), `server.mjs`, `js/components/global-search.js` e `js/portal.js`.

## Invariants

- O índice é DERIVED / REBUILDABLE e nunca é fonte de verdade.
- O Store cifrado continua sendo a autoridade oficial; blobs OCR continuam cifrados no acervo documental.
- Cada resultado contém tipo, título, contexto, snippet, campo encontrado e relevância.
- A sincronização usa a revision oficial e reaproveita entradas inalteradas quando seguro.

## Allowed operations

- Busca autenticada por conteúdo local já autorizado.
- Sincronização derivada sob demanda e reconstrução explícita por administrador.
- Destaque visual somente depois de escapar título, contexto e snippet.

## Forbidden operations

- Persistir um segundo Store, substituir o JSON cifrado por SQLite ou tratar o índice como autoridade.
- Indexar credenciais, chaves, tokens, senhas, TOTP, dados de sessão ou conteúdo apagado.
- Executar HTML de resultados, enviar conteúdo a serviço externo ou alterar registros ao pesquisar/reconstruir.

## State model

Snapshot em memória, versionado, ligado à revision oficial e composto por entradas derivadas. Ausência, versão inválida ou corrupção lógica dispara rebuild; nenhuma cópia plaintext é gravada em disco.

## Security boundary

`/api/search` exige sessão autenticada. `/api/search/rebuild` exige administrador e CSRF. Campos são selecionados por allowlist e a UI escapa todo texto antes do highlight.

Credenciais, chaves, tokens, senhas, TOTP e dados de sessão não são fontes do índice.

Quando um texto do escritório traz um segredo (“senha: …”, `token=…`, chave privada, `otpauth://`), só o valor é trocado por `[oculto]` antes de indexar. O registro e o resto do texto continuam localizáveis, e o valor não aparece em resultado, título nem trecho. Entre aspas, o valor termina com elas. Sem aspas, vai até o fim da linha ou o próximo separador: pontuação seguida de espaço (`,` `;` `.` `)` `]` `|`), ou traço, barra e ponto médio entre espaços. Isso cobre senha em blocos ou em frase (“senha: abcd efgh ijkl mnop”) e pode ocultar palavras comuns escritas depois dela sem separador. Em chave, token e TOTP, que o sistema gera, uma palavra de ligação (“e”, “para”, “com”) também encerra o valor. Identificador com segredo não é indexado.

Os rótulos reconhecidos são senha, `password`, PIN, token, chave de API, `secret` e TOTP, também com o lugar no meio: “senha do portal: …”, “PIN do certificado: …”, “senha (gov.br): …”. Com traço ou com “é”, a primeira palavra do valor decide, porque a frase pode ser comum:

- valor com número ou símbolo é sempre ocultado (“senha é Abc123”, “Token - 5932-77”);
- em “senha é …”, qualquer outra palavra também é ocultada, menos as de uso comum (“obrigatória”, “pessoal”, “enviada”);
- em “Senha - …” sem número nem símbolo, o valor só é ocultado no começo da linha ou do trecho. “Redefinir senha - ligar para o cliente” continua localizável;
- para token e chave com traço ou “é”, só é ocultado o valor com número ou símbolo.

Uma senha igual a uma palavra comum, escrita com “é” ou com traço, continua visível.

## Failure semantics

Falha ao ler um blob OCR omite apenas aquele texto derivado e preserva metadata/original. Índice ausente ou inválido é reconstruído do Store e dos blobs cifrados; falha remota da busca mantém o fallback local sem mutação.

## Persistence semantics

Nenhuma persistência oficial nova. O índice vive somente em memória, é sincronizado quando a revision muda e pode ser descartado ou reconstruído sem perda de dados.

## Relevant tests

`tests/full_text_search.mjs`, `tests/hardening_r39b_r3_busca.test.mjs`, `tests/ui_v2_full_text_search.mjs`, `tests/shared_components.mjs` e `tests/spec_contracts.mjs`.
