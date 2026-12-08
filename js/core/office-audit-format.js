/**
 * Formata em português natural os detalhes exibidos em "Quem mudou acessos"
 * sem alterar o registro técnico gravado no servidor (`appendServerAudit`).
 *
 * Os catálogos (`roles`, `memberKinds`, `permissions`, `teams`) vêm da fonte
 * única já carregada pelo painel do escritório (`/api/office` e `/api/office/roles`),
 * evitando tabelas duplicadas. Códigos desconhecidos permanecem como fallback seguro.
 * Sempre devolve texto puro: o chamador aplica `escapeHtml` ao renderizar HTML.
 */

const DEFAULT_ROLE_LABELS = Object.freeze({
  office_principal: 'Administrador principal',
  office_manager: 'Gestor do escritório',
  partner: 'Sócio',
  associate: 'Advogado associado',
  contractor: 'Advogado contratado',
  secretary: 'Secretária',
  paralegal: 'Apoio / paralegal',
  intern: 'Estagiário',
  finance: 'Financeiro',
  operations: 'Operações'
});

const DEFAULT_MEMBER_KIND_LABELS = Object.freeze({
  lawyer: 'Advogado(a)',
  staff: 'Funcionário(a)'
});

const DEFAULT_PERMISSION_LABELS = Object.freeze({
  'office.principal': 'Titularidade do escritório',
  'office.manage': 'Administrar o escritório inteiro',
  'members.invite': 'Convidar pessoas',
  'members.manage': 'Alterar papéis e desligar pessoas',
  'roles.manage': 'Criar e alterar papéis',
  'teams.manage': 'Criar e editar equipes',
  'processes.read_all': 'Ver todos os processos',
  'processes.create': 'Criar processos',
  'processes.assign': 'Definir responsáveis pelos processos',
  'processes.archive': 'Arquivar e reabrir processos',
  'publications.read_all': 'Ver publicações sem processo',
  'publications.treat': 'Tratar publicações',
  'tasks.read_all': 'Ver tarefas sem processo',
  'tasks.assign': 'Atribuir tarefas',
  'clients.read_all': 'Ver todos os clientes e atendimentos',
  'crm.read_all': 'Ler o CRM',
  'agenda.read_all': 'Ver a agenda de todo o escritório',
  'documents.read_all': 'Ver todos os documentos',
  'finance.read': 'Ver o financeiro do escritório',
  'finance.write': 'Lançar e editar no financeiro',
  'reports.read_all': 'Ler todos os relatórios',
  'audit.read': 'Consultar quem mudou acessos',
  'integrations.manage': 'Administrar integrações',
  'settings.manage': 'Mudar as configurações do escritório',
  'ai.use': 'Usar o assistente de IA',
  'private_monitoring.self': 'Monitorar a própria OAB em privado'
});

const MEMBER_STATUS_LABELS = Object.freeze({
  active: 'Ativo',
  inactive: 'Suspenso',
  pending_approval: 'Pendente'
});

const ACCESS_MODE_LABELS = Object.freeze({
  shadow: 'Modo preparação',
  enforced: 'Acesso por processo ativo'
});

const PRIVATE_MONITORING_LABELS = Object.freeze({
  allowed: 'Permitido',
  disabled: 'Desativado'
});

const A1_PROMOTION_LABELS = Object.freeze({
  enabled: 'Ativada',
  disabled: 'Desativada'
});

function buildLookup(source, valueKeys = ['label', 'name']) {
  const map = new Map();
  if (!source) return map;
  if (source instanceof Map) {
    for (const [key, value] of source.entries()) {
      if (key && value) map.set(String(key), String(value));
    }
    return map;
  }
  if (Array.isArray(source)) {
    for (const entry of source) {
      if (!entry || typeof entry !== 'object') continue;
      const id = entry.id ?? entry.key;
      const label = valueKeys.map(field => entry[field]).find(value => typeof value === 'string' && value.trim());
      if (id && label) map.set(String(id), label.trim());
    }
    return map;
  }
  if (typeof source === 'object') {
    for (const [key, value] of Object.entries(source)) {
      if (key && typeof value === 'string' && value.trim()) map.set(String(key), value.trim());
    }
  }
  return map;
}

function splitTopLevelSegments(text) {
  const segments = [];
  let current = '';
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(') depth += 1;
    else if (char === ')' && depth > 0) depth -= 1;
    if (char === ';' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = '';
      continue;
    }
    current += char;
  }
  const trailing = current.trim();
  if (trailing) segments.push(trailing);
  return segments;
}

function translateToken(value, lookup) {
  const clean = String(value ?? '').trim();
  if (!clean) return '';
  return lookup.get(clean) || clean;
}

function translateTransition(raw, translateItem) {
  const arrowIndex = raw.indexOf(' -> ');
  if (arrowIndex === -1) return translateItem(raw);
  const before = raw.slice(0, arrowIndex).trim();
  const after = raw.slice(arrowIndex + 4).trim();
  return `${translateItem(before)} → ${translateItem(after)}`;
}

function translatePermissionList(raw, permissionMap) {
  const clean = String(raw ?? '').trim();
  if (!clean || clean.toLowerCase() === 'nenhuma') return 'Nenhuma';
  return clean
    .split(',')
    .map(item => translateToken(item, permissionMap))
    .filter(Boolean)
    .join(', ');
}

function translatePermissionDelta(deltaText, permissionMap) {
  const parts = String(deltaText || '')
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
  const formatted = [];
  for (const part of parts) {
    const sign = part[0];
    if (sign !== '+' && sign !== '-') {
      formatted.push(part);
      continue;
    }
    const items = part
      .slice(1)
      .split(',')
      .map(item => translateToken(item, permissionMap))
      .filter(Boolean);
    if (!items.length) continue;
    const label = sign === '+'
      ? (items.length === 1 ? 'adicionada' : 'adicionadas')
      : (items.length === 1 ? 'removida' : 'removidas');
    formatted.push(`${label}: ${items.join(', ')}`);
  }
  return formatted.join('; ');
}

function formatIndividualPermissions(value, permissionMap) {
  let body = value.trim();
  let delta = '';
  const deltaMatch = body.match(/^(.*)\(([^()]*)\)\s*$/);
  if (deltaMatch) {
    body = deltaMatch[1].trim();
    delta = deltaMatch[2].trim();
  }
  const arrowIndex = body.indexOf(' -> ');
  if (arrowIndex === -1) {
    const list = translatePermissionList(body, permissionMap);
    return `Permissões individuais: ${list}`;
  }
  const beforeRaw = body.slice(0, arrowIndex).trim();
  const afterRaw = body.slice(arrowIndex + 4).trim();
  const beforeText = translatePermissionList(beforeRaw, permissionMap);
  const afterText = translatePermissionList(afterRaw, permissionMap);
  const isTotalChange = beforeRaw.toLowerCase() === 'nenhuma' || afterRaw.toLowerCase() === 'nenhuma';
  const translatedDelta = !isTotalChange && delta ? translatePermissionDelta(delta, permissionMap) : '';
  return translatedDelta
    ? `Permissões individuais: ${beforeText} → ${afterText} (${translatedDelta})`
    : `Permissões individuais: ${beforeText} → ${afterText}`;
}

export function formatOfficeAuditDetail(detail, { roles = [], memberKinds = [], permissions = [], teams = [] } = {}) {
  const raw = String(detail ?? '').trim();
  if (!raw) return '';

  const roleMap = new Map([...Object.entries(DEFAULT_ROLE_LABELS), ...buildLookup(roles, ['name', 'label']).entries()]);
  const kindMap = new Map([...Object.entries(DEFAULT_MEMBER_KIND_LABELS), ...buildLookup(memberKinds, ['name', 'label']).entries()]);
  const permissionMap = new Map([...Object.entries(DEFAULT_PERMISSION_LABELS), ...buildLookup(permissions, ['label', 'name']).entries()]);
  const teamMap = buildLookup(teams, ['name', 'label']);
  const statusMap = new Map(Object.entries(MEMBER_STATUS_LABELS));

  const segments = splitTopLevelSegments(raw);
  if (!segments.length) return raw;

  let matchedOfficeKey = false;
  const formatted = segments.map(segment => {
    const colonIndex = segment.indexOf(':');
    if (colonIndex === -1) return segment;
    const key = segment.slice(0, colonIndex).trim();
    const value = segment.slice(colonIndex + 1).trim();
    const keyLower = key.toLowerCase();

    if (keyLower === 'papel') {
      matchedOfficeKey = true;
      return `Papel: ${translateTransition(value, token => translateToken(token, roleMap))}`;
    }
    if (keyLower === 'tipo') {
      matchedOfficeKey = true;
      return `Tipo: ${translateTransition(value, token => translateToken(token, kindMap))}`;
    }
    if (keyLower === 'status') {
      matchedOfficeKey = true;
      return `Situação: ${translateTransition(value, token => translateToken(token, statusMap))}`;
    }
    if (keyLower === 'permissões individuais' || keyLower === 'permissoes individuais') {
      matchedOfficeKey = true;
      return formatIndividualPermissions(value, permissionMap);
    }
    if (keyLower === 'permissões' || keyLower === 'permissoes') {
      matchedOfficeKey = true;
      return `Permissões: ${translatePermissionList(value, permissionMap)}`;
    }
    if (keyLower === 'modo') {
      matchedOfficeKey = true;
      return `Modo de acesso: ${ACCESS_MODE_LABELS[value] || value}`;
    }
    if (keyLower === 'monitoramento privado') {
      matchedOfficeKey = true;
      return `Monitoramento privado: ${PRIVATE_MONITORING_LABELS[value] || value}`;
    }
    if (keyLower === 'promoção no a1' || keyLower === 'promocao no a1') {
      matchedOfficeKey = true;
      return `Promoção no A1: ${A1_PROMOTION_LABELS[value] || value}`;
    }
    if (keyLower === 'substituto') {
      matchedOfficeKey = true;
      return `Substituto: ${value}`;
    }
    if (keyLower === 'processos') {
      matchedOfficeKey = true;
      return `Processos: ${value}`;
    }
    if (keyLower === 'tarefas') {
      matchedOfficeKey = true;
      return `Tarefas: ${value}`;
    }
    if (keyLower === 'id') {
      if (roleMap.has(value)) {
        matchedOfficeKey = true;
        return `Papel: ${roleMap.get(value)}`;
      }
      if (teamMap.has(value)) {
        matchedOfficeKey = true;
        return `Equipe: ${teamMap.get(value)}`;
      }
      return segment;
    }
    return segment;
  });

  return matchedOfficeKey ? formatted.join(' · ') : raw;
}
