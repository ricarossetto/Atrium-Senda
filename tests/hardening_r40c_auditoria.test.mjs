/**
 * Rodada 40C — sigilo da auditoria: REV40B-BLK-01, REV40B-OBS-02 e REV40B-OBS-07.
 *
 * O caso é o do uso normal: a advogada monitora a própria OAB em particular, e a coleta traz
 * publicação de um processo que também é do escritório. Os eventos nascem nas rotas do servidor.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { applyAuditScopes, auditRecords, auditTarget, groupIdsByAuditScope, OFFICE_ACTIONS, RESTRICTED_AUDIT_DETAIL, visibleAuditEntries } from '../lib/office/audit-scope.mjs';
import { postJson } from './helpers.mjs';
import { baseState } from './r39-office.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const TOKEN = 'token-coletor-sintetico-r40c';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const PRIVATE_CNJ = '5007777-12.2099.8.21.0001';
/** Sem registro a informar: o processo já foi excluído, e a justificativa das citações é texto livre. */
const HIDDEN_ON_PURPOSE = new Set(['Descoberta processual reativada', 'Revisão de citações com override']);
/** Todo conteúdo particular leva esta marca; o CNJ do escritório não é segredo. */
const leaks = text => /SIGILOS|5007777|MOTIVO RESERVADO/.test(text);
const event = (id, action, detail, extra = {}) => ({ id, at: '2026-12-20T10:00:00.000Z', action, detail, actor: 'Alguém', ...extra });

const ROUTES = {
  estado: '/api/state', admin: '/api/admin/audit?limit=200', acessos: '/api/office/access-audit?pageSize=200', exportacao: '/api/audit/export',
  busca: '/api/search?q=SIGILOSA', motivo: '/api/search?q=RESERVADO', numero: '/api/search?q=5007777', painel: '/api/events'
};
async function everythingReadBy(person) {
  return Object.fromEntries(await Promise.all(Object.entries(ROUTES).map(async ([name, route]) => {
    const res = await person.get(route);
    // Na busca, o termo digitado volta na resposta: só os resultados contam.
    return [name, route.includes('/search') ? JSON.stringify((await res.json()).results || []) : await res.text()];
  })));
}

const publication = (id, process, title) => ({
  id, externalId: id, source: 'DJEN', title, process, publishedAt: '2026-12-10', text: `Texto sintético de ${id}, com conteúdo próprio.`, publicationLawyers: [{ name: 'Advogada Particular', oab: '777888', uf: 'SP' }]
});
const PUBLICATIONS = [
  publication('pub-escritorio-cnj', OFFICE_CNJ, 'Publicação SIGILOSA um'), publication('pub-descarte', OFFICE_CNJ, 'Publicação SIGILOSA dois'),
  publication('pub-providencia', OFFICE_CNJ, 'Publicação SIGILOSA três'), publication('pub-sugestao', OFFICE_CNJ, 'Publicação SIGILOSA quatro'),
  publication('pub-cnj-particular', PRIVATE_CNJ, 'Publicação SIGILOSA cinco'), publication('pub-sem-cnj', '', 'Publicação SIGILOSA seis')
];

/** Escritório com processo aberto, termo particular da gestora e publicações coletadas e gravadas no acervo. */
async function officeWithPrivatePublications(owner, others) {
  const { context, people } = await officeWithMembers([owner, ...others], { env: { COLLECTOR_INGEST_TOKEN: TOKEN } });
  const dona = people[owner];
  await people.titular.save(state => {
    state.processes = [{ id: 'proc-escritorio', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office' }];
    state.tasks = [{ id: 'tarefa-escritorio', title: 'Contestação aberta', processId: 'proc-escritorio', process: OFFICE_CNJ, status: 'triagem' }];
    state.configuration = { ...state.configuration, taskDefinitions: [{ id: 'td-1', name: 'TAREFA-SIGILOSA do catálogo', points: 1, status: 'ativo' }] };
  });
  await dona.save(state => { state.terms.push({ id: 'termo-particular', type: 'oab', name: 'Advogada Particular', registration: 'OAB/SP 777888', oabNumber: '777888', oabUf: 'SP', active: true, scope: 'private', privateOwnerUserId: dona.id }); });
  const res = await postJson(context.url('/api/ingest'), { intimations: PUBLICATIONS }, { Authorization: `Bearer ${TOKEN}` });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await people.titular.post('/api/system/rebuild-runtime', {})).status, 200);
  const stored = (await dona.state()).state.intimations;
  assert.deepEqual([stored.length, [...new Set(stored.map(item => item.scope))]], [PUBLICATIONS.length, ['private']], 'as publicações coletadas são particulares');
  // O nome do modelo é do catálogo do escritório: sai dele para não contar como vazamento.
  return { context, people, dona };
}

async function call(person, route, body, status = 200) {
  const { revision } = await person.state();
  const res = await person.post(route, { ...body, revision });
  const text = await res.text();
  assert.ok([status, 200, 201].includes(res.status), `${route}: ${res.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

test('REV40B-BLK-01: cada rota de publicação, tarefa e providência grava evento particular, com CNJ do escritório, com CNJ particular e sem CNJ', async () => {
  const { context, people, dona } = await officeWithPrivatePublications('gestor', ['operacoes', 'socio']);
  try {
    const { titular } = people;
    for (const [id, action, note] of [
      ['pub-descarte', 'discard', 'MOTIVO RESERVADO: cliente pediu sigilo'], ['pub-descarte', 'restore'], ['pub-descarte', 'start_review'],
      ['pub-descarte', 'mark_treated'], ['pub-descarte', 'reopen'], ['pub-sem-cnj', 'discard', 'MOTIVO RESERVADO sem processo'], ['pub-cnj-particular', 'discard', 'MOTIVO RESERVADO outro']
    ]) await call(dona, `/api/publications/${id}/treatment`, { action, ...(note ? { note } : {}) });

    // Tarefa criada a partir de publicação, e a da sugestão, criada e desfeita.
    await call(dona, '/api/publications/pub-escritorio-cnj/task', { task: { id: 'tarefa-publicacao', title: 'TAREFA-SIGILOSA da dona', process: OFFICE_CNJ } }, 201);
    const suggested = await call(dona, '/api/publications/pub-sugestao/task', { task: { id: 'tarefa-sugestao', title: 'TAREFA-SIGILOSA sugerida', process: OFFICE_CNJ, status: 'triagem', aiSuggestion: { id: 's1', action: 'sugerir', reason: 'teste', confidence: 0.9 } } }, 201);
    await call(dona, '/api/publications/pub-sugestao/task/undo', { taskId: suggested.task.id });

    // Conferência concluída ao criar a providência, e a providência desfeita.
    await dona.save(state => {
      state.tasks.push({ id: 'conferencia', title: 'Conferir prazo SIGILOSA', deadlineSource: 'eproc', sourceReportedDeadlineAt: '2099-01-15', intimationId: 'pub-providencia', sourceIntimationId: 'pub-providencia', process: OFFICE_CNJ, status: 'triagem', scope: 'private', privateOwnerUserId: dona.id });
    });
    const { state } = await dona.state();
    const definitionName = state.configuration.taskDefinitions[0].name;
    const created = await call(dona, '/api/tasks/from-publication', { publicationId: 'pub-providencia', action: 'manifestar', definitionName }, 201);
    await call(dona, '/api/tasks/from-publication/undo', { createdTaskId: created.task.id });

    await call(dona, '/api/publications/pub-escritorio-cnj/work-actions', { action: { type: 'note', id: 'nota-1', notes: 'Nota SIGILOSA' } }, 201);
    // Aba aberta na versão anterior, sem o registro, e outra com o registro do escritório no lugar do dela.
    await dona.save(next => {
      next.tasks.push({ id: 'tarefa-aba', title: 'TAREFA-SIGILOSA da aba', process: OFFICE_CNJ, status: 'triagem', scope: 'private', privateOwnerUserId: dona.id });
      next.audit.unshift(
        event('aba-1', 'Tarefa atribuída', `TAREFA-SIGILOSA da aba · ${OFFICE_CNJ} · 3 pontos`),
        event('aba-2', 'Tarefa atribuída', `TAREFA-SIGILOSA da aba · ${OFFICE_CNJ}`, { entityType: 'task', entityId: 'tarefa-escritorio', scope: 'office', relatedRecords: [], source: 'server' }),
        event('aba-3', 'Tarefa atribuída', `TAREFA-SIGILOSA que não foi gravada · ${OFFICE_CNJ}`, { scope: 'office', privateOwnerUserId: '', restrictedToUserId: titular.id }),
        event('aba-4', 'Ação que não existe', 'TAREFA-SIGILOSA da aba', { entityType: '__proto__', entityId: 'x' })
      );
    });

    const mine = new Map((await dona.state()).state.audit.map(entry => [entry.action, entry]));
    for (const action of [
      'Publicação descartada', 'Publicação restaurada', 'Análise de publicação iniciada', 'Publicação marcada como tratada', 'Publicação reaberta', 'Tarefa criada a partir de publicação',
      'Tarefa da sugestão desfeita', 'Tarefa de conferência concluída', 'Tarefa criada a partir da providência', 'Providência desfeita', 'Nota adicionada à publicação'
    ]) {
      assert.equal(mine.get(action)?.scope, 'private', `${action}: ${JSON.stringify(mine.get(action))}`);
      assert.equal(mine.get(action).privateOwnerUserId, dona.id, action);
      assert.equal('relatedRecords' in mine.get(action), false);
    }
    const ownText = await everythingReadBy(dona);
    for (const where of ['estado', 'admin', 'exportacao', 'busca', 'motivo']) assert.ok(leaks(ownText[where]), `a dona lê os próprios eventos em ${where}`);

    // Nada disso aparece para os colegas, nem depois que os registros saem do acervo.
    for (const moment of ['com os registros no acervo', 'depois de excluir as tarefas']) {
      for (const person of Object.values(people).filter(item => item !== dona)) {
        const read = await everythingReadBy(person);
        for (const [where, text] of Object.entries(read)) assert.equal(leaks(text.replaceAll(definitionName, '')), false, `${person.name} em ${where}, ${moment}`);
      }
      await dona.save(next => { next.tasks = next.tasks.filter(item => item.scope !== 'private'); });
    }
    const office = (await titular.state()).state.audit;
    assert.equal(office.some(entry => /^(?:Publicação|Providência|Tarefa d|Tarefa criada)/.test(entry.action)), false, 'evento de registro particular não aparece nem só com a ação');
    assert.equal(office.filter(entry => entry.action === 'Tarefa atribuída').every(entry => entry.detail === RESTRICTED_AUDIT_DETAIL), true);
  } finally {
    await context.end();
  }
});

test('REV40B-BLK-01: as mesmas rotas sobre publicação do escritório continuam legíveis para a equipe', async () => {
  const { context, people } = await officeWithMembers(['gestor']);
  try {
    const { titular, gestor } = people;
    await context.stop();
    await context.writeState(baseState({
      processes: [{ id: 'proc-escritorio', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office' }],
      intimations: [{ id: 'pub-aberta', title: 'Publicação aberta', process: OFFICE_CNJ, source: 'DJEN', publishedAt: '2026-12-10', treatmentStatus: 'untreated' }],
      audit: [
        event('v-1', 'Processo cadastrado', `${OFFICE_CNJ} · Cliente Aberto · exito`),
        event('v-2', 'Tarefa atribuída', `Título que saiu do acervo · ${OFFICE_CNJ}`),
        event('v-3', 'Ação criada depois', 'texto qualquer')
      ]
    }));
    await context.start();
    await context.login();
    Object.assign(titular.headers, context.headers);
    await call(titular, '/api/publications/pub-aberta/treatment', { action: 'discard', note: 'Duplicada no diário' });
    const res = await postJson(context.url('/api/auth/login'), { username: 'gestor.r40b', password: 'Senha-Membro-R40B-2026!' });
    gestor.headers.Cookie = res.headers.get('set-cookie').split(';')[0];
    gestor.headers['X-CSRF-Token'] = (await res.json()).csrfToken;
    const audit = (await gestor.state()).state.audit;
    const detailOf = action => audit.find(entry => entry.action === action)?.detail;
    assert.equal(detailOf('Publicação descartada'), `Processo: ${OFFICE_CNJ} — Motivo: Duplicada no diário`);
    assert.equal(detailOf('Processo cadastrado'), `${OFFICE_CNJ} · Cliente Aberto · exito`, 'evento antigo em que tudo foi reconhecido');
    assert.equal(detailOf('Tarefa atribuída'), RESTRICTED_AUDIT_DETAIL, 'o CNJ do escritório não libera o título desconhecido');
    assert.equal(detailOf('Ação criada depois'), RESTRICTED_AUDIT_DETAIL, 'ação fora da lista não sai com o detalhe');
  } finally {
    await context.end();
  }
});

test('REV40B-BLK-01: eventos antigos e forjados, pelo vínculo, pelo número e pelo título', () => {
  const own = { scope: 'private', privateOwnerUserId: 'dona' };
  const state = {
    processes: [
      { id: 'p-off', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office' }, { id: 'p-mesmo', number: OFFICE_CNJ, client: 'CLIENTE-SIGILOSO', ...own },
      { id: 'p-priv', number: PRIVATE_CNJ, client: 'CLIENTE-SIGILOSO', ...own }, { id: 'p-outro', number: '5002222-10.2099.8.21.0001', client: 'Cliente Dois', scope: 'office' }
    ],
    tasks: [
      { id: 't-priv', title: 'TAREFA-SIGILOSA: ligar · hoje', process: OFFICE_CNJ, ...own }, { id: 't-off', title: 'Contestação', process: OFFICE_CNJ, scope: 'office' },
      { id: 't-rep-1', title: 'Conferir', process: OFFICE_CNJ, ...own }, { id: 't-rep-2', title: 'Conferir', process: OFFICE_CNJ, scope: 'office' },
      { id: 't-nova', title: 'Criada agora', intimationId: 'pub-priv' }, { id: 't-composta', title: 'Contestação · CLIENTE-SIGILOSO', process: '5002222-10.2099.8.21.0001', scope: 'office' }
    ],
    intimations: [
      { id: 'pub-priv', process: OFFICE_CNJ, treatmentNote: 'MOTIVO RESERVADO', ...own }, { id: 'pub-off', process: '5002222-10.2099.8.21.0001', treatmentNote: 'Duplicada', scope: 'office' }
    ],
    calculations: [{ id: 'calc-off', titulo: 'Cálculo aberto' }, { id: 'calc-priv', titulo: 'Cálculo SIGILOSO', entrada: { processo: { numero: PRIVATE_CNJ } } }]
  };
  const scopeOf = (action, detail, extra = {}) => {
    const [entry] = applyAuditScopes([event('x', action, detail, extra)], [state]);
    assert.equal('relatedRecords' in entry, false);
    return entry.scope === 'private' ? `private:${entry.privateOwnerUserId}` : entry.scope;
  };
  // Os oito vetores da revisão, como estavam gravados.
  assert.equal(scopeOf('Publicação descartada', `Processo: ${OFFICE_CNJ} — Motivo: MOTIVO RESERVADO`), 'private:dona');
  assert.equal(scopeOf('Publicação descartada', `Processo: ${OFFICE_CNJ} — Motivo: outro motivo`), 'private:dona', 'só há publicação particular neste processo');
  assert.equal(scopeOf('Tarefa criada a partir de publicação', `TAREFA-SIGILOSA: ligar · hoje · ${OFFICE_CNJ}`), 'private:dona');
  assert.equal(scopeOf('Providência desfeita', 'TAREFA-SIGILOSA: ligar · hoje (tarefa criada removida)'), 'private:dona');
  assert.equal(scopeOf('Providência desfeita', 'Título já excluído (tarefa criada removida)'), 'restricted');
  assert.equal(scopeOf('Tarefa atribuída', `TAREFA-SIGILOSA: ligar · hoje · ${OFFICE_CNJ} · 1,5 pontos`), 'private:dona');
  assert.equal(scopeOf('Tarefa da sugestão desfeita', `TAREFA-SIGILOSA: ligar · hoje · ${OFFICE_CNJ}`), 'private:dona');
  assert.equal(scopeOf('Tarefa de conferência concluída', `Título já excluído · ${OFFICE_CNJ}`), 'restricted');
  assert.equal(scopeOf('Tarefa criada a partir da providência', `TAREFA-SIGILOSA: ligar · hoje · ${OFFICE_CNJ} · resp. Fulana`), 'private:dona');
  assert.equal(scopeOf('Processo cadastrado', `${OFFICE_CNJ} · CLIENTE-SIGILOSO`), 'private:dona', 'processo particular com o CNJ de um do escritório');
  // Do escritório só quando cada trecho é reconhecido.
  assert.equal(scopeOf('Processo cadastrado', `${OFFICE_CNJ} · Cliente Aberto · exito`), 'office');
  assert.equal(scopeOf('Tarefa atribuída', `Contestação · ${OFFICE_CNJ} · 3 pontos · 1h 30min apontados`), 'office');
  assert.equal(scopeOf('Publicação descartada', 'Processo: 5002222-10.2099.8.21.0001 — Motivo: Duplicada'), 'office');
  assert.equal(scopeOf('Tarefa excluída', 'Contestação · CLIENTE-SIGILOSO'), 'office', 'o título inteiro é de tarefa do escritório');
  assert.equal(scopeOf('Tarefa excluída', `Conferir · ${OFFICE_CNJ}`), 'restricted', 'título igual nos dois acervos');
  assert.equal(scopeOf('Tarefa atribuída', `Contestação · observação solta · ${OFFICE_CNJ}`), 'restricted');
  assert.equal(scopeOf('Rota que ainda não existe', 'Contestação aberta por engano'), 'restricted');
  assert.equal(scopeOf('Rota que ainda não existe', ''), 'office', 'sem detalhe não há o que ocultar');
  // Vínculo do servidor: vale por si, segue a publicação de origem e soma todos os citados.
  assert.equal(scopeOf('Rota nova', 'texto livre', auditRecords(['task', 't-off'])), 'office');
  assert.equal(scopeOf('Rota nova', 'texto livre', auditRecords(['task', 't-off'], ['publication', 'pub-priv'])), 'private:dona');
  assert.equal(scopeOf('Rota nova', 'texto livre', auditRecords(['task', 't-nova'])), 'private:dona', 'tarefa recém-criada herda da publicação');
  assert.equal(scopeOf('Rota nova', 'texto livre', auditRecords(['task', 'inexistente'])), 'restricted');
  assert.equal(scopeOf('Rota nova', 'texto livre', auditRecords(['task', 't-off'], ['task', 'inexistente'])), 'restricted');
  // Vínculo do navegador: é conferido com o texto e não aceita o que só o servidor informa.
  assert.equal(scopeOf('Tarefa atribuída', `TAREFA-SIGILOSA: ligar · hoje · ${OFFICE_CNJ}`, { entityType: 'process', entityId: 'p-off' }), 'private:dona');
  assert.equal(scopeOf('Tarefa atribuída', 'Contestação', { entityType: 'office', entityId: 'x' }), 'office');
  assert.deepEqual(auditTarget({ entityType: 'task', entityId: 't-off', relatedRecords: [], scope: 'office' }), { entityType: 'task', entityId: 't-off' });
  for (const forged of [{ entityType: '__proto__', entityId: 'x' }, { entityType: 'constructor', entityId: 'x' }, { entityType: 'task', entityId: '' }, { entityType: { a: 1 }, entityId: 'x' }]) assert.deepEqual(auditTarget(forged), {});
  assert.deepEqual(auditRecords(['task', undefined], ['__proto__', 'x']), {});
  // REV40B-OBS-02: cálculo do escritório legível, cálculo de processo particular não.
  assert.equal(scopeOf('Cálculo salvo', 'civel · Cálculo aberto'), 'office');
  assert.equal(scopeOf('Cálculo salvo', 'civel · Cálculo SIGILOSO'), 'private:dona');
  assert.equal(scopeOf('Cálculo salvo', 'civel · Cálculo SIGILOSO', { entityType: 'calculation', entityId: 'calc-priv' }), 'private:dona');
  // Lote misto: um evento para cada dono.
  assert.deepEqual(groupIdsByAuditScope(state, 'task', ['t-off', 't-priv', 't-rep-2', 'sumiu']), [['t-off', 't-rep-2', 'sumiu'], ['t-priv']]);
  const [seen] = visibleAuditEntries([event('y', 'Providência desfeita', 'Título já excluído (tarefa criada removida)')], { id: 'gestor' }, state);
  assert.equal(seen.detail, RESTRICTED_AUDIT_DETAIL);
});

test('REV40B-BLK-01: toda ação gravada pelo código informa o registro ou está na lista de ações do escritório', () => {
  const files = ['server.mjs', ...['lib', 'js', 'scripts'].flatMap(root => readdirSync(new URL(`../${root}/`, import.meta.url), { recursive: true }).filter(name => /\.m?js$/.test(name)).map(name => `${root}/${name}`))];
  const missing = [];
  let checked = 0;
  for (const file of files) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const calls = [
      ...source.matchAll(/(?<!function )(?:[Ss]tore\.audit\??\.?|appendServerAudit(?:\?\.)?|auditPublicationBatch)\(\s*(?=[^)])/g),
      ...source.matchAll(/(?<![\w.])audit\((?=')/g), ...source.matchAll(/(?:audit(?:Entries)?\.(?:unshift|push)|\.audit = \[)\(?\{/g), ...source.matchAll(/appendAudit\(state, /g)
    ];
    for (const found of calls) {
      const text = source.slice(found.index, found.index + 900);
      // A chamada termina no primeiro `;` em fim de linha.
      const statement = text.slice(0, text.search(/;\s*(?:\n|$|\})/) + 1 || text.length);
      const action = statement.match(/action: (?:[^'`\n]*\? )?['`]([A-ZÀ-Ú][^'`\n]{5,})['`]/)?.[1] || statement.match(/'([A-ZÀ-Ú][^'\n]{5,})'/)?.[1] || statement.match(/`([A-ZÀ-Ú][^`\n]{5,})`/)?.[1];
      if (!action) continue;
      checked += 1;
      const linked = /auditRecords\(|auditPublicationBatch|\['(?:process|document|publication|task|office)', |records: |entityType|\{ type: '|financeAuditTarget|, record\)|documentId/.test(statement);
      if (!linked && !HIDDEN_ON_PURPOSE.has(action) && !OFFICE_ACTIONS.some(pattern => pattern.test(action))) missing.push(`${file}: ${action}`);
    }
  }
  assert.ok(checked > 80, `ações encontradas: ${checked}`);
  assert.deepEqual(missing, [], 'informe o registro com auditRecords, ou acrescente a ação a OFFICE_ACTIONS se ela nunca cita registro');
});

test('REV40B-OBS-07: classificar custa uma leitura do acervo, não uma por evento', () => {
  const size = 30_000;
  const processes = Array.from({ length: size }, (_, index) => ({ id: `p-${index}`, number: `${String(5_000_000 + index)}-10.2099.8.21.0001`, client: `Cliente ${index}`, scope: 'office' }));
  const tasks = Array.from({ length: size }, (_, index) => ({ id: `t-${index}`, title: `Tarefa ${index}`, processId: `p-${index}`, process: processes[index].number, status: 'triagem', ...(index % 100 ? { scope: 'office' } : { scope: 'private', privateOwnerUserId: 'dona' }) }));
  const state = { processes, tasks };
  const legacy = count => Array.from({ length: count }, (_, index) => event(`e-${index}`, 'Tarefa atribuída', `Tarefa ${index * 7} · ${processes[index * 7].number} · 3 pontos`));
  const elapsed = run => Math.min(...[0, 1, 2].map(() => { const start = performance.now(); run(); return performance.now() - start; }));
  const many = applyAuditScopes(legacy(1000), [state]);
  assert.deepEqual([many.filter(entry => entry.scope === 'private').length, many.filter(entry => entry.scope === 'office').length], [10, 990]);
  const thousand = elapsed(() => applyAuditScopes(legacy(1000), [state]));
  const single = elapsed(() => applyAuditScopes(legacy(1), [state]));
  const linked = elapsed(() => applyAuditScopes([event('n', 'Tarefa concluída', 'Tarefa 7', auditRecords(['task', 't-7']))], [state]));
  const marked = elapsed(() => applyAuditScopes(many, [state]));
  console.log(`60 mil registros: 1.000 eventos antigos ${thousand.toFixed(0)} ms; 1 antigo ${single.toFixed(0)} ms; 1 com registro ${linked.toFixed(0)} ms; já marcados ${marked.toFixed(1)} ms`);
  // O que prova o custo é quantas vezes o acervo é lido: o tempo oscila com a máquina ocupada.
  let reads = 0;
  Object.defineProperty(tasks[29_999], 'title', { enumerable: true, get() { reads += 1; return 'Tarefa 29999'; } });
  const readsOf = run => { reads = 0; run(); return reads; };
  const once = readsOf(() => applyAuditScopes(legacy(1), [state]));
  assert.ok(once >= 1 && once <= 3, `${once} leituras do registro para um evento`);
  assert.equal(readsOf(() => applyAuditScopes(legacy(1000), [state])), once, 'mil eventos leem o acervo tanto quanto um');
  assert.equal(readsOf(() => applyAuditScopes(many, [state])), 0, 'eventos já marcados não leem o acervo');
  assert.ok(thousand < 5_000 && single < 5_000 && linked < 5_000, 'folga larga: em máquina livre, menos de 0,4 s');
});
