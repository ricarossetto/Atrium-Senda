/**
 * Leitura do código-fonte usada pelas três guardas de `normalize` (`hardening_r39b_r7_acentos_tempo`,
 * `hardening_r39b_r8_normalize` e `hardening_r39b_r9_normalize`). Não é uma suíte.
 */

/**
 * Tira só as linhas inteiras de comentário. Tirar comentário no meio da linha exigiria entender aspas e expressões, e um
 * erro ali esconderia código: assim, na dúvida, a guarda acusa a mais. Linha que começa por "*" só é comentário depois
 * de uma linha que abriu o bloco, e o que vem depois de fechar o bloco continua valendo.
 */
export function withoutComments(source) {
  let isInBlock = false;
  return source.split('\n').filter(line => {
    if (isInBlock) {
      if (line.includes('*/')) {
        isInBlock = false;
        return !/^\s*\*?(?:(?!\*\/).)*\*\/\s*$/.test(line);
      }
      if (/^\s*(?:\*(?:\s|$)|$)/.test(line)) return false;
      // Fora do formato de sempre, pode ser um texto que só parece comentário.
      isInBlock = false;
      return true;
    }
    if (/^\s*\/\//.test(line)) return false;
    if (!/^\s*\/\*/.test(line)) return true;
    isInBlock = !line.includes('*/');
    return !isInBlock && !/^\s*\/\*(?:(?!\*\/).)*\*\/\s*$/.test(line);
  }).join('\n');
}

/** Espaços e comentários entre duas partes, lidos de uma vez: sem devolver nada, para o que vem depois ser conferido uma vez só. */
export const gap = name => String.raw`(?=(?<${name}>(?:\s|/\*(?:(?!\*/)[^])*\*/|//[^\n]*\n)*))\k<${name}>`;

/**
 * Qualquer jeito de alcançar `String.prototype.normalize` escrevendo o nome: `x.normalize(…)`, `x?.normalize`,
 * `….normalize.call(x, …)`, `x['normalize']`, `Reflect.get(x, 'normalize')`, `const { normalize } = x` e
 * `const { normalize: outro } = x`. Lista de `import` ou `export` não conta: ela traz função de outro módulo, que a guarda
 * também lê. Objeto que guarda outra função com esse nome (`{ normalize: normalizeStore }`) também não. `path.normalize`
 * trata caminho de arquivo.
 */
export const NORMALIZE_USE = new RegExp([
  String.raw`(?<!\bpath(?:\s*\.\s*(?:posix|win32))?\s*)\.${gap('n1')}normalize(?![\w$])`,
  String.raw`['"${'`'}]normalize['"${'`'}]`,
  String.raw`(?<!(?:^|[;\n])\s*(?:import|export)\s[^;'"${'`'}()=]*)[{,]${gap('n2')}normalize${gap('n3')}(?=[,}=]|:[^{}]{0,300}\}\s*(?:=(?![=>])|of\b|\)\s*(?:=>|\{)))`
].join('|'), 'g');
