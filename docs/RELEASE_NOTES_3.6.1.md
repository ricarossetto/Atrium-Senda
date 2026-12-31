# ATRIUM Senda 3.6.1

Esta versão reúne as correções e melhorias feitas desde a 3.6.0: atualização segura de dados de versões anteriores, cópias de segurança vinculadas ao escritório, correções do Financeiro e dos honorários, cálculos e LC 142, coletores judiciais, sigilo e privacidade, prazos, contatos, importação e ajustes de interface.

## O que muda para você

- **Dados de versões anteriores.** Dados gravados pelas versões 3.0 a 3.6 abrem normalmente. O formato dos dados passa automaticamente à versão 13, com cópia feita antes de qualquer ajuste; quando um registro antigo é adaptado, o valor anterior é preservado no próprio registro e a mudança fica registrada na auditoria. Registros que não podem ser reaproveitados são guardados à parte e informados, sem serem apagados.
- **Cópias de segurança.** As novas cópias usam o formato v2 e só abrem no escritório de origem. Cópias antigas (v1), sem esse vínculo, exigem confirmação e só são aceitas em instalação com um único escritório. A restauração aceita estados grandes e pede confirmação antes de gravar uma cópia vazia durante a recuperação. O administrador principal vê a lista de cópias guardadas no servidor, inclusive as feitas pelo terminal, exclui cópias e define prazo de guarda; a criação e a restauração ficam registradas na auditoria.
- **Honorários e Financeiro.** Confira os tópicos desta seção: os totais de honorários previstos podem diminuir ou aumentar em relação à 3.6.0, conforme o processo.

## Financeiro e honorários

- **Honorários previstos iguais em todas as telas**: Financeiro, área de trabalho, painel do processo e ficha do contato passam a usar a mesma conta. Em honorário mensal vale a mensalidade; em êxito com requisição, o percentual sobre ela; no misto, a soma das partes. Zero informado no campo do próprio tipo significa sem cobrança.
- **O total pode diminuir**: o percentual de êxito não é mais aplicado sobre o valor da causa, só sobre o valor de uma requisição. Um processo com êxito de 30% e valor da causa de R$ 45.000,00, sem requisição nem honorários informados, deixava de somar R$ 13.500,00. Para manter uma previsão no total, informe o valor dos honorários no processo.
- **O total pode aumentar em honorários mistos com requisição**: o percentual de êxito entra na previsão. Um processo com R$ 1.200,00 fixos e 30% de êxito, com requisição de R$ 10.000,00, passa a mostrar R$ 4.200,00, em vez de R$ 1.200,00. **Confira os processos mistos que antes eram de êxito**: o campo "Valor fixo / causa" pode ter guardado o valor do êxito; deixe nele só a parte fixa. Se o êxito foi lançado sobre outra base, o ATRIUM não tem como reconhecer isso e mantém o valor.
- **Requisições**: salvar um processo não cria mais uma requisição que ninguém cadastrou nem tira os honorários da lista. Requisição sem valor informado aparece com R$ 0,00; nenhuma tela supõe 30% de honorários; o percentual de uma requisição agora é gravado e abrir e salvar sem mexer não altera mais os valores. A situação da requisição só pode ser escolhida depois de informar tipo ou valor.
- **Lançamentos**: o formulário avisa com destaque o que será substituído ou deixará de contar ao lançar honorários, mudar o tipo do processo ou desfazer uma quitação. O aviso espera uma pausa curta na digitação e fica numa região preparada para leitores de tela; o teste com leitor real segue pendente.
- **Prestação de contas e contrato**: usam os honorários informados e deixam a lacuna à vista quando não há valor, em vez de supor 30%. O contrato aceita honorários mensais e por hora. Percentuais saem com vírgula e valores com centavos nas telas e documentos.
- **Gráfico do Financeiro**: deixa de somar recebimentos estornados e despesas reembolsadas, alinhado aos cartões e às linhas. Status de lançamentos aninhados e duplicidade de identificadores passam a ser validados; a carteira por responsável considera os responsáveis atribuídos ao processo, e não só o nome legado.
- **Perfis e permissões**: o perfil Financeiro vê só honorários e requisição no formulário do processo; sem o Financeiro na edição, "Salvar alterações" não aparece em processo que só pode ser consultado. O formulário explica o motivo quando a edição não pode gravar esses dados, em vez de aceitar o que não seria salvo.

## Cálculos, CNIS e LC 142

- **LC 142**: a consulta de índices em Premissas exibe o erro na tela e reabilita o botão; a falta de `FC_API_KEY` responde como configuração ausente (409), e não como falha da fonte. O fluxo de Tempo não reaproveita mais um resultado residual de RMI nem gera o memorial da modalidade errada.
- **Conferência de prazos e limites**: suspensões longas são tratadas por intervalo, sem corte silencioso em 400 dias, e bloqueios acima de 365 dias são recusados com mensagem explícita. Dias, prazos em meses, carência e periodicidade aceitam apenas números inteiros válidos. Texto do CNIS acima de 800 mil caracteres é recusado com o limite real.
- **Precisão e documentos**: divisão, raízes, TVM fracionário, 13º salário na virada de ano e aviso prévio nas calculadoras foram corrigidos. O memorial em PDF usa os bytes finais no SHA-256 informado e recusa resultado vazio ou fora da estrutura mínima.
- **Leitura de CNIS e textos longos**: acentos repetidos aos milhares, colados ou dentro de um PDF, não param mais o servidor; o mesmo limite vale para contatos, documentos, publicações e textos de tribunal.

## Coletores, prazos e agenda

- **Domicílio Eletrônico**: a ingestão só avança a janela de captura depois de guardar o que foi coletado; repetição idêntica da mesma coleta não muda a revisão nem os horários do registro. O sigilo do Domicílio passa a reconhecer também as formas textuais e numéricas usadas no restante do sistema.
- **eproc, PJe e DJEN**: a coleta do eproc e do PJe mantém a intimação e a tarefa do escritório visíveis para a equipe, sem o cliente ou contato particular, e corrige registros anteriores. Quando o portal não informa data reconhecível, publicações, intimações, andamentos e contatos usam o dia civil de Brasília, inclusive na importação de planilha pelo terminal.
- **Primeiro acesso e INPI**: sem monitoramento aceito, o primeiro acesso não dispara DJEN nem INPI; a varredura INPI pulada aparece como aviso, não como sucesso. As rotas do INPI respeitam o papel de cada membro, aceitam somente o domínio oficial e bloqueiam conteúdo ativo no scanner.
- **Prazos e recorrência**: séries antigas de compromissos voltam a aparecer; datas ISO com horário impossível são recusadas; a derivação de dia útil não entra em laço em `9999-12-31`. A divisão de série e a edição de ocorrências preservam o que foi remarcado e não apagam compromissos quando o servidor recusa a operação.
- **Notificações e boletins**: registro restrito por nível ou rótulo de sigilo, inclusive quando o sigilo vem só do processo vinculado, é redigido em notificações, boletins e fila de envio; a caixa de entrada também redige título, número e cliente de tarefa restrita. A situação do e-mail não perde avisos do provedor nem volta atrás com eventos fora de ordem.

## Sigilo, privacidade e auditoria

- **Processo particular e do escritório com o mesmo número**: a exclusão de um não desfaz os vínculos do outro; tarefas, publicações, compromissos e atendimentos mostram o cliente do cadastro certo; a auditoria não expõe a colegas o número, o cliente ou a tarefa de um registro particular; o cliente particular não é mais gravado em registro do escritório.
- **Documentos**: ao purgar um documento, a auditoria deixa de mostrar o nome da origem, inclusive em eventos antigos e em derivados, sem apagar o nome de outro documento com nome parecido. Arquivo que é ou pode ser de documento particular não é vinculado ao escritório.
- **Relato de erro e auditoria**: senhas, chaves, cookies, CPF e CNPJ são removidos antes do envio e da auditoria em mais formatos; a tela só confirma o relato quando ele foi gravado; a exportação da auditoria leva os eventos do servidor que a pessoa pode ver e não é gerada se as últimas alterações da tela não puderem ser salvas.
- **Contas e acesso**: ativar a verificação em duas etapas troca a sessão; mudar o e-mail cancela links de redefinição pendentes; redefinir a senha libera a conta bloqueada; o tempo de resposta do login não indica se a conta existe. O servidor recusa domínio desconhecido, requisição iniciada por outra página e corpo que não seja JSON; nomes próprios de rede vão em `ATRIUM_ALLOWED_HOSTS`.
- **Equipes e saída de membro**: desligar ou excluir um membro transfere processos atribuídos por equipe (exceto os particulares) e limpa concessões individuais e vínculos; o membro suspenso aparece como "Suspenso" e sem controles de membro ativo. Cópias guardadas no servidor e documentos sem registro ficam restritos ao escritório autenticado.

## Importação, busca e interface

- **Planilhas e JSON**: importação mantém contatos homônimos separados, evita cruzar CPF, telefone e e-mail entre pessoas da mesma linha, lê datas e títulos compostos e avisa o que não foi aproveitado; importa Estado e Profissão; CNJ sem dígitos antes do hífen gera aviso. Importar JSON não apaga mais dados de processos, tarefas, compromissos e publicações já cadastrados. Planilhas são lidas em processo separado, com limites de tempo e memória por pessoa e por escritório.
- **Busca**: oculta o segredo inteiro em mais formas de escrita de senha sem esconder textos jurídicos comuns; um texto com milhares de sinais repetidos não para mais o servidor ao ser indexado; no Financeiro, em Contatos e em Atendimentos a busca não se perde ao salvar ou recarregar, e abrir um registro por publicação limpa a busca anterior.
- **Interface e relatórios**: ajustes de contraste, foco, teclado e alvos de toque; títulos e textos longos quebram linha em telas médias e no celular; modal de campo select exibe a nota; relatórios e documentos mostram datas e valores no formato brasileiro; o XLSX do PJe neutraliza fórmulas com formas largas e caracteres invisíveis; o relatório de produtividade em CSV abre direto na planilha em português, com datas de Brasília.

## Antes de atualizar e como voltar à 3.6.0

O formato dos dados mudou para a versão 13. Guarde uma cópia antes de atualizar.

1. Feche o ATRIUM.
2. Copie a pasta de dados para um local seguro: `%APPDATA%\ATRIUM` no Windows, `~/Library/Application Support/ATRIUM` no macOS ou `~/.local/share/atrium` no Linux. Ela inclui o `.env`, sem o qual os dados cifrados não podem ser lidos.
3. Instale a 3.6.1 por cima da versão atual.
4. Para voltar, feche o ATRIUM, restaure a cópia da pasta feita antes de atualizar e instale a 3.6.0 por cima. A 3.6.0 não lê o formato 13; não tente voltar apenas instalando o pacote antigo sobre os dados já atualizados.

## Limites conhecidos desta versão

- O instalador do Windows não tem assinatura Authenticode, e o `.dmg` do macOS não é notarizado. Confira o `SHA256SUMS.txt`. O instalador do Windows não foi reexecutado nesta preparação; os pacotes são gerados na publicação da tag.
- A coleta judicial com Certificado A1 em estação Windows (`tests/judicial_sandbox.mjs`) não foi executada nesta preparação e segue pendente de validação local explícita no Windows. Os coletores foram verificados com dados sintéticos, sem acesso a tribunal real.
- Excel e LibreOffice não foram abertos nesta validação. A leitura de planilhas, o CSV e o XLSX foram verificados por testes automatizados, não pela abertura nos programas.
- Não houve teste com leitor de tela real; as regiões de status e os avisos foram preparados para leitor de tela, mas a conferência com leitor real continua pendente.
- O ATRIUM Senda continua sendo a edição Básica e Local: Financeiro, Documentos com OCR, Atrium IA e módulos exclusivos do Pro seguem reservados ao plano Pro na nuvem.
