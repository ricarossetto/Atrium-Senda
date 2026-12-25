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

Os rótulos reconhecidos são senha, `password`, PIN (também no plural), token, chave de API, `secret` e TOTP. O lugar pode vir no meio, com ou sem preposição: “senha do portal: …”, “senha (gov.br): …”, “Senha INSS: …”. Quanto menos o texto indica que ali há uma senha, mais o valor precisa parecer uma:

| Como está escrito | O que é ocultado |
|---|---|
| “senha: …”, “senha é: …”, “Senha eproc: …” | qualquer valor, menos uma providência (abaixo) |
| “Senhas: …” | o primeiro trecho e os seguintes que tenham cara de senha |
| “Login/Senha: maria / Abc123”, “usuário e senha: …” | os dois valores e os trechos seguintes com cara de senha |
| “senha é …” | qualquer valor, menos palavra de uso comum (“obrigatória”, “pessoal”, “enviada”) |
| “Senha - …”, “Senha Gmail - …” | valor com número ou símbolo; sem eles, só no começo da linha ou do trecho, e menos palavra comum ou providência |
| “Senha alterada: …”, “senha é a mesma do eproc: …” | só o valor com cara de senha |
| “Senha Abc123”, “PIN 4821”, “senha do portal Abc123” | só o valor com cara de senha, até quatro palavras depois do rótulo |
| token e chave com traço, com “é” ou com o lugar sem preposição | só o valor com número ou símbolo |

- **Cara de senha:** pelo menos cinco caracteres, com letra e número ou símbolo, ou de quatro a sete algarismos. Não contam e-mail, endereço de página, data, hora, ano, número de processo, CPF, telefone e sigla de tribunal.
- **Providência:** frase que começa por uma ação ou compromisso do escritório (“ligar para…”, “reunião com…”, “aguardando…”, “cliente não lembra…”) e não tem nenhuma palavra com cara de senha. “Cliente esqueceu a senha do portal: ligar para Leopoldina” continua localizável.

Limites conhecidos:

- continuam visíveis a senha igual a palavra comum depois de “é” ou de traço, a senha só de letras sem separador (“senha pardal”) e a senha em forma de frase que começa por uma providência;
- pode ser ocultada sem ser segredo a palavra com letra e número logo depois de “senha”, como o nome de um programa com a versão.

## Failure semantics

Falha ao ler um blob OCR omite apenas aquele texto derivado e preserva metadata/original. Índice ausente ou inválido é reconstruído do Store e dos blobs cifrados; falha remota da busca mantém o fallback local sem mutação.

## Persistence semantics

Nenhuma persistência oficial nova. O índice vive somente em memória, é sincronizado quando a revision muda e pode ser descartado ou reconstruído sem perda de dados.

## Relevant tests

`tests/full_text_search.mjs`, `tests/hardening_r39b_r3_busca.test.mjs`, `tests/hardening_r39b_r4_busca.test.mjs`, `tests/ui_v2_full_text_search.mjs`, `tests/shared_components.mjs` e `tests/spec_contracts.mjs`.
