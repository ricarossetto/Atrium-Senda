# Política de importação

Status: **CURRENT**

## Purpose

Receber dados externos de forma supervisionada, determinística e não destrutiva.

## Canonical authority

`scripts/import-spreadsheet.mjs`, `scripts/import-legal-data.mjs`, `js/features/importer.js` e rotas de importação em `server.mjs`. Limites e leitura de planilha: `lib/spreadsheet-guard.mjs`, `lib/spreadsheet-matrix.mjs`, `lib/spreadsheet-xls-records.mjs`, `lib/spreadsheet-cfb.mjs` e `lib/spreadsheet-repetition.mjs`. Separação em contatos, processos e tarefas: `lib/spreadsheet-import.mjs`. Isolamento: `lib/spreadsheet-process.mjs`; quem envia e quando desistir da leitura: `lib/http/spreadsheet-reader.mjs`.

## Invariants

- Preview/staging é transitório; commit é ação explícita.
- Deduplicação usa identidades estáveis e preserva dados manuais significativos.
- Importação não infere prazo jurídico nem converte automaticamente entidades fora do contrato.
- Campos desconhecidos legítimos são preservados quando o merge oficial prevê.
- **Colunas** (`COLUMNS`, `lib/spreadsheet-import.mjs`): vale primeiro o título inteiro, em qualquer posição. Título com complemento ("Telefone principal") só é aceito em uma lista fechada, sem coluna exata, e nunca para cliente, contato, número ou título. Complemento que indica outra pessoa ("Telefone da mãe") é ignorado. Quando nenhuma linha pode ser aproveitada, a revisão diz quais colunas faltam.
- **Processo** só nasce de número próprio: qualquer valor com algarismo em coluna de processo, ou número CNJ em "Número" e "Protocolo". Sem número, exige dado próprio de processo (parte contrária, classe com juízo ou, em planilha com coluna de processo, classe ou valor da causa). Cidade, etapa, fase e assunto não criam processo. Sem número CNJ, o identificador vem do conteúdo, e reimportar não duplica.
- **Tarefa** só nasce de coluna própria de tarefa ou compromisso. "Título" e "Atividade" valem apenas em lista com coluna de prazo e sem coluna de pessoa. "Prazo" é data, nunca título.
- **Homônimos**: o documento identifica o contato. Sem ele, linhas com telefone, e-mail ou cidade diferentes ficam separadas, e a linha que só repete o nome é reunida; a revisão avisa nos dois casos. Ao gravar, o nome só vale para reconhecer um cadastro que já existe quando nenhum dado diverge e há um único candidato (`importedContactIndex`, `js/features/contacts.js`).
- **CSV**: lido inteiro por um só leitor, com separador e quebra de linha protegidos por aspas. Aspa que nunca fecha faz cada linha ser lida sozinha. A tela tenta UTF-8 e, se o arquivo não for válido, Windows-1252; UTF-16 é reconhecido pela marca inicial.
- **O resultado é o que ficou gravado**: a tela conta depois da resposta do servidor (`savedAndRefused`, `js/features/importer.js`), e a auditoria é escrita com esses números. O que o servidor recusou aparece na mensagem e na revisão, que continua aberta. Se nada foi gravado, não há mensagem de sucesso nem evento. A importação de JSON segue a mesma regra.
- Importação em lote: vários arquivos podem ser analisados na mesma revisão (`importerFileList`); a prévia consolidada soma linhas e categorias por arquivo e o commit é único, com um único `store.flush()` dos registros; a auditoria vai em seguida, com o resultado.
- Resultado parcial é honesto: arquivo ilegível aparece com erro real na revisão e no audit, o lote íntegro navega ao final e o lote com falha permanece na revisão com o resultado por arquivo, sem esconder a pendência.
- A consolidação por arquivo informa novos, conciliados e ignorados; registro manual significativo continua preservado pelo merge oficial.
- **Teto conferido antes de abrir e antes de converter** (`readFirstSheet`): `/api/import/spreadsheet`, `/api/calc/cnis/importar` e os relatórios XLS do eproc usam a mesma função. Ela conta as células do arquivo antes de abri-lo e confere a área declarada antes de montar a matriz. Importação: 50.000 linhas e 500.000 células; CNIS: 5.000 linhas e 250.000 células. A área inclui posições vazias, então uma célula perdida em `XFD1000` é recusada com `400`, e a mensagem mostra até onde a área vai. Nenhuma linha é cortada em silêncio.
- **O que o arquivo manda percorrer também tem teto.** Um arquivo de 1,5 KB com um link sobre `A1:XFD1048576` pediria 17 bilhões de células ao abrir. São recusados com `400`, antes da abertura:
  - links sobre mais de 200.000 células somadas, no XLSX (`hyperlink`) e no XLS (`HLink` e `HLinkTooltip`);
  - conteúdo interno em UTF-16 acima dos mesmos limites de células e textos;
  - registro do XLS que declara mais texto do que contém, ou que termina antes do tamanho que deveria informar;
  - mais de 1.000 marcas sem fim (`<tr ` sem o `>`) ou mais de 8 milhões de marcas em qualquer parte do arquivo, mesmo em uma que a planilha não use e com qualquer texto antes da primeira. Imagem, macro e objeto incorporado têm bytes iguais aos de uma marca; neles, o teto de marcas sem fim só vale quando o conteúdo começa por `<`, e o arquivo é recusado quando os declara como algo que o leitor abre: pasta de trabalho, folha, texto, estilo, comentário, tema, metadados, vínculo externo ou propriedades do documento. As demais partes declaradas, como barra de ferramentas, imagem SVG e tabela dinâmica, são aceitas com qualquer nome. Declaração de tipo ou relação fora do padrão do XML (aspa solta, valor sem aspas, tag aberta) é recusada, porque o leitor ainda a entenderia;
  - no XML 2003, coluna ou célula além da posição 16.384, repetição negativa ou infinita e estilo que herda de si mesmo;
  - no HTML, mescla vertical sem largura e mesclas ou tabelas em quantidade que o leitor levaria segundos para percorrer;
  - mais de 10.000 comentários e respostas somados;
  - formato de número com mais de 255 caracteres, `CDATA` fora de ordem e folha binária dentro de um XLSX.
- **Contêiner do XLS lido pelo ATRIUM** (`lib/spreadsheet-cfb.mjs`), sem a biblioteca: cada setor pertence a uma só cadeia. Cadeia em círculo, cadeias que terminam no mesmo trecho ou endereço fora do arquivo são recusados com `400`, e a memória usada não passa do tamanho do arquivo.
- No XLS, só chegam ao leitor os registros de células, textos, formatos e links. Fórmulas não são interpretadas: vale o valor gravado. O texto total devolvido tem teto de 64 MB, porque um texto guardado uma vez pode ser usado por milhares de células. A abertura é interrompida depois de 30 segundos, como última barreira.
- **Planilha enviada por pessoa é lida em um processo separado** (`readImportedSpreadsheetJson` e `readCnisSpreadsheet`), nas duas rotas, em arquivo ou em texto separado (`content`). Na linha que atende os escritórios, o servidor só recebe o envio, confere tamanho e assinatura do arquivo e repassa a resposta. O processo tem 40 segundos e 1 GB para os objetos do JavaScript (heap do V8), não recebe chaves nem senhas do servidor e é encerrado ao responder. O limite de 1 GB não é o da memória total: o arquivo, o conteúdo descompactado e a resposta ficam fora dele. Na maior planilha aceita, o processo inteiro chegou a 0,76 GB; no pior caso, a estimativa é de cerca de 1,3 GB. Se o arquivo esgotar o tempo ou a memória, só ele é recusado, com `400`. Se o processo não puder iniciar, a resposta é `503` e a vaga volta a ficar livre. Quando o servidor termina, os processos de leitura terminam com ele; se o servidor for encerrado à força, cada um percebe a falta dele e termina em cerca de um segundo (`lib/spreadsheet-process-watchdog.mjs`). Os relatórios baixados dos portais (eproc e PJe) passam pela mesma conferência prévia, sem o processo separado.
- **As vagas de leitura são divididas entre as pessoas.** Dois processos rodam por vez no servidor, e cada pessoa ocupa no máximo um. Até oito envios esperam, no máximo dois por pessoa. **Os escritórios se alternam:** a vez é do escritório com menos leituras em andamento e, no empate, do que espera há mais tempo desde a última leitura dele, ou desde que o envio chegou. Dentro do escritório, a mesma regra vale entre as pessoas. A leitura cancelada não conta como atendimento. Assim, com todos reenviando sem parar, um escritório com dez contas recebe perto do mesmo que cada escritório com uma, nem quase nada nem quase tudo. A alternância é por quantidade de planilhas, e não por tempo de leitura: enquanto outros escritórios reenviam planilhas demoradas, quem envia planilha rápida espera uma demorada a cada volta e importa menos no mesmo tempo. Em simulação de 7 segundos, com dois escritórios de duas contas enviando planilhas de 1,2 segundo, cada um dos outros dois, com planilhas de 60 milésimos, caiu de 18 para 6 leituras; em troca, a espera mais longa das contas de planilha demorada caiu de 5,7 para 3,2 segundos. A espera mais longa de quem envia planilha rápida não mudou (1,6 a 1,7 segundo), ninguém fica sem leitura, e o efeito só aparece com reenvio contínuo. Com a fila cheia, só cede o lugar quem ainda tem outro envio na frente (à espera, em leitura ou em entrega), a começar por quem tem mais; no empate, o escritório com mais envios. Se só houver envios únicos, quem chega de um escritório sem nenhum envio em leitura ou à espera toma o lugar do envio mais recente do escritório com mais envios; quem chega de escritório já representado é recusado, e escritório com um envio só não cede. Assim, contas de um mesmo escritório não impedem os outros de importar, por mais que insistam. A conta é refeita a cada envio que termina, é cancelado ou recusado. Limite conhecido: a alternância vale para quem está na fila. Com ela cheia e as contas de um escritório reenviando no mesmo instante em que são atendidas, as outras contas dele recebem `429` até sobrar lugar: em simulação de 7 a 8 segundos, ficaram sem nenhuma leitura 3 das 10 contas do escritório grande com três outros escritórios na fila, 6 com seis e 8 com nove. O número cresce porque sobram menos lugares para o escritório grande; com nove, era igual antes da alternância. Com dez escritórios representados, um envio cada, o décimo primeiro é recusado. Quem passa dos limites, perde o lugar ou espera mais de 60 segundos recebe `429` com `Retry-After`. O tempo em que a pessoa ainda recebe a resposta anterior dela não conta nesses 60 segundos. Se a pessoa cancela o envio ou desconecta, a leitura é interrompida e a vaga fica livre na hora.
- **A resposta também tem teto.** Um texto guardado uma vez no arquivo pode se repetir em processos, contatos e tarefas: 1,4 MB já viraram 91 MB. O processo separado soma o texto, monta o JSON e recusa com `400` o resultado acima de 64 MB na importação ou de 4 MB no CNIS. Na importação, o servidor repassa os bytes sem interpretar nem converter. No CNIS, ele abre o resultado pequeno para acrescentar a origem da leitura e os avisos.
- **A entrega da resposta tem prazo** (`lib/http/spreadsheet-reader.mjs`), porque os bytes que a pessoa não recebe ficam na memória do servidor. A conexão que fica 40 segundos sem nenhum avanço (45, com a folga da conferência), ou que passa de 5 minutos no total, é encerrada. O servidor só percebe avanço quando o sistema aceita mais bytes, em porções de até 1,7 MB: por isso, quem recebe a partir de cerca de 350 kbps não é tratado como parado. O total de 5 minutos supõe cerca de 2 Mbps para a maior resposta, de 64 MB. Até a entrega terminar, a próxima planilha da mesma pessoa espera na fila, com o prazo de espera parado, então cada uma ocupa no máximo uma resposta. A vaga de leitura já fica livre para as outras pessoas, e o envio que espera é o primeiro a ceder o lugar se a fila encher. **Quanto a próxima planilha da mesma pessoa pode esperar:** cerca de 90 segundos, se ela abandonou duas respostas seguidas (45 de cada uma); mas até 11 minutos, no pior caso, se recebe as duas devagar e sem parar (5 minutos de cada entrega e 60 segundos de fila), e só então começa a leitura dela. Nesse tempo a tela não recebe nenhum byte, e um proxy com prazo menor encerra a conexão antes (no nginx, o padrão é 60 segundos). Quando isso acontece, o servidor libera o lugar na fila, e a pessoa precisa enviar de novo. O comportamento com proxy não foi testado. A espera não tem teto menor porque recusar mais cedo faria quem tem conexão lenta perder o envio. Ela só afeta a própria pessoa, e fechar a aba que recebe libera a vez na hora.
- **Texto corrido do CNIS** (`texto`, ou `content` sem cabeçalho de planilha) é lido no próprio servidor, até 800 mil caracteres, um envio por vez e com pausa entre eles.
- O inventário do PJe lê todas as folhas pela mesma conferência (`readAllSheets`), com as células somadas.
- Na importação e no CNIS, só a primeira folha é lida. Formatos aceitos: XLSX, XLS (inclusive o HTML e o XML que os sistemas salvam como `.xls`) e CSV/texto. ODS, XLSB, SYLK, DIF, dBase e Lotus são recusados com orientação para salvar em um dos aceitos.
- **Importação por terminal** (`scripts/import-spreadsheet.mjs`, `pnpm import:spreadsheet`): exige o servidor parado (usa a mesma trava do diretório de dados), grava uma cópia cifrada antes da primeira alteração, valida o estado pelas regras do servidor e escreve de forma atômica. Registros existentes são preservados; só `--replace-previous` remove os que vieram de importação anterior. Homônimos permanecem separados: a união exige documento igual.

## Allowed operations

- Ler CSV/XLSX/JSON suportado, mapear, validar, exibir preview e confirmar importação.
- Upsert por chaves oficiais e consolidation explícita.

## Forbidden operations

- Sobrescrever silenciosamente registro manual, executar fórmula de planilha, importar segredo/PII para logs ou confirmar antes do flush.
- Criar prazo, enviar e-mail ou praticar ato judicial como efeito do import.

## State model

Arquivo selecionado → preview/staging → confirmação → merge oficial → flush; cancelamento descarta staging.

## Security boundary

Nome/tamanho/tipo e conteúdo são validados; dados externos não viram HTML executável nem authority de ator/role.

## Failure semantics

Erro de parsing/validação/flush mantém estado anterior e não mostra falso sucesso; conflitos permanecem explícitos. A mensagem da biblioteca de planilhas nunca chega à pessoa: arquivo ilegível ou HTML sem tabela recebe orientação em português.

## Persistence semantics

Somente confirmação válida produz upserts e flush revisionado; preview não persiste.

## Relevant tests

`tests/importer.mjs`, `tests/importer_feature.mjs`, `tests/ui_v2_importer.mjs`, `tests/ui_v2_importer_accessibility.mjs`, `tests/hardening_r39_planilhas.test.mjs`, `tests/hardening_r39b_r2_planilhas.test.mjs`, `tests/hardening_r39b_r3_ole.test.mjs`, `tests/hardening_r39b_r3_planilhas.test.mjs`, `tests/hardening_r39b_r3_isolamento.test.mjs`, `tests/hardening_r39b_r4_resposta.test.mjs`, `tests/hardening_r39b_r4_fila.test.mjs`, `tests/hardening_r39b_r4_planilhas.test.mjs`, `tests/hardening_r39b_r5_planilhas.test.mjs`, `tests/hardening_r39b_r5_entrega.test.mjs`, `tests/hardening_r39b_r5_fila.test.mjs`, `tests/hardening_r39b_r6_entrega.test.mjs`, `tests/hardening_r39b_r6_planilhas.test.mjs`, `tests/hardening_r39b_r6_fila.test.mjs`, `tests/hardening_r39b_r7_fila.test.mjs`, `tests/hardening_r39b_r7_entrega.test.mjs`, `tests/hardening_r39b_r8_fila.test.mjs`, `tests/hardening_r39b_r9_fila.test.mjs`, `tests/hardening_r39b_r8_entrega.test.mjs`, `tests/hardening_r39b_r10_docs.test.mjs`, `tests/hardening_r41b_importacao.test.mjs`.
