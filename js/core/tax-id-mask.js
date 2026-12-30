/**
 * Máscara de CPF e CNPJ para textos de registro (auditoria, relato de erro).
 * Módulo único da tela e do servidor. Aplicar duas vezes dá o mesmo resultado.
 */
function validCpf(digits) {
  if (/^(\d)\1{10}$/.test(digits)) return false;
  for (const size of [9, 10]) {
    let sum = 0;
    for (let index = 0; index < size; index += 1) sum += Number(digits[index]) * (size + 1 - index);
    if (((sum * 10) % 11) % 10 !== Number(digits[size])) return false;
  }
  return true;
}

/** CPF sem pontuação só é reconhecido pelos dígitos verificadores: telefone com DDD também tem 11 dígitos. */
export function isBareCpf(digits) {
  return /^\d{11}$/.test(digits) && validCpf(digits);
}

const CNPJ_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

/** CNPJ sem pontuação, também pelos dígitos verificadores: data com hora (`20261226103000`) tem 14 dígitos. */
export function isBareCnpj(digits) {
  if (!/^\d{14}$/.test(digits) || /^(\d)\1{13}$/.test(digits)) return false;
  return [12, 13].every(size => {
    let sum = 0;
    for (let index = 0; index < size; index += 1) sum += Number(digits[index]) * CNPJ_WEIGHTS[index + 13 - size];
    return (sum % 11 < 2 ? 0 : 11 - (sum % 11)) === Number(digits[size]);
  });
}

/**
 * Grupos separados por espaço (também tabulação e espaço não separável), traço, ponto ou barra, ou com
 * separador só em parte deles. Só contam com os dígitos verificadores certos: pode ser uma lista de números.
 */
const GAP = '[^\\S\\n\\r]{0,3}[.\\-/\\u2010-\\u2015]?[^\\S\\n\\r]{0,3}';
const SPACED_CPF = new RegExp(`(?<![\\d.\\-/])\\d{3}${GAP}\\d{3}${GAP}\\d{3}${GAP}\\d{2}(?![\\d]|[.\\-/]\\d)`, 'g');
const SPACED_CNPJ = new RegExp(`(?<![\\d.\\-/])\\d{2}${GAP}\\d{3}${GAP}\\d{3}${GAP}\\d{4}${GAP}\\d{2}(?![\\d]|[.\\-/]\\d)`, 'g');

export function replaceSpacedTaxIds(text, cpf, cnpj) {
  return text
    .replace(SPACED_CNPJ, match => { const digits = match.replace(/\D/g, ''); return isBareCnpj(digits) ? cnpj(digits) : match; })
    .replace(SPACED_CPF, match => { const digits = match.replace(/\D/g, ''); return isBareCpf(digits) ? cpf(digits) : match; });
}

const maskedCpf = digits => `${digits.slice(0, 3)}.***.***-${digits.slice(9)}`;
const maskedCnpj = digits => `${digits.slice(0, 2)}.***.***/****-${digits.slice(12)}`;

export function maskTaxIds(value) {
  return replaceSpacedTaxIds(String(value ?? ''), maskedCpf, maskedCnpj)
    .replace(/(?<![\d.])(\d{3})\.\d{3}\.\d{3}-?(\d{2})(?!\d)/g, '$1.***.***-$2')
    .replace(/(?<![\d.\-/])(\d{3})\d{6}-(\d{2})(?![\d]|[.\-/]\d)/g, '$1.***.***-$2')
    .replace(/(?<![\d.])(\d{2})\.?\d{3}\.?\d{3}\/\d{4}-?(\d{2})(?!\d)/g, '$1.***.***/****-$2')
    .replace(/(cpf\D{0,4})(\d{3})\d{6}(\d{2})(?!\d)/gi, '$1$2.***.***-$3')
    .replace(/(cnpj\D{0,4})(\d{2})\d{10}(\d{2})(?!\d)/gi, '$1$2.***.***/****-$3')
    .replace(/(?<![\d.\-/])\d{14}(?![\d]|[.\-/]\d)/g, digits => (isBareCnpj(digits) ? maskedCnpj(digits) : digits))
    .replace(/(?<![\d.\-/])\d{11}(?![\d]|[.\-/]\d)/g, digits => (isBareCpf(digits) ? maskedCpf(digits) : digits));
}
