import { maskTaxIds } from '../../js/core/tax-id-mask.js';
import { monitoringTermsById, ownerMatchesUser, privateOwnerForRecord, processForMonitoringRecord, processIndexForState } from './monitoring-scope.mjs';

/**
 * Escopo dos eventos de auditoria (`specs/audit-policy.md`).
 *
 * O texto do evento costuma trazer CNJ, cliente ou título. Quem decide se ele pertence ao acervo
 * particular é o servidor, pelo registro citado. Quem gera o evento informa esse registro com
 * `auditRecords`; nos eventos antigos, ou vindos de uma aba na versão anterior, resta o texto. O
 * resultado fica gravado em `scope`:
 *
 * - `private`: só o dono lê (`privateOwnerUserId`);
 * - `office`: segue a permissão de auditoria;
 * - `restricted`: não há como afirmar que o texto é do escritório. A ação continua visível; o
 *   detalhe, só para quem a praticou (`restrictedToUserId`).
 *
 * O padrão é `restricted`: só é do escritório o que aponta para registro do escritório, o que está
 * em `OFFICE_ACTIONS` ou o texto em que cada trecho foi reconhecido.
 */
export const RESTRICTED_AUDIT_DETAIL = 'Detalhe oculto: não foi possível confirmar que pertence ao escritório. Pode ser de um registro particular de outra pessoa.';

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
const ENTITY_OF_COLLECTION = Object.freeze(Object.fromEntries(Object.entries(ENTITY_COLLECTIONS).flatMap(([type, names]) => names.map(name => [name, type]))));
const LEGACY_TARGET_FIELDS = Object.freeze({ documentId: 'document', processId: 'process', taskId: 'task', contactId: 'contact', publicationId: 'publication' });
const LABEL_FIELDS = Object.freeze(['client', 'name', 'title', 'titulo', 'originalName', 'description', 'protocol', 'registration', 'treatmentNote']);
const NUMBER_FIELDS = Object.freeze(['number', 'process', 'processNumber']);
const PUBLICATION_LINKS = Object.freeze(['intimationId', 'sourceIntimationId', 'publicationId']);

/**
 * Ações do escritório: descrevem configuração, equipe, integração ou contagem, e nunca o conteúdo
 * de um registro. Ação que não está aqui nem aponta o registro sai com o detalhe restrito.
 */
export const OFFICE_ACTIONS = Object.freeze([
  /^(?:Membro|Equipe|Papel|Convite|Permiss|Acesso|Titularidade|Usuário|ADMIN_)/i,
  /^(?:Senha alterada|Redefinição de senha|Solicitação de redefinição|Navegador removido da confiança)/i,
  /^(?:Backup|Cópias? |Prazo de guarda das cópias|Arquivo sem registro excluído|Dados derivados recriados|Dados anteriores importados)/i,
  /^(?:Registros antigos ajustados|Registros removidos ao salvar|Auditoria limpa|ATRIUM )/i,
  /^(?:Configuraç(?:ão|ões) |Status de configuração|Identidade do escritório|Política do escritório|Suspensão |Colunas do Kanban|Fonte atualizada)/i,
  /^(?:Link útil|Prompt personalizado|Padrão de nomes documentais|Agenda externa)/i,
  /^(?:Atrium IA atualizado|Atrium IA organizou|Provedor de IA|Chave de IA|Chave do JEV|Chave Gemini)/i,
  /^(?:Teste d[eo] |Destinatário |Coletor local pareado)/i,
  /^(?:Certificado A1|Segundo fator judicial|Conta do tribunal|Conexões com tribunais|Acessos judiciais|Cobertura judicial)/i,
  /^(?:Sincronização concluída|Sincronização judicial|Sincronização Painel eproc|Atualização judicial supervisionada|Snapshot judicial importado|INPI \/ RPI )/i,
  /^(?:Importação de planilha|Planilhas importadas|Arquivo importado|Deduplicação de contatos|Tarefas atribuídas em lote|Atividade revisada)/i,
  /^(?:Consulta cadastral iniciada|Campos cadastrais revisados)/i
]);
const isOfficeAction = action => OFFICE_ACTIONS.some(pattern => pattern.test(action));

const CNJ = /(?<!\d)\d{7}-?\d{2}\.?\d{4}\.?\d\.?\d{2}\.?\d{4}(?!\d)/g;
const digitsOf = value => (typeof value === 'string' ? value.replace(/\D/g, '') : '');

/** Vínculo informado pelo navegador. Tipo desconhecido ou identificador vazio são descartados. */
export function auditTarget(entry) {
  const type = String(entry?.entityType || '').trim();
  const id = String(entry?.entityId || '').trim().slice(0, 200);
  return (type === 'office' || Object.hasOwn(ENTITY_COLLECTIONS, type)) && id ? { entityType: type, entityId: id } : {};
}

/**
 * Registros citados por um evento do servidor, para espalhar na entrada: `...auditRecords(['task', id], …)`.
 * O primeiro fica gravado; os demais (`relatedRecords`) só entram na decisão do escopo. Um particular
 * entre eles torna o evento particular. A presença de `relatedRecords`, que o navegador não consegue
 * enviar, também diz que o vínculo é do servidor e dispensa a conferência do texto.
 */
export function auditRecords(...records) {
  const valid = records.map(([entityType, entityId]) => auditTarget({ entityType, entityId })).filter(target => target.entityId);
  return valid.length ? { ...valid[0], relatedRecords: valid.slice(1) } : {};
}

/** Escopo dos registros de um acervo, com os índices montados só quando algum registro precisa deles. */
function claimReader(state) {
  let indices = null;
  let publications = null;
  const linkedPublication = record => {
    const key = PUBLICATION_LINKS.map(field => record[field]).find(Boolean);
    if (!key) return null;
    publications ??= new Map(ENTITY_COLLECTIONS.publication.flatMap(name => (Array.isArray(state?.[name]) ? state[name] : []))
      .flatMap(item => (item ? [item.externalId, item.id].filter(Boolean).map(id => [String(id), item]) : [])));
    return publications.get(String(key)) || null;
  };
  const claimOf = (record, followPublication = true) => {
    if (!indices) {
      const contacts = (Array.isArray(state?.contacts) ? state.contacts : []).filter(item => item?.id);
      indices = { termsById: monitoringTermsById(state?.terms), processIndex: processIndexForState(state?.processes), contactIndex: new Map(contacts.map(item => [String(item.id), item])) };
    }
    const owner = privateOwnerForRecord(record, indices);
    const linked = processForMonitoringRecord(record, indices.processIndex) || processForMonitoringRecord(record.entrada, indices.processIndex);
    if (record.scope === 'private' || owner || linked?.scope === 'private') return { scope: 'private', owner };
    // Tarefa ou compromisso criados agora ainda não herdaram o escopo da publicação de origem.
    const publication = followPublication ? linkedPublication(record) : null;
    return publication ? claimOf(publication, false) : { scope: 'office', owner: '' };
  };
  return claimOf;
}

const emptyClaim = () => ({ office: false, owners: new Set(), suppressedOwners: new Set(), processes: new Set() });

function addClaim(map, key, claim, record, processNumber = '') {
  const known = map.get(key) || emptyClaim();
  map.set(key, known);
  if (claim.scope === 'office') {
    known.office = true;
    if (processNumber) known.processes.add(processNumber);
  } else (record.captureSuppressed ? known.suppressedOwners : known.owners).add(claim.owner);
}

/** A cópia particular suprimida repete o processo do escritório: só conta quando não há o do escritório. */
function mergedClaim(claims) {
  const merged = emptyClaim();
  for (const claim of claims) {
    if (!claim) continue;
    merged.office ||= claim.office;
    for (const field of ['owners', 'suppressedOwners', 'processes']) for (const value of claim[field]) merged[field].add(value);
  }
  if (!merged.office) for (const owner of merged.suppressedOwners) merged.owners.add(owner);
  return merged.office || merged.owners.size ? merged : null;
}

const NEEDLES = ['records', 'ids', 'numbers', 'publicationNumbers', 'labels', 'movements'];
/** Texto do andamento como fica no evento: os 120 primeiros caracteres, com CPF e CNPJ mascarados. */
const movementText = value => maskTaxIds(String(value || '').slice(0, 120)).trim();
/** Nome gravado do atendimento no evento: cliente e serviço, que só juntos dizem qual é o registro. */
const leadLabel = record => (record.client && record.serviceType ? `${String(record.client).trim()} · ${String(record.serviceType).trim()}` : '');
/** Processos excluídos do acervo: o número particular continua conhecido depois da exclusão. */
const suppressedProcesses = state => (Array.isArray(state?.settings?.processDiscoverySuppressions) ? state.settings.processDiscoverySuppressions : []).filter(item => item && typeof item === 'object');

/** Lê cada acervo uma vez e guarda só o que os eventos citam: o custo não depende do número de eventos. */
function collectClaims(states, needles) {
  const found = states.map(state => {
    const claimOf = claimReader(state);
    const claims = Object.fromEntries(NEEDLES.map(name => [name, new Map()]));
    for (const [name, type] of Object.entries(ENTITY_OF_COLLECTION)) {
      for (const record of Array.isArray(state?.[name]) ? state[name] : []) {
        if (!record || typeof record !== 'object') continue;
        let known = null;
        const claim = () => (known ??= claimOf(record));
        const id = record.id ? String(record.id) : '';
        for (const key of type === 'publication' && record.externalId ? [id, String(record.externalId)] : [id]) {
          if (!key) continue;
          if (needles.records.has(`${type}:${key}`)) addClaim(claims.records, `${type}:${key}`, claim(), record);
          if (needles.ids.has(key)) addClaim(claims.ids, key, claim(), record);
        }
        if (needles.numbers.size) {
          for (const field of NUMBER_FIELDS) {
            const digits = digitsOf(record[field]);
            if (digits.length !== 20 || !needles.numbers.has(digits)) continue;
            addClaim(claims.numbers, digits, claim(), record);
            if (type === 'publication') addClaim(claims.publicationNumbers, digits, claim(), record);
          }
        }
        if (needles.labels.size) {
          for (const field of LABEL_FIELDS) {
            if (typeof record[field] !== 'string') continue;
            const label = record[field].trim();
            if (label && needles.labels.has(label)) addClaim(claims.labels, label, claim(), record, type === 'process' ? digitsOf(record.number) : '');
          }
          const lead = type === 'lead' ? leadLabel(record) : '';
          if (lead && needles.labels.has(lead)) addClaim(claims.labels, lead, claim(), record);
        }
        if (needles.movements.size && type === 'process') {
          for (const movement of Array.isArray(record.movements) ? record.movements : []) {
            const description = movementText(movement?.description || movement?.name);
            if (description && needles.movements.has(description)) addClaim(claims.movements, description, claim(), record, digitsOf(record.number));
          }
        }
      }
    }
    for (const item of needles.numbers.size ? suppressedProcesses(state) : []) {
      const digits = digitsOf(item.cnj);
      if (item.scope === 'private' && needles.numbers.has(digits)) addClaim(claims.numbers, digits, { scope: 'private', owner: String(item.privateOwnerUserId || '') }, item);
    }
    return claims;
  });
  return Object.fromEntries(NEEDLES.map(name => {
    const cache = new Map();
    return [name, key => {
      if (!cache.has(key)) {
        const claims = found.map(item => item[name].get(key)).filter(Boolean);
        // O registro informado vale como está no acervo mais recente; o texto pode citar qualquer um deles.
        cache.set(key, mergedClaim(name === 'records' ? claims.slice(0, 1) : claims));
      }
      return cache.get(key);
    }];
  }));
}

/** Trechos que o próprio sistema escreve ao redor do título, do cliente ou do número. */
const NEUTRAL_TEXT = new RegExp(`^(?:${[
  'sem número', 'sem processo(?: vinculado)?', 'Processo', 'Publicação', 'Motivo', 'Escritório', 'Contato', 'Oficial',
  '\\d+(?:[.,]\\d+)? pontos?', '[\\dhm in]+ apontados', '\\+?\\d+ min', '\\d+ caracteres', 'R\\$\\s?-?[\\d.,]+(?: \\([a-zà-ú_ ]{1,20}\\))?',
  '\\d{2}\\/\\d{2}\\/\\d{4}', '\\d{4}-\\d{2}-\\d{2}(?:T[\\d:.]+Z?)?(?: \\([a-z0-9_-]{1,20}\\))?', 'sem prazo',
  'Repete [a-zà-ú0-9 -]{1,60}', 'Sem repetição',
  '\\d+ (?:andamentos?|partes?|PDFs? cifrados?|peças? oficia(?:l|is) arquivadas?)',
  'registros vinculados preservados e desvinculados', 'continua no ATRIUM e não será recriado nessa agenda\\.',
  'exito|fixo|misto|mensal|horas', 'trabalhista|previdenciario|civel',
  'triagem|prioridade|andamento|aguardando|revisao|concluida|pendente', 'novo|em_analise|proposta|fechado|declinado'
].join('|')})$`, 'i');
/** Complementos que o servidor escreve depois do título, em eventos sem o registro informado. */
const LABEL_SUFFIX = / \((?:tarefa criada removida|tarefa criada mantida: já trabalhada|correspondência exata de [a-zà-ú ]{1,30}|conferência)\)$/i;
const SEPARATOR = / · |: | → |; | — /g;

const detailText = entry => `${entry.detail || ''}${entry.details && entry.details !== entry.detail ? ` · ${entry.details}` : ''}`;
const idCandidates = text => text.split(/[\s,;()"]+/).map(item => item.replace(/[.·]+$/, '')).filter(item => item.length >= 4 && /[\d:-]/.test(item));

/**
 * Divide o detalhe nos separadores do sistema. Um título pode conter separador, por isso cada
 * sequência de trechos também é candidata a título inteiro (`labels`).
 */
function detailSegments(detail) {
  const bounds = [];
  let start = 0;
  for (const cut of [...detail.matchAll(SEPARATOR)].slice(0, 12)) {
    bounds.push([start, cut.index]);
    start = cut.index + cut[0].length;
  }
  bounds.push([start, detail.length]);
  const spans = [];
  for (let from = 0; from < bounds.length; from += 1) {
    for (let to = from; to < bounds.length; to += 1) {
      const text = detail.slice(bounds[from][0], bounds[to][1]).trim();
      if (text) spans.push({ from, to, text, labels: [...new Set([text, text.replace(LABEL_SUFFIX, '')])] });
    }
  }
  return { count: bounds.length, spans };
}

/** Vínculos, números, identificadores e títulos citados por um evento. */
function readEntry(entry) {
  const action = String(entry.action || '');
  const detail = detailText(entry);
  const target = auditTarget(entry);
  const targets = [target, ...(Array.isArray(entry.relatedRecords) ? entry.relatedRecords.map(auditTarget) : [])]
    .filter(item => item.entityId && item.entityType !== 'office').map(item => `${item.entityType}:${item.entityId}`);
  for (const [field, type] of Object.entries(LEGACY_TARGET_FIELDS)) if (entry[field]) targets.push(`${type}:${entry[field]}`);
  // Caixa do escritório: o evento não cita registro que possa ser particular.
  const office = target.entityType === 'office' || (/^lançamento financeiro/i.test(action) && /^Escritório: R\$/.test(detail));
  return { action, detail, targets, office, fromServer: Array.isArray(entry.relatedRecords), linkedNow: !SCOPES.has(entry.scope) };
}

/** Boletim das versões até a 3.6.0: `3 publicações [id1, id2, id3] para …`. `null` se a lista foi cortada. */
function bulletinPublications({ action, detail }) {
  if (!/^(?:Boletim de publicações enviado por e-mail|Falha ao enviar boletim de publicações)$/.test(action)) return null;
  const [, count, list] = detail.match(/^(\d+) publicaç(?:ão|ões) \[([^\]]+)\] para \S+(?: — solicitação recusada)?$/) || [];
  const ids = list ? list.split(', ') : [];
  return ids.length && ids.length === Number(count) && new Set(ids).size === ids.length ? ids : null;
}

/** Andamento manual: número do processo e texto digitado, que identifica o processo em que está gravado. */
function manualMovement({ action, detail }) {
  const cut = action === 'Andamento manual registrado' ? detail.indexOf(' · ') : -1;
  return cut > 0 ? { number: digitsOf(detail.slice(0, cut)), description: movementText(detail.slice(cut + 3)) } : null;
}

const privateTo = owners => ({ scope: 'private', privateOwnerUserId: owners.length === 1 ? owners[0] : '' });
const OFFICE = Object.freeze({ scope: 'office' });

function resolveTargets(entry, read, claims) {
  const cited = read.targets.map(key => claims.records(key));
  const owners = [...new Set(cited.flatMap(claim => (claim ? [...claim.owners] : [])))];
  if (owners.length) return { verdict: privateTo(owners) };
  // O servidor já resolvia o dono dos documentos: evento de documento sem escopo é do escritório.
  const office = read.office || Boolean(entry.documentId) || cited.some(Boolean);
  const complete = office && cited.every((claim, index) => claim || (entry.documentId && read.targets[index].startsWith('document:')));
  // Só o servidor é dispensado da conferência do texto: o vínculo enviado pelo navegador pode não corresponder a ele.
  return complete && read.fromServer ? { verdict: OFFICE } : { office: complete };
}

/**
 * Eventos antigos cujo formato aponta o registro sem o vínculo: boletim com todas as publicações citadas e
 * andamento manual que está em um processo do acervo. `undefined` quando o evento não é um deles.
 */
function resolveKnownFormat({ text }, claims) {
  const found = text.bulletin ? text.bulletin.map(id => claims.ids(id)) : text.movement?.description ? [claims.movements(text.movement.description)] : [];
  if (!found.length || !found.every(Boolean)) return undefined;
  const owners = [...new Set(found.flatMap(claim => [...claim.owners]))];
  if (text.bulletin) return owners.length ? privateTo(owners) : OFFICE;
  const [{ office, processes }] = found;
  if (!office) return privateTo(owners);
  // O mesmo texto em um processo particular, ou em processo de outro número, não identifica o do escritório.
  return !owners.length && processes.has(text.movement.number) ? OFFICE : undefined;
}

function resolveText(read, office, claims) {
  const { action, detail, text } = read;
  let unknownNumber = false;
  let ambiguousNumber = false;
  for (const number of text.numbers) {
    const claim = claims.numbers(number);
    if (!claim) unknownNumber = true;
    else if (!claim.office) return privateTo([...claim.owners]);
    // Só publicação particular neste processo do escritório: é dela que o evento trata.
    const publications = !office && /publica[çc]|intima[çc]/i.test(action) ? claims.publicationNumbers(number) : null;
    if (publications?.owners.size && !publications.office) return privateTo([...publications.owners]);
    if (publications?.owners.size) ambiguousNumber = true;
  }
  const cited = text.ids.map(id => claims.ids(id)).filter(Boolean);
  const owners = [...new Set(cited.flatMap(claim => [...claim.owners]))];
  if (owners.length) return privateTo(owners);
  const known = resolveKnownFormat(read, claims);
  if (known) return known;
  // O vínculo com registro do escritório vale para o evento de agora, com o acervo de agora. O número que
  // não está no acervo pode ser de um processo apensado; só não pode haver nada de particular no texto.
  if (ambiguousNumber || (unknownNumber && !(office && read.linkedNow))) return null;

  const covered = new Array(text.segments.count).fill(false);
  const officeSpans = [];
  const privateSpans = [];
  for (const span of text.segments.spans) {
    if (span.from === span.to && isNeutral(span.text, claims)) { covered[span.from] = true; continue; }
    const claim = span.labels.map(label => claims.labels(label)).find(Boolean);
    if (!claim) continue;
    if (!claim.office) privateSpans.push({ ...span, owners: claim.owners });
    // Nome igual em registro particular e do escritório só identifica o do escritório junto do número dele.
    else if (!claim.owners.size || text.numbers.some(number => claim.processes.has(number))) officeSpans.push(span);
  }
  const inside = privateSpans.filter(span => !officeSpans.some(outer => outer.from <= span.from && outer.to >= span.to));
  if (inside.length) return privateTo([...new Set(inside.flatMap(span => [...span.owners]))]);
  if (office && unknownNumber) return { ...OFFICE, unlessPrivateText: true };
  if (office || isOfficeAction(action) || !detail.trim()) return OFFICE;
  for (const span of officeSpans) covered.fill(true, span.from, span.to + 1);
  return covered.every(Boolean) ? OFFICE : null;
}

/** Trecho sem conteúdo próprio: texto do sistema, número ou identificador de registro do escritório. */
function isNeutral(text, claims) {
  const rest = text.replace(CNJ, '').split(/([\s,;()"]+)/)
    .map(item => { const id = item.replace(/[.·]+$/, ''); return id.length >= 4 && /[\d:-]/.test(id) && claims.ids(id) ? '' : item; }).join('');
  const clean = rest.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  return !clean || NEUTRAL_TEXT.test(clean) || NEUTRAL_TEXT.test(rest.trim());
}

/** Textos que trazem, em qualquer ponto, nome, título ou número de registro particular ou de exclusão sem dono. */
function textsWithPrivateContent(texts, states) {
  const found = new Set();
  const search = value => { if (value.length >= 4) texts.forEach((text, index) => { if (text.includes(value)) found.add(index); }); };
  const folded = value => String(value || '').trim().toLowerCase();
  for (const state of states) {
    const claimOf = claimReader(state);
    for (const name of Object.keys(ENTITY_OF_COLLECTION)) {
      for (const record of Array.isArray(state?.[name]) ? state[name] : []) {
        if (!record || typeof record !== 'object' || claimOf(record).scope !== 'private') continue;
        for (const field of LABEL_FIELDS) if (typeof record[field] === 'string') search(folded(record[field]));
      }
    }
    const numbers = suppressedProcesses(state).filter(item => item.scope !== 'office').map(item => digitsOf(item.cnj)).filter(Boolean);
    texts.forEach((text, index) => { if ([...text.matchAll(CNJ)].some(match => numbers.includes(digitsOf(match[0])))) found.add(index); });
  }
  return found;
}

/** Decide o escopo de cada evento, na ordem recebida. `null` quando não há como afirmar de quem é. */
function resolveScopes(entries, states) {
  const reads = entries.map(readEntry);
  const needles = Object.fromEntries(NEEDLES.map(name => [name, new Set()]));
  for (const read of reads) for (const target of read.targets) needles.records.add(target);
  const byRecord = needles.records.size ? collectClaims(states, needles) : { records: () => null };
  const verdicts = reads.map((read, index) => resolveTargets(entries[index], read, byRecord));

  // Segunda leitura só para os eventos que o registro informado não resolveu.
  const pending = reads.filter((read, index) => !verdicts[index].verdict);
  if (!pending.length) return verdicts.map(item => item.verdict);
  needles.records.clear();
  for (const read of pending) {
    read.text = {
      bulletin: bulletinPublications(read),
      movement: manualMovement(read),
      numbers: [...`${read.action} ${read.detail}`.matchAll(CNJ)].map(match => digitsOf(match[0])),
      ids: idCandidates(read.detail),
      segments: detailSegments(read.detail)
    };
    for (const number of read.text.numbers) needles.numbers.add(number);
    for (const id of [...read.text.ids, ...(read.text.bulletin || [])]) needles.ids.add(id);
    if (read.text.movement?.description) needles.movements.add(read.text.movement.description);
    for (const span of read.text.segments.spans) for (const label of span.labels) needles.labels.add(label);
  }
  const claims = collectClaims(states, needles);
  const scopes = verdicts.map((item, index) => item.verdict || resolveText(reads[index], item.office, claims));
  const toSearch = scopes.flatMap((scope, index) => (scope?.unlessPrivateText ? [index] : []));
  if (toSearch.length) {
    const withPrivate = textsWithPrivateContent(toSearch.map(index => reads[index].detail.toLowerCase()), states);
    toSearch.forEach((index, position) => { scopes[index] = withPrivate.has(position) ? null : OFFICE; });
  }
  return scopes;
}

/** Separa registros por dono, para que uma ação em lote gere um evento do escritório e um de cada particular. */
export function groupIdsByAuditScope(state, entityType, ids) {
  const keys = ids.map(id => `${entityType}:${id}`);
  const claims = collectClaims([state], { ...Object.fromEntries(NEEDLES.map(name => [name, new Set()])), records: new Set(keys) });
  const groups = new Map();
  ids.forEach((id, index) => {
    const claim = claims.records(keys[index]);
    const group = claim?.owners.size ? `private:${[...claim.owners].sort().join(',')}` : 'office';
    groups.set(group, [...(groups.get(group) || []), id]);
  });
  return [...groups.values()];
}

/** Membro que assina o evento, só quando o nome aponta para uma única pessoa do escritório. */
export function actorResolver(members) {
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
/** Versão das regras deste arquivo, gravada em cada evento. Aumente-a ao corrigir uma marca `office` indevida. */
export const AUDIT_SCOPE_VERSION = 2;

/**
 * Evento sem escopo, ou marcado por regra anterior (versões de teste da 3.6.1), que podia dar por do
 * escritório um texto que ninguém reconheceu. Marca particular não é refeita, nem a de evento em que o
 * próprio servidor gravou o registro. A regra muda aqui, então o evento é lido de novo só uma vez.
 */
const needsScope = entry => !SCOPES.has(entry.scope)
  || (entry.scope !== 'private' && entry.scopeVersion !== AUDIT_SCOPE_VERSION && !(entry.source === 'server' && entry.entityId));

/**
 * Marca o escopo dos eventos que ainda não têm e oculta CPF e CNPJ do texto. Evento marcado pela regra
 * atual volta como está: o escopo é o do momento da gravação, mesmo que o registro saia do acervo depois.
 */
export function applyAuditScopes(audit, states, { members = [] } = {}) {
  if (!Array.isArray(audit) || !audit.some(entry => entry && typeof entry === 'object' && needsScope(entry))) return audit;
  const pending = audit.filter(entry => entry && typeof entry === 'object' && needsScope(entry));
  const resolved = resolveScopes(pending, [...new Set(states.filter(Boolean))]);
  const scopes = new Map(pending.map((entry, index) => [entry, resolved[index]]));
  const actorOf = actorResolver(members);
  return audit.map(entry => {
    if (!scopes.has(entry)) return entry;
    const { restrictedToUserId, relatedRecords, ...rest } = entry;
    const next = { ...rest, detail: minimizedDetail(entry), scopeVersion: AUDIT_SCOPE_VERSION };
    if (entry.details !== undefined) next.details = maskTaxIds(entry.details);
    const scope = scopes.get(entry);
    // O que já estava restrito só muda se for mesmo do escritório: o detalhe não aparecia para ninguém mais.
    if (scope?.scope === 'private' && entry.scope !== 'restricted') return { ...next, ...scope };
    if (scope?.scope === 'office') return { ...next, scope: 'office' };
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
