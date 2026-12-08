/**
 * ATRIUM — Extração conservadora de localidade/comarca e detecção de 2º grau / tribunais superiores.
 *
 * Módulo puro (zero DOM): evita falsos positivos de "Cadastro incompleto: comarca" em processos de
 * 2º grau/tribunais superiores e quando o próprio nome do órgão já declara a comarca ou subseção.
 */

const SECOND_INSTANCE_PORTAL_RE = /-2g$/i;
const SECOND_INSTANCE_SOURCE_RE = /\b2[ºo°]?\s*grau\b|\b2g\b/i;
const SECOND_INSTANCE_COURT_RE = /\b(2G|2[ºo°]\s*Grau|C[âa]mara|Turma(?:\s+Recursal)?|Presid[êe]ncia|Vice-Presid[êe]ncia|Gab\.|Desembargador|STJ|STF|TST|TSE|[ÓO]rg[ãa]o\s+Especial|Tribunal\s+Pleno|Coordenadoria)\b/i;
const SECOND_INSTANCE_CNJ_ORIGINS = new Set(['0000', '7000', '9000']);

const REJECTED_LOCALITY_RE = /^(?:justi[çc]a|n[úu]cleo|federal|estadual|trabalho|fazenda|fam[ií]lia|inf[âa]ncia|capital\s+do|c[ií]vel|criminal|registros|juizado|comarca)$/i;
const LOWER_WORDS = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeLocalityCasing(value) {
  const trimmed = cleanText(value).replace(/[-–|,./]+$/g, '').trim();
  if (!trimmed) return '';
  const hasLower = /[a-zà-ÿ]/.test(trimmed);
  if (hasLower) return trimmed;
  return trimmed
    .toLocaleLowerCase('pt-BR')
    .split(' ')
    .map((word, index) => {
      if (!word) return '';
      if (index > 0 && LOWER_WORDS.has(word)) return word;
      return word[0].toLocaleUpperCase('pt-BR') + word.slice(1);
    })
    .join(' ');
}

function acceptLocality(raw) {
  const cleaned = normalizeLocalityCasing(raw);
  if (!cleaned || cleaned.length < 2 || /^\d+$/.test(cleaned)) return '';
  if (REJECTED_LOCALITY_RE.test(cleaned)) return '';
  return cleaned;
}

/** Retorna true quando o processo pertence a 2º grau ou tribunal superior (sem comarca). */
export function isSecondInstanceOrSuperior(record) {
  if (!record || typeof record !== 'object') return false;
  if (SECOND_INSTANCE_PORTAL_RE.test(cleanText(record.portalId))) return true;
  if (SECOND_INSTANCE_SOURCE_RE.test(cleanText(record.source))) return true;
  const combined = [record.court, record.courtUnit, record.judicialUnit]
    .map(cleanText)
    .filter(Boolean)
    .join(' ');
  if (combined && SECOND_INSTANCE_COURT_RE.test(combined)) return true;
  const digits = String(record.number || record.processNumber || '').replace(/\D/g, '');
  if (digits.length === 20 && SECOND_INSTANCE_CNJ_ORIGINS.has(digits.slice(16, 20))) return true;
  return false;
}

/** Extrai comarca/localidade declarada no texto do órgão julgador. Sem palpite quando ambíguo. */
export function extractLocalityFromCourt(recordOrText) {
  const candidates = typeof recordOrText === 'string'
    ? [cleanText(recordOrText)]
    : [recordOrText?.court, recordOrText?.courtUnit, recordOrText?.judicialUnit].map(cleanText).filter(Boolean);

  for (const text of candidates) {
    if (!text) continue;
    const explicit = text.match(/\bComarca\s+d[eoa]s?\s+([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\s.'-]{1,50}?)(?:\s*[-–/]\s*[A-Z]{2})?(?:\s*[-–|·,]|$)/i);
    if (explicit) {
      const hit = acceptLocality(explicit[1]);
      if (hit) return hit;
    }
    if (/\bComarca\s+da\s+Capital\b/i.test(text)) {
      return 'Capital';
    }
    const specialized = text.match(/\bVara\s+(?:do\s+Trabalho|Federal(?:\s+C[ií]vel(?:\s+e\s+Criminal)?)?)\s+d[eo]\s+([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\s.'-]{1,45}?)(?:\s*[-–/]\s*[A-Z]{2})?(?:\s*[-–|·,]|$)/i);
    if (specialized) {
      const hit = acceptLocality(specialized[1]);
      if (hit) return hit;
    }
    const forum = text.match(/\b(?:Subse[çc][ãa]o\s+Judici[áa]ria|SSJ|Foro(?:\s+Central)?)\s+d[eoa]\s+([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\s.'-]{1,45}?)(?:\s*[-–/]\s*[A-Z]{2})?(?:\s*[-–|·,]|$)/i);
    if (forum) {
      const hit = acceptLocality(forum[1]);
      if (hit) return hit;
    }
    const tjCity = text.match(/\bTJ[A-Z]{2}\s*·\s*([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\s.'-]{2,35}?)\s+-\s+(?:UPJ|\d+[ªº]?\s*(?:UPJ|Vara)|Vara|Juizado|Central)\b/);
    if (tjCity) {
      const hit = acceptLocality(tjCity[1]);
      if (hit) return hit;
    }
  }
  return '';
}
