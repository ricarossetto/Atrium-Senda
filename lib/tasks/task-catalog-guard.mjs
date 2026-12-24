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
/** Textos de um modelo incluído pela equipe e o modelo inteiro, contados como chegam, sem aparar. */
export const MAX_TASK_MODEL_TEXT = 300;
export const MAX_TASK_MODEL_INSTRUCTIONS = 5_000;
export const MAX_TASK_MODEL_SIZE = 12_000;

/** O limite do nome vale antes de aparar: um milhão de espaços também ocupa o catálogo. */
function fitsLimits(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition) || typeof definition.name !== 'string') return false;
  const limits = { name: MAX_TASK_MODEL_NAME, instructions: MAX_TASK_MODEL_INSTRUCTIONS };
  return Object.entries(definition).every(([field, value]) => typeof value !== 'string' || value.length <= (limits[field] ?? MAX_TASK_MODEL_TEXT))
    && JSON.stringify(definition).length <= MAX_TASK_MODEL_SIZE;
}

/** Palavra que mistura letra latina com alfabeto de desenho parecido: não existe em português e serve para imitar outro nome. */
function mixesAlphabets(name) {
  return (name.match(/[\p{L}\p{M}\p{C}]+/gu) || []).some(word => /\p{Script=Latin}/u.test(word)
    && /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Lisu}]/u.test(word));
}

/**
 * Catálogo que vale para quem não administra o escritório. Só um envio que preserva todos os
 * modelos oficiais, na mesma ordem, e acrescenta poucos modelos novos ao fim é aceito; qualquer
 * outro mantém o catálogo oficial inteiro. `seed` é o catálogo de fábrica que o navegador
 * preenche num escritório ainda sem catálogo: ele não conta como inclusão da pessoa.
 */
export function protectTaskDefinitions(official, submitted, { seed } = {}) {
  const current = Array.isArray(official) ? official : [];
  const keepOfficial = { taskDefinitions: structuredClone(current), reverted: true };
  if (!Array.isArray(submitted)) return submitted === undefined && current.length === 0
    ? { taskDefinitions: [], reverted: false }
    : keepOfficial;
  const untouched = current.every((definition, index) => JSON.stringify(definition) === JSON.stringify(submitted[index]));
  if (!untouched) return keepOfficial;
  const additions = submitted.slice(current.length);
  const factory = new Set(current.length === 0 && Array.isArray(seed) ? seed.map(definition => JSON.stringify(definition)) : []);
  const factoryAdditions = factory.size ? additions.filter(definition => factory.has(JSON.stringify(definition))).length : 0;
  const ownAdditions = additions.length - factoryAdditions;
  if (ownAdditions > MAX_TASK_MODEL_ADDITIONS) return keepOfficial;
  if (ownAdditions > 0 && submitted.length > MAX_TASK_CATALOG_SIZE) return keepOfficial;
  const names = new Set(current.map(definition => taskModelNameKey(definition?.name)).filter(Boolean));
  for (const definition of additions) {
    if (!fitsLimits(definition) || mixesAlphabets(definition.name)) return keepOfficial;
    const key = taskModelNameKey(definition.name);
    if (!key || names.has(key)) return keepOfficial;
    names.add(key);
  }
  return { taskDefinitions: [...structuredClone(current), ...additions], reverted: false };
}
