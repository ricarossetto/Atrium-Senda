/**
 * Oculta senhas, chaves e códigos escritos em textos do escritório, antes de indexar para a busca.
 * Só o valor é trocado; o resto do texto continua localizável.
 *
 * As regras vão da mais explícita ("senha: x") à mais solta ("senha x"). Quanto menos o texto diz
 * que ali há uma senha, mais o próprio valor precisa parecer uma.
 *
 * O texto pode ser hostil e roda na linha que atende todos os escritórios, então o custo precisa crescer
 * junto com o tamanho. Por isso nenhuma expressão procura até o fim da linha a partir de cada posição: aspas,
 * pontuação do fim da palavra e espaços antes do valor são percorridos uma vez só.
 */
import { normalizeBounded } from './bounded-normalize.mjs';

const HIDDEN = '[oculto]';
// Fim do valor sem aspas: fim da linha, pontuação seguida de espaço ou traço e barra entre espaços.
const VALUE_END = String.raw`[,;.)\]|](?=[\s.,;)\]]|$)|\s[-–—|·/](?=\s|$)`;
const CONNECTIVE = String.raw`\s(?:e|ou|para|por|com|sem|no|na|do|da|de|em|ao|que|and|or|for)(?=\s)`;
// Senha escolhida por gente pode ser uma frase, então o valor vai até o fim, ainda que leve junto
// alguma palavra a mais. Chave gerada por sistema vem em blocos: uma palavra de ligação a encerra.
const HUMAN_LABELS = String.raw`passwords?|senhas?|passphrase|credential|(?<![\p{L}\d_])pins?`;
const SYSTEM_LABELS = String.raw`api[_\s-]?key|chaves?(?:[ \t]+d[ae])?[ \t]+api|secret|token|csrf|totp`;
const SYSTEM_END = `${VALUE_END}|${CONNECTIVE}`;

/**
 * Serviços e acessos que costumam vir colados em "senha", sem preposição: "Senha eproc", "PIN certificado A3".
 * Outra palavra ali ("senha bancária", "senha pessoal") é assunto do texto, não o dono da senha.
 */
const KNOWN_PLACE = [
  String.raw`e-?proc|pje|projudi|e-?saj|saj|seeu|pdpj|jus\.br|(?:trf|trt|tre|tj|jf)-?(?:\d{1,2}|[a-z]{2})|tst|stj|stf|cnj|oab|escavador|jusbrasil|atrium`,
  String.raw`(?:meu[ \t]+)?inss|(?:conta[ \t]+|sou[ \t]+)?gov(?:\.?br)?|e-?cac|receita(?:[ \t]+federal)?|caixa|serasa|detran`,
  String.raw`gmail|google|outlook|hotmail|yahoo|icloud|apple|microsoft|office(?:[ \t]?365)?|e-?mail|webmail`,
  'whatsapp|instagram|facebook|linkedin|dropbox|onedrive|drive|zoom|teams',
  String.raw`acesso|login|usu[aá]rio|portal|site|sistema|painel|app|aplicativo|servidor|rede|wi-?fi|roteador|vpn|computador|notebook|celular|cofre|certificado(?:[ \t]+digital)?|token|a[13]|admin(?:istrador)?|master`
].join('|');
/** Um acesso ou alguns juntos: "Meu INSS", "INSS e gov.br", "eproc/PJe", "eproc, PJe e INSS". */
const KNOWN_PLACES = String.raw`(?:${KNOWN_PLACE})(?:(?:[ \t]*[/+&][ \t]*|,[ \t]+|[ \t]+(?:(?:e|ou)[ \t]+)?)(?:${KNOWN_PLACE})){0,4}`;

/** De quem ou de onde é a senha: "do portal", "de acesso ao Meu INSS", "(gov.br)", "eproc". O tamanho é limitado. */
const PREPOSITION = String.raw`(?:d[eao]s?|n[ao]s?|a[os]{0,2}|para|em|for)`;
const DRAWN_ARROW = '[\\u2192\\u21d2\\u2794\\u279c\\u27a1]';
/** Traço com espaço de um lado, ">>" entre espaços ou a seta desenhada. "Esqueci a senha → …" descreve um passo, como o traço. */
const DASH = String.raw`[ \t]{1,3}[-–—][ \t]{0,3}|[ \t]{0,3}[-–—][ \t]{1,3}|[ \t]{1,3}>{2,3}[ \t]{1,3}|[ \t]{0,3}${DRAWN_ARROW}[ \t]{0,3}`;
/** "a seguinte", "o seguinte", "as seguintes", "esta": anunciam o valor que vem depois, com dois pontos ou traço. */
const FOLLOWING = String.raw`(?:(?:[ao]s?[ \t]{1,3})?seguintes?|est[ae]s?|ess[ae]s?)(?=[ \t]*[:=]|${DASH})`;
/** Em "a seguinte pardal", sem sinal nenhum, só "seguinte" anuncia: "senha é esta coisa" é uma frase comum. */
const FOLLOWING_BARE = String.raw`(?:[ao]s?[ \t]{1,3})?seguintes?(?=\s)`;
/**
 * Em "senha é: …" e "senhas são: …", o verbo liga a senha ao valor. Não é o nome do lugar. Fora "é", o verbo só liga
 * quando o valor é anunciado: "senha será bloqueada" é frase.
 */
const LINK_VERB = String.raw`(?:é|e\u0301|eh|(?:são|será|serão|ficou)(?=[ \t]*[:=]|[ \t]{1,3}(?:${FOLLOWING}|${FOLLOWING_BARE})))`;
const WORD = String.raw`[\p{L}\d][\p{L}\d._/-]{0,40}`;
const NAME_WORD = String.raw`(?!${PREPOSITION}[ \t]|${LINK_VERB}(?![\p{L}\p{M}\d._/-]))${WORD}`;
/**
 * Marca ou número de um item de lista: "- ", "-> ", "▪ ", "1. ", "1 - ", "a) ", "II - ", "(2) ", "[2] ", "{2} ", "#2 ",
 * "3º ". Seta, "=", ">", "+", "~" e "#" só são marca com espaço depois: "+abc" pode ser a senha.
 */
const TYPED_ARROW = '(?:-{1,3}|={1,2})>';
const ARROW = String.raw`(?:${TYPED_ARROW}|>{2,3}|${DRAWN_ARROW}|[\u2023\u203a»\u25b6\u25b8\u25ba\u27a4])`;
const BULLET = String.raw`(?:${ARROW}(?=[ \t])|[=>+~#](?=[ \t])|[-*•–—·\u25aa\u25ab\u25a0\u25a1\u25cf\u25cb\u25c6\u25c7\u25e6\u2043\u2605\u2606\u2713\u2714])`;
const ITEM_NUMBER = String.raw`(?:(?:\d{1,2}|[a-z]|[ivx]{2,4})(?:[.):]|[ \t]{0,3}[-–—])|\((?:\d{1,2}|[a-z]|[ivx]{2,4})\)|\[(?:\d{1,2}|[a-z]|[ivx]{2,4}|[ ])\]|\{(?:\d{1,2}|[a-z]|[ivx]{2,4})\}|#\d{1,2}[.):]?|\d{1,2}[ºª°][.)]?)`;
/** Começo de item em uma lista de senhas: "- eproc: ", "1. ", "gov.br ". */
const LIST_ITEM = String.raw`[ \t]*(?:${BULLET}[ \t]*)?(?:(?<number>${ITEM_NUMBER})[ \t]+)?(?:(?<place>${KNOWN_PLACE})(?![\p{L}\d])(?<assign>[ \t]*[:=]|[ \t]+(?:[-–—>]|${ARROW})(?=\s))?[ \t]*)?`;
/** Há um valor a partir daqui, ainda não ocultado: nem ele, nem o item inteiro que começa aqui. */
const valueStart = end => String.raw`(?=[^\n])(?!\s*(?:(?:${FOLLOWING}|${FOLLOWING_BARE})\s*)?(?:[:=]\s*)?(?:${BULLET}\s+)?(?:${ITEM_NUMBER}[ \t]+)?\[oculto\]|${LIST_ITEM}\[oculto\](?:[ \t]*(?:[\n,;.|/·–—-]|$)|${end}|(?<=[:=>–—-][ \t]{0,8}\[oculto\])))(?!${end})`;
const QUALIFIER = 'atual|nova|antiga|dele|dela|mestra|inicial|padrão|provisória|temporária';
const NOTE = String.raw`[ \t]{0,3}\([^()\n]{1,40}\)`;
const PLACE = String.raw`(?:[ \t]+(?:${QUALIFIER}))?`
  + String.raw`(?<name>[ \t]+(?:${KNOWN_PLACES})(?=[ \t]*[-–—:=(]|[ \t]+${LINK_VERB}[ \t:=])|(?:[ \t]+${NAME_WORD}){1,3})?`
  + String.raw`(?:${NOTE})?(?:(?:[ \t]+${PREPOSITION}(?:[ \t]+${WORD}){1,4}){1,3}(?:${NOTE})?)?`;
// Depois de número, dois pontos e dois dígitos são hora: "senha no fórum às 14:30".
const ASSIGN = String.raw`(?:(?<!\d)[:=]|[:=](?!\d\d(?!\w))|${TYPED_ARROW})(?!//)`;
const IS = String.raw`(?:[ \t]{1,3}${LINK_VERB}){1,2}(?:[ \t]{1,3}(?<following>${FOLLOWING}))?`;
/** Todos os espaços de uma vez, sem devolver nenhum: tentar com um a menos releria o trecho inteiro a cada vez. */
const ALL_SPACES = String.raw`(?=(?<spaces>\s*))\k<spaces>`;
/** O mesmo depois da marca de lista: a cada espaço devolvido, o que vem depois seria relido inteiro. */
const ALL_BLANKS = String.raw`[ \t]+(?![ \t])`;
/** O valor na linha de baixo, com no máximo uma linha em branco no meio. */
const NEXT_LINE = String.raw`(?:[ \t]*(?![ \t])\r?\n){1,2}[ \t]*(?![ \t])`;
/** "Senhas →" e "Senha -" no fim da linha, com o valor embaixo. Sem espaço antes, o traço pode ser de palavra partida. */
const DASH_THEN_LINE = String.raw`(?:[ \t]{1,3}(?:[-–—]|>{2,3})|[ \t]{0,3}${DRAWN_ARROW})${NEXT_LINE}`;
/**
 * `label` encontra o rótulo antes de um valor, e `item`, a marca de lista entre os dois ("Senha:" e, na linha de
 * baixo, "- Abc123" ou "1. Abc123"). Sem aspas, `rest` diz até onde o valor vai.
 */
const rule = (label, end, isSecret) => ({
  label: new RegExp(`(?:${label})${valueStart(end)}`, 'giu'),
  item: new RegExp(String.raw`(?:${BULLET}${ALL_BLANKS}(?:${ITEM_NUMBER}${ALL_BLANKS})?|(?<=\n[ \t]{0,8})${ITEM_NUMBER}${ALL_BLANKS})${valueStart(end)}`, 'iuy'),
  rest: new RegExp(String.raw`(?:(?!${end})[^\n])+`, 'iuy'),
  isSecret
});
const direct = (labels, end, isSecret) => rule(String.raw`(?:${labels})["']?\s*[:=]${ALL_SPACES}`, end, isSecret);
const placed = (labels, end, isSecret) => rule(String.raw`(?:${labels})${PLACE}(?:${IS})?[ \t]{0,3}${ASSIGN}${ALL_SPACES}`, end, isSecret);
const loose = (labels, link, end, isSecret) => rule(`(?:${labels})${PLACE}(?:${link})`, end, isSecret);

const PLACE_NAME = new RegExp(`^${KNOWN_PLACES}$`, 'iu');
/** O número que vem depois destas palavras é de recurso, documento ou contato, e não senha. */
const REFERENCE_NAME = /^(?:a?resp|are|re|r?hc|r?ms|ad[ipc]|adpf|ag(?:int|rg)?|edcl|rcl|lei|decreto|arts?|artigos?|temas?|súmulas?|processos?|autos|protocolos?|oab(?:\/[a-z]{2})?|nb|cpf|cnpj|cep|rg|matrícula|telefones?|fone|tel|ramal|validade|válid[ao]|vencimento|vence|expira)\.?$/iu;

/** Começo de linha ou de trecho, com ou sem "a", "nova", "minha" antes do rótulo. */
const SEGMENT_START = /(?:^[-–—*]?|[\n,;.:()[\]|·•]|\s[-–—])[ \t]*(?:(?:as?|minhas?|suas?|novas?|atua(?:l|is))[ \t]+){0,2}$/iu;
/** Pedido de quem escreve: "favor", "por gentileza,", "peço que", "queira". */
const REQUEST = String.raw`(?<!\p{L})(?:(?:favor|gentileza|obséquio)[ \t]*[,:]?|(?:peço|pedimos)[ \t]+(?:que|para)|queiram?)`;
/** Lembrete: "lembrar de", "não esquecer de", "gostaria de". */
const REMINDER = String.raw`(?<!\p{L})(?:lembr(?:ar|e|em)(?:-se|-me)?|não[ \t]+(?:se[ \t]+)?(?:esque(?:cer|ça|çam)|deix(?:ar|e|em))(?:-se)?|gostaria)[ \t]+de`;
/** Começo de frase ou de item de lista. */
const SENTENCE_START = String.raw`(?:^|[\n.;:!?)\]•·]|(?:^|\s)[-–—*])[ \t]*`;
/** "a senha", "as novas senhas", "aqui a sua senha": o que pode vir entre o verbo e o rótulo. */
const BEFORE_LABEL = String.raw`(?:[ \t]+(?:abaixo|aqui|também))?(?:[ \t]+(?:[ao]s?|minhas?|suas?|novas?|todas)){0,2}[ \t]+$`;
/**
 * "Seguem as senhas: …", "Pode anotar a senha INSS: …", "Estas são as senhas: …": a frase entrega a senha. Em "dever de
 * guardar as senhas: …", "não são as senhas: …" e "o alvo são as senhas: …", ela é o assunto.
 */
const DELIVERY_START = new RegExp(`(?:^|[^\\p{L}\\d])(?:${[
  'segu(?:e|em)', 'eis', 'encaminho', 'envio', 'mando', 'informo', 'repasso', 'anot(?:e|ei)', 'abaixo',
  String.raw`(?<!(?<![\p{L}\d])(?:de|sem|ao|por)[ \t]+)anotar`,
  `(?<=${REMINDER}[ \\t]+)anotar`, `(?<=${REQUEST}[ \\t]+)guard(?:e|em|ar)`, `(?<=${SENTENCE_START})guarde`,
  String.raw`(?<=(?:^|[\n,.;:(]|(?<!(?:não|nem)[ \t]+)(?:est|ess|el)[ae]s|aqui|a[ií]|abaixo)[ \t]*)(?:são|estão)(?=[ \t]+as)`
].join('|')})${BEFORE_LABEL}`, 'iu');
/**
 * "Guardar a senha INSS: …", no começo da frase ou depois de "pode" ou "lembrar de". Só vale com o nome do acesso: sem
 * ele, "guardar as senhas: …" pode ser o dever de guarda.
 */
const KEEP_START = new RegExp(String.raw`(?<=(?:${SENTENCE_START}|,[ \t]*|(?<!\p{L})(?:podem?|vou|vamos|preciso)[ \t]+|${REMINDER}[ \t]+))guard(?:e|em|ar)${BEFORE_LABEL}`, 'iu');
/** "CPF 000.000.000-00 senha gov.br: …": antes da senha vem quem acessa. */
const LOGIN_START = new RegExp([
  String.raw`(?:cpf|cnpj|login|usu[aá]rio|user)[ \t]*:?[ \t]*(?=\S*[\d@._])\S{3,40}`, String.raw`(?:login|usu[aá]rio|user|e-?mail)[ \t]*:[ \t]*\S{3,40}`,
  String.raw`\d{3}\.\d{3}\.\d{3}-\d\d`, String.raw`\d\d\.\d{3}\.\d{3}/\d{4}-\d\d`, String.raw`[\w.+-]{1,64}@[\w.-]{3,64}`
].map(part => String.raw`(?:^|[^\p{L}\d])${part}[ \t]+(?:e[ \t]+)?$`).join('|'), 'iu');
/** O rótulo abre uma anotação de acesso. No meio de outra frase, "senha" costuma ser o assunto. */
const opensEntry = before => SEGMENT_START.test(before) || DELIVERY_START.test(before) || LOGIN_START.test(before);
/** "Tema: senha INSS: …" anuncia um assunto, e não um acesso. */
const SUBJECT_START = /(?:tema|assunto|tese|ementa|objeto|pedido|falta)[ \t]*:[ \t]*$/iu;
const COMMON_START = /^(?:(?:a|o|as|os|um|uma|de|do|da|em|no|na|por|para|com|sem|que|quem|não|sempre|só|apenas|muito|mais|igual|diferente|mesm[ao]|sua|pessoal|individual|particular|secreta|sigilosa|única|fraca|forte|longa|curta|nova|antiga|atual|padrão|correta|incorreta|válida|inválida|necessária|desnecessária|obrigatória|opcional|provisória|temporária|intransferível)|[\p{L}-]{2,}(?:ad|id)[ao]s?|[\p{L}-]{2,}[aei]r)(?=[\s.,;:)]|$)/iu;
/** Providência do escritório escrita depois de "senha": "ligar para…", "reunião com…", "cliente não lembra". */
const ACTION_START = /^(?:ligar|enviar|reenviar|encaminhar|pedir|solicitar|redefinir|trocar|alterar|recuperar|resetar|gerar|cadastrar|recadastrar|atualizar|verificar|conferir|confirmar|informar|orientar|avisar|aguardar|acessar|falar|buscar|criar|obter|consultar|marcar|agendar|providenciar|retornar|contatar|contactar|combinar|perguntar|anotar|cobrar|aguardando|precisa|favor|falta|reunião|audiência|perícia|consulta|atendimento|prazo|pendente|pendência|urgente|vencida|expirada|bloqueada|esquecida|perdida|cliente(?=\s+(?:não|vai|deve|precisa|pediu|esqueceu|perdeu|ficou|irá|quer)\s))(?=[\s.,;:)]|$)/iu;
/** Palavra de ligação ou pessoa que mostra que a frase é mesmo uma providência: "buscar cavalo azul" pode ser a senha. */
const ACTION_LINK = /\s(?:para|pra|com|ao|à)\s|\s(?:clientes?|advogad[oa]s?|perit[oa]s?|testemunhas?)(?![\p{L}])|^cliente\s/iu;

/** E-mail, endereço, hora, mês, ordinal, valor, ano, medida, sigla de tribunal, lei e recurso misturam letra e número sem ser senha. */
const UF = 'a[clmp]|ba|ce|df|es|go|m[agst]|p[abeir]|r[jnors]|s[cep]|to';
const PLAIN_REFERENCE = new RegExp([
  String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:https?:|www\.).*`,
  String.raw`\d{1,2}h(?:\d{2})?(?:min)?|\d+[ªº°].*|R\$.*|(?:19|20)\d\d|\d+(?:x|kg|km|gb|mb|min|hs?|dias?|anos?)`,
  String.raw`(?:trf|tj|tre|trt|stj|jf)[a-z]{0,2}-?\d{1,2}|(?:jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]{0,7}[/.-](?:\d\d)?\d\d`,
  String.raw`(?:(?:a?resp|are|re|r?hc|r?ms|ad[ipc]|adpf|rcl|art|tema|súmula)\.?-?)?\d[\d.]*(?:-\d{1,2})?/(?:${UF}|st[fjm]|ts[et]|tnu|cnj|trf\d|tj[a-z]{2})`,
  String.raw`(?:a?resp|r?hc|adpf|rcl|art|tema|súmula)\.?-?\d[\d.]*|(?:cdc|cpc|cpp|cp|cc|cf|clt|ctn|eca|lgpd|lc|ec|mp|in)/\d{2,4}`
].map(part => `^(?:${part})$`).join('|'), 'iu');
const PROCESS_NUMBER = /^\d{7}-?\d{2}\.?\d{4}\.?\d\.?\d{2}\.?\d{4}$/;
const DATE = /^\d{1,2}([/.-])\d{1,2}\1(?:\d{2}|\d{4})$/;
const withoutEnd = (word, characters) => {
  let end = word.length;
  while (end > 0 && characters.includes(word[end - 1])) end -= 1;
  return word.slice(0, end);
};
const withoutEdges = word => withoutEnd(word.replace(/^["'“‘([]+/u, ''), `"'”’)].,;:`);
const words = value => value.trim().split(/\s+/);
/** Letra e número juntos, sem ser uma referência conhecida. */
const isMixed = word => word.length >= 4 && /\p{L}/u.test(word) && /\d/.test(word) && !PLAIN_REFERENCE.test(word);

/** Palavra que sozinha já parece senha: letras com número ou símbolo, ou de quatro a oito algarismos. */
function isCredential(word) {
  const clean = withoutEdges(word);
  if (PLAIN_REFERENCE.test(clean)) return false;
  return /^\d{4,8}$/.test(clean) || (clean.length >= 5 && /\p{L}/u.test(clean) && /[\d@#$%&*!?+=^~<>]/.test(withoutEnd(clean, '!?')));
}

const startsWithCredential = value => isCredential(words(value)[0]) || isMixed(withoutEdges(words(value)[0]));
/** Frase que diz o que fazer, sem nenhuma palavra com cara de senha. Oito algarismos depois de "para" são telefone. */
function isInstruction(value) {
  const text = normalizeBounded(value, 'NFC');
  if (!ACTION_START.test(text) || !ACTION_LINK.test(text)) return false;
  return !words(text.replace(/(\s(?:para|telefone|fone|tel\.?))\s+\d{8}(?!\S)/giu, '$1')).some(word => isCredential(word) || isMixed(withoutEdges(word)));
}
/** Palavra de uso comum, situação ("urgente", "vencida") ou providência. */
function isCommon(value) {
  const text = normalizeBounded(value, 'NFC');
  return COMMON_START.test(text) || isInstruction(text) || (words(text).length === 1 && ACTION_START.test(text));
}

/** Letra com número ou símbolo no meio, ou só números: palavra comum não é escrita assim. */
function looksGenerated(value) {
  const [first] = words(value);
  return /\d/.test(first) || /[^\p{L}\p{M}\s.,;:()"'“”-]/u.test(first);
}

/** O valor é só um número de processo ou uma data, sem nada com cara de senha depois. */
function isOnly(pattern, value) {
  const [first, ...rest] = words(value);
  return pattern.test(withoutEdges(first)) && !rest.some(isCredential);
}

/** "REsp 1633785/SP", "Súmula 479", "validade 12/03/2027": o valor é uma citação ou um dado do cadastro. */
const isCitation = value => REFERENCE_NAME.test(withoutEdges(words(value)[0])) && !words(value).some(word => /\p{L}/u.test(word) && isCredential(word));

/** "Senha eproc: …" no começo do trecho nomeia o acesso. Em "Falta senha INSS: …", o que segue é a frase. */
const isAccessName = (name, before) => PLACE_NAME.test(name.trim()) && (opensEntry(before) || KEEP_START.test(before)) && !SUBJECT_START.test(before);
const isReferenceName = name => words(name).some(word => REFERENCE_NAME.test(word));
/**
 * O que se anota depois de uma senha de números: outro número, parênteses ou a situação dela, no singular
 * ("4821 atualizada hoje"). Uma quantidade vem seguida de plural: "1234 clientes lesados", "4821 atualizadas".
 */
const NUMBER_NOTE = /^(?:\d{1,8}(?=\s|$)\s*)*(?:$|\(|(?:ok|certo|atual|hoje|ontem|funciona|funcionou|funcionando|vence|desde|(?:atualizad|alterad|trocad|cadastrad|confirmad|conferid|testad|criad|gerad|redefinid|renovad|nov|antig|provisóri|temporári|válid|corret|vencid|expirad|bloquead|(?:in)?ativ)[ao])(?![\p{L}\d]))/iu;
/** "1234 (mil) ações", "1234 (mil duzentos e trinta e quatro)": o número por extenso mostra que é quantidade. */
const SPELLED_NUMBER = /^\((?=[^()]*(?<!\p{L})mil(?:h(?:ão|ões))?(?!\p{L}))(?:(?:e|h?um|uma|dois|duas|três|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|quatorze|catorze|quinze|dez[ea]sseis|dez[ea]ssete|dezoito|dez[ea]nove|vinte|(?:tri|quare|cinque|sesse|sete|oite|nove)nta|cem|cento|(?:duz|trez|quatroc|quinh|seisc|setec|oitoc|novec)ent[ao]s|mil|milhão|milhões)(?:\s+|(?=[)]|$)))+(?:\)|$)/iu;
/**
 * "1234 atualizado pelo IPCA", "1234 atualizado até 2024", "1234 atualizada até a data do pagamento": valor com correção
 * monetária. "Atualizada até dezembro" é a senha.
 */
const CORRECTED_AMOUNT = /(?<![\p{L}\d])(?:ipca(?:-?e)?|inpc|igpm?|igp-m|selic|cdi|tr|juros|correção|monet[aá]ri[ao]s?|monetariamente|índices?|poupança|contadoria|tabela|reais|atualizado\s+até\s+(?:\p{L}+\s+(?:de\s+)?)?\d[\d/.-]*|atualizad[ao]\s+até\s+(?:\p{L}+\s+){0,5}?(?:pagamento|quitação|liquidação|ajuizamento|citação|depósito|cálculo|sentença|acórdão|trânsito))(?![\p{L}\d])/iu;
/** "1234 atualizado até hoje", "até ontem", "até esta data": no masculino, é o valor. PIN também é masculino, e fica de fora. */
const CORRECTED_UNTIL = /^atualizado\s+até\s+(?:hoje|(?:ante)?ontem|agora|aqui|(?:a|est[ae]|ess[ae]|aquela)\s+(?:presente\s+)?data|(?:o|est[ae]|ess[ae])\s+(?:efetivo|presente|momento|mês|dia|semana|ano))(?![\p{L}\d])/iu;
/** "1234/5678" e "1234-5678" são duas senhas; "1234/2020" é número com o ano. */
const NUMBER_PAIR = /^\d{4,8}[/-](?!(?:19|20)\d\d$)\d{4,8}$/;
const isNumberPair = word => NUMBER_PAIR.test(withoutEdges(word));
/** "Senhas emitidas: 1000-1500", "distribuição de senhas: 1000-1500": senhas de fila, e o par é um intervalo. */
const TICKET_NAME = /^(?:emitid|distribuíd|retirad|chamad|atendid)[ao]s?(?!\p{L})/iu;
const TICKET_START = /(?<!\p{L})(?:distribuição|emissão|retirada|entrega|chamada|quantidade|número|total|fila|faixa|intervalo|limite|sequência)[ \t]+d[ae]s?[ \t]+$/iu;
/** "Senhas disponíveis", "senhas do dia" e "lista de senhas" servem às duas coisas: só o intervalo redondo é de fila. */
const MAYBE_TICKET_NAME = /^disponíve(?:l|is)(?!\p{L})/iu;
const MAYBE_TICKET_PLACE = /^senhas[ \t]+(?:d[eo]|para)[ \t]+(?:o[ \t]+)?(?:dia|hoje|atendimento)(?!\p{L})/iu;
const MAYBE_TICKET_START = /(?<!\p{L})(?:lista|listagem|relação|controle|painel)[ \t]+d[ae]s?[ \t]+$/iu;
/** "1000-1500", "1-80", "1001-1500": começa e termina em dezena cheia, em ordem. "1234-5678" pode ser um par de senhas. */
function isRoundRange(value) {
  const [, from, to] = /^(\d{1,6})[-–/](\d{1,6})$/.exec(withoutEdges(words(value)[0])) || [];
  return Boolean(from) && Number(from) < Number(to) && Number(from) % 10 <= 1 && Number(to) % 10 === 0;
}
/**
 * O que se anota depois do intervalo de fila: "no balcão", "por dia", "distribuídas", "(manhã)", outro intervalo. Outra
 * palavra pode ser a senha: "1000-1500 rubro".
 */
const RANGE_NOTE = new RegExp(String.raw`^(?:$|[^\p{L}\d]|(?:${PREPOSITION}|por|com|sem|até|às?|e|ou)[ \t]|(?:\p{L}{2,}íd[ao]s|hoje|ontem|amanhã|manhã|tarde|noite|diári[ao]s?|senhas?|fichas?|vagas?|pessoas|clientes|disponíve(?:l|is)|preferencia(?:l|is)|prioritári[ao]s?|normais|comuns|gera(?:l|is)|atendimentos?|guichês?|balcão|turnos?)(?!\p{L}))`, 'iu');
function isPlainRange(value) {
  if (!isRoundRange(value)) return false;
  const [, ...rest] = words(value.split(LIST_SEPARATOR)[0]);
  if (rest.some(isNumberPair)) return rest.every(word => isRoundRange(word) || /^(?:e|a|ou)$/iu.test(word));
  const note = normalizeBounded(rest.join(' '), 'NFC');
  return RANGE_NOTE.test(note) || COMMON_START.test(note);
}
/** "certa" quando a frase fala de senhas de fila; "possível" quando também pode ser uma lista de senhas de acesso. */
function ticketKind({ label, name, before }) {
  if (!PLURAL_LABEL.test(label)) return '';
  const [place, start, whole] = [(name || '').trim(), before, label].map(text => normalizeBounded(text, 'NFC'));
  if (TICKET_NAME.test(place) || TICKET_START.test(start)) return 'certa';
  return MAYBE_TICKET_NAME.test(place) || MAYBE_TICKET_PLACE.test(whole) || MAYBE_TICKET_START.test(start) ? 'possível' : '';
}
function isTicketRange(details, value) {
  const kind = ticketKind(details);
  return kind === 'certa' || (kind === 'possível' && isPlainRange(value));
}
/** Um par de números não é quantia: "1234-5678 atualizado até hoje" é senha. */
const isNumberNote = (note, label = '', isPair = false) => NUMBER_NOTE.test(note) && !SPELLED_NUMBER.test(note) && !CORRECTED_AMOUNT.test(note)
  && (isPair || /^pin/iu.test(label) || !CORRECTED_UNTIL.test(note));
/** Depois de outra palavra, ou no meio de uma frase, o próprio valor precisa parecer senha: "1234 clientes" não parece. */
function isNamedCredential(details, value) {
  const { name, label } = details;
  const [first] = words(value);
  if (!startsWithCredential(value) && (!isNumberPair(first) || isTicketRange(details, value))) return false;
  return /\p{L}/u.test(first) || (!isReferenceName(name) && isNumberNote(value.trim().slice(first.length).trim(), label, isNumberPair(first)));
}
/** Em chave e token, "validade" e "protocolo" anunciam outro dado. */
const isNamedKey = (details, value) => looksGenerated(value) && (!isReferenceName(details.name || '') || isNamedCredential(details, value));
/** Valor escrito depois do nome do acesso, com ou sem cara de senha. */
const isAccessValue = (value, { name, before }) => isAccessName(name, before) && !isOnly(DATE, value) && !isCitation(value);
/** Usuário e senha juntos: "Login/Senha: maria / abc123". */
const LOGIN = 'logins?|usu[aá]rios?|user(?:name)?s?|e-?mails?|cpf|acessos?';
const AND = String.raw`[ \t]{0,2}(?:[/+&|]|(?<=[ \t])e(?=[ \t]))[ \t]{0,2}`;
const PLURAL_LABEL = new RegExp(String.raw`^(?:(?:${LOGIN})${AND})?(?:senha|password|pin)s(?![\p{L}\d_])`, 'iu');
/** "A regra da senha é a seguinte: …": o que se anuncia é a regra, e não a senha. */
const TOPIC_START = /(?<![\p{L}\d])(?:d[ae]s?|n[ao]s?|às?|por|com|sobre|quanto)[ \t]+(?:as?[ \t]+)?$/iu;
/**
 * "Ação sobre senhas: fraude…": o plural no meio da frase é assunto, a não ser que o valor pareça senha. O singular
 * só é assunto quando a frase anuncia outra coisa. "Informo que as senhas são as seguintes: …" anuncia as senhas.
 */
const isSubject = ({ label, name, following, before }) => (following
  ? TOPIC_START.test(before)
  : PLURAL_LABEL.test(label) && !opensEntry(before) && !(name && isAccessName(name, before)));
/** "Vencimento da senha: 12/03/2027". */
const EXPIRY = /(?:validade|vencimento|expiração|troca|alteração|renovação|data)\s+d[ao]s?\s+$/iu;

const HAS_IS = new RegExp(`${IS}\\s`, 'iu');
/** Em "senha é esta: …", o valor é o que vem depois do anúncio, e outra regra cuida dele. */
const ANNOUNCES = new RegExp(`^(?:${FOLLOWING}|${FOLLOWING_BARE})`, 'iu');
const LINK = String.raw`(?:[ \t]{1,3}${LINK_VERB}){1,2}[ \t]{1,3}`;
/** "Senha é a seguinte - …", "senha é a seguinte …" e o valor na linha de baixo. */
const announced = (words, link, end, isSecret) => rule(String.raw`(?:${HUMAN_LABELS})${PLACE}${LINK}(?<following>${words})(?:${link})`, end, isSecret);
/** "A senha é a seguinte questão", "prova", "barreira": o que completa a frase, e não a senha. */
const ANNOUNCED_NOUN = /^(?:quest(?:ão|ões)|provas?|barreiras?|etapas?|fases?|passos?|perguntas?|respostas?|dúvidas?|regras?|teses?|formas?|informaç(?:ão|ões)|exigências?|condiç(?:ão|ões)|situaç(?:ão|ões)|medidas?|providências?|garantias?|camadas?|proteç(?:ão|ões)|falhas?|partes?|linhas?|ordem|ordens|hipóteses?|observaç(?:ão|ões)|orientaç(?:ão|ões)|recomendaç(?:ão|ões)|explicaç(?:ão|ões)|raz(?:ão|ões)|causas?|controvérsias?|alegaç(?:ão|ões)|conclus(?:ão|ões)|decis(?:ão|ões)|tarefas?|aç(?:ão|ões)|obrigaç(?:ão|ões)|opç(?:ão|ões)|alternativas?|características?|funç(?:ão|ões)|finalidades?|políticas?|vulnerabilidades?|fraudes?|condutas?|cláusulas?|definiç(?:ão|ões)|redaç(?:ão|ões)|mensagem|mensagens|pontos?|problemas?|motivos?|procedimentos?|requisitos?|critérios?|fundamentos?|argumentos?|teor|modos?|formatos?|itens|item|assuntos?|temas?|fatos?|conceitos?)$/iu;
/** Uma palavra só, que não completa a frase: "a seguinte pardal". */
const isSingleSecret = value => words(value).length === 1 && /[\p{L}\d]/u.test(value) && !isCommon(value) && !ANNOUNCED_NOUN.test(normalizeBounded(withoutEdges(value.trim()), 'NFC'));

/** Depois de traço ou seta: "Senha - abcd", "Senha Gmail → abcd". */
const isDashed = (value, details) => (!details.name
  ? looksGenerated(value) || (SEGMENT_START.test(details.before) && !isCommon(value))
  : isNamedCredential(details, value) || (isAccessValue(value, details) && !isCommon(value)));

const RULES = [
  direct(HUMAN_LABELS, VALUE_END, value => !isInstruction(value)),
  direct(SYSTEM_LABELS, SYSTEM_END, value => !isOnly(DATE, value)),
  placed(HUMAN_LABELS, VALUE_END, (value, details) => (!details.name
    ? !isInstruction(value)
    : isNamedCredential(details, value) || (isAccessValue(value, details) && !isInstruction(value)))),
  placed(SYSTEM_LABELS, SYSTEM_END, (value, details) => !isOnly(DATE, value) && (!details.name || isNamedKey(details, value))),
  // "Senha - abcd" e "senha é abcd" também aparecem em frases comuns ("a senha é obrigatória",
  // "redefinir senha - ligar para o cliente"). A primeira palavra do valor decide.
  loose(HUMAN_LABELS, DASH, VALUE_END, isDashed),
  // Na linha de baixo pode começar outro assunto: fora do começo da linha, só vale o valor com cara de senha.
  loose(HUMAN_LABELS, DASH_THEN_LINE, VALUE_END, (value, details) => isDashed(value, details) && (SEGMENT_START.test(details.before) || startsWithCredential(value))),
  loose(HUMAN_LABELS, `${IS}[ \\t]{1,3}`, SYSTEM_END, (value, details) => !details.following && (!details.name
    ? !ANNOUNCES.test(value) && (looksGenerated(value) || !isCommon(value))
    : isNamedCredential(details, value) || (isAccessValue(value, details) && !isCommon(value)))),
  announced(FOLLOWING, `(?:${DASH})(?:${NEXT_LINE})?`, VALUE_END, value => !isInstruction(value)),
  // Sem sinal nenhum, só uma palavra: "a senha é a seguinte etapa do processo" é frase.
  announced(FOLLOWING_BARE, String.raw`[ \t]{1,3}|${NEXT_LINE}`, VALUE_END, isSingleSecret),
  // Na linha de baixo pode começar outro assunto: "2024 foi…" não é senha.
  announced(FOLLOWING_BARE, String.raw`[ \t]{1,3}|${NEXT_LINE}`, SYSTEM_END, (value, { label }) => (label.includes('\n') ? startsWithCredential(value) : looksGenerated(value))),
  loose(SYSTEM_LABELS, `${DASH}|${IS}[ \\t]{1,3}`, SYSTEM_END, (value, details) => !isOnly(DATE, value) && isNamedKey(details, value)),
  // "Senha é a mesma do eproc: abc123": o valor vem depois de uma frase, e só números exigem o "é".
  rule(String.raw`(?:${HUMAN_LABELS})(?![\p{L}\d_])[^\n:=;,]{1,80}${ASSIGN}[ \t]{0,3}`, SYSTEM_END,
    (value, { label }) => startsWithCredential(value) && (/\p{L}/u.test(words(value)[0]) || HAS_IS.test(label)))
];

/** Várias senhas ou o par de usuário e senha: "Senhas: …, …" e "Login/Senha: maria / abc123". */
const PAIR = String.raw`(?:${LOGIN})${AND}(?:senha|password|pin)s?|(?:senha|password|pin)s?${AND}(?:${LOGIN})(?!\p{L})`;
const LIST = new RegExp(String.raw`(?<label>(?<![\p{L}\d_])(?:(?<pair>${PAIR})|(?:senha|password|pin)s)${PLACE}(?:(?:${IS})?(?:[ \t]{0,3}(?<assign>${ASSIGN})\s{0,3}|(?<heading>${DASH_THEN_LINE})|${DASH})|${LINK}(?:(?<dashed>${FOLLOWING}(?:${DASH}))|(?<bare>${FOLLOWING_BARE}))${NEXT_LINE}))(?<value>[^\n]+)`, 'giu');
const ANY_LABEL = new RegExp(`${HUMAN_LABELS}|${SYSTEM_LABELS}`, 'iu');
const LIST_SEPARATOR = /([,;.](?=\s|$)|\s[-–—|·/](?=\s|$))/u;

/**
 * Procura o fechamento das aspas abertas em uma posição: devolve onde o trecho termina, ou 0. As aspas do mesmo
 * tipo dentro de um trecho sem fechamento também não fecham, então o trecho só é lido uma vez.
 */
function quoteReader(text) {
  const unclosedUntil = { '"': 0, "'": 0, '“': 0 };
  return start => {
    const open = text[start];
    if (!Object.hasOwn(unclosedUntil, open) || start < unclosedUntil[open]) return 0;
    const close = open === '“' ? '”' : open;
    let end = start + 1;
    while (end < text.length && text[end] !== '\n' && text[end] !== close) end += close === open && text[end] === '\\' && text[end + 1] !== '\n' ? 2 : 1;
    if (text[end] === close) return end + 1;
    unclosedUntil[open] = end;
    return 0;
  };
}

function hideQuoted(text) {
  const closing = quoteReader(text);
  let result = '';
  let kept = 0;
  for (const { index } of text.matchAll(/["'“]/g)) {
    const end = index < kept ? 0 : closing(index);
    if (!end) continue;
    result += text.slice(kept, index) + HIDDEN;
    kept = end;
  }
  return result + text.slice(kept);
}

/** Só espaços ou só a marca de lista ("Senha:" e, embaixo, "-"): não há valor para ocultar. */
const MARKER_ONLY = new RegExp(`^(?:${ARROW}|[-–—*•·=+>~#])?$`, 'u');
const hideText = text => text.replace(/\S(?:[^\n]*\S)?/u, HIDDEN);

const LIST_LINE = new RegExp(`^(?<label>${LIST_ITEM})(?<value>[^\n]*)$`, 'iu');
/** "(51) 99999-8888": o número entre parênteses é o DDD, e não o de um item. */
const AREA_PHONE = /\(\d{2}\)[ \t]{0,3}9?\d{4}-?\d{4}(?!\d)/;
/** "51 99999-8888", "4004-0001", "99999.8888", "+5551999998888": sem parênteses, só mostra que a linha traz um telefone. */
const PHONE_NUMBER = /(?<!\d)(?:9?\d{4}[-.]\d{4}|\d{10,13})(?!\d)/;
const PHONE_WORD = /(?<![\p{L}\d])(?:telefones?|fones?|tel|celular(?:es)?|cel|whats(?:app)?|zap|ramal|fax)(?![\p{L}\d])/iu;
const isPhoneText = text => AREA_PHONE.test(text) || PHONE_WORD.test(text);
/** Linha que anota um telefone, com ou sem DDD, traço ou a palavra "fone": não encerra a lista de senhas. */
const notesPhone = text => AREA_PHONE.test(text) || PHONE_NUMBER.test(text) || (PHONE_WORD.test(text) && /\d{4}/.test(text));
const ALL_PHONES = new RegExp(AREA_PHONE, 'g');
const ALL_PHONE_WORDS = new RegExp(PHONE_WORD, 'giu');

/** "1234-5678" também é telefone: na lista, só conta sozinho, com a situação dele ou depois do nome do acesso. */
function isPairEntry(part) {
  const value = LIST_LINE.exec(part).groups.value.trim();
  const [first, ...rest] = words(value);
  return isNumberPair(first) && (rest.every(word => word === 'e' || isNumberPair(word)) || isNumberNote(value.slice(first.length).trim(), '', true));
}

/** Os `certain` primeiros trechos são senha; os outros precisam parecer uma. `isRange`: o par de números do trecho é intervalo. */
function hideList(value, certain, isRange = () => false) {
  let isAfterPhone = false;
  return hideQuoted(value).split(LIST_SEPARATOR).map((part, index) => {
    if (index % 2 || MARKER_ONLY.test(part.trim())) return part;
    // "fone 4004-0001 / 4004-0002": o segundo número ainda é telefone.
    const isPhone = isPhoneText(part) || (isAfterPhone && words(part).every(isNumberPair));
    isAfterPhone = false;
    if (part.includes(HIDDEN)) return part;
    if (index / 2 < certain || words(part).some(isCredential) || (!isPhone && isPairEntry(part) && !isRange(part))) return hideText(part);
    isAfterPhone = isPhone;
    return part;
  }).join('');
}

/**
 * A linha tem telefone com DDD e nenhuma senha: sem o telefone, não sobra nada, ou sobra texto sem nome de acesso com
 * sinal, sem número de item e sem palavra com cara de senha ("Osvaldo (51) 99999-8888").
 */
function isPhoneLine(line) {
  if (!AREA_PHONE.test(line)) return false;
  const { number, assign, value } = LIST_LINE.exec(line.replace(ALL_PHONES, ' ')).groups;
  return !/[\p{L}\d]/u.test(value.replace(ALL_PHONE_WORDS, '')) || (!number && !assign && !words(value).some(isCredential));
}

/** "Balcão", "Manhã" ou "Preferencial" embaixo de "Senhas do dia: 1000-1500": as palavras aceitas na linha do intervalo. */
const isRangeNoteLine = line => words(line).length === 1 && /^\s*\p{L}/u.test(line) && RANGE_NOTE.test(normalizeBounded(line.trim(), 'NFC'));

/** `null` quando a linha já não é da lista. `isHeading`: o rótulo ficou sozinho na linha dele. `underRange`: embaixo do intervalo de fila. */
function hideListLine(line, isHeading, underRange = false) {
  if (!line.trim() || ANY_LABEL.test(line)) return null;
  if (underRange && isRangeNoteLine(line)) return line;
  if (isPhoneLine(line)) return line;
  // O telefone é anotação da lista: a linha dele não a encerra, ainda que não haja o que ocultar ali.
  return hideListEntry(line, isHeading) ?? (notesPhone(line) ? line : null);
}

/** O número ou o código depois destas palavras é de documento, endereço, valor ou quantidade. */
const COUNT_WORD = /^(?:valor(?:es)?|total|soma|saldo|quant(?:idade|ia)|parcelas?|multa|custas|preço|r\$|rua|av|avenida|travessa|estrada|rodovia|praça|bairro|sala|andar|apto?|apartamento|bloco|casa|lote|quadra|km|n[ºo°]?|número|vara|contratos?|notas?|nfs?|nf-?e|pedidos?|boletos?|guias?|placas?|modelos?|versão|séries?|lotes?|páginas?|pág|fls?|folhas?|itens|item|anexos?|laudos?|documentos?|arquivos?|versões|protocolado|agência|ag|conta|c\/c|cc|cid|crm|ctps|pis|pasep|nit|ip|whats(?:app)?|cel(?:ular)?|passo|etapa|fase|ano|cartão|galaxy|iphone)\.?$/iu;
const isOtherData = word => [REFERENCE_NAME, COUNT_WORD].some(pattern => pattern.test(normalizeBounded(withoutEdges(word), 'NFC')));
const SIGN_ONLY = new RegExp(`^(?:[:=/|–—-]|${ARROW})$`, 'u');
/**
 * Até quatro palavras com o nome de quem usa a senha ou de onde ela é, como "Osvaldo", "Banco Teste:" e "cofre do Benedito". Com sinal
 * antes de uma senha com letra, também "a do Osvaldo:".
 */
function isOwnerName(previous, word) {
  const names = previous.filter(part => !SIGN_ONLY.test(part));
  if (!names.length || names.length > 4 || names.some(name => !/\p{L}/u.test(name) || isOtherData(name))) return false;
  if (/\p{L}/u.test(word) && (/[:=]$/.test(previous.at(-1)) || SIGN_ONLY.test(previous.at(-1)))) return true;
  return !isCommon(names[0]) && !ACTION_START.test(normalizeBounded(names[0], 'NFC'));
}
/**
 * "Osvaldo Rubro@77", "Osvaldo / Rubro@77", "Bradesco: 4821", embaixo de "Senhas: pardal". A palavra com cara de senha
 * vem logo depois do nome e fecha a anotação: em "Osvaldo comprou 1500 cotas", o que segue mostra que é texto.
 */
function hideNamedCredential(value) {
  const parts = value.split(/(\s+)/);
  const first = parts.slice(0, 13).findIndex((part, index) => index % 2 === 0 && isCredential(part));
  if (first < 2 || !isOwnerName(parts.slice(0, first).filter((part, index) => index % 2 === 0 && part), parts[first])) return null;
  let last = first;
  while (parts[last + 2] && isCredential(parts[last + 2])) last += 2;
  const rest = parts.slice(last + 1).join('');
  if (!/[,;.)]$/.test(parts[last]) && !NUMBER_NOTE.test(rest.split(LIST_SEPARATOR)[0].trim())) return null;
  const hidden = parts.slice(first, last + 1).map((part, index) => (index % 2 ? part : part.replace(withoutEdges(part), () => HIDDEN)));
  return parts.slice(0, first).concat(hidden).join('') + hideList(rest, 0);
}

function hideListEntry(line, isHeading) {
  const { label, number, place, assign, value } = LIST_LINE.exec(line).groups;
  // Item vazio, só com a marca ou o nome do acesso, não encerra a lista.
  if (MARKER_ONLY.test(value.trim())) return line;
  const [first, ...rest] = words(value);
  if (!rest.length && (isCredential(first) || (isHeading && first.length >= 4 && !isCommon(first) && !PLAIN_REFERENCE.test(withoutEdges(first)) && !PROCESS_NUMBER.test(first)))) return label + hideText(value);
  // Letra com número ou símbolo logo depois do acesso ou do número do item é senha, onde quer que a lista tenha começado.
  if ((assign || number) && /\p{L}/u.test(first) && isCredential(first)) return label + hideList(value, 1);
  // O telefone anotado ao lado não faz da linha uma citação: "Bradesco 4821 fone (51) 99999-8888".
  const hasPhone = AREA_PHONE.test(line);
  const [entry] = (hasPhone ? value.replace(ALL_PHONE_WORDS, ' ') : value).split(LIST_SEPARATOR);
  if (!isHeading && !hasPhone) {
    // "OAB/RS 000000" é inscrição, e não acesso.
    const named = /^oab$/iu.test(place || '') ? null : hideNamedCredential(value);
    return named && label + named;
  }
  if (isReferenceName(entry)) return null;
  // Depois do nome do acesso, ou em item numerado, a senha pode ter várias palavras.
  if (isHeading && (assign || (number && !ACTION_START.test(value))) && !isCommon(value) && !isOnly(DATE, value) && !isOnly(PROCESS_NUMBER, value)) return label + hideList(value, 1);
  const hidden = value.replace(/\S+/gu, word => (isCredential(word) ? word.replace(withoutEdges(word), () => HIDDEN) : word));
  return hidden === value && !value.includes(HIDDEN) ? null : label + hidden;
}

function hideLists(text) {
  let result = '';
  let end = 0;
  LIST.lastIndex = 0;
  for (let match = LIST.exec(text); match; match = LIST.exec(text)) {
    const { label, value, pair, assign, heading, name, bare } = match.groups;
    const following = match.groups.following || match.groups.dashed || bare;
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    // Com dois pontos, o primeiro trecho é o valor (os dois primeiros, no par), mesmo sem cara de senha.
    // "1. pardal", "eproc - pardal": o número do item e o nome do acesso não são a senha.
    const item = LIST_LINE.exec(value).groups;
    const [marker, password] = item.value.trim() ? [item.label, item.value] : ['', value];
    const kind = ticketKind({ label, name, before });
    const isRange = isTicketRange({ label, name, before }, password);
    const isInterval = isRange && isRoundRange(password);
    // Cada trecho é conferido: em "1000-1500, 7391-6284" e "1000-1500, gov.br: 7391-6284", só o primeiro é de fila.
    const isRangePart = part => {
      const { place, value: range } = LIST_LINE.exec(part).groups;
      return place ? kind === 'certa' && isPlainRange(range) : isTicketRange({ label, name, before }, range);
    };
    // A frase entrega as senhas, e não só fala delas.
    const isAnnounced = (assign || following || (heading && !isCommon(password))) && !isInterval && (!name || isAccessValue(password, { name, before })) && !isSubject({ label, name, following, before });
    const isValue = isAnnounced && !isInstruction(password.split(LIST_SEPARATOR)[0]) && !isOnly(PROCESS_NUMBER, password)
      && !isStep(label, password) && (!bare || isSingleSecret(password) || startsWithCredential(password) || (Boolean(item.number) && !isCommon(password)));
    const certain = isValue ? 1 + Number(Boolean(pair)) : 0;
    const firstLine = marker + hideList(password, certain, isRange ? isRangePart : undefined);
    result += text.slice(end, match.index) + label + firstLine;
    end = LIST.lastIndex;
    // O telefone, a chave já oculta e o intervalo de fila não encerram a lista: a senha pode vir embaixo.
    // Uma por linha: segue até a linha em branco ou a primeira que não seja da lista.
    const isPassing = isInterval || notesPhone(value) || value.includes(HIDDEN);
    const isList = isValue || (isPhoneLine(value) && isAnnounced);
    // Com o intervalo sozinho na linha do rótulo, a senha pode ser a palavra de baixo: "Senhas do dia: 1000-1500" e "rubro".
    const underRange = kind === 'possível' && isRoundRange(password) && (!isInterval || words(password).length === 1);
    const isHeading = (Boolean(isList || isInterval) && (label.includes('\n') || Boolean(item.number))) || underRange;
    while ((firstLine !== value || isPassing || (isValue && MARKER_ONLY.test(password.trim()))) && text[end] === '\n') {
      const next = text.indexOf('\n', end + 1);
      const line = text.slice(end + 1, next < 0 ? text.length : next);
      const hidden = hideListLine(line, isHeading, underRange);
      if (hidden === null) break;
      result += `\n${hidden}`;
      end += 1 + line.length;
    }
    LIST.lastIndex = end;
  }
  return result + text.slice(end);
}

/** Sem separador: "Senha abc123", "PIN 4821", "senha do portal abc123". */
const BARE_LABEL = String.raw`(?<![\p{L}\d_])(?:senhas?|passwords?|pins?|passphrase|token)(?![\p{L}\d_])`;
const BARE = new RegExp(String.raw`(?<label>${BARE_LABEL})(?<value>(?:[ \t]+(?:\([^()\n[]{1,40}\)|(?!${BARE_LABEL})[^\s\[]{1,80})){1,6})`, 'giu');
const LINKING_WORD = new RegExp(`^${PREPOSITION}$`, 'iu');
const QUALIFIER_WORD = new RegExp(`^(?:${QUALIFIER})$`, 'iu');
const isPlaceWord = word => QUALIFIER_WORD.test(word) || LINKING_WORD.test(word) || PLACE_NAME.test(word) || /^meu$/iu.test(word);
/** Quatro palavras entre o rótulo e a senha, no máximo; observação entre parênteses não conta. */
const MAX_BARE_WORDS = 4;

/** Só números valem logo depois do rótulo ou de um lugar: "PIN 4821", "PIN eproc 4821", "PIN do certificado 4821". */
function isExpectedNumber(previous) {
  if (previous.length < 2) return !previous.length || QUALIFIER_WORD.test(previous[0]) || !isCommon(previous[0]);
  return (previous.length === 2 && LINKING_WORD.test(previous[0])) || previous.every(isPlaceWord);
}

function hideBare(value) {
  const parts = value.match(/[ \t]+|\((?=[^()]{1,40}\))[^()]*[ \t][^()]*\)|[^ \t]+/g);
  const previous = [];
  let isAfterReference = false;
  for (let index = 1; index < parts.length && previous.length < MAX_BARE_WORDS; index += 2) {
    const word = parts[index];
    if (isCredential(word) && (/\p{L}/u.test(word) || (!isAfterReference && isExpectedNumber(previous)))) {
      for (let next = index; next < parts.length && isCredential(parts[next]); next += 2) parts[next] = parts[next].replace(withoutEdges(parts[next]), () => HIDDEN);
      return parts.join('');
    }
    if (/^\(.*\)$/.test(word)) continue;
    if (/[.,;:]$/.test(word)) return value;
    isAfterReference ||= REFERENCE_NAME.test(word);
    previous.push(word);
  }
  return value;
}

/** Por onde chega ou a que se refere a etapa: "por SMS", "do aplicativo", "de identidade". Outra palavra pode ser a senha. */
const STEP_OBJECT = String.raw`(?:${KNOWN_PLACE}|sms|telegram|telefone|ligação|mensagem|push|notificação|autenticador|qr[ \t-]?code|biometria|digital|facial|voz|vídeo|identidade|dados|cadastro|titularidade|documentos?|segurança|verificação|confirmação|validação|autenticação|recuperação|token|código|link|etapas?|fatores|dois|duas|cliente|titular|usuári[oa]s?|terceiros?|advogad[oa]s?|gerente|banco|agência|tribunal|correio)(?![\p{L}\d])`;
/** "Senha → passo 2: token", "senha → código por SMS": o que vem depois da seta ou do traço é a etapa seguinte. */
const STEP = new RegExp(String.raw`^(?:(?:passo|etapa|fase)[ \t]+\d{1,2}(?![\p{L}\d])|\d{1,2}[ºª°][ \t]+(?:passo|etapa|fase)(?!\p{L})|(?:token|código|login|captcha|biometria|sms|autenticação|autenticador|confirmação|validação|acesso)(?:$|[ \t]+(?:(?:enviad|recebid)[oa][ \t]+)?(?:por|via|d[eoa]s?|n[oa]s?|em|a|ao|à|para)[ \t]+(?:(?:o|a|um|uma|meio[ \t]+d[eoa]|e-)[ \t]*)?${STEP_OBJECT}|[ \t]*(?:→|⇒|>>|[-=]>)))`, 'iu');
const AFTER_ARROW = new RegExp(String.raw`(?:[-–—]|${TYPED_ARROW}|>>|${DRAWN_ARROW})\s*$`, 'u');
const isStep = (label, value) => AFTER_ARROW.test(label) && STEP.test(normalizeBounded(value.trim(), 'NFC')) && !words(value).some(word => isCredential(word) || isMixed(withoutEdges(word)));

const SECRET_VALUE = /otpauth:\/\/\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\bAIza[\w-]{20,}|\bsk-[\w-]{20,}/gi;

/** "Senha -> 1. ", "Senha >> INSS - ": o número do item ou o nome do acesso entre o rótulo e a senha. */
const SAME_LINE_ITEM = new RegExp(LIST_ITEM, 'iuy');
const ENDS_WITH_ARROW = new RegExp(String.raw`(?:${TYPED_ARROW}|>{2,3}|${DRAWN_ARROW})\s*$`, 'u');
/**
 * Onde a senha começa. O item na mesma linha só é pulado quando o que vem depois dele tem cara de senha ou, depois de
 * seta, não é palavra comum. Em "Senha: a) responsabilidade do banco", o que segue é texto.
 */
function valueAt(text, start, label) {
  SAME_LINE_ITEM.lastIndex = start;
  const { number, assign } = SAME_LINE_ITEM.exec(text).groups;
  if (!number && !assign) return start;
  const next = SAME_LINE_ITEM.lastIndex;
  const [value] = text.slice(next, next + 80).split('\n')[0].split(LIST_SEPARATOR);
  const [first, ...rest] = words(value);
  // "Senha → 2)  | pardal": depois do item vem outro sinal, e não a senha.
  if (/^[,;.)\]|](?=[\s.,;)\]]|$)/.test(value)) return start;
  // Se a palavra com cara de senha vem mais adiante, o trecho inteiro é conferido desde o começo.
  const isEntry = ENDS_WITH_ARROW.test(label) && first && !isCommon(value) && (startsWithCredential(first) || !words(value).some(isCredential));
  if (isEntry) return next;
  return startsWithCredential(first) && (/\p{L}/u.test(first) || isNumberNote(rest.join(' '))) ? next : start;
}

/**
 * "Senha >> INSS / Abc123", "Senha --> 2) Osvaldo Abc123": depois de seta, a senha pode vir após o nome de quem acessa.
 * Devolve `[início, fim]` da palavra com letra e cara de senha entre as cinco seguintes, na mesma linha, e das que
 * vierem coladas nela.
 */
function credentialAfter(text, from) {
  const [line] = text.slice(from, from + 80).split('\n');
  const next = [...line.matchAll(/\S+/g)].slice(0, 5);
  const first = next.findIndex(({ 0: word }) => /\p{L}/u.test(word) && isCredential(word));
  if (first < 0) return null;
  let last = first;
  while (next[last + 1] && isCredential(next[last + 1][0])) last += 1;
  const edge = ({ 0: word, index }) => from + index + word.indexOf(withoutEdges(word));
  return [edge(next[first]), edge(next[last]) + withoutEdges(next[last][0]).length];
}

/** O valor é só o número do item ou o nome do acesso: "1", "2)", "INSS". A senha ainda vem depois. */
const ONLY_ITEM = new RegExp(String.raw`^(?:[(\[{#]?(?:\d{1,2}|[a-z]|[ivx]{2,4})[ºª°)\]}.]?|(?:${KNOWN_PLACE}))$`, 'iu');
/** O parêntese que fecha o valor foi aberto dentro dele ou é de um item: "código do (portal) Rubro@77", "por 2) Rubro@77". */
function isCutByBracket(value, sign) {
  if (sign === ')' && /\s[\da-z]{1,2}$/iu.test(value)) return true;
  const open = Object.hasOwn(OPENING, sign ?? '') ? value.lastIndexOf(OPENING[sign]) : -1;
  return open >= 0 && open > value.lastIndexOf(sign) && (!open || /\s/.test(value[open - 1]));
}

/**
 * "Senha --> 1. Bradesco 7391", "Senha: 1. Osvaldo Rubro@77": a senha, também só de números, depois do item ou do acesso e
 * do nome de quem acessa. Devolve `[início, fim]`. O número de documento, de telefone ou de quantidade continua.
 */
function namedAfter(text, from) {
  const [line] = text.slice(from, from + 80).split('\n');
  const next = [...line.matchAll(/\S+/g)].slice(0, 6);
  const position = next.findIndex(({ 0: word }) => isCredential(word) || isNumberPair(word));
  if (position < 0 || isPhoneText(line)) return null;
  const previous = next.slice(0, position).map(({ 0: word }) => word).filter(word => /[\p{L}\d]/u.test(word));
  const { 0: word, index } = next[position];
  if (previous.length && !isOwnerName(previous, word)) return null;
  const secret = withoutEdges(word);
  const start = from + index + word.indexOf(secret);
  const [note] = text.slice(from + index + word.length, from + index + word.length + 80).split('\n')[0].split(LIST_SEPARATOR);
  return /[,;.)]$/.test(word) || isNumberNote(note.trim()) ? [start, start + secret.length] : null;
}

/** "Senha - gov.br: Abc123 | Bradesco: Rubro@77", "Senha - a) Abc123, 4821": outra senha na mesma linha. Devolve `[início, fim]`. */
const NEXT_ENTRY = /[ \t]{0,3}[,;.|/·–—-][ \t]{1,3}(?:(?<name>[^\s:=|;][^\n:=|;]{0,40})[:=][ \t]{0,3})?(?<word>[^\s:=|;]\S{3,40})(?!\S)(?<note>[^\n]{0,80})/uy;
function nextEntry(text, from) {
  NEXT_ENTRY.lastIndex = from;
  const { name, word, note } = NEXT_ENTRY.exec(text)?.groups || {};
  if (!word || !isCredential(word) || (name && !isOwnerName([...words(name), ':'], word))) return null;
  if (!/\p{L}/u.test(word) && !/[,;.)]$/.test(word) && !isNumberNote(note.split(LIST_SEPARATOR)[0].trim())) return null;
  const start = NEXT_ENTRY.lastIndex - note.length - word.length + word.indexOf(withoutEdges(word));
  return [start, start + withoutEdges(word).length];
}

/** Aplica uma regra ao texto inteiro. `before`: o que vem antes do rótulo. */
function hideValues(text, { label, item, rest, isSecret }) {
  const closing = quoteReader(text);
  let result = '';
  let kept = 0;
  label.lastIndex = 0;
  for (let match = label.exec(text); match; match = label.exec(text)) {
    item.lastIndex = label.lastIndex;
    const from = item.test(text) ? item.lastIndex : label.lastIndex;
    const start = valueAt(text, from, match[0]);
    let end = closing(start);
    if (!end) {
      rest.lastIndex = start;
      // Sem valor ali, a expressão volta a zero, e o texto seria lido de novo sem parar.
      end = rest.test(text) ? rest.lastIndex : start;
    }
    label.lastIndex = end;
    const value = text.slice(start, end);
    const details = { label: match[0], name: match.groups?.name, following: match.groups?.following, before: text.slice(Math.max(0, match.index - 40), match.index) };
    const isReference = isOnly(PROCESS_NUMBER, value) || (EXPIRY.test(details.before) && isOnly(DATE, value))
      || (isSubject(details) && !startsWithCredential(value)) || (isTicketRange(details, value) && isRoundRange(value));
    const isHidden = !isReference && !MARKER_ONLY.test(value.trim()) && !isStep(match[0], value) && isSecret(value, details);
    if (isHidden) {
      result += text.slice(kept, start) + HIDDEN;
      kept = end;
    }
    const isItem = ONLY_ITEM.test(value.trim()) && !isReference && (isHidden || ENDS_WITH_ARROW.test(match[0]) || SEGMENT_START.test(details.before));
    const isCut = isHidden && isCutByBracket(value, text[end]);
    const later = !words(value).some(isCredential) && (((ENDS_WITH_ARROW.test(match[0]) || isCut) && credentialAfter(text, end))
      // Em "Osvaldo (51) 99998888", o número é o telefone.
      || ((isItem || (isCut && !/\(\d{2}$/.test(value))) && namedAfter(text, end)));
    if (later) {
      result += text.slice(kept, later[0]) + HIDDEN;
      [, kept] = later;
      label.lastIndex = kept;
    }
    // O item na linha do rótulo mostra que ali há uma lista. Em "Senha: Abc123, código: 4821", o resto é outro dado.
    for (let entry = ((isHidden && start > from) || (isItem && later)) && nextEntry(text, label.lastIndex); entry; entry = nextEntry(text, kept)) {
      result += text.slice(kept, entry[0]) + HIDDEN;
      [, kept] = entry;
      label.lastIndex = kept;
    }
  }
  return result + text.slice(kept);
}

const BRACKET = /\[oculto\]|[()[\]]/g;
const OPENING = { ')': '(', ']': '[' };

/**
 * Parênteses e colchetes sem par em uma linha, `{ index, sign, end }`, em que `end` é o fim do `[oculto]` anterior.
 * `ends` traz o fim de todos os `[oculto]` da linha.
 */
function unpaired(line) {
  const open = [];
  const closed = [];
  const ends = [];
  for (const { 0: sign, index } of line.matchAll(BRACKET)) {
    if (sign === HIDDEN) ends.push(index + sign.length);
    else if (!OPENING[sign]) open.push({ index, sign });
    else if (open.at(-1)?.sign === OPENING[sign]) open.pop();
    else closed.push({ index, sign, end: ends.at(-1) ?? -1 });
  }
  return { open, closed, ends };
}

/**
 * Refaz o par do parêntese ou colchete que saiu junto com a senha: "1234 (Benedito)" vira "[oculto]", e não
 * "[oculto])"; "1234 (Benedito, esposa)" vira "[oculto] (…, esposa)". O que já não tinha par, como "a)", continua.
 */
function pairBrackets(line, original) {
  if (line === original) return line;
  const now = unpaired(line);
  const before = unpaired(original);
  const edits = [];
  const orphans = now.closed.filter(({ end }) => end >= 0).sort((a, b) => (a.index - a.end) - (b.index - b.end) || a.index - b.index);
  for (const { index, sign, end } of orphans.slice(0, Math.max(0, now.closed.length - before.closed.length))) {
    edits.push(index === end ? { from: index, to: index + 1, text: '' } : { from: end, to: end, text: ` ${OPENING[sign]}…` });
  }
  // De trás para a frente: o de dentro fecha primeiro, e cada `[oculto]` é visitado uma vez só.
  let missing = now.open.length - before.open.length;
  let next = now.ends.length;
  for (let position = now.open.length - 1; position >= 0 && missing > 0; position -= 1) {
    const { index, sign } = now.open[position];
    while (next > 0 && now.ends[next - 1] > index) next -= 1;
    if (next === now.ends.length) continue;
    edits.push({ from: now.ends[next], to: now.ends[next], text: sign === '(' ? ')' : ']' });
    missing -= 1;
  }
  let result = '';
  let kept = 0;
  for (const { from, to, text } of edits.sort((a, b) => a.from - b.from)) {
    result += line.slice(kept, from) + text;
    kept = to;
  }
  return result + line.slice(kept);
}

/** Troca só o valor do segredo; o resto do texto continua localizável. */
export function hideSecrets(text) {
  const source = text.replace(SECRET_VALUE, HIDDEN);
  const hidden = RULES.reduce(hideValues, hideLists(source))
    .replace(BARE, (...details) => details.at(-1).label + hideBare(details.at(-1).value));
  if (hidden === source) return hidden;
  // Nenhum valor passa do fim da linha, então as linhas de antes e de depois são as mesmas.
  const lines = source.split('\n');
  return hidden.split('\n').map((line, index) => pairBrackets(line, lines[index])).join('\n');
}

/** Textos que passam por todas as regras. A versão com sinal fora do alfabeto latino usa outra montagem das expressões. */
const WARM_UP_TEXTS = [
  'Falar com perito Osvaldo sobre a senha: a) pardal\nSenha INSS - pardal\nSenha -> 1. pardal\nsenha é pardal, senha pardal',
  'Senhas:\npardal\ngov.br: Abc123, celular (51) 99999-8888\n- 1234-5678\n\nLogin/Senha: maria / Abc123\nSenhas do dia: 1000-1500',
  'A senha é a seguinte: Abc123\nSenha é a seguinte pardal\nSenha Nubank: 4821 atualizada até dezembro\nPIN do certificado 4821\ntoken: abc123\ntoken - abc123',
  'Senhas: pardal\nOsvaldo / Abc123\nBradesco: 4821\nSenhas do dia: 1000-1500 rubro, 1234-5678\nSenha --> 1. Bradesco 7391\nSenha - código do (portal) Abc123\nSenha - gov.br: Abc123 | Bradesco: Abc123\nSenhas -\npardal'
].flatMap(text => [text, `${text} \u2192 “x”`]);
/**
 * Monta as expressões antes da primeira busca. O Node só faz isso no uso, em duas etapas, e levaria perto de um segundo
 * com o servidor parado. Quem atende pessoas chama isto antes de aceitar conexões; em um script, não é preciso.
 */
export function prepareSecretHiding() {
  for (const text of WARM_UP_TEXTS) hideSecrets(text);
}
