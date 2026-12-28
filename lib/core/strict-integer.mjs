/**
 * Leitura estrita de inteiros informados em parâmetros de cálculo.
 *
 * Aceita apenas number inteiro e seguro ou string decimal composta só de dígitos
 * (com espaços nas pontas tolerados), preservando o formulário que envia string
 * numérica. Rejeita booleano, array, objeto, hexadecimal, notação científica e
 * fração, casos em que a coerção silenciosa de Number() mudaria o valor enviado.
 */
export function parseStrictInteger(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}
