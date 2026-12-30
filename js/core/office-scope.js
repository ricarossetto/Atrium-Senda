/**
 * Escopo de leitura do escritório no cliente.
 *
 * O servidor já entrega apenas o acervo que o membro pode ver. Aqui filtramos
 * o que é agregação de escritório (contadores, relatórios, contexto do
 * assistente, exportação): registros `scope: private` e registros suprimidos
 * pela precedência do escritório não entram nessa projeção.
 */

export function isOfficeScopeItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.captureSuppressed) return false;
  return String(item.scope || 'office') !== 'private';
}

/**
 * Acervo de um registro: o do escritório ou o particular de uma pessoa. O mesmo número de processo pode
 * estar em mais de um; procurar só pelo número leva o cliente particular de alguém para o escritório.
 */
export function collectionKey(record) {
  if (String(record?.scope || '').toLowerCase() !== 'private') return 'office';
  return `private:${String(record.privateOwnerUserId || record.ownerUserId || '').trim()}`;
}

/**
 * Identidade de um registro no acervo inteiro. Dados antigos podem ter o mesmo `id` no registro do escritório e no de
 * uma pessoa: procurar só pelo `id` troca um pelo outro.
 */
export function recordKey(record) {
  return `${collectionKey(record)}|${String(record?.id ?? '').trim()}`;
}

/**
 * Processos e contatos que o formulário de um registro oferece. O registro já gravado só recebe os do próprio
 * acervo ou do escritório: escolher um particular esconderia da equipe o que é dela.
 */
export function reachableChoices(records, defaults) {
  const items = (Array.isArray(records) ? records : []).filter(Boolean);
  if (!defaults?.id) return items;
  const key = collectionKey(defaults);
  return items.filter(item => reachableFrom(key, item));
}

const numberKey = value => String(value || '').replace(/\D/g, '') || String(value || '').trim().toLowerCase();

/** Registro que o acervo `key` pode usar: o próprio ou o do escritório, que a equipe já vê. */
export function reachableFrom(key, record) {
  const collection = collectionKey(record);
  return collection === key || collection === 'office';
}

/**
 * Cadastro do processo a que um registro se refere, entre os que a pessoa vê: o do mesmo acervo, pelo vínculo
 * ou pelo número, e depois o do escritório. A ordem da lista não decide entre acervos. O particular de alguém
 * só responde por um registro do escritório com `anyCollection`, para mostrar ou abrir a quem já o vê; nunca
 * para gravar vínculo ou cliente.
 */
export function findLinkedProcess(processes, record, { anyCollection = false } = {}) {
  const id = String(record?.processId || '').trim();
  const number = numberKey(record?.process || record?.processNumber);
  if (!id && !number) return null;
  const key = collectionKey(record);
  let best = null;
  let bestRank = Infinity;
  for (const process of Array.isArray(processes) ? processes : []) {
    if (!process) continue;
    const linked = Boolean(id && (String(process.id || '') === id || String(process.externalId || '') === id));
    if (!linked && !(number && numberKey(process.number || process.protocol || process.processNumber || process.externalId) === number)) continue;
    if (!anyCollection && !reachableFrom(key, process)) continue;
    const collection = collectionKey(process);
    const distance = collection === key ? 0 : collection === 'office' ? 1 : 2;
    const rank = (process.captureSuppressed ? 6 : 0) + distance * 2 + (linked ? 0 : 1);
    if (rank >= bestRank) continue;
    best = process;
    bestRank = rank;
    if (rank === (id ? 0 : 1)) break;
  }
  return best;
}

/** `findLinkedProcess` para muitos registros da mesma lista. Refaça a cada uso: a lista muda sem aviso. */
export function linkedProcessFinder(processes) {
  const byKey = new Map();
  const add = (key, process) => {
    if (!key) return;
    const bucket = byKey.get(key);
    if (!bucket) byKey.set(key, [process]);
    else if (!bucket.includes(process)) bucket.push(process);
  };
  for (const process of Array.isArray(processes) ? processes : []) {
    if (!process) continue;
    for (const id of [process.id, process.externalId]) if (id) add(`id:${String(id)}`, process);
    add(`n:${numberKey(process.number || process.protocol || process.processNumber || process.externalId)}`, process);
  }
  return (record, options) => findLinkedProcess([
    ...(byKey.get(`id:${String(record?.processId || '').trim()}`) || []),
    ...(byKey.get(`n:${numberKey(record?.process || record?.processNumber)}`) || [])
  ], record, options);
}

export function officeScopeItems(list) {
  return (Array.isArray(list) ? list : []).filter(isOfficeScopeItem);
}

export function officeScopeState(state = {}) {
  if (!state || typeof state !== 'object') return state;
  const next = { ...state };
  for (const name of ['processes', 'tasks', 'intimations', 'communications', 'contacts', 'agenda', 'documents', 'leads', 'customDocs']) {
    if (Array.isArray(next[name])) next[name] = officeScopeItems(next[name]);
  }
  return next;
}
