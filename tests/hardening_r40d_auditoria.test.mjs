/**
 * Rodada 40D — eventos do escritório que ficavam ocultos, sem reabrir o sigilo do particular.
 * REV40C-OBS-06: vínculo do servidor, eventos antigos e marcas feitas por regra anterior.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyAuditScopes, AUDIT_SCOPE_VERSION, auditRecords, RESTRICTED_AUDIT_DETAIL, visibleAuditEntries } from '../lib/office/audit-scope.mjs';
import { baseState } from './r39-office.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const SECOND_CNJ = '5002222-10.2099.8.21.0001';
const PRIVATE_CNJ = '5007777-12.2099.8.21.0001';
const OUTSIDE_CNJ = '5009999-12.2099.8.21.0001';
const EXCLUDED_CNJ = '5006666-12.2099.8.21.0001';
const own = { scope: 'private', privateOwnerUserId: 'dona' };
const event = (id, action, detail, extra = {}) => ({ id, at: '2026-12-20T10:00:00.000Z', action, detail, actor: 'Alguém', ...extra });
const movement = description => ({ id: `mov-${description.length}`, manual: true, source: 'Interna', description, name: description });
const LONG = `Reunião com o perito, ${'x'.repeat(140)}`;
const STATE = {
  settings: { processDiscoverySuppressions: [{ id: 'd1', cnj: EXCLUDED_CNJ, ...own }, { id: 'd2', cnj: '5005555-12.2099.8.21.0001', scope: 'restricted', restrictedToUserId: '' }] },
  processes: [
    { id: 'p-off', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office', movements: [movement(`Apensado ao processo ${OUTSIDE_CNJ}`), movement('Carga dos autos'), movement(LONG), movement('Cliente trouxe o CPF 529.982.247-25')] },
    { id: 'p-copia', number: OFFICE_CNJ, client: 'CLIENTE-SIGILOSO', ...own, movements: [movement('Acordo SIGILOSO'), movement('Carga dos autos')] },
    { id: 'p-priv', number: PRIVATE_CNJ, client: 'CLIENTE-SIGILOSO', ...own, movements: [movement('Ligação SIGILOSA')] },
    { id: 'p-dois', number: SECOND_CNJ, client: 'Cliente Dois', scope: 'office', movements: [] }
  ],
  intimations: [{ id: 'pub-1', process: OFFICE_CNJ, scope: 'office' }, { id: 'pub-2', process: SECOND_CNJ, scope: 'office' }, { id: 'pub-priv', process: OFFICE_CNJ, title: 'SIGILOSA', ...own }],
  leads: [{ id: 'l-1', client: 'Pessoa Interessada', serviceType: 'Revisão de aposentadoria', scope: 'office' }, { id: 'l-2', client: 'Pessoa SIGILOSA', serviceType: 'Divórcio', ...own }],
  tasks: [{ id: 't-priv', title: 'TAREFA-SIGILOSA', processId: 'p-priv', ...own }],
  contacts: []
};
const members = [{ id: 'autora', displayName: 'Autora Teste', username: 'autora' }];
const classify = (action, detail, extra = {}) => applyAuditScopes([event('x', action, detail, extra)], [STATE], { members })[0];
const scopeOf = (...args) => { const entry = classify(...args); return entry.scope === 'private' ? `private:${entry.privateOwnerUserId}` : entry.scope; };
const inOffice = { entityType: 'process', entityId: 'p-off' };

test('REV40C-OBS-06: vínculo com processo do escritório libera o número de fora do acervo, e nada de particular', () => {
  assert.equal(scopeOf('Andamento manual registrado', `${OFFICE_CNJ} · Apenso distribuído: ${OUTSIDE_CNJ}`, inOffice), 'office');
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${OUTSIDE_CNJ} e texto livre`, inOffice), 'office');
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${OUTSIDE_CNJ}`, auditRecords(['process', 'p-off'])), 'office');
  // Sem vínculo, com vínculo que não existe ou apontando registro particular.
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${OUTSIDE_CNJ}`), 'restricted');
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${OUTSIDE_CNJ}`, { entityType: 'process', entityId: 'sumiu' }), 'restricted');
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${OUTSIDE_CNJ}`, { entityType: 'process', entityId: 'p-priv' }), 'private:dona');
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${OUTSIDE_CNJ}`, { ...inOffice, taskId: 't-priv' }), 'private:dona');
  // Vínculo do escritório forjado ou errado: o que é particular no texto prevalece.
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${PRIVATE_CNJ} e ${OUTSIDE_CNJ}`, inOffice), 'private:dona');
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${EXCLUDED_CNJ}`, inOffice), 'private:dona', 'o número particular excluído continua conhecido');
  assert.equal(scopeOf('Ação qualquer', 'Conexão com 5005555-12.2099.8.21.0001', inOffice), 'restricted', 'exclusão antiga, sem dono');
  assert.equal(scopeOf('Ação qualquer', `${OUTSIDE_CNJ} · CLIENTE-SIGILOSO`, inOffice), 'private:dona');
  assert.equal(scopeOf('Ação qualquer', `Conexão com ${OUTSIDE_CNJ}, de cliente-sigiloso e outros`, inOffice), 'restricted', 'nome particular no meio do texto');
  assert.equal(scopeOf('Tarefa atribuída', `Ver TAREFA-SIGILOSA hoje no ${OUTSIDE_CNJ}`, inOffice), 'restricted');
});

test('REV40C-OBS-06: boletim, andamento manual e atendimento de versões anteriores são reconhecidos', () => {
  const sent = 'Boletim de publicações enviado por e-mail';
  assert.equal(scopeOf(sent, '2 publicações [pub-1, pub-2] para t***@example.test'), 'office');
  assert.equal(scopeOf('Falha ao enviar boletim de publicações', '2 publicações [pub-1, pub-2] para t***@example.test — solicitação recusada'), 'office');
  assert.equal(scopeOf(sent, '2 publicações [pub-1, pub-priv] para t***@example.test'), 'private:dona', 'boletim misto');
  assert.equal(scopeOf(sent, '1 publicações [pub-priv] para t***@example.test'), 'private:dona');
  for (const unsure of ['12 publicações [pub-1, pub-2, …] para t***@example.test', '3 publicações [pub-1, pub-2] para t***@example.test', '2 publicações [pub-1, sumiu] para t***@example.test', '2 publicações [pub-1, pub-1] para t***@example.test', '2 publicações [pub-1, pub-2] para t***@example.test e SIGILO']) assert.equal(scopeOf(sent, unsure), 'restricted', unsure);
  assert.equal(scopeOf('Outra ação', '2 publicações [pub-1, pub-2] para t***@example.test'), 'restricted');

  const manual = 'Andamento manual registrado';
  assert.equal(scopeOf(manual, `${OFFICE_CNJ} · Apensado ao processo ${OUTSIDE_CNJ}`), 'office');
  assert.equal(scopeOf(manual, `${OFFICE_CNJ} · ${LONG.slice(0, 120)}`), 'office', 'texto cortado em 120 caracteres');
  assert.equal(scopeOf(manual, `${OFFICE_CNJ} · Cliente trouxe o CPF 529.***.***-25`), 'office', 'texto já mascarado');
  assert.equal(scopeOf(manual, `${OFFICE_CNJ} · Acordo SIGILOSO`), 'private:dona', 'o andamento está no processo particular com o mesmo número');
  assert.equal(scopeOf(manual, `${PRIVATE_CNJ} · Ligação SIGILOSA`), 'private:dona');
  assert.equal(scopeOf(manual, `${OFFICE_CNJ} · Carga dos autos`), 'restricted', 'o mesmo texto está nos dois processos');
  assert.equal(scopeOf(manual, `${OFFICE_CNJ} · Andamento já excluído SIGILOSO`), 'restricted');
  assert.equal(scopeOf(manual, `${SECOND_CNJ} · ${LONG.slice(0, 120)}`), 'restricted', 'o texto é de outro processo');
  assert.equal(scopeOf(manual, 'sem número · Carga dos autos'), 'restricted');

  assert.equal(scopeOf('Novo atendimento registrado', 'Pessoa Interessada · Revisão de aposentadoria'), 'office');
  assert.equal(scopeOf('Novo atendimento registrado', 'Pessoa SIGILOSA · Divórcio'), 'private:dona');
  assert.equal(scopeOf('Novo atendimento registrado', 'Pessoa Interessada · Outro serviço'), 'restricted');
});

test('REV40C-OBS-06: marca do escritório feita por regra anterior é refeita uma vez, sem perder as corretas', () => {
  const marked = [
    event('certa', 'Processo cadastrado', `${OFFICE_CNJ} · Cliente Aberto`, { scope: 'office' }),
    event('errada', 'Publicação descartada', `Processo: ${OFFICE_CNJ} — Motivo: MOTIVO SIGILOSO`, { scope: 'office', actor: 'Autora Teste' }),
    event('titulo', 'Tarefa excluída', 'TAREFA-SIGILOSA', { scope: 'office' }),
    event('duvida', 'Providência desfeita', 'TÍTULO SIGILOSO já excluído (tarefa criada removida)', { scope: 'office', actor: 'Autora Teste' }),
    event('forjada', 'Ação qualquer', `Conexão com ${OUTSIDE_CNJ}`, { scope: 'office', ...inOffice, source: 'client' }),
    event('andamento', 'Andamento manual registrado', `${OFFICE_CNJ} · Apensado ao processo ${OUTSIDE_CNJ}`, { scope: 'restricted', restrictedToUserId: 'autora' }),
    event('guardada', 'Tarefa excluída', 'TAREFA-SIGILOSA', { scope: 'restricted', restrictedToUserId: 'autora' }),
    event('servidor', 'Tarefa concluída', 'Título que saiu do acervo', { scope: 'office', source: 'server', entityType: 'task', entityId: 'sumiu' }),
    event('particular', 'Processo cadastrado', `${OFFICE_CNJ} · Cliente Aberto`, { ...own }),
    event('atual', 'Ação qualquer', 'Texto que a regra atual já conferiu', { scope: 'office', scopeVersion: AUDIT_SCOPE_VERSION })
  ];
  const once = applyAuditScopes(marked, [STATE], { members });
  assert.deepEqual(once.map(entry => `${entry.id}:${entry.scope}${entry.privateOwnerUserId ? `:${entry.privateOwnerUserId}` : ''}${entry.restrictedToUserId ? `:${entry.restrictedToUserId}` : ''}`), [
    'certa:office', 'errada:restricted:autora', 'titulo:private:dona', 'duvida:restricted:autora', 'forjada:restricted', 'andamento:office', 'guardada:restricted:autora', 'servidor:office', 'particular:private:dona', 'atual:office'
  ]);
  assert.equal(applyAuditScopes(once, [{}]), once, 'depois de refeita, a marca não depende mais do acervo');
  const seen = JSON.stringify(visibleAuditEntries(marked, { id: 'gestor' }, STATE));
  assert.equal(/SIGILOS/.test(seen), false);
  assert.ok(seen.includes(OUTSIDE_CNJ));
});

test('REV40C-OBS-06: pelas rotas, andamento com apenso e eventos antigos aparecem para a equipe, e o particular não', async () => {
  const { context, people } = await officeWithMembers(['gestor', 'associada', 'estagiario']);
  try {
    const { titular, gestor, associada } = people;
    await titular.save(state => { state.processes = [{ id: 'p-off', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office', movements: [] }]; });
    await associada.save(state => { state.processes.push({ id: 'p-priv', number: PRIVATE_CNJ, client: 'CLIENTE-SIGILOSO', scope: 'private', privateOwnerUserId: associada.id }); });
    await titular.save(state => {
      const description = `Apensado ao processo ${OUTSIDE_CNJ}`;
      state.processes.find(item => item.id === 'p-off').movements = [movement(description)];
      state.audit.unshift({ id: 'novo', at: new Date().toISOString(), action: 'Andamento manual registrado', detail: `${OFFICE_CNJ} · ${description}`, ...inOffice, scopeVersion: AUDIT_SCOPE_VERSION });
    });
    // A associada tenta usar o vínculo do escritório, com escopo e versão da regra escolhidos por ela.
    await associada.save(state => { state.audit.unshift({ id: 'forjado', at: new Date().toISOString(), action: 'Tarefa atribuída', detail: `CLIENTE-SIGILOSO · ${PRIVATE_CNJ}`, ...inOffice, scope: 'office', scopeVersion: AUDIT_SCOPE_VERSION, source: 'server' }); });
    const detailOf = async (person, action) => (await person.state()).state.audit.find(entry => entry.action === action)?.detail;
    assert.equal(await detailOf(gestor, 'Andamento manual registrado'), `${OFFICE_CNJ} · Apensado ao processo ${OUTSIDE_CNJ}`);
    for (const person of [titular, gestor, people.estagiario]) {
      for (const route of ['/api/state', '/api/admin/audit?limit=200', '/api/audit/export', '/api/search?q=SIGILOSO']) {
        const text = await (await person.get(route)).text();
        assert.equal(/CLIENTE-SIGILOSO|5007777/.test(text), false, `${person.name} em ${route}`);
      }
    }

    // Acervo aberto por uma versão de teste anterior: marcas sem versão, uma delas errada.
    const { state } = await titular.state();
    const full = baseState({
      processes: [...state.processes.map(item => ({ ...item })), { id: 'p-priv', number: PRIVATE_CNJ, client: 'CLIENTE-SIGILOSO', scope: 'private', privateOwnerUserId: associada.id }],
      intimations: [{ id: 'pub-1', process: OFFICE_CNJ, title: 'Publicação aberta', source: 'DJEN', publishedAt: '2026-12-10' }],
      leads: [{ id: 'l-1', client: 'Pessoa Interessada', serviceType: 'Revisão de aposentadoria', stage: 'novo' }],
      audit: [
        event('m-1', 'Providência desfeita', 'CLIENTE-SIGILOSO, título já excluído (tarefa criada removida)', { scope: 'office' }),
        event('m-2', 'Novo atendimento registrado', 'Pessoa Interessada · Revisão de aposentadoria', { scope: 'restricted', restrictedToUserId: titular.id }),
        event('m-3', 'Boletim de publicações enviado por e-mail', '1 publicações [pub-1] para t***@example.test')
      ]
    });
    const gestorLogin = { ...gestor.headers };
    await context.stop();
    await context.writeState(full);
    await context.start();
    Object.assign(gestor.headers, gestorLogin);
    const answer = await gestor.get('/api/state');
    assert.equal(answer.status, 200, 'a sessão continua depois de reiniciar');
    const { state: read } = await answer.json();
    const read2 = id => read.audit.find(entry => entry.id === id)?.detail;
    assert.equal(read2('m-1'), RESTRICTED_AUDIT_DETAIL);
    assert.equal(read2('m-2'), 'Pessoa Interessada · Revisão de aposentadoria');
    assert.equal(read2('m-3'), '1 publicações [pub-1] para t***@example.test');
  } finally {
    await context.end();
  }
});
