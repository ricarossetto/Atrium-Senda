/**
 * CSV para planilha em português: separador `;`, vírgula decimal e textos entre aspas.
 *
 * Fonte única das exportações da tela. Texto que a planilha leria como fórmula recebe um apóstrofo,
 * no começo da célula e também depois de `;`, `,`, tabulação ou quebra de linha, porque um programa
 * configurado com outro separador pode dividir a célula nesses pontos.
 */
const NUMBER = /^ *-?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+|\.\d+)?%? *$/;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const DELIMITER = /[;,\t\r\n]/;
const BLANK = /[\s"\u00A0\u200B\uFEFF]/;
// Inclui as formas largas (＝＋－＠), que algumas planilhas também aceitam como início de fórmula.
const FORMULA_SIGN = /[=+\-@|\uFF1D\uFF0B\uFF0D\uFF20]/;
// Tabulação ou retorno de carro no começo também pede apóstrofo: a planilha os descarta e lê o resto.
const RISKY_START = /^[\s"\u200B\uFEFF]*[=+\-@|\uFF1D\uFF0B\uFF0D\uFF20\t\r]/;

function neutralizeFormulas(text) {
  let output = RISKY_START.test(text) ? "'" : '';
  let atStart = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (atStart && FORMULA_SIGN.test(char)) {
      // Valor negativo dentro de um texto ("saldo anterior; -120,50") continua legível.
      const negative = char === '-' && NUMBER.test(text.slice(index, index + 40).split(/[;\t\r\n]/)[0]);
      if (!negative) output += "'";
    }
    output += char;
    atStart = DELIMITER.test(char) || (atStart && BLANK.test(char));
  }
  return output;
}

/** Número com vírgula decimal, sem separador de milhar. */
export function csvNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value).replace('.', ',') : '';
}

export function csvCell(value) {
  if (typeof value === 'number') return csvNumber(value);
  const text = String(value ?? '').replace(CONTROL, '');
  if (!text) return '';
  return NUMBER.test(text) ? text : `"${neutralizeFormulas(text).replaceAll('"', '""')}"`;
}

/** Linhas prontas para gravar. `\uFEFF` no início faz a planilha reconhecer os acentos. */
export function buildCsv(rows) {
  return rows.map(row => row.map(csvCell).join(';')).join('\r\n');
}
