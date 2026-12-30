/**
 * Normaliza texto Unicode com custo proporcional ao tamanho. Ordenar os acentos de uma sequência longa custa o
 * quadrado do tamanho dela, e nenhuma letra usa mais que alguns: os acentos além do trigésimo são descartados.
 *
 * Todo texto de pessoa, documento ou tribunal lido no servidor passa por aqui, e nunca direto por `normalize`.
 */

/** U+FF9E e U+FF9F (sinais de som do katakana estreito) contam como letra, mas viram acento em NFKC e NFKD. */
const LONG_MARK_RUN = /([\p{M}\uff9e\uff9f]{30})[\p{M}\uff9e\uff9f]+/gu;

/** Só o corte, para quando a normalização acontece em outro módulo. */
export const limitMarks = text => text.replace(LONG_MARK_RUN, '$1');

export const normalizeBounded = (text, form) => limitMarks(text).normalize(form);
