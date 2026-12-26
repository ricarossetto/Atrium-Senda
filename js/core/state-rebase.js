import { recordKey } from './office-scope.js?v=3.6.1-r40i.3';

/**
 * Quando o servidor recusa um salvamento porque o estado mudou (por exemplo, a varredura de
 * um tribunal gravou enquanto a tela estava aberta), a alteração local não pode ser perdida:
 * reaplica sobre o estado novo só o que mudou desde a última versão que este navegador leu.
 * Alterações em campos diferentes convivem. Se os dois lados mudaram o mesmo campo para
 * valores diferentes, há conflito real: nada é trocado, porque nenhum dos dois pode ser
 * descartado em silêncio.
 */
const SERVER_OWNED_FIELDS = new Set(['revision', 'updatedAt', 'appVersion', 'schemaVersion', 'dataVersion']);
const RECORD_TIMESTAMP_FIELDS = new Set(['updatedAt']);
const SERVER_STAMPED_RECORD_FIELDS = new Set(['createdByUserId', 'assigneeUserId', 'followerUserIds', 'responsibleUserIds', 'completedAt', 'completedBy']);

const isCollectionRecordPath = path => /^\/[^/]+\/[^/]+$/.test(path);
const pickLatestTimestamp = (mine, theirs) => {
  const mineMs = Date.parse(mine);
  const theirsMs = Date.parse(theirs);
  if (Number.isFinite(mineMs) && Number.isFinite(theirsMs)) {
    return mineMs >= theirsMs ? mine : theirs;
  }
  return mine ?? theirs;
};

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const isEmptyStampValue = value => value === undefined || value === null
  || (typeof value === 'string' && value.trim() === '')
  || (Array.isArray(value) && value.length === 0);

/**
 * Campo carimbado ou normalizado pelo servidor (ator em `createdByUserId`, `assigneeUserId`
 * derivado de `responsible`, `completedAt` preenchido na conclusão) não é edição humana
 * concorrente quando o valor apenas apareceu, sumiu ou passou de vazio para preenchido.
 * Sem isso, um registro apagado de propósito voltava no rebase: a base guardava `''`/`[]`
 * e o servidor devolvia o id resolvido. Dois valores preenchidos e diferentes continuam
 * divergindo — o conflito legítimo não é enfraquecido.
 */
const sameOrServerNormalizedStamp = (original, row) => same(original, row)
  || isEmptyStampValue(original)
  || isEmptyStampValue(row);

const sameExceptServerStamps = (original, row) => {
  if (same(original, row)) return true;
  if (!isPlainObject(original) || !isPlainObject(row)) return false;
  const comparableOriginal = { ...original };
  const comparableRow = { ...row };
  for (const field of SERVER_STAMPED_RECORD_FIELDS) {
    const inOriginal = field in comparableOriginal;
    const inRow = field in comparableRow;
    if (!inOriginal && !inRow) continue;
    if (!inOriginal || !inRow || sameOrServerNormalizedStamp(comparableOriginal[field], comparableRow[field])) {
      delete comparableOriginal[field];
      delete comparableRow[field];
    }
  }
  return same(comparableOriginal, comparableRow);
};
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const hasIdentity = list => Array.isArray(list)
  && list.every(item => isPlainObject(item) && item.id !== undefined && item.id !== null && item.id !== '');

function rebaseCollection(base, mine, theirs, conflicts, path) {
  // Dados antigos podem ter o mesmo `id` no escritório e no particular: aí cada um é comparado com o do próprio acervo.
  // Id único vale em qualquer acervo, porque a gravação pode mudar o escopo do registro.
  const repeated = new Set([base, mine, theirs].flatMap(list => {
    const seen = new Set();
    return list.map(item => String(item.id)).filter(id => seen.has(id) || !seen.add(id));
  }));
  const key = item => (repeated.has(String(item.id)) ? recordKey(item) : String(item.id));
  const baseById = new Map(base.map(item => [key(item), item]));
  const mineById = new Map(mine.map(item => [key(item), item]));
  const theirIds = new Set(theirs.map(key));
  const result = [];
  for (const row of theirs) {
    const id = key(row);
    const original = baseById.get(id);
    if (mineById.has(id)) {
      result.push(rebaseValue(original ?? {}, mineById.get(id), row, conflicts, `${path}/${id}`));
    } else if (!original || !sameExceptServerStamps(original, row)) {
      // Removido aqui, mas novo ou alterado no servidor: a alteração mais recente fica.
      result.push(row);
    }
  }
  const added = mine.filter(item => !baseById.has(key(item)) && !theirIds.has(key(item)));
  return [...added, ...result];
}

function rebaseValue(base, mine, theirs, conflicts, path) {
  if (same(base, mine)) return theirs;
  if (same(mine, theirs) || same(base, theirs)) {
    if (!hasIdentity(mine) && !isPlainObject(mine)) return mine;
  }
  if (hasIdentity(base ?? []) && hasIdentity(mine) && hasIdentity(theirs ?? [])) {
    return rebaseCollection(base ?? [], mine, theirs ?? [], conflicts, path);
  }
  if (isPlainObject(mine) && isPlainObject(theirs)) {
    const safeBase = isPlainObject(base) ? base : {};
    const result = { ...theirs };
    for (const field of new Set([...Object.keys(safeBase), ...Object.keys(mine)])) {
      if (path === '' && SERVER_OWNED_FIELDS.has(field)) continue;
      if (isCollectionRecordPath(path) && RECORD_TIMESTAMP_FIELDS.has(field)) {
        if (field in mine) result[field] = pickLatestTimestamp(mine[field], theirs[field]);
        continue;
      }
      if (field in mine) result[field] = rebaseValue(safeBase[field], mine[field], theirs[field], conflicts, `${path}/${field}`);
      else if (same(safeBase[field], theirs[field])) delete result[field];
    }
    return result;
  }
  if (same(base, theirs)) return mine;
  conflicts.push(path);
  return conflicts.keepMine ? mine : theirs;
}

/**
 * Depois de uma gravação em que o servidor recusou parte da coleção: `theirs` é a versão gravada, `base` a que foi
 * enviada e `mine` a da tela agora. O que não mudou desde o envio fica como o servidor devolveu; o que a pessoa editou
 * nesse meio-tempo continua na tela, e o servidor confere na próxima gravação.
 */
export function rebaseEditsAfterSave({ base, mine, theirs }) {
  return rebaseValue(base, mine, theirs, Object.assign([], { keepMine: true }), '/colecao');
}

export function rebaseClientState({ base, mine, theirs }) {
  const conflicts = [];
  const state = rebaseValue(base, mine, theirs, conflicts, '');
  return { state, conflicts };
}

/**
 * O mesmo para o estado inteiro. A leitura feita depois da recusa pode trazer o que outra pessoa salvou nesse intervalo,
 * em qualquer lista, em `settings` ou em `configuration`: trocar só as coleções recusadas deixaria as outras antigas com a
 * revisão nova, e a gravação seguinte apagaria o trabalho dela. Em `conflicts` vem o que os dois mudaram para valores
 * diferentes; nas coleções recusadas (`refused`) fica o que a pessoa digitou, porque o servidor confere de novo, e na
 * auditoria ele só acrescenta. O que a resposta não trouxe fica como está na tela.
 */
export function rebaseStateAfterSave({ base, mine, theirs, refused = [] }) {
  const rechecked = [...new Set([...refused, 'audit'])].filter(name => name in base && name in mine && name in theirs);
  const merged = rebaseClientState({ base, mine: { ...mine, ...Object.fromEntries(rechecked.map(name => [name, base[name]])) }, theirs });
  const state = { ...merged.state };
  for (const name of rechecked) state[name] = rebaseEditsAfterSave({ base: base[name], mine: mine[name], theirs: theirs[name] });
  for (const name of Object.keys(mine)) if (!(name in theirs)) state[name] = mine[name];
  return { state, conflicts: merged.conflicts };
}
