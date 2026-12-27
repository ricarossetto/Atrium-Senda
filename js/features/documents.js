export const DOCUMENT_TYPE_ALIASES = Object.freeze({
  contrato: 'contrato_honorarios',
  hipossuficiencia: 'declaracao_hipo',
  quesitos: 'quesitos_prev',
  prestacao_contas: 'prestacao_contas_rpv'
});

export const DOCUMENT_TYPES = Object.freeze([
  'procuracao',
  'procuracao_prev',
  'contrato_honorarios',
  'declaracao_hipo',
  'quesitos_prev',
  'prestacao_contas_rpv',
  'requerimento_inss',
  'termo_renuncia',
  'substabelecimento'
]);

export const DOCUMENT_CATALOG = Object.freeze([
  Object.freeze({
    id: 'procuracao',
    title: 'Procuração ad judicia et extra',
    category: 'Contratual / mandato',
    description: 'Poderes gerais para o foro e poderes específicos para acordos, recebimento de RPVs e levantamento de alvarás.'
  }),
  Object.freeze({
    id: 'contrato_honorarios',
    title: 'Contrato de honorários advocatícios (quota litis)',
    category: 'Financeiro / honorários',
    description: 'Fixação de honorários sobre o proveito econômico (Art. 50 do Código de Ética e Disciplina da OAB).'
  }),
  Object.freeze({
    id: 'declaracao_hipo',
    title: 'Declaração de hipossuficiência econômica',
    category: 'Processual',
    description: 'Pedido de Gratuidade da Justiça conforme Art. 98 e 99 do CPC/2015.'
  }),
  Object.freeze({
    id: 'quesitos_prev',
    title: 'Quesitos periciais previdenciários e médicos',
    category: 'Provas / perícia',
    description: 'Quesitação técnica oficial para perícia médica judicial (Art. 465 do CPC).'
  }),
  Object.freeze({
    id: 'prestacao_contas_rpv',
    title: 'Termo de prestação de contas e repasse de RPV',
    category: 'Prestação de contas',
    description: 'Discriminação de valores brutos, retenções fiscais, honorários e comprovante de repasse ao cliente.'
  })
]);

const FEE_TYPE_ALIASES = Object.freeze({ 'quota litis': 'exito', êxito: 'exito' });
const CONTRACT_FEE_TYPES = Object.freeze(['exito', 'fixo', 'misto', 'mensal', 'horas']);
const isInformed = value => String(value ?? '').trim() !== '';

function contractFeeType(process) {
  const type = String(process?.feeType ?? '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  return FEE_TYPE_ALIASES[type] || type;
}

/**
 * O pedido a quem emite um documento que soma a parte fixa e o êxito: o texto não diz de onde o valor fixo veio.
 * O conselho é o mesmo nos dois documentos, para que seguir um não estrague o outro. Sem mensalidade, o honorário é só de
 * êxito, e basta dizer isso no tipo: o valor fica, porque, sem requisição, é o único registro do êxito em reais, e apagá-lo
 * deixaria a cláusula do contrato incompleta. Com mensalidade, o processo continua misto, e é o valor que precisa sair.
 */
const doubleCountNotice = (process, sum) => `Confira os honorários antes de emitir: ${sum}. Se ${reais(process.feeAmount)} for o próprio êxito, ele está somado duas vezes: ${Number(process.feeMonthly) > 0 ? 'apague esse valor no processo' : 'mude o tipo do processo para Êxito'}.`;

/**
 * Cláusula de honorários com o que o processo informa. O que falta fica como lacuna, à vista de quem revisa a minuta.
 * `notice`: a cláusula soma um valor fixo ao percentual, com ou sem requisição, e o valor pode ser o próprio êxito.
 */
function contractFees(process) {
  const hasPercentage = isInformed(process?.feePercentage);
  const hasAmount = isInformed(process?.feeAmount);
  const hasMonthly = isInformed(process?.feeMonthly);
  const percentage = percent(hasPercentage ? process.feePercentage : '[PERCENTUAL]');
  const amount = hasAmount ? reais(process.feeAmount) : 'R$ [VALOR DOS HONORÁRIOS]';
  const monthly = hasMonthly ? reais(process.feeMonthly) : 'R$ [VALOR MENSAL]';
  // Processo sem tipo de honorários: a cláusula segue os valores que ele tem.
  const type = contractFeeType(process)
    || (hasPercentage ? (hasAmount || hasMonthly ? 'misto' : 'exito') : hasAmount ? 'fixo' : hasMonthly ? 'mensal' : 'exito');
  const only = clause => ({ clause, notice: '' });
  if (type === 'exito') return only(`Honorários contratuais de ${percentage} (quota litis) incidentes sobre o proveito econômico auferido pelo CONTRATANTE ao final da demanda.`);
  if (type === 'fixo') return only(`Honorários fixos no valor de ${amount}, a serem adimplidos conforme cronograma acordado.`);
  if (type === 'mensal') return only(`Honorários mensais no valor de ${monthly}, a serem adimplidos conforme cronograma acordado.`);
  if (type === 'horas') return only('Honorários por hora de trabalho, no valor de R$ [VALOR DA HORA] por hora, a serem adimplidos conforme cronograma acordado.');
  const parts = hasMonthly ? (hasAmount ? `valor fixo de ${amount} e mensal de ${monthly}` : `valor mensal de ${monthly}`) : `valor fixo de ${amount}`;
  return {
    clause: `Honorários mistos no ${parts}, acrescidos de ${percentage} sobre o êxito econômico auferido.`,
    notice: Number(process?.feeAmount) > 0 && Number(process?.feePercentage) > 0
      ? doubleCountNotice(process, `o contrato soma ${mixedFeeParts(process, `${percentage} sobre o êxito`).join(' + ')}`) : ''
  };
}

/**
 * O cliente pode já ter pago estes honorários fora da requisição: estão quitados, têm recebimento ou parcelas, ou são
 * mensalidade em dia. O sistema não sabe se o pagamento saiu da própria requisição, e o recibo não pode descontar de novo.
 * Honorário zero não tem o que descontar duas vezes, salvo se houver parcelas com valor: em todas as telas, elas prevalecem.
 */
function mayBePaidApart(process) {
  const list = field => (Array.isArray(process?.[field]) ? process[field] : []);
  if (!expectedFees(process)) return list('feeInstallments').some(installment => Number(installment?.amount) > 0);
  const monthly = Number(process?.feeMonthly);
  const countsMonthly = monthly > 0 && expectedFees({ ...process, feeMonthly: monthly + 1 }) !== expectedFees(process);
  return !isUnsettledFee(process?.feeStatus)
    || (process?.feeStatus === 'em_dia' && countsMonthly)
    || list('feeInstallments').length > 0
    || list('receipts').some(receipt => receipt?.status !== 'estornado' && Number(receipt?.amount) > 0);
}

/** Onde fica o valor em reais dos tipos que dependem dele. Um percentual de 0% não o informa. */
const VALUE_FIELDS = Object.freeze({ fixo: ['feeAmount'], mensal: ['feeMonthly'], misto: ['feeAmount', 'feeMonthly'], horas: ['feeAmount', 'feeMonthly'] });

/**
 * Valores da prestação de contas, pela mesma conta dos honorários previstos. O cliente assina o recibo: valor que ninguém
 * informou fica como lacuna, e o valor da causa nunca entra como valor levantado. Honorário em valor que pode já ter sido
 * pago também fica como lacuna; o percentual sobre a requisição continua preenchido.
 * O misto mostra as partes que somou: se o êxito ficou no campo da parte fixa, a soma dupla fica à vista, e `notice` pede a
 * conferência a quem emite.
 */
function rpvAccountability(process) {
  const requisition = { ...process, economicValue: null };
  const gross = Math.max(0, Number(requisitionGross(requisition)) || 0);
  const fee = expectedFees(requisition);
  const rate = isInformed(process?.feePercentage) ? Number(process.feePercentage) : null;
  const missingValue = !fee && !(rate > 0) && Boolean(VALUE_FIELDS[process?.feeType]?.every(field => !isInformed(process[field])));
  const label = !missingValue && explainedByPercentage(requisition) ? ` (${percent(rate)})` : '';
  const known = !missingValue && !hasNoFees(requisition) && !(rate > 0 && !gross && percentageCounts(requisition)) && Boolean((label && fee) || !mayBePaidApart(requisition));
  const parts = known && !label && process?.feeType === 'misto' && successFees(requisition) ? mixedFeeParts(requisition) : [];
  const detail = parts.length ? ` (${[...parts.slice(0, -1), percent(rate)].join(' + ')})` : label;
  return {
    label,
    gross: gross > 0 ? reais(gross) : 'R$ [VALOR BRUTO]',
    fee: known ? `${reais(fee)}${detail}` : label && rate ? `[${percent(rate)} de Honorários]` : 'R$ [VALOR DOS HONORÁRIOS]',
    net: known && gross > fee ? reais(gross - fee) : 'R$ [VALOR LÍQUIDO]',
    notice: parts.length && Number(process.feeAmount) > 0 ? doubleCountNotice(process, `${reais(fee)} são ${parts.join(' + ')}`) : ''
  };
}

/** Documentos que somam a parte fixa e o êxito do misto, e o aviso de cada um. */
const DOCUMENT_NOTICES = Object.freeze({
  contrato_honorarios: process => contractFees(process).notice,
  prestacao_contas_rpv: process => rpvAccountability(process).notice
});

export const DOCUMENT_PAGE_SIZES = Object.freeze([25, 100, 500, 1000]);
export const DOCUMENT_DEFAULT_PAGE_SIZE = 25;

function documentTotalPages(total, size) {
  const safeSize = DOCUMENT_PAGE_SIZES.includes(size) ? size : DOCUMENT_DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.ceil((Number(total) || 0) / safeSize));
}

export function createDocumentsFeature({
  store,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  navigatorRef = globalThis.navigator,
  escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])),
  normalizeText = value => String(value ?? '').trim().toLowerCase(),
  showToast = () => {},
  getCurrentUser = () => null,
  formatDate = value => String(value ?? ''),
  getIsoDate = () => new Date().toISOString().slice(0, 10),
  onOpenGenerator = null,
  onOpenAssistant = null,
  onOpenOwner = null,
  renderV2Catalog = null,
  secureFetch = null,
  confirmAction = message => windowRef?.confirm?.(message) === true
} = {}) {
  let initialized = false;
  let lastFocusedElement = null;
  let previousBodyOverflow = '';
  let archiveFilter = 'active';
  let selectedOwner = null;
  let archivePage = 1;
  let archivePageSize = DOCUMENT_DEFAULT_PAGE_SIZE;
  let lastArchiveTotal = 0;
  let intelligenceObjectUrl = null;
  const byId = id => documentRef.getElementById(id);
  const isV2 = () => documentRef?.documentElement?.dataset?.ui === 'v2';

  /** O que quem emite precisa conferir antes de entregar o documento. Fica fora do texto, que o cliente assina. */
  function showNotice(text) {
    const notice = byId('docGenNotice');
    const shown = keepAmountsTogether(text);
    // Vazio, o aviso continua na página porque há leitores de tela que não anunciam região que estava oculta. Texto igual não é escrito de novo.
    if (notice && notice.textContent !== shown) notice.textContent = shown;
  }

  function getOfficeIdentity() {
    const s = store?.state?.settings || {};
    const primaryTerm = store?.state?.terms?.[0] || {};
    const authUser = getCurrentUser?.() || {};
    const lawyerName = s.lawyerName || primaryTerm.name || authUser.displayName || 'Dr(a). Advogado(a) Titular';
    const lawyerOab = s.lawyerOab || primaryTerm.registration || 'OAB/UF 000000';
    return {
      officeName: s.officeName || 'Advocacia Integrada',
      officeSlogan: s.officeSlogan || 'Escritório',
      officeLogo: s.officeLogo || '',
      lawyerName: lawyerName,
      lawyerOab: lawyerOab,
      lawyerCpf: s.lawyerCpfCnpj || '000.000.000-00',
      lawyerAddress: s.lawyerAddress || 'Sede Profissional',
      city: s.city || 'São Paulo/SP'
    };
  }

  function generateProcuracaoText(contact, process) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO OUTORGANTE]';
    const doc = contact?.document || '[CPF/CNPJ]';
    const rg = contact?.rg ? `, RG nº ${contact.rg}` : '';
    const prof = contact?.profession ? `, ${contact.profession}` : '';
    const civil = contact?.maritalStatus ? `, estado civil ${contact.maritalStatus}` : '';
    const address = [contact?.address, contact?.district, contact?.city, contact?.state, contact?.zip].filter(Boolean).join(', ') || '[ENDEREÇO COMPLETO]';
    const procNumber = process?.number ? ` nos autos do processo nº ${process.number}` : '';

    return `PROCURAÇÃO "AD JUDICIA ET EXTRA"

OUTORGANTE:
${name}, brasileiro(a)${civil}${prof}, inscrito(a) no CPF/MF sob o nº ${doc}${rg}, residente e domiciliado(a) em ${address}.

OUTORGADO:
${id.lawyerName.toUpperCase()}, advogado(a) regularmente inscrito(a) nos quadros da Ordem dos Advogados do Brasil sob o nº ${id.lawyerOab}, com escritório profissional em ${id.officeName}, estabelecido em ${id.lawyerAddress}.

PODERES:
Por este instrumento particular de mandato, o(a) OUTORGANTE nomeia e constitui o OUTORGADO seu procurador, conferindo-lhe amplos poderes para o foro em geral, com a cláusula "AD JUDICIA ET EXTRA", em qualquer Juízo, Instância ou Tribunal, bem como perante quaisquer órgãos públicos ou privados, autarquias e cartórios, podendo propor contra quem de direito as ações competentes e defendê-lo(a) nas que lhe forem propostas${procNumber}.

PODERES ESPECIAIS:
Nos termos do Artigo 105 do Código de Processo Civil (Lei nº 13.105/2015), são conferidos poderes especiais para confessar, reconhecer a procedência do pedido, transigir, desistir, renunciar ao direito sobre o qual se funda a ação, firmar compromissos ou acordos judiciais e extrajudiciais, receber valores, passar recibo e dar plena, geral e irrevogável quitação, bem como substabelecer esta a outrem, com ou sem reserva de poderes.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${name}
CPF: ${doc}`;
  }

  function generateContratoText(contact, process) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO CLIENTE/CONTRATANTE]';
    const doc = contact?.document || '[CPF/CNPJ]';
    const address = [contact?.address, contact?.district, contact?.city, contact?.state].filter(Boolean).join(', ') || '[ENDEREÇO DO CONTRATANTE]';

    return `CONTRATO DE PRESTAÇÃO DE SERVIÇOS ADVOCATÍCIOS E HONORÁRIOS

Pelo presente instrumento particular, de um lado:

CONTRATANTE: ${name}, inscrito(a) no CPF/CNPJ nº ${doc}, com domicílio em ${address}.

CONTRATADO: ${id.officeName.toUpperCase()}, representado(a) por ${id.lawyerName}, inscrito(a) na ${id.lawyerOab}, com sede profissional em ${id.lawyerAddress}.

As partes acima qualificadas celebram o presente Contrato, mediante as seguintes cláusulas:

CLÁUSULA PRIMEIRA - DO OBJETO
O CONTRATADO prestará assistência jurídica e patrocínio dos interesses do CONTRATANTE${process?.number ? ` nos autos do processo nº ${process.number}` : ''}, abrangendo o ajuizamento, acompanhamento e defesas necessárias até a decisão final da instância ordinária.

CLÁUSULA SEGUNDA - DOS HONORÁRIOS
Pelos serviços profissionais prestados, o CONTRATANTE pagará ao CONTRATADO:
${contractFees(process).clause}

Parágrafo Único: Os honorários de sucumbência eventualmente arbitrados por juízo pertencem integralmente e com exclusividade ao CONTRATADO, sem qualquer compensação com os honorários contratuais, na forma do Art. 23 da Lei nº 8.906/94 (Estatuto da Advocacia).

CLÁUSULA TERCEIRA - DAS DESPESAS E CUSTAS
Todas as custas processuais, preparos recursais, despesas com certidões, cópias e honorários periciais correrão por conta do CONTRATANTE.

CLÁUSULA QUARTA - DO FORO
Fica eleito o foro da Comarca de ${contact?.city || id.city} para dirimir quaisquer dúvidas oriundas deste contrato.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_____________________________________        _____________________________________
CONTRATANTE: ${name}                        CONTRATADO: ${id.lawyerName} · ${id.lawyerOab}`;
  }

  function generateDeclaracaoHipoText(contact) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO DECLARANTE]';
    const doc = contact?.document || '[CPF/CNPJ]';
    const rg = contact?.rg ? `, RG nº ${contact.rg}` : '';
    const prof = contact?.profession ? `, profissão: ${contact.profession}` : '';
    const address = [contact?.address, contact?.district, contact?.city, contact?.state].filter(Boolean).join(', ') || '[ENDEREÇO DO DECLARANTE]';

    return `DECLARAÇÃO DE HIPOSSUFICIÊNCIA ECONÔMICA (JUSTIÇA GRATUITA)

Eu, ${name}, brasileiro(a)${prof}, inscrito(a) no CPF/MF sob o nº ${doc}${rg}, residente e domiciliado(a) em ${address},

DECLARO, para todos os fins de direito e sob as penas da lei, em especial para atendimento ao disposto no Artigo 98 e seguintes do Código de Processo Civil (Lei nº 13.105/2015) e na Lei nº 1.060/1950, que não disponho de condições financeiras suficientes para arcar com as custas processuais, taxas judiciárias e honorários periciais ou sucumbenciais sem prejuízo do meu sustento próprio e de minha família.

Por ser a expressão fiel da verdade, firmo a presente declaração.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${name}
CPF: ${doc}`;
  }

  function generateProcuracaoPrevText(contact, process) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO OUTORGANTE]';
    const doc = contact?.document || '[CPF/CNPJ]';
    const rg = contact?.rg ? `, RG nº ${contact.rg}` : '';
    const prof = contact?.profession ? `, profissão: ${contact.profession}` : '';
    const civil = contact?.maritalStatus ? `, estado civil ${contact.maritalStatus}` : '';
    const address = [contact?.address, contact?.district, contact?.city, contact?.state, contact?.zip].filter(Boolean).join(', ') || '[ENDEREÇO COMPLETO]';
    const nbText = process?.nb ? ` (NB nº ${process.nb})` : '';

    return `PROCURAÇÃO ESPECIAL PREVIDENCIÁRIA "AD JUDICIA ET EXTRA"

OUTORGANTE:
${name}, brasileiro(a)${civil}${prof}, inscrito(a) no CPF sob o nº ${doc}${rg}, residente e domiciliado(a) em ${address}.

OUTORGADO:
${id.lawyerName.toUpperCase()}, advogado(a), ${id.lawyerOab}, com endereço profissional em ${id.officeName}, situado em ${id.lawyerAddress}.

PODERES ESPECÍFICOS PREVIDENCIÁRIOS:
Por este instrumento, o(a) OUTORGANTE confere ao(s) OUTORGADO(S) amplos poderes gerais para o foro ("AD JUDICIA ET EXTRA"), bem como PODERES ESPECIAIS para representá-lo(a) perante o INSTITUTO NACIONAL DO SEGURO SOCIAL (INSS), Juizados Especiais Federais, Varas Federais e Tribunais Regionais Federais${nbText}, podendo:
1. Requerer, acompanhar, prestar esclarecimentos, interpor recursos e assinar termos referentes a quaisquer benefícios previdenciários e assistenciais (Aposentadorias, Auxílios por Incapacidade, Pensões, BPC/LOAS);
2. Ter vista e extrair cópias de Processos Administrativos Previdenciários (PAP) e do Cadastro Nacional de Informações Sociais (CNIS);
3. Transigir, desistir, firmar acordos judiciais e extrajudiciais, renunciar ao excedente de 60 salários mínimos para expedição de RPV;
4. RECEBER E DAR QUITAÇÃO de valores decorrentes de Requisições de Pequeno Valor (RPV) e Precatórios Judiciais, bem como assinar guias, recibos e declarações de quitação.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${name}
CPF: ${doc}`;
  }

  function generateTermoRenunciaText(contact, process) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO CLIENTE]';
    const procNumber = process?.number || '[NÚMERO DO PROCESSO]';

    return `NOTIFICAÇÃO DE RENÚNCIA AO MANDATO JUDICIAL (ART. 112 DO CPC)

AO(À) ILUSTRÍSSIMO(A) SENHOR(A):
${name}

Ref.: Ação Judicial nº ${procNumber}

Prezado(a) Senhor(a),

Pelo presente instrumento, venho NOTIFICÁ-LO(A) de que, por motivos de foro íntimo, RENUNCIO aos poderes que me foram outorgados por Vossa Senhoria para representá-lo(a) nos autos do processo em epígrafe.

Em cumprimento ao disposto no Artigo 112, § 1º, da Lei nº 13.105/2015 (Código de Processo Civil), informo que continuarei a representá-lo(a) nos referidos autos durante os próximos 10 (dez) dias seguintes à ciência desta notificação, a fim de evitar qualquer prejuízo processual, cabendo a Vossa Senhoria constituir novo procurador para prosseguimento do feito.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${id.lawyerName}
${id.lawyerOab} - ${id.officeName}


CIENTE DO(A) NOTIFICADO(A): Em ___/___/______

Assinatura: _____________________________________________`;
  }

  function generateSubstabelecimentoText(contact, process) {
    const id = getOfficeIdentity();
    const procNumber = process?.number ? ` nos autos do processo nº ${process.number}` : '';

    return `SUBSTABELECIMENTO

SUBSTABELECENTE:
${id.lawyerName.toUpperCase()}, advogado(a), ${id.lawyerOab}, com escritório profissional em ${id.lawyerAddress}.

SUBSTABELECIDO(A):
[NOME DO ADVOGADO SUBSTABELECIDO], advogado(a) inscrito(a) na OAB/[UF] sob o nº [000.000], com escritório em [ENDEREÇO PROFISSIONAL].

PODERES:
Substabeleço, [COM / SEM] RESERVA DE IGUAIS PODERES, no(a) advogado(a) acima qualificado(a), todos os poderes que me foram outorgados por ${contact?.name || '[NOME DO CLIENTE]'}${procNumber}, para o fim específico de praticar todos os atos judiciais e extrajudiciais necessários ao fiel cumprimento do mandato.

${id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${id.lawyerName}
${id.lawyerOab}`;
  }

  function generateQuesitosPrevText(contact, process) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO AUTOR/SEGURADO]';
    const doc = contact?.document || '[CPF]';
    const procNumber = process?.number || '[NÚMERO DO PROCESSO]';
    const court = process?.court || '[VARA FEDERAL / JEF COMPETENTE]';
    const nb = process?.nb ? ` (NB nº ${process.nb})` : '';

    return `EXCELENTÍSSIMO(A) SENHOR(A) DOUTOR(A) JUIZ(A) DO(A) ${court.toUpperCase()}

Processo nº: ${procNumber}
Autor(a): ${name} (CPF nº ${doc})
Réu: INSTITUTO NACIONAL DO SEGURO SOCIAL - INSS${nb}

${name.toUpperCase()}, já devidamente qualificado(a) nos autos da AÇÃO PREVIDENCIÁRIA em epígrafe, vem, por intermédio de seu(sua) procurador(a) infra-assinado(a), apresentar os seus:

QUESITOS DA PARTE AUTORA PARA A PERÍCIA MÉDICA JUDICIAL (ART. 465, § 1º, III DO CPC)

1. Qual a especialidade médica do(a) Ilustre Perito(a) e qual a atividade laborativa habitual declarada e comprovada pela parte Autora?
2. A parte Autora é portadora de alguma lesão, enfermidade ou sequela física/mental? Qual(is) o(s) respectivo(s) CID(s)?
3. A referida enfermidade decorre de acidente de trabalho, doença profissional ou possui nexo causal com as atividades laborativas desempenhadas?
4. Em razão da patologia diagnosticada, a parte Autora apresenta incapacidade para o exercício de sua profissão habitual ou de qualquer outra atividade laborativa que lhe garanta o sustento?
5. A incapacidade apurada é de caráter temporário ou permanente? É total ou parcial?
6. É possível estimar a Data de Início da Doença (DID) e a Data de Início da Incapacidade (DII)? Em quais exames, laudos e elementos clínicos o(a) Sr(a). Perito(a) se baseou para fixar tais marcos temporais?
7. Há indicação de intervenção cirúrgica, reabilitação profissional ou tratamentos medicamentosos contínuos?
8. No caso de não ser constatada incapacidade atual, restou evidenciada redução permanente da capacidade laborativa para a atividade que habitualmente exercia (hipótese de Auxílio-Acidente - Art. 86 da Lei 8.213/91)?
9. Queira o(a) Sr(a). Perito(a) prestar outros esclarecimentos que entender pertinentes para a justa resolução da lide.

Termos em que,
Pede deferimento.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${id.lawyerName}
${id.lawyerOab} - ${id.officeName}`;
  }

  function generatePrestacaoContasRpvText(contact, process) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO CLIENTE]';
    const doc = contact?.document || '[CPF/CNPJ]';
    const procNumber = process?.number || '[NÚMERO DO PROCESSO]';
    const nb = process?.nb ? ` (NB nº ${process.nb})` : '';

    const values = rpvAccountability(process);

    return `TERMO DE PRESTAÇÃO DE CONTAS E RECIBO DE REPASSE (RPV / ALVARÁ JUDICIAL)

CLIENTE / BENEFICIÁRIO(A):
${name}, inscrito(a) no CPF sob o nº ${doc}.

PROCESSO VINCULADO:
Processo nº: ${procNumber}${nb}
Juízo / Tribunal: ${process?.court || 'Justiça Federal / Estadual'}

DISCRIMINAÇÃO DOS VALORES RECEBIDOS E REPASSADOS:
1. VALOR BRUTO LEVANTADO (RPV / Alvará): ................... ${values.gross}
2. (-) HONORÁRIOS ADVOCATÍCIOS CONTRATUAIS${values.label}: .. ${values.fee}
3. (=) VALOR LÍQUIDO REPASSADO AO CLIENTE: ................ ${values.net}

DECLARAÇÃO DE QUITAÇÃO:
Pelo presente instrumento, o(a) CLIENTE declara que recebeu do escritório ${id.officeName}, por intermédio de seu(sua) procurador(a) ${id.lawyerName} (${id.lawyerOab}), a exata quantia líquida de ${values.net}, referente ao pagamento integral do crédito judicial oriundo do processo supramencionado.

Com o recebimento do referido valor, o(a) CLIENTE confere a mais ampla, geral, rasa e irrevogável QUITAÇÃO quanto aos valores decorrentes da presente ação judicial, nada mais tendo a reclamar a qualquer título, no presente ou no futuro.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${name}
CPF: ${doc}
(Beneficiário / Outorgante)


_________________________________________________________
${id.lawyerName}
${id.lawyerOab} - ${id.officeName}
(Advogado / Outorgado)`;
  }

  function generateRequerimentoInssText(contact, process) {
    const id = getOfficeIdentity();
    const name = contact?.name || '[NOME DO REQUERENTE]';
    const doc = contact?.document || '[CPF]';
    const nb = process?.nb ? `NB nº ${process.nb}` : '[NÚMERO DO BENEFÍCIO / PROTOCOLO]';
    const address = [contact?.address, contact?.district, contact?.city, contact?.state, contact?.zip].filter(Boolean).join(', ') || '[ENDEREÇO DO REQUERENTE]';

    return `ILUSTRÍSSIMO(A) SENHOR(A) CHEFE DA AGÊNCIA DA PREVIDÊNCIA SOCIAL (INSS / APS)

REQUERIMENTO ADMINISTRATIVO DE CÓPIA INTEGRAL DE PROCESSO E REVISÃO

REQUERENTE:
${name}, brasileiro(a), inscrito(a) no CPF sob o nº ${doc}, residente e domiciliado(a) em ${address}, vem, por intermédio de seu(sua) procurador(a) legalmente constituído(a) ${id.lawyerName} (${id.lawyerOab}), com escritório profissional em ${id.lawyerAddress}, requerer o que segue:

1. DO OBJETO DO REQUERIMENTO:
O(A) Requerente é titular / postulante do benefício previdenciário ${nb}, processado perante esta Autarquia Federal.

2. DOS PEDIDOS:
Diante do exposto e com fundamento no Art. 5º, incisos XXXIII e XXXIV da Constituição Federal e no Art. 6º-A da Lei nº 8.213/91, requer:
a) O FORNECIMENTO DE CÓPIA INTEGRAL EM FORMATO DIGITAL (PDF) do Processo Administrativo (PAP), contendo todos os laudos periciais médicos (SABIC/PMF), pareceres da contadoria, extrato CNIS e decisões administrativas;
b) Seja conferida prioridade na tramitação deste pedido em razão das normas regulamentares vigentes;
c) Que todas as notificações e intimações referentes ao presente requerimento sejam dirigidas ao(à) procurador(a) subscritor(a).

Nestes termos,
Pede e aguarda deferimento.

${contact?.city || id.city}, ${new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date())}.


_________________________________________________________
${id.lawyerName}
${id.lawyerOab} - ${id.officeName}`;
  }

  const DOCUMENT_GENERATORS = Object.freeze({
    procuracao: generateProcuracaoText,
    procuracao_prev: generateProcuracaoPrevText,
    contrato_honorarios: generateContratoText,
    declaracao_hipo: generateDeclaracaoHipoText,
    quesitos_prev: generateQuesitosPrevText,
    prestacao_contas_rpv: generatePrestacaoContasRpvText,
    requerimento_inss: generateRequerimentoInssText,
    termo_renuncia: generateTermoRenunciaText,
    substabelecimento: generateSubstabelecimentoText
  });

  function resolveDocumentType(type) {
    const requested = String(type ?? '').trim();
    if (!requested) return null;
    const canonical = DOCUMENT_TYPE_ALIASES[requested] || requested;
    return Object.hasOwn(DOCUMENT_GENERATORS, canonical) ? canonical : null;
  }

  function ownerLabel(item, ownerType) {
    return ownerType === 'process'
      ? `${item.number || item.protocol || 'Processo'}${item.client ? ` · ${item.client}` : ''}`
      : item.name || 'Contato';
  }

  function updateOwnerOptions() {
    const type = byId('documentOwnerType')?.value || selectedOwner?.ownerType || 'contact';
    const select = byId('documentOwnerId');
    if (!select) return;
    const records = type === 'process' ? (store?.state?.processes || []) : (store?.state?.contacts || []);
    const previous = selectedOwner?.ownerType === type ? selectedOwner.ownerId : select.value;
    select.innerHTML = `<option value="">Selecione</option>${records.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(ownerLabel(item, type))}</option>`).join('')}`;
    if (previous && records.some(item => item.id === previous)) select.value = previous;
  }

  function syncDocumentState(payload) {
    if (Array.isArray(payload?.documents)) store.state.documents = payload.documents;
    if (payload?.settings && typeof payload.settings === 'object') store.state.settings = { ...store.state.settings, ...payload.settings };
    if (payload?.revision) store.revision = payload.revision;
  }

  async function responsePayload(response) {
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(payload.message || 'Não foi possível concluir a operação documental.'), { status: response.status });
    return payload;
  }

  function fileToBase64(file) {
    return file.arrayBuffer().then(buffer => {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      }
      return windowRef.btoa(binary);
    });
  }

  function formatDocumentSize(size) {
    const value = Number(size) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }

  function documentOwnerName(document) {
    const collection = document.ownerType === 'process' ? store.state.processes : store.state.contacts;
    const owner = (collection || []).find(item => item.id === document.ownerId);
    return owner ? ownerLabel(owner, document.ownerType) : 'Proprietário indisponível';
  }

  function canConvertDocumentToPdf(document) {
    const mime = String(document?.mime || '').split(';', 1)[0].toLowerCase();
    return mime === 'text/plain' || mime === 'text/markdown' || /\.(txt|md|markdown)$/i.test(String(document?.name || ''));
  }

  function closeIntelligencePanel() {
    if (intelligenceObjectUrl) windowRef.URL.revokeObjectURL(intelligenceObjectUrl);
    intelligenceObjectUrl = null;
    byId('documentIntelligencePanel')?.classList.add('hidden');
    const body = byId('documentIntelligenceBody');
    if (body) body.replaceChildren();
  }

  function openIntelligencePanel(document, title, meta) {
    const panel = byId('documentIntelligencePanel');
    const heading = byId('documentIntelligenceTitle');
    const metadata = byId('documentIntelligenceMeta');
    const body = byId('documentIntelligenceBody');
    if (!panel || !body) return null;
    if (intelligenceObjectUrl) windowRef.URL.revokeObjectURL(intelligenceObjectUrl);
    intelligenceObjectUrl = null;
    if (heading) heading.textContent = title;
    if (metadata) metadata.textContent = meta || `${document.name} · original preservado`;
    body.replaceChildren();
    body.setAttribute('aria-busy', 'true');
    const loading = documentRef.createElement('p');
    loading.className = 'document-intelligence-loading';
    loading.textContent = 'Preparando leitura segura…';
    body.append(loading);
    panel.classList.remove('hidden');
    panel.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    panel.focus?.({ preventScroll: true });
    return body;
  }

  async function responseError(response, fallback) {
    const payload = await response.json().catch(() => ({}));
    return new Error(payload.message || fallback);
  }

  function extractEventNumber(doc) {
    const name = String(doc?.name || doc?.originalName || '').trim();
    const leadingMatch = name.match(/^(\d{1,5})\s*[-_.]/);
    if (leadingMatch) return parseInt(leadingMatch[1], 10);
    const eventMatch = name.match(/(?:evento|ev\.?)\s*(\d{1,5})/i);
    if (eventMatch) return parseInt(eventMatch[1], 10);
    if (doc?.metadata?.event != null) return Number(doc.metadata.event);
    if (doc?.derivation?.index != null) return Number(doc.derivation.index);
    return 999999;
  }

  function getFilteredArchive() {
    let documents = (store.state.documents || []).filter(item => archiveFilter === 'deleted' ? Boolean(item.deletedAt) : !item.deletedAt);

    if (selectedOwner?.ownerId) {
      if (selectedOwner.ownerType === 'process') {
        const proc = (store.state.processes || []).find(p => String(p.id) === String(selectedOwner.ownerId));
        const procNum = String(proc?.number || proc?.protocol || '').trim();
        const procDigits = procNum.replace(/\D/g, '');
        documents = documents.filter(doc => {
          if (doc.ownerType === 'process' && String(doc.ownerId) === String(selectedOwner.ownerId)) return true;
          if (doc.processId && String(doc.processId) === String(selectedOwner.ownerId)) return true;
          const docProc = String(doc.process || doc.processNumber || '').trim();
          if (procNum && docProc === procNum) return true;
          if (procDigits && docProc.replace(/\D/g, '') === procDigits) return true;
          return false;
        });
        documents.sort((a, b) => {
          const evA = extractEventNumber(a);
          const evB = extractEventNumber(b);
          if (evA !== evB) return evA - evB;
          const dateA = a.documentDate || a.createdAt || '';
          const dateB = b.documentDate || b.createdAt || '';
          if (dateA !== dateB) return dateA.localeCompare(dateB);
          return String(a.name || '').localeCompare(String(b.name || ''));
        });
      } else if (selectedOwner.ownerType === 'contact') {
        documents = documents.filter(doc => {
          if (doc.ownerType === 'contact' && String(doc.ownerId) === String(selectedOwner.ownerId)) return true;
          if (doc.contactId && String(doc.contactId) === String(selectedOwner.ownerId)) return true;
          return false;
        });
      }
    }
    return documents;
  }

  function ownerFilterLabelFor() {
    if (!selectedOwner?.ownerId) return '';
    if (selectedOwner.ownerType === 'process') {
      const proc = (store.state.processes || []).find(p => String(p.id) === String(selectedOwner.ownerId));
      const procNum = String(proc?.number || proc?.protocol || '').trim();
      return `Processo ${procNum || proc?.id}`;
    }
    const contact = (store.state.contacts || []).find(c => String(c.id) === String(selectedOwner.ownerId));
    return `Contato ${contact?.name || selectedOwner.ownerId}`;
  }

  function renderArchivePagination(pagination) {
    const list = byId('documentArchiveList');
    if (!list) return false;
    let container = byId('documentArchivePagination');
    if (!container) {
      container = documentRef.createElement?.('div');
      if (!container) return false;
      container.id = 'documentArchivePagination';
      container.className = 'document-pagination-slot';
      list.parentElement?.appendChild(container);
    }
    container.innerHTML = renderArchivePaginationHtml({ pagination, escapeHtml });
    return true;
  }

  function renderArchivePaginationHtml({ pagination, escapeHtml: escape }) {
    const page = Math.max(1, Number(pagination?.page) || 1);
    const pageSize = Number(pagination?.pageSize) || 100;
    const total = Math.max(0, Number(pagination?.total) || 0);
    const totalPages = Math.max(1, Number(pagination?.totalPages) || 1);
    const totalLabel = total.toLocaleString('pt-BR');
    const firstDisabled = page <= 1 ? ' disabled' : '';
    const lastDisabled = page >= totalPages ? ' disabled' : '';
    const sizes = [25, 100, 500, 1000];
    return `<nav class="document-pagination" aria-label="Paginação de documentos">`
      + `<p class="document-pagination-status" aria-live="polite">Página ${page} de ${totalPages} · ${escape(totalLabel)} no filtro</p>`
      + `<div class="document-pagination-nav" role="group" aria-label="Navegar páginas">`
      + `<button type="button" class="v2-button is-secondary document-pagination-button" data-document-page="first"${firstDisabled} aria-label="Primeira página">Primeira</button>`
      + `<button type="button" class="v2-button is-secondary document-pagination-button" data-document-page="prev"${firstDisabled} aria-label="Página anterior">Anterior</button>`
      + `<button type="button" class="v2-button is-secondary document-pagination-button" data-document-page="next"${lastDisabled} aria-label="Próxima página">Próxima</button>`
      + `<button type="button" class="v2-button is-secondary document-pagination-button" data-document-page="last"${lastDisabled} aria-label="Última página">Última</button>`
      + `</div>`
      + `<div class="document-page-size" role="group" aria-label="Documentos por página"><span>Por página</span>`
      + sizes.map(size => `<button type="button" class="document-page-size-option${size === pageSize ? ' is-active' : ''}" data-document-page-size="${size}" aria-pressed="${size === pageSize}">${size}</button>`).join('')
      + `</div></nav>`;
  }

  async function handleArchivePaginationClick(event) {
    const sizeTarget = event.target.closest?.('[data-document-page-size]');
    if (sizeTarget) {
      const size = Number(sizeTarget.dataset.documentPageSize);
      if (!DOCUMENT_PAGE_SIZES.includes(size) || size === archivePageSize) return true;
      archivePageSize = size;
      archivePage = 1;
      renderArchive();
      queueMicrotask(() => {
        documentRef.querySelector?.(`#documentArchiveWorkspace [data-document-page-size="${size}"]`)?.focus({ preventScroll: true });
      });
      return true;
    }
    const pageTarget = event.target.closest?.('[data-document-page]');
    if (!pageTarget) return false;
    const pages = documentTotalPages(lastArchiveTotal, archivePageSize);
    const action = pageTarget.dataset.documentPage;
    let next = archivePage;
    if (action === 'first') next = 1;
    else if (action === 'prev') next = archivePage - 1;
    else if (action === 'next') next = archivePage + 1;
    else if (action === 'last') next = pages;
    else if (Number.isFinite(Number(action))) next = Math.trunc(Number(action));
    next = Math.max(1, Math.min(pages, next || 1));
    if (next === archivePage) return true;
    const direction = Math.sign(next - archivePage);
    archivePage = next;
    await transitionPageContent(documentRef, { v2: '#documentArchiveList' }, direction,
      () => renderArchive());
    focusPageControl(documentRef, '#documentArchiveWorkspace', 'data-document-page', action, direction > 0 ? 'prev' : 'next');
    return true;
  }

  function renderArchive({ resetPage = false } = {}) {
    if (!isV2()) return;
    updateOwnerOptions();
    const template = byId('documentNamingTemplate');
    if (template && documentRef.activeElement !== template) template.value = store.state.settings?.documentNamingTemplate || '';
    const updateNamePreview = () => {
      const preview = byId('documentNamingPreview');
      if (!preview) return;
      const examples = { cliente: 'Nome do cliente', tipo: 'Contrato', data: '2026-09-04', processo: 'Número do processo', tribunal: 'Tribunal', oab: 'Inscrição OAB' };
      preview.textContent = template?.value ? 'Exemplo: ' + template.value.replace(/\{(processo|cliente|tipo|data|tribunal|oab)\}/g, (_, key) => examples[key]) : 'O arquivo manterá seu nome original.';
    };
    if (template) template.oninput = updateNamePreview;
    updateNamePreview();

    if (resetPage) archivePage = 1;
    const documents = getFilteredArchive();
    const ownerFilterLabel = ownerFilterLabelFor();
    lastArchiveTotal = documents.length;
    const totalPages = documentTotalPages(documents.length, archivePageSize);
    if (archivePage > totalPages) archivePage = totalPages;
    if (archivePage < 1) archivePage = 1;
    const start = (archivePage - 1) * archivePageSize;
    const pageRecords = documents.slice(start, start + archivePageSize);
    const pagination = { page: archivePage, pageSize: archivePageSize, total: documents.length, totalPages };

    const list = byId('documentArchiveList');
    const status = byId('documentArchiveStatus');
    if (status) {
      const clearBtn = ownerFilterLabel ? ` <button type="button" class="button ghost text-xs" data-clear-owner-filter style="padding:2px 8px; font-size:11px; margin-left:8px;">Limpar filtro (${escapeHtml(ownerFilterLabel)})</button>` : '';
      const statusLabel = archiveFilter === 'deleted'
        ? 'na lixeira'
        : (documents.length === 1 ? 'ativo' : 'ativos');
      status.innerHTML = `<span>${plural(documents.length, 'documento', 'documentos')} ${statusLabel}${ownerFilterLabel ? ` · Filtrado por ${escapeHtml(ownerFilterLabel)} (ordem de eventos 0 a N)` : ''}</span>${clearBtn}`;
    }
    if (!list) return;
    const canDeleteDocument = doc => {
      const user = windowRef?.AtriumAuth?.currentUser || windowRef?.KellerAuth?.currentUser;
      if (!user) return false;
      const role = String(user.role || '').trim().toLowerCase();
      if (role === 'admin' || role === 'master_admin') return true;
      const perms = Array.isArray(user.permissions) ? user.permissions : [];
      if (perms.includes('office.manage') || perms.includes('documents.delete')) return true;
      if (doc?.scope === 'private') {
        const owner = String(doc.privateOwnerUserId || doc.ownerUserId || '').trim();
        const userIds = [user.id, user.userId, user.username].filter(Boolean).map(String);
        if (owner && userIds.includes(owner)) return true;
      }
      return false;
    };
    list.innerHTML = pageRecords.length ? pageRecords.map(document => {
      const evNum = extractEventNumber(document);
      const evBadge = evNum < 999999 ? `<span class="process-doc-event-badge" style="display:inline-block; margin-right:6px; font-size:11px; padding:2px 6px; border-radius:4px; background:var(--accent-soft, #eef2ff); color:var(--primary, #3730a3); font-weight:700;">Ev. ${String(evNum).padStart(3, '0')}</span>` : '';
      const isA1 = (document.metadata?.origin || '').includes('eproc') || (document.metadata?.tags || []).includes('a1-oficial');
      const a1Badge = isA1 ? `<span class="process-doc-a1-badge" style="display:inline-block; margin-right:6px; font-size:11px; padding:2px 6px; border-radius:4px; background:var(--success-soft, #ecfdf5); color:var(--success, #059669); font-weight:700;">Oficial A1</span>` : '';
      const allowDelete = canDeleteDocument(document);
      // Registro que voltou de uma cópia sem o arquivo: o que depende do conteúdo não é oferecido.
      const hasContent = !document.contentUnavailableAt;

      return `
      <article class="document-record${document.deletedAt ? ' is-deleted' : ''}" data-document-id="${escapeHtml(document.id)}" tabindex="-1">
        <div class="document-record-icon" aria-hidden="true">${iconSvg('documents')}</div>
        <div class="document-record-copy">
          <div style="display:flex; align-items:center; gap:4px; flex-wrap:wrap;">
            ${evBadge}
            ${a1Badge}
            <strong>${escapeHtml(document.name)}</strong>
          </div>
          <span>${escapeHtml(documentOwnerName(document))}</span>
          <small>${[document.documentType || 'Documento', document.documentDate ? formatDate(document.documentDate) : '', formatDocumentSize(document.size)].filter(Boolean).map(escapeHtml).join(' · ')}</small>
          ${document.metadata?.origin ? `<small>Origem: ${escapeHtml(document.metadata.origin)}</small>` : ''}
          ${document.metadata?.tags?.length ? `<div class="document-metadata-tags" aria-label="Tags">${document.metadata.tags.map(tag => `<span>${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
          ${document.metadata?.summary ? `<p class="document-metadata-summary">${escapeHtml(document.metadata.summary)}</p>` : ''}
          ${document.metadata?.relatedDocumentIds?.length ? `<small>${plural(document.metadata.relatedDocumentIds.length, 'documento relacionado', 'documentos relacionados')}</small>` : ''}
          ${hasContent ? '' : '<small class="document-unavailable-status">Arquivo indisponível. Envie o mesmo arquivo de novo para voltar a usar.</small>'}
          ${document.intelligence?.ocr ? `<small class="document-intelligence-status">Texto extraído sob supervisão · ${escapeHtml(String(document.intelligence.ocr.characterCount || 0))} caracteres</small>` : ''}
        </div>
        <div class="document-record-actions">
          ${document.deletedAt
            ? (allowDelete
              ? `<button class="button ghost" type="button" data-document-action="restore">Restaurar</button><button class="button danger" type="button" data-document-action="purge">Excluir definitivamente</button>`
              : '')
            : `${document.ownerId ? `<button class="button ghost" type="button" data-document-action="owner">Abrir ${document.ownerType === 'process' ? 'processo' : 'contato'}</button>` : ''}<button class="button ghost" type="button" data-document-action="assistant">Usar no Assistente</button><button class="button ghost" type="button" data-document-action="metadata">Organizar</button>${hasContent ? '<button class="button ghost" type="button" data-document-action="preview">Visualizar</button>' : ''}${hasContent || document.intelligence?.ocr ? `<button class="button ghost" type="button" data-document-action="${document.intelligence?.ocr ? 'read-ocr' : 'ocr'}">${document.intelligence?.ocr ? 'Ver extração' : 'Extrair texto'}</button>` : ''}${hasContent && canConvertDocumentToPdf(document) ? '<button class="button ghost" type="button" data-document-action="pdf">Gerar PDF</button>' : ''}${hasContent ? '<button class="button ghost" type="button" data-document-action="download">Baixar</button>' : ''}${allowDelete ? '<button class="button ghost" type="button" data-document-action="delete">Mover para lixeira</button>' : ''}`}
        </div>
      </article>`;
    }).join('')
      : `<div class="document-empty-state"><strong>${archiveFilter === 'deleted' ? 'A lixeira está vazia.' : 'Nenhum documento armazenado.'}</strong><span>${archiveFilter === 'deleted' ? 'Itens removidos de forma recuperável aparecerão aqui.' : (ownerFilterLabel ? 'Nenhum documento encontrado para este vínculo específico.' : 'Envie um arquivo e vincule a um cliente ou processo.')}</span>${ownerFilterLabel ? `<button type="button" class="button ghost text-xs" data-clear-owner-filter style="margin-top:8px;">Ver todos os documentos</button>` : ''}</div>`;
    renderArchivePagination(pagination);
  }

  const feature = {
    get initialized() {
      return initialized;
    },

    get canonicalTypes() {
      return [...DOCUMENT_TYPES];
    },

    resolveType(type) {
      return resolveDocumentType(type);
    },

    init() {
      if (initialized) return false;
      initialized = true;
      const open = options => onOpenGenerator ? onOpenGenerator(options) : feature.openGenerator(options);
      byId('quickDocGenButton')?.addEventListener('click', () => open());
      byId('btnOpenDocGenModal')?.addEventListener('click', () => open());
      byId('btnGenDocProcess')?.addEventListener('click', () => open({ type: 'contrato_honorarios' }));
      byId('btnGenDocContact')?.addEventListener('click', () => open({ type: 'procuracao' }));
      byId('btnGenDocPrestacao')?.addEventListener('click', () => open({ type: 'prestacao_contas_rpv' }));
      byId('docGenClose')?.addEventListener('click', () => feature.closeGenerator());
      byId('docGenCancel')?.addEventListener('click', () => feature.closeGenerator());
      byId('docGeneratorBackdrop')?.addEventListener('click', event => {
        if (event.target === byId('docGeneratorBackdrop')) feature.closeGenerator();
      });
      if (byId('docGeneratorBackdrop')) byId('docGeneratorBackdrop').onkeydown = event => feature.handleGeneratorKeydown(event);
      byId('docGenTypeSelect')?.addEventListener('change', () => feature.updatePreview());
      byId('docGenContactSelect')?.addEventListener('change', () => feature.updatePreview());
      byId('docGenProcessSelect')?.addEventListener('change', () => feature.updatePreview());
      byId('docGenCopyButton')?.addEventListener('click', () => feature.copyToClipboard());
      byId('docGenDownloadButton')?.addEventListener('click', () => feature.download());
      byId('documentOwnerType')?.addEventListener('change', () => { selectedOwner = null; archivePage = 1; updateOwnerOptions(); renderArchive(); });
      byId('documentOwnerId')?.addEventListener('change', () => {
        const ownerType = byId('documentOwnerType')?.value || 'process';
        const ownerId = byId('documentOwnerId')?.value;
        selectedOwner = ownerId ? { ownerType, ownerId } : null;
        archivePage = 1;
        renderArchive();
      });
      byId('documentUploadForm')?.addEventListener('submit', event => feature.uploadDocument(event));
      byId('documentNamingSave')?.addEventListener('click', () => feature.saveNamingTemplate());
      byId('documentIntelligenceClose')?.addEventListener('click', closeIntelligencePanel);
      byId('documentArchiveWorkspace')?.addEventListener('click', event => {
        if (event.target.closest?.('[data-document-page-size], [data-document-page]')) {
          void handleArchivePaginationClick(event);
          return;
        }
        if (event.target.closest('[data-clear-owner-filter]')) {
          selectedOwner = null;
          const select = byId('documentOwnerId');
          if (select) select.value = '';
          renderArchive({ resetPage: true });
          return;
        }
        const filter = event.target.closest('[data-document-filter]');
        if (filter) return feature.setArchiveFilter(filter.dataset.documentFilter);
        const action = event.target.closest('[data-document-action]');
        const record = action?.closest('[data-document-id]');
        if (action && record) feature.handleArchiveAction(record.dataset.documentId, action.dataset.documentAction);
      });
      const dateInput = byId('documentDateInput');
      if (dateInput && !dateInput.value) dateInput.value = getIsoDate();
      return true;
    },

    render() {
      const grid = byId('documentsTemplateGrid');
      if (!grid) return false;
      grid.innerHTML = isV2() && renderV2Catalog
        ? renderV2Catalog({ catalog: DOCUMENT_CATALOG, escapeHtml })
        : DOCUMENT_CATALOG.map(template => `
        <div class="prompt-card">
          <div class="prompt-card-header">
            <span class="prompt-category-badge">${escapeHtml(template.category)}</span>
            <span class="status-chip connected">Modelo Oficial</span>
          </div>
          <h4>${escapeHtml(template.title)}</h4>
          <p>${escapeHtml(template.description)}</p>
          <div class="prompt-card-actions">
            <button class="button gold btn-full" data-generate-doc-type="${escapeHtml(template.id)}">
              ${iconSvg('documents')}Preencher e Gerar Minuta
            </button>
          </div>
        </div>
      `).join('');

      grid.querySelectorAll('[data-generate-doc-type]').forEach(button => {
        button.addEventListener('click', () => {
          if (onOpenGenerator) onOpenGenerator({ type: button.dataset.generateDocType });
          else feature.openGenerator({ type: button.dataset.generateDocType });
        });
      });
      renderArchive();
      return true;
    },

    setArchiveFilter(filter) {
      archiveFilter = filter === 'deleted' ? 'deleted' : 'active';
      byId('documentArchiveWorkspace')?.querySelectorAll('[data-document-filter]').forEach(button => {
        const active = button.dataset.documentFilter === archiveFilter;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      renderArchive({ resetPage: true });
    },

    get archivePage() { return archivePage; },
    get archivePageSize() { return archivePageSize; },
    get archivePagination() {
      return {
        page: archivePage,
        pageSize: archivePageSize,
        total: lastArchiveTotal,
        totalPages: documentTotalPages(lastArchiveTotal, archivePageSize)
      };
    },

    setArchivePageSize(value) {
      const size = Number(value);
      if (!DOCUMENT_PAGE_SIZES.includes(size) || size === archivePageSize) return archivePageSize;
      archivePageSize = size;
      archivePage = 1;
      renderArchive();
      return archivePageSize;
    },

    setArchivePage(value) {
      const pages = documentTotalPages(lastArchiveTotal, archivePageSize);
      let next = archivePage;
      if (value === 'first') next = 1;
      else if (value === 'prev') next = archivePage - 1;
      else if (value === 'next') next = archivePage + 1;
      else if (value === 'last') next = pages;
      else if (Number.isFinite(Number(value))) next = Math.trunc(Number(value));
      archivePage = Math.max(1, Math.min(pages, next || 1));
      renderArchive();
      return archivePage;
    },

    openOwnerDocuments(ownerType, ownerId) {
      selectedOwner = { ownerType, ownerId };
      archivePage = 1;
      const type = byId('documentOwnerType');
      if (type) type.value = ownerType === 'process' ? 'process' : 'contact';
      updateOwnerOptions();
      byId('documentArchiveWorkspace')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
      return true;
    },

    focusDocument(id) {
      feature.setArchiveFilter('active');
      const filtered = getFilteredArchive();
      const index = filtered.findIndex(item => String(item.id) === String(id));
      if (index >= 0) {
        archivePage = Math.floor(index / archivePageSize) + 1;
        renderArchive();
      }
      const records = [...(byId('documentArchiveList')?.querySelectorAll('[data-document-id]') || [])];
      records.forEach(record => record.classList.remove('is-search-match'));
      const record = records.find(item => item.dataset.documentId === String(id));
      if (!record) return false;
      record.classList.add('is-search-match');
      record.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      record.focus?.({ preventScroll: true });
      return true;
    },

    async uploadDocument(event) {
      event?.preventDefault?.();
      if (!secureFetch) return false;
      const file = byId('documentFileInput')?.files?.[0];
      const ownerType = byId('documentOwnerType')?.value;
      const ownerId = byId('documentOwnerId')?.value;
      if (!file || !ownerId) {
        showToast('Selecione o proprietário e o arquivo.', 'error');
        return false;
      }
      const button = byId('documentUploadButton');
      if (button) button.disabled = true;
      try {
        const payload = await responsePayload(await secureFetch('/api/documents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            revision: store.revision,
            ownerType,
            ownerId,
            originalName: file.name,
            mime: file.type || 'application/octet-stream',
            documentType: byId('documentTypeInput')?.value || '',
            documentDate: byId('documentDateInput')?.value || getIsoDate(),
            contentBase64: await fileToBase64(file)
          })
        }));
        syncDocumentState(payload);
        byId('documentUploadForm')?.reset();
        byId('documentOwnerType').value = ownerType;
        selectedOwner = { ownerType, ownerId };
        byId('documentDateInput').value = getIsoDate();
        renderArchive();
        showToast('Documento adicionado ao acervo seguro.', 'success');
        return true;
      } catch (error) {
        showToast(error.message, 'error');
        return false;
      } finally {
        if (button) button.disabled = false;
      }
    },

    async saveNamingTemplate() {
      if (!secureFetch) return false;
      try {
        const payload = await responsePayload(await secureFetch('/api/documents/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ revision: store.revision, template: byId('documentNamingTemplate')?.value || '' })
        }));
        syncDocumentState(payload);
        showToast('Padrão de nomes documentais salvo.', 'success');
        return true;
      } catch (error) {
        showToast(error.message, 'error');
        return false;
      }
    },

    async handleArchiveAction(id, action) {
      const document = (store.state.documents || []).find(item => item.id === id);
      if (!document) return false;
      if (action === 'assistant') return onOpenAssistant?.(document) ?? false;
      if (action === 'owner') return document.ownerId ? (onOpenOwner?.(document.ownerType, document.ownerId) ?? false) : false;
      if (!secureFetch) return false;
      if (action === 'metadata') return feature.openDocumentMetadata(document);
      if (action === 'preview') return feature.showDocumentPreview(document);
      if (action === 'read-ocr') return feature.showExtractedText(document);
      if (action === 'ocr') return feature.extractDocumentText(document);
      if (action === 'pdf') return feature.convertDocumentToPdf(document);
      if (action === 'download') {
        try {
          const response = await secureFetch(`/api/documents/${encodeURIComponent(id)}/content`, { headers: { Accept: 'application/octet-stream' } });
          if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || 'Falha ao baixar documento.');
          const url = windowRef.URL.createObjectURL(await response.blob());
          const anchor = documentRef.createElement('a');
          anchor.href = url;
          anchor.download = document.name;
          anchor.click();
          windowRef.URL.revokeObjectURL(url);
          return true;
        } catch (error) {
          showToast(error.message, 'error');
          return false;
        }
      }
      if (action === 'purge' && !confirmAction(`Excluir permanentemente “${document.name}”? Esta ação não pode ser desfeita.`)) return false;
      try {
        const endpoint = action === 'delete' ? 'delete' : action === 'restore' ? 'restore' : '';
        const response = await secureFetch(endpoint ? `/api/documents/${encodeURIComponent(id)}/${endpoint}` : `/api/documents/${encodeURIComponent(id)}`, {
          method: endpoint ? 'POST' : 'DELETE',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ revision: store.revision, confirm: action === 'purge' })
        });
        if (response.status === 403) {
          const denied = await response.json().catch(() => ({}));
          showToast(denied.message || 'Seu perfil não tem permissão para excluir ou restaurar documentos.', 'error');
          return false;
        }
        const payload = await responsePayload(response);
        syncDocumentState(payload);
        renderArchive();
        showToast(action === 'restore' ? 'Documento restaurado.' : action === 'purge' ? 'Documento excluído permanentemente.' : 'Documento movido para a lixeira.', 'success');
        return true;
      } catch (error) {
        showToast(error.message, 'error');
        return false;
      }
    },

    openDocumentMetadata(document) {
      const body = openIntelligencePanel(document, 'Organização documental', `${document.name} · metadados revisados por ação humana`);
      if (!body) return false;
      const metadata = document.metadata || {};
      const related = (store.state.documents || []).filter(item => item && !item.deletedAt && item.id !== document.id
        && item.ownerType === document.ownerType && item.ownerId === document.ownerId);
      const entityLines = (metadata.entities || []).map(entity => [entity.type || 'other', entity.label || '', entity.identifier || ''].join(' | ')).join('\n');
      body.innerHTML = `<form class="document-metadata-form" id="documentMetadataForm">
        <div class="document-metadata-grid">
          <label><span>Tipo documental</span><input name="documentType" maxlength="100" value="${escapeHtml(document.documentType || '')}" placeholder="Ex: contrato, sentença, laudo"></label>
          <label><span>Origem</span><input name="origin" maxlength="120" value="${escapeHtml(metadata.origin || '')}" placeholder="Ex: upload local, cliente, tribunal"></label>
        </div>
        <label><span>Tags</span><input name="tags" maxlength="600" value="${escapeHtml((metadata.tags || []).join(', '))}" placeholder="Separe por vírgulas"></label>
        <label><span>Resumo revisado</span><textarea name="summary" maxlength="1200" rows="4" placeholder="Síntese conferida por uma pessoa">${escapeHtml(metadata.summary || '')}</textarea></label>
        <label><span>Contexto jurídico</span><textarea name="context" maxlength="1500" rows="4" placeholder="Finalidade, fase ou observações úteis">${escapeHtml(metadata.context || '')}</textarea></label>
        <label><span>Entidades</span><textarea name="entities" maxlength="2600" rows="4" placeholder="Uma por linha: tipo | nome | identificador">${escapeHtml(entityLines)}</textarea><small>Tipos aceitos: person, organization, process, court, law, other.</small></label>
        <label><span>Documentos relacionados do mesmo proprietário</span><select name="relatedDocumentIds" multiple size="${Math.max(2, Math.min(5, related.length || 2))}">${related.map(item => `<option value="${escapeHtml(item.id)}" ${(metadata.relatedDocumentIds || []).includes(item.id) ? 'selected' : ''}>${escapeHtml(item.name || 'Documento sem nome')}</option>`).join('')}</select><small>Use Ctrl/Cmd para selecionar mais de um. Relações externas a este proprietário são rejeitadas pelo servidor.</small></label>
        <div class="document-metadata-form-actions"><button type="button" class="button ghost" data-document-metadata-cancel>Cancelar</button><button type="submit" class="button gold">Salvar metadados</button></div>
      </form>`;
      body.setAttribute('aria-busy', 'false');
      const form = body.querySelector('#documentMetadataForm');
      form?.querySelector('[data-document-metadata-cancel]')?.addEventListener('click', closeIntelligencePanel);
      form?.addEventListener('submit', event => feature.saveDocumentMetadata(event, document));
      form?.querySelector('[name="documentType"]')?.focus();
      return true;
    },

    async saveDocumentMetadata(event, document) {
      event?.preventDefault?.();
      const form = event?.currentTarget;
      if (!form || !secureFetch) return false;
      const submit = form.querySelector('button[type="submit"]');
      if (submit) submit.disabled = true;
      const entities = String(form.elements.entities?.value || '').split(/\r?\n/).map(line => {
        const [type, label, identifier] = line.split('|').map(value => value.trim());
        return { type, label, identifier };
      }).filter(entity => entity.label);
      const relatedDocumentIds = [...(form.elements.relatedDocumentIds?.selectedOptions || [])].map(option => option.value);
      try {
        const payload = await responsePayload(await secureFetch(`/api/documents/${encodeURIComponent(document.id)}/metadata`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ revision: store.revision, metadata: {
            documentType: form.elements.documentType?.value || '',
            origin: form.elements.origin?.value || '',
            tags: form.elements.tags?.value || '',
            summary: form.elements.summary?.value || '',
            context: form.elements.context?.value || '',
            entities,
            relatedDocumentIds,
            classificationStatus: 'reviewed'
          } })
        }));
        syncDocumentState(payload);
        renderArchive();
        closeIntelligencePanel();
        showToast('Metadados documentais revisados e salvos.', 'success');
        return true;
      } catch (error) {
        showToast(error.message, 'error');
        return false;
      } finally {
        if (submit?.isConnected) submit.disabled = false;
      }
    },

    async showDocumentPreview(document) {
      const body = openIntelligencePanel(document, 'Visualização segura', `${document.name} · conteúdo derivado apenas para leitura`);
      if (!body) return false;
      try {
        const response = await secureFetch(`/api/documents/${encodeURIComponent(document.id)}/preview`, { headers: { Accept: 'text/plain,image/png,image/jpeg,image/webp' } });
        if (!response.ok) throw await responseError(response, 'Não foi possível gerar a visualização segura deste arquivo.');
        body.replaceChildren();
        const contentType = String(response.headers.get('content-type') || '').toLowerCase();
        if (contentType.startsWith('image/')) {
          const buffer = await response.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          const chunkSize = 0x8000;
          let binary = '';
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
          }
          const image = documentRef.createElement('img');
          image.src = `data:${contentType.split(';')[0] || 'image/png'};base64,${windowRef.btoa(binary)}`;
          image.alt = `Visualização segura de ${document.name}`;
          image.style.maxWidth = '100%';
          image.style.height = 'auto';
          image.style.display = 'block';
          image.style.borderRadius = '8px';
          image.style.boxShadow = '0 4px 12px rgba(0,0,0,0.15)';
          body.append(image);
          const actions = documentRef.createElement('div');
          actions.className = 'document-preview-actions';
          actions.style.marginTop = '1rem';
          actions.style.display = 'flex';
          actions.style.gap = '0.5rem';
          const downloadBtn = documentRef.createElement('button');
          downloadBtn.type = 'button';
          downloadBtn.className = 'button ghost';
          downloadBtn.textContent = 'Baixar arquivo original';
          downloadBtn.addEventListener('click', () => feature.handleArchiveAction(document.id, 'download'));
          actions.append(downloadBtn);
          body.append(actions);
        } else {
          const text = documentRef.createElement('pre');
          text.textContent = await response.text();
          body.append(text);
        }
        body.setAttribute('aria-busy', 'false');
        return true;
      } catch (error) {
        if (body?.isConnected) {
          body.replaceChildren();
          const errBox = documentRef.createElement('div');
          errBox.className = 'empty-state document-preview-fallback';
          const msg = documentRef.createElement('p');
          msg.textContent = error.message;
          errBox.append(msg);
          const actions = documentRef.createElement('div');
          actions.style.marginTop = '0.75rem';
          actions.style.display = 'flex';
          actions.style.gap = '0.5rem';
          const downloadBtn = documentRef.createElement('button');
          downloadBtn.type = 'button';
          downloadBtn.className = 'button primary';
          downloadBtn.textContent = 'Baixar arquivo original';
          downloadBtn.addEventListener('click', () => feature.handleArchiveAction(document.id, 'download'));
          actions.append(downloadBtn);
          errBox.append(actions);
          body.append(errBox);
          body.setAttribute('aria-busy', 'false');
        } else {
          closeIntelligencePanel();
        }
        showToast(error.message, 'error');
        return false;
      }
    },

    async showExtractedText(document) {
      const body = openIntelligencePanel(document, 'Texto extraído', `${document.name} · ${document.intelligence?.ocr?.engine || 'motor local'} · revisão humana obrigatória`);
      if (!body) return false;
      try {
        const response = await secureFetch(`/api/documents/${encodeURIComponent(document.id)}/ocr`, { headers: { Accept: 'text/plain' } });
        if (!response.ok) throw await responseError(response, 'Não foi possível abrir o texto extraído.');
        const text = documentRef.createElement('pre');
        text.textContent = await response.text();
        body.replaceChildren(text);
        body.setAttribute('aria-busy', 'false');
        return true;
      } catch (error) {
        closeIntelligencePanel();
        showToast(error.message, 'error');
        return false;
      }
    },

    async extractDocumentText(document) {
      const action = byId('documentArchiveList')?.querySelector(`[data-document-id="${windowRef.CSS?.escape ? windowRef.CSS.escape(document.id) : document.id}"] [data-document-action="ocr"]`);
      if (action) action.disabled = true;
      try {
        const payload = await responsePayload(await secureFetch(`/api/documents/${encodeURIComponent(document.id)}/ocr`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ revision: store.revision })
        }));
        syncDocumentState(payload);
        renderArchive();
        const updated = (store.state.documents || []).find(item => item.id === document.id);
        showToast('Texto extraído localmente. Revise o resultado antes de usar.', 'success');
        return feature.showExtractedText(updated || document);
      } catch (error) {
        showToast(error.message, 'error');
        return false;
      } finally {
        if (action?.isConnected) action.disabled = false;
      }
    },

    async convertDocumentToPdf(document) {
      const action = byId('documentArchiveList')?.querySelector(`[data-document-id="${windowRef.CSS?.escape ? windowRef.CSS.escape(document.id) : document.id}"] [data-document-action="pdf"]`);
      if (action) action.disabled = true;
      try {
        const payload = await responsePayload(await secureFetch(`/api/documents/${encodeURIComponent(document.id)}/pdf`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ revision: store.revision })
        }));
        syncDocumentState(payload);
        renderArchive();
        showToast('PDF derivado criado sem substituir o documento original.', 'success');
        return true;
      } catch (error) {
        showToast(error.message, 'error');
        return false;
      } finally {
        if (action?.isConnected) action.disabled = false;
      }
    },

    openGenerator(options = {}) {
      const { contactId = null, processId = null } = options || {};
      const requestedType = options?.type === undefined || options?.type === null || String(options.type).trim() === ''
        ? 'procuracao'
        : options.type;
      const type = resolveDocumentType(requestedType);
      if (!type) {
        showToast('Tipo de documento não reconhecido. Selecione um modelo válido.', 'error');
        return false;
      }
      const contacts = store.state.contacts || [];
      const processes = store.state.processes || [];
      const contactSelect = byId('docGenContactSelect');
      const processSelect = byId('docGenProcessSelect');
      const typeSelect = byId('docGenTypeSelect');

      if (contactSelect) {
        contactSelect.innerHTML = `<option value="">Selecione o contato</option>${contacts.map(contact => `<option value="${escapeHtml(contact.id)}">${escapeHtml(contact.name)} (${escapeHtml(contact.document || 'sem doc')})</option>`).join('')}`;
        if (contactId && contacts.some(contact => contact.id === contactId)) contactSelect.value = contactId;
        else contactSelect.value = '';
      }

      if (processSelect) {
        processSelect.innerHTML = `<option value="">Geral / Sem processo</option>${processes.map(process => `<option value="${escapeHtml(process.id)}">${escapeHtml(process.number || process.protocol || 'Processo')} · ${escapeHtml(process.client)}</option>`).join('')}`;
        if (processId && processes.some(process => process.id === processId)) processSelect.value = processId;
      }

      if (typeSelect) {
        typeSelect.value = type;
        if (typeSelect.value !== type) {
          showToast('Tipo de documento não disponível no seletor.', 'error');
          return false;
        }
      }

      if (!feature.updatePreview()) return false;
      if (isV2()) {
        lastFocusedElement = documentRef.activeElement;
        previousBodyOverflow = documentRef.body.style.overflow;
        byId('appShell')?.setAttribute('inert', '');
      }
      byId('docGeneratorBackdrop').classList.remove('hidden');
      if (isV2()) {
        documentRef.body.style.overflow = 'hidden';
        queueMicrotask(() => byId('docGenTypeSelect')?.focus());
      }
      return true;
    },

    closeGenerator() {
      const backdrop = byId('docGeneratorBackdrop');
      const wasOpen = backdrop && !backdrop.classList.contains('hidden');
      backdrop?.classList.add('hidden');
      if (isV2()) {
        byId('appShell')?.removeAttribute('inert');
        documentRef.body.style.overflow = previousBodyOverflow;
        if (wasOpen && lastFocusedElement?.isConnected) lastFocusedElement.focus?.();
      }
    },

    handleGeneratorKeydown(event) {
      if (!isV2() || byId('docGeneratorBackdrop')?.classList.contains('hidden')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        feature.closeGenerator();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = byId('docGeneratorBackdrop')?.querySelector('.doc-generator-modal');
      const focusable = [...(dialog?.querySelectorAll('button:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])') || [])]
        .filter(element => element.getClientRects().length > 0);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && documentRef.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && documentRef.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },

    updatePreview() {
      const type = resolveDocumentType(byId('docGenTypeSelect')?.value);
      if (!type) {
        const previewArea = byId('docGenPreviewText');
        if (previewArea) previewArea.value = '';
        showNotice('');
        showToast('Tipo de documento não reconhecido. Selecione um modelo válido.', 'error');
        return false;
      }
      const contactId = byId('docGenContactSelect')?.value;
      const processId = byId('docGenProcessSelect')?.value;
      const contact = store.state.contacts.find(item => item.id === contactId);
      const process = store.state.processes.find(item => item.id === processId);

      if (type === 'contrato_honorarios' && process?.feeType) {
        if (!CONTRACT_FEE_TYPES.includes(contractFeeType(process))) {
          const previewArea = byId('docGenPreviewText');
          if (previewArea) previewArea.value = '';
          showNotice('');
          showToast('O tipo de honorários do processo não é válido. Revise os dados antes de gerar o contrato.', 'error');
          return false;
        }
      }

      const text = DOCUMENT_GENERATORS[type](contact, process);
      const previewArea = byId('docGenPreviewText');
      if (previewArea) previewArea.value = text;
      showNotice(DOCUMENT_NOTICES[type]?.(process) ?? '');
      const typeContext = byId('docGenContextType');
      const contactContext = byId('docGenContextContact');
      const processContext = byId('docGenContextProcess');
      if (typeContext) typeContext.textContent = byId('docGenTypeSelect')?.selectedOptions?.[0]?.textContent || 'Documento';
      if (contactContext) contactContext.textContent = byId('docGenContactSelect')?.selectedOptions?.[0]?.textContent || 'Sem contato selecionado';
      if (processContext) processContext.textContent = byId('docGenProcessSelect')?.selectedOptions?.[0]?.textContent || 'Geral / Sem processo';
      return true;
    },

    async copyToClipboard() {
      const area = byId('docGenPreviewText');
      const text = area.value;
      try {
        await navigatorRef.clipboard.writeText(text);
        showToast('Minuta copiada para a área de transferência!', 'success');
      } catch {
        area.select();
        documentRef.execCommand('copy');
        showToast('Minuta copiada!', 'success');
      }
    },

    clearSessionState() {
      selectedOwner = null;
      archiveFilter = 'active';
      archivePage = 1;
      lastArchiveTotal = 0;
    },

    download() {
      const type = byId('docGenTypeSelect').value;
      const text = byId('docGenPreviewText').value;
      const filename = `${type}-${getIsoDate()}.md`;
      const blob = new windowRef.Blob([text], { type: 'text/markdown;charset=utf-8' });
      const url = windowRef.URL.createObjectURL(blob);
      const anchor = documentRef.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      windowRef.URL.revokeObjectURL(url);
      showToast(`Arquivo ${filename} baixado com sucesso.`, 'success');
    }
  };

  return feature;
}
import { iconSvg } from '../views/ui-v2/icons.js?v=3.5.0';
import { transitionPageContent, focusPageControl } from '../views/ui-v2/page-transition.js?v=3.5.0';
import { expectedFees, explainedByPercentage, hasNoFees, isUnsettledFee, percentageCounts, requisitionGross, successFees } from '../core/plan-access.js?v=3.6.1-r42c.1';
import { keepAmountsTogether, mixedFeeParts, percent, reais } from '../core/mixed-fees.js?v=3.6.1-r42f.2';
const plural = (count, singular, pluralForm) => `${count} ${Number(count) === 1 ? singular : pluralForm}`;
