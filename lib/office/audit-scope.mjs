import { maskTaxIds } from '../../js/core/tax-id-mask.js';
import { monitoringTermsById, ownerMatchesUser, privateOwnerForRecord, processForMonitoringRecord, processIndexForState } from './monitoring-scope.mjs';

/**
 * Escopo dos eventos de auditoria (`specs/audit-policy.md`).
 *
 * O texto do evento costuma trazer CNJ, cliente ou título. Quem decide se ele pertence ao acervo
 * particular é o servidor, pelo registro citado: `entityType`/`entityId` quando o evento informa,
 * o próprio texto nos eventos antigos. O resultado fica gravado em `scope`:
 *
 * - `private`: só o dono lê (`privateOwnerUserId`);
 * - `office`: segue a permissão de auditoria;
 * - `restricted`: trata de registro que não está no acervo, e não há como saber se era particular.
 *   A ação continua visível; o detalhe, só para quem a praticou (`restrictedToUserId`).
 */
export const RESTRICTED_AUDIT_DETAIL = 'Detalhe oculto: o registro não está no acervo e pode ser particular de outra pessoa.';

const ENTITY_COLLECTIONS = Object.freeze({
  process: ['processes'],
  contact: ['contacts'],
  lead: ['leads'],
  task: ['tasks'],
  appointment: ['agenda'],
  publication: ['intimations', 'communications'],
  document: ['documents'],
  term: ['terms'],
  calculation: ['calculations'],
  financial: ['officeExpenses', 'financialEntries', 'officeRecurringExpenses']
});
const RECORD_COLLECTIONS = Object.freeze([...new Set(Object.values(ENTITY_COLLECTIONS).flat())]);
const LEGACY_TARGET_FIELDS = Object.freeze({ documentId: 'document', processId: 'process', taskId: 'task', contactId: 'contact', publicationId: 'publication' });
const LABEL_FIELDS = Object.freeze(['client', 'name', 'title', 'originalName', 'description', 'protocol', 'registration']);
const NUMBER_FIELDS = Object.freeze(['number', 'process', 'processNumber']);

/** Ações cujo detalhe identifica um registro do acervo: sem o registro, o detalhe fica restrito. */
const RECORD_ACTION = /processo|processual|andamento|intima[çc]|publica[çc]|tarefa|timesheet|contato|cliente|atendimento|lead|compromisso|agenda|termo|lan[çc]amento|despesa|documento|documenta[li]|prazo|varredura|autos|tjrs|caderno|c[áa]lculo/i;
/** Citam essas palavras, mas descrevem configuração ou contagem. */
const OFFICE_ACTION = /^(?:agenda externa|prazo de guarda|tarefas atribu[íi]das em lote)/i;
const CNJ = /(?<!\d)\d{7}-?\d{2}\.?\d{4}\.?\d\.?\d{2}\.?\d{4}(?!\d)/g;

export function auditEntityTypes() {
  return Object.keys(ENTITY_COLLECTIONS);
}

/** Vínculo informado por quem gerou o evento. Tipo desconhecido ou identificador vazio são descartados. */
export function auditTarget(entry) {
  const type = String(entry?.entityType || '').trim();
  const id = String(entry?.entityId || '').trim().slice(0, 200);
  return (type === 'office' || Object.hasOwn(ENTITY_COLLECTIONS, type)) && id ? { entityType: type, entityId: id } : {};
}

function addClaim(map, key, claim) {
  const known = map.get(key);
  if (!known) { map.set(key, { office: claim.scope === 'office', owners: claim.scope === 'private' ? [claim.owner] : [] }); return; }
  if (claim.scope === 'office') known.office = true;
  else if (!known.owners.includes(claim.owner)) known.owners.push(claim.owner);
}

/** Índices de um acervo, montados só quando algum evento precisa deles. */
function stateContext(state) {
  const processIndex = processIndexForState(state?.processes);
  const contactIndex = new Map((Array.isArray(state?.contacts) ? state.contacts : []).filter(item => item?.id).map(item => [String(item.id), item]));
  const scopeIndices = { termsById: monitoringTermsById(state?.terms), processIndex, contactIndex };
  const claimOf = record => {
    const owner = privateOwnerForRecord(record, scopeIndices);
    const linked = processForMonitoringRecord(record, processIndex) || processForMonitoringRecord(record.entrada, processIndex);
    return record.scope === 'private' || owner || linked?.scope === 'private' ? { scope: 'private', owner } : { scope: 'office', owner: '' };
  };
  let byId = null;
  let text = null;
  return {
    find(type, id) {
      byId ??= new Map(RECORD_COLLECTIONS.map(name => [name, new Map((Array.isArray(state?.[name]) ? state[name] : []).filter(item => item?.id).map(item => [String(item.id), item]))]));
      const record = ENTITY_COLLECTIONS[type].map(name => byId.get(name).get(id)).find(Boolean);
      return record ? claimOf(record) : null;
    },
    text() {
      if (text) return text;
      text = { ids: new Map(), numbers: new Map(), labels: new Map() };
      for (const name of RECORD_COLLECTIONS) {
        for (const record of Array.isArray(state?.[name]) ? state[name] : []) {
          if (!record || typeof record !== 'object') continue;
          const claim = claimOf(record);
          if (record.id) addClaim(text.ids, String(record.id), claim);
          for (const field of LABEL_FIELDS) {
            const label = typeof record[field] === 'string' ? record[field].trim() : '';
            if (label) addClaim(text.labels, label, claim);
          }
          // A cópia particular suprimida repete o número do processo do escritório e não o torna particular.
          for (const field of NUMBER_FIELDS) {
            const digits = typeof record[field] === 'string' ? record[field].replace(/\D/g, '') : '';
            if (digits.length === 20) addClaim(text.numbers, digits, claim);
          }
        }
      }
      return text;
    }
  };
}

/** Trechos do detalhe que podem ser nome ou título inteiro: o texto até cada separador e entre separadores. */
function labelCandidates(detail) {
  const candidates = new Set([detail.trim()]);
  const cuts = [...detail.matchAll(/ · |: | → |; /g)].slice(0, 12);
  let previous = 0;
  for (const cut of cuts) {
    candidates.add(detail.slice(0, cut.index).trim());
    candidates.add(detail.slice(previous, cut.index).trim());
    previous = cut.index + cut[0].length;
  }
  candidates.add(detail.slice(previous).trim());
  candidates.delete('');
  return candidates;
}

function idCandidates(detail) {
  return detail.split(/[\s,;()"]+/).map(item => item.replace(/[.·]+$/, '')).filter(item => item.length >= 4 && /[\d:-]/.test(item));
}

function verdict(claims) {
  const owners = [...new Set(claims.flatMap(claim => claim.owners))];
  return { office: claims.some(claim => claim.office), owners };
}

const privateTo = owners => ({ scope: 'private', privateOwnerUserId: owners.length === 1 ? owners[0] : '' });

function resolveEntryScope(entry, contexts) {
  const targets = [];
  const { entityType, entityId } = auditTarget(entry);
  // Caixa do escritório: o evento não cita registro que possa ser particular.
  const officeEntry = entityType === 'office'
    || (/^lançamento financeiro/i.test(String(entry.action || '')) && /^Escritório: /.test(String(entry.detail || '')));
  if (entityType && entityType !== 'office') targets.push([entityType, entityId]);
  for (const [field, type] of Object.entries(LEGACY_TARGET_FIELDS)) if (entry[field]) targets.push([type, String(entry[field])]);
  let resolved = officeEntry ? { scope: 'office' } : null;
  for (const [type, id] of targets) {
    const claim = contexts.map(context => context.find(type, id)).find(Boolean);
    if (claim?.scope === 'private') return privateTo([claim.owner]);
    if (claim) resolved = { scope: 'office' };
  }
  // O servidor já resolvia o dono dos documentos: evento de documento sem escopo é do escritório.
  if (entry.documentId) resolved ??= { scope: 'office' };

  const detail = `${entry.detail || ''}${entry.details && entry.details !== entry.detail ? ` · ${entry.details}` : ''}`;
  const numbers = [...`${entry.action || ''} ${detail}`.matchAll(CNJ)].map(match => match[0].replace(/\D/g, ''));
  const ids = idCandidates(detail);
  let unknownNumber = false;
  if (numbers.length || ids.length) {
    const texts = contexts.map(context => context.text());
    for (const number of numbers) {
      const found = verdict(texts.map(item => item.numbers.get(number)).filter(Boolean));
      if (found.office) resolved ??= { scope: 'office' };
      else if (found.owners.length) return privateTo(found.owners);
      else unknownNumber = true;
    }
    const cited = verdict(ids.flatMap(id => texts.map(item => item.ids.get(id)).filter(Boolean)));
    if (cited.owners.length) return privateTo(cited.owners);
    if (cited.office) resolved ??= { scope: 'office' };
  }
  if (unknownNumber) return null;
  if (resolved) return resolved;
  if (!targets.length && (!RECORD_ACTION.test(String(entry.action || '')) || OFFICE_ACTION.test(String(entry.action || '')))) return { scope: 'office' };
  if (!detail.trim()) return { scope: 'office' };
  const labels = labelCandidates(detail);
  const named = verdict(contexts.flatMap(context => [...labels].map(label => context.text().labels.get(label)).filter(Boolean)));
  // Nome igual em registro particular e do escritório não identifica qual dos dois: fica restrito.
  if (named.owners.length) return named.office ? null : privateTo(named.owners);
  return named.office ? { scope: 'office' } : null;
}

/** Membro que assina o evento, só quando o nome aponta para uma única pessoa do escritório. */
function actorResolver(members) {
  const byName = new Map();
  for (const member of Array.isArray(members) ? members : []) {
    for (const name of new Set([member?.displayName, member?.username])) {
      const key = String(name || '').slice(0, 100).trim();
      if (key) byName.set(key, byName.has(key) && byName.get(key) !== member.id ? '' : String(member.id || ''));
    }
  }
  return entry => byName.get(String(entry?.actor || '').trim()) || '';
}

/** Versões até a 3.6.0 gravavam o começo da chave do DataJud no texto do evento. */
function minimizedDetail(entry) {
  const detail = maskTaxIds(entry.detail);
  return entry.action === 'Configuração DataJud atualizada' ? detail.replace(/Chave configurada \([^)]*\)/, 'Chave atualizada.') : detail;
}

const SCOPES = new Set(['office', 'private', 'restricted']);

/**
 * Marca o escopo dos eventos que ainda não têm e oculta CPF e CNPJ do texto. Evento já marcado
 * volta como está: o escopo é o do momento da gravação, mesmo que o registro saia do acervo depois.
 */
export function applyAuditScopes(audit, states, { members = [] } = {}) {
  if (!Array.isArray(audit) || !audit.some(entry => entry && typeof entry === 'object' && !SCOPES.has(entry.scope))) return audit;
  const contexts = states.filter(Boolean).map(stateContext);
  const actorOf = actorResolver(members);
  return audit.map(entry => {
    if (!entry || typeof entry !== 'object' || SCOPES.has(entry.scope)) return entry;
    const { restrictedToUserId, ...rest } = entry;
    const next = { ...rest, detail: minimizedDetail(entry) };
    if (entry.details !== undefined) next.details = maskTaxIds(entry.details);
    const scope = resolveEntryScope(entry, contexts);
    if (scope?.scope === 'private') return { ...next, ...scope };
    if (scope) return { ...next, scope: 'office' };
    return { ...next, scope: 'restricted', restrictedToUserId: String(restrictedToUserId || actorOf(entry)) };
  });
}

/** O que uma pessoa lê da auditoria. Sem evento marcado, a leitura decide antes de mostrar. */
export function visibleAuditEntries(audit, user, state) {
  return applyAuditScopes(audit, [state]).flatMap(entry => {
    if (!entry || typeof entry !== 'object' || entry.captureSuppressed) return [];
    if (entry.scope === 'private') return ownerMatchesUser(entry.privateOwnerUserId, user) ? [entry] : [];
    if (entry.scope !== 'restricted' || ownerMatchesUser(entry.restrictedToUserId, user)) return [entry];
    const { id, at, timestamp, action, module, actor, user: author, result, source } = entry;
    const shown = { id, at, timestamp, action: String(action || '').replace(CNJ, '(processo)'), module, actor, user: author, result, source, scope: 'restricted', detail: RESTRICTED_AUDIT_DETAIL };
    return [Object.fromEntries(Object.entries(shown).filter(([, value]) => value !== undefined))];
  });
}
