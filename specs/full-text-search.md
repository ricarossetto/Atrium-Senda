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

A troca não deixa parêntese nem colchete sem par. O sinal que fecha o próprio valor sai com ele: “1234 (Benedito)” vira “[oculto]”. Se o valor termina no meio de um parêntese, o resto continua, com o par refeito: “1234 (Benedito, esposa)” vira “[oculto] (…, esposa)”. O que já não tinha par na linha, como o de “a)”, fica como está.

O texto pode ser hostil, e a indexação roda na linha que atende todos os escritórios: o custo de ocultar e de normalizar cresce junto com o tamanho, com qualquer conteúdo. Regra nova não pode procurar até o fim da linha a partir de cada posição, nem devolver espaços ou letras um a um e reler o que vem depois (`tests/hardening_r39b_r6_busca_tempo.test.mjs` e `tests/hardening_r39b_r9_busca_tempo.test.mjs`). As expressões são montadas por `prepareSecretHiding` antes de o servidor aceitar conexões: a partida demora cerca de um segundo a mais, e a primeira busca não para ninguém. A indexação faz uma pausa a cada 150 registros ou 15 milésimos de trabalho seguido, o que vier antes, para atender os outros pedidos. O teste de uma regra precisa de um final com outra palavra depois da repetição: é ele que mostra a releitura. Acentos além do trigésimo na mesma letra são desconsiderados (`lib/bounded-normalize.mjs`). O limite vale para todo texto normalizado no servidor, e não só na busca: módulo de `lib/`, `collector/` ou `server.mjs` não chama `normalize` direto (`tests/hardening_r39b_r7_acentos_tempo.test.mjs`). Três módulos de `js/core/` que o servidor carrega normalizam sem limite, porque são os mesmos da tela e não importam `lib/`: o servidor só chega à normalização de `client-reconciliation.js` por `lib/contacts/client-links.mjs` e à de `task-model-name.js` por `lib/tasks/task-catalog-guard.mjs`, que limitam os acentos antes, e não usa a de `contact-identity.js`. Função ou módulo novo por esse caminho reprova em `tests/hardening_r39b_r8_normalize.test.mjs` até ser conferido. Essa guarda segue os imports escritos por extenso; `tests/hardening_r39b_r9_normalize.test.mjs` cobre os outros jeitos de carregar: `import()` com URL, variável, `data:` ou comentário antes do parêntese, `createRequire`, `vm`, `node:worker_threads` com qualquer nome, `eval` e `Function` chamados ou guardados em variável, `child_process`, `fork` e outro uso do Node, e o nome de um arquivo de `js/`, inclusive em `export const`. Cada uso conhecido está listado no teste com o motivo. A exceção que normaliza sem limite é `js/office-data.js`, executado por `lib/office/office-defaults.mjs`: ele não recebe texto de fora, só trata os dados de fábrica do próprio arquivo, e a função que normaliza não chega ao servidor. As duas guardas leem o código-fonte, sem entender o que ele faz. Ainda precisam ser vistos na revisão o caminho montado por partes e lido como arquivo comum, o programa de fora que recebe um arquivo de `js/`, e `eval` ou `Function` obtidos sem escrever o nome, como por `constructor` guardado em variável ou nome montado por partes. Comentário no fim de uma linha com uma dessas formas, como `import(x)`, também reprova: na dúvida, a guarda acusa.

Os rótulos reconhecidos são senha, `password`, PIN (também no plural), token, chave de API (`api key`), `secret` e TOTP. `pwd:`, `Pass:` e “código de acesso:” não são rótulos: o que vem depois continua visível.

O lugar pode vir no meio. Com preposição ou entre parênteses, vale qualquer nome: “senha do portal: …”, “senha do Meu INSS (cliente) - …”. Sem preposição, só vale o acesso conhecido (`KNOWN_PLACE`: eproc, PJe, INSS, gov.br, Gmail, portal, certificado e semelhantes), ou alguns deles juntos (“Senha INSS e gov.br: …”, “Senha eproc/PJe: …”), escrito onde começa uma anotação: no começo da linha ou do trecho, depois de quem acessa (“CPF 000.000.000-00 senha gov.br: …”, e-mail, “Login: …”) ou de uma frase que entrega a senha (“Seguem as senhas: …”, “Estas são as senhas: …”, “Anotar senha INSS: …”, “Pode anotar as senhas: …”, “Favor guardar as senhas: …”). “Guardar a senha INSS: …”, no começo da frase ou depois de “pode” ou “lembrar de”, também entrega, mas só com o nome do acesso. “Dever de guardar as senhas: …”, “sem anotar as senhas: …”, “não são as senhas: …” e “o alvo são as senhas: …” não entregam nada: a senha é o assunto. Outra palavra (“senha bancária: fraude…”) ou o acesso no meio de uma frase (“Falta senha INSS: Benedito ficou…”) é assunto do texto, e só some o valor com cara de senha.

O traço, o marcador ou o número de item entre o rótulo e o valor (“Senha Nubank:” e, na linha de baixo, “- Abc123”, “▪ Abc123”, “1. Abc123” ou “[1] Abc123”) não faz parte da senha e continua no texto. Também são marcas `>>`, `-->`, `⇒`, `~`, `★`, `#`, `#2` e `{2}`. Seta, `=`, `>`, `+`, `~` e `#` só são marcadores com espaço depois: em “+abc”, o sinal pode ser da senha. “Senha -> …” e “Senha --> …” valem como “senha: …”, e a seta desenhada (→ ou ⇒) e “>>” entre espaços, como o traço. Marca sozinha, sem nada depois, continua no texto e não encerra a lista. Depois de seta ou traço, a etapa seguinte de um roteiro também continua: “Passo 1: senha → passo 2: token”, “senha → código por SMS”. Só vale a etapa conhecida (`STEP` e `STEP_OBJECT`): em “Senha - acesso de cavalo azul”, o valor é ocultado. O número do item ou o nome do acesso na mesma linha do rótulo (“Senha -> 1. Abc123”, “Senha >> INSS - Abc123”) também continua, quando o que vem depois tem cara de senha ou, depois de seta, não é palavra comum. Depois de seta, também é ocultada a palavra com letra e cara de senha entre as cinco seguintes (“Senha >> INSS / Abc123”).

Quanto menos o texto indica que ali há uma senha, mais o valor precisa parecer uma:

| Como está escrito | O que é ocultado |
|---|---|
| “senha: …”, “senha é: …”, “senhas são: …”, “Senha eproc: …” | qualquer valor, menos uma providência (abaixo) |
| “senha é a seguinte: …”, “senha é o seguinte: …”, “senha será a seguinte: …”, “senha é esta: …”, “senhas são as seguintes: …”, com dois pontos ou traço | o mesmo. Em “a regra da senha é a seguinte: …” e “a tese sobre a senha é a seguinte: …”, só o valor com cara de senha |
| “senha é a seguinte …”, sem sinal nenhum | uma palavra só, que não seja de uso comum nem complete a frase (“a seguinte questão”, “prova”, “barreira”; lista em `ANNOUNCED_NOUN`), ou o valor com número ou símbolo. “A senha é a seguinte etapa do processo” é frase |
| “A senha é a seguinte” no fim da linha, com o valor embaixo | o mesmo, com até uma linha em branco no meio. Com traço no fim (“as seguintes -”), qualquer valor, menos uma providência. No plural, a lista continua nas linhas seguintes |
| “Senhas: …” | o primeiro trecho e os seguintes que tenham cara de senha. Telefone e intervalo não têm (abaixo) |
| “Senhas:” e uma por linha | a primeira linha e cada linha seguinte de uma palavra só, com cara de senha, numerada (“2. …”, “2 - …”, “b) …”, “(2) …”, “[2] …”, “{2} …”, “#2 …”, “2º …”, “II - …”) ou depois do nome do acesso (“gov.br: …”, “eproc - …”, “eproc -> …”), com ou sem marcador antes (`-`, `->`, `-->`, `=`, `>`, `>>`, `+`, `~`, `#`, “•”, “▪”, “★”). O número do item, o traço ou marcador e o nome do acesso continuam. A lista termina na linha em branco ou na primeira que não seja assim. A linha com telefone e DDD não a encerra, e continua inteira só quando não traz mais nada, ou quando o resto não tem nome de acesso com sinal, número de item nem palavra com cara de senha (“Osvaldo (51) 99999-8888”). Em “gov.br: Abc123, celular (51) 99999-8888”, a senha é ocultada |
| “Login/Senha: maria / Abc123”, “usuário e senha: …” | os dois valores e os trechos seguintes com cara de senha |
| “senha é …” | qualquer valor, menos palavra de uso comum (“obrigatória”, “pessoal”, “enviada”) |
| “Senha - …”, “Senha Gmail - …” | valor com número ou símbolo; sem eles, só no começo da linha ou do trecho, e menos palavra comum ou providência |
| “Senha alterada: …”, “senha bancária: …”, “senha é a mesma do eproc: …” | só o valor com cara de senha. O que tem só algarismos precisa vir depois de “é”, estar sozinho ou ser seguido de outro número (“1234 5678”, “1234/5678”, “1234-5678”), de parênteses ou da situação no singular (“4821 atualizada hoje”, “4821 atualizada até dezembro”, “1234 ativa”, “010180 ok”). São quantidade, e continuam, “1234 clientes lesados”, “1234 (mil) ações”, “1234 atualizado pelo IPCA”, “1234 atualizado até 2024”, “1234 atualizado até hoje”, “até ontem”, “até esta data” ou “até a data…”, no masculino, e “1234 atualizada até a data do pagamento”; “1234/2020” e “1234-2020” são número com o ano |
| “Senha Abc123”, “PIN 4821”, “senha do portal Abc123” | só o valor com cara de senha, até quatro palavras depois do rótulo |
| token e chave com traço, com “é” ou com o lugar sem preposição | só o valor com número ou símbolo |

- **Cara de senha:** pelo menos cinco caracteres, com letra e número ou símbolo, ou de quatro a oito algarismos. Não contam e-mail, endereço de página, data, hora, ano, telefone com mais de oito algarismos, CPF, sigla de tribunal, lei e julgado (“CDC/2002”, “REsp 1633785/SP”, “Tema 1061/STJ”). Só algarismos também não contam depois de palavras como processo, protocolo, REsp, OAB e CPF.
- **Dois números com traço ou barra** (“1234-5678”) também são telefone ou intervalo. Fora do primeiro trecho de uma lista, só contam sozinhos, com outro par, com a situação da senha ou depois do nome do acesso (“eproc 1234-5678”). Não contam com DDD, junto de “telefone”, “fone”, “WhatsApp”, “celular” ou “ramal”, nem logo depois de um telefone (“fones 4004-0001 / 4004-0002”). Isso vale para o par de números: a senha escrita na mesma linha do telefone é sempre conferida. Em “Senhas emitidas: 1000-1500” e “Distribuição de senhas: 1000-1500”, no plural, o par é um intervalo. “Senhas disponíveis”, “senhas do dia” e “lista de senhas” servem às duas coisas: ali só continua o intervalo redondo, em ordem e de dezena a dezena (“1000-1500”, “1001-1500”, “1-80”); “1234-5678” é ocultado.
- **Número de processo** no padrão do CNJ nunca é ocultado quando está sozinho.
- **Data** é ocultada em “senha: 12/03/1980”, porque data de nascimento é senha comum. Continua visível depois de token ou chave, do acesso sem preposição (“Senha INSS: 12/03/2027”) e em “vencimento da senha: …”.
- **Providência:** frase que começa por uma ação ou compromisso do escritório, tem palavra de ligação (“ligar para…”, “reunião com…”, “pedir ao…”) ou diz com quem é (“aguardando o cliente…”, “cliente não lembra…”) e não tem nenhuma palavra com cara de senha. “Cliente esqueceu a senha do portal: ligar para Leopoldina” continua localizável; “Senha: consulta azul 99” é ocultada.

Limite de custo: ele é proporcional, e não nulo. Texto comum leva perto de 1 milésimo de segundo por 100 mil caracteres. Texto feito só de “senha do ” leva 0,2 segundo por 100 mil e, por estimativa, 2 segundos para 1 milhão, o máximo de um campo indexado. O custo se soma entre registros: dez tarefas com 40 mil caracteres desses levam 0,38 segundo, e cinco, 0,23. A soma é o tempo de quem busca; com a pausa, as outras pessoas esperam só o registro mais longo, porque não há pausa no meio de um registro.

Limites conhecidos:

- continuam visíveis a senha igual a palavra comum depois de “é” ou de traço, a senha só de letras sem separador (“senha pardal”), a senha em forma de frase que começa por uma providência com palavra de ligação, a senha só de letras depois de um nome que não é acesso conhecido (“Senha cliente: pardal”) ou no meio da frase (“cliente Benedito senha INSS: pardal”, “o cliente informou as senhas: pardal”), a de números seguida de outra anotação depois desse nome (“Senha banco: 1234 do Benedito”), a de várias palavras comuns a partir da segunda linha de uma lista sem número nem nome do acesso, a que vem depois do nome do acesso, ou do número do item na mesma linha, em “Senha:” ou “Senha -” no singular, só de letras (“Senha: eproc - pardal”), a da segunda linha em diante depois de “Senha:” no singular, a lista em que só um espaço separa o número da senha (“1 pardal”), a da segunda linha em diante quando a primeira senha está na mesma linha de “Senhas:” sem número de item (“Senhas: pardal” e, embaixo, “- rubro”), a não ser que tenha cara de senha, a de “Guardar as senhas: pardal”, porque sem o nome do acesso a frase não se distingue do dever de guarda, a de várias palavras depois de “a seguinte” sem sinal, na mesma linha ou na de baixo, a que é igual a uma palavra de `ANNOUNCED_NOUN` (“a senha é a seguinte prova”), a que se anota com as mesmas palavras de uma etapa de roteiro (“Senha → código do cliente”), os pares redondos anotados como “senhas do dia: 1230-4560”, a de números seguida de “atualizado até hoje”, “até ontem” ou “até esta data”, no masculino, depois de um nome que não é acesso conhecido (“Senha Nubank: 4821 atualizado até hoje”), a que vem depois de “>” na mesma linha (“Senha > pardal”), o par de números sem separador depois do rótulo (“Senha 1234-5678”), a que vem depois de outros jeitos de pedir ou contar (“antes de anotar as senhas: pardal”, “tem de anotar…”, “precisa guardar a senha INSS: pardal”, “a senha foi a seguinte: pardal”), a de números cuja anotação fala em tabela ou índice de correção (“Senha Nubank: 4821 atualizada na tabela”), três números com traço (“1234-5678-9012”), o par de números junto de outras palavras a partir do segundo trecho da lista (“Senhas: pardal, cofre do Benedito 1234-5678”) ou depois de “telefone” e a de nove algarismos ou mais sem separador;
- pode ser ocultado sem ser segredo a frase inteira depois de “a senha é a seguinte -”, com dois pontos ou traço (“A senha é a seguinte - O réu sustenta que o banco falhou no dever de segurança”), até o próximo separador, porque a senha também pode ser uma frase; a palavra sozinha depois de “a senha é a seguinte” que não esteja em `ANNOUNCED_NOUN` (“verificação”, “dificuldade”, “chave”), na mesma linha ou na de baixo, o intervalo escrito por extenso (“Senhas do dia: 1000 a 1500”), o texto comum depois de “senha:” ou de um acesso conhecido (“Senha do cartão: fraude…”, “Senha INSS: fraude…”), o que segue “guardar a senha INSS: …” no começo da frase ou “por favor, guardar as senhas: …”, ainda que fale do dever de guarda, o item numerado de uma lista de senhas que não seja providência, o telefone sem traço, ou sozinho e sem DDD, em uma lista de senhas (“Senhas: pardal, 40040001”), o telefone no lugar da primeira senha ou sem separador entre ele e a senha (“1. Abc123 (51) 99999-8888”), a quantidade depois de outra palavra quando a anotação é um parêntese que não seja o número por extenso (“1234 (várias) ações”) e a palavra com letra e número logo depois de “senha”, como o nome de um programa com a versão.

## Failure semantics

Falha ao ler um blob OCR omite apenas aquele texto derivado e preserva metadata/original. Índice ausente ou inválido é reconstruído do Store e dos blobs cifrados; falha remota da busca mantém o fallback local sem mutação.

## Persistence semantics

Nenhuma persistência oficial nova. O índice vive somente em memória, é sincronizado quando a revision muda e pode ser descartado ou reconstruído sem perda de dados.

## Relevant tests

`tests/full_text_search.mjs`, `tests/hardening_r39b_r3_busca.test.mjs`, `tests/hardening_r39b_r4_busca.test.mjs`, `tests/hardening_r39b_r5_busca.test.mjs`, `tests/hardening_r39b_r6_busca.test.mjs`, `tests/hardening_r39b_r6_busca_tempo.test.mjs`, `tests/hardening_r39b_r7_acentos_tempo.test.mjs`, `tests/hardening_r39b_r7_busca.test.mjs`, `tests/hardening_r39b_r8_busca.test.mjs`, `tests/hardening_r39b_r8_normalize.test.mjs`, `tests/hardening_r39b_r9_busca.test.mjs`, `tests/hardening_r39b_r9_busca_tempo.test.mjs`, `tests/hardening_r39b_r9_normalize.test.mjs`, `tests/hardening_r39b_r10_busca.test.mjs`, `tests/hardening_r39b_r10_busca_tempo.test.mjs`, `tests/ui_v2_full_text_search.mjs`, `tests/shared_components.mjs` e `tests/spec_contracts.mjs`.
