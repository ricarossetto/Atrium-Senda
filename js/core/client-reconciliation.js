import { collectionKey, findLinkedProcess } from './office-scope.js?v=3.6.1-r40i.3';
import { hasProcessFinance, processFinanceWasRefused } from './plan-access.js?v=3.6.1-r41o.1';

const UNKNOWN_CLIENT = /^(?:cliente\s+)?(?:n[aã]o\s+(?:informado|identificado|vinculado)|ainda\s+n[aã]o\s+vinculado|n\/?i|sem\s+cliente)$/i;
const MINIMUM_CONFIDENCE = 0.9;

export function normalizeProcessNumber(value) {
  return String(value || '').replace(/\D/g, '');
}

export function isKnownClientName(value) {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  return name.length >= 3 && !UNKNOWN_CLIENT.test(name);
}

function normalizedName(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Avisa o servidor de que uma pessoa trocou o cliente de um registro já gravado. Ele confere e grava a data em
 * `clientTypedAt`, para a coleta não confundir o nome digitado com um que ela mesma copiou.
 */
export function markTypedClient(records, defaults, now = new Date().toISOString()) {
  const record = defaults?.id ? (Array.isArray(records) ? records : []).find(item => item?.id === defaults.id && collectionKey(item) === collectionKey(defaults)) : null;
  if (!record || !isKnownClientName(record.client) || normalizedName(record.client) === normalizedName(defaults.client)) return false;
  record.clientTypedAt = now;
  return true;
}

/**
 * O mesmo para o registro criado agora: vale o cliente que a pessoa informou, e não o que o formulário já trazia nem o
 * que veio do processo escolhido.
 */
export function markNewClient(records, created, defaults, processes, now = new Date().toISOString()) {
  if (!created?.id || defaults?.id) return false;
  const process = findLinkedProcess(processes, created);
  if (process && normalizedName(process.client) === normalizedName(created.client)) return false;
  return markTypedClient(records, { ...created, client: defaults?.client }, now);
}

/**
 * Publicação que a pessoa cadastra em um processo que, para ela, só existe como particular: recebe o cliente dele junto
 * com o vínculo, que a mantém dela mesmo que o escritório venha a ter o processo. Só o cliente ficaria à vista da equipe.
 */
export function linkOwnPublication(record, processes) {
  if (!record || record.processId || isKnownClientName(record.client)) return record;
  const process = findLinkedProcess(processes, record, { anyCollection: true });
  if (!process || collectionKey(process) === 'office' || !isKnownClientName(process.client)) return record;
  return { ...record, processId: process.id, client: process.client, ...(process.contactId ? { contactId: process.contactId } : {}) };
}

export const REFUSED_CLIENT_MESSAGE = 'Registro salvo sem o cliente ou o processo particular, que não pode entrar em um registro do escritório. Se o escritório também atende esse cliente, informe-o no processo do escritório.';

export const REFUSED_FINANCE_MESSAGE = 'Processo salvo sem os honorários e a requisição: o servidor não aceitou esses dados. Eles não foram gravados.';

/** O processo já tinha honorários ou requisição, e a alteração ou a exclusão deles foi recusada. */
export const KEPT_FINANCE_MESSAGE = 'Processo salvo, mas os honorários e a requisição continuam como estavam: o servidor não aceitou a alteração desses dados.';

export const DISCARDED_RECORD_MESSAGE = 'Registro não salvo: seu acesso não permite gravar com os dados informados. Escolha um processo da lista ou fale com quem administra o escritório.';

/** Parte de uma série recorrente: a recusa também acontece quando um colega dividiu ou excluiu a série antes. Não diz qual foi o motivo. */
export const DISCARDED_SERIES_MESSAGE = 'Alteração não salva: a série mudou ou não aceita estes dados. Atualize a página e confira a série e o processo informado.';

/** No cadastro do próprio processo ou contato não há lista de processos para escolher. */
export const DISCARDED_CADASTRO_MESSAGE = 'Registro não salvo: seu acesso não permite gravar com os dados informados. Confira os dados ou fale com quem administra o escritório.';

/** Edição devolvida inteira: não diz qual vínculo foi recusado, porque ele pode ser particular de outra pessoa. */
export const RESTORED_RECORD_MESSAGE = 'Alteração não salva: seu acesso não permite gravar com os dados informados, e o registro continua como estava. Confira o número do processo ou fale com quem administra o escritório.';

/** Quem recebe só o resumo financeiro do processo tentou mudar também outros dados. */
export const PARTIAL_PROCESS_MESSAGE = 'Honorários e requisição salvos. Os demais dados do processo continuam como estavam, porque seu perfil não os altera.';

export const RELEASED_RECORD_MESSAGE = 'Registro salvo. Ele não aparece mais para você, porque o acesso depende do responsável ou do processo.';

const listsRecord = (records, collection, sent) => (Array.isArray(records) ? records : []).some(item => item?.collection === collection && String(item.id) === String(sent?.id));

/** O registro que esta tela enviou não está mais nela? `records` já é a versão gravada. */
export function recordWasDiscarded(records, sent) {
  return Boolean(sent?.id) && !(Array.isArray(records) ? records : []).some(item => item?.id === sent.id);
}

/**
 * O servidor devolveu o cliente, o vínculo ou o número do processo que esta tela acabou de enviar, ou descartou o
 * registro inteiro? `records` já é a versão gravada.
 */
export function clientWasRefused(records, sent) {
  if (!sent?.id) return false;
  if (recordWasDiscarded(records, sent)) return true;
  const saved = records.find(item => item?.id === sent.id && collectionKey(item) === collectionKey(sent));
  return Boolean(saved) && (normalizedName(saved.client) !== normalizedName(sent.client)
    || ['contactId', 'clientContactId', 'processId'].some(field => Boolean(sent[field]) && String(saved[field] || '') !== String(sent[field]))
    || ['process', 'processNumber'].some(field => Boolean(normalizeProcessNumber(sent[field])) && normalizeProcessNumber(saved[field]) !== normalizeProcessNumber(sent[field])));
}

function discardedMessage(collection, sent) {
  if (['processes', 'contacts'].includes(collection)) return DISCARDED_CADASTRO_MESSAGE;
  return sent.recurrence?.splitFrom || sent.recurrence?.exceptionOf ? DISCARDED_SERIES_MESSAGE : DISCARDED_RECORD_MESSAGE;
}

/**
 * O que o formulário avisa depois de gravar `sent`; `null` quando o servidor manteve o que esta tela enviou. Com `saved`
 * falso, o que a pessoa digitou não existe em nenhum outro lugar: o formulário precisa continuar aberto. `before` é o
 * registro como estava quando a edição começou.
 */
export function refusalNotice(store, collection, sent, before = null) {
  if (!collection || !sent?.id) return null;
  const last = store.lastFlush;
  const records = store.state[collection];
  if (listsRecord(last?.restoredRecords, collection, sent)) return { saved: false, message: RESTORED_RECORD_MESSAGE };
  if (listsRecord(last?.partialRecords, collection, sent)) return { saved: true, message: PARTIAL_PROCESS_MESSAGE };
  if (listsRecord(last?.releasedRecords, collection, sent) && recordWasDiscarded(records, sent)) return { saved: true, released: true, message: RELEASED_RECORD_MESSAGE };
  if (!last?.discardedCollections?.includes?.(collection)) return null;
  if (recordWasDiscarded(records, sent)) return { saved: false, message: discardedMessage(collection, sent) };
  const saved = collection === 'processes' ? records.find(item => item?.id === sent.id && collectionKey(item) === collectionKey(sent)) : null;
  const refused = [clientWasRefused(records, sent) ? REFUSED_CLIENT_MESSAGE : '', processFinanceWasRefused(saved, sent, before) ? (hasProcessFinance(saved) ? KEPT_FINANCE_MESSAGE : REFUSED_FINANCE_MESSAGE) : ''].filter(Boolean);
  return refused.length ? { saved: true, message: refused.join(' ') } : null;
}

/**
 * Aplica os vínculos entre cliente e processo. O mesmo número pode ter um cadastro do escritório e um
 * particular por pessoa: o vínculo diz de qual acervo é (`scope` e `privateOwnerUserId`; sem eles, do
 * escritório) e só alcança processo, tarefas, compromissos e contatos desse acervo. `collectionOf` informa o
 * acervo de cada registro quando ele ainda não está gravado no próprio registro.
 */
export function applyClientReconciliation(state, links = [], { collectionOf = collectionKey } = {}) {
  if (!state || typeof state !== 'object' || !Array.isArray(links)) return { linkedProcesses: 0, updatedRecords: 0 };
  const contacts = Array.isArray(state.contacts) ? state.contacts : [];
  const collections = ['intimations', 'tasks', 'agenda', 'events', 'documents', 'financial'];
  let linkedProcesses = 0;
  let updatedRecords = 0;

  for (const link of links) {
    const processNumber = normalizeProcessNumber(link?.processNumber);
    const clientName = String(link?.clientName || '').replace(/\s+/g, ' ').trim();
    const confidence = Number(link?.confidence);
    if (processNumber.length !== 20 || !isKnownClientName(clientName) || !Number.isFinite(confidence) || confidence < MINIMUM_CONFIDENCE) continue;
    const collection = collectionKey(link);
    const registered = (state.processes || []).filter(item => normalizeProcessNumber(item.number) === processNumber && collectionOf(item) === collection);
    const process = registered.find(item => link.processId && String(item.id || '') === String(link.processId)) || registered[0];
    // O processo pode chegar do servidor já com este vínculo: faltam as tarefas e os demais registros da tela.
    const alreadyLinked = Boolean(process?.clientLinkProvenance && link.contactId && String(process.contactId || '') === String(link.contactId)
      && normalizedName(process.client) === normalizedName(clientName));
    if (!process || (!alreadyLinked && (isKnownClientName(process.client) || process.contactId))) continue;

    // O particular pode usar um contato do escritório; o escritório nunca usa o de uma pessoa.
    const reachable = contacts.filter(item => [collection, 'office'].includes(collectionOf(item)))
      .sort((left, right) => Number(collectionOf(right) === collection) - Number(collectionOf(left) === collection));
    const contactById = link.contactId ? reachable.find(item => String(item.id || '') === String(link.contactId)) : null;
    const contactByName = reachable.find(item => normalizedName(item.name) === normalizedName(clientName));
    const contact = contactById || contactByName;
    // Vínculo durável exige contato oficial com papel 'cliente' e nome coincidente;
    // nome sugerido pelo modelo sem contato correspondente não é gravado.
    if (!contact || contact.contactRole !== 'cliente' || normalizedName(contact.name) !== normalizedName(clientName)) continue;
    if (!alreadyLinked) {
      process.client = contact.name;
      if (contact.id) process.contactId = contact.id;
      process.clientLinkProvenance = {
        method: link.method || 'ai-grounded',
        confidence,
        evidence: String(link.evidence || '').slice(0, 280),
        model: String(link.model || '').slice(0, 80),
        linkedAt: link.linkedAt || new Date().toISOString()
      };
      linkedProcesses += 1;
      updatedRecords += 1;
    }

    for (const name of collections) {
      for (const record of Array.isArray(state[name]) ? state[name] : []) {
        const sameProcess = normalizeProcessNumber(record.process || record.processNumber || record.number) === processNumber
          || (record.processId && [process.id, process.externalId].filter(Boolean).includes(record.processId));
        if (!sameProcess || collectionOf(record) !== collection) continue;
        let changed = false;
        if (!isKnownClientName(record.client)) { record.client = process.client; changed = true; }
        if (!record.process) { record.process = process.number; changed = true; }
        if (!record.processId && process.id) { record.processId = process.id; changed = true; }
        if (contact?.id && !record.contactId && !record.clientContactId) {
          record.contactId = contact.id;
          record.clientContactId = contact.id;
          changed = true;
        }
        if (changed) updatedRecords += 1;
      }
    }
  }

  return { linkedProcesses, updatedRecords };
}
