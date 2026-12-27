import { fetchState, importLegacyState, persistState } from './api.js?v=3.6.1-r41b.1';
import { collectionKey, linkedProcessFinder, recordKey } from './office-scope.js?v=3.6.1-r40i.3';
import { rebaseClientState, rebaseStateAfterSave } from './state-rebase.js?v=3.6.1-r40j.1';

const STORAGE_KEY = 'jurisflow_storage_v1';
/** Quantos eventos de auditoria a tela mantém: o mesmo limite do servidor. */
const AUDIT_RETENTION = 1000;

export const EXTERNAL_CALENDAR_SOURCE_ID = 'external-calendar';
export const LEGACY_EXTERNAL_CALENDAR_SOURCE_ID = 'advbox-calendar';

const EXTERNAL_CALENDAR_DEFAULT_SOURCE = Object.freeze({
  id: EXTERNAL_CALENDAR_SOURCE_ID,
  name: 'Agenda Externa (Webcal)',
  short: 'CAL',
  method: 'Webcal/iCal',
  status: 'planned',
  lastCheck: null,
  detail: 'Sincronize com Google Agenda, Outlook ou Apple'
});

export const STORE_PERSISTENCE_CONFLICT_EVENT = 'atrium:store-persistence-conflict';
export const ATRIUM_STORE_PERSISTENCE_ERROR_EVENT = 'atrium:store-persistence-error';
export const STORE_SIZE_WARNING_EVENT = 'atrium:store-size-warning';
export const STORE_PERSISTENCE_ERROR_MESSAGE = 'Não foi possível salvar: o servidor não confirmou a gravação.';

export const isoDate = (offset = 0, baseDate = new Date()) => {
  const date = new Date(baseDate);
  date.setDate(date.getDate() + offset);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const uid = prefix => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

export const sampleState = {
  version: 1,
  terms: [{
    id: 'term-principal',
    name: 'Advogado(a) Monitorado(a)',
    registration: 'OAB/UF 000000',
    oabNumber: '',
    oabUf: '',
    active: true,
    primary: true
  }],
  sources: [
    { ...EXTERNAL_CALENDAR_DEFAULT_SOURCE },
    { id: 'djen-cnj', name: 'DJEN / CNJ Oficial', short: 'CNJ', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Conector de diários e publicações' },
    { id: 'datajud-cnj', name: 'DataJud / CNJ', short: 'DJD', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Enriquecimento de andamentos processuais' },
    { id: 'a1', name: 'Portais com certificado A1 / PJe', short: 'A1', method: 'Agente local seguro', status: 'off', lastCheck: null, detail: 'Integração direta com tribunais' },
    { id: 'inpi-rpi', name: 'INPI / RPI Marcas', short: 'INPI', method: 'RPI Semanal (Terças)', status: 'ok', lastCheck: null, detail: 'Monitoramento semanal de marcas, despachos e termos' }
  ],
  intimations: [
    {
      id: 'int-demo-1', source: 'DJEN Oficial', status: 'nova', unread: true,
      title: 'Publicação identificada para conferência', process: '0000000-00.2026.8.21.0000',
      client: 'Cliente Modelo', court: 'Tribunal de Justiça · Vara Cível', publishedAt: isoDate(0),
      text: 'Intimação de demonstração. Quando os coletores estiverem ativos, o texto original da publicação ou da notificação oficial será preservado neste espaço.',
      term: 'Advogado(a) Monitorado(a) · OAB/UF 000000', createdAt: new Date().toISOString()
    },
    {
      id: 'int-demo-2', source: 'Diário Eletrônico', status: 'triagem', unread: false,
      title: 'Movimentação processual aguardando análise', process: '5000000-00.2026.4.04.0000',
      client: 'Processo de demonstração', court: 'Justiça Federal · Vara Federal', publishedAt: isoDate(-1),
      text: 'Conteúdo ilustrativo para testar a triagem, a criação de tarefas e a vinculação ao Kanban.',
      term: 'Advogado(a) Monitorado(a) · OAB/UF 000000', createdAt: new Date(Date.now() - 86400000).toISOString()
    }
  ],
  tasks: [
    { id: 'task-demo-1', title: 'Conferir publicação importada', description: 'Validar o conteúdo original antes de definir qualquer prazo.', status: 'triagem', source: 'Demonstração', client: 'Cliente Modelo', process: '0000000-00.2026.8.21.0000', deadline: isoDate(1), priority: 'urgente', responsible: 'Advogado', createdAt: new Date().toISOString() },
    { id: 'task-demo-2', title: 'Revisar minuta processual', description: 'Segunda conferência do documento antes do protocolo.', status: 'revisao', source: 'Interna', client: 'Processo de demonstração', process: '5000000-00.2026.4.04.0000', deadline: isoDate(4), priority: 'normal', responsible: 'Advogado', createdAt: new Date().toISOString() },
    { id: 'task-demo-3', title: 'Confirmar documentos com cliente', description: 'Aguardar o envio dos documentos complementares.', status: 'aguardando', source: 'Interna', client: 'Cliente Modelo', process: '', deadline: isoDate(7), priority: 'importante', responsible: 'Equipe', createdAt: new Date().toISOString() }
  ],
  processes: [
    { id: 'proc-demo-1', number: '0000000-00.2026.8.21.0000', client: 'Cliente Modelo', court: 'TJ · 1ª Vara Cível', secrecy: false, lastMovement: 'Publicação recebida para triagem', lastMovementAt: isoDate(0), monitoring: 'active' },
    { id: 'proc-demo-2', number: '5000000-00.2026.4.04.0000', client: 'Processo de demonstração', court: 'TRF · 2ª Vara Federal', secrecy: true, lastMovement: 'Movimentação capturada pelo conector', lastMovementAt: isoDate(-1), monitoring: 'attention' }
  ],
  contacts: [],
  documents: [],
  customPrompts: [],
  customLinks: [],
  calculations: [],
  configuration: {
    users: [], monitoredTerms: [], taskDefinitions: [], actionGroups: [], actionTypes: [], stages: [], goals: [], origins: [], partners: [], inboxSections: [], notificationAssignments: [], integrations: [], sourceProducts: []
  },
  agenda: [
    { id: 'agenda-demo-1', title: 'Audiência de conciliação / instrução', date: isoDate(1), time: '09:30', source: 'Interna', client: 'Cliente Modelo', process: '0000000-00.2026.8.21.0000' },
    { id: 'agenda-demo-2', title: 'Prazo fatal para recurso', date: isoDate(4), time: '17:00', source: 'Demonstração', client: 'Processo de demonstração', process: '5000000-00.2026.4.04.0000' }
  ],
  audit: [
    { id: 'audit-initial', at: new Date().toISOString(), action: 'ATRIUM inicializado', detail: 'Ambiente pronto para uso com registros de demonstração.', actor: 'Sistema' }
  ],
  settings: {
    officeName: 'Meu Escritório',
    officeSlogan: 'Sociedade de Advogados',
    lawyerName: 'Advogado(a) Titular',
    lawyerOab: 'OAB/UF 000000',
    lawyerCpfCnpj: '',
    lawyerEmail: '',
    lawyerPhone: '',
    lawyerAddress: '',
    externalCalendarUrl: '',
    demoMode: true,
    calendarConfigured: false,
    collectorConfigured: false,
    documentNamingTemplate: '',
    dismissedBanner: false
  }
};

const deepClone = value => JSON.parse(JSON.stringify(value));

const hasOperationalValue = value => value !== undefined && value !== null && value !== '';

const calendarRecordTime = record => Date.parse(record?.lastCheck || record?.updatedAt || '') || 0;

const latestCalendarRecord = (legacy, canonical) => {
  const legacyTime = calendarRecordTime(legacy);
  const canonicalTime = calendarRecordTime(canonical);
  return legacyTime > canonicalTime ? legacy : canonical;
};

const preferredCalendarStatus = (legacy, canonical) => {
  const legacyTime = calendarRecordTime(legacy);
  const canonicalTime = calendarRecordTime(canonical);
  if (legacyTime !== canonicalTime) {
    const latest = legacyTime > canonicalTime ? legacy : canonical;
    if (hasOperationalValue(latest?.status)) return latest.status;
  }
  if (hasOperationalValue(canonical?.status) && canonical.status !== EXTERNAL_CALENDAR_DEFAULT_SOURCE.status) return canonical.status;
  if (hasOperationalValue(legacy?.status) && legacy.status !== EXTERNAL_CALENDAR_DEFAULT_SOURCE.status) return legacy.status;
  return canonical?.status || legacy?.status || EXTERNAL_CALENDAR_DEFAULT_SOURCE.status;
};

const preferredCalendarText = (legacy, canonical, field) => {
  const canonicalValue = canonical?.[field];
  const legacyValue = legacy?.[field];
  const defaultValue = EXTERNAL_CALENDAR_DEFAULT_SOURCE[field];
  if (hasOperationalValue(canonicalValue) && canonicalValue !== defaultValue) return canonicalValue;
  if (hasOperationalValue(legacyValue)) return legacyValue;
  if (hasOperationalValue(canonicalValue)) return canonicalValue;
  return defaultValue;
};

export const normalizeExternalCalendarSources = sources => {
  if (!Array.isArray(sources)) return [];
  const legacyRecords = sources.filter(source => source?.id === LEGACY_EXTERNAL_CALENDAR_SOURCE_ID);
  if (!legacyRecords.length) return sources;

  const canonicalRecords = sources.filter(source => source?.id === EXTERNAL_CALENDAR_SOURCE_ID);
  const legacy = legacyRecords.reduce((merged, source) => ({ ...merged, ...source }), {});
  const canonical = canonicalRecords.reduce((merged, source) => ({ ...merged, ...source }), {});
  const latest = latestCalendarRecord(legacy, canonical);
  const merged = {
    ...legacy,
    ...canonical,
    id: EXTERNAL_CALENDAR_SOURCE_ID,
    name: preferredCalendarText(legacy, canonical, 'name'),
    short: preferredCalendarText(legacy, canonical, 'short'),
    method: preferredCalendarText(legacy, canonical, 'method'),
    detail: preferredCalendarText(legacy, canonical, 'detail'),
    status: preferredCalendarStatus(legacy, canonical),
    lastCheck: latest?.lastCheck || canonical.lastCheck || legacy.lastCheck || null
  };

  const firstIndex = sources.findIndex(source =>
    source?.id === LEGACY_EXTERNAL_CALENDAR_SOURCE_ID || source?.id === EXTERNAL_CALENDAR_SOURCE_ID
  );
  const normalized = sources.filter(source =>
    source?.id !== LEGACY_EXTERNAL_CALENDAR_SOURCE_ID && source?.id !== EXTERNAL_CALENDAR_SOURCE_ID
  );
  normalized.splice(Math.max(0, firstIndex), 0, merged);
  return normalized;
};

function parseServerStateEnvelope(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const status = payload.stateStatus;
  if (status === 'READY') {
    if (!payload.state || typeof payload.state !== 'object' || Array.isArray(payload.state)) return null;
    if (typeof payload.revision !== 'string' || !payload.revision.trim()) return null;
    return { stateStatus: 'READY', state: payload.state, revision: payload.revision };
  }
  if (status === 'NEW_INSTALL') {
    if (payload.state != null || payload.revision) return null;
    return { stateStatus: 'NEW_INSTALL', state: null, revision: null };
  }
  if (status === 'RECOVERY_REQUIRED' || status === 'FUTURE_SCHEMA_ERROR') {
    return { stateStatus: status, state: null, revision: null };
  }
  return null;
}

export const Store = {
  state: null,
  revision: null,
  stateStatus: null,
  recoveryDetails: null,
  serverMeta: null,
  saveTimer: null,
  /** Quantas vezes algo pediu gravação, e a última resposta de `hasUnsavedChanges` para esse ponto. */
  changeCount: 0,
  unsavedCheck: null,
  flushPromise: Promise.resolve(),
  lastFlush: null,
  lastRebaseFailure: null,
  intimationsBaseline: null,
  sizeWarningShown: false,
  canonicalRefreshPending: false,
  canonicalRefreshSourceRevision: null,
  async load({ expectedFingerprint, expectedRevision, canApply = () => true } = {}) {
    const guarded = expectedFingerprint !== undefined;
    const previousState = this.state;
    const previousRevision = this.revision;
    const previousStateStatus = this.stateStatus;
    // Depois de sair da conta ou de uma carga que falhou, o estado na memória é só um molde vazio.
    const officeOnScreen = Boolean(previousState) && !['LOAD_FAILED', 'RECOVERY_REQUIRED', 'FUTURE_SCHEMA_ERROR', null].includes(previousStateStatus);
    const previousRecoveryDetails = this.recoveryDetails;
    const previousServerMeta = this.serverMeta;
    const previousFingerprint = this.persistedFingerprint;
    let persisted = null;
    let serverPayload = null;
    let serverReachable = false;
    if (!guarded && !previousState) {
      this.revision = null;
      this.stateStatus = null;
      this.recoveryDetails = null;
      this.serverMeta = null;
    }
    try {
      const response = await fetchState();
      if (response.ok) {
        serverPayload = await response.json();
        const validated = parseServerStateEnvelope(serverPayload);
        if (!validated) {
          serverReachable = false;
        } else {
          if (guarded && (!canApply() || this.persistenceFingerprint() !== expectedFingerprint || this.revision !== expectedRevision)) return false;
          if (guarded && validated.stateStatus !== 'READY') return false;
          if (guarded) this.ensureShape.call({ state: validated.state });
          serverReachable = true;
          persisted = validated.state;
          this.revision = validated.revision;
          this.stateStatus = validated.stateStatus;
          this.serverMeta = {
            appVersion: serverPayload.appVersion,
            gitSha: serverPayload.gitSha || serverPayload.commitSha || null,
            buildId: serverPayload.buildId,
            builtAt: serverPayload.builtAt || null,
            schemaVersion: serverPayload.schemaVersion,
            dataVersion: serverPayload.dataVersion
          };
        }
      } else if (!guarded && !officeOnScreen && response.status === 503) {
        // O servidor respondeu que o arquivo do acervo não abre: não é falta de conexão, é recuperação.
        const failure = await response.json().catch(() => null);
        if (failure?.code === 'STATE_UNREADABLE') {
          serverReachable = true;
          this.revision = null;
          this.stateStatus = 'RECOVERY_REQUIRED';
        }
      }
    } catch (e) {
      console.error('Falha ao carregar estado do servidor:', e);
      serverReachable = false;
    }

    if (!serverReachable && previousState && previousStateStatus) {
      this.state = previousState;
      this.revision = previousRevision;
      this.stateStatus = previousStateStatus;
      this.recoveryDetails = previousRecoveryDetails;
      this.serverMeta = previousServerMeta;
      this.persistedFingerprint = previousFingerprint;
      return false;
    }

    if (guarded && !persisted) return false;

    if (!serverReachable) {
      this.stateStatus = 'LOAD_FAILED';
      this.revision = null;
      this.persistedFingerprint = null;
      this.canonicalRefreshPending = false;
      this.canonicalRefreshSourceRevision = null;
      this.state = deepClone(sampleState);
      for (const key of ['intimations', 'tasks', 'processes', 'agenda', 'audit', 'contacts', 'leads', 'officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'calculations']) {
        this.state[key] = [];
      }
      this.state.settings.demoMode = false;
      this.ensureShape({ seedConfigurationDefaults: false });
      return false;
    }

    if (this.stateStatus === 'RECOVERY_REQUIRED' || this.stateStatus === 'FUTURE_SCHEMA_ERROR') {
      this.recoveryDetails = serverPayload?.recoveryDetails || null;
      this.state = deepClone(sampleState);
      this.state.settings.demoMode = true;
      this.ensureShape({ seedConfigurationDefaults: true });
      return;
    }

    if (!persisted && this.stateStatus === 'NEW_INSTALL' && !globalThis.ATRIUM_CONFIG?.apiBaseUrl) {
      let legacyData = null;
      try { legacyData = JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch { /* legado corrompido — ignorar */ }
      if (legacyData && typeof legacyData === 'object' && (legacyData.version === 1 || Array.isArray(legacyData.processes))) {
        try {
          const importResp = await importLegacyState(legacyData);
          if (importResp.ok) {
            const importResult = await importResp.json();
            this.revision = importResult.revision || null;
            const freshResp = await fetchState();
            if (freshResp.ok) {
              const fresh = await freshResp.json();
              persisted = fresh.state;
              this.revision = fresh.revision || null;
              this.stateStatus = 'READY';
              localStorage.removeItem(STORAGE_KEY);
            } else {
              this.state = deepClone(legacyData);
              this.stateStatus = 'IMPORT_CONFIRMATION_PENDING';
              this.ensureShape();
              return;
            }
          }
        } catch {
          this.state = deepClone(legacyData);
          this.stateStatus = 'IMPORT_CONFIRMATION_PENDING';
          this.ensureShape();
          return;
        }
      }
    }

    const seedConfigurationDefaults = !persisted;
    if (!persisted) {
      this.state = deepClone(sampleState);
      if (this.stateStatus === 'NEW_INSTALL' || !serverReachable) {
        for (const key of ['intimations', 'tasks', 'processes', 'agenda', 'audit', 'contacts', 'leads', 'officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'calculations']) {
          this.state[key] = [];
        }
        this.state.settings.demoMode = false;
        const authenticatedUser = globalThis.KellerAuth?.currentUser;
        if (authenticatedUser?.workspaceName) this.state.settings.officeName = authenticatedUser.workspaceName;
        if (authenticatedUser?.displayName) this.state.settings.lawyerName = authenticatedUser.displayName;
        if (authenticatedUser?.email) this.state.settings.lawyerEmail = authenticatedUser.email;
      }
      const schemaVersion = Number(this.serverMeta?.schemaVersion);
      const dataVersion = Number(this.serverMeta?.dataVersion);
      if (Number.isInteger(schemaVersion) && schemaVersion > 0) {
        this.state.schemaVersion = schemaVersion;
        this.state.dataVersion = Number.isInteger(dataVersion) && dataVersion > 0 ? dataVersion : schemaVersion;
      }
    } else {
      this.state = persisted;
    }
    if (!guarded) this.ensureShape({ seedConfigurationDefaults });
    this.persistedFingerprint = persisted ? this.persistenceFingerprint() : null;
    this.intimationsBaseline = this.persistedFingerprint;
    this.canonicalRefreshPending = false;
    this.canonicalRefreshSourceRevision = null;
    if (!guarded && serverReachable && !persisted && this.stateStatus === 'NEW_INSTALL') this.save();
    return serverReachable;
  },
  ensureShape({ seedConfigurationDefaults = false } = {}) {
    ['terms', 'sources', 'intimations', 'tasks', 'processes', 'agenda', 'audit', 'contacts', 'documents', 'leads', 'customPrompts', 'customLinks', 'calculations'].forEach(key => {
      if (!Array.isArray(this.state[key])) this.state[key] = [];
    });
    this.state.configuration = { ...(this.state.configuration || {}) };
    const defaultOffice = globalThis.OFFICE_DEFAULT_DATA || {};
    for (const key of ['taskDefinitions', 'actionTypes', 'actionGroups', 'stages', 'origins', 'goals', 'users', 'inboxSections', 'notificationAssignments', 'integrations']) {
      if (!Array.isArray(this.state.configuration[key]) || (seedConfigurationDefaults && this.state.configuration[key].length === 0)) {
        if (Array.isArray(defaultOffice[key]) && defaultOffice[key].length > 0) {
          this.state.configuration[key] = deepClone(defaultOffice[key]);
        } else {
          this.state.configuration[key] = [];
        }
      }
    }
    if (Array.isArray(this.state.configuration?.integrations) && this.state.configuration.integrations.length > 0) {
      const defaultIntegrations = Array.isArray(defaultOffice.integrations) ? defaultOffice.integrations : [];
      defaultIntegrations.forEach(di => {
        if (di && di.name && !this.state.configuration.integrations.some(item => (item?.name || '').toLowerCase() === di.name.toLowerCase())) {
          this.state.configuration.integrations.push(deepClone(di));
        }
      });
    }
    this.state.settings = { ...sampleState.settings, ...(this.state.settings || {}) };
    if (Array.isArray(this.state.sources)) {
      this.state.sources = normalizeExternalCalendarSources(this.state.sources);
      this.state.sources.forEach(s => {
        if (s.id === 'djen') s.id = 'djen-cnj';
        if (s.id === 'datajud') s.id = 'datajud-cnj';
      });
      const defaultSources = [
        { ...EXTERNAL_CALENDAR_DEFAULT_SOURCE },
        { id: 'djen-cnj', name: 'DJEN / CNJ Oficial', short: 'CNJ', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Conector de diários e publicações' },
        { id: 'datajud-cnj', name: 'DataJud / CNJ', short: 'DJD', method: 'API pública oficial', status: 'planned', lastCheck: null, detail: 'Enriquecimento de andamentos processuais' },
        { id: 'a1', name: 'Portais com certificado A1 / PJe', short: 'A1', method: 'Agente local seguro', status: 'off', lastCheck: null, detail: 'Integração direta com tribunais' },
        { id: 'inpi-rpi', name: 'INPI / RPI Marcas', short: 'INPI', method: 'RPI Semanal (Terças)', status: 'ok', lastCheck: null, detail: 'Monitoramento semanal de marcas, despachos e termos' }
      ];
      defaultSources.forEach(ds => {
        if (!this.state.sources.some(s => s.id === ds.id)) {
          this.state.sources.push(deepClone(ds));
        }
      });
      const seen = new Set();
      this.state.sources = this.state.sources.filter(s => {
        if (!s?.id || seen.has(s.id)) return false;
        seen.add(s.id);
        return true;
      });
    }
    if (!this.state.terms.length) this.state.terms.unshift(deepClone(sampleState.terms[0]));
    const authUser = globalThis.KellerAuth?.currentUser;
    if (authUser?.displayName) {
      if (!this.state.settings.lawyerName || this.state.settings.lawyerName === 'Dr(a). Advogado(a) Titular') {
        this.state.settings.lawyerName = authUser.displayName;
      }
    }
    const authOabNumber = String(authUser?.oab || '').trim().toUpperCase().replace(/\s+/g, '');
    const authOabUf = String(authUser?.oabUf || '').trim().toUpperCase();
    const primaryTerm = this.state.terms.find(term => term?.primary !== false) || this.state.terms[0];
    const primaryRegistration = String(primaryTerm?.registration || '');
    const primaryIsPlaceholder = primaryTerm && !primaryTerm.oabNumber
      && (!primaryRegistration || /OAB\/UF\s+000000/i.test(primaryRegistration));
    if (authUser?.judicialMonitoringEnabled !== false && authOabNumber && /^[A-Z]{2}$/.test(authOabUf) && primaryIsPlaceholder) {
      primaryTerm.name = authUser.displayName || primaryTerm.name;
      primaryTerm.registration = `OAB/${authOabUf} ${authOabNumber}`;
      primaryTerm.oabNumber = authOabNumber;
      primaryTerm.oabUf = authOabUf;
      primaryTerm.active = true;
      primaryTerm.primary = true;
      if (!this.state.settings.lawyerOab || /OAB\/UF\s+000000/i.test(this.state.settings.lawyerOab)) {
        this.state.settings.lawyerOab = primaryTerm.registration;
      }
      if (!this.state.settings.lawyerEmail && authUser.email) this.state.settings.lawyerEmail = authUser.email;
    }

    // Reconciliação e higienização automática de clientes reais nos processos, tarefas e intimações
    const isGenericClient = (c) => !c || /^(?:cliente\s+)?(?:geral|n[aã]o\s+informado|n[aã]o\s+identificado|modelo|do\s+escrit[oó]rio|sigilo|n\/?i|sem\s+cliente)$/i.test(String(c).trim());
    const processes = this.state.processes || [];
    processes.forEach(proc => {
      if (isGenericClient(proc.client)) {
        if (proc.author && !isGenericClient(proc.author)) proc.client = proc.author;
        else if (proc.clientName && !isGenericClient(proc.clientName)) proc.client = proc.clientName;
      }
    });
    // O que entra aqui é gravado: o registro do escritório nunca recebe cliente nem vínculo do particular de alguém.
    const findLinkedProcess = linkedProcessFinder(processes);
    (this.state.tasks || []).forEach(task => {
      if (isGenericClient(task.client)) {
        const proc = findLinkedProcess(task);
        if (proc && !isGenericClient(proc.client)) {
          task.client = proc.client;
          if (!task.processId && proc.id) task.processId = proc.id;
        }
      }
    });
    (this.state.intimations || []).forEach(item => {
      if (isGenericClient(item.client)) {
        const proc = findLinkedProcess(item);
        if (proc && !isGenericClient(proc.client)) {
          item.client = proc.client;
          if (!item.processId && proc.id) item.processId = proc.id;
        }
      }
    });
  },
  save() {
    this.changeCount += 1;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.enqueueFlush();
    }, 250);
  },
  enqueueFlush() {
    this.flushPromise = this.flushPromise.then(() => this.flushRequest(), () => this.flushRequest());
    return this.flushPromise;
  },
  /**
   * Adota a revisão que o servidor devolveu numa mutação feita por rota própria (fusão de
   * duplicatas, providência de publicação, tratamento). Sem isso o próximo flush mandava a
   * revisão antiga, o servidor respondia 409 e a interface recarregava a página no meio do
   * trabalho — exatamente o que o operador apontou na fusão de duplicatas.
   */
  adoptServerRevision(revision) {
    if (revision === undefined || revision === null || revision === '') return this.revision;
    this.revision = revision;
    this.state && (this.state.revision = revision);
    this.persistedFingerprint = this.persistenceFingerprint();
    return this.revision;
  },
  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    return this.enqueueFlush();
  },
  persistenceFingerprint() {
    if (!this.state || typeof this.state !== 'object') return null;
    const { documents, communications, ...clientState } = this.state;
    return JSON.stringify(clientState);
  },
  /**
   * Há alteração à espera de gravação? A comparação serializa o acervo inteiro, e a barra de estado pergunta a cada 8 s
   * enquanto houver falha: sem mudança desde a última conferência, vale a resposta dela.
   */
  hasUnsavedChanges() {
    if (this.stateStatus !== 'READY') return false;
    const last = this.unsavedCheck;
    if (last && last.state === this.state && last.changes === this.changeCount && last.persisted === this.persistedFingerprint) return last.unsaved;
    const unsaved = this.persistenceFingerprint() !== this.persistedFingerprint;
    this.unsavedCheck = { state: this.state, changes: this.changeCount, persisted: this.persistedFingerprint, unsaved };
    return unsaved;
  },
  async canonicalMutation(operation, { canApply = () => true } = {}) {
    if (this.canonicalRefreshPending || await this.flush() !== true) return { ok: false, reason: 'flush' };
    const execute = async () => {
      if (this.canonicalRefreshPending || this.persistenceFingerprint() !== this.persistedFingerprint) return { ok: false, reason: 'pending' };
      const expectedFingerprint = this.persistenceFingerprint();
      const expectedRevision = this.revision;
      try {
        const result = await operation(expectedRevision);
        this.canonicalRefreshPending = true;
        this.canonicalRefreshSourceRevision = result?.sourceRevision || expectedRevision;
        const refreshed = await this.load({ expectedFingerprint, expectedRevision, canApply });
        return { ok: refreshed === true, reason: refreshed === true ? null : 'refresh', result };
      } catch (error) {
        const deterministicFailure = error?.deterministic === true
          || [400, 401, 403, 404, 422, 429].includes(Number(error?.status));
        if (!deterministicFailure) {
          this.canonicalRefreshPending = true;
          this.canonicalRefreshSourceRevision ||= expectedRevision;
        }
        throw error;
      }
    };
    const operationPromise = this.flushPromise.then(execute, execute);
    this.flushPromise = operationPromise.then(() => true, () => false);
    return operationPromise;
  },
  async refreshCanonicalState({ discardConfirmed = false, expectedFingerprint, expectedRevision, canApply = () => true } = {}) {
    const execute = async () => {
      const fingerprint = this.persistenceFingerprint();
      if (!canApply()) return false;
      if (discardConfirmed) {
        if (!this.canonicalRefreshPending || expectedFingerprint !== fingerprint || expectedRevision !== this.revision) return false;
      } else if (fingerprint !== this.persistedFingerprint) return false;
      const snapshot = { state: deepClone(this.state), revision: this.revision, stateStatus: this.stateStatus, serverMeta: this.serverMeta, persistedFingerprint: this.persistedFingerprint, canonicalRefreshPending: this.canonicalRefreshPending, canonicalRefreshSourceRevision: this.canonicalRefreshSourceRevision };
      try {
        return await this.load({ expectedFingerprint: fingerprint, expectedRevision: this.revision, canApply });
      } catch {
        Object.assign(this, snapshot);
        return false;
      }
    };
    const refreshPromise = this.flushPromise.then(execute, execute);
    this.flushPromise = refreshPromise.then(() => true, () => false);
    return refreshPromise;
  },
  async flushRequest() {
    const result = await this.performFlush();
    this.unsavedCheck = null;
    this.lastFlush = result;
    return result.ok;
  },
  /**
   * Flush que também devolve o que o servidor descartou. O `flush()` continua booleano
   * porque dezenas de fluxos comparam `=== true`; quem precisa saber se o financeiro foi
   * revertido usa este caminho e não finge sucesso.
   */
  async flushWithResult() {
    // Descarta o resultado de um flush anterior: sem isso, um `flush` interceptado (teste
    // ou wrapper) devolveria o anúncio antigo como se fosse deste pedido.
    this.lastFlush = null;
    const ok = await this.flush();
    if (!ok) return { ok: false, discardedCollections: [] };
    const last = this.lastFlush;
    return {
      ok: true,
      discardedCollections: Array.isArray(last?.discardedCollections) ? [...last.discardedCollections] : []
    };
  },
  /**
   * Publicações diferentes da última versão conhecida do servidor. `null` pede o envio da lista
   * completa: primeira gravação, ou sem base para comparar. A base é o que foi lido ou gravado
   * por último, não `persistedFingerprint`: este também muda quando a tela só adota uma revisão,
   * e uma publicação ainda não enviada pareceria salva. No pior caso vão registros a mais.
   */
  changedIntimations() {
    if (!this.revision || !this.intimationsBaseline || !Array.isArray(this.state?.intimations)) return null;
    let base;
    try {
      base = JSON.parse(this.intimationsBaseline).intimations;
    } catch {
      return null;
    }
    if (!Array.isArray(base)) return null;
    // O mesmo `id` pode estar no escritório e no particular: cada publicação é comparada com a do próprio acervo.
    const known = new Set(base.map(item => `${recordKey(item)}|${JSON.stringify(item)}`));
    // Registro sem identificador não pode ser reconhecido pelo servidor.
    if (this.state.intimations.some(item => !item?.id)) return null;
    return this.state.intimations.filter(item => !known.has(`${recordKey(item)}|${JSON.stringify(item)}`));
  },
  async performFlush() {
    if (this.canonicalRefreshPending) {
      globalThis.dispatchEvent(new CustomEvent(STORE_PERSISTENCE_CONFLICT_EVENT, {
        detail: Object.freeze({ message: 'Atualização oficial pendente: alterações locais preservadas. Resolva o conflito antes de salvar.' })
      }));
      return { ok: false, discardedCollections: [], reason: 'conflict' };
    }
    let sent = this.persistenceFingerprint();
    if (this.persistedFingerprint != null && sent != null && sent === this.persistedFingerprint) {
      return { ok: true, discardedCollections: [], revision: this.revision };
    }
    try {
      let response = await persistState(this.state, this.revision, { changedIntimations: this.changedIntimations() });
      for (let attempt = 0; response.status === 409 && attempt < 3; attempt += 1) {
        if (!(await this.rebaseOnServerState())) break;
        sent = this.persistenceFingerprint();
        response = await persistState(this.state, this.revision, { changedIntimations: this.changedIntimations() });
      }
      if (response.status === 409) {
        globalThis.dispatchEvent(new CustomEvent(STORE_PERSISTENCE_CONFLICT_EVENT, {
          detail: Object.freeze({ message: 'Não foi possível salvar: o mesmo dado mudou em outro lugar. Suas alterações continuam nesta tela. Copie o que precisar e recarregue a página.' })
        }));
        return { ok: false, discardedCollections: [], reason: 'conflict' };
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        const detail = persistenceFailureDetail(response.status, payload?.message);
        throw Object.assign(new Error(detail.message), { persistenceDetail: detail });
      }
      const payload = await response.json().catch(() => ({}));
      this.revision = payload.revision || this.revision;
      localStorage.removeItem(STORAGE_KEY);
      if (payload.sizeWarning && !this.sizeWarningShown) {
        this.sizeWarningShown = true;
        globalThis.dispatchEvent(new CustomEvent(STORE_SIZE_WARNING_EVENT, { detail: Object.freeze(payload.sizeWarning) }));
      }
      this.persistedFingerprint = sent;
      this.intimationsBaseline = sent;
      // O servidor grava o flush inteiro, mas pode devolver coleções à versão oficial
      // (ex.: financeiro sem `finance.write`). Repassar isso é o que impede a tela de
      // anunciar sucesso de uma gravação que não aconteceu.
      const discardedCollections = Array.isArray(payload.discardedCollections)
        ? payload.discardedCollections.filter(name => typeof name === 'string')
        : [];
      // `restoredRecords`: a edição foi recusada e o registro voltou à versão gravada. `releasedRecords`: a edição foi
      // gravada, mas quem editou deixou de ver o registro (delegou a tarefa, retirou o processo). `partialRecords`: do
      // resumo financeiro de um processo, só os honorários e a requisição foram gravados.
      const [restoredRecords, releasedRecords, partialRecords] = [payload.restoredRecords, payload.releasedRecords, payload.partialRecords].map(list => (Array.isArray(list) ? list.filter(item => item?.collection && item?.id) : []));
      const changedByServer = [...new Set([...discardedCollections, ...releasedRecords.map(item => String(item.collection))])];
      if (changedByServer.length > 0 && this.state) await this.adoptStateAfterRefusal(sent, changedByServer);
      return { ok: true, discardedCollections, restoredRecords, releasedRecords, partialRecords, revision: this.revision };
    } catch (error) {
      const detail = error?.persistenceDetail || persistenceFailureDetail(null, '');
      if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
        globalThis.dispatchEvent(new CustomEvent(ATRIUM_STORE_PERSISTENCE_ERROR_EVENT, {
          detail: Object.freeze(detail)
        }));
      }
      return { ok: false, discardedCollections: [], reason: 'error' };
    }
  },
  /**
   * O servidor recusou parte da gravação, ou ela tirou da pessoa o acesso a um registro: busca a versão gravada e reaplica nela o que a pessoa mudou desde o envio
   * (`sent`). A revisão lida só é adotada com o estado inteiro reaplicado. Se outra pessoa mudou a mesma informação nesse
   * intervalo, só as coleções recusadas são trocadas e a revisão continua a desta gravação: a próxima recebe o conflito
   * e o informa, sem sobrescrever ninguém. Sem leitura utilizável, a tela fica como está e grava de novo na próxima vez.
   */
  async adoptStateAfterRefusal(sent, discardedCollections) {
    this.persistedFingerprint = null;
    let localState = null;
    try {
      const response = await fetchState();
      const fresh = response.ok ? await response.json() : null;
      // Sem revisão, a sessão foi encerrada durante a leitura: o estado de quem saiu não volta para a tela.
      if (!this.revision || !fresh?.state || typeof fresh.state !== 'object' || Array.isArray(fresh.state)) return;
      const refused = discardedCollections.map(name => (name === 'processesFinance' ? 'processes' : name));
      if (['financialEntries', 'officeExpenses', 'officeRecurringExpenses'].some(name => refused.includes(name))) refused.push('processes');
      const delivered = Object.keys(fresh.state);
      const base = JSON.parse(sent);
      localState = this.state;
      this.state = fresh.state;
      this.ensureShape();
      const serverFingerprint = this.persistenceFingerprint();
      const theirs = Object.fromEntries(delivered.map(name => [name, this.state[name]]));
      const { state, conflicts } = rebaseStateAfterSave({ base, mine: localState, theirs, refused });
      if (conflicts.length) {
        const settled = [...refused, 'audit'].filter(name => name in base && name in theirs);
        this.state = { ...localState, ...Object.fromEntries(settled.map(name => [name, state[name]])) };
        this.persistedFingerprint = JSON.stringify({ ...base, ...Object.fromEntries(settled.map(name => [name, theirs[name]])) });
      } else {
        this.state = state;
        this.revision = fresh.revision || this.revision;
        this.persistedFingerprint = serverFingerprint;
      }
      this.intimationsBaseline = this.persistedFingerprint;
    } catch {
      if (localState) this.state = localState;
      this.persistedFingerprint = null;
    }
  },
  /**
   * Conflito de revisão: busca o estado novo e reaplica nele o que mudou nesta tela.
   * Sem base conhecida ou sem resposta do servidor, nada é trocado e o conflito é informado.
   */
  async rebaseOnServerState() {
    // lastRebaseFailure diz por que a fusão não aconteceu: quem mostra o aviso
    // precisa diferenciar falha de rede de conflito real no mesmo registro.
    this.lastRebaseFailure = null;
    if (!this.persistedFingerprint) { this.lastRebaseFailure = 'no-base'; return false; }
    try {
      const localState = this.state;
      const response = await fetchState();
      if (!response.ok) { this.lastRebaseFailure = 'network'; return false; }
      const fresh = await response.json();
      // Mesma revisão: não há nada novo para reaplicar, e repetir só daria a mesma recusa.
      // Sem estado ou revisão utilizável não há fusão possível: é falha de resposta, não conflito.
      if (!fresh?.state || !fresh.revision) { this.lastRebaseFailure = 'network'; return false; }
      if (fresh.revision === this.revision) { this.lastRebaseFailure = 'same-revision'; return false; }
      const base = JSON.parse(this.persistedFingerprint);
      try {
        this.state = fresh.state;
        this.ensureShape();
        const { documents, communications, ...theirs } = this.state;
        const nextFingerprint = this.persistenceFingerprint();
        const { documents: localDocuments, communications: localCommunications, ...mine } = localState;
        const { state: rebased, conflicts } = rebaseClientState({ base, mine, theirs });
        if (conflicts.length) {
          this.lastRebaseFailure = 'conflict';
          this.state = localState;
          return false;
        }
        this.state = { ...rebased, documents: documents ?? localDocuments, communications: communications ?? localCommunications };
        this.revision = fresh.revision;
        this.persistedFingerprint = nextFingerprint;
        this.intimationsBaseline = nextFingerprint;
        return true;
      } catch {
        this.lastRebaseFailure = 'error';
        this.state = localState;
        return false;
      }
    } catch {
      this.lastRebaseFailure = 'network';
      return false;
    }
  },
  /**
   * `target` ({ type, id }) aponta o registro citado: é por ele que o servidor sabe se o evento é
   * particular. Sem ele, o servidor tenta reconhecer o registro pelo texto (`specs/audit-policy.md`).
   */
  audit(action, detail, target = null, actor = 'Advogado') {
    const link = target && typeof target === 'object' && target.type && target.id ? { entityType: String(target.type), entityId: String(target.id) } : {};
    const author = globalThis.KellerAuth?.currentUser?.displayName || (typeof target === 'string' ? target : actor);
    const entry = { id: uid('audit'), at: new Date().toISOString(), action, detail, actor: author, ...link };
    this.state.audit.unshift(entry);
    this.state.audit = this.state.audit.slice(0, AUDIT_RETENTION);
    this.save();
    return entry;
  },
  clearSession({ scrub = true } = {}) {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.revision = null;
    this.stateStatus = null;
    this.recoveryDetails = null;
    this.serverMeta = null;
    this.persistedFingerprint = null;
    this.unsavedCheck = null;
    this.lastFlush = null;
    this.lastRebaseFailure = null;
    this.canonicalRefreshPending = false;
    this.canonicalRefreshSourceRevision = null;
    if (scrub) {
      this.state = deepClone(sampleState);
      for (const key of ['intimations', 'tasks', 'processes', 'agenda', 'audit', 'contacts', 'leads', 'officeExpenses', 'financialEntries', 'officeRecurringExpenses', 'calculations']) {
        this.state[key] = [];
      }
      this.state.settings.demoMode = false;
      this.ensureShape();
    }
  },
  upsert(collection, record, externalKey = 'id') {
    if (!Array.isArray(this.state[collection])) this.state[collection] = [];
    const extVal = record?.[externalKey];
    const hasExternal = extVal !== undefined && extVal !== null && String(extVal).trim() !== '';
    const sameKey = item => item?.[externalKey] === extVal;
    // Dados antigos podem ter o mesmo identificador no escritório e no particular: vale o do mesmo acervo.
    let index = hasExternal
      ? this.state[collection].findIndex(item => sameKey(item) && collectionKey(item) === collectionKey(record))
      : -1;
    if (hasExternal && index < 0) index = this.state[collection].findIndex(sameKey);
    if (index < 0 && externalKey !== 'id') {
      const idVal = record?.id;
      const hasId = idVal !== undefined && idVal !== null && String(idVal).trim() !== '';
      if (hasId) index = this.state[collection].findIndex(item => item?.id === idVal);
    }
    if (index >= 0) this.state[collection][index] = { ...this.state[collection][index], ...record };
    else this.state[collection].unshift(record);
    this.save();
    return record;
  }
};

function persistenceFailureDetail(status, backendMessage) {
  const safeBackendMessage = String(backendMessage || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 180);
  const numericStatus = Number.isInteger(Number(status)) && Number(status) > 0 ? Number(status) : null;
  let reason;
  if (numericStatus === 400) reason = safeBackendMessage || 'o estado é incompatível com a versão atual.';
  else if (numericStatus === 401) reason = 'a sessão expirou. Entre novamente antes de salvar.';
  else if (numericStatus === 403) reason = 'a sessão atual não tem permissão para gravar.';
  else if (numericStatus === 413) reason = 'os dados desta tela passaram do limite de 16 MB por gravação. Suas alterações continuam aqui, mas ainda não foram salvas. Avise quem administra o escritório.';
  else if (numericStatus === 423) reason = 'o sistema está em modo de recuperação e bloqueou a gravação.';
  else if (numericStatus && numericStatus >= 500) reason = 'o servidor não conseguiu concluir a gravação.';
  else if (numericStatus) reason = safeBackendMessage || `o servidor recusou a gravação (HTTP ${numericStatus}).`;
  else reason = 'falha de conexão com o servidor.';
  return {
    message: `Não foi possível salvar: ${reason}`,
    status: numericStatus,
    reason
  };
}
