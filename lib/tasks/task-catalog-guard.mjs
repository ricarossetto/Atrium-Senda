import { MAX_TASK_MODEL_NAME, taskModelNameKey } from '../../js/core/task-model-name.js';

/**
 * Guarda do catálogo oficial `configuration.taskDefinitions` no envio do navegador.
 *
 * Qualquer pessoa da equipe pode **incluir** um modelo pelo formulário de tarefa. Trocar,
 * reordenar ou excluir modelo existente é administração do escritório (`settings.manage`).
 */

/** O formulário inclui um modelo por vez; a folga cobre envios acumulados sem conexão. */
export const MAX_TASK_MODEL_ADDITIONS = 20;
/** Teto do catálogo para inclusões da equipe; quem administra não é limitado por ele. */
export const MAX_TASK_CATALOG_SIZE = 1_000;

/**
 * Catálogo que vale para quem não administra o escritório. Só um envio que preserva todos os
 * modelos oficiais, na mesma ordem, e acrescenta poucos modelos novos ao fim é aceito; qualquer
 * outro mantém o catálogo oficial inteiro. `seed` é o catálogo de fábrica que o navegador
 * preenche num escritório ainda sem catálogo: ele não conta como inclusão da pessoa.
 */
export function protectTaskDefinitions(official, submitted, { seed = [] } = {}) {
  const current = Array.isArray(official) ? official : [];
  const keepOfficial = { taskDefinitions: structuredClone(current), reverted: true };
  if (!Array.isArray(submitted)) return submitted === undefined && current.length === 0
    ? { taskDefinitions: [], reverted: false }
    : keepOfficial;
  const untouched = current.every((definition, index) => JSON.stringify(definition) === JSON.stringify(submitted[index]));
  if (!untouched) return keepOfficial;
  const additions = submitted.slice(current.length);
  const factory = new Set(current.length === 0 ? seed.map(definition => JSON.stringify(definition)) : []);
  const factoryAdditions = factory.size ? additions.filter(definition => factory.has(JSON.stringify(definition))).length : 0;
  const ownAdditions = additions.length - factoryAdditions;
  if (ownAdditions > MAX_TASK_MODEL_ADDITIONS) return keepOfficial;
  if (ownAdditions > 0 && submitted.length > MAX_TASK_CATALOG_SIZE) return keepOfficial;
  const names = new Set(current.map(definition => taskModelNameKey(definition?.name)).filter(Boolean));
  for (const definition of additions) {
    const name = definition && typeof definition === 'object' && typeof definition.name === 'string' ? definition.name.trim() : '';
    if (name.length > MAX_TASK_MODEL_NAME) return keepOfficial;
    const key = taskModelNameKey(name);
    if (!key || names.has(key)) return keepOfficial;
    names.add(key);
  }
  return { taskDefinitions: [...structuredClone(current), ...additions], reverted: false };
}

/** Narrativa de alteração do catálogo que o servidor não aceitou e não pode entrar na auditoria. */
export function describesRevertedCatalogChange(entry) {
  return /^(?:Configuração|Status de configuração) /.test(String(entry?.action || ''))
    && /^taskDefinitions\b/.test(String(entry?.detail || ''));
}
