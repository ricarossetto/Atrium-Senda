import { cleanCnj, formatCnj } from './cnj.js?v=3.5.0';
import { NESTED_FINANCE_FIELDS, normalizeImportedNestedFinanceStatus } from './finance-status-rules.js?v=3.6.1-r76f.1';
import { withoutProcessFinance } from './plan-access.js?v=3.6.1-r42c.1';
import { isoDate, uid } from './store.js?v=3.6.1-r41l.1';

/** O arquivo traz o campo? Vazio e lista vazia não apagam o que está cadastrado nem substituem o valor inicial. */
const filled = value => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && !value.length);
const onlyFilled = record => Object.fromEntries(Object.entries(record).filter(([, value]) => filled(value)));
const textOf = value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? ''));
const isPrivate = record => String(record?.scope || '').toLowerCase() === 'private';

/** Quem é dono do registro não muda por importação, e a marca de resumo é só da leitura. */
const KEPT_FIELDS = ['id', 'scope', 'privateOwnerUserId', 'ownerUserId', 'financeSummary'];
const without = (record, fields) => Object.fromEntries(Object.entries(record).filter(([field]) => !fields.includes(field)));

/** Número CNJ vale com ou sem pontuação, como no formulário. Os demais só quando são iguais. */
function processNumberKey(process) {
  const digits = cleanCnj(process.number || process.protocol);
  return digits.length === 20 ? digits : String(process.number || '').trim();
}

const sameId = (left, right) => filled(right) && String(left ?? '') === String(right);

/** O mesmo identificador ou número pode estar no escritório e no particular: vale o do acervo que o arquivo informa. */
const preferred = (candidates, record) => candidates.find(item => isPrivate(item) === isPrivate(record)) || null;

/** Com o acervo informado no arquivo, o processo do outro acervo não serve: um não vira o outro. */
function findProcess(processes, record, keyOf) {
  const key = keyOf(record);
  const sameNumber = key ? processes.filter(item => item && keyOf(item) === key) : [];
  const byNumber = preferred(sameNumber, record) || (filled(record.scope) ? null : sameNumber[0]);
  if (byNumber) return byNumber;
  const byId = processes.filter(item => sameId(item?.id, record.id));
  return preferred(byId, record) || byId[0] || null;
}

function findRecord(records, record, identityOf = item => item.id) {
  const found = records.filter(item => item && sameId(identityOf(item), identityOf(record)));
  return preferred(found, record) || found[0] || null;
}

/** A tarefa que veio de uma coleta é reconhecida pelo identificador externo, como em `upsertExternalTask`. */
const taskIdentity = task => task.externalId || task.id;

/** Campos que uma lista simples de publicações pode trazer. */
const PLAIN_PUBLICATION_FIELDS = ['id', 'source', 'status', 'title', 'process', 'client', 'court', 'publishedAt', 'text', 'description', 'term'];

/**
 * Leva para a tela os registros de um arquivo JSON. Registro novo recebe valores iniciais no que faltar; o já cadastrado
 * muda só no que o arquivo traz, e o resto (sigilo, monitoramento, texto, situação, datas) continua como está.
 *
 * Os processos entram primeiro: quando o número já está cadastrado, o processo mantém o identificador que tem, e as
 * tarefas, os compromissos e as publicações do arquivo passam a apontar para ele.
 *
 * `upsertTask(registro, atual)` grava a tarefa pela regra das atualizações externas. Devolve `requested`
 * (`[{ collection, id }]`), `finance` (identificador do processo → `{ sent, before }`, para conferir os honorários depois
 * da gravação) e `keptTasks`, as tarefas cadastradas em que essa regra manteve dado diferente do que veio no arquivo.
 */
export function applyJsonImport(store, payload, { upsertTask, financeBlocked = false, defaultTerm = '' }) {
  const requested = [];
  const finance = new Map();
  const keptTasks = new Set();
  const finalProcessIds = new Map();
  /** Um arquivo grande compara cada processo com todos os cadastrados: a forma do número é calculada uma vez por registro. */
  const numberKeys = new WeakMap();
  const numberKeyOf = process => {
    if (!numberKeys.has(process)) numberKeys.set(process, processNumberKey(process));
    return numberKeys.get(process);
  };
  const listOf = collection => (Array.isArray(store.state[collection]) ? store.state[collection] : (store.state[collection] = []));
  const isRecord = record => Boolean(record) && typeof record === 'object' && !Array.isArray(record);

  /** Cria com os valores iniciais ou altera só os campos informados. */
  const write = (collection, existing, fields, initial) => {
    const records = listOf(collection);
    const record = existing
      ? { ...existing, ...without(fields, KEPT_FIELDS) }
      : { ...fields, ...Object.fromEntries(Object.entries(initial()).filter(([field]) => !filled(fields[field]))) };
    if (!filled(record.id)) record.id = filled(fields.id) ? fields.id : uid(collection);
    if (existing) records[records.indexOf(existing)] = record;
    else records.unshift(record);
    store.save();
    requested.push({ collection, id: String(record.id) });
    return record;
  };
  const now = () => new Date().toISOString();
  const linked = record => {
    const id = finalProcessIds.get(String(record.processId ?? ''));
    return filled(record.processId) && id ? { ...record, processId: id } : record;
  };

  /** Situações aninhadas legadas do arquivo seguem a tabela do backend; valor desconhecido fica para o flush recusar. */
  const withNormalizedNestedStatuses = record => {
    let result = record;
    for (const field of NESTED_FINANCE_FIELDS) {
      const items = record[field];
      if (!Array.isArray(items)) continue;
      let copied = null;
      items.forEach((item, index) => {
        if (!isRecord(item) || !filled(item.status)) return;
        const { status, changed } = normalizeImportedNestedFinanceStatus(field, item.status);
        if (!changed) return;
        copied ||= items.slice();
        const next = { ...item, status };
        if (next.legacyStatus === undefined) next.legacyStatus = item.status;
        copied[index] = next;
      });
      if (copied) {
        if (result === record) result = { ...record };
        result[field] = copied;
      }
    }
    return result;
  };

  const importProcess = source => {
    const { financeSummary, ...given } = withNormalizedNestedStatuses(onlyFilled(source));
    const existing = findProcess(listOf('processes'), given, numberKeyOf);
    // O número já cadastrado continua como está escrito; o novo entra na forma oficial.
    if (cleanCnj(given.number).length === 20) {
      if (existing && processNumberKey(existing) === cleanCnj(given.number)) delete given.number;
      else given.number = formatCnj(given.number);
    }
    const process = write('processes', existing, financeBlocked ? withoutProcessFinance(given) : given, () => ({
      id: uid('proc'), number: '', client: 'Cliente não informado', secrecy: false, monitoring: 'active', source: 'Arquivo JSON',
      lastMovement: 'Importado via JSON', lastMovementAt: isoDate(), createdAt: now()
    }));
    const id = String(process.id);
    if (filled(given.externalId) && !finalProcessIds.has(String(given.externalId))) finalProcessIds.set(String(given.externalId), process.id);
    if (filled(given.id)) finalProcessIds.set(String(given.id), process.id);
    // Processo repetido no arquivo: vale a soma do que ele traz, e a comparação é com o que havia antes da importação.
    const known = finance.get(id);
    finance.set(id, { before: known ? known.before : existing, sent: { ...known?.sent, ...given } });
  };

  const importPublication = source => {
    const given = linked(onlyFilled(source));
    if (!filled(given.text) && filled(given.description)) given.text = given.description;
    write('intimations', findRecord(listOf('intimations'), given), given, () => ({
      id: uid('int'), source: 'Arquivo JSON', status: 'nova', unread: true, title: 'Intimação importada', process: '', client: '', court: '',
      publishedAt: isoDate(), text: '', term: defaultTerm, createdAt: now()
    }));
  };

  const importTask = source => {
    const given = linked(onlyFilled(source));
    const existing = findRecord(listOf('tasks'), given, taskIdentity) || findRecord(listOf('tasks'), given);
    const fields = existing
      ? { ...without(given, KEPT_FIELDS), id: existing.id }
      : { id: uid('task'), title: 'Tarefa importada', status: 'triagem', source: 'Arquivo JSON', priority: 'normal', responsible: 'Advogado', createdAt: now(), ...given };
    const saved = upsertTask(fields, existing);
    const id = String((saved || fields).id);
    if (existing && Object.entries(fields).some(([field, value]) => textOf(saved?.[field]) !== textOf(value))) keptTasks.add(id);
    requested.push({ collection: 'tasks', id });
  };

  const importEvent = source => {
    const given = linked(onlyFilled(source));
    write('agenda', findRecord(listOf('agenda'), given), given, () => ({
      id: uid('agenda'), title: 'Compromisso importado', date: isoDate(), source: 'Arquivo JSON', createdAt: now()
    }));
  };

  if (Array.isArray(payload)) {
    for (const record of payload) {
      if (record?.title || record?.text) importPublication(Object.fromEntries(PLAIN_PUBLICATION_FIELDS.map(field => [field, record[field]])));
    }
  } else if (isRecord(payload)) {
    const recordsOf = collection => (Array.isArray(payload[collection]) ? payload[collection].filter(isRecord) : []);
    if (['intimations', 'tasks', 'processes', 'agenda'].some(collection => Array.isArray(payload[collection]))) {
      recordsOf('processes').forEach(importProcess);
      recordsOf('intimations').forEach(importPublication);
      recordsOf('tasks').forEach(importTask);
      recordsOf('agenda').forEach(importEvent);
    } else if (payload.title || payload.text) importPublication(payload);
  }
  return { requested, finance, keptTasks: [...keptTasks] };
}
