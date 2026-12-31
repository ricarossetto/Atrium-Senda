/**
 * Regras puras de situação dos lançamentos financeiros, compartilhadas entre a
 * validação/normalização do servidor e a importação JSON no navegador.
 */
export const VALID_FINANCIAL_ENTRY_STATUSES = new Set([
  'pendente', 'pago', 'paga', 'reembolsado', 'recebido', 'quitado', 'repassado',
  'estornado', 'cancelado', 'parcial', 'vencido'
]);

// Cada lançamento aninhado tem o próprio conjunto de situação: o formulário só oferece
// essas opções, então aceitar o conjunto genérico do topo quebrava a edição e os totais.
export const NESTED_FINANCE_STATUS_RULES = Object.freeze({
  expenses: Object.freeze({
    valid: new Set(['pendente', 'pago', 'reembolsado']),
    fallback: 'pendente',
    aliases: Object.freeze({ paga: 'pago', quitado: 'pago', reembolsada: 'reembolsado' })
  }),
  receipts: Object.freeze({
    valid: new Set(['recebido', 'estornado']),
    fallback: 'recebido',
    aliases: Object.freeze({ pago: 'recebido', paga: 'recebido', quitado: 'recebido', repassado: 'recebido', estorno: 'estornado' })
  }),
  feeInstallments: Object.freeze({
    valid: new Set(['pendente', 'pago']),
    fallback: 'pendente',
    aliases: Object.freeze({ paga: 'pago', quitado: 'pago', repassado: 'pago', recebido: 'pago' })
  })
});

export const NESTED_FINANCE_FIELDS = Object.freeze(['expenses', 'feeInstallments', 'receipts']);

export function normalizeNestedFinanceStatus(field, status) {
  const rule = NESTED_FINANCE_STATUS_RULES[field];
  if (!rule || status === undefined || status === null || status === '') return status;
  if (typeof status === 'string' && rule.valid.has(status)) return status;
  const alias = typeof status === 'string' ? rule.aliases[status] : '';
  return alias && rule.valid.has(alias) ? alias : rule.fallback;
}

/**
 * Normalização para importação JSON: converte situações legadas reconhecidas (alias seguro
 * ou situação do conjunto legado amplo) para o padrão do campo. Valor desconhecido fica
 * intacto para a gravação estrita recusar com 400, em vez de virar padrão em silêncio.
 */
export function normalizeImportedNestedFinanceStatus(field, status) {
  const rule = NESTED_FINANCE_STATUS_RULES[field];
  if (!rule || typeof status !== 'string') return { status, changed: false };
  const trimmed = status.trim();
  if (rule.valid.has(trimmed)) return { status: trimmed, changed: trimmed !== status };
  const alias = rule.aliases[trimmed];
  if (alias && rule.valid.has(alias)) return { status: alias, changed: alias !== status };
  if (VALID_FINANCIAL_ENTRY_STATUSES.has(trimmed)) return { status: rule.fallback, changed: rule.fallback !== status };
  return { status, changed: false };
}
