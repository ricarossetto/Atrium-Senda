import { isDeepStrictEqual } from 'node:util';

const PROTECTED_INTIMATION_FIELDS = [
  'status', 'unread', 'treatmentStatus', 'treatmentStartedAt', 'treatmentStartedBy',
  'treatedAt', 'treatedBy', 'discardedAt', 'discardedBy', 'treatmentNote',
  'linkedTaskIds', 'taskId', 'deadline', 'deadlineSource', 'fatalDeadline', 'responsible', 'completedAt'
];

const AUTO_DEADLINE_SOURCES = new Set(['eproc', 'pje']);
const ADDITIVE_INTIMATION_FIELDS = ['client', 'clientName', 'contactId', 'text'];
const PROTECTED_TASK_FIELDS = [
  'status', 'deadline', 'fatalDeadline', 'priority', 'responsible', 'responsibles',
  'assigneeUserId', 'followerUserIds', 'completedAt', 'timeLogs', 'timeSpentMinutes',
  'history', 'notes'
];

// Campos de relógio da coleta: variam a cada requisição mesmo quando a fonte devolve
// exatamente o mesmo conteúdo. Replay idêntico mantém os valores já persistidos.
const VOLATILE_INTIMATION_TIMESTAMP_FIELDS = ['createdAt', 'updatedAt', 'sourceCollectedAt'];

function withoutVolatileIntimationTimestamps(record) {
  const copy = { ...record };
  for (const field of VOLATILE_INTIMATION_TIMESTAMP_FIELDS) delete copy[field];
  return copy;
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== '';
}

function isAutoDeadlineSource(value) {
  return AUTO_DEADLINE_SOURCES.has(String(value || '').toLowerCase());
}

function isRecordObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * União estável de `sourceAliases`: preserva os aliases existentes, acrescenta os
 * novos sem duplicar e nunca guarda um ID primário do próprio registro. Vale tanto
 * para casamento direto quanto para casamento por alias.
 */
function mergeSourceAliases(current, incoming, excluded = [], extra = []) {
  const aliases = [];
  const blocked = new Set(excluded
    .map(value => String(value ?? '').trim())
    .filter(Boolean));
  const addAlias = candidate => {
    const text = String(candidate ?? '').trim();
    if (!text || blocked.has(text) || aliases.includes(text)) return;
    aliases.push(text);
  };
  for (const alias of Array.isArray(current?.sourceAliases) ? current.sourceAliases : []) addAlias(alias);
  for (const alias of Array.isArray(incoming?.sourceAliases) ? incoming.sourceAliases : []) addAlias(alias);
  for (const candidate of extra) addAlias(candidate);
  return aliases;
}

function applySourceAliases(merged, current, incoming, excluded = [], extra = []) {
  const aliases = mergeSourceAliases(current, incoming, excluded, extra);
  if (aliases.length) merged.sourceAliases = aliases;
  else delete merged.sourceAliases;
  return merged;
}

/**
 * Normaliza um registro de intimação para comparação de novidade: `sourceAliases`
 * vazio, repetido ou com ID primário é ajustado como no merge, sem alterar o original.
 */
export function normalizeExternalIntimationRecord(record) {
  if (!isRecordObject(record)) return record;
  const normalized = { ...record };
  applySourceAliases(normalized, record, null, [normalized.id, normalized.externalId]);
  return normalized;
}

function looksLikeTaskRecord(record) {
  if (!isRecordObject(record)) return false;
  const id = String(record.id ?? record.externalId ?? '');
  return id.startsWith('task:')
    || Object.prototype.hasOwnProperty.call(record, 'sourceDeadline')
    || Object.prototype.hasOwnProperty.call(record, 'responsible')
    || Object.prototype.hasOwnProperty.call(record, 'completedAt')
    || (Object.prototype.hasOwnProperty.call(record, 'status') && Object.prototype.hasOwnProperty.call(record, 'deadline'));
}

/**
 * No casamento por alias de tarefas, preserva a curadoria humana como o upsert do
 * cliente já faz: status, prazo, responsável, conclusão e demais campos protegidos
 * não são sobrescritos pela coleta. O prazo só acompanha a fonte quando o valor
 * recebido vem declarado pela própria fonte e o prazo local não foi digitado à mão.
 */
function protectTaskCurationFields(merged, current, incoming) {
  const currentHasDeadline = Object.prototype.hasOwnProperty.call(current, 'deadline');
  // Mesma regra de `upsertExternalTask` (js/features/tasks.js): só
  // `sourceReportedDeadlineAt` identifica prazo declarado pela fonte. `sourceDeadline`
  // continua reconhecido por `looksLikeTaskRecord` para proteger tarefas legadas, mas
  // não autoriza sobrescrever prazo por atualização externa (R47D-REV-03).
  const incomingDeadline = String(incoming?.deadline || '').trim();
  const incomingSourceDeadline = String(incoming?.sourceReportedDeadlineAt || '').trim();
  const localDeadline = String(current?.deadline || '').trim();
  const localSourceDeadline = String(current?.sourceReportedDeadlineAt || '').trim();
  const incomingDeadlineFromSource = Boolean(incomingDeadline) && incomingDeadline === incomingSourceDeadline;
  const localDeadlineIsHuman = Boolean(localDeadline) && localDeadline !== localSourceDeadline;
  for (const field of PROTECTED_TASK_FIELDS) {
    if (field === 'deadline') {
      if (incomingDeadlineFromSource && !localDeadlineIsHuman) merged.deadline = incoming.deadline;
      else if (currentHasDeadline) merged.deadline = current.deadline;
      else delete merged.deadline;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(current, field)) merged[field] = current[field];
    else delete merged[field];
  }
  return merged;
}

/**
 * A paridade de `deadlineConflict` vale para tarefas reconhecidas por
 * `looksLikeTaskRecord` (incluindo prefixo `task:`) e também para qualquer
 * registro que traga o campo `deadlineConflict` próprio em `current` ou
 * `incoming`; assim o registro mínimo sintético não diverge do upsert
 * (R49B-REV-02) sem estender a heurística de tarefa a outros domínios.
 */
function shouldApplyDeadlineConflictParity(current, incoming) {
  return looksLikeTaskRecord(current)
    || looksLikeTaskRecord(incoming)
    || Object.prototype.hasOwnProperty.call(current, 'deadlineConflict')
    || Object.prototype.hasOwnProperty.call(incoming, 'deadlineConflict');
}

/**
 * Mesma regra de `deadlineConflict` do `upsertExternalTask` (js/features/tasks.js):
 * objeto substitui o aviso atual, `null` remove o campo e valores que não sejam
 * objeto nem `null` (`''`, `false`, `undefined`) preservam o existente (R48C-REV-03).
 */
function applyDeadlineConflictParity(merged, current, incoming) {
  if (!Object.prototype.hasOwnProperty.call(incoming, 'deadlineConflict')) return merged;
  const value = incoming.deadlineConflict;
  if (value && typeof value === 'object') merged.deadlineConflict = value;
  else if (value === null) delete merged.deadlineConflict;
  else if (Object.prototype.hasOwnProperty.call(current, 'deadlineConflict')) merged.deadlineConflict = current.deadlineConflict;
  else delete merged.deadlineConflict;
  return merged;
}

/**
 * Chaves de identidade de um registro externo: id, externalId e aliases já
 * absorvidos (`sourceAliases`). Usada para reconhecer o mesmo registro quando a
 * fonte passa a emitir um ID novo para o mesmo item (ex.: notificação do eproc
 * sem data de fonte que trocou o fallback UTC pelo dia civil de São Paulo).
 */
export function recordIdentityKeys(record, key = 'externalId') {
  if (!isRecordObject(record)) return [];
  const keys = [];
  const add = value => {
    const text = String(value ?? '').trim();
    if (text && !keys.includes(text)) keys.push(text);
  };
  add(record[key]);
  add(record.id);
  add(record.externalId);
  if (Array.isArray(record.sourceAliases)) for (const alias of record.sourceAliases) add(alias);
  return keys;
}

/**
 * Merge de coleções externas por identidade (equivalente ao antigo `mergeBy` do
 * servidor, agora ciente de `sourceAliases`). Quando o casamento acontece apenas
 * por alias, o registro existente mantém `id`/`externalId` já persistidos, o ID
 * recebido entra em `sourceAliases` e a curadoria de tarefas é preservada; no
 * casamento direto os campos recebidos continuam atualizando o registro, mas
 * `sourceAliases` é preservado e unido sem duplicatas.
 */
export function mergeRecordsByIdentity(left = [], right = [], key = 'externalId') {
  const result = Array.isArray(left) ? [...left] : [];
  for (const incoming of Array.isArray(right) ? right : []) {
    if (!isRecordObject(incoming)) continue;
    const value = incoming?.[key] ?? incoming?.id;
    const direct = value !== undefined && value !== null && value !== ''
      ? result.findIndex(item => (item?.[key] ?? item?.id) === value)
      : -1;
    let index = direct;
    if (index < 0) {
      const incomingKeys = recordIdentityKeys(incoming, key);
      if (incomingKeys.length) {
        index = result.findIndex(item => recordIdentityKeys(item, key).some(candidate => incomingKeys.includes(candidate)));
      }
    }
    if (index < 0) {
      result.unshift(incoming);
      continue;
    }
    const current = result[index];
    const merged = { ...current, ...incoming };
    if (direct < 0) {
      if (hasValue(current.id)) merged.id = current.id;
      if (hasValue(current.externalId)) merged.externalId = current.externalId;
      if (hasValue(current[key])) merged[key] = current[key];
      applySourceAliases(merged, current, incoming, [merged.id, merged.externalId, merged[key]], [
        incoming.id, incoming.externalId, incoming[key]
      ]);
      if (looksLikeTaskRecord(current) || looksLikeTaskRecord(incoming)) {
        protectTaskCurationFields(merged, current, incoming);
      }
    } else {
      applySourceAliases(merged, current, incoming, [merged.id, merged.externalId, merged[key]]);
    }
    if (shouldApplyDeadlineConflictParity(current, incoming)) {
      applyDeadlineConflictParity(merged, current, incoming);
    }
    result[index] = merged;
  }
  return result;
}

function resolveLiveIntimationIndex(records, startIndex) {
  let index = startIndex;
  const visited = new Set();
  while (index >= 0 && index < records.length) {
    if (visited.has(index)) return -1;
    visited.add(index);
    const item = records[index];
    if (!item || item.captureSuppressed) return -1;
    const target = String(item.mergedInto ?? '').trim();
    if (!target) return index;
    const next = records.findIndex(candidate => !candidate?.captureSuppressed
      && (String(candidate?.id ?? '') === target || String(candidate?.externalId ?? '') === target));
    if (next < 0) return -1;
    index = next;
  }
  return -1;
}

function findAliasIntimationIndex(records, incomingKeys) {
  for (let index = 0; index < records.length; index += 1) {
    const item = records[index];
    if (!item || item.captureSuppressed) continue;
    if (!recordIdentityKeys(item).some(candidate => incomingKeys.includes(candidate))) continue;
    const resolved = resolveLiveIntimationIndex(records, index);
    if (resolved >= 0) return resolved;
  }
  return -1;
}

export function mergeExternalIntimations(left = [], right = []) {
  const result = [];
  const suppressedTail = [];
  const suppressedKeys = new Set();
  const suppressedKeysFor = record => [record?.id, record?.externalId]
    .map(value => String(value ?? '').trim())
    .filter(Boolean);
  for (const existing of Array.isArray(left) ? left : []) {
    if (!isRecordObject(existing)) continue;
    if (existing.captureSuppressed) {
      const keys = suppressedKeysFor(existing);
      if (keys.length && keys.some(key => suppressedKeys.has(key))) continue;
      for (const key of keys) suppressedKeys.add(key);
      suppressedTail.push(existing);
      continue;
    }
    result.push(existing);
  }
  for (const incoming of Array.isArray(right) ? right : []) {
    if (!isRecordObject(incoming)) continue;
    if (incoming.captureSuppressed) {
      const keys = suppressedKeysFor(incoming);
      if (keys.some(key => suppressedKeys.has(key))) continue;
      for (const key of keys) suppressedKeys.add(key);
      suppressedTail.push(incoming);
      continue;
    }
    const identity = incoming.externalId ?? incoming.id;
    const direct = identity !== undefined && identity !== null && identity !== ''
      ? result.findIndex(item => !item?.captureSuppressed && (item?.externalId ?? item?.id) === identity)
      : -1;
    let index = direct;
    if (index < 0) {
      const incomingKeys = recordIdentityKeys(incoming);
      if (incomingKeys.length) index = findAliasIntimationIndex(result, incomingKeys);
    }
    if (index < 0) {
      result.unshift(incoming);
      continue;
    }
    const current = result[index];
    const merged = { ...current, ...incoming };
    if (direct < 0) {
      // Casamento por alias (ex.: ID legado do eproc sem data de fonte): preserva os IDs
      // já persistidos e acumula o ID novo em sourceAliases para os próximos merges.
      if (hasValue(current.id)) merged.id = current.id;
      if (hasValue(current.externalId)) merged.externalId = current.externalId;
      applySourceAliases(merged, current, incoming, [merged.id, merged.externalId], [incoming.id, incoming.externalId]);
    } else {
      applySourceAliases(merged, current, incoming, [merged.id, merged.externalId]);
    }

    // Só a própria fonte oficial pode alterar o par (data + origem), e apenas quando
    // o valor vigente é idêntico ao último por ela declarado. Sem origem elegível na
    // entrada, a nova data fica só como referência e não vira prazo operativo.
    const sourceUpdatedDeadline = isAutoDeadlineSource(current?.deadlineSource)
      && hasValue(current?.sourceReportedDeadlineAt)
      && current.deadline === current.sourceReportedDeadlineAt
      && hasValue(incoming?.deadline)
      && isAutoDeadlineSource(incoming?.deadlineSource)
      && hasValue(incoming?.sourceReportedDeadlineAt)
      && incoming.sourceReportedDeadlineAt !== current.sourceReportedDeadlineAt;

    for (const field of PROTECTED_INTIMATION_FIELDS) {
      if (field === 'deadline' && sourceUpdatedDeadline) {
        merged.deadline = incoming.deadline;
        continue;
      }
      if (field === 'deadlineSource') {
        if (sourceUpdatedDeadline) {
          merged.deadlineSource = incoming.deadlineSource;
        } else if (Object.prototype.hasOwnProperty.call(current, field)) {
          merged.deadlineSource = current.deadlineSource;
        } else if (hasValue(current?.deadline)) {
          // Prazo legado sem origem declarada: o merge não inventa proveniência.
          delete merged.deadlineSource;
        }
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(current, field)) merged[field] = current[field];
    }
    for (const field of ADDITIVE_INTIMATION_FIELDS) {
      if (!hasValue(incoming?.[field]) && hasValue(current?.[field])) merged[field] = current[field];
    }
    const contentUnchanged = isDeepStrictEqual(
      withoutVolatileIntimationTimestamps(current),
      withoutVolatileIntimationTimestamps(merged)
    );
    if (contentUnchanged) {
      // Replay idêntico: preserva exatamente os timestamps do registro persistido
      // (inclusive a ausência de campo em registros legados), para o gate de novidade
      // não gravar nem avançar a revisão só porque a coleta tem relógio novo.
      for (const field of VOLATILE_INTIMATION_TIMESTAMP_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(current, field)) merged[field] = current[field];
        else delete merged[field];
      }
    } else {
      // Mudança real de conteúdo atualiza updatedAt, mas createdAt e sourceCollectedAt
      // permanecem os originais do registro já persistido.
      for (const field of ['createdAt', 'sourceCollectedAt']) {
        if (hasValue(current?.[field])) merged[field] = current[field];
      }
    }
    result[index] = merged;
  }
  return suppressedTail.length ? [...result, ...suppressedTail] : result;
}
