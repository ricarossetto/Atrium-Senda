/**
 * Rodada 64B — R64A-P4-01: o diretório de Configurações > Escritório precisa
 * sinalizar membros inativos ("Suspenso") nos dois ramos (com e sem permissão
 * de gestão), com contagem coerente e sem controles de membro ativo para o
 * desligado. 100% Node, render unitário com dados sintéticos.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createConfigurationFeature } from '../js/features/configuration.js';

const MEMBERS = [
  { id: 'usr-ativa-1', username: 'ativa.um', displayName: 'Advogada Teste Ativa Um', email: 'ativa.um@example.test', status: 'active', memberKind: 'lawyer', officeRoleId: 'associate', teamIds: [] },
  { id: 'usr-ativa-2', username: 'ativa.dois', displayName: 'Advogado Teste Ativo Dois', email: 'ativo.dois@example.test', status: 'active', memberKind: 'lawyer', officeRoleId: 'office_manager', teamIds: [] },
  { id: 'usr-suspensa', username: 'suspensa', displayName: 'Advogada Teste Suspensa', email: 'suspensa@example.test', status: 'inactive', memberKind: 'lawyer', officeRoleId: 'associate', teamIds: [] }
];

const jsonResponse = body => ({ ok: true, json: async () => body });

async function renderOffice({ permissions, members = MEMBERS }) {
  const documentRef = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    defaultView: { confirm: () => true, AtriumAuth: { currentWorkspace: { plan: 'pro' } } }
  };
  const secureFetch = async url => {
    if (url === '/api/office') {
      return jsonResponse({
        profile: { roles: [], memberKinds: [], permissions, accessMode: 'shadow', privateMonitoring: 'allowed' },
        members,
        teams: [],
        currentRole: 'master_admin',
        permissions
      });
    }
    if (url === '/api/office/roles') return jsonResponse({ roles: [], permissions: [], factoryRoleIds: [] });
    if (url.startsWith('/api/office/access-audit')) return jsonResponse({ events: [], total: 0, page: 1, totalPages: 1 });
    if (url === '/api/office/hygiene') return jsonResponse({ orphanTeamAssignments: [] });
    if (url === '/api/office/finance/portfolio') return jsonResponse({ rows: [], totals: { processes: 0, fees: 0, requisitions: 0 } });
    return { ok: false, json: async () => ({}) };
  };
  const feature = createConfigurationFeature({
    documentRef,
    store: { state: { configuration: {}, settings: {}, processes: [], tasks: [] } },
    secureFetch,
    escapeHtml: value => String(value ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])),
    normalizeText: value => String(value ?? '').toLowerCase()
  });
  await feature.loadOfficeData(true);
  return feature.officeShell();
}

function memberSlice(html, id) {
  const marker = `data-office-member-id="${id}"`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `membro ${id} precisa ser renderizado`);
  const next = html.indexOf('data-office-member-id="', start + marker.length);
  const end = next === -1 ? html.indexOf('<h4 class="office-subtitle">', start) : next;
  assert.ok(end > start, `recorte do membro ${id} precisa ter fim`);
  return html.slice(start, end);
}

test('R64A-P4-01: ramo gestor mostra chip Suspenso, contagem coerente e oculta controles do inativo', async () => {
  const html = await renderOffice({ permissions: ['office.manage', 'members.manage', 'teams.manage'] });
  assert.match(html, /status-chip connected">3 pessoas · 1 suspensa<\/span>/,
    'contagem do cartão deve separar as pessoas suspensas');

  const inactive = memberSlice(html, 'usr-suspensa');
  assert.match(inactive, /configuration-user-status status-inactive[^>]*>Suspenso</,
    'membro inativo precisa exibir chip Suspenso também no ramo gestor');
  assert.doesNotMatch(inactive, /data-office-member-save=/, 'membro inativo não pode oferecer Salvar');
  assert.doesNotMatch(inactive, /data-office-member-offboard=/, 'membro inativo não pode oferecer Desligar');
  assert.doesNotMatch(inactive, /data-office-member-kind=|data-office-member-role=/,
    'membro inativo não pode exibir seletores de membro ativo');

  const active = memberSlice(html, 'usr-ativa-1');
  assert.match(active, /configuration-user-status status-active[^>]*>Ativo</, 'membro ativo mantém chip Ativo');
  assert.match(active, /data-office-member-save="usr-ativa-1"/, 'membro ativo continua editável pelo gestor');
  assert.match(active, /data-office-member-offboard="usr-ativa-1"/, 'membro ativo continua podendo ser desligado');
});

test('R64A-P4-01: ramo sem gestão sinaliza Suspenso e contagem coerente sem controles', async () => {
  const html = await renderOffice({ permissions: [] });
  assert.match(html, /status-chip connected">3 pessoas · 1 suspensa<\/span>/);
  const inactive = memberSlice(html, 'usr-suspensa');
  assert.match(inactive, /configuration-user-status status-inactive[^>]*>Suspenso</);
  assert.doesNotMatch(inactive, /data-office-member-save=|data-office-member-offboard=/);
  const active = memberSlice(html, 'usr-ativa-1');
  assert.match(active, /configuration-user-status status-active[^>]*>Ativo</);
  assert.doesNotMatch(active, /data-office-member-save=|data-office-member-offboard=/,
    'sem permissão de gestão nenhum membro exibe controles');
});

test('R64A-P4-01: sem suspensos a contagem usa singular/plural sem sufixo', async () => {
  const single = await renderOffice({ permissions: ['office.manage'], members: [MEMBERS[0]] });
  assert.match(single, /status-chip connected">1 pessoa<\/span>/);
  assert.doesNotMatch(single, /suspens/);
});
