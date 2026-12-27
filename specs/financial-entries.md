# Lançamentos financeiros

Status: CURRENT

## Autoridade
js/features/financial.js, js/views/ui-v2/financial-presenter.js, Store oficial, /api/state e lib/state-migrations.mjs.

## Vínculos
- Processos preservam contratos, requisições, expenses, receipts e feeInstallments existentes.
- Contatos aceitam expenses, receipts e feeInstallments diretamente; não criam processo fictício. Requisições e contratos deste fluxo exigem processo.
- Despesas operacionais sem vínculo usam a coleção opcional officeExpenses do mesmo estado oficial cifrado. Ausência significa coleção vazia; nenhum registro histórico é movido.
- Não há segundo Store, banco ou transporte financeiro. Registros são persistidos com save/flush e revisão; falha não é apresentada como sucesso.
- officeExpenses exige array limitado, ID e descrição não vazios, valor numérico finito não negativo e status pendente, pago ou reembolsado.

## O que é uma requisição

- **Tipo ou valor.** O processo só conta em "RPVs / alvarás em tramitação" e só sai da lista "Honorários" quando tem tipo (`requisitionType`) ou valor (`requisitionAmount` ou o antigo `rpvAmount`; zero lançado no Financeiro vale). A situação sozinha não conta (`hasOwnRequisition` e `hasRequisition`, `js/core/plan-access.js`). A contagem é feita na leitura, então vale também para os processos que o formulário antigo gravou como "requisitado", sem migração.
- **Valor da causa não é requisição.** `economicValue` guarda o valor da causa que vem da planilha e do TJRS. Ele só vale como requisição em registro antigo, sem tipo nem valor, cuja situação alguém mudou para outra diferente de "requisitado". O valor que chega pela planilha em campo vazio, ou que coincide com o informado pelo TJRS, recebe a marca `economicValueIsCaseValue` e nunca conta, qualquer que seja a situação.
- **Requisição sem valor informado conta com R$ 0,00** (`requisitionGross`) até alguém informar o valor, mesmo que o processo tenha valor da causa. Vale ao cadastrar só o tipo e ao apagar só o valor, que leva junto a cópia em `rpvAmount`. Se o valor da causa ainda não tem a marca, essas duas edições a gravam (`revealsCaseValue`), no formulário e, para o perfil Financeiro com acesso por processo ativo, no servidor.
  - **Registro antigo não muda sem ação da pessoa.** A requisição gravada antes da marca só com o tipo continua mostrando `economicValue` como valor bruto, até alguém informar o valor ou o TJRS informar o valor da causa, igual ou diferente: requisição com tipo sempre teve campo próprio, e nenhuma versão gravou o valor dela em `economicValue`. A consulta ao TJRS está desativada nesta edição; por enquanto, só informar o valor corrige. Ao editar essa requisição, o Financeiro pergunta se o valor à vista é mesmo o dela (`requisitionValueUnconfirmed`): marcar a caixa, ou digitar o valor, mesmo igual, grava `requisitionAmount`. Salvar sem isso não grava valor nenhum.
- **Retirar tipo e valor retira a requisição** (`requisitionToSave`): a situação fica vazia e a cópia em `rpvAmount` sai junto, mesmo que o processo tenha valor da causa. O valor da causa continua gravado.
- **Requisição antiga, só com `economicValue`.** A situação pode ser alterada no formulário. Ao escolher "Requisitado / Expedido", o valor passa para `requisitionAmount`, senão a requisição deixaria de existir; ao escolher "Não definido", ela é retirada.
- **Situação só com requisição.** No formulário do processo, o campo fica desativado e "Não definido" enquanto não houver tipo ou valor. Ao informar um deles, começa em "Requisitado / Expedido", à vista de quem edita; ao retirar os dois, fica vazio. Ao salvar, `requisitionStatusOf` aplica a mesma regra ao que a tela enviou. O painel do processo, a linha do tempo e a busca também a usam.
- **Exceção: situação informada antes desta regra.** Diferente de "requisitado" e sem tipo nem valor, ela continua gravada, e o campo fica ativo com duas escolhas: manter ou "Não definido". "Pago e Repassado" já conta como quitação dos honorários, e apagá-la sem ação da pessoa mudaria os totais.
  - **Cobrar de novo retira essa quitação.** A regra é uma só no formulário e ao editar o lançamento no Financeiro (`chargesFeesAgain`): mudou o percentual, o valor ou a situação dos honorários, e a situação não é de quitação ("Em dia", "Aguardando êxito" e "Pendente" são iguais aqui). Mudar só a fase ou as anotações, ou salvar sem mudar nada, mantém a quitação. Lançamento novo de honorários não quitados é sempre cobrança. No formulário, a mudança aparece no campo antes de salvar, desfazer a devolve, e a escolha feita à mão prevalece. Requisição de verdade nunca muda por esse caminho.
- **Honorários previstos: uma conta só** (`expectedFees`, `js/core/plan-access.js`), usada pelo Financeiro, pela área de trabalho, pelo painel do processo, pela ficha do contato e pela prestação de contas. O tipo de honorários escolhe o que vale primeiro; o que não foi informado dá lugar ao seguinte:

  | Tipo | Ordem |
  |---|---|
  | Êxito | percentual sobre a requisição, valor informado, honorário mensal |
  | Mensal | honorário mensal, valor informado, percentual sobre a requisição |
  | Misto | soma o valor informado, o honorário mensal e o percentual sobre a requisição |
  | Fixo, por hora ou sem tipo | valor informado, percentual sobre a requisição, honorário mensal |

  O percentual de êxito incide sobre o valor da requisição (`requisitionGross`), e não sobre o valor da causa.
  - **Zero informado no campo do próprio tipo vale zero**, sem dar lugar ao seguinte: valor no fixo, mensalidade no mensal, percentual ou valor no êxito. Fixo de R$ 0,00 é processo sem cobrança, mesmo com percentual ou mensalidade guardados. No êxito, 0% com valor lançado vale o valor, e percentual com valor zerado vale o percentual. Vazio não é zero. Sem tipo ou por hora, não há campo próprio, e o zero continua dando lugar ao seguinte.
  - **Misto com requisição**: R$ 1.200,00 fixos + 30% sobre uma requisição de R$ 10.000,00 são R$ 4.200,00. Sem requisição, ou sem o valor dela, vale só a parte fixa e a mensal.
  - **O êxito não conta duas vezes.** O lançamento de êxito guarda o valor calculado em `feeAmount`. No formulário do processo, passar de êxito para misto, com percentual, trata esse valor assim (`bindMixedFees`), sempre com um aviso ao lado do campo:
    - com o valor da requisição informado, ele só sai se for o percentual sobre ela. Outro valor é parte fixa e fica: R$ 1.200,00 com 30% de R$ 10.000,00 continuam R$ 1.200,00, e o previsto é R$ 4.200,00;
    - sem valor de requisição informado, não há como saber: ele sai, e o aviso diz qual era, para a pessoa digitar de novo se for a parte fixa;
    - desistir da troca ou apagar o percentual o devolve. O que a pessoa digitar ou apagar no campo fica.
    - **Limite: êxito calculado sobre base diferente do valor da requisição** não coincide com o percentual e fica no campo. É comum: a base é uma estimativa, e a requisição chega depois. Êxito de 30% sobre R$ 10.000,00 grava R$ 3.000,00; com requisição de R$ 10.850,00, virar misto leva o previsto a R$ 6.255,00, e não a R$ 3.255,00. Em requisição antiga confirmada depois com R$ 12.000,00, vai a R$ 6.600,00, e não a R$ 3.600,00. O processo não guarda de onde veio o valor, então não há como distinguir os dois casos sem perguntar;
    - por isso, a soma fica sempre à vista. O aviso, em destaque, diz quanto o previsto passa a ser e com quais partes, e pede para apagar o valor, se for o êxito. Depois de salvar, o formulário mostra a mesma conta ao abrir qualquer misto que some parte fixa e êxito. Com parcelas, diz que o previsto continua sendo a soma delas;
    - sem o valor da requisição, o aviso diz que o percentual ainda não entra no previsto e quanto ele passa a ser. Em requisição antiga, o percentual soma sobre o valor à vista, e o aviso pede a confirmação;
    - a decisão, o aviso e a conta partem da requisição como ela ficará ao salvar (`requisitionToSave`). Em registro que só tem `rpvAmount`, retirar o tipo ou digitar zero deixa a requisição sem valor: o que estava no campo sai com o aviso, e desfazer o devolve. O aviso só fala em soma dupla quando o êxito entra na conta.
  - **Limite: parcelas prevalecem.** Com `feeInstallments`, todas as telas somam as parcelas, e não esta conta. Misto com só a parte fixa parcelada não mostra o êxito no previsto; para ele aparecer, cadastre também a parcela do êxito. Ao editar a requisição desse processo no Financeiro, a prévia não considera as parcelas: com R$ 1.200,00 parcelados e 30% de R$ 10.000,00, ela mostra R$ 4.200,00, e o total, R$ 1.200,00.
  - **Limite: "Carteira por responsável"** (Configurações, `financePortfolio`) soma os valores em reais cadastrados, sem o percentual de êxito, e avisa isso no próprio quadro. Não é previsão.
- **Nada é suposto.** Requisição sem honorários informados tem R$ 0,00 previstos, e o Financeiro mostra "RPV / Alvará", sem número. Zero informado aparece como "(0%)". O percentual só aparece na linha quando, sozinho, explica o valor (`explainedByPercentage`): misto com parte fixa e honorário em valor mostram só "RPV / Alvará".
- **Percentual no lançamento de requisição.** O campo abre em branco. Se o processo já tem honorários informados, mostra o percentual dele, sem edição, e a prévia usa os honorários do processo. Se não tem, o percentual digitado é gravado; em branco, nada é gravado. Honorário de R$ 0,00 sem percentual não trava o campo (`hasNoCharge`); o percentual informado passa a valer, e o zero do próprio tipo sai. Trocar de processo não leva o percentual do anterior. Em honorário fixo ou mensal, despesa, parcela e recebimento, o campo fica desativado.
- **Edição no Financeiro: grava o que a tela mostra** (`applyFeeEntry`, a mesma função da prévia). O que ninguém mudou fica como estava, e os honorários de outro tipo não são tocados. Na requisição, o percentual pode ser trocado, salvo quando valem honorários informados em valor. Êxito sem percentual, ou com 0%, edita o próprio valor dos honorários. Se a linha mostra um campo que não é o do tipo (tipo mensal só com valor fixo, por exemplo), abre o processo.
  - Mudar só a situação de uma requisição antiga não grava o valor da causa como valor dela.
  - Êxito lançado em processo com requisição de valor informado usa o valor dela como base, na prévia, no que é gravado e na auditoria. A base digitada só vale quando não há requisição com valor, e o formulário avisa.
  - **Valor não confirmado não é base** (`requisitionValueUnconfirmed`). Em requisição antiga, cujo valor à vista pode ser o da causa, o êxito usa a base digitada na prévia, em `feeAmount` e na auditoria, e o formulário pede para confirmar o valor no lançamento da requisição. O que é gravado é igual para o titular e para o perfil Financeiro com acesso restrito, que não vê o valor da causa. Até a confirmação, os totais do titular continuam calculados sobre o valor à vista, porque o registro antigo não muda sem ação da pessoa; o aviso diz isso.
  - Lançar honorário de êxito, fixo ou mensal muda o tipo do processo. O lançamento grava um campo só: o valor que havia nele é substituído, e os dos outros campos continuam gravados, mas deixam de contar. O formulário avisa antes de salvar (`replacementHint`), citando cada valor: "Este lançamento substitui o valor fixo de R$ 1.200,00 e muda o tipo para Êxito, e a mensalidade de R$ 800,00 deixa de contar". Vale também para processo sem tipo ou por hora. Sem valor atingido, ou sem mudar o tipo, não há aviso.
    - O lançamento de êxito grava também o percentual. Se o processo tinha outro, o aviso diz: "troca o percentual de 20% por 30%".
    - Êxito gravado sobre outra base, em processo com requisição, é diferente do que conta no previsto. Lançar fixo apaga o gravado, e o aviso cita os dois: "substitui o êxito gravado de R$ 3.000,00 e muda o tipo para Fixo, e o êxito calculado de R$ 13.500,00 deixa de contar".
- **Documentos.** A prestação de contas e o contrato usam só o que o processo informa. O que falta fica como lacuna entre colchetes (`[PERCENTUAL]%`, `R$ [VALOR DOS HONORÁRIOS]`, `R$ [VALOR LÍQUIDO]`), porque o cliente assina o texto. O valor da causa nunca entra como valor levantado. O percentual só aparece ao lado do valor quando é ele que o explica.
  - **Honorário que pode já ter sido pago não é descontado de novo.** Fixo, mensal, misto ou êxito em valor, se estiverem quitados, tiverem recebimento não estornado ou parcelas, deixam lacuna nos honorários e no líquido (`mayBePaidApart`, `js/features/documents.js`). Mensalidade "Em dia" também. O sistema não sabe se o pagamento saiu da própria requisição; quem revisa a minuta decide. O percentual sobre a requisição continua preenchido, e fixo "Em dia" também, porque essa é a situação inicial do formulário. Honorário de R$ 0,00 não deixa lacuna, salvo se houver parcelas com valor: não há o que descontar duas vezes. O percentual de 0% informado aparece como "R$ 0,00 (0%)" em êxito e em processo sem tipo. Nos tipos que dependem de um valor em reais (fixo, mensal, misto e por hora), 0% não informa esse valor: sem ele, a lacuna fica, como no contrato.
  - **O misto mostra as partes que somou**, como "R$ 6.255,00 (R$ 3.000,00 + 30%)", e o gerador pede, fora do texto do documento, para conferir se a parte fixa não é o próprio êxito (`rpvAccountability`, `notice`). O recibo continua preenchido, porque a soma é correta em todo misto verdadeiro; quem emite e quem assina veem de onde ela vem.
  - **O contrato que soma valor fixo e percentual leva o mesmo pedido** (`contractFees`, `notice`), com ou sem requisição, porque a cláusula não depende dela: "o contrato soma R$ 3.000,00 + 30% sobre o êxito". Vale também para processo sem tipo que tenha os dois valores. O texto do contrato não muda.
    - No contrato sem mensalidade, o pedido termina com "apague esse valor no processo e mude o tipo para Êxito": se o tipo continuasse Misto, a cláusula ficaria com a lacuna do valor fixo. Com mensalidade, ou em processo sem tipo, basta apagar o valor, como no recibo.
  - O percentual sai com vírgula nos dois documentos, como nos avisos: "12,5%" (`percent`, `js/core/mixed-fees.js`).
    - **A regra não garante que nada seja cobrado duas vezes.** O recibo desconta, sem lacuna: o percentual sobre a requisição, mesmo quitado ou recebido; o honorário fixo ou misto com situação "Em dia", mesmo que já pago; e o que o cliente pagou por recebimento ou parcela lançados direto no contato, sem processo, porque o recibo só lê os lançamentos do processo. Quem revisa a minuta confere o que já foi pago.
- **Perfil Financeiro com acesso por processo ativo.** O resumo não traz `economicValue`, porque ele pode ser o valor da causa. Por isso, a requisição antiga que só tem esse campo conta para o titular e não conta para esse perfil. Para igualar, informe o valor no campo da requisição.
- **Entrada dos dados.** A migração do esquema 3 para o 4 (`lib/state-migrations.mjs`) copia `rpvAmount` para `requisitionAmount` e não copia `economicValue`. O TJRS sem valor declarado (nulo, vazio ou ausente) deixa o campo como está, sem gravar zero; o zero que uma versão anterior gravou dá lugar ao valor que chegar depois.
- Testes: `tests/hardening_r41n_revisao41m.test.mjs`, `tests/hardening_r41o_revisao41n.test.mjs`, `tests/hardening_r42a_revisao41o.test.mjs`, `tests/hardening_r42b_revisao42a.test.mjs`, `tests/hardening_r42c_revisao42b.test.mjs`, `tests/hardening_r42d_revisao42c.test.mjs`, `tests/hardening_r42e_revisao42d.test.mjs`, `tests/hardening_r42f_revisao42e.test.mjs` e, no navegador, `tests/hardening_r41n_telas.test.mjs`.

## UI e segurança
A pesquisa local resolve IDs de processos/contatos ou a opção Escritório, sem requests de busca. Edição textual limpa a identidade selecionada. Estado permanece privado e cifrado; backup/restauração seguem o contrato do Store.
A carteira renderiza no máximo uma página por vez (padrão 100 por página; opções 100, 500 ou 1000 no rodapé) para preservar a responsividade com milhares de lançamentos. Paginação é preferência de apresentação local, sem Store paralelo, revision, request, auditoria ou timer: busca, filtro e tamanho resetam para a página 1; a navegação entre páginas a preserva. Métricas e edição por índice global (`visibleRecords`) usam a coleção integral.

## Testes

A linha financeira abre edição por clique ou Enter/Espaço. Na edição de despesas, vínculo, descrição, valor, data e situação são editáveis; o tipo pode ser corrigido para recebimento ou parcela, respeitando os vínculos permitidos. A transferência remove o original e insere o atualizado no mesmo save/flush, preservando ID e createdAt. Outros tipos mantêm vínculo e tipo; despesas, parcelas e recebimentos atualizam o registro pelo ID, preservando createdAt e campos adicionais. Requisições e honorários simples atualizam os campos oficiais do processo; modalidades não suportadas pelo formulário mantêm abertura do processo. O link explícito de processo continua navegando ao processo.
Descrições de despesas oferecem sugestões de custos do escritório e custos processuais, sem impedir descrição livre nem introduzir categoria obrigatória ou migration. Save/flush deve confirmar a edição antes de fechar o formulário.
tests/financial_office_entries.mjs, tests/financial_feature.mjs, tests/ui_v2_financial_pagination.mjs, tests/state_migrations.mjs.

A exclusão de despesa fica no painel de edição e exige confirmação em diálogo interno, com descrição e valor do registro salvo. Cancelar/Escape preserva a despesa. Exclusão e transferência não fecham o painel nem exibem sucesso antes do flush confirmado; falha restaura o estado e permite nova tentativa.

## Triagem assistiva da carteira (F5)

O classificador assistido sugere, por lançamento com descrição livre, um **bucket de conferência** — honorários, custas, reembolso, RPV/alvará, despesa operacional ou outros — gravado apenas no derivado `financial-triage.json` do workspace. Contratos:

- é **selo de conferência**: nunca cria, edita, paga, reembolsa ou transfere lançamento; nunca grava `category` (campo que não existe) nem introduz categoria obrigatória ou migration;
- a descrição continua livre e a sugestão não bloqueia salvar;
- o texto enviado é descrição, tipo e processo vinculado; **nome de cliente nunca é enviado**;
- rotas `GET /api/ai-classifier/financial-suggestions` (autenticado) e `POST /api/ai-classifier/triage-financial` (autenticado + CSRF + rate limit, 50 lançamentos por invocação, falha isolada por item), com o mesmo gancho pós-sincronização dos outros derivados;
- UI: selo na linha (desktop e mobile) e filtro **"Com sugestão"**, que recorta a carteira sem alterar métricas nem os demais filtros;
- requisitções/RPV e honorários contratuais são dirigidos por status do tribunal e ficam fora do escopo (sem descrição livre).

Teste de contrato: `tests/financial_triage.mjs`.

## Leitura gráfica da carteira (6.38.1)

A view Financeiro pode exibir dois gráficos derivados do mesmo recorte filtrado: **receitas × despesas por mês de vencimento** e **distribuição por categoria**.

- São leitura pura: não criam Store, `revision`, request, categoria, migration nem alteram métricas ou tabela. Registros sem data entram apenas na distribuição por categoria; o gráfico de barras mostra estado vazio honesto quando não há data.
- Cada gráfico tem resumo acessível e tabela alternativa em `<details>`. Filtro e busca são os mesmos da carteira.
- Teste: `tests/ui_v2_financial_chart.mjs`.
