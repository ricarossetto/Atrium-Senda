/**
 * Nome de modelo de tarefa, com a mesma leitura na tela e no servidor.
 *
 * Caracteres de controle, de largura zero e preenchedores em branco não aparecem para quem lê:
 * dois nomes que só diferem por eles são o mesmo nome no catálogo.
 */
export const MAX_TASK_MODEL_NAME = 120;

const CONTROL_SPACES = /[\t\n\v\f\r]+/g;
// \u2800 e os três preenchedores do hangul ocupam espaço sem desenhar nada.
const INVISIBLE = /[\p{Cc}\p{Cf}\u034f\u115f\u1160\u2800\u3164\ufe00-\ufe0f\uffa0]/gu;

/** Nome como a pessoa o vê: sem caracteres invisíveis e com espaços simples. */
export function visibleTaskModelName(value) {
  return String(value ?? '')
    .replace(CONTROL_SPACES, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Chave de comparação: ignora caixa, acentos e formas de compatibilidade do Unicode. */
export function taskModelNameKey(value) {
  return visibleTaskModelName(value).normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').toLowerCase().trim();
}
