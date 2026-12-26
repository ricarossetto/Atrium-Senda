/** Coletas sintéticas do eproc, do PJe e do DataJud sobre o mesmo processo, para as suítes da rodada 40I. Sem rede. */
import { collectDatajud } from '../collector/adapters/datajud.mjs';
import { reconcileEprocSourceItems } from '../lib/judicial/eproc-a1-downloader.mjs';
import { mergePjeInventoryIntoState } from '../lib/judicial/pje/sync/ingest-inventory.mjs';

export const CNJ = '5006666-12.2099.8.21.0001';
export const PORTAL = 'tjrs-eproc-1g';
const panelItem = { itemType: 'open_deadline', processNumber: CNJ, event: 'Intimação', subject: 'Contestação', sentAt: '01/12/2099', deadlineAt: '10/12/2099', sourceText: 'Texto sintético' };
const inventory = {
  portalId: 'tjmt-pje-1g', portalName: 'PJe TJMT', collectedAt: '2099-12-02T10:00:00.000Z', acervo: { state: 'loaded', processes: [{ processNumber: CNJ, court: 'Vara Teste', summary: 'Conclusos', lastDate: '01/12/2099' }] },
  expedientes: { state: 'loaded', situations: [], processes: [], expedientes: [{ expedienteIdentity: 'id:900000001', processNumber: CNJ, summary: 'Intimação para contestar', lastDate: '01/12/2099', situation: 'Pendentes', prazoFinal: '10/12/2099' }] }
};

/** Cada coleta recebe o acervo e a rodada, para o DataJud ter sempre um andamento novo. */
export const COLLECTORS = {
  eproc: async (state, round = 0) => { reconcileEprocSourceItems(state, { portalId: PORTAL, portalLabel: 'TJRS 1G', openDeadlines: [panelItem], collectedAt: `2099-12-0${round + 2}T10:00:00.000Z`, collectionStatus: { open_deadline: { collected: true } } }); return state; },
  pje: async (state, round = 0) => mergePjeInventoryIntoState(state, inventory, { now: `2099-12-0${round + 2}T10:00:00.000Z`, workspaceId: 'ws-teste' }).state,
  datajud: async (state, round = 0) => {
    const at = new Date(Date.now() - (8 - round) * 3_600_000).toISOString();
    const record = { numeroProcesso: CNJ.replace(/\D/g, ''), tribunal: 'TJRS', grau: 'G1', nivelSigilo: 0, classe: { codigo: 7, nome: 'Procedimento Comum Cível' }, orgaoJulgador: { codigo: 1, nome: 'Vara Teste' }, dataHoraUltimaAtualizacao: at, movimentos: [{ codigo: 85, nome: `Juntada sintética ${round}`, dataHora: at }] };
    await collectDatajud({ id: 'datajud-cnj', name: 'DataJud / CNJ', movementLookbackDays: 7, requestSpacingMs: 0, autoRefreshKey: false }, { monitoredTerms: [] }, state, {
      processNumbers: [CNJ], sleep: async () => {}, fetchImpl: async () => new Response(JSON.stringify({ hits: { hits: [{ _source: record }] } }), { status: 200 })
    });
    return state;
  }
};

export async function collectTimes(name, state, times = 3, each = () => {}) {
  for (let round = 0; round < times; round += 1) { state = await COLLECTORS[name](state, round); each(state, round); }
  return state;
}

/**
 * O que a tela da versão 6b2fa52 fazia ao carregar (`ensureShape`): tarefa e publicação sem cliente recebiam o do
 * primeiro processo da lista com o número, mesmo particular. O compromisso recebia o cliente ao salvar o processo.
 */
export function loadWithOldScreen(state) {
  const digits = value => String(value || '').replace(/\D/g, '');
  for (const record of [...state.tasks, ...state.intimations, ...state.agenda]) {
    if (record.client) continue;
    const process = state.processes.find(item => digits(item.number) === digits(record.process) || item.id === record.processId);
    if (process?.client) Object.assign(record, { client: process.client, processId: record.processId || process.id });
  }
  return state;
}
