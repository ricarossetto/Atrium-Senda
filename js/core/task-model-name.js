/**
 * Nome de modelo de tarefa, com a mesma leitura na tela e no servidor.
 *
 * Caracteres de controle, de formatação, de uso privado e em branco não aparecem para quem lê, e
 * letras de outros alfabetos podem ter o mesmo desenho das latinas: dois nomes que só diferem por
 * isso são o mesmo nome no catálogo.
 */
export const MAX_TASK_MODEL_NAME = 120;

const CONTROL_SPACES = /[\t\n\v\f\r]+/g;
// \p{C}: controle, formatação, uso privado, substitutos soltos e posições sem caractere atribuído.
// Depois, os que o Unicode manda não desenhar e os que ocupam espaço em branco: braile vazio, nota
// sem cabeça, preenchedor khitan, hieróglifos vazios e marcador de objeto.
const INVISIBLE = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800\u{1d159}\u{16fe4}\u{13441}\u{13442}\ufffc]/gu;
// Letra ou algarismo e os caracteres com o mesmo desenho: versaletes e letras latinas de fonética,
// e letras gregas, cirílicas, armênias, georgianas, coptas, lisu e cherokee. Seleção feita a partir
// da tabela pública de confundíveis do Unicode (UTS #39). "μ" fica com "u": "10 μg" é "10 ug".
const LOOKALIKES = new Map(Object.entries({
  a: 'ɑΑαАаᎪᴀꓮꭤ',
  b: 'ƄʙΒВЬвᏏᏴⲂꓐꞴ',
  c: 'ϲСсᏟᲃᴄⲤⲥꓚ',
  d: 'ԁᎠᏧᴅꓒꓓ',
  e: 'ΕЕеҽᎬᴇꓰꬲ',
  f: 'ƒʄϜքẝꓝꜰꞘꞙꬵ',
  g: 'ƍɡɢԌցᏀᏳᶃꓖ',
  h: 'ʜΗНнҺһհႹᎻᏂⲎꓧ',
  i: 'ıƖɩɪΙιІіւᎥⲒⲓꓲꙇꞮꟾ',
  j: 'ȷͿϳЈјյᎫᴊꓙꞲ',
  k: 'ΚκКкᏦᴋⲔꓗ',
  l: 'ǀʟӀӏᏞⳐꓡꞁ',
  m: 'ΜϺМмᎷᴍⲘꓟ',
  n: 'ɴΝոռⲚꓠ',
  o: 'ΟοσϭОоՕօჿᲂᲿᴏᴑⱺⲞⲟꓳꬽ',
  p: 'ƿΡρϸРрᏢᴘᴩⲢⲣⳎⳏꓑ',
  q: 'Ԛԛգզꞯ',
  r: 'ƦɌʀгᎡᏒᴦⲅꓣꭇꭈ',
  s: 'ςƽЅѕՏႽჽᏕᏚᲽꓢꜱ',
  t: 'ΤτТтᎢᴛⲦꓔ',
  u: 'ʋμυՍսᴜꓴꞟꭎꭒ',
  v: 'νѴѵᏙᴠꓦ',
  w: 'ɯшѡԜԝաᎳᏔᴡⲽꓪꟺ',
  x: 'ΧχХхⲬꓫꞳ',
  y: 'ɣʏΥγУуҮүყᎩᎽᶌỿⲨⲩꓬꭚ',
  z: 'ΖჍᏃᴢⱫⱬⲌⲍⴭꓜ',
  2: 'ƧϨჇᲷꙄꝚ',
  3: 'ƷȜЗзӠՅᲕⲜⳄⳌꝪꞫ',
  4: 'Ꮞ',
  5: 'Ƽ',
  6: 'ϬбᏮⳒⳓⳜ',
  7: 'ᲄ',
  8: 'Ȣȣ',
  9: 'ⳊⳋꝮꝯ'
}).flatMap(([latin, letters]) => [...letters].map(letter => [letter, latin])));
// As minúsculas cherokee têm o desenho das maiúsculas, em tamanho menor.
const CHEROKEE_SMALL = /[\u13f8-\u13fd\uab70-\uabbf]/g;

/** Nome como a pessoa o vê: sem caracteres invisíveis e com espaços simples. */
export function visibleTaskModelName(value) {
  return String(value ?? '')
    .replace(CONTROL_SPACES, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Nome sem acentos, formas de compatibilidade nem diferença de traço, ainda com a caixa original. */
function plainName(value) {
  return visibleTaskModelName(value).normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[\p{Pd}\u2043\u2212]/gu, '-').replace(/\s+/g, ' ').trim();
}

/** Chave de comparação pelo desenho: ignora caixa, acentos, tipo de traço e letras de mesmo desenho. */
export function taskModelNameKey(value) {
  return plainName(value).replace(CHEROKEE_SMALL, letter => letter.toUpperCase())
    .replace(/[\u0131-\uffff]/g, letter => LOOKALIKES.get(letter) ?? letter)
    .toLowerCase();
}

/**
 * Chaves que identificam o nome; uma em comum basta para ser repetição. A do desenho não basta:
 * "Р" parece "P" nas duas caixas, mas "Г" não parece "r", e "ДОГОВОР" ficaria diferente de
 * "договор". A segunda chave só passa para minúsculas, com uma forma única para o sigma final.
 */
export function taskModelNameKeys(value) {
  return [...new Set([taskModelNameKey(value), plainName(value).toLowerCase().replaceAll('ς', 'σ')])].filter(Boolean);
}

/** Os dois nomes são o mesmo no catálogo. */
export function sameTaskModelName(one, other) {
  const keys = taskModelNameKeys(one);
  return taskModelNameKeys(other).some(key => keys.includes(key));
}
