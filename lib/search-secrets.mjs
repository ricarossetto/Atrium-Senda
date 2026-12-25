/**
 * Oculta senhas, chaves e códigos escritos em textos do escritório, antes de indexar para a busca.
 * Só o valor é trocado; o resto do texto continua localizável.
 */
const HIDDEN = '[oculto]';
// Fim do valor sem aspas: fim da linha, pontuação seguida de espaço ou traço e barra entre espaços.
const VALUE_END = String.raw`[,;.)\]|](?=[\s.,;)\]]|$)|\s[-–—|·/](?=\s|$)`;
const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|“[^”\n]*”`;
const CONNECTIVE = String.raw`\s(?:e|ou|para|por|com|sem|no|na|do|da|de|em|ao|que|and|or|for)(?=\s)`;
// Senha escolhida por gente pode ser uma frase, então o valor vai até o fim, ainda que leve junto
// alguma palavra a mais. Chave gerada por sistema vem em blocos: uma palavra de ligação a encerra.
const HUMAN_LABELS = String.raw`password|senha|passphrase|credential|(?<![\p{L}\d_])pin`;
const SYSTEM_LABELS = String.raw`api[_\s-]?key|secret|token|csrf|totp`;
const SYSTEM_END = `${VALUE_END}|${CONNECTIVE}`;
const valueUntil = end => String.raw`(?!\s*\[oculto\])(?:${QUOTED}|(?:(?!${end})[^\n])+)`;
/** De quem ou de onde é a senha: "do portal", "de acesso ao Meu INSS", "(gov.br)". O tamanho é limitado. */
const PLACE = String.raw`(?:[ \t]+(?:atual|nova|antiga|dele|dela|mestra|inicial|padrão|provisória|temporária))?`
  + String.raw`(?:[ \t]{0,3}\([^()\n]{1,40}\)|(?:[ \t]+(?:d[eao]s?|n[ao]s?|a[os]{0,2}|para|em|for)(?:[ \t]+[\p{L}\d][\p{L}\d._/-]{0,40}){1,4}){1,3})?`;
// Depois de número, dois pontos e dois dígitos são hora: "senha no fórum às 14:30".
const ASSIGN = String.raw`(?:(?<!\d)[:=]|[:=](?!\d\d(?!\w)))(?!//)`;
const assignment = (labels, end) => new RegExp(String.raw`((?:${labels})["']?\s*[:=]\s*)${valueUntil(end)}`, 'giu');
const placed = (labels, end) => new RegExp(String.raw`((?:${labels})${PLACE}[ \t]{0,3}${ASSIGN}\s{0,3})${valueUntil(end)}`, 'giu');
const SECRET_ASSIGNMENTS = [
  assignment(HUMAN_LABELS, VALUE_END),
  assignment(SYSTEM_LABELS, SYSTEM_END),
  placed(HUMAN_LABELS, VALUE_END),
  placed(SYSTEM_LABELS, SYSTEM_END)
];

/**
 * "Senha - abcd" e "senha é abcd" também aparecem em frases comuns ("a senha é obrigatória",
 * "redefinir senha - ligar para o cliente"). A primeira palavra do valor decide.
 */
const DASH = String.raw`[ \t]{1,3}[-–—][ \t]{0,3}|[ \t]{0,3}[-–—][ \t]{1,3}`;
const IS = String.raw`[ \t]{1,3}(?:é|e\u0301|eh)[ \t]{1,3}`;
const loose = (labels, link, end) => new RegExp(String.raw`(?<label>(?:${labels})${PLACE}(?:${link}))(?<value>${valueUntil(end)})`, 'giu');
const LOOSE_SECRETS = [
  { pattern: loose(HUMAN_LABELS, DASH, VALUE_END), isSecret: (value, before) => looksGenerated(value) || (SEGMENT_START.test(before) && !startsCommon(value)) },
  { pattern: loose(HUMAN_LABELS, IS, SYSTEM_END), isSecret: value => looksGenerated(value) || !startsCommon(value) },
  { pattern: loose(SYSTEM_LABELS, `${DASH}|${IS}`, SYSTEM_END), isSecret: value => looksGenerated(value) }
];
/** Começo de linha ou de trecho, com ou sem "a", "nova", "minha" antes do rótulo. */
const SEGMENT_START = /(?:^|[\n,;.:()|·•]|\s[-–—])[ \t]*(?:(?:a|minha|sua|nova|atual)[ \t]+){0,2}$/iu;
const COMMON_START = /^(?:(?:a|o|as|os|um|uma|de|do|da|em|no|na|por|para|com|sem|que|quem|não|sempre|só|apenas|muito|mais|igual|diferente|mesm[ao]|sua|pessoal|individual|particular|secreta|sigilosa|única|fraca|forte|longa|curta|nova|antiga|atual|padrão|correta|incorreta|válida|inválida|necessária|desnecessária|obrigatória|opcional|provisória|temporária|intransferível)|[\p{L}-]{2,}(?:ad|id)[ao]s?|[\p{L}-]{2,}[aei]r)(?=[\s.,;:)]|$)/iu;

function startsCommon(value) {
  return COMMON_START.test(value.normalize('NFC'));
}

/** Letra com número ou símbolo no meio, ou só números: palavra comum não é escrita assim. */
function looksGenerated(value) {
  const [first] = value.trim().split(/\s/, 1);
  return /\d/.test(first) || /[^\p{L}\p{M}\s.,;:()"'“”-]/u.test(first);
}

const SECRET_VALUE = /otpauth:\/\/\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\bAIza[\w-]{20,}|\bsk-[\w-]{20,}/gi;

/** Troca só o valor do segredo; o resto do texto continua localizável. */
export function hideSecrets(text) {
  const assigned = SECRET_ASSIGNMENTS.reduce((result, pattern) => result.replace(pattern, (_match, label) => `${label}${HIDDEN}`), text.replace(SECRET_VALUE, HIDDEN));
  return LOOSE_SECRETS.reduce((result, { pattern, isSecret }) => result.replace(pattern, (match, ...details) => {
    const { label, value } = details.at(-1);
    const [offset, whole] = details.slice(-3);
    return isSecret(value, whole.slice(Math.max(0, offset - 40), offset)) ? `${label}${HIDDEN}` : match;
  }), assigned);
}
