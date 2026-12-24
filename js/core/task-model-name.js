/**
 * Nome de modelo de tarefa, com a mesma leitura na tela e no servidor.
 *
 * Caracteres de controle, de formatação, de uso privado e em branco não aparecem para quem lê, e
 * letras cirílicas ou gregas podem ter o mesmo desenho das latinas: dois nomes que só diferem por
 * isso são o mesmo nome no catálogo.
 */
export const MAX_TASK_MODEL_NAME = 120;

const CONTROL_SPACES = /[\t\n\v\f\r]+/g;
// \p{C}: controle, formatação, uso privado, substitutos soltos e posições sem caractere atribuído.
// Depois, os que o Unicode manda não desenhar e os que ocupam espaço em branco: braile vazio, nota
// sem cabeça, preenchedor khitan, hieróglifos vazios e marcador de objeto.
const INVISIBLE = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800\u{1d159}\u{16fe4}\u{13441}\u{13442}\ufffc]/gu;
// Pares de letra parecida e letra latina.
const LOOKALIKES = new Map((
  'АA ВB ЕE КK МM НH ОO РP СC ТT УY ХX ІI ЈJ ЅS ҺH ԚQ ԜW аa вb еe кk мm нh оo рp сc тt уy хx іi јj ѕs һh ԁd ԛq ԝw ѵv ӏl '
  + 'ΑA ΒB ΕE ΖZ ΗH ΙI ΚK ΜM ΝN ΟO ΡP ΤT ΥY ΧX αa ιi κk νv οo ρp τt υu χx ϲc ϳj ıi ɑa ɡg ȷj'
).split(' ').map(pair => [...pair]));

/** Nome como a pessoa o vê: sem caracteres invisíveis e com espaços simples. */
export function visibleTaskModelName(value) {
  return String(value ?? '')
    .replace(CONTROL_SPACES, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Chave de comparação: ignora caixa, acentos, formas de compatibilidade, tipo de traço e letras de mesmo desenho. */
export function taskModelNameKey(value) {
  return visibleTaskModelName(value).normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[\p{Pd}\u2043\u2212]/gu, '-').replace(/[\u0131\u0237-\u0261\u0370-\u052f]/g, letter => LOOKALIKES.get(letter) ?? letter)
    .replace(/\s+/g, ' ').toLowerCase().trim();
}
