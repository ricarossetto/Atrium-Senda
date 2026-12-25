import { MAX_TASK_MODEL_NAME, taskModelNameKey, taskModelNameKeys, visibleTaskModelName } from '../../js/core/task-model-name.js';
import { limitMarks, normalizeBounded } from '../bounded-normalize.mjs';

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

/** O nome de um modelo oficial não tem limite de tamanho, e a comparação dele normaliza os acentos. */
const nameKeys = name => taskModelNameKeys(limitMarks(visibleTaskModelName(name)));

const LATIN = /\p{Script=Latin}/u;
/** Letra ou algarismo de outro alfabeto. */
const FOREIGN = /(?![\p{Script=Latin}0-9])(?:\p{Nd}|\p{Nl}|(?!\p{Script=Common})\p{L})/gu;
/**
 * Alfabetos em uso corrente, que podem aparecer em palavra inteira ao lado do português. O chinês,
 * o japonês e o coreano se misturam na mesma palavra; os algarismos arábico-índicos são \p{Common}.
 */
const CURRENT_SCRIPTS = [
  /\p{Script=Greek}/u, /\p{Script=Cyrillic}/u, /\p{Script=Armenian}/u, /\p{Script=Georgian}/u, /\p{Script=Hebrew}/u, /[\p{Script=Arabic}\p{Script=Common}]/u,
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u, /\p{Script=Thai}/u, /\p{Script=Devanagari}/u
];
/**
 * Ideogramas de poucos traços que lembram letra latina, algarismo, moldura ou traço: molduras e
 * voltas (O, B, 8), ângulos e colchetes (C, L, U, n), hastes e cruzes (I, T, t, K), curvas (S, Z, 5)
 * e formas abertas (A, H, W, X, Y, E, P, R). A lista é fechada; os demais são aceitos sozinhos.
 */
const LATIN_LIKE_HAN = '口囗日曰目回吕呂' + '匚匸冂凵乚几厂' + '一丨丿丶亅亠丁丄丅工十卜七匕千' + '己已巳弓乙乃乇丂' + '人入八卂廾廿卄山屮乂㐅乀乁丫彐巨尸卩尺';
/**
 * Letra que não lembra letra latina nem algarismo e por isso pode aparecer sozinha: as gregas dos
 * símbolos, as cirílicas sem par latino e os ideogramas fora da lista acima.
 */
const DISTINCT_LETTER = new RegExp(String.raw`[\p{Script=Greek}БГДЖИЛПЦШЩЫЮЯджилпцщыюя]|(?![${LATIN_LIKE_HAN}])(?=\p{L})\p{Script=Han}`, 'u');
/** "μg", "μm", "μmol": o prefixo grego de unidade de medida é escrita comum. */
const MICRO_UNIT = /(?<!\p{L})\u03bc(?=[A-Za-z]{1,3}(?!\p{L}))/gu;
/** "β2microglobulina", "α1antitripsina": letra grega minúscula seguida de número, no começo da palavra. */
const GREEK_PREFIX = /(?<![\p{L}\p{N}])[α-ω](?=[0-9])/gu;

/** Alfabeto da palavra sem letra latina; `null` quando mistura alfabetos ou usa um fora de uso corrente. */
function foreignScript(letters) {
  const script = CURRENT_SCRIPTS.find(candidate => candidate.test(letters[0]));
  if (!script || !letters.every(letter => script.test(letter))) return null;
  // Algarismo e letra na mesma palavra ("๐ร", "०ऽ") desenham palavra latina.
  return letters.some(letter => /\p{Nd}/u.test(letter)) && letters.some(letter => /\p{L}/u.test(letter)) ? null : script;
}

/**
 * Nome em letra latina com caractere de outro alfabeto onde o português não usa: dentro da
 * palavra, sozinho no lugar de um "o" ou "e", em palavra que mistura alfabetos ou de alfabeto fora
 * de uso corrente. Serve para imitar outro nome. São aceitas a palavra inteira em outro alfabeto
 * ("Procuração (доверенность в суд)") e a letra sozinha que não lembra uma latina ("Fator β",
 * "Contato 李"); a comparação dos nomes já iguala as de mesmo desenho.
 */
function imitatesLatin(name) {
  const text = normalizeBounded(visibleTaskModelName(name), 'NFKD').replace(/\p{M}/gu, '').replace(MICRO_UNIT, 'u').replace(GREEK_PREFIX, '');
  if (!LATIN.test(text)) return false;
  const words = [];
  for (const word of text.match(/[\p{L}\p{N}]+/gu) || []) {
    const letters = word.match(FOREIGN) || [];
    const script = letters.length ? foreignScript(letters) : undefined;
    if (script === null || (script && LATIN.test(word))) return true;
    words.push({
      script,
      // Palavra só com letras de desenho latino ("ԁо") não prova que o trecho está em outro alfabeto.
      whole: letters.length > 1 && taskModelNameKey(word).search(FOREIGN) >= 0,
      imitation: letters.length === 1 && !DISTINCT_LETTER.test(letters[0])
    });
  }
  // Letra que lembra uma latina só vale dentro de um trecho no mesmo alfabeto: o "в" de "доверенность в суд".
  const besideWholeWord = (index, step) => {
    for (let next = index + step; words[next]?.script === words[index].script; next += step) if (words[next].whole) return true;
    return false;
  };
  return words.some((word, index) => word.imitation && !besideWholeWord(index, -1) && !besideWholeWord(index, 1));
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
  const names = new Set(current.flatMap(definition => nameKeys(definition?.name)));
  for (const definition of additions) {
    if (!fitsLimits(definition) || imitatesLatin(definition.name)) return keepOfficial;
    const keys = nameKeys(definition.name);
    if (keys.length === 0 || keys.some(key => names.has(key))) return keepOfficial;
    for (const key of keys) names.add(key);
  }
  return { taskDefinitions: [...structuredClone(current), ...additions], reverted: false };
}
