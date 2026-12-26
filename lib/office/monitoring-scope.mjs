import { officeFirstById } from './same-record.mjs';

const PRIVATE = 'private';
const OFFICE = 'office';

export function normalizeTermScope(term = {}) {
  const scope = String(term.scope || '').toLowerCase() === PRIVATE ? PRIVATE : OFFICE;
  const owner = scope === PRIVATE
    ? String(term.privateOwnerUserId || term.ownerUserId || '').trim()
    : '';
  return {
    ...term,
    scope,
    ...(owner ? { privateOwnerUserId: owner, ownerUserId: owner } : { privateOwnerUserId: undefined, ownerUserId: undefined })
  };
}

export function normalizeMonitoringTerms(terms = []) {
  return (Array.isArray(terms) ? terms : [])
    .filter(term => term && term.active !== false)
    .map(normalizeTermScope);
}

/** Termo que acompanha um processo pelo número CNJ, sem OAB. */
export function isProcessMonitoringTerm(term = {}) {
  return String(term?.type || '').toLowerCase() === 'process';
}

export function monitoringTermProcessDigits(term = {}) {
  return String(term?.processNumber || '').replace(/\D/g, '');
}

export function formatMonitoredProcessNumber(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length !== 20) return digits;
  return `${digits.slice(0, 7)}-${digits.slice(7, 9)}.${digits.slice(9, 13)}.${digits.slice(13, 14)}.${digits.slice(14, 16)}.${digits.slice(16)}`;
}

export const PRIVATE_TERM_LABEL = 'monitoramento privado';

/** Rótulo do termo em andamento, eventos e fontes, que qualquer perfil lê: o privado não é identificado. */
export function sharedTermLabel(term = {}) {
  if (normalizeTermScope(term).scope === PRIVATE) return PRIVATE_TERM_LABEL;
  if (isProcessMonitoringTerm(term)) return `processo ${formatMonitoredProcessNumber(term.processNumber)}`;
  return `OAB/${term.oabUf} ${term.oabNumber}`;
}

/** Falha de um termo, para o detalhe da fonte. O motivo do privado cita o identificador e fica só na fila de falhas. */
export function sharedTermFailure(term, message) {
  const reason = normalizeTermScope(term).scope === PRIVATE ? 'consulta não concluída' : String(message || '').slice(0, 80);
  return `${sharedTermLabel(term)}: ${reason}`;
}

const UF = '(?:A[CLMP]|BA|CE|DF|ES|GO|M[AGST]|P[ABEIR]|R[JNORS]|S[CEP]|TO)';
// Hífen e os traços que o substituem em texto copiado de outro programa.
const DASH = String.raw`\-\u2010-\u2015\u2212`;
const SPACE = String.raw`[ \t\u00a0\u2009\u202f]`;
// 777888, 777.888 e 777 888
const OAB_NUMBER = String.raw`\d{1,3}(?:\.\d{3})+|\d{1,3}(?:${SPACE}\d{3}){1,2}|\d{3,7}`;
const OAB_CITED = new RegExp([
  // OAB/SP 777888, OAB SP 777.888, OAB-SP nº 777888
  String.raw`\b(?i:OAB[ \t]*[/${DASH}:]?[ \t]*(?<ufA>${UF})[ \t]*[/${DASH}:,]?[ \t]*(?:n[.ºo°]*[ \t]*)?)(?<numA>${OAB_NUMBER})(?:-?[A-Z]\b)?(?!\d)`,
  // OAB 777888/SP, OAB nº 777888 SP e OAB 777888, sem a UF
  String.raw`\b(?i:OAB[ \t]*[:${DASH}]?[ \t]*(?:n[.ºo°]*[ \t]*)?)(?<numB>${OAB_NUMBER})(?:-?[A-Z]\b)?(?:[ \t]*[/${DASH} ][ \t]*(?<ufB>${UF})\b)?(?!\d)`,
  // 777888/SP, 777888-SP e SP-777888, sem a palavra OAB
  String.raw`(?<!\d|\d[./\-])(?<numC>${OAB_NUMBER})(?i:(?:-?[A-Z])?[ \t]*[/${DASH}][ \t]*(?<ufC>${UF}))\b`,
  String.raw`\b(?i:(?<ufD>${UF})(?<gapD>[ \t]*[/${DASH}]?[ \t]*))(?<numD>${OAB_NUMBER})(?!\d|[./\-]\d)`,
  // Número solto pode ser quantidade ou protocolo: só sai quando é o de um termo privado.
  String.raw`(?<!\d|\d[./\-])(?<loose>\d{2,3}\.\d{3}|\d{5,7})(?!\d|[./\-]\d)`
].join('|'), 'g');
// Sinal, "e", "ou", entidade de HTML ou quebra de linha; ponto, espaço, sublinhado e traço são tratados em `withoutSpaced`.
const JOINING = new RegExp(String.raw`[^\d\s._${DASH}]|\n`, 'u');
const UF_BEFORE = new RegExp(String.raw`\b(${UF})[ \t]*[/${DASH}:,]?[ \t]*(?:n[.ºo°]*[ \t]*)?$`, 'i');
const UF_AFTER = new RegExp(String.raw`^[ \t]*[/${DASH}][ \t]*(${UF})\b`, 'i');
// Sem a palavra OAB e sem termo com esse número: "erro 500/PR", "edital 2026/RS" e "lote 12345-SP" não são inscrição.
const OAB_SHAPED = /^(?!(?:19|20)\d{2}$)\d{4,7}$/;
const NOT_OAB = /(?:erros?|HTTP|c[óo]digo|status|porta|falha|\b(?:lote|edital|protocolo|remessa|arquivo|p[áa]gina|edi[çc][ãa]o|caderno)(?:[ \t]*n[.ºo°]+)?)[ \t]*[:#]?[ \t]*$/i;
// "duração 12345 ms" e "12345 registros" são medida ou quantidade, mesmo que o número seja o da inscrição de alguém.
const MEASURED = /^(?:[ \t]?(?:ms|s|min|h|[kKMG]i?B|B|%)|[ \t]{1,3}(?:milissegundos?|segundos?|seg|minutos?|horas?|bytes?|registros?|itens|caracteres|requisi[çc][õo]es|tentativas?))(?![\p{L}\d_])/u;
const NAMES_OAB = /(?:OAB|inscri[çc][ãa]o|advogad[ao]s?|termos?|monitorad[ao]s?)[ \t]*(?:n[.ºo°]*)?[ \t]*[:#]?[ \t]*$/i;
// "timeout após 12345", "porta TCP 12345", "limite 12345", "lote 12345", "127.0.0.1:12345" e "valor 12,345" dizem o que é o número.
const NAMES_AMOUNT = /(?:(?<![\p{L}\d_])(?:timeout|tempo|limites?|portas?|port|valor(?:es)?|lotes?)(?:[ \t]+(?:limite|de|do|ap[óo]s|em|TCP(?:\/IP)?|UDP|HTTPS?|local|remota|m[áa]xim[ao]|atingido|excedido|n[.ºo°]+)(?![\p{L}\d_])){0,3}[ \t]*[:=]?|R\$|(?:\d{1,3}(?:\.\d{1,3}){3}|localhost):)[ \t]*$/iu;
/** O número em `at` é medida ou valor? Só o trecho vizinho conta, para o detalhe longo não ficar lento. */
function isMeasure(whole, at, size) {
  const before = whole.slice(Math.max(0, at - 60), at);
  return (MEASURED.test(whole.slice(at + size, at + size + 30)) && !NAMES_OAB.test(before)) || NAMES_AMOUNT.test(before);
}
// CNJ inteiro, com qualquer separador ou sem ele, ou cortado no meio pelo limite de tamanho do detalhe.
const CNJ_GAP = String.raw`[^\p{L}\d]{0,3}`;
const CNJ_CITED = new RegExp([
  String.raw`(?:\b(?:o )?processo (?:n[.ºo°]* ?)?)?(?<![\d.\-])(?:\d{7}${CNJ_GAP}\d{2}${CNJ_GAP}\d{4}${CNJ_GAP}\d${CNJ_GAP}\d{2}${CNJ_GAP}\d{4}`,
  String.raw`\d{7}(?:[${DASH}]\d{2}|\.\d{2}\.\d|[_:;|]\d{2}[._:;|]\d)(?:[._:;|\d]*\d)?)(?!\d)`
].join('|'), 'giu');
// CNJ cortado logo após o segundo grupo ("5007777;12"), com ou sem parte dos seguintes: só sai se for o começo de um processo particular.
const CUT_CNJ = /(?<![\d.\-])(\d{7})[^\p{L}\d]{1,3}(\d{2})(?:[^\p{L}\d]{1,3}\d{1,4}){0,4}(?!\d)/gu;
const CUT_NUMBER = new RegExp(String.raw`\b(?:o )?processo \d[\d._:;|${DASH}]{5,}[\d._${DASH}]`, 'gi');

/**
 * Detalhe de fonte (DJEN, DataJud, coletor) é lido por toda a equipe e pode citar OAB e processo de
 * termo privado. Só fica o identificador de um termo ou de um processo do escritório.
 */
export function neutralizeSourceDetails(sources, state = {}) {
  if (!Array.isArray(sources)) return sources;
  const digitsOf = value => String(value || '').replace(/\D/g, '');
  const known = { [OFFICE]: { oab: [], cnj: [] }, [PRIVATE]: { oab: [], cnj: [] } };
  let ready = false;
  const prepare = () => {
    if (ready) return;
    ready = true;
    for (const term of Array.isArray(state?.terms) ? state.terms : []) {
      if (!term) continue;
      const { oab, cnj } = known[normalizeTermScope(term).scope];
      if (isProcessMonitoringTerm(term)) cnj.push(digitsOf(term.processNumber || term.registration));
      else {
        const uf = term.oabUf || String(term.registration || '').match(new RegExp(`\\b${UF}\\b`, 'i'))?.[0];
        oab.push({ uf: String(uf || '').toUpperCase(), number: digitsOf(term.oabNumber || term.oab || term.registration) });
      }
    }
  };
  const label = matches => {
    prepare();
    if (matches(known[PRIVATE]) && !matches(known[OFFICE], true)) return PRIVATE_TERM_LABEL;
    return matches(known[OFFICE], true) ? null : 'termo monitorado';
  };
  // Sem UF no texto, basta outro termo privado com o mesmo número para não mostrar.
  const oabLabel = (uf, number) => label(({ oab }, office) => oab.some(term => term.number === number && (!uf || !term.uf || term.uf === uf))
    && !(office && !uf && known[PRIVATE].oab.some(term => term.number === number)));
  const privateNumbers = () => { prepare(); return known[PRIVATE].oab.map(({ number }) => number).filter(number => /^\d{5,7}$/.test(number)); };
  // O parêntese da frente sai junto em "(777)888".
  const grouped = (number, gap) => new RegExp(String.raw`(?:\((?=\d{1,3}\)))?(?<!\d|\d[./\-])${number.replace(/\B(?=(?:\d{3})+$)/g, gap)}(?!\d|[./\-]\d)`, 'gu');
  // A linha pode quebrar em qualquer ponto do número.
  const broken = number => new RegExp(String.raw`(?<!\d|\d[./\-])(?=[\d \t\r]*\n)${[...number].join(String.raw`(?:[ \t]{0,3}\r?\n[ \t]{0,3})?`)}(?!\d|[./\-]\d)`, 'gu');
  const ufNear = (match, at, whole) => (whole.slice(0, at).match(UF_BEFORE)?.[1] || whole.slice(at + match.length).match(UF_AFTER)?.[1] || '').toUpperCase();
  // "777, 888", "777|888", "777, e 888" e "777 &amp; 888" podem ser dois números: só são juntados quando formam a inscrição de um termo privado.
  const withJoinedGroups = text => privateNumbers().reduce((result, number) => [grouped(number, String.raw`(?:[^\p{L}\d]{1,3}|[^\p{L}\d]{1,3}(?:[eE]|[oO][uU]|[eE]/[oO][uU])[^\p{L}\d]{1,3}|\s{0,3}&(?:[a-z]{2,6}|#\d{2,4}|#x[\da-fA-F]{2,4});\s{0,3})`), broken(number)].reduce((current, pattern) => current.replace(pattern, (match, at, whole) => {
    const uf = ufNear(match, at, whole);
    if (!JOINING.test(match) || (!uf && isMeasure(whole, at, match.length))) return match;
    return oabLabel(uf, number) === PRIVATE_TERM_LABEL ? number : match;
  }), result), text);
  // Número solto com espaço ou traço no meio ("777 888") só é inscrição quando é o de um termo privado.
  const withoutSpaced = text => privateNumbers().reduce((result, number) => result.replace(grouped(number, String.raw`(?:${SPACE}|[._${DASH}]){1,3}`), (match, at, whole) => {
    const uf = ufNear(match, at, whole);
    if (!uf && isMeasure(whole, at, match.length)) return match;
    return oabLabel(uf, number) ?? match;
  }), text);
  const officeProcess = digits => (Array.isArray(state?.processes) ? state.processes : [])
    .some(item => item && item.scope !== PRIVATE && digitsOf(item.number || item.processNumber) === digits);
  const cnjLabel = digits => {
    const result = label(({ cnj }) => cnj.includes(digits));
    return result === 'termo monitorado' && officeProcess(digits) ? null : result;
  };
  /** Começo de um processo particular: o do termo monitorado ou o cadastrado por alguém. */
  let privateStarts = null;
  const byCutCnj = (match, sequence, digits) => {
    prepare();
    privateStarts ??= new Map([...known[PRIVATE].cnj, ...(Array.isArray(state?.processes) ? state.processes : []).filter(item => item?.scope === PRIVATE).map(item => digitsOf(item.number || item.processNumber))]
      .filter(number => number.length === 20).map(number => [number.slice(0, 9), number]));
    const number = privateStarts.get(sequence + digits);
    return number?.startsWith(digitsOf(match)) ? cnjLabel(number) ?? match : match;
  };
  return sources.map(source => {
    if (typeof source?.detail !== 'string' || !/\d{3}/.test(source.detail)) return source;
    const byCnj = match => cnjLabel(digitsOf(match)) ?? match;
    let detail = source.detail.replace(CNJ_CITED, byCnj).replace(CUT_CNJ, byCutCnj);
    // Número de processo do INPI tem nove dígitos e não é termo de monitoramento de publicação.
    if (!/inpi/i.test(String(source.id || ''))) detail = detail.replace(CUT_NUMBER, byCnj);
    detail = withJoinedGroups(detail).replace(OAB_CITED, (match, ...rest) => {
      const { ufA, ufB, ufC, ufD, gapD, numA, numB, numC, numD, loose } = rest.at(-1);
      const uf = ufA || ufB || ufC || ufD || '';
      const [at, whole] = rest.slice(-3);
      if (loose && isMeasure(whole, at, match.length)) return match;
      const cited = numA || numB || numC || numD || loose;
      const number = digitsOf(cited);
      // Em "tentativa 2 500/PR", o algarismo solto pode não fazer parte da inscrição.
      const last = cited.match(/\s(\d{3})$/)?.[1];
      if (last && uf && oabLabel(uf.toUpperCase(), last) === PRIVATE_TERM_LABEL) return PRIVATE_TERM_LABEL;
      const result = oabLabel(uf.toUpperCase(), number);
      // Sem a palavra OAB, número de ninguém conhecido só sai se tiver mesmo a forma de uma inscrição.
      const shaped = (numC || (numD && gapD.trim())) && !/^\d\s/.test(cited);
      const certain = numA || numB || (shaped && uf === uf.toUpperCase() && OAB_SHAPED.test(number) && !NOT_OAB.test(whole.slice(0, at)));
      return !certain && result !== PRIVATE_TERM_LABEL ? match : result ?? match;
    });
    detail = withoutSpaced(detail);
    return detail === source.detail ? source : { ...source, detail };
  });
}

export function monitoringTermsById(terms = []) {
  const index = new Map();
  for (const term of normalizeMonitoringTerms(terms)) {
    if (term.id) index.set(String(term.id), term);
  }
  return index;
}

export function scopeFromTermIds(termIds, termsById) {
  const ids = Array.isArray(termIds) ? termIds.map(String) : [];
  const officeTerm = ids.map(id => termsById.get(id)).find(term => term && term.scope !== PRIVATE);
  if (officeTerm) return { scope: OFFICE, privateOwnerUserId: '' };
  const privateTerm = ids.map(id => termsById.get(id)).find(term => term && term.scope === PRIVATE);
  if (privateTerm) return { scope: PRIVATE, privateOwnerUserId: String(privateTerm.privateOwnerUserId || '') };
  return null;
}

/**
 * O dono de um registro privado pode estar gravado pelo id do usuário ou, em registros
 * antigos, pelo nome de usuário: a sessão carrega os dois e qualquer um identifica o dono.
 */
export function ownerMatchesUser(owner, user) {
  const value = String(owner || '').trim();
  if (!value) return false;
  return [user?.id, user?.userId, user?.username].some(candidate => String(candidate || '').trim() === value);
}

export function processDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

export function processIndexForState(processes = []) {
  const index = new Map();
  for (const process of Array.isArray(processes) ? processes : []) {
    if (!process) continue;
    const id = String(process.id || '').trim();
    if (id && (!index.has(id) || (index.get(id).scope === PRIVATE && process.scope !== PRIVATE))) index.set(id, process);
    if (process.captureSuppressed) continue;
    for (const key of [process.number, process.processNumber]) {
      const value = String(key || '').trim();
      if (value) {
        const existing = index.get(value);
        if (!existing || (existing.scope === PRIVATE && process.scope !== PRIVATE)) index.set(value, process);
      }
      const digits = processDigits(value);
      if (digits) {
        const existingDigits = index.get(digits);
        if (!existingDigits || (existingDigits.scope === PRIVATE && process.scope !== PRIVATE)) index.set(digits, process);
      }
    }
  }
  return index;
}

export function processForMonitoringRecord(record, index) {
  if (!record || !index) return null;
  const keys = [
    record.processId,
    record.process,
    record.processNumber,
    record.processo?.id,
    record.processo?.numero,
    record.processo?.number,
    record.entrada?.processo?.id,
    record.entrada?.processo?.numero,
    record.entrada?.processo?.number
  ];
  for (const key of keys) {
    if (typeof key !== 'string' && typeof key !== 'number') continue;
    const value = String(key).trim();
    if (!value) continue;
    if (index.has(value)) return index.get(value);
    const digits = processDigits(value);
    if (digits && index.has(digits)) return index.get(digits);
  }
  return null;
}

export function privateOwnerForRecord(record, { termsById = new Map(), processIndex = new Map(), contactIndex = new Map() } = {}) {
  if (!record) return '';
  const privateRecord = record.scope === PRIVATE;
  if (privateRecord) {
    // No legado privado, o dono declarado vem antes de qualquer vínculo.
    const explicitOwner = String(record.privateOwnerUserId || record.ownerUserId || '').trim();
    if (explicitOwner) return explicitOwner;
  }
  let privateLinkSeen = false;
  const linkedProcess = (record.ownerType === 'process' && record.ownerId && processIndex.get(String(record.ownerId)))
    || processForMonitoringRecord(record, processIndex)
    || processForMonitoringRecord(record.entrada, processIndex);
  if (linkedProcess?.scope === PRIVATE) {
    privateLinkSeen = true;
    return String(linkedProcess.privateOwnerUserId || linkedProcess.ownerUserId || '').trim();
  }
  const linkedContactId = record.ownerType === 'contact' && record.ownerId
    ? String(record.ownerId)
    : (record.contactId ? String(record.contactId).trim() : '');
  if (linkedContactId && contactIndex instanceof Map) {
    const linkedContact = contactIndex.get(linkedContactId);
    if (linkedContact?.scope === PRIVATE) {
      privateLinkSeen = true;
      return String(linkedContact.privateOwnerUserId || linkedContact.ownerUserId || '').trim();
    }
  }
  if (Array.isArray(record.relatedProcessNumbers)) {
    for (const number of record.relatedProcessNumbers) {
      const process = processForMonitoringRecord({ process: number }, processIndex);
      if (process?.scope === PRIVATE) {
        privateLinkSeen = true;
        return String(process.privateOwnerUserId || process.ownerUserId || '').trim();
      }
    }
  }
  const fromTerms = scopeFromTermIds(record.monitoredTermIds, termsById);
  if (fromTerms?.scope === PRIVATE) {
    privateLinkSeen = true;
    return fromTerms.privateOwnerUserId;
  }
  if (privateRecord) {
    // Vínculo privado sem dono resolvido falha fechado; avulso legado usa o autor.
    if (privateLinkSeen) return '';
    return String(record.createdByUserId || '').trim();
  }
  // Registro não privado conserva a precedência e o retorno originais dos vínculos.
  return '';
}

function termNumbers(term) {
  const primary = [term?.oabNumber, term?.oab]
    .map(value => String(value || '').replace(/\D/g, ''))
    .filter(value => value.length >= 3);
  if (primary.length > 0) return [...new Set(primary)];
  const fallback = [term?.registration]
    .map(value => String(value || '').replace(/\D/g, ''))
    .filter(value => value.length >= 3);
  return [...new Set(fallback)];
}

export function matchesTermEvidence(record, term) {
  if (!term) return false;
  const numbers = termNumbers(term);
  const lawyers = [
    ...(Array.isArray(record?.publicationLawyers) ? record.publicationLawyers : []),
    ...(Array.isArray(record?.lawyers) ? record.lawyers : [])
  ];
  if (lawyers.some(lawyer => {
    const oab = String(lawyer?.oab || '').replace(/\D/g, '');
    const uf = String(lawyer?.uf || '').toUpperCase();
    return oab && numbers.includes(oab) && (!term.oabUf || !uf || String(term.oabUf).toUpperCase() === uf);
  })) return true;
  const text = `${record?.term || ''} ${record?.lawyers || ''}`.toLowerCase();
  if (numbers.some(number => new RegExp(`(?<!\\d)${number}(?!\\d)`).test(text))) return true;
  // Termo OAB (com número de inscrição) só casa pela própria OAB — nunca pelo
  // nome isolado, para não sequestrar publicações de outra OAB privada com o mesmo nome.
  if (numbers.length > 0) return false;
  const name = String(term.name || '').trim().toLowerCase();
  return Boolean(name && text.includes(name));
}

export function termEvidence(record, terms) {
  const office = terms.find(term => term.scope !== PRIVATE && matchesTermEvidence(record, term));
  if (office) return { scope: OFFICE, privateOwnerUserId: '' };
  const privateTerm = terms.find(term => term.scope === PRIVATE && matchesTermEvidence(record, term));
  if (privateTerm) return { scope: PRIVATE, privateOwnerUserId: String(privateTerm.privateOwnerUserId || '') };
  return null;
}

function applySuppressedScope(record) {
  const owner = String(record.privateOwnerUserId || record.ownerUserId || '').trim();
  if (owner) return { ...record, scope: PRIVATE, privateOwnerUserId: owner };
  return { ...record, scope: OFFICE, privateOwnerUserId: undefined };
}

function applyPublicationScope(record, terms, termsById) {
  if (!record || typeof record !== 'object') return record;
  if (record.captureSuppressed) return applySuppressedScope(record);
  const evidence = termEvidence(record, terms);
  if (evidence?.scope === OFFICE) return { ...record, scope: OFFICE, privateOwnerUserId: undefined };
  if (evidence?.scope === PRIVATE && evidence.privateOwnerUserId) {
    return { ...record, scope: PRIVATE, privateOwnerUserId: evidence.privateOwnerUserId };
  }
  if (record.scope === PRIVATE) {
    const owner = String(record.privateOwnerUserId || record.ownerUserId || '').trim();
    if (owner) return { ...record, privateOwnerUserId: owner };
    const fromPrivateTerms = scopeFromTermIds(record.monitoredTermIds, termsById);
    if (fromPrivateTerms?.scope === PRIVATE && fromPrivateTerms.privateOwnerUserId) {
      return { ...record, scope: PRIVATE, privateOwnerUserId: fromPrivateTerms.privateOwnerUserId };
    }
    return { ...record, scope: PRIVATE, privateOwnerUserId: undefined };
  }
  const fromTerms = scopeFromTermIds(record.monitoredTermIds, termsById);
  if (fromTerms?.scope === OFFICE) return { ...record, scope: OFFICE, privateOwnerUserId: undefined };
  if (fromTerms?.scope === PRIVATE) {
    return { ...record, scope: PRIVATE, privateOwnerUserId: fromTerms.privateOwnerUserId };
  }
  return { ...record, scope: OFFICE };
}

export function hasOfficeTermEvidence(record, terms, termsById) {
  if (!record || record.captureSuppressed) return false;
  const evidence = termEvidence(record, terms);
  if (evidence) return evidence.scope === OFFICE;
  return scopeFromTermIds(record.monitoredTermIds, termsById)?.scope === OFFICE;
}

function isDjenProcess(record) {
  return /DJEN|CNJ/i.test(String(record?.source || '')) || /^djen:process/i.test(String(record?.id || ''));
}

function applyProcessScope(record, terms, termsById, publicationScopeByProcess, publicationOwnerByProcess, publicationOfficeByProcess) {
  if (!record || typeof record !== 'object') return record;
  if (record.captureSuppressed) return applySuppressedScope(record);
  const key = processDigits(record.number || record.externalId);
  const publicationScope = publicationScopeByProcess.get(key);
  if (publicationOfficeByProcess.has(key)) {
    const owner = String(record.privateOwnerUserId || record.ownerUserId || '').trim();
    const responsibleUserIds = Array.isArray(record.responsibleUserIds) ? [...record.responsibleUserIds] : [];
    if (owner && !responsibleUserIds.map(String).includes(owner)) responsibleUserIds.push(owner);
    return { ...record, scope: OFFICE, privateOwnerUserId: undefined, responsibleUserIds };
  }
  if (record.scope === PRIVATE) {
    const owner = String(record.privateOwnerUserId || record.ownerUserId
      || (isDjenProcess(record) && publicationScope === PRIVATE ? publicationOwnerByProcess.get(key) : '')
      || '').trim();
    return owner ? { ...record, privateOwnerUserId: owner } : { ...record, scope: PRIVATE, privateOwnerUserId: undefined };
  }
  if (publicationScope === OFFICE) return { ...record, scope: OFFICE, privateOwnerUserId: undefined };
  if (record.scope === OFFICE && record.promotedFromPrivateAt) return { ...record, scope: OFFICE, privateOwnerUserId: undefined };
  if (publicationScope === PRIVATE && isDjenProcess(record)) {
    const owner = String(record.privateOwnerUserId || record.ownerUserId || publicationOwnerByProcess.get(processDigits(record.number || record.externalId)) || '').trim();
    return owner ? { ...record, scope: PRIVATE, privateOwnerUserId: owner } : { ...record, scope: PRIVATE, privateOwnerUserId: undefined };
  }
  const fromTerms = scopeFromTermIds(record.monitoredTermIds, termsById);
  if (fromTerms?.scope === PRIVATE) return { ...record, scope: PRIVATE, privateOwnerUserId: fromTerms.privateOwnerUserId };
  return { ...record, scope: OFFICE, privateOwnerUserId: undefined };
}

/**
 * Aplica o escopo de monitoramento a registros legados e aos capturados por
 * termos com `scope`. Escritório vence quando o mesmo registro contém termo
 * office e private. Também repara a migração antiga em que `term-principal`
 * virou office mas publicações privadas mantiveram o texto OAB privado.
 */
export function applyMonitoringScopes(state = {}) {
  if (!state || typeof state !== 'object') return state;
  const terms = normalizeMonitoringTerms(state.terms);
  const termsById = monitoringTermsById(terms);
  const next = { ...state };

  if (Array.isArray(state.intimations)) next.intimations = state.intimations.map(record => applyPublicationScope(record, terms, termsById));
  if (Array.isArray(state.communications)) next.communications = state.communications.map(record => applyPublicationScope(record, terms, termsById));

  const publicationScopeByProcess = new Map();
  const publicationOwnerByProcess = new Map();
  const publicationOfficeByProcess = new Set();
  for (const publication of [...(Array.isArray(next.intimations) ? next.intimations : []), ...(Array.isArray(next.communications) ? next.communications : [])]) {
    if (!publication || typeof publication !== 'object' || publication.captureSuppressed) continue;
    const digits = processDigits(publication?.process || publication?.processNumber);
    if (!digits) continue;
    if (hasOfficeTermEvidence(publication, terms, termsById)) publicationOfficeByProcess.add(digits);
    const current = publicationScopeByProcess.get(digits);
    if (publication.scope === OFFICE || current === OFFICE) publicationScopeByProcess.set(digits, OFFICE);
    else if (publication.scope === PRIVATE && !current) {
      publicationScopeByProcess.set(digits, PRIVATE);
      publicationOwnerByProcess.set(digits, String(publication.privateOwnerUserId || publication.ownerUserId || ''));
    }
  }

  if (Array.isArray(state.processes)) next.processes = state.processes.map(process => applyProcessScope(process, terms, termsById, publicationScopeByProcess, publicationOwnerByProcess, publicationOfficeByProcess));
  const processIndex = processIndexForState(Array.isArray(next.processes) ? next.processes : []);

  const applyLinked = (record, contactIndex = null) => {
    if (!record || typeof record !== 'object') return record;
    if (record.captureSuppressed) return applySuppressedScope(record);
    let linked = (record.ownerType === 'process' && record.ownerId && processIndex.get(String(record.ownerId)))
      || processForMonitoringRecord(record, processIndex);
    if (!linked && Array.isArray(record.relatedProcessNumbers)) {
      for (const number of record.relatedProcessNumbers) {
        linked = processForMonitoringRecord({ process: number }, processIndex);
        if (linked) break;
      }
    }
    if (linked?.scope === PRIVATE) {
      // O mesmo número pode ser particular de mais de uma pessoa: o registro que já declara dono continua dele.
      const declared = record.scope === PRIVATE ? String(record.privateOwnerUserId || record.ownerUserId || '').trim() : '';
      const owner = declared || String(linked.privateOwnerUserId || linked.ownerUserId || '').trim();
      return owner ? { ...record, scope: PRIVATE, privateOwnerUserId: owner } : record;
    }
    const linkedContactId = record.ownerType === 'contact' && record.ownerId
      ? String(record.ownerId)
      : (record.contactId ? String(record.contactId).trim() : '');
    if (linkedContactId && contactIndex instanceof Map) {
      const linkedContact = contactIndex.get(linkedContactId);
      if (linkedContact?.scope === PRIVATE) {
        const owner = String(linkedContact.privateOwnerUserId || linkedContact.ownerUserId || '').trim();
        return owner ? { ...record, scope: PRIVATE, privateOwnerUserId: owner } : record;
      }
    }
    if (record.scope === PRIVATE) {
      const owner = String(record.privateOwnerUserId || record.ownerUserId || '').trim();
      return owner ? { ...record, privateOwnerUserId: owner } : { ...record, scope: PRIVATE, privateOwnerUserId: undefined };
    }
    const fromTerms = scopeFromTermIds(record.monitoredTermIds, termsById);
    if (fromTerms?.scope === PRIVATE) return { ...record, scope: PRIVATE, privateOwnerUserId: fromTerms.privateOwnerUserId };
    return { ...record, scope: OFFICE, privateOwnerUserId: undefined };
  };

  if (Array.isArray(state.contacts)) next.contacts = state.contacts.map(record => applyLinked(record));
  const contactIndex = officeFirstById(next.contacts);
  for (const name of ['tasks', 'agenda', 'documents', 'leads']) {
    if (Array.isArray(state[name])) next[name] = state[name].map(record => applyLinked(record, contactIndex));
  }

  // A ocorrência editada é parte da série: sem processo e sem escopo próprio, ela continua sendo de quem é a série.
  const inheritFromSeries = () => {
    if (!Array.isArray(next.agenda) || !next.agenda.some(record => record?.recurrence?.exceptionOf)) return;
    const seriesById = officeFirstById(next.agenda);
    next.agenda = next.agenda.map(record => {
      const seriesId = String(record?.recurrence?.exceptionOf || '').trim();
      const series = seriesId && record.scope !== PRIVATE ? seriesById.get(seriesId) : null;
      const owner = series?.scope === PRIVATE ? String(series.privateOwnerUserId || series.ownerUserId || '').trim() : '';
      return owner ? { ...record, scope: PRIVATE, privateOwnerUserId: owner } : record;
    });
  };
  inheritFromSeries();

  const intimationsById = officeFirstById(next.intimations, item => String(item.id || item.externalId || ''));
  for (const name of ['tasks', 'agenda', 'documents']) {
    if (!Array.isArray(next[name])) continue;
    next[name] = next[name].map(record => {
      if (record?.scope === PRIVATE || !record?.intimationId) return record;
      const source = intimationsById.get(String(record.intimationId));
      if (source?.scope !== PRIVATE) return record;
      const owner = String(source.privateOwnerUserId || source.ownerUserId || '').trim();
      return owner ? { ...record, scope: PRIVATE, privateOwnerUserId: owner } : record;
    });
  }
  // De novo: a série que só é particular pela publicação acaba de ser reconhecida.
  inheritFromSeries();
  return next;
}
