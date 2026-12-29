import { mergePjeCommunicationsIntoState } from './judicial-communications.mjs';
import { parseStrictDateOnly } from '../../../core/strict-date.mjs';
import { plural } from '../../../plural.mjs';
import { mergeProjectedPjeIntimations, projectPjeCommunicationsToIntimations } from './project-intimations.mjs';
import { applySourceDeadlineSync, planSourceDeadlineSync, taskDeadlineOwnership } from '../../../publications/source-deadline-sync.mjs';
import { extractLocalityFromCourt } from '../../../processes/county-extractor.mjs';

import { pjeTaskTitle, LEGACY_PJE_BUCKET_TITLE_RE } from '../../source-task-label.mjs';
import { normalizeBounded } from '../../../bounded-normalize.mjs';
import { collectionKey } from '../../../../js/core/office-scope.js';
import { collectionTargets, indexCollected, indexRegistrations, linkToRegistration } from '../../../office/process-registrations.mjs';
import { pointsToReservedContact, withoutReservedClients } from '../../../office/reserved-client.mjs';

function slugify(value) {
  return normalizeBounded(String(value || ''), 'NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function parseBrazilianDate(value) {
  const match = String(value || '').match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
  if (!match) return '';
  return parseStrictDateOnly(`${match[1]}/${match[2]}/${match[3]}`) || '';
}

/**
 * Andamento do inventário nunca retrocede: data mais nova vale; resumo/data
 * vazios ou data inválida não apagam o que já foi consolidado. Sem data em
 * nenhum dos lados, preserva o resumo existente e só preenche se estiver vazio.
 */
function mergePjeMovement(existing, incomingSummary, incomingAt) {
  const currentSummary = String(existing?.lastMovement || '');
  const currentAt = String(existing?.lastMovementAt || '');
  const currentMs = currentAt ? Date.parse(currentAt) : Number.NaN;
  const incomingMs = incomingAt ? Date.parse(incomingAt) : Number.NaN;
  const hasCurrent = Number.isFinite(currentMs);
  const hasIncoming = Number.isFinite(incomingMs);
  if (hasIncoming && (!hasCurrent || incomingMs >= currentMs)) {
    return {
      lastMovement: incomingSummary || currentSummary || '',
      lastMovementAt: incomingAt
    };
  }
  if (hasCurrent) {
    return { lastMovement: currentSummary, lastMovementAt: currentAt };
  }
  return {
    lastMovement: currentSummary || incomingSummary || '',
    lastMovementAt: hasIncoming ? incomingAt : currentAt
  };
}

function buildUniqueClientContactMap(contacts) {
  const buckets = new Map();
  for (const contact of Array.isArray(contacts) ? contacts : []) {
    if (!contact || contact.deletedAt || contact.contactRole !== 'cliente' || !String(contact.name || '').trim()) continue;
    for (const num of Array.isArray(contact.relatedProcessNumbers) ? contact.relatedProcessNumbers : []) {
      const digits = String(num || '').replace(/\D/g, '');
      if (!digits) continue;
      const bucket = buckets.get(digits);
      if (!bucket) buckets.set(digits, [contact]);
      else if (bucket.length < 2 && bucket[0].id !== contact.id) bucket.push(contact);
    }
  }
  const unique = new Map();
  for (const [digits, bucket] of buckets) {
    if (bucket.length === 1) unique.set(digits, bucket[0]);
  }
  return unique;
}

/**
 * Cliente único de um número, na visão de cada acervo: o escritório só usa os próprios contatos; o
 * particular usa os dele e, na falta, os do escritório. Assim o nome do contato particular não vai para
 * o processo nem para a tarefa da equipe.
 */
function clientContactFinder(contacts) {
  const byCollection = new Map();
  const uniqueOf = key => {
    if (!byCollection.has(key)) byCollection.set(key, buildUniqueClientContactMap((Array.isArray(contacts) ? contacts : []).filter(contact => collectionKey(contact) === key)));
    return byCollection.get(key);
  };
  return (number, key) => {
    const digits = String(number || '').replace(/\D/g, '');
    return (digits && (uniqueOf(key).get(digits) || uniqueOf('office').get(digits))) || null;
  };
}

function upsertPjeDeadlineTask(tasks, intimation, { deadlineMode = 'auto', now, counters, registration, collectedTasks, clientContactOf, isReserved } = {}) {
  const sourceDeadline = String(intimation?.sourceReportedDeadlineAt || '').trim();
  if (!sourceDeadline) return;
  const externalId = String(intimation.externalId || intimation.id || '').trim();
  if (!externalId) return;
  const intimationId = String(intimation.id || externalId);
  const processNumber = String(intimation.processNumber || intimation.process || '').trim();
  // Processo que continua oculto pelo vínculo particular não empresta o cliente à tarefa.
  const processClient = registration.process && !isReserved(registration.process) ? registration.process.client : '';
  const inheritedClient = String((isReserved(intimation) ? '' : intimation.client) || processClient || clientContactOf(processNumber, registration.key)?.name || '').trim();
  const { existing: task, id: taskId } = collectedTasks.find(`task:pje-panel:${externalId}`, registration, { link: intimationId });
  // Não reúna expedientes diferentes apenas por coincidência de processo e prazo.
  // Uma republicação só reaproveita a tarefa quando a identidade do ato é a mesma.
  const auto = String(deadlineMode || 'auto') !== 'manual';
  const generatedTitle = pjeTaskTitle({ auto, summary: intimation.description || intimation.text || '', fallback: intimation.event || intimation.title || '' });
  if (!task) {
    const created = {
      id: taskId,
      externalId: taskId,
      intimationId,
      sourceIntimationId: intimationId,
      title: generatedTitle,
      generatedTitle,
      description: `${intimation.description || intimation.text || 'Comunicação coletada no PJe.'} Prazo informado pelo PJe: ${sourceDeadline}.`,
      status: 'triagem',
      source: 'pje',
      sourcePortalId: intimation.portalId || '',
      process: processNumber,
      client: inheritedClient,
      deadline: auto ? sourceDeadline : '',
      deadlineSource: auto ? 'pje' : null,
      sourceReportedDeadlineAt: sourceDeadline,
      priority: 'normal',
      responsible: '',
      createdAt: now,
      updatedAt: now,
      ...linkToRegistration(registration)
    };
    tasks.push(created);
    collectedTasks.add(created);
    counters.tasksCreated += 1;
    return;
  }
  if (registration.key !== collectionKey(task)) Object.assign(task, linkToRegistration(registration));
  // Tarefa concluída é decisão humana: não ressuscita nem reescreve prazo.
  if (String(task.status || '') === 'concluida') {
    counters.tasksUnchanged += 1;
    return;
  }
  const previousSource = String(task.sourceReportedDeadlineAt || '').trim();
  const humanOwned = taskDeadlineOwnership(task) === 'human';
  let changed = false;
  if (!task.intimationId) { task.intimationId = intimationId; changed = true; }
  if (!task.sourceIntimationId) { task.sourceIntimationId = intimationId; changed = true; }
  if (!task.process && processNumber) { task.process = processNumber; changed = true; }
  if (!String(task.client || '').trim() && inheritedClient) { task.client = inheritedClient; changed = true; }
  if (previousSource !== sourceDeadline) {
    task.sourceReportedDeadlineAt = sourceDeadline;
    changed = true;
  }
  if (auto) {
    const current = String(task.deadline || '').trim();
    if (humanOwned && current !== sourceDeadline) {
      const conflict = task.deadlineConflict;
      if (!conflict
        || String(conflict.sourceValue || '') !== sourceDeadline
        || String(conflict.humanValue || '') !== current) {
        task.deadlineConflict = {
          source: 'pje',
          sourceValue: sourceDeadline,
          humanValue: current,
          previousSourceValue: previousSource,
          at: now,
          mode: 'auto'
        };
        changed = true;
      }
    } else if (current !== sourceDeadline) {
      task.deadline = sourceDeadline;
      task.deadlineSource = 'pje';
      changed = true;
    }
  }
  const currentTitle = String(task.title || '').trim();
  const titleManaged = task.generatedTitle
    ? currentTitle === String(task.generatedTitle).trim()
    : LEGACY_PJE_BUCKET_TITLE_RE.test(currentTitle);
  if (titleManaged && currentTitle !== generatedTitle) {
    task.title = generatedTitle;
    task.generatedTitle = generatedTitle;
    changed = true;
  }
  if (changed) {
    task.updatedAt = now;
    counters.tasksUpdated += 1;
  } else {
    counters.tasksUnchanged += 1;
  }
}

function processKeyDigitsOrRaw(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length === 20 ? digits : String(value || '').trim();
}

function formatCnjIf20Digits(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length !== 20) return String(value || '').trim();
  return `${digits.slice(0, 7)}-${digits.slice(7, 9)}.${digits.slice(9, 13)}.${digits.slice(13, 14)}.${digits.slice(14, 16)}.${digits.slice(16)}`;
}

const inventoryRecords = inventory => ['acervo', 'expedientes'].flatMap(section => inventory[section]?.processes || []);

export function mergePjeInventoryIntoState(received, inventory, { now = new Date().toISOString(), workspaceId = '', includeSituationTasks = true } = {}) {
  // Versões anteriores podiam gravar no registro da equipe o cliente particular de alguém: ele sai antes da coleta.
  const state = withoutReservedClients(received, [
    ...inventoryRecords(inventory), ...(inventory.expedientes?.expedientes || []), ...(Array.isArray(received?.communications) ? received.communications : [])
  ].map(record => record?.processNumber));
  const repaired = new Set(state === received ? [] : (state.processes || []).filter((process, index) => process !== received.processes[index]));
  const portalId = inventory.portalId;
  const portalName = inventory.portalName || portalId;
  const counters = {
    processesCreated: 0,
    processesUpdated: 0,
    processesUnchanged: 0,
    tasksCreated: 0,
    tasksUpdated: 0,
    tasksUnchanged: 0
  };

  const processes = Array.isArray(state?.processes) ? [...state.processes] : [];
  const clientContactOf = clientContactFinder(state?.contacts);
  // Todos os cadastros ativos de cada número, do escritório e particulares.
  const byNumber = new Map();
  processes.forEach((process, index) => {
    if (process?.captureSuppressed) return;
    const key = processKeyDigitsOrRaw(process?.number);
    if (key) byNumber.set(key, [...(byNumber.get(key) || []), index]);
  });

  const incoming = [];
  for (const record of inventoryRecords(inventory)) {
    const incomingKey = processKeyDigitsOrRaw(record?.processNumber);
    if (!incomingKey || incoming.some(item => processKeyDigitsOrRaw(item.processNumber) === incomingKey)) continue;
    incoming.push(record);
  }

  for (const record of incoming) {
    const derivedCounty = extractLocalityFromCourt({ court: record.court || portalName, courtUnit: record.courtUnit || '' });
    const incomingSummary = String(record.summary || '');
    const incomingMovementAt = parseBrazilianDate(record.lastDate);
    const patch = {
      source: portalName,
      sourcePortalId: portalId,
      lastMovement: incomingSummary,
      lastMovementAt: incomingMovementAt,
      pjeCollectedAt: inventory.collectedAt || now
    };
    const known = byNumber.get(processKeyDigitsOrRaw(record.processNumber));
    if (!known) {
      const matchedContact = clientContactOf(record.processNumber, 'office');
      const created = {
        id: `pje:${portalId}:${record.processNumber}`,
        number: formatCnjIf20Digits(record.processNumber),
        client: matchedContact?.name || '',
        ...(matchedContact?.id ? { contactId: matchedContact.id } : {}),
        court: record.court || portalName,
        ...(derivedCounty ? { county: derivedCounty } : {}),
        monitoring: 'active',
        secrecy: false,
        ...patch
      };
      byNumber.set(processKeyDigitsOrRaw(record.processNumber), [processes.length]);
      processes.push(created);
      counters.processesCreated += 1;
      continue;
    }
    let anyChanged = false;
    for (const index of known) {
      const existing = processes[index];
      const matchedContact = clientContactOf(record.processNumber, collectionKey(existing));
      const needsClient = !String(existing.client || '').trim() && Boolean(matchedContact?.name);
      const needsContactId = !String(existing.contactId || '').trim() && Boolean(matchedContact?.id);
      const needsCounty = !String(existing.county || '').trim() && Boolean(derivedCounty);
      const movement = mergePjeMovement(existing, incomingSummary, incomingMovementAt);
      const changed = repaired.has(existing)
        || movement.lastMovement !== (existing.lastMovement || '')
        || movement.lastMovementAt !== (existing.lastMovementAt || '')
        || (existing.sourcePortalId || '') !== portalId
        || needsClient
        || needsContactId
        || needsCounty;
      if (!changed) continue;
      const merged = {
        ...existing,
        lastMovement: movement.lastMovement,
        lastMovementAt: movement.lastMovementAt,
        source: existing.source || portalName,
        sourcePortalId: portalId,
        pjeCollectedAt: patch.pjeCollectedAt
      };
      if (!merged.client) merged.client = existing.client || matchedContact?.name || '';
      if (!merged.contactId && matchedContact?.id) merged.contactId = matchedContact.id;
      if (!merged.county && derivedCounty) merged.county = derivedCounty;
      processes[index] = merged;
      anyChanged = true;
    }
    // A contagem é por número: não pode dizer à equipe que há também um cadastro particular.
    counters[anyChanged ? 'processesUpdated' : 'processesUnchanged'] += 1;
  }

  const tasks = Array.isArray(state?.tasks) ? [...state.tasks] : [];
  const taskById = new Map();
  tasks.forEach((task, index) => {
    if (task?.id && !task?.captureSuppressed) taskById.set(task.id, index);
  });

  if (includeSituationTasks) {
    for (const situation of inventory.expedientes?.situations || []) {
      if (!situation?.label || !Number(situation.count)) continue;
      const id = `pje:${portalId}:situacao:${slugify(situation.label)}`;
      const title = `PJe · ${portalName}: ${situation.label}`;
            const description = `${situation.count} ${plural(situation.count, 'expediente', 'expedientes')} aguardando conferência no painel PJe (${inventory.collectedAt || now}). Prazos informados pela fonte são aplicados automaticamente ao registro correspondente.`;
      const existingIndex = taskById.get(id);
      if (existingIndex === undefined) {
        tasks.push({
          id,
          title,
          description,
          status: 'triagem',
          source: portalName,
          sourcePortalId: portalId,
          process: '',
          client: '',
          deadline: '',
          priority: 'normal',
          responsible: '',
          pjeSituation: { label: situation.label, count: situation.count },
          createdAt: now,
          updatedAt: now
        });
        counters.tasksCreated += 1;
        continue;
      }
      const existing = tasks[existingIndex];
      const autoTitle = existing.title === title || String(existing.title || '').startsWith('PJe · ');
      const autoDescription = !existing.description || /^\d+ expediente(?:\(s\)|s)? aguardando conferência no painel PJe \(/.test(String(existing.description));
      const nextTitle = autoTitle ? title : existing.title;
      const nextDescription = autoDescription ? description : existing.description;
      // O horário da coleta aparece na descrição apenas como contexto. Comparar a
      // string inteira reescreveria a tarefa a cada coleta sem dado material novo.
      // Contagem, rótulo, título gerado e descrição ausente são as mudanças registradas.
      // O rótulo entra na comparação porque o id usa o slug: grafias diferentes
      // preservam o id e, com título escrito por pessoa, passariam despercebidas.
      if (existing.pjeSituation?.count === situation.count
        && existing.pjeSituation?.label === situation.label
        && existing.title === nextTitle
        && existing.description) {
        counters.tasksUnchanged += 1;
        continue;
      }
      tasks[existingIndex] = {
        ...existing,
        title: nextTitle,
        description: nextDescription,
        pjeSituation: { label: situation.label, count: situation.count },
        updatedAt: now
      };
      counters.tasksUpdated += 1;
    }
  }

  const authoritativeExpedientes = ['loaded', 'empty_confirmed'].includes(inventory?.expedientes?.state);
  const communications = mergePjeCommunicationsIntoState({ ...(state || {}), processes, tasks }, inventory, { workspaceId, now, authoritativeExpedientes });

  // Projeção oficial para Publicações: as comunicações PJe persistidas passam a
  // compor state.intimations pelo mesmo upsert de fonte externa (campos protegidos
  // preservados). Sem segundo Store e sem caminho paralelo de persistência.
  const fromSource = projectPjeCommunicationsToIntimations({
    ...communications.state,
    communications: (communications.state.communications || []).filter(item => !item?.captureSuppressed)
  }, { now });
  // Cada comunicação entra no acervo de quem tem o processo; a contagem considera comunicações da fonte.
  const registrations = indexRegistrations(communications.state?.processes);
  const collected = indexCollected(communications.state?.intimations);
  const registrationByIntimation = new Map();
  const counted = [];
  const projected = fromSource.flatMap(item => collectionTargets(registrations.of(item.processNumber), registration => collected.find(item.externalId, registration).existing)
    .map((registration, index) => {
      const { existing, id } = collected.find(item.externalId, registration);
      const externalId = existing?.externalId || id;
      const record = { ...item, id: existing?.id || externalId, externalId, ...linkToRegistration(registration) };
      registrationByIntimation.set(externalId, registration);
      if (index === 0) counted.push(record);
      return record;
    }));
  const intimationMerge = mergeProjectedPjeIntimations(communications.state?.intimations, projected, { counted });
  const previous = new Map((state?.intimations || []).filter(item => !item?.captureSuppressed).map(item => [item?.externalId || item?.id, item]));
  const projectedIds = new Set(projected.map(item => item.externalId));
  const autoDeadline = state?.settings?.deadlineMode !== 'manual';
  const intimations = intimationMerge.intimations.map(item => {
    if (!projectedIds.has(item?.externalId || item?.id) || !item.sourceReportedDeadlineAt) return item;
    const old = previous.get(item.externalId || item.id);
    const oldDeadline = old?.deadline || '';
    const oldSource = old?.sourceReportedDeadlineAt || '';
    const fromPje = old?.deadlineSource === 'pje' && oldDeadline === oldSource;
    const result = { ...item };
    if (oldSource && oldSource !== item.sourceReportedDeadlineAt) {
      result.sourceReportedDeadlinePrevious = oldSource;
      result.sourceDeadlineChangedAt = now;
    }
    if (autoDeadline && (!oldDeadline || fromPje)) {
      result.deadline = item.sourceReportedDeadlineAt;
      result.deadlineSource = 'pje';
    }
    return result;
  });
  const next = { ...communications.state, intimations, tasks: communications.state.tasks.map(task => ({ ...task })) };
  const collectedTasks = indexCollected(next.tasks, task => task.sourceIntimationId);
  for (const item of intimations) {
    if (!projectedIds.has(item?.externalId || item?.id)) continue;
    upsertPjeDeadlineTask(next.tasks, item, {
      deadlineMode: state?.settings?.deadlineMode,
      now,
      counters,
      registration: registrationByIntimation.get(item.externalId || item.id),
      collectedTasks,
      clientContactOf,
      isReserved: record => pointsToReservedContact(state, record)
    });
  }
  const deadlineSync = applySourceDeadlineSync(next, planSourceDeadlineSync({
    tasks: next.tasks,
    intimations: intimations.filter(item => projectedIds.has(item?.externalId || item?.id)),
    deadlineMode: state?.settings?.deadlineMode
  }), { actor: 'Sincronização PJe', nowIso: now });
  if (deadlineSync.auditEntries.length) next.audit = [...deadlineSync.auditEntries, ...(Array.isArray(next.audit) ? next.audit : [])].slice(0, 1000);

  return {
    state: next,
    counters: { ...counters, ...communications.counters, ...intimationMerge.counters }
  };
}
