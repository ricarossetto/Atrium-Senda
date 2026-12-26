/** Escritório da rodada 40E: DJEN e DataJud sintéticos, e a tela de processos gravando pelas rotas. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { applyClientReconciliation } from '../js/core/client-reconciliation.js';
import { createProcessesFeature } from '../js/features/processes.js';
import { postJson } from './helpers.mjs';
import { officeWithMembers, offlineEnv } from './r40b-office.mjs';
import { baseState, PASSWORD } from './r39-office.mjs';

export const TOKEN = 'token-coletor-sintetico-r40e';
export const KEY = 'processDiscoverySuppressions';
export const digits = value => String(value || '').replace(/\D/g, '');
export const OFFICE_TERM = { id: 'termo-escritorio', type: 'oab', name: 'Advogada Teste', registration: 'OAB/RS 111222', oabNumber: '111222', oabUf: 'RS', active: true, scope: 'office' };
export const privateTerm = (owner, number = '777888') => ({ id: `termo-particular-${number}`, type: 'oab', name: 'Advogada Particular', registration: `OAB/SP ${number}`, oabNumber: number, oabUf: 'SP', active: true, scope: 'private', privateOwnerUserId: owner });

const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
export const djenItem = (id, cnj, { oab = '777888', uf = 'SP', nome = 'Advogada Particular' } = {}) => ({
  id, numeroprocessocommascara: cnj, data_disponibilizacao: day, siglaTribunal: 'TJRS', nomeOrgao: 'Vara Teste', tipoComunicacao: 'Intimação', nomeClasse: 'Procedimento comum',
  texto: `Texto sintético da comunicação ${id}.`, destinatarios: [{ nome: `Parte Teste ${id}`, polo: 'A' }], destinatarioadvogados: [{ advogado: { nome, numero_oab: oab, uf_oab: uf } }]
});
/** Registro do DataJud com um andamento de `hours` horas atrás. */
export const datajudRecord = (hours = 5, nome = 'Juntada de petição sintética') => {
  const at = new Date(Date.now() - hours * 3_600_000).toISOString();
  return { tribunal: 'TJRS', grau: 'G1', nivelSigilo: 0, classe: { codigo: 7, nome: 'Procedimento Comum Cível' }, orgaoJulgador: { codigo: 1, nome: 'Vara Teste' }, dataHoraUltimaAtualizacao: at, movimentos: [{ codigo: 85, nome, dataHora: at }] };
};

/** `djen(respostas)` e `datajud(respostas)` trocam o que as fontes devolvem; `sync(pessoa)` devolve a resposta da rota. */
export async function officeWithSources(names, { env = {} } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r40e-fontes-'));
  const files = { djen: path.join(directory, 'djen.json'), datajud: path.join(directory, 'datajud.json') };
  for (const file of Object.values(files)) await writeFile(file, '{}');
  const { context, people } = await officeWithMembers(names, {
    env: offlineEnv({
      NODE_OPTIONS: `--import=${new URL('./r40e-offline.mjs', import.meta.url).href}`, R40D_DJEN_FILE: files.djen, R40E_DATAJUD_FILE: files.datajud,
      KELLER_SKIP_COLLECTOR_ENV: 'false', COLLECTOR_INGEST_TOKEN: TOKEN, ATRIUM_SENDA_UNLOCK_PRO_DEV: '1', ...env
    })
  });
  const sync = async (person = people.titular) => {
    const res = await person.post('/api/sync', {});
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body).slice(0, 300));
    return body;
  };
  const ingest = async body => {
    const res = await fetch(context.url('/api/ingest'), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).imported;
  };
  /** Outro escritório na mesma instalação, com a mesma forma de `people.titular`. */
  const secondOffice = async () => {
    let res = await postJson(context.url('/api/auth/workspaces/register'), { username: 'titular.r40e', displayName: 'Advogado Teste Dois', email: 'titular.r40e@example.test', workspaceName: 'Escritório Teste Dois', password: PASSWORD });
    const pending = await res.json();
    assert.equal(res.status, 200, JSON.stringify(pending));
    res = await postJson(context.url('/api/auth/workspaces/register/verify'), { setupToken: pending.setupToken, skipMfa: true });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    const headers = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': body.csrfToken };
    const person = {
      name: 'outro escritório', id: body.user.id, headers,
      get: route => fetch(context.url(route), { headers }),
      post: (route, value = {}) => postJson(context.url(route), value, headers),
      state: async () => (await person.get('/api/state')).json(),
      async save(edit) {
        const { state, revision } = await person.state();
        const current = state || baseState();
        const saved = await person.post('/api/state', { state: edit(current) || current, revision: revision ?? null });
        assert.equal(saved.status, 200, await saved.clone().text());
        return saved.json();
      }
    };
    return person;
  };
  return {
    context, people, sync, ingest, secondOffice,
    djen: value => writeFile(files.djen, JSON.stringify(value)), datajud: value => writeFile(files.datajud, JSON.stringify(value)),
    end: async () => { await context.end(); await rm(directory, { recursive: true, force: true }); }
  };
}

/** A tela de verdade, com o Store trocado por um que grava pela rota e, como o real, não recarrega o que enviou. */
export async function screenOf(person) {
  const loaded = await person.state();
  const toasts = [];
  const store = {
    state: loaded.state, revision: loaded.revision, lastFlush: null,
    audit(action, detail, target) { this.state.audit.unshift({ id: `tela-${person.name}-${this.state.audit.length}`, at: new Date().toISOString(), action, detail, ...(target ? { entityType: target.type, entityId: target.id } : {}) }); },
    save() {},
    async flush() {
      const res = await person.post('/api/state', { state: this.state, revision: this.revision });
      const body = await res.json();
      this.revision = body.revision || this.revision;
      this.lastFlush = { discardedCollections: body.discardedCollections || [] };
      if (this.lastFlush.discardedCollections.length) for (const name of this.lastFlush.discardedCollections) this.state[name] = (await person.state()).state[name];
      return res.ok;
    }
  };
  const feature = createProcessesFeature({
    store, documentRef: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, documentElement: { dataset: { ui: 'v2' } } }, normalizeText: value => String(value || '').toLowerCase(), escapeHtml: String, formatDate: String, formatMinutes: String, totalTimeMinutes: () => 0, sortRecords: records => records,
    updateTableSortHeaders: () => {}, openModal: () => {}, showToast: (text, kind) => toasts.push([kind, text]), secureFetch: async () => ({ json: async () => ({}) }), getLinkedTasks: () => [], getLinkedIntimations: () => [],
    isTerminalStatus: () => false, exportJson: () => {}, confirmProcessDeletion: number => number, requestProcessReenable: () => ''
  });
  feature.render = () => [];
  /** O que `js/portal.js` faz com a resposta de `/api/sync`: junta as coleções na aba e grava. */
  const applySync = async data => {
    for (const task of data.tasks || []) {
      const index = store.state.tasks.findIndex(item => (item.externalId || item.id) === (task.externalId || task.id));
      if (index >= 0) store.state.tasks[index] = { ...store.state.tasks[index], ...task }; else store.state.tasks.unshift(task);
    }
    for (const process of data.processes || []) feature.upsertExternalProcess(process);
    applyClientReconciliation(store.state, data.clientLinks || []);
    // A resposta traz a revisão gravada do acervo no campo terminado em `Revision`.
    const saved = Object.entries(data).find(([key, value]) => key.endsWith('Revision') && value);
    if (saved) store.revision = saved[1];
    assert.equal(await store.flush(), true);
  };
  const remove = async (cnj, scope = 'office') => {
    const item = store.state.processes.find(record => digits(record.number) === digits(cnj) && (record.scope === 'private') === (scope === 'private'));
    assert.ok(item, `${person.name} vê o processo ${scope}`);
    assert.equal(await feature.deleteProcess(item), true, JSON.stringify(toasts));
  };
  return { store, feature, toasts, applySync, remove };
}
