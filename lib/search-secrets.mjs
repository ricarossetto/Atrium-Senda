/**
 * Oculta senhas, chaves e códigos escritos em textos do escritório, antes de indexar para a busca.
 * Só o valor é trocado; o resto do texto continua localizável.
 *
 * As regras vão da mais explícita ("senha: x") à mais solta ("senha x"). Quanto menos o texto diz
 * que ali há uma senha, mais o próprio valor precisa parecer uma.
 */
const HIDDEN = '[oculto]';
// Fim do valor sem aspas: fim da linha, pontuação seguida de espaço ou traço e barra entre espaços.
const VALUE_END = String.raw`[,;.)\]|](?=[\s.,;)\]]|$)|\s[-–—|·/](?=\s|$)`;
const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|“[^”\n]*”`;
const CONNECTIVE = String.raw`\s(?:e|ou|para|por|com|sem|no|na|do|da|de|em|ao|que|and|or|for)(?=\s)`;
// Senha escolhida por gente pode ser uma frase, então o valor vai até o fim, ainda que leve junto
// alguma palavra a mais. Chave gerada por sistema vem em blocos: uma palavra de ligação a encerra.
const HUMAN_LABELS = String.raw`passwords?|senhas?|passphrase|credential|(?<![\p{L}\d_])pins?`;
const SYSTEM_LABELS = String.raw`api[_\s-]?key|secret|token|csrf|totp`;
const SYSTEM_END = `${VALUE_END}|${CONNECTIVE}`;
const valueUntil = end => String.raw`(?!\s*\[oculto\])(?:${QUOTED}|(?:(?!${end})[^\n])+)`;

/** De quem ou de onde é a senha: "do portal", "de acesso ao Meu INSS", "(gov.br)", "eproc". O tamanho é limitado. */
const PREPOSITION = String.raw`(?:d[eao]s?|n[ao]s?|a[os]{0,2}|para|em|for)`;
const WORD = String.raw`[\p{L}\d][\p{L}\d._/-]{0,40}`;
const QUALIFIER = 'atual|nova|antiga|dele|dela|mestra|inicial|padrão|provisória|temporária';
const PLACE = String.raw`(?:[ \t]+(?:${QUALIFIER}))?`
  + String.raw`(?<name>(?:[ \t]+(?!${PREPOSITION}[ \t])${WORD}){1,3})?`
  + String.raw`(?:[ \t]{0,3}\([^()\n]{1,40}\)|(?:[ \t]+${PREPOSITION}(?:[ \t]+${WORD}){1,4}){1,3})?`;
// Depois de número, dois pontos e dois dígitos são hora: "senha no fórum às 14:30".
const ASSIGN = String.raw`(?:(?<!\d)[:=]|[:=](?!\d\d(?!\w)))(?!//)`;
const DASH = String.raw`[ \t]{1,3}[-–—][ \t]{0,3}|[ \t]{0,3}[-–—][ \t]{1,3}`;
const IS = String.raw`[ \t]{1,3}(?:é|e\u0301|eh)`;
const rule = (label, value, isSecret) => ({ pattern: new RegExp(`(?<label>${label})(?<value>${value})`, 'giu'), isSecret });
const direct = (labels, end, isSecret) => rule(String.raw`(?:${labels})["']?\s*[:=]\s*`, valueUntil(end), isSecret);
const placed = (labels, end, isSecret) => rule(String.raw`(?:${labels})${PLACE}(?:${IS})?[ \t]{0,3}${ASSIGN}\s{0,3}`, valueUntil(end), isSecret);
const loose = (labels, link, end, isSecret) => rule(`(?:${labels})${PLACE}(?:${link})`, valueUntil(end), isSecret);

/** Começo de linha ou de trecho, com ou sem "a", "nova", "minha" antes do rótulo. */
const SEGMENT_START = /(?:^|[\n,;.:()|·•]|\s[-–—])[ \t]*(?:(?:a|minha|sua|nova|atual)[ \t]+){0,2}$/iu;
const COMMON_START = /^(?:(?:a|o|as|os|um|uma|de|do|da|em|no|na|por|para|com|sem|que|quem|não|sempre|só|apenas|muito|mais|igual|diferente|mesm[ao]|sua|pessoal|individual|particular|secreta|sigilosa|única|fraca|forte|longa|curta|nova|antiga|atual|padrão|correta|incorreta|válida|inválida|necessária|desnecessária|obrigatória|opcional|provisória|temporária|intransferível)|[\p{L}-]{2,}(?:ad|id)[ao]s?|[\p{L}-]{2,}[aei]r)(?=[\s.,;:)]|$)/iu;
/** Providência do escritório escrita depois de "senha": "ligar para…", "reunião com…", "cliente não lembra". */
const ACTION_START = /^(?:ligar|enviar|reenviar|encaminhar|pedir|solicitar|redefinir|trocar|alterar|recuperar|resetar|gerar|cadastrar|recadastrar|atualizar|verificar|conferir|confirmar|informar|orientar|avisar|aguardar|acessar|falar|buscar|criar|obter|consultar|marcar|agendar|providenciar|retornar|contatar|contactar|combinar|perguntar|anotar|cobrar|aguardando|precisa|favor|falta|reunião|audiência|perícia|consulta|atendimento|prazo|pendente|pendência|urgente|vencida|expirada|bloqueada|esquecida|perdida|cliente(?=\s+(?:não|vai|deve|precisa|pediu|esqueceu|perdeu|ficou|irá|quer)\s))(?=[\s.,;:)]|$)/iu;

const isCommon = value => COMMON_START.test(value.normalize('NFC')) || ACTION_START.test(value.normalize('NFC'));

/** Letra com número ou símbolo no meio, ou só números: palavra comum não é escrita assim. */
function looksGenerated(value) {
  const [first] = value.trim().split(/\s/, 1);
  return /\d/.test(first) || /[^\p{L}\p{M}\s.,;:()"'“”-]/u.test(first);
}

/** E-mail, endereço, hora, ordinal, valor, ano, medida e sigla de tribunal misturam letra e número sem ser senha. */
const PLAIN_REFERENCE = /^(?:[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:https?:|www\.).*|\d{1,2}h(?:\d{2})?(?:min)?|\d+[ªº°].*|R\$.*|(?:19|20)\d\d|\d+(?:x|kg|km|gb|mb|min|hs?|dias?|anos?)|(?:trf|tj|tre|trt|stj|jf)[a-z]{0,2}-?\d{1,2})$/iu;
const withoutEdges = word => word.replace(/^["'“‘(]+|["'”’).,;:]+$/gu, '');

/** Palavra que sozinha já parece senha: letras com número ou símbolo, ou de quatro a sete algarismos. */
function isCredential(word) {
  const clean = withoutEdges(word);
  if (PLAIN_REFERENCE.test(clean)) return false;
  return /^\d{4,7}$/.test(clean) || (clean.length >= 5 && /\p{L}/u.test(clean) && /[\d@#$%&*!?+=^~<>]/.test(clean.replace(/[!?]+$/, '')));
}

const words = value => value.trim().split(/\s+/);
const startsWithCredential = value => isCredential(words(value)[0]);
/** Frase que diz o que fazer, sem nenhuma palavra com cara de senha. */
const isInstruction = value => words(value).length > 1 && ACTION_START.test(value.normalize('NFC')) && !words(value).some(isCredential);
/** "Senha eproc: …" nomeia um lugar; "senha alterada: …" é uma frase, e aí o valor precisa parecer senha. */
const isPhrase = name => Boolean(name) && words(name).some(isCommon);

const HAS_IS = new RegExp(`${IS}\\s`, 'iu');

const RULES = [
  direct(HUMAN_LABELS, VALUE_END, value => !isInstruction(value)),
  direct(SYSTEM_LABELS, SYSTEM_END, () => true),
  placed(HUMAN_LABELS, VALUE_END, (value, { name }) => (isPhrase(name) ? startsWithCredential(value) : !isInstruction(value))),
  placed(SYSTEM_LABELS, SYSTEM_END, (value, { name }) => !name || looksGenerated(value)),
  // "Senha - abcd" e "senha é abcd" também aparecem em frases comuns ("a senha é obrigatória",
  // "redefinir senha - ligar para o cliente"). A primeira palavra do valor decide.
  loose(HUMAN_LABELS, DASH, VALUE_END, (value, { name, before }) => looksGenerated(value) || (SEGMENT_START.test(before) && !isCommon(value) && !isPhrase(name))),
  loose(HUMAN_LABELS, `${IS}[ \\t]{1,3}`, SYSTEM_END, (value, { name }) => looksGenerated(value) || (!isCommon(value) && !isPhrase(name))),
  loose(SYSTEM_LABELS, `${DASH}|${IS}[ \\t]{1,3}`, SYSTEM_END, value => looksGenerated(value)),
  // "Senha é a mesma do eproc: abc123": o valor vem depois de uma frase, e só números exigem o "é".
  rule(String.raw`(?:${HUMAN_LABELS})(?![\p{L}\d_])[^\n:=;,]{1,80}${ASSIGN}[ \t]{0,3}`, valueUntil(SYSTEM_END),
    (value, { label }) => startsWithCredential(value) && (/\p{L}/u.test(words(value)[0]) || HAS_IS.test(label)))
];

/** Várias senhas ou o par de usuário e senha: "Senhas: …, …" e "Login/Senha: maria / abc123". */
const LOGIN = 'login|usu[aá]rio|user(?:name)?|e-?mail|cpf|acesso';
const AND = String.raw`[ \t]{0,2}(?:[/+&|]|(?<=[ \t])e(?=[ \t]))[ \t]{0,2}`;
const PAIR = String.raw`(?:${LOGIN})${AND}(?:senha|password|pin)s?|(?:senha|password|pin)s?${AND}(?:${LOGIN})(?!\p{L})`;
const LIST = new RegExp(String.raw`(?<label>(?<![\p{L}\d_])(?:(?<pair>${PAIR})|(?:senha|password|pin)s)${PLACE}(?:[ \t]{0,3}(?<assign>${ASSIGN})\s{0,3}|${DASH}))(?<value>[^\n]+)`, 'giu');
const LIST_SEPARATOR = /([,;.](?=\s|$)|\s[-–—|·/](?=\s|$))/u;

function hideList(value, { pair, assign }) {
  const parts = value.replace(new RegExp(QUOTED, 'g'), HIDDEN).split(LIST_SEPARATOR);
  // Com dois pontos, o primeiro trecho é o valor (os dois primeiros, no par), mesmo sem cara de senha.
  const certain = assign && !isInstruction(parts[0]) ? 1 + Number(Boolean(pair)) : 0;
  return parts.map((part, index) => {
    if (index % 2 || !part.trim() || part.includes(HIDDEN)) return part;
    if (index / 2 >= certain && !words(part).some(isCredential)) return part;
    return part.replace(/\S(?:.*\S)?/u, HIDDEN);
  }).join('');
}

/** Sem separador: "Senha abc123", "PIN 4821", "senha do portal abc123". */
const BARE_LABEL = String.raw`(?<![\p{L}\d_])(?:senhas?|passwords?|pins?|passphrase|token)(?![\p{L}\d_])`;
const BARE = new RegExp(String.raw`(?<label>${BARE_LABEL})(?<value>(?:[ \t]+(?!${BARE_LABEL})[^\s\[]{1,80}){1,4})`, 'giu');
const LINKING_WORD = new RegExp(`^${PREPOSITION}$`, 'iu');
const QUALIFIER_WORD = new RegExp(`^(?:${QUALIFIER})$`, 'iu');
const isNameOrQualifier = word => QUALIFIER_WORD.test(word) || !isCommon(word);

function hideBare(value) {
  const parts = value.split(/([ \t]+)/);
  for (let index = 2; index < parts.length; index += 2) {
    const word = parts[index];
    // Só números valem logo depois do rótulo ou de um lugar: "PIN 4821", "PIN eproc 4821", "PIN do certificado 4821".
    const isExpected = /\p{L}/u.test(word) || index === 2 || (index === 4 && isNameOrQualifier(parts[2])) || (index === 6 && LINKING_WORD.test(parts[2]));
    if (isCredential(word) && isExpected) {
      for (let next = index; next < parts.length && isCredential(parts[next]); next += 2) parts[next] = parts[next].replace(withoutEdges(parts[next]), () => HIDDEN);
      return parts.join('');
    }
    if (/[.,;:]$/.test(word)) return value;
  }
  return value;
}

const SECRET_VALUE = /otpauth:\/\/\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\bAIza[\w-]{20,}|\bsk-[\w-]{20,}/gi;

/** Troca só o valor do segredo; o resto do texto continua localizável. */
export function hideSecrets(text) {
  let result = text.replace(SECRET_VALUE, HIDDEN);
  result = result.replace(LIST, (...details) => details.at(-1).label + hideList(details.at(-1).value, details.at(-1)));
  for (const { pattern, isSecret } of RULES) {
    result = result.replace(pattern, (match, ...details) => {
      const [offset, whole, groups] = details.slice(-3);
      const before = whole.slice(Math.max(0, offset - 40), offset);
      return isSecret(groups.value, { ...groups, before }) ? `${groups.label}${HIDDEN}` : match;
    });
  }
  return result.replace(BARE, (...details) => details.at(-1).label + hideBare(details.at(-1).value));
}
