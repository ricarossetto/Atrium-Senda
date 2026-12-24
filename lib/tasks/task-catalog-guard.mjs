import { MAX_TASK_MODEL_NAME, taskModelNameKey, visibleTaskModelName } from '../../js/core/task-model-name.js';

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

const LATIN = /\p{Script=Latin}/u;
/** Letra ou algarismo de outro alfabeto. */
const FOREIGN = /(?![\p{Script=Latin}0-9])(?:\p{Nd}|\p{Nl}|(?!\p{Script=Common})\p{L})/gu;
/** Alfabetos em uso corrente, que podem aparecer em palavra inteira ao lado do português. */
const CURRENT_SCRIPT = /[\p{Script=Common}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Devanagari}]/u;
/** "μg", "μm", "μmol": o prefixo grego de unidade de medida é escrita comum. */
const MICRO_UNIT = /(?<!\p{L})\u03bc(?=[A-Za-z]{1,3}(?!\p{L}))/gu;

/**
 * Nome em letra latina com caractere de outro alfabeto onde o português não usa: dentro da
 * palavra, sozinho no lugar de um "o" ou "e", ou de alfabeto fora de uso corrente. Serve para
 * imitar outro nome. Palavra inteira em outro alfabeto ("Procuração (доверенность)") e letra
 * grega sozinha ("Fator β") são aceitas; a comparação dos nomes já iguala as de mesmo desenho.
 */
function imitatesLatin(name) {
  const text = visibleTaskModelName(name).normalize('NFKD').replace(/\p{M}/gu, '').replace(MICRO_UNIT, 'u');
  if (!LATIN.test(text)) return false;
  let alone = false;
  let wholeWord = false;
  for (const word of text.match(/[\p{L}\p{N}]+/gu) || []) {
    const foreign = word.match(FOREIGN) || [];
    if (foreign.length === 0) continue;
    if (LATIN.test(word) || foreign.some(letter => !CURRENT_SCRIPT.test(letter))) return true;
    if (foreign.length > 1) wholeWord = true;
    else if (!/\p{Script=Greek}/u.test(foreign[0])) alone = true;
  }
  return alone && !wholeWord;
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
    if (!fitsLimits(definition) || imitatesLatin(definition.name)) return keepOfficial;
    const key = taskModelNameKey(definition.name);
    if (!key || names.has(key)) return keepOfficial;
    names.add(key);
  }
  return { taskDefinitions: [...structuredClone(current), ...additions], reverted: false };
}
