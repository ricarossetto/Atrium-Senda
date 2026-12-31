# Cálculos previdenciários — RGPS (média, coeficiente e RMI)

Status: **CURRENT — motor, rota, aba Previdenciário, importação assistida de CNIS por texto e comparador EC 103; casos-âncora e liquidação FUTURE.**

## Objetivo

Calcular o salário de benefício, o coeficiente e a renda mensal inicial (RMI) do RGPS a partir de um histórico de competências conferido pelo operador, com memória auditável. Ferramenta de apoio: não substitui a conferência do CNIS, não decide estratégia e não requer benefício.

## Regras cobertas

| Etapa | Regra | Fundamento |
| --- | --- | --- |
| Salário de benefício | média aritmética simples dos salários de contribuição informados a partir de 07/1994, dividida pelo número de competências (ou pelo divisor mínimo de 108 quando ativado) | Lei 8.213/1991, art. 29, I, com redação da Lei 13.846/2019; Lei 14.331/2022 |
| Correção do salário de contribuição | teto da época aplicado antes da correção (`min(SC, teto)`), corrigido pelo INPC acumulado da competência até a competência de referência (inclusive), com tetos oficiais embutidos | Lei 8.213/1991, art. 29; tabela oficial de tetos (Portarias MPS/MF); INPC/IBGE (SGS 188) |
| Descarte de 20% | média dos 80% maiores salários corrigidos (PBC pré-reforma), com registro das competências descartadas | Lei 9.876/1999, art. 2º; LC 142/2013 |
| Coeficiente | 60% + 2 pontos percentuais por ano completo que exceder 15 anos (mulher) ou 20 anos (homem) | EC 103/2019, art. 26, § 2º |
| Anos de contribuição | cada 12 competências equivalem a 1 ano completo | EC 103/2019, art. 26, § 2º (leitura de ano completo) |
| RMI | salário de benefício × coeficiente | Lei 8.213/1991, art. 29 |
| Limites | teto e piso informados pelo operador, aplicados ao final | CF/88, art. 201, § 2º |

Limites do MVP (declarados na resposta do motor e nos avisos):

- Os salários de contribuição podem chegar **nominais** (o motor aplica teto da época e INPC) ou já corrigidos; a correção usa a série oficial do INPC embutida (`lib/calc/dados/inpc-mensal.mjs`, com fonte) e aceita série injetada.
- Limite declarado: para competências **anteriores a 2001** a tabela oficial de transição do INSS diverge do INPC puro em parte dos meses; o motor usa o INPC embutido e o descarte dos 20% menores costuma absorver a diferença — a ingestão da tabela oficial de índices das Portarias MPAS permanece FUTURE.
- Regras de transição da EC 103 (pontos, idade progressiva, pedágios), direito adquirido pré-reforma, tempo especial, rural, concomitância e sobreposição não são calculados.
- O descarte de 20% dos menores salários corrigidos é suportado no cálculo de RMI com correção; o descarte de contribuições do art. 26, § 6º, da EC 103 não é implementado.
- Aposentadoria por incapacidade, pensão por morte, auxílios e revisões ficam FUTURE.
- O motor não recebe nem processa CNIS diretamente; a importação assistida vive no fluxo de CNIS da mesma view.

## Análise complementar (PcD, fator e retorno)

`POST /api/calc/previdenciario/complementar` aceita `{ pcd?, fator?, retorno? }` e responde cada bloco presente:

- **PcD (LC 142/2013)**: tempo mínimo por grau e sexo (grave 25/20, moderada 29/24, leve 33/28 anos), carência de 180 meses e RMI de 100% do salário de benefício (sem fator), com teto/piso. Grau declarado é biopsicossocial e exige perícia; conversão de tempo PcD↔comum (Decreto 10.410/2020) não é automática — use o fator informado no painel de tempo.
- **Fator previdenciário**: `(Tc × a / Es) × [1 + (Id + Tc × a) / 100]`, com `a` = 0,31 para ambos os sexos e acréscimo legal de 5 anos no tempo de contribuição da mulher (Lei 8.213/1991, art. 29, § 9º, I); a expectativa de sobrevida (tábua IBGE) é declarada pelo usuário e registrada em aviso.
- **Retorno (ROI)**: bruto com 13º (um por ano completo), IRRF mensal pela tabela 2026, 13º tributado exclusivamente, isenção de 65+ limitada a R$ 1.903,98 (art. 6º, XV, Lei 7.713/1988) e retorno sobre contribuições quando informadas. Projeção estimada, sem reajustes.

Relatórios: a view oferece "Imprimir relatório" (impressão do navegador) com `@media print` que oculta shell, abas, formulário e painéis laterais, mantendo o resultado.

Autoridade executável: `lib/calc/pcd.mjs`, `lib/calc/retorno.mjs`, `lib/http/calc-routes.mjs`; testes `tests/calculation_pcd_retorno.mjs` e `tests/calculation_routes.mjs`.

## Cenário LC 142 de grau constante (trilha versionada)

Status: **CURRENT — motor, rotas, persistência e relatórios em PDF implementados.**

Trilha independente do helper complementar acima. O helper recebe média/tempo prontos e não
é o pipeline de salários/fatores/PBC/tempo; esta trilha é. Perfil comparativo versionado
`lc142-constant-grade-v1`, política `rgps-core-observational-v1`. **Não é regra universal de
cálculo previdenciário e não certifica concessão, deficiência, carência jurídica ou direito
adquirido.**

Escopo: grau constante em todos os períodos, RGPS confirmado, DIB e data-base explícitas,
PBC desde 07/1994 até o mês anterior à DIB, correção composta, descarte de 80%, tempo por
convenção declarada `declared_30_360_inclusive_union`, carência por competências distintas e
RMI de 100% limitada a piso/teto do mês de correção.

Fora de escopo (bloqueio explícito, nunca aproximação): graus mistos, atividade especial, CTC
automática, fator previdenciário, conversão de moeda histórica, rural, revisão de benefício,
benefício atual e juros/atrasados.

### Autoridade

- `lib/calc/lc142.mjs` — motor puro do cenário (envelope `blocked`/`experimental`).
- `lib/calc/lc142-profile.mjs` — constantes, tempo por grau/sexo, códigos de bloqueio.
- `lib/calc/lc142-snapshot.mjs` — validação e proveniência do snapshot, normalização de
  decimal público, fator de correção composto e truncagem de exibição.
- `lib/calc/lc142-overlays.mjs` — ajuste de vínculo e livro de contribuições como overlays
  documentais sobre a origem imutável.
- `lib/calc/calendar-30360.mjs` — convenção 30/360 inclusiva com união de sobreposições.
- `lib/calc/lc142-persistence.mjs` — proveniência, hash oficial, dedupe de snapshot e
  conferência de recálculo.
- `lib/http/calc-lc142-routes.mjs` — rotas autenticadas (ver abaixo).
- `lib/calc/pdf/` — renderer de PDF real nas sete famílias.
- `tests/fixtures/lc142-rust-oracle.json` — 34 cenários sintéticos gerados pelo motor de
  referência no commit `8ec45ec2`; proveniência e licença em `NOTICE.md`.

### Rotas (novas)

- `GET /api/calc/previdenciario/lc142/capacidades` — o que o motor faz e o que **não** faz;
  exige sessão.
- `POST /api/calc/previdenciario/lc142/preview` — calcula sem persistir; corpo
  `{calculation, politica?}`; exige sessão e CSRF; corpo limitado a 512 KiB.
- `POST /api/calc/previdenciario/lc142/validar-hipotese` — aponta bloqueios por campo sem
  calcular; exige sessão e CSRF.
- `POST /api/calc/previdenciario/lc142/relatorio` — exige o cenário oficial e **recalcula no
  servidor** antes de renderizar; nunca aceita RMI do browser; exige sessão e CSRF; corpo
  limitado a 1 MiB. Famílias: `detailed`, `summary`, `periods`, `salaries`, `memory`,
  `transitions`, `indicators`.
- `POST /api/calc/previdenciario/lc142/snapshot` — adquire os índices oficiais com
  proveniência atestada; exige sessão e CSRF. Sem `FC_API_KEY` responde `409
  FABRICA_NOT_CONFIGURED`; falha real da fonte responde `502 FABRICA_UNAVAILABLE` e nunca
  produz snapshot sintético.
- Envelope HTTP é distinto do envelope de domínio: `200` com `status: "blocked"` é resposta
  bem-sucedida de cenário bloqueado, com `data: null`, e **não** é sucesso financeiro.
- Falhas: `400` domínio com mensagem determinística, `409` relatório de cenário bloqueado ou
  conflito de revisão, `413` corpo acima do limite, `422` schema, `429` com `Retry-After` por
  socket. A credencial do provedor nunca trafega no corpo (recusada com `422`) e permanece no
  ambiente do servidor.

### Invariantes específicos

1. Dinheiro, índices, fatores e percentuais usam o decimal `BigInt` de 18 casas; nenhum
   `Number` participa de aritmética ou formatação financeira. Saída monetária é string.
2. O fator de correção é multiplicado integral; apenas a exibição é truncada em 6 casas.
   Arredondamento monetário é `half-up` com meio afastado de zero, 2 casas, uma única vez.
3. Ausência de dado nunca vira zero: ou bloqueio explícito, ou hipótese declarada com
   evidência (`fill_missing_minimum`, `project_at_known_ceiling`).
4. RMI é `null` quando tempo exigido ou carência não se completam; a média nunca é
   apresentada como RMI.
5. Overlay não altera a origem importada; o estado inicial de cada lançamento precisa ser
   idêntico ao importado e o histórico precisa reconstruir o estado atual.
6. `actual_entitlement_verified: false` em todo resultado; nenhum caminho certifica direito.
7. Relatório PDF recompõe o cálculo no servidor; o `resultado` enviado pelo cliente não é
   autoridade.

### Relatórios

Sete famílias em `application/pdf` real (A4, cabeçalho repetido, paginação, fonte padrão com
acentuação portuguesa), com avisos obrigatórios em todas as famílias e identificação do
segurado **desligada por padrão**. O blob é servido com `no-store` e revogado após o uso.

### Matriz de aceitação e limitações

`lib/calc/previdenciario.mjs`, `lib/calc/retorno.mjs` e `lib/calc/projecao.mjs` implementam o motor; item a item validado pelos testes de cálculo nesta pasta.
provado, com que comando, e o que permanece lacuna. A paridade de 34/34 é recorte sintético de
aritmética e guardas; não cobre OCR, HTTP de produção, Store de produção, layout final nem
direito previdenciário.

## Importação assistida de CNIS

- Entradas aceitas: **PDF do Meu INSS** (extrato Relações Previdenciárias e Remunerações), **XLSX/CSV/TXT** e texto colado; modelo CSV para download em `/api/calc/cnis/template`.
- No texto e no PDF, valem os formatos `1.500,00`, `1500,00`, `1500.00` e `1,500.00`. A competência com valor em outro formato (`1234.567,89`, `1234,567`, `1500`, `03/2020.1.500,00`) não é importada e gera um aviso com a competência e o valor, até 20 por leitura, mais a contagem do restante. `1.500` e `1,500` sem centavos são ambíguos (milhar ou decimal) e seguem a mesma regra: nunca viram 1,50, nem dão lugar a outro número adiante na linha. Na planilha, a coluna de remuneração lê `1.500` como mil e quinhentos. Milhar separado por um espaço (`1 500,00`, `1 234 567,89`, também com espaço não separável ou de outra largura, até quatro caracteres invisíveis, apóstrofo, aspa simples ou acento parecido em `1'500,00`, ``1`500,00``, `1´500,00`, `1‘500,00` e `1′500,00`, ou `1. 500,00`) segue a mesma regra: pode ser mil e quinhentos ou um código ao lado de `500,00`, então não é importado e gera aviso, na seção de benefícios também. O mesmo vale para ponto no meio da altura (`1·500,00`), marcador de lista (`1•500,00`, `1‧500,00`), aspas duplas (`1"500,00`, `1”500,00`), sublinhado (`1_500,00`), trema (`1¨500,00`), cedilha (`1¸500,00`), til (`1~500,00`), uma barra vertical (`1|500,00`) e até dez sinais seguidos, ou sinal e espaço (`1´´500,00`, `1´´´500,00`, ``1` 500,00``). Aspas duplas, aspas simples e acentos, sublinhado, trema e barra vertical também cercam colunas. O valor só é lido quando o mesmo tipo de sinal vem antes e logo depois do número: `|1|500,00|` e `"1" 500,00` são `500,00`, mas `"1·500,00"`, `|1_500,00|` e `"R$ 1·500,00"` ficam de fora, com aviso. Sinal com espaço dos dois lados separa colunas (`1 · 500,00` é `500,00`). Outros sinais no lugar do ponto (`1:500,00`, `1*500,00`, `1…500,00`) e duas barras verticais (`1||500,00`) não são reconhecidos, e `500,00` é lido sem aviso, assim como acentos seguidos dentro de aspas simples (`'1´´500,00'`). Dois espaços ou tabulação separam colunas, e milhar não começa com zero: em `02/2020 1  500,00` e `02/2020 001 500,00`, o valor é `500,00`. No PDF, a extração do texto deixa um espaço só entre as colunas: código de uma a três casas logo antes de valor menor que mil (`30 500,00`) fica sempre de fora, com aviso. Os três algarismos logo depois de `LC` ou `EC`, no fim de um indicador (`IREC-LC123 998,00`, `PSC-MEN-SM-EC103 998,00`), não são milhar nem número solto, e o valor ao lado é lido. Só essas duas siglas, em maiúsculas, contam: colado a outra palavra (`Rs123 456,78`, `BRL123 456,78`, `Valor123 456,78`), o número pode ser milhar e fica de fora, com aviso.
- Valor negativo com o sinal antes do número não é importado, no texto nem no extrato: gera aviso com a competência e o valor, até 20 por leitura. O sinal vale em qualquer traço (`-`, `−`, `–`, `—`, as formas largas, os sobrescritos `⁻` e `₋` e o hífen opcional U+00AD, que não aparece na tela) em quatro posições: colado ao número (`-1.000,00`, `02/2020−1.000,00`); colado ao `R$` (`"-R$ 1.000,00"`, `«-R$ 1.000,00»`, `>-R$ 1.000,00`); entre o `R$` e o número (`R$ - 1.000,00`); ou logo depois de abrir parênteses, antes do número (`(-) 1.000,00`, `(-)1.000,00`, `(- 1.000,00)`). Até quatro caracteres que não aparecem (largura zero, controle, formatação) entre o sinal e o número não mudam a leitura. Entre o `R$`, o traço e o número cabem até 20 espaços em cada intervalo, como no alinhamento contábil de planilha. O traço é separador, e o valor é positivo, com espaço dos dois lados sem `R$` antes (`02/2020 - 1.000,00`) ou quando está emendado entre o `R$` e uma letra, um número, um ponto, outro traço ou um fecho (`02/2020-R$ 1.000,00`, `S.A.-R$ 1.000,00`). Valor entre parênteses sem traço (`(1.500,00)`) ou com o traço depois (`1.500,00-`, `1.500,00 (-)`) também é lido como positivo, assim como o `-R$` com mais de 20 espaços até o número, `-(1.000,00)`, `[-] 1.000,00` e o sinal separado do número por mais de quatro caracteres que não aparecem. Colado a uma data completa (`01/03/2018 –31/12/2019`), o traço é intervalo.
- Linha com várias competências (`01/2019 1.000,00 02/2019 1.100,00`): todas são importadas, cada uma com o valor que vem logo depois dela. A que não tem valor é citada em aviso. Se a ordem não permite saber de quem é cada valor (competências seguidas, valor antes da primeira, intervalo com valor), a linha inteira fica de fora, com aviso. O mesmo vale quando um dos valores está em competência com ano fora de 1930 a 2100 (`01/2109 1.000,00 02/2020 1.100,00`): o valor nunca passa para a competência vizinha. Linha com uma competência só é importada com o ano que está escrito, para conferência na tela. Número de documento com a mesma forma, logo depois de palavra como "filial", "contrato", "fl." ou "tel." (`Filial 02/0001`, `Contrato 05/1234`, `Tel. 11-3456-7890`), não conta como competência quando o ano fica fora de 1930 a 2100. `nº` também vale colado ao número (`nº05/1234`). A palavra vale só para o número logo depois dela: não passa por outro valor nem por outro mês/ano. Em `Folha 01/2020 1.000,00 02/1020 1.100,00`, `02/1020` é ano errado, não documento. A linha com número de documento fica de fora, com aviso, quando ele lembra um ano (`21xx`, `22xx`, `02xx`), quando ele tem valor próprio e há outro valor na linha, em qualquer ordem (`Filial 02/0001 1.000,00 01/2020 1.100,00`, `01/2020 1.000,00 fl 02/3020 1.100,00`), ou quando há valor antes e depois da competência. Conta como valor próprio também o número fora do formato logo depois dele (`fl 02/3020 1500`). Entre a competência e o documento, o número fora do formato conta em qualquer posição, também depois de uma palavra: em `01/2020 PREM 1.500 fl 02/3020 1.100,00`, o valor do documento não passa para a competência. Conta qualquer número com ponto ou vírgula, ou de três algarismos ou mais, inclusive código e matrícula (`01/2020 cód. 123 fl 05/1234 1.000,00`), menos os do fim de um indicador: a linha fica de fora, com aviso. Com um valor só, ele é da competência (`01/2020 contrato 05/1234 1.000,00`).
- Competência mal escrita (`2/2020`, `13/2020`, `O2/2020`, `02/202O`, `02 /2020`, `02\2020`, `02/20200`, `002/2020`, `2020/02`, `2020/2`, `2020-2`, `02.2020`, `02|2020`, `02_2020`, `02/20`, `2/20`, `O2/20`, `13/20`, `fev/2020`, `Q2/2020`, `Q2–2020`, `B2/2020`, `S2/2020` e `C2/2020`, que são `02/2020` lido errado, e outro traço no lugar da barra, como em `02–2020`; no extrato, também `02-2020`): o mês não é adivinhado, e o valor dela nunca passa para a competência vizinha. A linha inteira fica de fora, com aviso que cita a forma escrita, e conta em `linhasDeFora`: `01/2020 2/2020 1.100,00`, `O1/2020 1.000,00 02/2020`, `2/2020 1.000,00 01/2020 1.100,00` e `2/2020 1.100,00`. Isso vale também para número sem centavos ou fora do formato: `2/2020 1.500` e `2/2020 1500` geram o mesmo aviso. O inteiro de três a seis algarismos também conta quando só há indicadores do CNIS e pontuação entre ele e a competência (`2/2020 PREM 1500`, `2/2020 PREM: 1500`, `2/2020 (PREM) 1500`, `2/2020 PREM - 1500`) ou quando começa a linha (`1500 2/2020`), mas não depois de outra palavra (`2/2020 fl 1500`, `2/2020 NIT 12345`) nem quando parece ano (`2/2020 PREM 2020`). Com ano de dois algarismos, só o número com pontuação (`02/20 1.500`). A exceção é a linha que começa por competência reconhecida com o próprio valor logo depois (`01/2020 1.000,00 2/2020 1.100,00`): o primeiro valor é importado e o outro entra no aviso de valor que sobra. Sem valor (`01/2020 1.000,00 2/2020`), a mal escrita é citada entre as competências sem remuneração. Depois de palavra de documento (`contrato 5/2019`, `NF 3/2020`), o número é de documento, menos depois de "folha" e "guia". A palavra logo antes também pode dizer que o número é outra coisa, e então o valor é da única competência da linha; entre a palavra e o número cabem ponto, dois-pontos ou um traço (`pagamento - 10/03`). Estas palavras valem para qualquer número de dois algarismos no ano, e não só para os exemplos: "parcela", "quota", "cota", "prestação", "item" e "dias" (`parcela 02/12`, `parcela 02/20`). As demais têm limite: "dias trabalhados", "dias úteis", "trabalhado", "empréstimo", "consignado", "financiamento", "seq", "classe", "nível", "faixa" e "quadro" valem para número sem zero à esquerda (`dias trabalhados 15/28`, `empréstimo 3/24`, `nível 2/20`) e, com zero, só quando ele não pode ser um mês a até doze meses da competência da linha (`02/2020 nível 02/12` é lida; `01/2020 nível 02/20` fica de fora, com aviso); "lote", "em" e "parcela 1 de" não valem quando o número pode ser um mês a até doze meses da competência da linha (`01/2020 lote 02/20` fica de fora, com aviso); "escala", "jornada", "turno" e "plantão" valem para número sem zero à esquerda (`6/18`, `10/14`), menos de `10` a `12` quando pode ser um mês a até três meses da competência (`09/2020 escala 10/20` fica de fora), e sempre para `12/24`, `12/36`, `12/48`, `12/60` e `12/72`; "regime" vale para estes cinco e para número sem zero que não possa ser um mês a até doze meses da competência (`02/2020 regime 6/18`); "CNAE", "CBO", "CID" e "código" valem para número com traço e sem zero (`05/2015 CNAE 6-15`); "pago", "pagamento", "quitado", "vencimento" (não "vencimentos", que é salário), "data", "dia", "recebido", "depósito" e "crédito" valem para dia e mês, do mês da competência até três meses depois (`02/2020 pago 10/03`, mas não `01/2020 pago 02/12`, que pode ser fevereiro de 2012), ou até seis meses quando o dia não começa com zero (`02/2020 pago 10/08`); `10/12` vale depois de "13º", "13ª", "13º sal." ou "proporcional", ou antes de "13º" (`10/12 de 13º`), só com denominador 12, porque `02/20 13º` e `12/20 13º` são competência; antes de "avos", vale qualquer fração. "Turma", "sala", "bloco", "quadra", "conjunto", "semestre" e "ano letivo" valem também com ano de quatro algarismos, com o mesmo limite de doze meses: `02/2020 turma 2020/2` é lida, porque o mês é o mesmo, e `01/2020 sala 2/2020` fica de fora, com aviso. "Turma", "semestre" e "ano letivo" com `1` ou `2`, sem zero, e `S1/2020` ou `S2/2020` são o semestre quando a competência da linha está nele (`03/2020 turma 2020/1`, `02/2020 S1/2020`). "Acordo coletivo", "convenção coletiva", "dissídio coletivo", "CCT" e "ACT" (`5/2019`, `n. 5/2019`) valem com ano de quatro algarismos, sem limite. Sem palavra, `1/24` a `24/24`, sem zero à esquerda, é parcela quando a competência da linha está a mais de três anos daquele mês (`02/2020 1/24 1.500,00`, mas não `12/2021 1/24 1.500,00`); os demais (`02/2020 10/03 1.500,00`, `15/28`) são duvidosos e ficam de fora, com aviso. Em linha sem competência reconhecida, não há valor a resgatar, e só calam o aviso "parcela", "prestação", "quota", "cota", "item", "dia", "em", "lote", "escala", "jornada", "turno", "plantão", "regime", "pago", "pagamento", "quitado", "vencimento", "data", "13º", "proporcional" e acordo, convenção ou dissídio coletivo, com o número logo depois (`parcela 02/12 1.500,00`); as demais avisam (`recebido 09/11 1.413,91`). Depois de "emitido", "emissão" ou "expedido", o inteiro ao lado é número de documento (`emitido 2/2020 12345`) e não gera aviso. Caractere que não aparece na tela dentro do mês/ano, em qualquer destas formas e em qualquer quantidade (`02<U+200B>/2020`, `02<U+200B>/20`, `fev<U+200B>/2020`), também deixa a linha de fora, e o aviso diz que ele está lá (`02/2020 com caractere invisível`); antes ou depois do mês/ano, ele não muda a leitura. Com um algarismo no mês ou mês acima de 12, o ano de dois algarismos só conta de 13 a 29 ou de 80 a 99 (`2/20`, `2/98`; mês acima de 12, só até 19): `2/05` e `15/03` podem ser dia e mês, e `15/30`, uma fração. Formas curtas, que também podem ser faixa, data ou fração, só contam quando, lidas como mês/ano, ficam de um a três meses antes ou depois de uma competência da linha: `02-20`, `2–20`, `02\20`, `02/ 20`, `2 /20`, `20/2`, `2/2O`, `2/12` e `2/05` (`01/2020 02-20 1.100,00` fica de fora, com aviso; `02/2020 2/05 1.000,00` é lida). Há formas não reconhecidas, em que o valor ainda passa para a competência vizinha sem aviso. São, entre outras: as formas curtas a mais de três meses da competência da linha; mês e ano separados só por espaço (`02 2020`), por dois-pontos (`02:2020`), por barra dupla (`02//2020`) ou por nada (`022020`); letra no lugar da barra (`02l2020`), do mês inteiro (`l/2020`) ou no ano que vem antes (`2O20/02`); espaço ou ponto dentro do ano (`02/2 020`, `02/2.020`); ano impossível com um algarismo no mês (`2/3020`); e mês por extenso com "de" (`fevereiro de 2020`), com ano de dois algarismos depois de espaço (`FEV 20`), com mais de um espaço (`fev  2020`), com espaços em volta da barra (`fev / 2020`) ou colado ao ano (`fev2020`). A lista é de exemplos: a conferência com o extrato continua necessária.
- Valor antes e depois da única competência da linha (`1.000,00 01/2020 1.100,00`): não dá para saber qual é o dela, e a linha fica de fora, com aviso que cita os dois. Percentual e horário antes da competência não contam: em `11,00% 02/2020 1.000,00`, o valor é `1.000,00`. A hora vai até 23: `85.50 01/2020 1.000,00` tem dois valores e fica de fora, do mesmo modo que `85,50 01/2020 1.000,00` e `100.50 01/2020 1.000,00`; depois do valor lido (`01/2020 1.000,00 85.50`), `85.50` entra no aviso de valor que sobra.
- Valor que sobra na linha (`01/2020 1.000,00 2/2020 1.100,00`): quando a segunda competência está mal escrita ou há outra coluna de valor, o primeiro valor é importado, o aviso diz a competência, o valor lido e até três dos que sobraram, e a linha conta em `linhasDeFora`. Vale para cada competência da linha e para qualquer valor em formato aceito, mesmo igual ao lido. Zero, percentual (`11,00%`) e horário não geram esse aviso. Número fora do formato que sobra é citado quando vem logo depois de competência mal escrita (`01/2020 1.000,00 2/2020 1.500`); nos demais casos (`01/2020 1.000,00 PREM 1.500`), não.
- Leiaute de contribuinte individual (`01/2018 10/01/2018 104,94 954,00 IREC-LC123`: competência, data de pagamento, contribuição, salário de contribuição): entra o salário de contribuição, `954,00`. Só vale quando não há dúvida: a data vem logo depois da competência e existe no calendário (`99/99/9999` e `31/04/2018` não valem), em seguida há exatamente dois valores, e um é 5%, 10%, 11% ou 20% do outro, com até um centavo de arredondamento. Um número fora do formato na mesma linha (`104,94 954,00 1.500`) conta como terceiro valor; zero, percentual, horário, número de documento e inteiro sem pontuação (`1007`, que pode ser código de pagamento) não contam. O maior é o salário, em qualquer ordem, porque a contribuição é sempre uma parte dele. Um aviso só, para o arquivo todo, diz quantas competências foram lidas assim, mostra um exemplo e lista até dez delas, com a contagem do restante; elas não contam em `linhasDeFora`. Sem a data, sem essa conta ou com mais valores, entra o primeiro valor, e o aviso de valor que sobra cita os demais e pede para conferir se ele é o da remuneração, e não o da contribuição paga. A contagem depois do 20º aviso repete o pedido. Isso inclui as alíquotas fora da lista, como 21% e 23%: a contribuição é importada, com o aviso de conferência. Data de pagamento com um valor só (`01/2018 10/01/2018 104,94`) é lida sem aviso. O leiaute não foi conferido em documento real.
- Pendências conhecidas da leitura do CNIS, todas sem aviso, descritas nos itens acima: `-(1.000,00)`, `[-] 1.000,00` e o sinal separado do número por mais de quatro caracteres que não aparecem entram como valor positivo; data de pagamento com um valor só (`01/2018 10/01/2018 104,94`) importa esse valor, que pode ser a contribuição; e as formas não reconhecidas de competência mal escrita. PDF, XLSX e CSV com cabeçalho não passam pela fila de leitura descrita em Limites.
- Data completa (`10/12/2026`) e norma citada (`Lei 9.876`, `Portaria 12/2020`, `11/1999 pela Lei 9.876`) não contam como competência nem como valor nesses avisos. A mesma linha ainda gera aviso quando também traz competência com valor não reconhecido, ou competência da lista sem valor (`02/2020 PREM-EXT EC 103/2019`). Número em formato de valor nunca é número de norma: `Lei 1500.00` e `TEMA 1,500.00` são lidos como mil e quinhentos, e `Lei 1,500` gera aviso. Só `Lei 1.500` é lido como a norma. A data completa só vale como competência na linha que não traz mês/ano solto e tem valor aceito. Nessa linha, `14.30` e `5.10` são horário ou versão, não valor, a não ser com `R$` antes ou com número acima de 23 antes do ponto (`85.50`); no extrato, centavos com ponto (`10/12/2026 1500.00`) também não são importados e geram aviso. Ao lado de mês/ano solto, `1500.00` vale normalmente.
- PDF: extração pela camada de texto (`unpdf`) com **portão de qualidade** (caracteres de controle, densidade de palavras, competências e valores reconhecidos). Se o portão reprovar (fontes sem mapa Unicode ou digitalização), o operador roda o **OCR** (`pdftoppm` + `tesseract -l por`, pré-requisitos no servidor) sob demanda, com aviso de conferência obrigatória.
- Extração estruturada: vínculos (CNPJ/empregador/datas), competências com remuneração e indicadores, benefícios, lacunas de contribuição e concomitâncias entre vínculos. Nada é aplicado automaticamente: o operador revisa, seleciona vínculos e confirma.
- Depois da leitura, o painel "Importar do CNIS" continua aberto, com os avisos à vista, e a mensagem temporária diz quantas linhas ficaram de fora, no todo ou em parte (`linhasDeFora` na resposta da rota). Até 860px, a rolagem até os avisos desconta a barra de navegação inferior, para que o último deles não fique atrás dela. Fora isso, o painel fica como a pessoa o deixou.
- Indicadores de pendência não são interpretados nem corrigidos; períodos marcados permanecem sob análise humana.
- Limites: 12 MB por arquivo, 400 páginas de PDF, 80 páginas de OCR, 5.000 linhas de planilha e 800 mil caracteres de texto. Envios simultâneos de texto são lidos um por vez, com o servidor livre para as outras requisições entre uma leitura e outra. Pendência conhecida: PDF, XLSX e CSV com cabeçalho ficam fora dessa fila, e vários PDFs grandes ao mesmo tempo podem fazer as outras requisições esperarem alguns segundos. Falhas de binário, layout ou limite geram erro claro, nunca aplicação parcial.
- PDF/parse binário de PPP e carta de concessão permanecem FUTURE.

## Comparador de regras de transição (EC 103/2019)

Quando a data de nascimento é informada, o motor deriva o tempo a partir das competências e compara as regras lado a lado: direito adquirido (pré-reforma), pontos (art. 15, progressão de 1 ponto/ano com tetos 100/105), idade progressiva (art. 16, +6 meses/ano até 62/65), pedágio de 50% (art. 17), pedágio de 100% (art. 20) e idade permanente (art. 18).

- Cada regra devolve status, faltas (tempo, idade, pontos, carência ou pedágio) e o critério de RMI esperado (`coeficiente-progressivo`, `100%-media`, `fator-previdenciario`).
- O pedágio de 50% exige fator previdenciário (expectativa de sobrevida do IBGE) e por isso é marcado como não calculado; o pedágio de 100% aponta RMI de 100% da média.
- Limites declarados: tempo apurado por competências não considera concomitância, tempo especial, rural ou militar; as projeções usam idade e tempo atuais, sem simular contribuições futuras; as regras antigas do direito adquirido não são recalculadas.
- Referência de conferência: `neimaciel/previdenciario-inss` (MIT), ver `NOTICE.md`.CALCULOS_OPEN_SOURCE_BASE.md`.

## Autoridade

`lib/calc/previdenciario.mjs`, `lib/calc/transicoes.mjs`, `lib/calc/tabelas-atualizacao.mjs`, `lib/calc/dados/` (tetos oficiais e INPC mensal com fonte), `lib/calc/decimal.mjs` e `lib/calc/calendar.mjs`. A rota `POST /api/calc/previdenciario/preview` e a aba previdenciária da view `/calculos` completam a fase.

## Operações proibidas

- Estimar, completar ou interpolar competências; presumir renda.
- Aplicar regra de transição, descarte ou direito adquirido sem cálculo próprio autorizado.
- Produzir RMI sem memória do divisor, do coeficiente e dos limites.
- Tratar o resultado como prazo, ciência, parecer ou ato processual.

## Testes relevantes

`tests/calculation_previdenciario.mjs`, `tests/calculation_atualizacao.mjs`, `tests/calculation_transicoes.mjs`, `tests/calculation_cnis.mjs`, `tests/calculation_cnis_extrato.mjs`, `tests/calculation_cnis_planilha.mjs`, `tests/calculation_cnis_ocr.mjs`, `tests/calculation_cnis_pdf_sintetico.mjs`, `tests/calculation_routes.mjs`, `tests/calculation_spec_contract.mjs`, `tests/ui_v2_calculations.mjs`, `tests/visual_ui_v2_calculations.mjs`.

Trilha LC 142 de grau constante: `tests/calculation_lc142_parity.mjs` (34/34 contra o oráculo e 10 verificações de contrato), `tests/calculation_lc142_routes.mjs` (15 cenários de fronteira HTTP), `tests/calculation_lc142_persistence.mjs` (13 cenários de proveniência/limite/revisão), `tests/calculation_lc142_pdf.mjs` (35 PDFs, 7 famílias, prova com Poppler) e o teste de contrato/DOM da UI. O comparador reutilizável é `tests/lc142-parity-core.mjs` com o adaptador fino `tests/lc142-adapter.mjs`.

FUTURE: `tests/calculation_previdenciario_anchor.mjs` (conferência contra carta de concessão sintética) e liquidação de sentença.
