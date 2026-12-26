/**
 * Regras do relato de erro compartilhadas pela tela e pelo servidor: o que é
 * removido do texto, os limites de tamanho e o dia do código.
 *
 * Os dois lados importam este arquivo; não crie cópia das regras. O servidor
 * reaplica tudo no recebimento, por isso `redactErrorReportText` precisa dar o
 * mesmo resultado quando recebe um texto já redigido.
 */
import { isBareCnpj, isBareCpf, replaceSpacedTaxIds } from './tax-id-mask.js?v=3.6.1-r40d.1';

export const ERROR_REPORT_LIMITS = Object.freeze({ scope: 120, message: 1_200, details: 4_000 });
const MAX_INPUT = 60_000;
const REMOVED = '[removido]';

/* ---------- Senhas, chaves, tokens e cookies ---------- */

const SECRET_WORDS = new Set([
  'key', 'keys', 'apikey', 'token', 'tokens', 'secret', 'secrets', 'password', 'passwords', 'passwd', 'pwd', 'passphrase',
  'senha', 'senhas', 'segredo', 'segredos', 'chave', 'chaves', 'cookie', 'cookies', 'credential', 'credentials', 'credencial', 'credenciais',
  'pass', 'authorization', 'auth', 'bearer', 'jwt', 'otp', 'totp', 'csrf', 'xsrf', 'sid', 'sessionid', 'session',
  'pin', 'verifier'
]);

const wordsOf = name => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/);

/** Forma de credencial: número, maiúscula no meio ou sinal entre letras. "inválida" e "nome" não têm. */
const looksSecret = value => value.length >= 4 && (/\d/.test(value) || /[^\s][._~+/=-][^\s]/.test(value) || /[a-z][A-Z]/.test(value));

/** `AUTH_ENCRYPTION_KEY`, `csrfToken`, `x-api-key`, `minhasenha`: o nome é que diz que o valor é secreto. */
function namesSecret(name) {
  const words = wordsOf(name);
  return words.some(word => SECRET_WORDS.has(word)) || /(?:token|secret|senha|passw(?:or)?d|cookie|credential|[a-z]key$)/.test(name.toLowerCase());
}

/** `verifier: ok` é situação de uma verificação; `code_verifier` e o que tem forma de credencial são segredo. */
function namesSecretFor(name, value) {
  const words = wordsOf(name);
  if (words.at(-1) !== 'verifier' || words.at(-2) === 'code' || words.slice(0, -1).some(word => SECRET_WORDS.has(word))) return namesSecret(name);
  return looksSecret(value.replace(/^\\{0,3}["'`]|\\{0,3}["'`]?[.,;)}\]]*$/g, ''));
}

// Nome e separador, também em JSON (`"senha": "x"`) e em JSON dentro de texto (`\"senha\":\"x\"`).
const NAME_AND_SEPARATOR = /([A-Za-z_][\w.-]{0,79})(\\{0,3}["'`]?\]?\s{0,5}(?:=>|[:=])\s{0,5})/g;
// "senha do usuário:", "senha do certificado A1:", "senha provisória:", "a senha dele é:": o nome é a frase inteira.
const END_OF_WORD = '(?![\\p{L}\\d_-])';
// Palavra da frase, com ponto ou barra no meio (`gov.br`, `eproc/TJRS`). A situação da senha ("inválida", "expirada") não é o nome dela.
const NOUN = '[\\p{L}\\d_-]{1,40}(?:[./][\\p{L}\\d_-]{1,20}){0,3}';
const STATUS = `(?:(?!(?:advogad|certificad|juizad|associad|delegad|empregad|estad)[ao])\\p{L}{0,30}(?:ad|id)[ao]s?|incorret[ao]s?|errone[ao]|ausente|obrigat[óo]ri[ao]|n[ãa]o|sem|com|em|erros?|falhas?|senha|password|token|segredo|chave|pin)${END_OF_WORD}`;
const NAMED_PERSON = `(?:dr|dra|sr|sra|prof|profa|des|desa)\\.?[ \\t]{1,5}${NOUN}(?:[ \\t]{1,5}(?!(?:${STATUS}|(?:é|e|era|foi|será|is|was)${END_OF_WORD}))${NOUN}){0,4}`;
// O nome do portal pode vir entre aspas, também as angulares: `senha do "gov.br": X`, `senha do «gov.br»: X`.
const QUOTED_NOUN = `(?:["'\`\u201c\u2018\u201e]${NOUN}(?:[ \\t]{1,5}${NOUN}){0,3}["'\`\u201d\u2019\u201c]|[\u00ab\u2039][ \\t\u00a0]?${NOUN}(?:[ \\t]{1,5}${NOUN}){0,3}[ \\t\u00a0]?[\u00bb\u203a])`;
const OWNER = `[ \\t]{1,5}(?:d[aeo]s?|ao|para(?:[ \\t]{1,5}[ao])?)[ \\t]{1,5}(?:${NAMED_PERSON}|${NOUN}|${QUOTED_NOUN})`;
const KINDS = `(?:nov[ao]|atual|antig[ao]|provis[óo]ri[ao]|tempor[áa]ri[ao]|inicial|padr[ãa]o|mestr[ae]|del[ea]s?|judicial|digital|eletr[ôo]nic[ao]|pessoal|principal|administrativ[ao])`;
const KIND = `(?:[ \\t]{1,5}${KINDS}${END_OF_WORD}|[ \\t]{0,5}\\([ \\t]{0,5}${KINDS}[ \\t]{0,5}\\))`;
// Anotação entre parênteses antes dos dois-pontos: "senha (gov.br): X". Só letras, porque a própria senha pode vir assim.
const NOTE = `\\((?![ \\t]{0,5}${STATUS})[\\p{L} .-]{1,40}\\)`;
const MODEL = '[ \\t]{1,5}\\p{L}{1,3}\\d{1,3}(?![\\p{L}\\d_-])';
const VERB = '[ \\t]{1,5}(?:é|e|era|foi|será|são|eram|is|was)(?![\\p{L}\\d_-])';
const PHRASE_AND_SEPARATOR = new RegExp(`(?<![\\p{L}\\d_])((?:senhas?|passwords?|segredos?|tokens?|chaves?|pin|credencia(?:l|is))(?=[ \\t(])(?:${OWNER}|${KIND}|${MODEL}|[ \\t]{0,5}${NOTE}){0,5}(?:${VERB})?)(\\\\{0,3}["'\`]?[ \\t]{0,5}(?:[-=]>|\u2192|[:=])\\s{0,5})`, 'giu');
// A mesma frase sem separador: "a senha do usuario e X", "a senha dele é X", "senha provisória X".
const LOOSE_PHRASE = new RegExp(`(?<![\\p{L}\\d_])(tokens?|senhas?|passwords?|passwd|secret|segredos?|cookie|api[ _-]?key|chaves?|pin)((?:(?:${OWNER}){1,4}(?:${KIND}|${MODEL}){0,2}${VERB}|(?:${KIND}){1,2}(?:${VERB})?|${VERB}|[ \\t]{1,5}(?:de acesso|da api|do usuário|incorret[ao]|inválid[ao]|invalid))?[ \\t]{1,5}["'\`]?)(?!${NOTE}[ \\t]{0,5}[:=])([^\\s"'\`<>]+)`, 'giu');
// Qualquer outra frase curta com a senha ("senha de quem assina no PJe - X"): só sai o que tem forma de credencial.
const ANY_WORDS = `(?:[ \\t]{1,5}(?!${STATUS})(?:${NOUN}\\.?|${QUOTED_NOUN})|[ \\t]{0,5}\\((?![ \\t]{0,5}${STATUS})[^()\\n]{1,40}\\)){0,12}`;
const FREE_PHRASE = new RegExp(`(?<![\\p{L}\\d_])((?:senhas?|passwords?|segredos?|tokens?|chaves?|pin|credencia(?:l|is))${ANY_WORDS}?)([ \\t]{0,5}[:=][ \\t]{0,5}|[ \\t]{1,5}[-\\u2013\\u2014][ \\t]{1,5}|[ \\t]{1,5}(?:é|era|foi|será|são|eram|is|was)[ \\t]{1,5})(["'\`]?)([^\\s"'\`<>]+)`, 'giu');
// Valor entre aspas com quebra de linha no meio: só quando as aspas fecham logo adiante e o texto segue como o de um campo.
const CLOSED = '(?=[\\s,;)}\\]]|$)';
// Aspas angulares e curvas, também as que abrem embaixo: «Abc 123», “Abc 123”, „Abc 123“, ‚Abc 123‘.
const CURVED = '[\u00ab\u2039][^\u00bb\u203a\\n]{0,300}[\u00bb\u203a]|[\u201c\u201e\u201f][^\u201c\u201d"\\n]{0,300}[\u201c\u201d"]|[\u2018\u201a\u201b][^\u2018\u2019\\n]{0,300}[\u2018\u2019]';
const SECRET_VALUE = new RegExp(
  `"(?:\\\\[^]|[^"\\\\]){0,300}"${CLOSED}|'(?:\\\\[^]|[^'\\\\]){0,300}'${CLOSED}|\`[^\`]{0,300}\`${CLOSED}|`
  + '\\\\{1,3}"[^\\n]*?(?:\\\\{1,3}"|(?=\\n)|$)'
  + '|"(?:\\\\[^\\n]|[^"\\\\\\n])*(?:"|(?=\\n)|$)'
  + '|\'(?:\\\\[^\\n]|[^\'\\\\\\n])*(?:\'|(?=\\n)|$)'
  + '|`[^`\\n]*(?:`|(?=\\n)|$)'
  + `|${CURVED}`
  + '|[\u201c\u201e][^\\n]*'
  + '|\\[[^\\]]*(?:\\]|$)|\\{[^}]*(?:\\}|$)'
  + '|(?:(?:basic|bearer|digest|token|negotiate|apikey)[ \\t]{1,5})?\\S+', 'iy');

// Verdadeiro, falso, vazio e o que já foi removido ajudam o suporte e não revelam nada.
const HARMLESS_VALUE = /(?:true|false|null|undefined)(?=[\s,;)}\]]|$)|(?:basic|bearer|token|negotiate|apikey)[ \t]+\[removido\]/iy;

// Depois de "senha do gov.br:", a situação da senha ou o erro que veio do portal não são a senha.
// Só nomes de erro conhecidos: `MinhaSenhaError` e `DataKeyError` podem ser a própria senha.
const ERROR_WORDS = '(?:Type|Reference|Range|Syntax|URI|Eval|Aggregate|Internal|Abort|Aborted|Timeout|TimedOut|Network|Security|Invalid(?:State|Access|Token|Credentials?|Request|Response|Certificate|Signature|Grant|Session|Argument)|Not(?:Found|Allowed|Supported|Readable|Implemented)|QuotaExceeded|Data(?:Clone|base)?|Constraint|Operation|Encoding|Decoding|Version|TransactionInactive|ReadOnly|Fetch|Assertion|Validation|Authentication|Authorization|Auth|Permission|PermissionDenied|AccessDenied|Unauthorized|Forbidden|Connection(?:Refused|Reset|Aborted|Closed|Timeout)?|Connect|Closed|Cancel(?:led)?|Key|Value|Index|Attribute|Runtime|Import|Module(?:NotFound)?|File(?:NotFound)?|Memory|OutOfMemory|IO|OS|EOF|J(?:SON|son)(?:Decode|Parse|Syntax)?|UnicodeDecode|UnicodeEncode|SSL|TLS|Certificate|H(?:TTPS?|ttps?)(?:Status|Client|Server|Request|Response)?|Request|Response|ReadTimeout|ConnectTimeout|Client|Server|Service|ServiceUnavailable|Bad(?:Request|Gateway|Response)|Gateway|S(?:QL|ql)(?:ite)?|Storage|Session|SessionExpired|Login|Navigation|Playwright|TargetClosed|Protocol|Parser?|Socket(?:Timeout)?|NullPointer|Illegal(?:Argument|State|Access)|ClassCast|ClassNotFound|InterruptedIO|Interrupted|Unexpected(?:Token|Response)?|Unknown(?:Host)?|Execution|System|Api|API|Axios|DOM)?';
const ERROR_NAME = `${ERROR_WORDS}(?:Error|Exception)|HTTPS?\\/(?:[1-5]\\d\\d|[0-3](?:\\.\\d)?)`;
const STATE = `(?:n[ãa]o[ \\t]{1,5}(?:confere|(?:informad|cadastrad|configurad|encontrad|reconhecid|definid|aceit)[ao]s?)|(?:inv[áa]lid|incorret|errad|expirad|vencid|bloquead|recusad|rejeitad|negad|revogad|vazi|obrigat[óo]ri|desconhecid)[ao]s?|ausentes?)(?=\u2026|\\.{2,3}|[.,;:)!?]?(?:\\s|$))`;
const STATE_VALUE = new RegExp(STATE, 'iyu');
// "senha do gov.br: inválida Abc12345": a situação fica e a senha escrita logo depois sai, também com uma dica no meio
// ("errada, tente X", "expirada; nova: X", "incorreta → X").
const HINT = `(?:(?:[ao][ \\t]{1,5})?(?:tent(?:e|ar|ei)|us(?:e|ar|ei)|utiliz(?:e|ar)|digit(?:e|ar|ei)|inform(?:e|ar|ei)|coloque|troque|mude|senha|nov[ao]|corret[ao]|cert[ao]|valor)${END_OF_WORD}(?:[ \\t]{1,5}(?:com|por|para|[ao]|senha|nov[ao]|corret[ao]|cert[ao]|é|era|foi)${END_OF_WORD}){0,4}[ \\t]{0,5}[:=]?|(?:é|era|foi)${END_OF_WORD})[ \\t]{0,5}`;
const NAMED_STATE = `(?<![\\p{L}\\d_])((?:senhas?|passwords?|segredos?|tokens?|chaves?|pin|credencia(?:l|is))(?:${OWNER}|${KIND}|${MODEL}|[ \\t]{0,5}${NOTE}){0,5}(?:${VERB})?[ \\t]{0,5}(?:[-=]>|\u2192|[:=\\u2013\\u2014-])?[ \\t]{0,5}${STATE}`;
// Reticências contam como separador, com ou sem espaço: "errada… X", "errada...X".
const STATED = `${NAMED_STATE}(?:(?:\u2026|\\.{2,3})[ \\t]{0,5}|[.,;:!?]?[ \\t]{1,5})(?:(?:[-=]>|\u2192)[ \\t]{0,5}|[-\\u2013\\u2014:=][ \\t]{1,5})?(?:${HINT})?`;
const VALUE_AFTER_STATE = new RegExp(`${STATED}["'\`(\u00ab\u201c\u201e]?)([^\\s"'\`<>]+)`, 'giu');
const QUOTED_AFTER_STATE = new RegExp(`${STATED})("[^"\\n]{1,300}(?:"|$)|'[^'\\n]{1,300}'|\`[^\`\\n]{1,300}\`|${CURVED}|[\u00ab\u201c\u201e\u201f][^\\n]{1,300}$)`, 'gimu');
// A senha sozinha na linha seguinte à situação: "senha inválida:\nAbc12345".
const LINE_AFTER_STATE = new RegExp(`${NAMED_STATE}(?:\u2026|[.,;:!?]{1,3})?[ \\t]{0,5}\\n[ \\t]{0,5})("[^"\\n]{1,300}"|'[^'\\n]{1,300}'|${CURVED}|\\S{1,300})(?=[ \\t]*(?:\\n|$))`, 'giu');
const ERROR_VALUE = new RegExp(`(?:${ERROR_NAME})(?=[.,;:)]?(?:\\s|$))`, 'y');

function removeValue(value) {
  const quote = value.match(/^\\{0,3}["'`]/)?.[0] || '';
  if (!quote) return REMOVED;
  if (value === quote + quote) return value;
  return `${quote}${REMOVED}${value.length > quote.length && value.endsWith(quote) ? quote : ''}`;
}

function redactNamedValues(text, pattern, isSecretName) {
  let output = '';
  let copied = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = pattern.lastIndex;
    HARMLESS_VALUE.lastIndex = start;
    if (HARMLESS_VALUE.test(text)) continue;
    SECRET_VALUE.lastIndex = start;
    const value = SECRET_VALUE.exec(text)?.[0];
    if (!value || !isSecretName(match[1], value, { start, separator: match[2] })) continue;
    const plain = /^\s*[:=]\s*$/.test(match[2]) && !/^\\{0,3}["'`]/.test(value);
    output += plain
      ? `${text.slice(copied, start - match[2].length)}: ${REMOVED}`
      : text.slice(copied, start) + removeValue(value);
    copied = start + value.length;
    pattern.lastIndex = copied;
  }
  return output + text.slice(copied);
}

/** O cabeçalho sai até o fim da linha: assim vai junto o segundo cookie de `a=1; b=2`. */
function redactHeader(match, name, separator, value, offset, text) {
  const opening = text[offset - 1];
  const end = opening === '"' || opening === "'" || opening === '`' ? value.indexOf(opening) : -1;
  return `${name}${separator}${REMOVED}${end >= 0 ? redactSecrets(value.slice(end)) : ''}`;
}

/** Sem `:` nem `=`, só sai o que tem forma de credencial: "token expirado" continua legível. */
function redactLooseValue(match, name, link, value) {
  // "senha errada...[removido]": a senha já saiu. Só sai de novo se o resto também tiver forma de credencial.
  if (value.includes(REMOVED)) return looksSecret(value.replaceAll(REMOVED, ' ').replace(/[.,;:!?)\]}\s]+$/, '').trim()) ? `${name}${link}${REMOVED}` : match;
  const core = value.replace(/[.,;:!?)\]}]+$/, '');
  if (/^chaves?$/i.test(name) && /^[ \t]{1,5}(?:inv[áa]lid|incorret)/i.test(link) && isFieldKey(`${name}${link}`, value)) return match;
  return !core.startsWith('[') && looksSecret(core) ? `${name}${link}${REMOVED}${value.slice(core.length)}` : match;
}

/** Data, hora, valor, versão, endereço e número de processo não são credencial, mesmo com número ou sinal no meio. */
const PLAIN_VALUE = /^(?:https?:|R\$|v?\d{1,4}(?:[/:.,-]\d{1,4}){1,5}(?:Z|h|%)?$|\d{1,3}%?$|\d{4}-\d{2}-\d{2}|\d{7}-\d{2}\.|\d{20}$)/i;

/** Nome de erro (`TypeError`), resposta HTTP (`HTTP/401`) e tribunal com a UF (`TJ/RS`, `eproc/TJRS`). */
const UF = 'A[CLMP]|BA|CE|DF|ES|GO|M[AGST]|P[ABEIR]|R[JNORS]|S[CEP]|TO';
const COURT = `(?:TJ|TRE|TRT|JF|MP|DP|PGE|OAB)(?:${UF}|\\d{1,2})?|TJDFT|TJM|TRF[1-6]?|ST[FJM]|TS[ET]|CNJ|CJF|CSJT|MPF|DPU|PGFN|INSS`;
const PLAIN_NAME = new RegExp(`^(?:${ERROR_NAME}|(?:${COURT}|SEEU|SAJ|ESAJ|PROJUDI|EPROC|PJE|eproc|PJe|pje)\\/(?:${UF}|${COURT}))$`);

/** Frase livre: além da forma de credencial, um hífen sozinho ("e-mail", "não-informado") não basta. */
function redactFreePhrase(match, name, link, quote, value) {
  const core = value.replace(/[.,;:!?)\]}]+$/, '');
  if (core.startsWith('[') || core.length < 4 || PLAIN_VALUE.test(core) || PLAIN_NAME.test(core) || !(/\d/.test(core) || /[^\p{L}\d-]/u.test(core) || /[a-z][A-Z]/.test(core))) return match;
  return `${name}${link}${quote}${REMOVED}${value.slice(core.length)}`;
}

/** `ERR_AUTH_401` é código de erro, mesmo com número e sublinhado. */
const ERROR_CODE = /^ERR(?:_[A-Z\d]{1,20}){1,6}$/;
/** "chave inválida: deadlineMode", "chave não encontrada: node_modules/x": aí a chave é o nome de um campo ou de um arquivo. */
const FIELD_KEY = /^chaves?[ \t]/i;
const FIELD_NAME = /^@?[a-z_$][\p{L}_$]*(?:\[\d{0,6}\]|[./:-][\p{L}_$]+)*$/u;
const ACRONYMS = new Set(('api url uri id cpf cnpj cnj oab uf rg cep pis nit json xml html css js csv pdf http https ip dns tls ssl jwt mfa totp otp csrf sql db ui ia pje djen inpi rpi cnis smtp utc iso pix '
  + 'inss rgps rpps bpc loas fgts ctps cbo cnae ibge trf trt tre tj stf stj tst darf gps irpf iss nf nfe nfse crm crc').split(' '));
/** "abcDEFghiJKL" não é nome de campo: tem sequência de maiúsculas que não é sigla, palavra sem vogal ou caixa alternada. */
function looksRandom(name) {
  const parts = name.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+/gu) || [];
  return parts.some(part => !ACRONYMS.has(part.toLowerCase()) && (/^\p{Lu}{2,}$/u.test(part) || (part.length >= 4 && !/[aeiouyáéíóúâêôãõà]/i.test(part))))
    || (parts.length >= 4 && parts.join('').length / parts.length < 2.5);
}
function isFieldKey(before, value) {
  if (!FIELD_KEY.test(before) || /^chaves?[ \t]{1,5}(?:(?:d[aeo]s?|ao|para)[ \t]|\()/i.test(before)) return false;
  // O colchete do fim pode ser do campo ("itens[0]"), da frase ou de um acesso por texto ("itens[0]['nome']").
  const name = value.replace(/[.,;:!?)}]+$|\[$/, '');
  return [name, name.replace(/\]$/, '')].some(candidate => FIELD_NAME.test(candidate) && !looksRandom(candidate));
}

/** Depois da situação, "em 26/12/2026", "TRF4/SC" e "TypeError" ficam; número com letra, maiúscula no meio ou sinal, sai. */
const secretAfterState = core => !core.startsWith('[') && core.length >= 4 && !PLAIN_VALUE.test(core) && !PLAIN_NAME.test(core) && !ERROR_CODE.test(core)
  && (/\d/.test(core) || /[a-z][A-Z]/.test(core) || /[^\p{L}\d./:-]/u.test(core));

function redactAfterState(match, before, value) {
  const core = value.replace(/[.,;:!?)\]}\u00bb\u201c\u201d]+$/, '');
  return secretAfterState(core) && !isFieldKey(before, value) ? `${before}${REMOVED}${value.slice(core.length)}` : match;
}

/** Na linha de baixo, `login.mjs:12` é onde o erro aconteceu; senha entre aspas segue a regra das aspas. */
const SOURCE_POSITION = /^[\w@./-]+\.(?:[cm]?js|ts|py|json|html?)(?::\d+){0,2}\)?$/;
function redactNextLine(match, before, value) {
  if (/^["'\u00ab\u2039\u201c\u201e\u201f\u2018\u201a\u201b]/.test(value)) return redactQuotedAfterState(match, before, value);
  return SOURCE_POSITION.test(value) ? match : redactAfterState(match, before, value);
}

/** Senha de várias palavras entre aspas: sai inteira se alguma tiver forma de credencial. */
function hasSecretWord(quoted) {
  const words = quoted.replace(/^\P{L}?|["'`\u00bb\u203a\u201c\u201d\u2018\u2019]$/gu, match => (/\d/.test(match) ? match : '')).split(/[ \t]+/).map(word => word.replace(/^[(]+|[.,;:!?)\]}]+$/g, '')).filter(Boolean);
  // Em "Abc 123" cada parte é curta: vale a soma delas, se não for frase nem data.
  return words.some(secretAfterState) || (words.length < 4 && words.join('').length >= 4 && words.some(word => /^\d+$/.test(word))
    && !words.some(word => /^(?:em|h[áa]|de|ap[óo]s|at[ée]|mais|faltam?|restam?|erros?|http|https|c[óo]digo|status|linha|coluna|campo|item|etapa|passo|p[áa]gina|n[íi]vel|vers[ãa]o|tentativas?|dias?|minutos?|segundos?|horas?|vez|vezes)$/i.test(word)));
}

function redactQuotedAfterState(match, before, quoted) {
  const core = quoted.slice(1, /["'`\u00bb\u203a\u201c\u201d\u2018\u2019]$/.test(quoted) && quoted.length > 1 ? -1 : undefined);
  if (/^\[removido\]/.test(core) || isFieldKey(before, core) || !hasSecretWord(core)) return match;
  return `${before}${/^["'`]/.test(quoted) ? removeValue(quoted) : REMOVED}`;
}

/** `<password>x</password>`, também com a marcação escapada (`&lt;`). */
function redactTaggedValues(text) {
  let output = '';
  let copied = 0;
  const opening = /(<|&lt;)([A-Za-z_][\w:.-]{0,79})(?:\s[^<>\n]{0,200})?(?:>|&gt;)/g;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    if (!namesSecret(match[2])) continue;
    const start = opening.lastIndex;
    const size = text.slice(start, start + 2_000).indexOf(`${match[1]}/${match[2]}`);
    if (size < 1) continue;
    // `<key>nome</key>` é o campo de um arquivo de configuração; `<key>S3gr3do</key>` pode ser a chave.
    if (/^keys?$/i.test(match[2]) && !looksSecret(text.slice(start, start + size).trim())) continue;
    output += `${text.slice(copied, start)}${REMOVED}`;
    copied = start + size;
    opening.lastIndex = copied;
  }
  return output + text.slice(copied);
}

/** `<input type="password" value="x">` e campo de senha pelo nome, com aspas de qualquer tipo ou sem elas. */
function redactInputValue(match) {
  const secret = /[\s"']type\s{0,5}=\s{0,5}(?:["']|&quot;|&#39;)?password\b/i.test(match)
    || [...match.matchAll(/\s(?:name|id)\s{0,5}=\s{0,5}(?:["']|&quot;|&#39;)?([\w.-]{1,80})/gi)].some(([, name]) => namesSecret(name));
  if (!secret) return match;
  return match.replace(/(\s(?:default)?value\s{0,5}=\s{0,5})(?:(")[^"]*(?:"|$)|(')[^']*(?:'|$)|(&quot;|&#39;)[^]*?(?:\4|$)|[^\s>"']+)/gi,
    (found, name, double, single, escaped) => { const quote = double || single || escaped || '"'; return found === `${name}${quote}${quote}` ? found : `${name}${quote}${REMOVED}${quote}`; });
}

/** `git --user nome:grupo` e `docker run --user 1000:1000` não levam senha; o `curl` na mesma linha leva. */
function redactCommandLogin(match, command, quote, user, password, offset, text) {
  const line = text.slice(text.lastIndexOf('\n', offset) + 1, offset);
  if (!/\bcurl\b/.test(command + line) && /\b(?:git|docker|podman|nerdctl|kubectl|chown|systemd-run)\b/.test(line.slice(-500))) return match;
  return `${command}${quote}${user}:${REMOVED}`;
}

function redactSecrets(text) {
  const headers = text
    .replace(/(?:<|&lt;)input(?=\s)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|(?!&gt;)[^<>"'])*/gi, redactInputValue)
    .replace(/-----BEGIN [A-Z ]{0,40}KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}KEY-----|$)/g, '[chave privada removida]')
    .replace(/\botpauth:\/\/[^\s"'`<>]+/gi, '[otpauth removido]')
    .replace(/(:\/\/)[^\s/@:"']{0,200}:[^\s/@"']{1,200}@/g, '$1[credencial removida]@')
    .replace(/\b((?:proxy-)?authorization)[ \t]{0,5}[:=][ \t]{0,5}(basic|bearer|token|negotiate|apikey)[ \t]{1,5}[^\s"'`]+/gi, `$1: $2 ${REMOVED}`)
    .replace(/\b((?:set-)?cookie2?[ \t]{0,5}:|(?:proxy-)?authorization[ \t]{0,5}[:=])([ \t]{0,5})(?![ \t"'`\\]|(?:(?:basic|bearer|token|negotiate|apikey)[ \t]+)?\[removido\])([^\n]+)/gi, redactHeader)
    .replace(/\b((?:set-)?cookie2?[ \t]{0,5}=[ \t]{0,5})(?!["'`\\])[^\s;"'`]+(?:;[ \t]{0,5}[^\s;"'`]+)*/gi, `$1${REMOVED}`);
  const tagged = redactTaggedValues(headers).replace(QUOTED_AFTER_STATE, redactQuotedAfterState).replace(VALUE_AFTER_STATE, redactAfterState).replace(LINE_AFTER_STATE, redactNextLine);
  const isPhraseSecret = (name, value, { start, separator }) => {
    // "senha -> tela de login" é um caminho; com a frase inteira ou com forma de credencial, é a senha.
    if (/->|\u2192/.test(separator) && !/\s/.test(name) && !looksSecret(value)) return false;
    return [STATE_VALUE, ERROR_VALUE].every(pattern => { pattern.lastIndex = start; return !pattern.test(tagged); });
  };
  const named = redactNamedValues(redactNamedValues(tagged, PHRASE_AND_SEPARATOR, isPhraseSecret), NAME_AND_SEPARATOR, namesSecretFor);
  return named
    .replace(/(\bcurl\b[^\n]{0,500}?[ \t](?:-[uU]|--(?:proxy-)?user)[ \t=]{0,5}|[ \t]--(?:proxy-)?user[ \t=]{1,5})(["']?)([^\s:"']{1,200}):(?!\[removido\])((?<=["'][^\s"':]{1,200}:)[^"'\n]+|[^\s"']+)/g, redactCommandLogin)
    .replace(/^([ \t]*(?:senha|password|pin|token|segredo|chave de acesso)(?:[ \t](?:atual|de acesso))?[ \t]*\n\s{0,5})(\S+)(?=[ \t]*(?:\n|$))/gim, (match, label, value) => redactLooseValue(match, label, '', value))
    .replace(/\b(bearer)([ \t]{1,5})(?!\[)([^\s"'`,;)]+)/gi, `$1$2${REMOVED}`)
    .replace(/\b(basic)([ \t]{1,5})(?=[A-Za-z0-9+/_-]*[A-Z\d=])([A-Za-z0-9+/_-]{8,}={0,2})/gi, `$1$2${REMOVED}`)
    .replace(LOOSE_PHRASE, redactLooseValue)
    .replace(FREE_PHRASE, redactFreePhrase)
    // `docker login -p x` leva senha; `docker run -p 8080:80` leva porta.
    .replace(/(\b(?:(?:docker|podman|nerdctl|buildah|skopeo|oras|helm[ \t]{1,5}registry)[ \t]{1,5}login\b[^\n;&|]{0,500}?[ \t](?:-p[ \t=]{0,5}|--password[ \t=]{1,5})|sshpass[ \t]{1,5}-p[ \t]{0,5}))(?!\[removido\])("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, (match, command, value) => `${command}${removeValue(value)}`)
    .replace(/\beyJ[\w-]{5,}(?:\.[\w-]+){1,2}/g, '[JWT removido]')
    .replace(/\b(?:sk|pk|rk|gh[a-z]|xox[a-z]|whsec|re)[-_][A-Za-z0-9_-]{16,}|\bAIza[\w-]{20,}|\bAKIA[A-Z0-9]{12,}/g, '[credencial removida]');
}

/* ---------- Caminhos de arquivo ---------- */

const FILE_END = '\\.(?:mjs|cjs|jsx?|tsx?|json|pdf|docx?|xlsx?|pptx?|csv|txt|log|exe|dll|zip|rar|7z|png|jpe?g|gif|webp|svg|pfx|p12|pem|crt|cer|key|html?|css|xml|eml|msg|bat|cmd|ps1|sh|ini|env|md|sqlite|db|tmp|bak|odt|rtf|py|node)(?![\\w.])';
// O nome da pasta pode ter espaço (`C:\Users\Maria Silva\...`). Sem extensão conhecida no fim, sai até o fim do trecho.
const WINDOWS_PATH = new RegExp(
  '(?:file:\\/{2,3})?(?:(?<![A-Za-z])[A-Za-z]:[\\\\/]+|(?<![\\w\\\\])\\\\{2,4}[\\w.$-]{1,80}\\\\+)'
  + '(?:[^\\\\/:*?"<>|\\n]{1,255}[\\\\/]+)*'
  + `(?:[^\\\\/:*?"<>|\\n]{1,255}?${FILE_END}|[^\\\\/:*?"<>|\\n]{0,255})`, 'gi');
const PEOPLE_PATH = new RegExp(
  '(?:file:\\/\\/)?(?<![\\w/.])\\/(?:home|Users|mnt|media)\\/'
  + '(?:[^\\/:*?"<>|\\n]{0,254}[^\\/:*?"<>|\\s]\\/)*'
  + `(?:[^\\/:*?"<>|\\n]{1,255}?${FILE_END}|[^\\s'"\`,;)<>]*)`, 'gi');
const SYSTEM_PATH = /(?:file:\/\/)?(?<![\w/.])\/(?:root|var|opt|srv|tmp|etc|usr|private|data)\/[^\s'"`,;)<>]+/g;

function redactPath(match, ...rest) {
  const offset = rest.at(-2);
  const text = rest.at(-1);
  const opening = text[offset - 1];
  // Caminho entre aspas simples ou crases acaba nelas; o que vem depois é texto.
  const end = opening === "'" || opening === '`' ? match.indexOf(opening) : -1;
  return `[caminho removido]${end > 0 ? match.slice(end) : ''}`;
}

/* ---------- Dados pessoais e números de processo ---------- */

function redactPersonalData(text) {
  return replaceSpacedTaxIds(text, () => '[CPF removido]', () => '[CNPJ removido]')
    .replace(/(?<![\w%+-])[A-Za-z0-9._%+-]{1,64}(?:@|%40)[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}\b/g, '[e-mail removido]')
    .replace(/(?<!\d)\d{3}\.?\d{3}\.?\d{3}-\d{2}(?!\d)/g, '[CPF removido]')
    .replace(/(cpf|documento)(\W{0,6})\d{11}(?!\d)/gi, '$1$2[CPF removido]')
    .replace(/(?<!\d)\d{2}\.?\d{3}\.?\d{3}\/\d{4}-?\d{2}(?!\d)/g, '[CNPJ removido]')
    .replace(/(cnpj|documento)(\W{0,6})\d{14}(?!\d)/gi, '$1$2[CNPJ removido]')
    .replace(/(?<!\d)\d{14}(?!\d)/g, digits => (isBareCnpj(digits) ? '[CNPJ removido]' : digits))
    .replace(/(?<!\d)\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}(?!\d)/g, '[CNJ removido]')
    .replace(/(?<!\d)\d{20}(?!\d)/g, '[número com 20 dígitos removido]')
    .replace(/(?<!\d)\d{11}(?!\d)/g, digits => (isBareCpf(digits) ? '[CPF removido]' : digits))
    .replace(/(?<!\d)(?:\+?55\s*)?\(?\d{2}\)?\s*9?\d{4}[-\s]?\d{4}(?!\d)/g, '[telefone removido]')
    // CPF digitado errado também identifica alguém: nenhum número isolado de 11 dígitos segue no relato.
    .replace(/(?<!\d)\d{11}(?!\d)/g, '[número com 11 dígitos removido]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[credencial removida]');
}

function redactOnce(text) {
  return redactPersonalData(redactSecrets(text)
    .replace(WINDOWS_PATH, redactPath)
    .replace(PEOPLE_PATH, redactPath)
    .replace(SYSTEM_PATH, redactPath));
}

export function redactErrorReportText(value, { max = ERROR_REPORT_LIMITS.details } = {}) {
  let text = String(value ?? '').slice(0, MAX_INPUT).replace(/\r\n?/g, '\n').trim();
  // Uma remoção (ou o corte no limite) pode revelar outra ao lado: repete até o texto parar de mudar.
  for (let round = 0; round < 12; round += 1) {
    const next = redactOnce(text).slice(0, max).trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

/** Campos do relato já redigidos: os mesmos na prévia, no código e no registro. */
export function redactErrorReportFields(input = {}) {
  return {
    scope: redactErrorReportText(String(input.scope ?? '').replace(/\s+/g, ' '), { max: ERROR_REPORT_LIMITS.scope }) || 'ATRIUM',
    message: redactErrorReportText(input.message, { max: ERROR_REPORT_LIMITS.message }),
    details: redactErrorReportText(input.details, { max: ERROR_REPORT_LIMITS.details })
  };
}

/** Texto de onde sai o código: mesmo problema, mesmo código. */
export function errorReportCodeBasis({ scope = '', message = '', details = '' } = {}) {
  return [String(scope), String(message), String(details)].join('\u0000');
}

const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Dia do código em horário de Brasília, igual no navegador e no servidor. */
export function errorReportDay(date = new Date()) {
  const when = new Date(date);
  return DAY.format(Number.isFinite(when.getTime()) ? when : new Date()).replace(/-/g, '');
}
