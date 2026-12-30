/**
 * Rodada 40B — dados derivados e diagnóstico.
 * R40A-P2-07 (recriação sem perda), R40A-P2-08 (recuperação, tamanho e aviso de 80%),
 * R40A-P3-01 (data da última cópia), R40A-P3-05 (chaves reais) e R40A-P3-08 (exportação sem sair da tela).
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createSystemAdminFeature } from '../js/features/system-admin.js';
import { rebuildRuntime, runtimeFromAcervo } from '../lib/runtime-rebuild.mjs';
import { acervoDiagnostic, aiProviderDiagnostic, backupsDiagnostic } from '../lib/system-diagnostic.mjs';
import { postJson } from './helpers.mjs';
import { office, PASSWORD } from './r39-office.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const TOKEN = 'token-coletor-sintetico-r40b';
const CNJ = '5000001-02.2026.8.21.0001';
const collected = {
  intimations: [{ id: 'pub-r40b', externalId: 'djen:r40b', source: 'DJEN', title: 'Publicação só no runtime', process: CNJ, publishedAt: '2026-12-01', text: 'Texto sintético.' }],
  processes: [{ id: 'proc-r40b', number: CNJ, client: 'Cliente Teste', source: 'DATAJUD' }],
  contacts: [{ id: 'contato-r40b', name: 'Contato Teste Coletado', type: 'pf' }],
  events: [{ id: 'evento-r40b', title: 'Audiência sintética', start: '2026-12-30T10:00:00-03:00' }],
  tasks: [{ id: 'tarefa-r40b', title: 'Tarefa coletada sintética' }]
};

test('R40A-P2-07: recriar os dados derivados guarda no acervo o que só estava neles, nas duas rotas', async () => {
  const context = await office({ env: { COLLECTOR_INGEST_TOKEN: TOKEN } });
  try {
    for (const [route, suffix] of [['/api/system/rebuild-runtime', 'a'], ['/api/admin/actions/rebuild-runtime', 'b']]) {
      const batch = Object.fromEntries(Object.entries(collected).map(([kind, records]) => [kind, records.map(record => ({
        ...record, id: `${record.id}-${suffix}`,
        ...(record.externalId ? { externalId: `${record.externalId}-${suffix}` } : {}),
        ...(record.number ? { number: record.number.replace('5000001', suffix === 'a' ? '5000001' : '5000002') } : {}),
        ...(record.text ? { title: `Publicação ${suffix}`, text: `Texto sintético da publicação ${suffix}.`, process: '', publishedAt: suffix === 'a' ? '2026-12-01' : '2026-12-08' } : {}),
        ...(record.name ? { name: `${record.name} ${suffix}` } : {})
      }))]));
      let res = await postJson(context.url('/api/ingest'), batch, { Authorization: `Bearer ${TOKEN}` });
      assert.equal(res.status, 200, await res.clone().text());
      const before = (await context.state()).state;
      assert.ok(!before.processes.some(item => item.id === `proc-r40b-${suffix}`), 'antes, a coleta está só no runtime');

      res = await context.post(route, {});
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.consolidated, 3, body.message);
      assert.match(body.message, /3 registros coletados que ainda não estavam no acervo foram guardados/);

      const { state } = await context.state();
      for (const [kind, id] of [['processes', 'proc'], ['intimations', 'pub'], ['contacts', 'contato']]) {
        assert.equal(state[kind].filter(item => item.id === `${id}-r40b-${suffix}`).length, 1, `${route} ${kind}`);
      }
      const runtime = await (await context.get('/api/events')).json();
      for (const [kind, id] of [['events', 'evento'], ['tasks', 'tarefa'], ['processes', 'proc'], ['intimations', 'pub'], ['contacts', 'contato']]) {
        assert.equal(runtime[kind].filter(item => item.id === `${id}-r40b-${suffix}`).length, 1, `${route} runtime.${kind}`);
      }
      assert.ok(state.audit.some(entry => /derivados recriados|ADMIN_REBUILD_RUNTIME/.test(entry.action) && entry.detail.includes('foram guardados')), `auditoria: ${route}`);

      const again = await (await context.post(route, {})).json();
      assert.equal(again.consolidated, 0);
      assert.match(again.message, /Nenhum registro foi perdido/);
    }
  } finally {
    await context.end();
  }
});

test('R40A-P2-07: acervo em recuperação e coleta em andamento recusam a recriação sem tocar nos dados', async () => {
  const runtime = { processes: [{ id: 'p' }], intimations: [], contacts: [], events: [{ id: 'e' }] };
  let written = 0;
  const deps = {
    readRuntime: async () => structuredClone(runtime),
    mutateRuntime: async mutator => { const next = await mutator(runtime); if (next !== runtime) written += 1; },
    consolidate: async () => {},
    withoutSuppressed: list => list
  };
  await assert.rejects(rebuildRuntime({ ...deps, readEnvelope: async () => ({ state: null, status: 'RECOVERY_REQUIRED' }) }), error => error.statusCode === 423 && /Nada foi alterado/.test(error.message));
  const readEnvelope = async () => ({ state: { processes: [] } });
  await assert.rejects(rebuildRuntime({ ...deps, readEnvelope, consolidate: async () => { throw new Error('disco cheio'); } }), /disco cheio/);
  let changes = 0;
  await assert.rejects(rebuildRuntime({ ...deps, readEnvelope, mutateRuntime: async mutator => { await mutator({ ...runtime, contacts: [{ id: `c${changes += 1}` }] }); } }), error => error.statusCode === 409);
  assert.equal(changes, 3);
  assert.equal(written, 0);
  assert.equal((await rebuildRuntime({ ...deps, readEnvelope: async () => ({ state: null }) })).kept, 1);
  assert.equal(written, 0, 'sem acervo, o runtime fica como está');

  const next = runtimeFromAcervo(
    { processes: [{ id: 'novo', number: CNJ, title: 'do acervo' }, { id: 'lixo', deletedAt: 'x' }], intimations: [{ id: 'alias', mergedInto: 'z' }] },
    { processes: [{ id: 'antigo', number: CNJ.replace(/\D/g, '') }, { id: 'lixo' }, { id: 'so-runtime' }], intimations: [{ id: 'alias' }], events: [{ id: 'e' }], updatedAt: 'u' }
  );
  assert.deepEqual(next.processes.map(item => item.id), ['so-runtime', 'novo'], 'o acervo prevalece e o que foi excluído não volta');
  assert.deepEqual([next.intimations, next.events, next.updatedAt], [[], [{ id: 'e' }], 'u']);
});

test('R40A-P2-08: o tamanho é o do acervo inteiro para qualquer perfil, sem mostrar o que é particular', async () => {
  const { context, people } = await officeWithMembers(['gestor']);
  try {
    const { titular, gestor } = people;
    await gestor.save(state => ({
      ...state,
      processes: Array.from({ length: 60 }, (_, index) => ({
        id: `part-${index}`, number: CNJ.replace('5000001', String(5000100 + index)), client: 'SENTINELA-PARTICULAR', scope: 'private', privateOwnerUserId: gestor.id, notes: 'x'.repeat(1000)
      }))
    }));
    const storage = async person => (await person.json('/api/system/diagnostic')).diagnostic.storage;
    const [own, other] = [await storage(gestor), await storage(titular)];
    assert.ok(own.stateBytes > 60_000, JSON.stringify(own));
    assert.equal(other.stateBytes, own.stateBytes, 'quem não vê o registro recebe o mesmo tamanho');
    assert.deepEqual([own.records.processes, other.records.processes], [60, 0]);
    assert.deepEqual([other.status, other.available, other.recovery, other.nearLimit], ['READY', true, null, false]);
    const exported = await (await titular.get('/api/system/diagnostic/export')).text();
    assert.ok(!exported.includes('SENTINELA') && !exported.includes('.8.21.0001'));
  } finally {
    await context.end?.();
    await context.stop?.();
  }
});

test('R40A-P2-08, R40A-P3-01 e R40A-P3-05: acervo cortado aparece como recuperação; cópias e chaves são as reais', async () => {
  const context = await office({ env: { GEMINI_API_KEY: '' } });
  try {
    const { backupData } = await context.backup();
    assert.ok(backupData);
    const backups = path.join(context.dataDirectory, 'backups');
    const migrations = path.join(context.dataDirectory, 'migrations', 'pre-migration');
    await mkdir(backups, { recursive: true });
    await mkdir(migrations, { recursive: true });
    // O nome "safety..." vem depois de "atrium..." na ordem alfabética, mas é mais antigo.
    await writeFile(path.join(backups, 'safety-snapshot-pre-restore-2020-01-01T00-00-00-000Z.atrium-backup'), '{}');
    await writeFile(path.join(migrations, 'pre-migration-2099-01-02T03-04-05-006Z.atrium-backup'), '{}');
    await writeFile(path.join(backups, 'anotacoes.json'), '{}');
    let { diagnostic } = await (await context.get('/api/system/diagnostic')).json();
    assert.equal(diagnostic.backups.lastBackupDate, '2099-01-02T03:04:05.006Z');
    assert.equal(diagnostic.backups.totalBackups, (await backupsDiagnostic(context.dataDirectory)).totalBackups);
    assert.ok(diagnostic.backups.totalBackups >= 2);

    const admin = await (await context.get('/api/admin/diagnostic')).json();
    assert.deepEqual(admin.securityStats.secretsStatus, {
      authEncryptionKey: 'configured', authSessionSecret: 'configured', aiProvider: { status: 'nao_configurado', provider: null, description: 'Não configurado' }
    });
    assert.doesNotMatch(JSON.stringify(admin), /appSecret|gemini/i);

    await context.stop();
    const full = await readFile(context.stateFile, 'utf8');
    await writeFile(context.stateFile, full.slice(0, Math.floor(full.length / 2)));
    await context.start();
    await context.login();
    ({ diagnostic } = await (await context.get('/api/system/diagnostic')).json());
    assert.equal(diagnostic.storage.status, 'RECOVERY_REQUIRED');
    assert.equal(diagnostic.storage.available, false);
    assert.equal(diagnostic.storage.recovery.reason, 'ARQUIVO_JSON_CORROMPIDO');
    assert.match(diagnostic.storage.recovery.file, /^app-state-corrupt-/);
    assert.match(diagnostic.storage.recovery.message, /Restaure uma cópia de segurança/);
    assert.deepEqual([...new Set(Object.values(diagnostic.storage.records))], [null], 'contagem indisponível não é zero');
    assert.equal(diagnostic.storage.stateBytes, null);
    const exported = await (await context.get('/api/system/diagnostic/export')).json();
    assert.deepEqual(exported.storage.recovery, diagnostic.storage.recovery);
    assert.ok(!JSON.stringify(exported).includes(context.dataDirectory));
    const refused = await context.post('/api/system/rebuild-runtime', { password: PASSWORD });
    assert.equal(refused.status, 423);
  } finally {
    await context.end();
  }
});

test('R40A-P2-08 e R40A-P3-05: aviso a partir de 80% e provedor de IA em uso', () => {
  const state = { processes: [{ id: 'a', notes: 'x'.repeat(800) }] };
  const size = Buffer.byteLength(JSON.stringify(state));
  const at = limitBytes => acervoDiagnostic({ envelope: { state, revision: 'r' }, visibleState: {}, sizeBytes: 10, limitBytes });
  assert.deepEqual([at(size * 2).nearLimit, at(size * 2).sizeWarning], [false, undefined]);
  assert.equal(at(Math.floor(size / 0.8)).nearLimit, true, 'a medida é do acervo inteiro, mesmo com a visão vazia');
  assert.match(at(Math.floor(size / 0.8)).sizeWarning, /acervo ocupa/);
  assert.equal(acervoDiagnostic({ envelope: { state: null, status: 'UNREADABLE' }, limitBytes: 10 }).recovery.reason, 'UNREADABLE');
  assert.equal(acervoDiagnostic({ envelope: { state: null }, health: { status: 'NEW_INSTALL' }, limitBytes: 10 }).records.processes, 0, 'instalação nova tem zero de verdade');
  assert.deepEqual(aiProviderDiagnostic({ id: 'openai', apiKey: 'chave-sintetica', definition: { label: 'OpenAI' } }), { status: 'configurado', provider: 'OpenAI', description: 'OpenAI configurado' });
});

function systemAdmin(mode, responses) {
  const elements = {};
  const documentRef = {
    documentElement: { dataset: mode === 'v2' ? { ui: 'v2' } : {} },
    getElementById: id => (elements[id] ||= { innerHTML: '', disabled: false, addEventListener() {} }),
    createElement: () => (elements.anchor = { click() { this.clicked = true; } })
  };
  const windowRef = { location: { href: 'inicial' }, URL: { createObjectURL: () => 'blob:r40b', revokeObjectURL() {} } };
  const toasts = [];
  const feature = createSystemAdminFeature({
    store: { serverMeta: {}, stateStatus: 'READY' }, documentRef, windowRef,
    secureFetch: async () => new Response('{}'), fetchFn: async route => { const answer = responses[route]; if (answer instanceof Error) throw answer; return answer; },
    showToast: (message, type) => toasts.push({ message, type })
  });
  return { feature, elements, windowRef, toasts };
}

const diagnosticWith = storage => ({
  app: { name: 'ATRIUM', version: '1', uptimeSeconds: 60, nodeVersion: 'v24', platform: 'linux', arch: 'x64' },
  storage: { type: 'Estado', sizeBytes: 2048, records: { contacts: 1, processes: 2, tasks: 3, intimations: 4 }, ...storage },
  security: { encryption: 'AES', twoFactor: 'TOTP', totalUsers: 1 },
  integrations: { djen: { status: 'consulta_sob_demanda', description: 'DJEN' }, datajud: {}, collector: {}, ai: { status: 'configurado', provider: 'OpenAI' } },
  runtime: { status: 'READY' }
});

test('R40A-P2-08: a tela mostra o aviso de 80% e a recuperação, sem contagem zerada, nas duas interfaces', () => {
  for (const mode of ['v1', 'v2']) {
    const { feature } = systemAdmin(mode, {});
    const normal = feature.diagnosticHtml(diagnosticWith({}));
    assert.doesNotMatch(normal, /Indisponível|role="status"/);
    assert.match(normal, /OpenAI/);
    const near = feature.diagnosticHtml(diagnosticWith({ nearLimit: true, sizeWarning: 'O acervo ocupa 52 MB dos 64 MB <b>' }));
    assert.match(near, /role="status"[^>]*>O acervo ocupa 52 MB dos 64 MB &lt;b&gt;/);
    assert.match(near, /Atenção|Requer atenção/);
    const broken = feature.diagnosticHtml(diagnosticWith({ sizeBytes: null, recovery: { message: 'O acervo não pôde ser aberto.' }, records: { contacts: null, processes: null, tasks: null, intimations: null } }));
    assert.equal(broken.match(/Indisponível/g).length, 5);
    assert.match(broken, /O acervo não pôde ser aberto\./);
  }
});

test('R40A-P3-08: a exportação baixa o arquivo ou mostra o erro, sem trocar de página', async () => {
  const route = '/api/system/diagnostic/export';
  const ok = systemAdmin('v2', { [route]: new Response('{}', { headers: { 'content-disposition': 'attachment; filename="atrium-diagnostic-2026-12-25.json"' } }) });
  assert.equal(await ok.feature.exportDiagnostic(), true);
  assert.deepEqual([ok.elements.anchor.download, ok.elements.anchor.clicked], ['atrium-diagnostic-2026-12-25.json', true]);
  for (const answer of [new Response('{"message":"Seu perfil não tem permissão."}', { status: 403 }), new Error('Falha de rede')]) {
    const failed = systemAdmin('v2', { [route]: answer });
    assert.equal(await failed.feature.exportDiagnostic(), false);
    assert.match(failed.toasts[0].message, /^Não foi possível exportar o diagnóstico\. (?:Seu perfil não tem permissão\.|Falha de rede)$/);
    assert.equal(failed.toasts[0].type, 'error');
    assert.equal(failed.elements.anchor, undefined);
    assert.equal(failed.windowRef.location.href, 'inicial');
    assert.equal(failed.elements.btnExportDiagnosticJson.disabled, false);
  }
});
