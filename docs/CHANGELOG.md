# Changelog

As mudanças relevantes do ATRIUM Senda são registradas neste arquivo. O formato segue [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e o projeto usa versionamento semântico.

## Ainda não publicado

### Corrigido

- O servidor preserva processos, tarefas e contatos quando um papel personalizado somente de leitura tenta alterá-los ao salvar o estado.
- A limpeza de nomes de documentos substitui caracteres invisíveis de largura zero por hífen.

## 3.6.1 — 2026-12-31

### Corrigido

- **Contrato do diretório de membros**: `tests/office_directory_contract.test.mjs` passa a exigir `judicialMonitoringEnabled`, e `security.publicUser` normaliza o campo como booleano para que ele conste também no JSON de membros cadastrados sem escolha explícita de monitoramento.
- **Teste de segurança da Rodada 360 (2)**: `tests/security_audit_360_r2.test.mjs` declara explicitamente o ambiente Pro-dev (`ATRIUM_SENDA_UNLOCK_PRO_DEV=1`) exigido pelo bloco de Documentos (`GET /api/documents`), sem depender de `tests/run-all.mjs`; a suíte continua classificada como suíte de navegador pelo bloco Playwright do desligamento em `docs/testing/REGRESSION_MATRIX.md`.
- **Atualização de versões anteriores**: dados gravados pelas versões 3.0 a 3.6 com textos longos, situações antigas de lead ou valores fora do formato atual abrem normalmente. O valor anterior é preservado e o ajuste fica registrado na auditoria.
- **Cópias de segurança**: a restauração aceita estados grandes, registra autoria na auditoria e pede confirmação antes de gravar uma cópia vazia durante a recuperação.
- **Arquivo de contas danificado**: itens inválidos não impedem mais a partida. Se as contas existirem sem a configuração concluída, o ATRIUM para e preserva o arquivo.
- **Importação de planilha pelo terminal**: preserva os registros existentes, mantém homônimos separados, faz uma cópia antes de gravar e não roda com o servidor ligado. Para remover a importação anterior, use `--replace-previous`.
- **Scripts de manutenção**: diagnóstico, remoção de contatos duplicados e redefinição das conexões judiciais usam o mesmo `.env` e a mesma pasta de dados do servidor, alcançam todos os escritórios e não gravam nada no modo de diagnóstico.
- **Auditoria de privacidade**: nível desconhecido em `--fail-on` agora é erro, em vez de aprovação silenciosa.
- **Restauração de cópia**: um acervo que não abre é guardado antes de ser substituído; a próxima sincronização volta a buscar no DJEN desde a data da cópia, em até 60 dias; e documentos sem arquivo ou arquivos sem registro são informados. Arquivo que é ou pode ser de documento particular não é vinculado ao escritório: só pode ser excluído ou voltar ao vínculo particular original.
- **Acervo grande**: copiar e restaurar aceitam até 64 MB. Salvar pela tela continua com o limite de 16 MB, mas sem contar as publicações, porque o navegador envia só as alteradas. Os dois limites avisam a partir de 80%. A memória necessária para cada tamanho está em `docs/INSTALLATION.md`.
- **Cópias guardadas no servidor**: o administrador principal vê a lista, inclusive das cópias feitas pelo terminal, exclui cópias e pode definir um prazo de guarda. Sem prazo definido, nada é excluído.
- **Importação de dados anteriores**: registros que não cabem no acervo são guardados à parte e informados.
- **Situação do e-mail**: avisos do provedor não se perdem em caso de falha e a situação não volta atrás com eventos fora de ordem. Boletim já enviado não aparece mais como erro quando a auditoria não pode ser gravada.
- **Busca**: textos que parecem conter senha deixam de sumir do resultado; só o segredo é ocultado, inteiro, mesmo quando tem várias palavras ou está escrito com traço, com “é”, sem separador, junto do login, com o nome de um ou mais portais no meio, depois do CPF, com anotação ao lado, depois de “a seguinte”, depois de um pedido para anotar ou guardar, ou em lista, com número, letra, traço, seta ou marcador. Providências anotadas ao lado da palavra “senha”, textos sobre senha bancária e dever de guarda, quantidades, valores corrigidos, julgados e números de processo continuam localizáveis. Tarefa, compromisso, publicação e documento do escritório não mostram mais o cliente de um processo particular com o mesmo número. Telefone com ponto ou sem separador não encerra mais a lista de senhas, e a anotação ao lado de intervalo de fila continua legível.
- **Exportação de um processo**: o arquivo informa o que não leva (agenda, financeiro, cálculos, arquivos dos documentos e registros particulares) e não inclui itens da lixeira nem chaves de acesso.
- **Relato de erro**: a tela só diz que o relato foi registrado quando ele foi mesmo gravado, e um registro danificado é guardado à parte em vez de ser apagado. O limite por hora vale para cada pessoa. A prévia é idêntica ao que o servidor guarda.
- **Recriar dados derivados**: não descarta mais publicações, processos e contatos coletados que ainda não estavam no acervo; eles são guardados antes, e o número informado é o que foi mesmo guardado. Contato ou processo retirado do acervo não volta, e excluir um processo particular não retira o do escritório com o mesmo número. Duas recriações ao mesmo tempo não contam o mesmo registro duas vezes. A ação fica registrada na auditoria.
- **Exclusão de processo**: tarefas, compromissos, documentos, publicações, lançamentos e contatos só perdem o vínculo com o processo excluído. Excluir o particular não desfaz mais os vínculos do processo do escritório com o mesmo número, nem o contrário.
- **Sincronização**: conferir os processos excluídos não fica mais lento quando o acervo tem muitas publicações.
- **Diagnóstico**: quando o acervo não abre, a tela informa a situação em vez de mostrar contagens zeradas. O tamanho considera o acervo inteiro, com aviso a partir de 80% do limite. A data da última cópia e o provedor de IA passam a ser os reais, e a exportação mostra o erro na própria tela. Se o arquivo do acervo for danificado com o servidor ligado, o diagnóstico, a exportação da auditoria e a recriação dizem o que houve, sem alterar nada.
- **Relatório de produtividade em CSV**: abre direto na planilha em português, com `;`, vírgula decimal e datas no horário de Brasília. Informa período, filtros e data de emissão, leva todas as conclusões e segue a ordem da tela.
- **Exportação da auditoria**: leva todos os eventos guardados no servidor que a pessoa pode ver, com total e período, e não só os que estavam no navegador. Se as últimas alterações da tela não puderem ser salvas, o arquivo não é gerado e o motivo aparece. Cálculos do escritório salvos ou excluídos aparecem com o detalhe para quem pode vê-los.
- **Redefinição do escritório**: remove também os relatos de erro e se recupera de uma queda no meio da operação.
- **Notificações**: a conclusão de uma tarefa excluída deixa de mostrar cliente e processo.
- **Acesso restrito por processo (`enforced`)**: delegar uma tarefa avulsa, retirar o processo de um compromisso ou passar um processo a outra pessoa não apaga mais o registro. Ele continua no acervo, e a tela avisa quando deixa de aparecer para quem editou. Quem cadastra contato, processo, atendimento ou compromisso continua a vê-lo.
- **Aviso de registro não salvo**: aparece dentro do formulário e fica até a próxima tentativa, sem cobrir os botões. Vale também para a edição de registro existente, que antes podia ser desfeita sem aviso ao apontar para um processo sem acesso.
- **Compromissos recorrentes**: dividir a série não desfaz mais a remarcação de uma ocorrência futura. A ocorrência aberta recebe o que foi digitado em "Esta e as seguintes" e em "Toda a série", mesmo quando já tinha sido editada sozinha. Mudar a data vale para toda a série, para as seguintes ou para o compromisso original. "Esta e as seguintes" na primeira ocorrência diz para escolher "Toda a série", em vez de informar que salvou. Se o servidor recusar a continuação da série ou o encerramento da original, ou se um colega já tiver dividido a mesma série, a divisão é desfeita inteira e a tela avisa que a série mudou ou não aceita os dados, sem apagar nem repetir compromissos: antes, as ocorrências futuras sumiam da agenda de todos, por exemplo ao informar o número de um processo particular ou, com o acesso restrito por processo, ao retirar o processo da série de outra pessoa.
- **Importação de planilha**: contatos com o mesmo nome e documentos diferentes ficam separados; colunas parecidas, como "Contato de emergência" e "Tipo de cliente", não trocam mais o nome, e títulos compostos, como "Cliente/Autor", "Prazo fatal" e "Vara e Comarca", continuam sendo lidos; a revisão lista as colunas com dados que não foram aproveitadas; texto como "Não informado" ou "000.000.000-00" no lugar do documento não reúne mais pessoas diferentes; um cadastro sem documento não recebe o CPF de outra pessoa com o mesmo nome; o mesmo documento com nomes diferentes é avisado; planilha só de contatos não cria processo nem tarefa, nem quando traz a quantidade em "Nº de processos"; a revisão avisa também o que se perde em uma linha, como prazo sem tarefa, datas diferentes em duas colunas de prazo e linha sem nome; "Dt. Prazo" é lido, e a segunda coluna de prazo vale quando a primeira está vazia; "Nome completo" e "Razão social" são aceitos; e, em planilha com mais de uma pessoa por linha, como "Autor;CPF;Réu;CPF", o CPF, o telefone e o e-mail que a planilha mostra serem de uma não entram no cadastro da outra, nem quando a célula do cliente está vazia ou quando cada uma tem colunas diferentes, como em "Autor;CPF;Réu;CPF do réu;Telefone": a coluna fica de fora e aparece na revisão. Isso vale também para "Contraparte", "Polo passivo", "Apelado", "Promovido" e semelhantes, para o telefone da vara, do titular ou da destinatária, para banco ou órgão com CNPJ, telefone ou e-mail próprios, mesmo com outras colunas no meio ou no fim, e para títulos que o ATRIUM não conhece. Os dados do próprio cliente continuam sendo lidos ao lado de colunas como "Empresa" e "Convênio", também quando só um dos títulos diz "do cliente", e depois de "Nome da mãe" ou ao lado do órgão que emitiu o RG. Quando a planilha não diz de quem é o dado, como em "Autor;Réu;CPF", "Cliente;Procurador;Telefone" ou "Telefone do cuidador", ele é importado com um aviso para conferir; quando um dado fica de fora por estar ao lado de um título como "Empresa" ou "Segurado", o aviso diz qual coluna mudar de lugar. Arquivos CSV com quebra de linha entre aspas ou acentos do Excel em português, e em UTF-16 nas duas ordens de bytes, são lidos corretamente. A mensagem, a auditoria e a importação de JSON informam o que foi mesmo gravado, e o que foi recusado fica na revisão. O relatório de intimações do eproc não cria mais tarefa a partir da coluna "Evento e Prazo".
- **Documentos**: em telas de largura média, a lista volta a mostrar o nome dos arquivos; as ações ficam abaixo do texto quando falta espaço, e nomes longos quebram a linha em vez de aparecer cortados.
- **Acervo que não abre**: se o arquivo do acervo for danificado, a tela oferece a recuperação a quem administra, com o diagnóstico e as cópias de segurança, antes e depois de reiniciar o servidor. Se o servidor não responder depois de sair e entrar de novo, a tela informa a falha em vez de ficar carregando.
- **Cópias de segurança na tela**: cada informação aparece assim que chega, a falta de conexão tem mensagem em português, arquivo estragado é recusado na própria tela, e gerar ou restaurar cópia aparece só para o administrador principal. Senha ou código errado recebe a mensagem certa.
- **Alterações não salvas**: o aviso continua na tela enquanto houver o que gravar, sem comparar o acervo inteiro a cada consulta.
- **Datas e horários**: tarefa ou compromisso com data ou horário que não existe é recusado, com o nome do registro e do campo. Escritas comuns de horário, como "14h30min", "14:00h", "14 horas", "14:00-15:00", "das 14 às 15h" e "22h às 24h", e plantões de até 16 horas são aceitos; intervalo invertido, como "14h às 13h", é recusado. O que já estava gravado continua abrindo.
- **Teclado e leitor de tela**: ordenar, filtrar e exportar em Relatórios e enviar o relato de erro mantêm o cursor no controle usado; a recusa ao salvar um papel é anunciada.
- **Aparência**: títulos das colunas numéricas de Relatórios alinham com os números; a lista da busca não fica mais sob o menu lateral em telas de largura média; textos longos quebram a linha em Auditoria, Configurações e Processos; e os botões que excluem têm um estilo só.
- **Honorários e requisições do processo**: quando a edição não inclui o Financeiro ou o perfil não pode gravar esses dados, o formulário explica o motivo em vez de aceitar o que não seria salvo. O que já estava cadastrado aparece só para consulta. A revisão da planilha informa quantos processos têm honorários que não serão gravados. Com a tela aberta desde antes da mudança, apagar um honorário que o servidor mantém também gera aviso.
- **Requisição que não existia**: salvar um processo pelo formulário fazia o Financeiro contar uma requisição (RPV ou alvará) que ninguém cadastrou e tirava os honorários da lista "Honorários". Agora só conta como requisição o processo com tipo ou valor. A correção vale também para os processos já salvos, sem nenhuma ação sua, e nenhum valor foi perdido. No formulário, a situação da requisição só pode ser escolhida depois de informar o tipo ou o valor.
- **Requisição retirada do processo**: escolher "Nenhuma requisição ativa" e apagar o valor agora retira a requisição também em processo com valor da causa. Antes, o valor da causa passava a aparecer como valor bruto da requisição. O valor da causa que chega do TJRS ou da planilha também não vira mais requisição em processo que só tinha a situação.
- **"Pago e Repassado" em registro antigo**: a situação gravada sem tipo nem valor pode ser retirada no formulário. Ao informar ou mudar honorários ainda não quitados nesse processo, pelo formulário ou pelo Financeiro, ele volta a aparecer como "A Faturar", em vez de "Quitado". Mudar só a fase ou as anotações mantém a quitação.
- **O total de honorários previstos pode diminuir** ("Honorários contratuais previstos", no Financeiro, e "Honorários a faturar", na área de trabalho): o percentual de êxito não é mais aplicado sobre o valor da causa, só sobre o valor de uma requisição. Um processo com êxito de 30% e valor da causa de R$ 45.000,00, sem requisição nem valor de honorários, somava R$ 13.500,00 e deixa de somar. Nenhum dado foi apagado. A regra é a mesma nas duas telas, no painel do processo e na ficha do contato. Para manter uma previsão no total, informe o valor dos honorários no processo.
- **Requisição sem valor informado** aparece com R$ 0,00 até alguém informar o valor. Antes, ao cadastrar só o tipo ou apagar só o valor, o valor da causa aparecia como valor bruto da requisição. A requisição que já estava gravada só com o tipo pode continuar mostrando o valor da causa: abra o lançamento no Financeiro e marque se o valor à vista é mesmo o da requisição, ou digite o correto. Também dá para informar o valor no processo.
- **Requisição sem percentual de honorários**: o Financeiro supunha 30%, e as outras telas mostravam R$ 0,00. Agora nenhuma tela supõe um percentual, e o total de honorários previstos também pode diminuir por isso. Ao lançar uma requisição no Financeiro, o percentual abre em branco, e o que você informar passa a ser gravado no processo que ainda não tem honorários; antes, ele só aparecia na prévia. Se o processo já tem honorários, o formulário mostra os dele.
- **Honorários previstos iguais em todas as telas**: Financeiro, área de trabalho, painel do processo e ficha do contato faziam contas diferentes quando o processo tinha mais de um valor. Um processo misto com R$ 1.200,00 fixos, R$ 800,00 mensais e uma requisição mostrava R$ 1.200,00 no Financeiro e R$ 2.000,00 nas outras. Agora a conta é uma só, e o total pode mudar: em honorário mensal, vale a mensalidade; em êxito com requisição, o percentual sobre ela; no misto, a soma das partes. Zero informado no campo do próprio tipo, como um fixo de R$ 0,00, significa sem cobrança e vale zero.
- **O total pode aumentar em honorários mistos com requisição**: o percentual de êxito, que nenhuma tela somava, agora entra na previsão. Um processo misto com R$ 1.200,00 fixos e 30% de êxito, com uma requisição de R$ 10.000,00, mostrava R$ 1.200,00 e passa a mostrar R$ 4.200,00: R$ 1.200,00 + R$ 3.000,00. Sem requisição, ou sem o valor dela, vale só a parte fixa. Se os honorários estão em parcelas, continuam valendo as parcelas. **Confira os processos mistos que antes eram de êxito**: o campo "Valor fixo / causa" pode ter guardado o valor do êxito, que seria somado de novo. Deixe nele só a parte fixa. Agora, ao trocar o tipo de êxito para misto, o formulário retira o valor que é o percentual sobre a requisição. Sem o valor da requisição, ele retira o que estiver no campo e avisa qual era o valor, para você digitar de novo se for a parte fixa. Desistir da troca ou apagar o percentual devolve o valor. **Limite: o êxito calculado sobre outra base não é reconhecido.** Se o êxito foi lançado sobre uma estimativa e a requisição chegou com outro valor, o ATRIUM não tem como saber se o que está no campo é o êxito ou a parte fixa, e o mantém. Um êxito de R$ 3.000,00, de 30% sobre R$ 10.000,00, com uma requisição de R$ 10.850,00, faz o previsto ir a R$ 6.255,00, e não a R$ 3.255,00. O formulário mostra essa conta em destaque antes de salvar, e ela continua ao lado do campo sempre que o processo é aberto. Se o valor for o próprio êxito, siga o conselho do aviso, que é o mesmo do contrato e do recibo: mude o tipo do processo para Êxito ou, se houver mensalidade, apague o valor.
- **Lançamento no Financeiro**: o percentual só aparece ao lado de "RPV / Alvará" quando explica o valor. Honorários de êxito em processo com requisição usam o valor dela, na prévia e no que é gravado, e o formulário avisa. Se o valor da requisição ainda não foi confirmado, porque pode ser o da causa, vale a base que você digitar, e o formulário pede a confirmação. Até alguém confirmar, os totais do titular continuam calculados sobre o valor antigo, que pode ser o da causa, e por isso podem ser maiores do que o êxito lançado. O formulário avisa também quando o lançamento de honorários muda o tipo de um processo que já tem valor: diz o que será substituído, inclusive o percentual, e o que deixará de contar, como o valor fixo, a mensalidade ou o êxito. Avisa também quando o lançamento é do mesmo tipo e troca o que está gravado: um êxito, um valor fixo, uma mensalidade ou o valor de uma requisição. Avisa ainda quando o mesmo valor é lançado de novo e a situação escolhida desfaz uma quitação: a mensalidade volta de Quitado para Pendente, ou a requisição, de Repassado para Requisitado, e o valor volta a contar em "Honorários a faturar". O mesmo vale para a mensalidade "Em dia" lançada de novo como "Pendente" ou "Aguardando êxito": o aviso diz que a prestação de contas passaria a descontá-la do cliente, mesmo já paga. Se o processo tem um êxito já gravado, informar o valor da requisição faz o previsto passar ao percentual sobre ela, e o formulário diz os dois valores: "O previsto passa a ser 30% da requisição: R$ 150,00, e não o êxito gravado de R$ 3.000,00". O que o lançamento troca aparece em destaque, junto da prévia, em uma região de status preparada para leitores de tela; o teste com um leitor real está pendente. O aviso espera uma pausa curta na digitação, para não mudar a cada tecla. Antes, ficava em letra discreta no campo do percentual, que está desligado em honorário fixo e mensal. Um honorário de R$ 0,00 não trava mais o percentual de uma requisição nova, o percentual de um processo não segue para outro, e os campos de identificação e data só aparecem em despesa, parcela e recebimento.
- **Requisição informada no processo**: quando o processo já tem um êxito em valor, informar a requisição faz o previsto passar a ser o percentual sobre ela. O formulário do processo agora avisa isso ao lado do valor, como o Financeiro já fazia. Exemplo: "O previsto passa a ser 30% da requisição: R$ 150,00, e não o êxito gravado de R$ 3.000,00." O aviso só informa: o que é gravado não muda. Fechar o formulário descarta o aviso que ainda esperava a pausa da digitação, e um novo aviso digitado depois continua rastreado para o próximo fechamento.
- **Editar honorários no Financeiro**: trocar o percentual de uma requisição passa a valer; antes, a prévia mudava e a lista não. Abrir e salvar sem mexer não altera mais os valores: uma mensalidade de R$ 300,00 podia virar o valor fixo do processo, e um êxito com 0% podia perder o valor. Mudar só a situação de uma requisição antiga também não grava mais o valor da causa como valor dela.
- **Prestação de contas e contrato de honorários**: supunham 30% quando o processo não tinha percentual e ignoravam honorários fixos e mensais. Agora usam os honorários informados e, quando não há, deixam a lacuna à vista para você preencher. A prestação de contas também deixa a lacuna quando o honorário fixo ou mensal já está quitado, tem recebimento ou parcelas, ou é mensalidade em dia, para você conferir e informar o valor a descontar, se houver. Alguns valores continuam descontados e pedem a sua conferência, se o cliente já pagou: o percentual sobre a requisição, o honorário fixo ou misto com situação "Em dia", que é a inicial do cadastro, e o que ele pagou por lançamento feito direto no contato, sem processo. Honorário de R$ 0,00 ou de 0% aparece como R$ 0,00, mas 0% não substitui o valor que falta em honorário fixo, mensal, misto ou por hora: aí a lacuna fica. No misto com êxito, a prestação de contas mostra as partes, como "R$ 4.200,00 (R$ 1.200,00 + 30%)", e o gerador pede para conferir se o valor fixo não é o próprio êxito, que seria descontado duas vezes. O mesmo pedido aparece no contrato que soma valor fixo e percentual, e o conselho é igual nos dois documentos. Se o processo não tem mensalidade, basta mudar o tipo para Êxito: o recibo e a cláusula do contrato ficam completos e, em processo sem requisição, o valor previsto não se perde. Com requisição, o previsto passa a ser o percentual sobre ela. Nos dois documentos, no Financeiro, na lista de processos e na comissão de parceria das Origens, o percentual sai com vírgula, como "12,5%". No painel do processo, na lista clássica de processos e na meta de faturamento, em Configurações, o valor sai sempre com os centavos, como "R$ 1.200,50". O contrato também aceita honorários mensais e por hora, que eram recusados.
- **Busca nas listas**: em Processos, o texto digitado enquanto a tela ainda carrega os integrantes do escritório continua valendo; antes, a lista podia voltar inteira. O mesmo vale depois de recarregar os dados e de salvar a equipe do processo: a lista mantém a busca, a ordem e a página. Abrir um processo a partir de uma publicação, do painel ou de uma tarefa, ou um contato a partir de uma publicação, limpa a busca anterior, para que ele continue na lista quando a tela é redesenhada. No Financeiro, a busca não se perde mais ao salvar um lançamento ou excluir uma despesa. Recarregar os dados também a mantém no Financeiro, em Contatos e em Atendimentos.
- **Kanban**: o quadro só é desenhado de novo quando chegam integrantes ou equipes do escritório. Sem uma sessão ativa, ele podia se redesenhar sem parar.
- **Valor da causa em dados antigos e no TJRS**: abrir um acervo ou backup muito antigo não transforma mais o valor da causa em requisição. A exceção é a requisição antiga cadastrada só com o tipo, explicada em "Requisição sem valor informado". Quando o TJRS não informa o valor da causa, o ATRIUM não grava mais zero, e o valor informado depois é aceito. Andamentos que chegam sem número de evento não são mais reunidos em um só, nem quando têm a mesma data e o mesmo texto, mas documentos ou sequência diferentes.
- **Importação de JSON**: quando os honorários do arquivo não podem ser gravados, a tela e a auditoria dizem quantos processos ficaram sem eles e o motivo. Um processo com número já cadastrado, com ou sem pontuação, mantém os honorários, as tarefas e os documentos que tinha, mesmo que o arquivo venha de outra instalação, e as tarefas, os compromissos e as publicações do arquivo ficam ligados a ele.
- **Importação de JSON não apaga mais dados**: em processo, tarefa, compromisso ou publicação já cadastrados, só muda o que o arquivo traz. Antes, o que faltava no arquivo voltava ao valor inicial: o segredo de justiça era desmarcado, o monitoramento pausado voltava a ativo, e o texto da publicação e a data do compromisso eram trocados. Se o arquivo traz outra situação, prazo ou responsável para uma tarefa já cadastrada, a tela informa que eles não mudaram.
- **Perfil Financeiro com acesso por processo ativo**: o formulário do processo mostra só honorários e requisição, que são os dados que esse perfil grava. Antes, era possível mudar a etapa e ver "Registro salvo com sucesso" sem que nada fosse gravado.
- **Formulário só para consulta**: sem o Financeiro na edição, "Salvar alterações" não aparece mais no processo que o perfil Financeiro só pode consultar. O botão de maximizar também sai dos formulários em que não se aplica.
- **Avisos**: os mais longos ficam na tela o tempo necessário para a leitura, até meio minuto. No tema claro, voltou a cor lateral que separa sucesso, atenção e erro.
- **Detalhes do processo**: o perfil Financeiro não vê mais "Consulta pública" em processo que ele não acompanha, e "Tempo apontado" mostra 0m quando não há registro.
- **Planilha sem nada para importar**: a confirmação fica desligada, e a tela não anuncia mais uma importação concluída com zero itens. A lista do que não foi gravado mostra só o que existe, e a mesma coluna não aparece mais em dois avisos com orientações diferentes.
- **Falta de conexão**: o relato de erro, a exportação da auditoria e a do diagnóstico explicam o problema em português, assim como a consulta aos índices do Banco Central.
- **Configurações em telas de largura média**: os cinco contadores do topo aparecem inteiros; e selos, rótulos e botões do Diagnóstico e das Cópias ficam dentro dos cartões, sem palavras partidas. Em Escritório, os formulários de equipe e de novo membro e o catálogo de papéis cabem no cartão, e o papel de cada membro cabe na tela do celular. Com o acervo bloqueado, quem não administra vê só o aviso.
- **Atendimentos em telas de largura média**: os nomes das etapas não ficam mais sobre os números, e os títulos da lista não se encostam.
- **Formulários**: em Compromisso, “Salvar” fica à vista sem rolar. Em Processo, passar de um campo a outro não desloca mais o título e o botão para fora da tela.
- **Textos e detalhes**: as etiquetas de prazo e de audiência ficam legíveis no tema claro; pontos usam vírgula decimal; Documentos mostra a data no formato brasileiro e “Visualizar”; o Diagnóstico informa a versão instalada; a confirmação de identidade tem o botão “Confirmar”; e a exportação da auditoria aparece só para quem pode usá-la.
- **Coleta sem data da fonte**: quando o portal não informa uma data reconhecível, a data gravada para publicações, intimações e andamentos passa a ser o dia civil de Brasília, e não o dia UTC seguinte. Entre 21h e 23h59 de Brasília, um registro podia ficar um dia adiantado e cair na semana seguinte do funil semanal; a data informada pela fonte válida continua prevalecendo. Vale para as notificações e intimações do eproc, para processos e intimações do coletor e para processos e intimações do PJe.
- **Cadastro de contatos na coleta**: o DJEN, o DataJud e a varredura do eproc com Certificado A1 passam a gravar em `registeredAt` o dia civil de Brasília, e não o dia UTC seguinte, como a importação de planilha pelo servidor já fazia. No DJEN, a data de publicação derivada da fonte continua prevalecendo; prazo, publicação, tratamento, ciência e funil semanal não mudam.
- **Importação de planilha pelo terminal**: contatos gravam `registeredAt` e processos gravam `registeredAt` e `lastMovementAt` no dia civil de Brasília, e a tarefa ou compromisso sem data na planilha recebe esse dia como data padrão, em vez do dia UTC seguinte. Data informada na planilha continua prevalecendo; formato, mensagens e demais comportamentos não mudam.
- **Notificação do eproc sem data de fonte**: o mesmo aviso coletado entre 21h e 23h59 de Brasília deixa de duplicar no acervo após a troca do fallback de data para o dia civil de Brasília. O registro antigo mantém o ID, o tratamento e o prazo já gravados, e o aviso novo é reconhecido como o mesmo item; linhas com data informada pela fonte não mudam.
- **Datas inválidas no dia civil de Brasília**: o cálculo de data usado no cadastro e na importação devolve vazio para valor inválido, nulo, indefinido explícito, texto vazio, texto fora do formato ISO ou data de calendário impossível (como 31/02), em vez de usar o relógio atual, a época ou virar o mês seguinte; sem argumento, continua usando a data de hoje. Texto só-data é meia-noite UTC e pode cair no dia civil anterior em São Paulo; os chamadores atuais usam `Date` ou data e hora completas.
- **Sincronização e tarefas legadas**: replay idêntico de contato ou processo legado não grava mais o acervo nem altera a revisão só para acrescentar campos padrão; mudança real continua gravando. O casamento por alias de tarefa e o upsert externo usam a mesma regra de prazo da fonte (`sourceReportedDeadlineAt`), preservando tarefas legadas que só têm `sourceDeadline`.
- **Gate de sincronização e aviso de prazo**: em gravação mista, a coleção cujo gate não viu novidade preserva exatamente o estado atual, sem ganhar campos padrão; entrada vazia não roda merge nem consolidação lateral. A uniformização do número do processo para o formato CNJ continua sendo persistida quando o estado oficial guarda o valor fora desse formato, e o `deadlineConflict` tem a mesma regra de `null`/vazio no casamento por alias e no upsert externo.
- **Domicílio Eletrônico e coletores**: a ingestão do Domicílio só avança a janela de captura depois de guardar o que foi coletado; repetição idêntica da coleta não muda a revisão nem os horários do registro. Sem monitoramento aceito, o primeiro acesso não dispara DJEN nem INPI; a varredura INPI pulada aparece como aviso, não como sucesso.
- **Prazos e recorrência**: a conferência trata suspensões longas por intervalo, sem corte silencioso em 400 dias, e recusa explicitamente bloqueio acima de 365 dias; séries antigas de compromissos voltam a aparecer; datas ISO com horário inválido são recusadas; a derivação de dia útil não entra em laço em `9999-12-31`.
- **Cálculos e LC 142**: as premissas da LC 142 exibem o erro da consulta de índices e a falta de `FC_API_KEY` responde 409; o fluxo de Tempo não reaproveita resultado residual de RMI nem gera o memorial da modalidade errada; texto do CNIS acima de 800 mil caracteres é recusado com o limite real; dias, prazos em meses, carência e periodicidade aceitam apenas inteiros válidos.
- **Equipes e backups**: cópias guardadas no servidor e documentos sem registro ficam restritos ao escritório autenticado; desligar ou excluir um membro transfere processos atribuídos por equipe (exceto os particulares) e limpa concessões individuais e vínculos; o membro suspenso aparece como "Suspenso" e sem controles de membro ativo; as equipes validam os tipos dos campos na criação e na edição.
- **Financeiro**: o gráfico deixa de somar recebimentos estornados e despesas reembolsadas; status de lançamentos aninhados e duplicidade de identificadores são validados; a carteira por responsável passa a considerar `responsibleUserIds`, e não só o nome legado.
- **Documentos e auditoria**: ao purgar um documento, a auditoria deixa de mostrar o nome da origem, inclusive em eventos antigos e em derivados, sem apagar o nome de outro documento com nome parecido.
- **Relatórios e PDFs**: o XLSX do PJe neutraliza fórmulas com formas largas e caracteres invisíveis; o memorial PDF recusa resultado vazio ou fora da estrutura mínima e informa o SHA-256 dos bytes finais.
- **Importação e backup**: planilhas importam Estado e Profissão, CNJ sem dígitos antes do hífen recebe aviso, e backup v2 com data legítima em `DD/MM/AAAA` volta a restaurar.

### Segurança

- **Rótulo textual de nível de sigilo zero**: `hasPositiveSecrecyLevel` reconhece rótulos por extenso de nível zero (como “Sem Sigilo (Nível 0)” e “Nível 0”, inclusive variações de acento, maiúsculas e parênteses) como não sigilosos, preservando rótulos positivos e casos numéricos; contexto de IA, classificação de publicação (`isPublicationRestricted`) e cálculo informativo do e-mail seguem a mesma regra. Cobertura: `tests/secrecy_level_label_contract.test.mjs`.
- **Classificação de restrição de publicação**: o cálculo informativo do e-mail manual e a classificação compartilhada de publicação restrita passam a reconhecer nível de sigilo textual não numérico (como “Segredo de Justiça (Nível 1)”) e a tag `segredo-de-justica` no próprio registro ou no processo vinculado, alinhados a `isSecretOrRestrictedRecord`; publicações públicas e nível zero continuam não restritos.
- **Envio manual de publicação por e-mail**: mantém o conteúdo oficial completo, inclusive o teor integral de publicações restritas ou privadas acessíveis ao administrador, como ação humana explícita de `admin`/`master_admin` com CSRF; a política fica explícita em `specs/email-policy.md`, nos dois modais de envio manual e na resposta das rotas individuais e de lote (`contentPolicy: 'manual-full-official'` e `includesRestrictedContent`), sem alterar o conteúdo enviado, o prazo, o tratamento ou a ciência.
- **Diretório de membros**: documentado que `GET /api/office` e `GET /api/auth/users` devolvem o diretório completo de `publicUser` a qualquer membro autenticado do mesmo workspace, sem escalada de escrita; uma eventual minimização para perfis sem `members.manage` fica registrada como decisão de produto pendente em `specs/office-teams-access.md`.
- **Ocorrência de série particular**: a ocorrência editada continua particular mesmo depois de retirar o cliente e o processo. As que versões anteriores gravaram como do escritório deixam de aparecer para a equipe, inclusive quando a série só é particular pela publicação.
- **Série que a pessoa não acessa**: com o acesso restrito por processo, quem não vê uma série de compromissos não consegue mais cancelar nem alterar um dia dela na agenda dos outros. A tela avisa que nada foi salvo.
- **Vínculo da cópia com o escritório**: as novas cópias só abrem no escritório de origem. Cópias antigas, sem esse vínculo, exigem confirmação e só são aceitas em instalação com um único escritório.
- **Proteção contra outros sites**: o servidor recusa domínio desconhecido, requisição iniciada por outra página e corpo que não seja JSON, inclusive na tela de cadastro inicial. Quem acessa por um nome próprio na rede deve informá-lo em `ATRIUM_ALLOWED_HOSTS`.
- **Auditoria**: a trilha não mostra mais aos colegas o número, o cliente ou a tarefa de um registro particular. Isso vale também para o motivo do descarte e para as tarefas criadas a partir de publicação particular de um processo que é também do escritório. Quando não há como confirmar que o detalhe é do escritório, só a ação aparece. Vale para eventos antigos, busca, assistente e exportação. Andamento que cita um processo apensado, e boletins, andamentos e atendimentos de versões anteriores, continuam legíveis quando são comprovadamente do escritório. CPF e CNPJ aparecem mascarados e a troca de uma chave não registra parte dela.
- **Processo particular excluído**: o número deixa de aparecer para a equipe na lista de processos que não devem voltar. A exclusão passa a valer só para o acervo de onde o processo saiu, então o escritório continua descobrindo o mesmo processo, e só quem excluiu ou administra pode reativar a descoberta. Salvar a mesma aba mais de uma vez não muda de quem é a exclusão, e o ATRIUM não informa a uma pessoa que outra excluiu o mesmo número. Itens gravados por versões anteriores, sem dono, aparecem só para quem excluiu o processo e continuam valendo. Quem administra e já tinha excluído o mesmo número do acervo particular consegue também impedir a descoberta para o escritório; antes, esse pedido era ignorado sem aviso.
- **Andamentos do DataJud**: quando o mesmo processo está no acervo do escritório e no particular de alguém, cada cadastro recebe o andamento, e a tarefa traz o cliente do próprio cadastro. O nome do cliente particular não aparece mais na tarefa que a equipe vê.
- **Tarefa criada de uma publicação**: o acesso segue o sigilo do processo no mesmo acervo. A tarefa, o prazo e o compromisso de um processo sigiloso do escritório não aparecem mais para a equipe quando alguém tem o mesmo processo como particular, e os de um processo aberto continuam visíveis.
- **Avisos, boletim e organização automática**: o prazo, a audiência e o andamento do escritório voltam a ser avisados quando alguém tem o mesmo processo como particular, sempre para quem é do processo do escritório. O cliente e o responsável do cadastro particular não entram no aviso nem na tarefa da equipe.
- **Telas com o mesmo processo no escritório e no particular**: publicações, tarefas, painel, atividade e busca mostram o cliente e os envolvidos do cadastro certo, e os formulários de publicação, providência, tarefa, compromisso e atendimento não oferecem mais o processo nem o contato particular em um registro do escritório.
- **Cliente particular em registro do escritório**: abrir a tela ou salvar um processo não grava mais o cliente particular de alguém na tarefa, na publicação ou no compromisso da equipe, nem esconde esses registros dela. O servidor recusa esse cliente também quando ele vem de uma aba aberta antes da atualização, mesmo que ela exclua o processo particular na mesma gravação, mantém o resto da gravação, e a tela avisa, inclusive quando o recusado foi só o número do processo. Salvar um processo não troca mais o cliente que alguém informou na tarefa. O que a pessoa editou enquanto a gravação corria continua na tela, e o que um colega salvou nesse mesmo instante, em qualquer lista ou nas configurações, não é mais desfeito nem apagado pela gravação seguinte. A publicação que alguém cadastra no próprio processo particular volta a receber o cliente, sem aparecer para a equipe.
- **Registro que não pode ser gravado**: quando a pessoa cria uma tarefa, uma publicação, um compromisso ou um atendimento que o acesso dela não permite gravar, por exemplo só com o número de um processo de que ela não participa, a tela avisa que o registro não foi salvo e mantém o formulário aberto. Antes, dizia que tinha salvado.
- **Cadastro de processo**: quem tem um processo particular consegue cadastrar o mesmo número para o escritório. O aviso de número repetido vale só dentro do mesmo acervo.
- **Coleta do eproc e do PJe**: a intimação e a tarefa de um processo do escritório continuam visíveis para a equipe, com o cliente do escritório, mesmo quando alguém tem o mesmo processo como particular. O cliente e o contato particulares não entram mais no registro da equipe, e a coleta corrige os que já tinham entrado: o nome, o contato, o trecho da publicação e a menção no título do processo, ao lado de palavras como “Reintegração”, “Dano moral” ou “Bradesco”, saem juntos, sem cortar o nome de outra pessoa, como “Ana Lima do Coração de Jesus”, e o registro cuja origem não puder ser confirmada continua oculto. O nome copiado para a tarefa ou o compromisso que alguém criou sai junto com o da publicação. O cliente que o escritório comprova, por contato ou pelo processo, e o que alguém digitou não são apagados, mesmo que o contato particular já tenha sido excluído, e a correção não fica lenta com milhares de contatos. O relatório atualiza todos os cadastros do número, e os autos baixados ficam no cadastro de quem pediu.
- **Cliente sugerido pela IA**: quando o mesmo processo está no acervo do escritório e no particular de alguém, a sugestão vale só para o cadastro de onde veio a evidência. O cliente, o contato e o trecho do particular não chegam ao processo nem às tarefas da equipe, e as tarefas que já existiam na tela também recebem o cliente confirmado.
- **Processo repetido em dados antigos**: quando o cadastro do escritório e o particular tinham o mesmo identificador do DataJud, salvar a tela de quem não vê o particular apagava o do escritório. Os dois agora são mantidos, sem revelar o particular. O mesmo vale quando quem salva é a própria pessoa dona do particular. A publicação com identificador repetido também é alterada só no acervo certo, sem perder a mudança nem ganhar cópias.
- **Monitoramento particular**: a OAB, o nome e os processos de um termo particular saem das mensagens de sincronização, dos avisos de falha e da situação de todas as fontes que o escritório vê, em qualquer formato, inclusive com o número partido em dois por “E”, “ou” ou `&amp;`. Mensagens comuns, como “erro 500/PR”, “lote 12345-SP”, “duração 12345 ms”, “timeout após 12345”, “porta TCP 12345”, “limite 12345” e “valor 12,345”, deixam de ser confundidas com uma inscrição na OAB.
- **Relato de erro**: senhas e chaves em JSON, cabeçalhos de autorização, todos os cookies, CPF e CNPJ sem pontuação ou com espaços e caminhos do Windows com espaço são removidos antes do envio. O mesmo vale para PIN, senha escrita em frase, inclusive com o nome do portal ou da pessoa (“senha do gov.br: …”, “senha da Dra. Teste: …”), na linha seguinte, em XML, em campo de formulário ou em comando `curl` e `docker login`, e para CPF e CNPJ com qualquer separador, também na auditoria. Senha com o portal entre aspas, no plural ou depois de seta também sai, inclusive entre aspas angulares ou curvas, com espaço no meio, ou depois de um aviso (“senha inválida: …”, “senha errada, tente …”), mesmo com reticências, com aspas que não fecham ou na linha de baixo, e avisos como “senha do gov.br: inválida”, “senha do PJe - TypeError”, “chave inválida: deadlineMode”, “chave inválida: tabelaINSS” e “chave inválida: processos[0].cliente” continuam legíveis.
- **Contas**: ativar a verificação em duas etapas troca a sessão; mudar o e-mail cancela links de redefinição pendentes; redefinir a senha libera a conta bloqueada; e o tempo de resposta do login não indica se a conta existe.
- **Busca**: um texto com milhares de sinais de pontuação, aspas ou acentos repetidos não paralisa mais o servidor ao ser indexado.
- **Leitura do CNIS e demais textos**: acentos repetidos aos milhares, colados ou dentro de um PDF, não param mais o servidor. O mesmo limite vale para contatos, documentos, publicações e textos de tribunal.
- **Planilhas**: um arquivo pequeno que declara uma área enorme, aplica links a faixas inteiras ou traz conteúdo interno malformado é recusado sem paralisar o servidor. A leitura da importação e do CNIS roda em um processo separado, com limite de tempo e de memória, e a resposta tem teto de 64 MB e prazo de entrega. Cada pessoa tem uma leitura por vez, cancelar o envio libera a vaga, e os escritórios se alternam: nem as contas de um impedem os outros de importar, nem o contrário. São recusadas planilhas com mais de 10.000 comentários.
- **Convites**: o link volta a funcionar quando o cadastro não é concluído no prazo.
- **Sigilo em notificações, boletins e caixa de entrada**: registro restrito por nível ou rótulo de sigilo, inclusive quando o sigilo vem só do processo vinculado, é redigido em notificações, boletins e fila de envio; a caixa de entrada HTTP também redige título, número e cliente de tarefa restrita; flags de sigilo numéricas e textuais (`"true"`, `1`, `"sim"`, `"on"`) são reconhecidas pelo mesmo critério.
- **Varredura INPI e dados de versões anteriores**: as rotas do INPI respeitam o papel de cada membro, aceitam somente o domínio oficial e bloqueiam conteúdo ativo no scanner; o servidor devolve `currentRevision` no 409 de revisão; o estado e o backup aceitam data legítima em `DD/MM/AAAA` de versões antigas.

### Alterado

- **Versão 3.6.1 e cache do frontend**: pacote, aplicativo desktop (Tauri e Cargo), instaladores e `PKGBUILD` alinhados para `3.6.1`; a entrada `index.html` → `bootstrap.js` → `portal.js` e o manifesto de versões de ativos seguem na linha `3.6.1` (sufixos de cache-busting preservados).

## 3.6.0 — 2026-12-22

### Segurança

- **Sessões e dispositivos confiáveis**: encerrar o acesso de alguém fecha na hora as telas que recebem atualizações em tempo real. Isso vale para desativação, exclusão, rebaixamento, troca de senha, transferência de titularidade, redefinição e bloqueio do escritório. O navegador confiável dispensa só o código da verificação em duas etapas: a senha volta a ser pedida quando a sessão expira. Cada conta guarda até 5 dispositivos confiáveis.
- **Verificação em duas etapas**: um código já usado não é aceito de novo, inclusive ao desativar a proteção, trocar a senha ou redefinir o escritório.
- **Permissões do escritório**: valores financeiros, leads, prazos e registros privados respeitam o papel de cada membro também na busca, na auditoria, no assistente e nas exportações.
- **Aplicativo desktop**: a janela só abre a tela local e o servidor do próprio ATRIUM. Se o gerador aleatório do sistema falhar, o aplicativo não cria chaves e mostra o motivo.
- **Instaladores**: `install.ps1`, `install.sh` e a montagem do aplicativo conferem o SHA-256 e param se o arquivo não constar da lista ou não conferir. `SHA256SUMS.txt` cobre todos os arquivos da release, inclusive o `.zip` usado pelo `install.ps1`.

### Privacidade

- **Arquivos restritos ao seu usuário**: no Linux e no macOS, dados, cópias de segurança, registros e chaves ficam acessíveis só à sua conta do sistema.
- **Saída limpa**: ao sair, o conteúdo da tela é apagado em todas as abas abertas.
- **Anexos do assistente**: ficam isolados por usuário e são apagados ao fim do prazo de guarda.

### Interface

- **UI V2**: telas próprias para carga, falha e recuperação dos dados; resolução de conflito com escolha explícita entre as versões; barra de situação com o próximo passo; ajustes de foco, teclado, contraste e alvos de toque no celular.

### Desempenho

- **Abertura e uso**: o servidor carrega o navegador de automação só quando ele é necessário, evita reenviar dados que não mudaram e guarda em memória as consultas mais frequentes.
- **Documentos e portais longos**: a leitura de páginas do eproc e de arquivos grandes não trava mais o servidor.

### Cálculos e importação

- **Cálculos**: valores ausentes, datas impossíveis e deduções negativas são recusados com mensagem clara, e os arredondamentos de centavos foram corrigidos.
- **Importação**: planilhas, extratos do CNIS, calendários e respostas de tribunais passam por limites de tamanho e validação de formato. As exportações CSV neutralizam fórmulas.

### Alterado

- **Atualização do aplicativo desktop**: o ATRIUM avisa quando há versão nova e não baixa, instala nem reinicia sozinho.
- **Pasta de dados do servidor local**: o aplicativo desktop passa `ATRIUM_DATA_DIR` ao servidor, no lugar do nome antigo. A pasta é a mesma.
- **Versão 3.6.0 e cache do frontend**: pacote, aplicativo desktop (Tauri e Cargo), instaladores, `PKGBUILD`, entrada `index.html` → `bootstrap.js` → `portal.js` e manifesto de versões de ativos alinhados para `3.6.0`.

## 3.5.1 — 2026-12-11

### Corrigido

- **Servidor local sobe ao reabrir no Windows (SEN-01)**: o servidor do aplicativo desktop entra em um Job Object do Windows e é encerrado junto com o ATRIUM, mesmo quando o aplicativo é fechado à força. Na reabertura, um servidor anterior que ainda segure os dados só é encerrado se for o Node desta instalação; caso contrário, nada é encerrado e a tela de erro explica o motivo. Porta ocupada na abertura leva a nova tentativa em outra porta.
- **Gravação mais tolerante a bloqueios do Windows (SEN-01)**: a gravação de `app-state.json` repete por menos de 1 segundo quando o arquivo está preso por antivírus ou indexador (`EPERM`/`EBUSY`), e os bancos SQLite de notificações, agendamento do eproc e cache judicial esperam até 5 segundos por um bloqueio (`busy_timeout`).
- **Tela de erro em vez de janela vazia (SEN-03)**: se o servidor local não responder em 20 segundos ou for encerrado durante a abertura, a janela mostra o motivo, o caminho completo do `server.log` e o botão "Tentar de novo". O aplicativo não fecha mais sem aviso.
- **Tela inicial no tema do sistema (SEN-04)**: a tela de abertura e a tela de erro seguem o tema claro ou escuro do sistema e não dependem de rede.
- **Sem servidor órfão (SEN-05)**: cada abertura, nova tentativa e servidor anterior encerrado fica registrado com data e hora no `server.log`.

### Alterado

- **Versão 3.5.1 e cache do frontend**: pacote, aplicativo desktop (Tauri e Cargo), entrada `index.html` → `bootstrap.js` → `portal.js` e manifesto de versões de ativos alinhados para `3.5.1`.

### Voltar para a 3.5.0 sem perder dados

O formato dos dados não mudou: `app-state.json`, bancos SQLite e trava de instância são os mesmos da 3.5.0. O único arquivo novo é `%APPDATA%\ATRIUM\server.pid`, que a 3.5.0 ignora.

1. Feche o ATRIUM.
2. Copie a pasta `%APPDATA%\ATRIUM\data` para um local de backup.
3. Instale o instalador da 3.5.0 por cima da 3.5.1. O instalador não altera `%APPDATA%\ATRIUM`.
4. Se quiser, apague `%APPDATA%\ATRIUM\server.pid`.

## 3.5.0 — 2026-12-08

### Adicionado

- **Sincronização parcial com o ATRIUM Pro v6.168.0**: incorporados módulos compartilhados de estado, acesso do escritório (ACL em `POST /api/state`, reautenticação e proteção de `office.principal`), notificações, integrações judiciais (eproc, PJe e Domicílio), cálculos, processos e publicações.

### Corrigido

- **Estado mais seguro na abertura**: o Store valida o envelope de `GET /api/state` antes de alterar a tela, evitando sobrescrita de estado em falha de rede ou resposta incompleta.
- **Transporte HTTP**: fechamento de conexão em `413` e retorno `400` para estado corrompido.
- **OAB privada, interface e tarefas**: correspondência estrita por número de inscrição da OAB, histórico de acessos em português natural, ajustes em telas compartilhadas e persistência da preferência Lista/Kanban em Tarefas.

### Alterado

- **Identidade do escritório e suspensões**: apenas quem administra o escritório pode alterar a identidade do escritório e as suspensões.
- **Versão 3.5.0 e cache do frontend**: versão alinhada para `3.5.0` no HTML, bootstrap, portal, PKGBUILD e manifesto de versões de ativos.

## 3.4.0 — 2026-11-27

### Adicionado

- **Retorno tátil e preferências do aparelho**: pulso nativo no iOS/Safari 26.5+ e Android com ativação controlada, desligamento limpo do DOM tátil e aviso automático quando o sistema reduz movimento.
- **Simulação e testes novos**: adicionadas coberturas para iPhone Safari 26.5+ (`tests/ui_v2_ios_simulation.mjs`), retorno tátil (`tests/haptics_ios.mjs`), concordância gramatical (`tests/plural_contract.mjs`), limites de planilha (`tests/spreadsheet_import_limits.test.mjs`), contrato unitário de busca (`tests/search_contract_unit.test.mjs`) e suíte de hardening/integrações.

### Corrigido

- **Navegação e layout responsivo**: barra lateral condensada em dois grupos recolhíveis, transição de tema escuro consistente, autenticação em coluna única com conferência de abas sem truncamento, painéis expansíveis e rolagem móvel no `window` sem perda de foco na barra inferior.
- **Concordância e detalhes de interface**: contagem singular/plural sem parênteses nas métricas de Configuração, e-mails, integrações judiciais, cálculos e financeiro; preservação de metadados eproc e `caseValue` na edição de processos; link de certidão DJEN e etiquetas de horário na Agenda.
- **Concorrência, segurança e privacidade**: fila reentrante em mutações de estado e escrita atômica com arquivos temporários únicos, proteção contra SSRF com pinagem de DNS em provedores de IA, verificação de caminho real (`realpath`) ao servir arquivos estáticos, filtragem de acesso na busca, diagnóstico, comandos assíncronos e reautenticação em alterações sensíveis de perfil.
- **eproc e DJEN**: login com certificado no eproc 9.24 (TRF4/JFRS), janelas de captura DJEN por dia de São Paulo e tratamento de falha de autenticação de portal sem vazamento entre escopos.

### Alterado

- **Consulta TJRS por chave desativada**: rotas legadas de prévia, sincronização e download via sidecar/omni respondem `410` com orientação explícita para uso do eproc via certificado A1, e o monitor legado de sidecar foi aposentado.
- **Versão 3.4.0 e cache do frontend**: pacote, desktop Tauri, instaladores, PKGBUILD, manifesto de versões e documentação atualizados para a versão 3.4.0.

## 3.3.2 — 2026-11-24

### Corrigido

- **Suíte completa de testes**: o orquestrador passa a executar as suítes no ambiente sintético, eliminando respostas 402 falsas em documentos, IA, segurança e multi-tenant.
- **Tooltip do topo**: o balão de tema e notificações volta a ficar dentro da tela e mantém o vão de 6px sem cobrir o botão.
- **Relatórios**: a view ganhou cabeçalho editorial e título acessível, corrigindo a hierarquia e o teste de movimento reduzido.
- **Cadastro de membro no Escritório**: a confirmação com QR, código e segredo não é mais apagada por um render assíncrono; o contêiner também deixou de usar HTML inválido.
- **Modal do escritório**: a animação é desativada de fato quando o usuário prefere movimento reduzido.
- **Primeiro acesso**: removido o campo legado `bootstrapRequired`, que não era usado pelo servidor e contradizia o contrato de setup sem token.

### Alterado

- **Edição manual explicitada**: a UI de notificações não promete mais boletins automáticos; coleta e envio permanecem manuais nesta edição.
- **Baseline de UI**: o orçamento de dívida passa a refletir as 19 views do Senda, com teto inicial de 1.333 achados e regra de não crescimento.
- **Versão 3.3.2 e cache do frontend**: pacote, desktop, instaladores, documentação e referências versionadas foram atualizados para evitar cache antigo.

## 3.3.1 — 2026-11-24

### Adicionado

- **Estado vazio de Tarefas mais claro**: a lista agora distingue primeiro uso, resultado vazio por filtro e tarefas concluídas. Cada estado explica a situação e oferece a ação adequada, com navegação por teclado, aviso a leitores de tela e respeito a movimento reduzido.
- **Teste dedicado do estado vazio**: cobertura sintética em 375px, temas claro e escuro, contrastes, ausência de overflow, foco visível, criação pelo botão existente e revisão de filtros.
- **Documentação de validação consolidada**: guia do testador, readiness técnico, roadmap, decisões e plano mestre passam a descrever os contratos atuais da edição local.

### Corrigido

- **Publicações: edições preservadas com extensões do navegador.** A identificação dos controles do detalhe deixa de usar atributos `data-*` genéricos e passa a considerar apenas os atributos oficiais do ATRIUM. Assim, uma extensão não faz a tela perder alterações já feitas ao atualizar a publicação.
- **Instalação manual no Windows**: `install.ps1` agora reconhece o pacote `atrium-senda`. Antes, a validação exigia o nome `atrium` e interrompia a instalação do pacote oficial.
- **Pacote Arch gerado com somas corretas**: o workflow de release cria o `PKGBUILD` final com os hashes SHA-256 do AppImage, do arquivo `.desktop` e do ícone da própria versão, sem depender de hash antigo nem mover a tag. O modelo no repositório falha fechado e não deve ser compilado diretamente.

### Alterado

- **Versão 3.3.1 e cache do frontend**: pacote, desktop, instaladores, documentação e referências versionadas da cadeia de entrada foram atualizados para evitar que o navegador continue usando arquivos da versão anterior.

## 3.3.0 — 2026-11-20

### Adicionado

- **Paridade completa da Central Cível e Financeira**:
  - **Juros simples ou compostos** (`juros.capitalizacao`), **juros compensatórios separados dos moratórios** (`jurosCompensatorios` — cenário de desapropriação com opção `incidirMoratoriosSobreCompensatorios`), **multa contratual independente**, **cumprimento de sentença art. 523 §1º CPC** (`multa_10` / `multa_e_honorarios_10`) e **custas finais fixas** (`custasFinais`) na Planilha Judicial (`lib/calc/civel.mjs`).
  - **Perfis jurídicos rápidos** (5 botões de preenchimento na Planilha Judicial: Lei 14.905/24, Cível 1% INPC, Fazenda EC 113 SELIC, Poupança e Desapropriação) e **gerador de parcelas mensais recorrentes** (1 a 120 meses).
  - **Série `POUPANCA` contínua pré/pós 04/05/2012**: emenda automática entre regra antiga (`SGS 25` até 04/2012) e regra nova (`SGS 195` a partir de 05/2012) em `lib/calc/source.mjs`.
  - **Sub-abas e exportações**: seleção livre de até 5 índices no comparativo de Correção e Deflação, seletor **Simples / Composta** no Solver TVM, download direto do `.htm` reparado com `https://`, botão para copiar a minuta de notificação no Reajuste de Aluguel, **Copiar p/ petição** e **Exportar CSV** para as planilhas cíveis e financeiras.
  - **Memorial detalhado em PDF com identidade visual ATRIUM** (`lib/calc/pdf/calc-report.mjs`, `POST /api/calc/relatorio-pdf`): novo botão *Baixar PDF (ATRIUM)* com timbre do escritório, brasão vetorial, identificação opcional dos autos e assinatura técnica do advogado em todas as abas (`Cível`, `Trabalhista` e `Previdenciário`).

### Corrigido

- **Solver TVM**: passa a devolver `capitalizacao` e `timing` explicitamente em `solveTvm` (`lib/calc/civel-juros-tvm.mjs`) e na rota `/api/calc/civel/tvm`.

## 3.2.0 — 2026-11-20

### Adicionado

- **Central de Cálculos Cíveis e Financeiros liberada nativamente na edição local**: além da Planilha Judicial (Lei 14.905/2024 e Resolução CMN 5.171/2024, com transição automática em 30/08/2024), a aba Cível passa a contar com sub-navegação para **Correção e Desatualização Reversa**, **Tabelas PRICE e SAC analíticas**, **Financiamento Imobiliário SFH (SACRE, SAC e PRICE com TR, MIP, DFI e TCA)**, **Equivalência de Taxas em 7 bases e Solver TVM**, **Reajuste de Aluguéis e Contratos** (com cláusula de piso zero em deflação e minuta de notificação) e **Importador e Reparador de Planilhas `.HTM` Legadas** (conversão automática de links `http://` pré-01/06/2023 para `https://`).
- **Série `INCC-DI` (SGS 192)** adicionada ao catálogo oficial do BCB e `BigInt` decimal estendido com arredondamento bancário `half-down`, exponenciação inteira (`powInt`) e radiciação por Newton-Raphson (`nthRoot`).

### Corrigido

- **Sincronização das correções de segurança, cálculos e estabilidade do BugHunt**: correção do sinal de juros em amortizações e descontos no motor cível (`BUG-06`), isolamento de escopo privado e RBAC em `state.calculations` (`BUG-10`), proteção contra SSRF/DNS rebinding (`network-guard.mjs`), consistência de `Store.load()`/`rebaseOnServerState()`, projeção de avos e datas bissextas no motor trabalhista (`BUG-05`), concomitância em marcos de tempo de contribuição (`BUG-09`) e overrides/snapshots do assistente LC 142 (`BUG-07`, `BUG-08`, `BUG-17`).

## 3.1.4 — 2026-11-15

### Alterado

- **Escopo Básico Local (`basic`) como padrão oficial do Senda**: o aplicativo inicia na superfície Basic (Processos, Publicações, Tarefas, Agenda, Contatos, Integrações Judiciais somente leitura, Auditoria e Configurações) e bloqueia mutações locais nos módulos exclusivos dos planos pagos na nuvem (Financeiro, Cálculos, Documentos com OCR e Atrium IA).
- **Promoção direta do ATRIUM Pro & Pro IA na nuvem**: tela de acesso, painel de Configurações e documentação passam a destacar a degustação de 14 dias em `https://atrium.adv.br/discover/` e a nova página oficial `https://senda.atrium.adv.br/discover/`.
- **Licença alterada para FSL-1.1 (Uso Local Não-Concorrente)**: mantém o uso local gratuito para advogados em suas próprias máquinas e veda a oferta do código como SaaS, serviço hospedado ou produto concorrente do ATRIUM.

## 3.1.3 — 2026-11-14

### Alterado

- **A trava de token de ativação saiu do primeiro acesso**: quem instala o ATRIUM agora cria a conta de administrador sem precisar de token. O app desktop não gera mais `SETUP_BOOTSTRAP_TOKEN` e o campo "Token de ativação" deixou de existir na tela de primeiro acesso.
- **Instalação manual e aplicativo desktop passam a se comportar igual**: a instalação por `pnpm start` nunca exigiu token; agora o aplicativo desktop também não exige.
- A configuração cloud deixa de exigir `SETUP_BOOTSTRAP_TOKEN` e o painel administrativo deixou de reportar o status desse segredo.

### Corrigido

- A tela de primeiro acesso não pede mais um segredo que o aplicativo desktop gerava mas nunca exibia — o valor ficava apenas no arquivo `.env`, sem caminho de leitura para quem não conhecia o arquivo.

## 3.1.2 — 2026-11-14

### Corrigido

- **O endereço da versão na nuvem virou link no FAQ**: a resposta sobre Windows, Mac e Linux citava `atrium.adv.br` como texto simples, sem link para a versão hospedada.

## 3.1.1 — 2026-11-14

### Corrigido

- **Botão "Conheça o Atrium" não quebrava mais o aplicativo**: o link apontava para `/discover/`, rota que o servidor não atende. Na tela de acesso, o botão virou "Versão na nuvem", que abre o serviço hospedado em uma aba nova.
- **Promoção da versão na nuvem**: a tela de acesso ganhou um bloco próprio com o botão "Conhecer a versão na nuvem", a navegação da landing page ganhou o link "Versão na nuvem" e o banner final ganhou a chamada "Ver planos na nuvem".
- **Navegação da landing page em uma linha**: os links deixaram de quebrar em duas linhas e os itens menos usados somem progressivamente em telas estreitas, sem espremer o botão de acesso.
- **Instaladores republicados** para Windows x64 e ARM64 (NSIS e MSI), Linux (deb, rpm e AppImage) e macOS (dmg), agora com a interface corrigida.

### Alterado

- A lista de frases de segurança da tela de acesso foi removida: o espaço passou a ser ocupado pela promoção da versão na nuvem.
- O botão "Ver planos" do rodapé do cartão de acesso agora leva aos planos da versão na nuvem.

## 3.1.0 — 2026-11-13

### Novo

- **Aplicativo desktop para Linux**: pacotes `.deb` (Debian 12+, Ubuntu 22.04+, Mint, Pop!_OS, Zorin), `.rpm` (Fedora 36+, RHEL 9+, Rocky, Alma, openSUSE) e AppImage para qualquer distribuição x64, com script `packaging/linux/install.sh` que detecta a família da distribuição e confere o SHA-256.
- **Arch Linux**: `PKGBUILD` em `packaging/arch/` empacota o AppImage oficial como `atrium-senda-bin`, com entrada no menu e ícone.
- **Aplicativo desktop para macOS**: builds separados para Apple Silicon (`aarch64`) e Intel (`x64`), com `.dmg`, ícone `.icns` e dados em `~/Library/Application Support/ATRIUM`.
- **Aplicativo desktop para Windows ARM64**: instalador NSIS nativo com Node 24 `win-arm64` oficial, para Windows 11 em Snapdragon e outros ARM64.
- **Camada de movimento da UI V2**: menus com origem no gatilho, entrada de modal, toast, tooltip com 80 ms de intenção, troca de ícone do tema, selo de notificações e indicador Lista/Kanban nos tokens do sistema.

### Alterado

- **Instalador Windows** atualizado para 3.1.0 (NSIS e MSI) e texto de metadados sem qualificador de marketing.
- **Fim do Node exclusivo do Windows**: o staging baixa o Node 24 oficial da plataforma alvo (`win32`, `linux`, `darwin`; x64 e arm64) e extrai com `tar`, sem PowerShell.
- **Caminhos por sistema**: `%APPDATA%\ATRIUM` no Windows, `~/Library/Application Support/ATRIUM` no macOS e `${XDG_DATA_HOME:-~/.local/share}/atrium` no Linux.
- **Encerramento do servidor no Unix**: grupo de processos com `SIGTERM` e, se preciso, `SIGKILL`, alcançando coletor e Chromium.
- **Entrada de view**: uma única animação direcional, removendo a sobreposição de 280 ms do CSS com 200 ms do controlador.
- **Indicador Lista/Kanban** e chevrons de análise/publicações alinhados a `--v2-duration-*` e `--v2-ease-*`.

### Corrigido

- Geração de `AUTH_ENCRYPTION_KEY` no Unix passa a ler `/dev/urandom`, em vez do gerador de emergência baseado em tempo.
- Publicação multi-plataforma usa um único `SHA256SUMS.txt` e um `latest.json` serializado por plataforma.

## 3.0.2 — 2026-11-09

### Corrigido

- **Executável não abria**: o instalador não levava as dependências de produção (junctions do pnpm não sobrevivem ao pacote) e o servidor morria com `ERR_MODULE_NOT_FOUND`. O staging agora instala com `node-linker=hoisted` (árvore real, sem links) e o mapa de recursos do Tauri preserva a estrutura de pastas; integralmente testado no ciclo instalação → primeiro acesso → `/api/health` 200 → reinício.
- **Segredos de runtime do desktop**: o aplicativo agora gera `AUTH_SESSION_SECRET`, `AUTH_ENCRYPTION_KEY` (32 bytes em base64) e `SETUP_BOOTSTRAP_TOKEN` no primeiro boot com o gerador criptográfico do Windows (BCryptGenRandom), persiste em `%APPDATA%\ATRIUM\.env` (sobrevive a atualizações) e injeta as variáveis no processo do servidor. A chave recusada/AUSente é regenerada na inicialização.

### Alterado

- `ATRIUM_FRONTEND_ORIGINS` deixou de ser gravado com porta dinâmica (que ficava obsoleta no boot seguinte); as cadências de colete agendadas continuam fora da edição aberta (coleta é manual).

## 3.0.1 — 2026-11-09

### Corrigido

- Referências a marca concorrente removidas de código, pedidos e testes (guardião de neutralidade de marca agora proíbe o termo).

## 3.0.0 — 2026-11-09

### Recomposição da edição aberta

Esta versão marca o retorno do ATRIUM Senda como projeto aberto ativo, recomposto a partir da linha principal do ATRIUM com todas as correções acumuladas no período: publicações e triagem/tratamento, captura DJEN, integrações judiciais somente leitura (eproc nacional, PJe nacional), módulo de cálculos, documentos com OCR, assistente IA opcional, auditoria, UI V2 e o instalador do aplicativo.

### Novo

- **Aplicativo desktop para Windows**: instalador NSIS/MSI (`ATRIUM_Setup_3.0.0_x64.exe`) com Node.js empacotado, inicialização automática do servidor local, atalho no menu Iniciar e atualização silenciosa pelas releases do GitHub.
- Portas dinâmicas em `127.0.0.1`, dados do escritório em `%APPDATA%\ATRIUM\data` e logs em `%APPDATA%\ATRIUM\logs`.
- Instalação manual continua suportada (`pnpm start` ou `ATRIUM.bat`).

### Removido da edição aberta

- **Camada comercial do produto hospedado**: papéis Basic/Pro/Pro IA, cobrança, cortesia e verificação de assinatura por escritório.
- **Plano de administração da plataforma hospedada** (`/api/platform/*`, painel `/admin.html`): configurações de instância, chaves globais, suporte e telemetria interna — exclusivos da operação do serviço hospedado.
- **E-mails de ciclo de vida e comerciais** (trilhas de ativação e novidades).
- **Base de habilidades jurídicas calibrada** do Assistente. O Assistente permanece disponível com chave própria do escritório; a assistência calibrada é exclusiva do produto hospedado.
- **Página pública /discover e aplicativos móveis** desta edição aberta.

### Segurança e privacidade

- Histórico público consolidado em uma importação única: caminhos locais de desenvolvimento e nomes de pessoas foram removidos da árvore importada.
- Revisada a superfície pública: artefatos de operação interna, chaves de exemplo reais e configurações de infraestrutura interna saíram do repositório.
- A auditoria de privacidade (`pnpm audit:privacy`) permanece obrigatória antes de publicar.

### Migração

- Dados de instalações 2.x: exporte o backup cifrado antes de atualizar (Configurações → Backup → Exportar). Consulte o [guia de atualização](docs/INSTALLATION.md).
- O app desktop cria um diretório de dados próprio; nenhuma infraestrutura remota é obrigatória.

## [2.1.1] - 2026-09-09

### Fixed

- Primeiro acesso separado entre cria├º├úo da conta e escolha opcional de monitoramento por OAB/UF.
- Decis├úo de monitoramento apresentada de forma expl├¡cita, sem aceitar cadastro profissional parcial.
- Publica├º├Áes abertas em ÔÇ£N├úo tratadasÔÇØ com janela inicial dos dois dias mais recentes e hist├│rico preservado.
- Rodap├® do processo sem sobreposi├º├úo ou c├®lula vazia, acesso por chave mais claro e exporta├º├úo t├®cnica identificada.
- Origens DJEN/DataJud deduplicadas durante a consolida├º├úo e na apresenta├º├úo de dados j├í existentes.

### Changed

- Importa├º├úo do acervo autenticado aguarda o portal concluir antes da consolida├º├úo com DJEN/DataJud.
- Documenta├º├úo de instala├º├úo e primeiro uso ganhou um roteiro direto para testadores sem experi├¬ncia t├®cnica.

## [2.1.0] - 2026-09-08

### Added

- Gest├úo de tarefas em Lista e Kanban, busca contextual e navega├º├úo entre registros vinculados.
- Monitoramento com chave judicial protegida e sincroniza├º├úo na abertura, ├ás 10h e manual.

### Fixed

- Edi├º├úo e exclus├úo confirmada de despesas, legibilidade e organiza├º├úo dos pain├®is.
- Teste de ponta a ponta aguarda o carregamento do estado antes de operar a interface.

### Changed

- Documenta├º├úo e inicializadores auxiliares organizados em pastas.
- Release validada pelo workflow completo, incluindo verifica├º├úo Windows A1.

## [2.0.0] - 2026-09-02

### Stable

- Primeira vers├úo est├ível do ATRIUM, com a interface V2 como ├║nica experi├¬ncia oferecida ao usu├írio.
- Distribui├º├úo Windows de um clique por `ATRIUM.bat`, com diagn├│stico e instala├º├úo idempotente.

### Added

- Dashboard operacional, contatos/clientes, CRM, processos, publica├º├Áes, Kanban, agenda, financeiro, documentos, prompts, assist├¬ncia por IA, auditoria, notifica├º├Áes, monitoramento, links e configura├º├Áes.
- Lan├ºamentos de despesas, custas e reembolsos vincul├íveis aos registros financeiros e processuais.
- Busca global e full-text derivada sobre entidades, documentos/OCR e conte├║do autorizado.
- Importador de planilhas com pr├®via e aplica├º├úo supervisionada.
- Temas claro/escuro, layouts responsivos, acessibilidade por teclado e motion reduz├¡vel.

### Changed

- Identidade p├║blica e labels correntes consolidados como ATRIUM 2.0.0 Stable.
- Bootstrap e imagem Docker alinhados a Node.js 24, pnpm 11.19.0 e lockfile congelado.
- Documenta├º├úo de instala├º├úo, uso, arquitetura, seguran├ºa e limita├º├Áes consolidada para a release.
- Pain├®is laterais fecham por clique externo quando n├úo h├í altera├º├Áes e pedem confirma├º├úo antes de descartar edi├º├úo pendente.
- Biblioteca de prompts compactada para quatro cart├Áes por linha em telas amplas, com a├º├Áes de altura reduzida.

### Security

- Persist├¬ncia AES-256-GCM com revis├úo, grava├º├úo at├┤mica, recovery e backups cifrados.
- Sess├Áes HttpOnly/SameSite, CSRF, RBAC, TOTP e separa├º├úo de segredos do Store frontend.
- Documentos privados cifrados, rotas protegidas e egress cadastral com allowlist, timeout, rate limit e circuit breaker.
- Distribui├º├úo exclui `.env`, dados, certificados, chaves, perfis e demais artefatos privados.

### Judicial

- Discovery conservador DJEN ÔåÆ CNJ ÔåÆ processo ÔåÆ DataJud ÔåÆ contatos/rela├º├úo de cliente quando autorizado por dados estruturados.
- Reconcilia├º├úo de clientes idempotente, com prioridade ao v├¡nculo manual, confian├ºa m├¡nima de 90% e Gemini opcional; advogado e parte contr├íria n├úo s├úo promovidos a cliente.
- Sess├Áes A1, PJeOffice e TOTP supervisionadas e separadas por portal, com suporte a m├║ltiplas abas e confirma├º├úo somente por evid├¬ncia positiva de autentica├º├úo.
- Pol├¡tica read-only expl├¡cita: sem ci├¬ncia, assinatura, peticionamento, protocolo, bypass ou confirma├º├úo autom├ítica de prazo.

### Documents

- Acervo com upload/download, preview seguro, exclus├úo l├│gica, restaura├º├úo, expurgo e deduplica├º├úo por checksum.
- OCR local configur├ível, extra├º├úo de texto, derivados textuais/PDF e indexa├º├úo full-text.
- Gerador de minutas preservado, com preview e exporta├º├úo Markdown.

### Registry Intelligence

- Valida├º├úo local de CPF; CNPJ num├®rico/alfanum├®rico via BrasilAPI; CEP via BrasilAPI/ViaCEP; diret├│rio de bancos.
- Compara├º├úo atual/encontrado, proveni├¬ncia, freshness/cache, QSA e sugest├Áes supervisionadas de duplicidade/conflito.

### User Interface

- Sistema Mineral Editorial, superf├¡cies read-first, inspectors, drawers e RecordLists responsivas.
- Microintera├º├Áes contidas, foco vis├¡vel, redu├º├úo de movimento e estados claros de opera├º├úo/erro.

### Testing

- CI em Node 24 com Lint/Test/E2E, Visual QA multiviewport e valida├º├úo A1 no Windows.
- Cobertura dirigida de seguran├ºa, concorr├¬ncia, recovery, persist├¬ncia, integra├º├Áes e fluxos reais sint├®ticos.

[2.0.0]: https://github.com/ricarossetto/Atrium-Senda/releases/tag/v2.0.0
