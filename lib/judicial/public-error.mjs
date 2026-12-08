/**
 * ATRIUM — Mensagens públicas fixas para erros das coletas judiciais.
 *
 * O texto de exceções, respostas remotas, `innerText` de página ou credenciais
 * nunca chega à mensagem pública: o código conhecido escolhe uma frase local e
 * código desconhecido vira o código genérico da fonte. Só o status HTTP numérico
 * (100 a 599) é acrescentado.
 */
export function createPublicErrorSanitizer(messages, fallbackCode) {
  if (!Object.hasOwn(messages, fallbackCode)) throw new TypeError('Código genérico sem mensagem pública.');
  return function sanitizePublicError(error) {
    const code = Object.hasOwn(messages, error?.code) ? error.code : fallbackCode;
    const status = error?.statusCode;
    const suffix = Number.isInteger(status) && status >= 100 && status <= 599 ? ` HTTP ${status}.` : '';
    return { code, message: `${messages[code]}${suffix}`, ...(suffix ? { statusCode: status } : {}) };
  };
}
