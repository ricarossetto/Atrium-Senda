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

export function maskTaxIds(value) {
  return String(value ?? '')
    .replace(/(?<![\d.])(\d{3})\.\d{3}\.\d{3}-?(\d{2})(?!\d)/g, '$1.***.***-$2')
    .replace(/(?<![\d.])(\d{2})\.\d{3}\.\d{3}\/\d{4}-?(\d{2})(?!\d)/g, '$1.***.***/****-$2')
    .replace(/(cpf\D{0,4})(\d{3})\d{6}(\d{2})(?!\d)/gi, '$1$2.***.***-$3')
    .replace(/(?<![\d.\-/])\d{11}(?![\d]|[.\-/]\d)/g, digits => (isBareCpf(digits) ? `${digits.slice(0, 3)}.***.***-${digits.slice(9)}` : digits));
}
