import { normalizeBounded } from '../bounded-normalize.mjs';

/**
 * Retira o nome de um cliente do título de um processo ("Ação de Fulano contra o INSS" → "Ação contra o INSS").
 * O nome precisa aparecer inteiro: "Ana Lima" não sai de "Ana Lima Souza" nem de "Mariana Lima".
 */
const LETTER = /[a-z0-9]/;
// Palavra de título que pode vir colada ao nome sem fazer parte dele. Fica fora a que também é sobrenome comum (Morais, Câmara).
const TITLE_WORDS = new Set(('acao acoes ajuizada processo inventario cliente autor autora autores reu re reus requerente requerido requerida exequente executado executada reclamante reclamada segurado segurada parte partes espolio '
  + 'execucao cumprimento mandado recurso apelacao agravo embargos caso pasta divorcio alimentos guarda usucapiao revisao revisional beneficio aposentadoria pensao auxilio cobranca indenizacao despejo monitoria procedimento '
  + 'contra versus vs x em no na nos nas com por para sobre e ou inss uniao estado municipio '
  + 'pedido pedidos sentenca acordao audiencia pericia laudo contrato contratos rescisao concessao conversao sucessao divisao apreensao partilha heranca testamento arrolamento curatela tutela alvara '
  + 'impugnacao replica defesa denuncia queixa inquerito paternidade maternidade posse possessoria reivindicatoria declaratoria anulatoria rescisoria regressiva '
  + 'civil civel criminal penal trabalhista previdenciaria previdenciario tributaria tributario fiscal familia consumidor contratual processual patrimonial comercial ambiental eleitoral administrativo administrativa imobiliaria bancaria bancario judicial extrajudicial especial comum federal estadual '
  + 'dano danos moral material materiais estetico esteticos verbas horas ferias salario salarios fgts loas bpc rural urbana invalidez doenca acidente idade tempo morte incapacidade deficiencia '
  + 'emprestimo financiamento divida dividas titulo cheque duplicata imovel terreno veiculo aluguel condominio plano medicamento transito '
  + 'cancelamento restabelecimento reconhecimento levantamento requerimento julgamento pagamento parcelamento licenciamento atendimento consulta parecer documentos '
  + 'registro certidao liminar cautelar penhora leilao falencia credito creditos visitas busca nulidade obrigacao contas herdeiro herdeiros herdeira viuva outro outros outra outras urgente '
  // Parte contrária que costuma vir colada ao nome. A empresa fora da lista é lida como sobrenome.
  + 'banco bradesco itau unibanco santander nubank banrisul caixa bmg sicredi sicoob serasa correios empresa companhia seguradora construtora financeira cooperativa prefeitura').split(' '));
// "Reintegração", "Manutenção", "Execução": ato processual. "Falcão" e "Assumpção" não terminam assim, e os nomes que
// terminam, quase todos de devoção ("Coração de Jesus", "Exaltação da Cruz"), ficam na lista.
const NAMED_ACT = /(?:[aiu]|en|un|ep)c(?:ao|oes)$/;
const ACT_SURNAMES = new Set(('conceicao assuncao ascencao anunciacao encarnacao purificacao apresentacao consolacao visitacao salvacao redencao ressurreicao '
  + 'coracao exaltacao concepcao adoracao oracao coroacao consagracao transfiguracao santificacao glorificacao imaculacao aparicao bencao devocao afeicao').split(' '));
const isTitleWord = word => TITLE_WORDS.has(word) || (NAMED_ACT.test(word) && !ACT_SURNAMES.has(word));
// "Morais" é sobrenome, menos em "Danos morais Ana Lima".
const MORAL_DAMAGES = /(?:^|[^a-z0-9])danos?\s+morais\s*$/;
const LONGEST_TITLE = 1_000;
const PARTICLE = /^(?:de|da|do|das|dos)$/;

/** Cada caractere sem acento e em minúscula, sem mudar o tamanho do texto. */
const plain = text => [...text].map(char => {
  const base = normalizeBounded(char, 'NFD')[0]?.toLowerCase() || ' ';
  return base.length === char.length ? base : char;
}).join('');
const wordsOf = text => plain(normalizeBounded(text, 'NFC')).split(/[^a-z0-9]+/).filter(Boolean);

function nextWord(text, normalized, start, step) {
  let index = start;
  while (/\s/.test(text[index] || '')) index += step;
  if (index === start || !LETTER.test(normalized[index] || '')) return '';
  let end = index;
  while (LETTER.test(normalized[end + step] || '')) end += step;
  return text.slice(Math.min(index, end), Math.max(index, end) + 1);
}

/**
 * O nome continua para este lado? "Souza" em "Ana Lima Souza" sim; "contra", "Inventário" ou um traço, não. Palavra em
 * minúscula só conta se o próprio nome estiver em minúsculas (`lower`): aí a caixa não diz nada.
 */
function continues(text, normalized, start, step, lower) {
  let word = nextWord(text, normalized, start, step);
  if (!word || (step < 0 && MORAL_DAMAGES.test(normalized.slice(0, start + 1)))) return false;
  if (step > 0 && PARTICLE.test(plain(word))) {
    const after = normalized.indexOf(plain(word), start) + word.length;
    word = nextWord(text, normalized, after, step);
  }
  const known = plain(word);
  return /^[a-z]/.test(known) && (lower || word[0] !== word[0].toLowerCase()) && !isTitleWord(known) && !PARTICLE.test(known);
}

/** Título sem o nome; o mesmo texto quando ele não aparece. Vazio quando só havia o nome. */
export function withoutClientName(title, name) {
  const words = wordsOf(String(name || ''));
  if (!words.length || words.join('').length < 3) return title;
  let text = normalizeBounded(String(title || ''), 'NFC');
  const pattern = new RegExp(words.join('[^a-z0-9]+'), 'g');
  if (text.length > LONGEST_TITLE) {
    // Texto que não é título: o nome sai de uma vez, sem reler o que sobra a cada retirada.
    const normalized = plain(text);
    let kept = '';
    let last = 0;
    for (const found of normalized.matchAll(pattern)) {
      const end = found.index + found[0].length;
      if (LETTER.test(normalized[found.index - 1] || '') || LETTER.test(normalized[end] || '')) continue;
      kept += text.slice(last, found.index);
      last = end;
    }
    return last ? (kept + text.slice(last)).trim() : title;
  }
  let changed = false;
  for (let from = 0; ;) {
    const normalized = plain(text);
    pattern.lastIndex = from;
    const found = pattern.exec(normalized);
    if (!found) break;
    const start = found.index;
    const end = start + found[0].length;
    const written = text.slice(start, end);
    const lower = written === written.toLowerCase();
    if (LETTER.test(normalized[start - 1] || '') || LETTER.test(normalized[end] || '') || continues(text, normalized, end, 1, lower) || continues(text, normalized, start - 1, -1, lower)) {
      from = end;
      continue;
    }
    // Sai junto o que só existia por causa do nome: "de", "Sr.", aspas e o separador que sobraria.
    const before = text.slice(0, start).replace(/[\s"'“”‘’«»([]+$/u, '')
      .replace(/(?:^|\s)(?:d[eao]s?\s+)?(?:sra?|dra?)\.?$/iu, '').replace(/(?:^|\s)(?:de|da|do|das|dos|por|e|em nome de|em favor de)$/iu, '');
    const after = text.slice(end).replace(/^["'“”‘’«»)\]]+/u, '');
    text = before ? `${before.replace(/[\s\-–—:·|/,]+$/u, '')} ${after.trim()}` : after.replace(/^[\s\-–—:·|/,.]+/u, '').replace(/^(?:e|x|vs\.?|versus|contra(?:\s+[oa]s?)?)\s+/iu, '');
    text = text.replace(/\s+([,.;:)])/gu, '$1').replace(/\s{2,}/g, ' ').trim();
    changed = true;
    from = 0;
  }
  return changed ? text.replace(/[\s\-–—:·|/,]+$/u, '') : title;
}
