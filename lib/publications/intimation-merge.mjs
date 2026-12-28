const PROTECTED_INTIMATION_FIELDS = [
  'status', 'unread', 'treatmentStatus', 'treatmentStartedAt', 'treatmentStartedBy',
  'treatedAt', 'treatedBy', 'discardedAt', 'discardedBy', 'treatmentNote',
  'linkedTaskIds', 'taskId', 'deadline', 'deadlineSource', 'fatalDeadline', 'responsible', 'completedAt'
];

const AUTO_DEADLINE_SOURCES = new Set(['eproc', 'pje']);
const ADDITIVE_INTIMATION_FIELDS = ['client', 'clientName', 'contactId', 'text'];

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
 * por alias, o registro existente mantém `id`/`externalId` já persistidos e o ID
 * recebido entra em `sourceAliases`; casamento direto preserva o comportamento
 * anterior de sobrescrever os campos com o registro recebido.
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
      const aliases = [];
      const addAlias = candidate => {
        const text = String(candidate ?? '').trim();
        if (!text || text === String(merged.id ?? '') || text === String(merged.externalId ?? '') || text === String(merged[key] ?? '') || aliases.includes(text)) return;
        aliases.push(text);
      };
      for (const alias of Array.isArray(current.sourceAliases) ? current.sourceAliases : []) addAlias(alias);
      for (const alias of Array.isArray(incoming.sourceAliases) ? incoming.sourceAliases : []) addAlias(alias);
      addAlias(incoming.id);
      addAlias(incoming.externalId);
      addAlias(incoming[key]);
      if (aliases.length) merged.sourceAliases = aliases;
    }
    result[index] = merged;
  }
  return result;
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
      if (incomingKeys.length) {
        index = result.findIndex(item => !item?.captureSuppressed && recordIdentityKeys(item).some(candidate => incomingKeys.includes(candidate)));
      }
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
      const aliases = [];
      const addAlias = candidate => {
        const text = String(candidate ?? '').trim();
        if (!text || text === String(merged.id ?? '') || text === String(merged.externalId ?? '') || aliases.includes(text)) return;
        aliases.push(text);
      };
      for (const alias of Array.isArray(current.sourceAliases) ? current.sourceAliases : []) addAlias(alias);
      for (const alias of Array.isArray(incoming.sourceAliases) ? incoming.sourceAliases : []) addAlias(alias);
      addAlias(incoming.id);
      addAlias(incoming.externalId);
      if (aliases.length) merged.sourceAliases = aliases;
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
    result[index] = merged;
  }
  return suppressedTail.length ? [...result, ...suppressedTail] : result;
}
