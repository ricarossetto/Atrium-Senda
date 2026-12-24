/**
 * Guarda do catálogo oficial `configuration.taskDefinitions` no envio do navegador.
 *
 * Qualquer pessoa da equipe pode **incluir** um modelo pelo formulário de tarefa. Trocar,
 * reordenar ou excluir modelo existente é administração do escritório (`settings.manage`).
 */
const MAX_NAME_CHARACTERS = 120;

const normalizedName = value => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .trim();

/**
 * Catálogo que vale para quem não administra o escritório. Só um envio que preserva todos os
 * modelos oficiais, na mesma ordem, e acrescenta modelos novos ao fim é aceito; qualquer outro
 * mantém o catálogo oficial inteiro.
 */
export function protectTaskDefinitions(official, submitted) {
  const current = Array.isArray(official) ? official : [];
  const keepOfficial = { taskDefinitions: structuredClone(current), reverted: true };
  if (!Array.isArray(submitted)) return submitted === undefined && current.length === 0
    ? { taskDefinitions: [], reverted: false }
    : keepOfficial;
  const untouched = current.every((definition, index) => JSON.stringify(definition) === JSON.stringify(submitted[index]));
  if (!untouched) return keepOfficial;
  const names = new Set(current.map(definition => normalizedName(definition?.name)).filter(Boolean));
  const additions = submitted.slice(current.length);
  for (const definition of additions) {
    const name = definition && typeof definition === 'object' && typeof definition.name === 'string' ? definition.name.trim() : '';
    const key = normalizedName(name);
    if (!key || name.length > MAX_NAME_CHARACTERS || names.has(key)) return keepOfficial;
    names.add(key);
  }
  return { taskDefinitions: [...structuredClone(current), ...additions], reverted: false };
}

/** Narrativa de alteração do catálogo que o servidor não aceitou e não pode entrar na auditoria. */
export function describesRevertedCatalogChange(entry) {
  return /^(?:Configuração|Status de configuração) /.test(String(entry?.action || ''))
    && /^taskDefinitions\b/.test(String(entry?.detail || ''));
}
