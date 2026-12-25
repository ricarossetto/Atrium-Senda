/**
 * Normaliza texto Unicode com custo proporcional ao tamanho. Ordenar os acentos de uma sequência longa custa o
 * quadrado do tamanho dela, e nenhuma letra usa mais que alguns: os acentos além do trigésimo são descartados.
 */
export const normalizeBounded = (text, form) => text.replace(/(\p{M}{30})\p{M}+/gu, '$1').normalize(form);
