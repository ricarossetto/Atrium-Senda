// ATRIUM — identidade oficial de contatos (puro, sem DOM, sem I/O).
//
// Fonte única para normalização, agrupamento, mesclagem e religação de
// contatos duplicados. Usado pelo frontend (js/features/contacts.js),
// pelos coletores (collector/adapters/datajud.mjs, eproc-a1-downloader) e
// pelo script de deduplicação (scripts/dedupe-contacts.mjs).
//
// Regra de segurança: homônimos (mesmo nome, sem identificador forte)
// NUNCA são mesclados automaticamente. Somente grupos que compartilham
// documento normalizado ou externalId são fundidos sem revisão; grupos
// só por nome vão para relatório de revisão humana.

export function normalizeContactName(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

// O zero numérico do XLSX é um valor escrito, e não uma célula vazia.
const documentCharacters = value => String(value ?? '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();

/** Texto posto no lugar do documento que falta: "Não informado", "000.000.000-00", "111.111.111-11". Não identifica ninguém. */
export function isFillerDocument(value) {
  const text = documentCharacters(value).replace(/^(?:cpf|cnpj)+/, '');
  return /[^\s]/.test(String(value ?? '')) && (!/\d/.test(text) || /^0+$/.test(text) || /^(\d)\1{7,}$/.test(text));
}

/** O documento sem pontuação, para comparar cadastros, ou texto vazio quando ele não identifica ninguém. */
export function normalizeContactDocument(value) {
  return isFillerDocument(value) ? '' : documentCharacters(value);
}

/** Documentos que aparecem com nomes diferentes: `[{ key, document, names }]`, com os nomes na ordem da lista. */
export function namesSharingDocument(records, nameKey = normalizeContactName) {
  const byDocument = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const key = normalizeContactDocument(record?.document);
    const name = key ? nameKey(record?.name) : '';
    if (!name) continue;
    if (!byDocument.has(key)) byDocument.set(key, { document: String(record.document).trim(), names: new Map() });
    const { names } = byDocument.get(key);
    if (!names.has(name)) names.set(name, String(record.name).trim());
  }
  return [...byDocument].filter(([, { names }]) => names.size > 1).map(([key, { document, names }]) => ({ key, document, names: [...names.values()] }));
}

/** Nomes que aparecem com mais de um documento: neles, o nome não diz quem é a pessoa. */
export function namesWithManyDocuments(records) {
  const documentsOf = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const [name, document] = [normalizeContactName(record?.name), normalizeContactDocument(record?.document)];
    if (name && document) documentsOf.set(name, (documentsOf.get(name) || new Set()).add(document));
  }
  return new Set([...documentsOf].filter(([, documents]) => documents.size > 1).map(([name]) => name));
}

/**
 * Aviso da revisão da importação para `namesSharingDocument`. Sem `repeatedKeys`, fala das linhas de um arquivo; com ele,
 * do que vai acontecer no cadastro, em que alguns documentos (`repeatedKeys`) já estão em mais de um contato.
 */
export function sharedDocumentNotice(shared, repeatedKeys = null) {
  const examples = shared.slice(0, 3).map(({ document, names }) => `${document.slice(0, 40)} (${names.slice(0, 3).map(name => `“${name.slice(0, 60)}”`).join(', ')}${names.length > 3 ? ` e mais ${names.length - 3}` : ''})`);
  const rest = shared.length > examples.length ? ` e mais ${shared.length - examples.length}` : '';
  return `O mesmo CPF ou CNPJ está com nomes diferentes: ${examples.join('; ')}${rest}. ${sharedDocumentOutcome(shared, repeatedKeys)} Se forem pessoas diferentes, corrija o documento antes de importar.`;
}

function sharedDocumentOutcome(shared, repeatedKeys) {
  if (!repeatedKeys) return 'As linhas com o mesmo documento serão reunidas em um contato, com o primeiro nome.';
  const repeated = shared.filter(({ key }) => repeatedKeys.has(key));
  const single = 'Será mantido um contato para cada documento, com o primeiro nome.';
  if (!repeated.length) return single;
  const apart = 'continuam separados, e os dados da planilha entram no mais antigo.';
  if (repeated.length === shared.length) return `Os contatos já cadastrados com o mesmo documento ${apart}`;
  return `${single} A exceção é ${repeated.slice(0, 3).map(({ document }) => document.slice(0, 40)).join(', ')}${repeated.length > 3 ? ` e mais ${repeated.length - 3}` : ''}, já em mais de um contato: os cadastros ${apart}`;
}

function meaningful(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(value => String(value || '').trim()).filter(Boolean))];
}

function mergeSources(left, right) {
  return [...new Set([...String(left || '').split(' + '), right].map(value => String(value || '').trim()).filter(Boolean))].join(' + ');
}

// Chave de escopo: impede qualquer fusão ou colapso entre contatos de escopos
// distintos (ex.: escritório vs privado de um advogado, ou privados de donos diferentes).
// Contatos privados órfãos (sem dono resolvível) retornam '' para nunca casarem entre si.
export function contactScopeKey(record) {
  if (String(record?.scope || '').trim().toLowerCase() === 'private') {
    const owner = String(record?.privateOwnerUserId || record?.ownerUserId || '').trim();
    return owner ? `private:${owner}` : '';
  }
  return 'office';
}

// Chave de agrupamento: escopo obrigatório + documento primeiro (identificador forte), nome se não houver.
export function contactGroupKey(record) {
  const scopePrefix = contactScopeKey(record);
  if (!scopePrefix) return '';
  const document = normalizeContactDocument(record?.document || record?.cpf || record?.cnpj);
  if (document) return `${scopePrefix}|doc:${document}`;
  const externalId = String(record?.externalId || '').trim();
  if (externalId) return `${scopePrefix}|ext:${externalId}`;
  const name = normalizeContactName(record?.name);
  return name ? `${scopePrefix}|name:${name}` : '';
}

// Encontra índices de duplicados fortes (mesmo escopo e mesmo documento ou externalId).
export function findStrongDuplicateIndexes(records, incoming) {
  const list = Array.isArray(records) ? records : [];
  const incomingScope = contactScopeKey(incoming);
  if (!incomingScope) return [];
  const sameScope = record => {
    const scope = contactScopeKey(record);
    return Boolean(scope) && scope === incomingScope;
  };
  const document = normalizeContactDocument(incoming?.document || incoming?.cpf || incoming?.cnpj);
  if (document) {
    const matches = list
      .map((record, index) => (sameScope(record) && normalizeContactDocument(record?.document || record?.cpf || record?.cnpj) === document ? index : -1))
      .filter(index => index >= 0);
    if (matches.length > 1) return matches;
  }
  const externalId = String(incoming?.externalId || '').trim();
  if (externalId) {
    const matches = list
      .map((record, index) => (sameScope(record) && String(record?.externalId || '').trim() === externalId ? index : -1))
      .filter(index => index >= 0);
    if (matches.length > 1) return matches;
  }
  const id = String(incoming?.id || '').trim();
  if (id) {
    const matches = list
      .map((record, index) => (sameScope(record) && String(record?.id || '').trim() === id ? index : -1))
      .filter(index => index >= 0);
    if (matches.length > 1) return matches;
  }
  return [];
}

// Guardião do grupo: mais antigo por registeredAt/createdAt; sem data perde
// para datado; empate vai para o menor índice. Determinístico.
export function pickKeeperIndex(records, indexes) {
  const unique = [...new Set(indexes)];
  let best = unique[0];
  let bestDate = String(records[best]?.registeredAt || records[best]?.createdAt || '');
  for (const index of unique.slice(1)) {
    const date = String(records[index]?.registeredAt || records[index]?.createdAt || '');
    if (!date) continue;
    if (!bestDate || date < bestDate) { best = index; bestDate = date; }
  }
  return best;
}

// Funde perdedores no guardião (pickKeeperIndex). Não muta o array:
// devolve { keeper, keeperIndex, removedIds } e o guardião mesclado.
export function mergeDuplicateGroup(records, indexes) {
  const unique = [...new Set(indexes)];
  const keeperIndex = pickKeeperIndex(records, unique);
  const keeper = { ...(records[keeperIndex] || {}) };
  for (const index of unique) {
    if (index === keeperIndex) continue;
    const loser = records[index] || {};
    for (const [field, value] of Object.entries(loser)) {
      if (['id', 'externalId', 'registeredAt', 'createdAt', 'updatedAt'].includes(field)) continue;
      if (['relatedProcessNumbers', 'monitoredTermIds'].includes(field)) continue;
      if (!meaningful(keeper[field]) && meaningful(value)) keeper[field] = value;
    }
    keeper.relatedProcessNumbers = uniqueStrings([...(keeper.relatedProcessNumbers || []), ...(loser.relatedProcessNumbers || [])]);
    keeper.monitoredTermIds = uniqueStrings([...(keeper.monitoredTermIds || []), ...(loser.monitoredTermIds || [])]);
    keeper.source = mergeSources(keeper.source, loser.source);
  }
  keeper.updatedAt = new Date().toISOString();
  const removedIds = unique.filter(index => index !== keeperIndex).map(index => String(records[index]?.id || '')).filter(Boolean);
  return { keeper, keeperIndex, removedIds };
}

// Religação de referências de contato no estado (processos, tarefas, agenda,
// leads, despesas, regras de importação e documentos). Devolve quantas
// referências foram movidas. Exclui keeperId dos perdedores (proteção contra auto-merge).
export function rewireContactReferences(state, keeperId, loserIds) {
  const keeper = String(keeperId || '');
  const losers = new Set((Array.isArray(loserIds) ? loserIds : []).map(String));
  losers.delete(keeper);
  if (!losers.size || !keeper) return 0;
  let moved = 0;
  const move = (value) => String(value || '') !== '' && losers.has(String(value));
  for (const process of state?.processes || []) {
    if (process && move(process.contactId)) { process.contactId = keeper; moved++; }
  }
  for (const collection of [state?.tasks, state?.agenda, state?.events, state?.intimations, state?.financialEntries, state?.leads, state?.officeExpenses]) {
    for (const record of collection || []) {
      if (!record) continue;
      if (move(record.contactId)) { record.contactId = keeper; moved++; }
      if (move(record.clientContactId)) { record.clientContactId = keeper; moved++; }
    }
  }
  for (const rule of state?.officeImportRules || []) {
    if (!rule || typeof rule.linkId !== 'string' || !rule.linkId.startsWith('contact:')) continue;
    const targetId = rule.linkId.slice('contact:'.length);
    if (move(targetId)) { rule.linkId = `contact:${keeper}`; moved++; }
  }
  for (const document of state?.documents || []) {
    if (!document) continue;
    if (document.ownerType === 'contact' && move(document.ownerId)) { document.ownerId = keeper; moved++; }
    if (move(document.contactId)) { document.contactId = keeper; moved++; }
  }
  return moved;
}
