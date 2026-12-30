/** Rodada 40B — sigilo da auditoria: R40A-P1-01, R40A-P3-03 e R40A-P3-06. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyAuditScopes, RESTRICTED_AUDIT_DETAIL, visibleAuditEntries } from '../lib/office/audit-scope.mjs';
import { maskTaxIds } from '../js/core/tax-id-mask.js';
import { baseState } from './r39-office.mjs';
import { officeWithMembers, ROLES } from './r40b-office.mjs';

const CNJ = '5007777-12.2099.8.21.0001';
const CLIENT = 'CLIENTE-SIGILOSO';
const OFFICE_CNJ = '5001111-10.2099.8.21.0001';
const leaks = value => new RegExp(`${CLIENT}|5007777|TAREFA-SIGILOSA|CONTATO-SIGILOSO`).test(typeof value === 'string' ? value : JSON.stringify(value));
const event = (id, action, detail, extra = {}) => ({ id, at: '2026-12-20T10:00:00.000Z', action, detail, actor: 'Alguém', ...extra });

async function everythingReadBy(person) {
  const out = {};
  for (const [name, route] of Object.entries({
    estado: '/api/state',
    admin: '/api/admin/audit?limit=200',
    acessos: '/api/office/access-audit?pageSize=200',
    busca: '/api/search?q=SIGILOS',
    buscaNumero: '/api/search?q=5007777',
    eventos: '/api/events'
  })) {
    const res = await person.get(route);
    // Na busca, o termo digitado volta na resposta: só os resultados contam.
    out[name] = name.startsWith('busca') ? JSON.stringify((await res.json()).results || []) : await res.text();
  }
  return out;
}

test('R40A-P1-01: processo particular não aparece na auditoria de quem não é o dono, em nenhum perfil nem rota', async () => {
  const { context, people } = await officeWithMembers(Object.keys(ROLES));
  try {
    const { associada, titular, gestor, operacoes } = people;
    await titular.save(state => {
      state.processes = [{ id: 'proc-escritorio', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office' }];
      state.audit.unshift(event('aud-escritorio', 'Processo cadastrado', `${OFFICE_CNJ} · Cliente Aberto`, { entityType: 'process', entityId: 'proc-escritorio' }));
    });
    const own = { scope: 'private', privateOwnerUserId: associada.id };
    await associada.save(state => {
      state.processes.push({ id: 'proc-particular', number: CNJ, client: CLIENT, ...own });
      state.tasks.push({ id: 'tarefa-particular', title: 'TAREFA-SIGILOSA', processId: 'proc-particular', status: 'pendente', ...own });
      state.contacts.push({ id: 'contato-particular', name: 'CONTATO-SIGILOSO', ...own });
      state.audit = [
        event('aud-1', 'Processo cadastrado', `${CNJ} · ${CLIENT}`, { entityType: 'process', entityId: 'proc-particular' }),
        event('aud-2', 'Tarefa atribuída', `TAREFA-SIGILOSA · ${CNJ}`, { entityType: 'task', entityId: 'tarefa-particular' }),
        event('aud-3', 'Contato cadastrado', 'CONTATO-SIGILOSO', { entityType: 'contact', entityId: 'contato-particular' }),
        // Navegador com a versão anterior: sem o registro citado.
        event('aud-4', 'Processo atualizado', `${CNJ} · ${CLIENT}`),
        event('aud-5', 'Tarefa concluída', 'TAREFA-SIGILOSA'),
        event('aud-6', 'Tarefa movimentada', 'TAREFA-SIGILOSA: pendente → concluida')
      ];
    });
    assert.ok(leaks((await associada.state()).state.processes), 'a dona continua vendo o próprio processo');

    for (const person of Object.values(people)) {
      if (person === associada) continue;
      for (const [where, text] of Object.entries(await everythingReadBy(person))) {
        assert.equal(leaks(text), false, `${person.name} lê dado particular em ${where}`);
      }
    }
    for (const person of [titular, gestor, operacoes]) {
      const audit = (await person.state()).state.audit;
      assert.ok(audit.some(entry => entry.detail === `${OFFICE_CNJ} · Cliente Aberto`), `${person.name} continua lendo a auditoria do escritório`);
    }
    const search = await (await titular.get('/api/search?q=Cliente%20Aberto')).json();
    assert.ok(search.results.some(item => item.entityType === 'audit'), 'a busca continua achando a auditoria do escritório');

    // Excluído o processo, o evento da exclusão e os anteriores continuam particulares.
    await associada.save(state => {
      state.processes = state.processes.filter(item => item.id !== 'proc-particular');
      state.audit.unshift(event('aud-7', 'Processo excluído', `${CNJ} · registros vinculados preservados e desvinculados`, { entityType: 'process', entityId: 'proc-particular' }));
    });
    for (const person of [titular, gestor, operacoes]) {
      for (const [where, text] of Object.entries(await everythingReadBy(person))) assert.equal(leaks(text), false, `${person.name} em ${where} depois da exclusão`);
    }
  } finally {
    await context.end();
  }
});

test('R40A-P1-01: o dono com permissão de auditoria lê os próprios eventos particulares; os demais, não', async () => {
  const { context, people } = await officeWithMembers(['gestor', 'operacoes']);
  try {
    const { titular, gestor, operacoes } = people;
    await gestor.save(state => {
      state.processes.push({ id: 'proc-particular', number: CNJ, client: CLIENT, scope: 'private', privateOwnerUserId: gestor.id });
      state.audit.unshift(event('aud-1', 'Processo cadastrado', `${CNJ} · ${CLIENT}`, { entityType: 'process', entityId: 'proc-particular' }));
    });
    const mine = (await gestor.state()).state.audit.find(entry => entry.id === 'aud-1');
    assert.equal(mine.detail, `${CNJ} · ${CLIENT}`);
    assert.equal(mine.scope, 'private');
    assert.ok(leaks((await everythingReadBy(gestor)).admin));
    for (const person of [titular, operacoes]) for (const text of Object.values(await everythingReadBy(person))) assert.equal(leaks(text), false);
  } finally {
    await context.end();
  }
});

test('R40A-P1-01: eventos gravados por versões anteriores deixam de expor o particular, na leitura e na gravação seguinte', async () => {
  const { context, people } = await officeWithMembers(['gestor', 'associada']);
  try {
    const { titular, gestor, associada } = people;
    await context.stop();
    await context.writeState(baseState({
      processes: [
        { id: 'proc-escritorio', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office' },
        { id: 'proc-particular', number: CNJ, client: CLIENT, scope: 'private', privateOwnerUserId: associada.id }
      ],
      audit: [
        event('v-1', 'Processo cadastrado', `${CNJ} · ${CLIENT}`, { actor: 'Pessoa Teste associada', source: 'client' }),
        event('v-2', 'Processo excluído', '5007777-99.2099.8.21.0001 · registros vinculados preservados e desvinculados', { actor: 'Pessoa Teste associada', source: 'client' }),
        event('v-3', 'Tarefa excluída', 'TAREFA-SIGILOSA', { actor: 'Pessoa Teste associada', source: 'client' }),
        event('v-4', 'Processo cadastrado', `${OFFICE_CNJ} · Cliente Aberto`, { source: 'client' }),
        event('v-5', 'Configuração atualizada', 'taskTypes · Contestação', { source: 'client' }),
        event('v-6', 'Configuração DataJud atualizada', 'Chave configurada (cDZHYzlZa0…)', { source: 'client' }),
        event('v-7', 'Contato cadastrado', 'CPF 529.982.247-25 task:abcdefghij', { actor: 'Advogada Teste', source: 'client' })
      ]
    }));
    await context.start();
    await context.login();
    Object.assign(titular.headers, context.headers);
    const relogin = async person => {
      const res = await fetch(context.url('/api/auth/login'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: `${person.name}.r40b`, password: 'Senha-Membro-R40B-2026!' }) });
      person.headers.Cookie = res.headers.get('set-cookie').split(';')[0];
      person.headers['X-CSRF-Token'] = (await res.json()).csrfToken;
    };
    await relogin(gestor);
    for (const pass of ['na leitura', 'depois de gravar']) {
      for (const person of [titular, gestor]) {
        for (const [where, text] of Object.entries(await everythingReadBy(person))) assert.equal(leaks(text), false, `${person.name} em ${where}, ${pass}`);
      }
      const audit = new Map((await titular.state()).state.audit.map(entry => [entry.id, entry]));
      assert.equal(audit.has('v-1'), false);
      assert.equal(audit.get('v-2').detail, RESTRICTED_AUDIT_DETAIL);
      assert.equal(audit.get('v-3').detail, RESTRICTED_AUDIT_DETAIL);
      assert.equal(audit.get('v-3').action, 'Tarefa excluída', 'a ação continua registrada');
      assert.equal(audit.get('v-4').detail, `${OFFICE_CNJ} · Cliente Aberto`);
      assert.equal(audit.get('v-5').detail, 'taskTypes · Contestação');
      assert.equal(audit.get('v-6').detail, 'Chave atualizada.');
      assert.equal(audit.get('v-7').detail, 'CPF 529.***.***-25 task:abcdefghij');
      await titular.save(state => { state.settings.officeName = `Escritório Teste ${pass}`; });
    }
  } finally {
    await context.end();
  }
});

test('R40A-P1-01: escopo do evento pelo registro citado, pelo número, pelo nome e pela falta de registro', () => {
  const state = {
    terms: [{ id: 'termo-p', name: 'Advogada Sigilosa', registration: 'OAB/RS 123456', scope: 'private', privateOwnerUserId: 'dona' }],
    processes: [
      { id: 'p-priv', number: CNJ, client: CLIENT, scope: 'private', privateOwnerUserId: 'dona' },
      { id: 'p-dup', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'private', privateOwnerUserId: 'dona', captureSuppressed: true },
      { id: 'p-off', number: OFFICE_CNJ, client: 'Cliente Aberto', scope: 'office' }
    ],
    contacts: [{ id: 'c1', name: 'Nome Repetido', scope: 'private', privateOwnerUserId: 'dona' }, { id: 'c2', name: 'Nome Repetido', scope: 'office' }],
    tasks: [{ id: 't1', title: 'Ligar: retorno · urgente', processId: 'p-priv' }],
    intimations: [{ id: 'djen:99:private:dona', title: 'Intimação', process: '50099991220998210001', scope: 'private', privateOwnerUserId: 'dona' }]
  };
  const members = [{ id: 'dona', displayName: 'Dona Teste', username: 'dona.t' }, { id: 'outra', displayName: 'Homônima', username: 'a' }, { id: 'terceira', displayName: 'Homônima', username: 'b' }];
  const scopeOf = (action, detail, extra = {}) => {
    const [entry] = applyAuditScopes([event('x', action, detail, extra)], [state], { members });
    return entry.scope === 'private' ? `private:${entry.privateOwnerUserId}` : entry.scope === 'restricted' ? `restricted:${entry.restrictedToUserId}` : entry.scope;
  };
  assert.equal(scopeOf('Termo adicionado', 'Advogada Sigilosa · OAB/RS 123456', { entityType: 'term', entityId: 'termo-p' }), 'private:dona');
  assert.equal(scopeOf('Termo adicionado', 'Advogada Sigilosa · OAB/RS 123456'), 'private:dona');
  assert.equal(scopeOf('Processo cadastrado', `${OFFICE_CNJ} · Cliente Aberto`), 'office', 'a cópia particular suprimida não esconde o processo do escritório');
  assert.equal(scopeOf('Processo cadastrado', `sem número · ${CLIENT} · contratual`), 'private:dona');
  assert.equal(scopeOf('Tarefa movimentada', 'Ligar: retorno · urgente: pendente → concluida'), 'private:dona', 'título com separadores');
  assert.equal(scopeOf('Tarefa criada a partir de publicação', 'Prazo · 5009999-12.2099.8.21.0001'), 'private:dona', 'número só na publicação');
  assert.equal(scopeOf('Vínculo automático de cliente', 'Publicação djen:99:private:dona · Nome Repetido (correspondência exata de documento)'), 'private:dona');
  assert.equal(scopeOf('Contato cadastrado', 'Nome Repetido'), 'restricted:', 'nome nos dois escopos não identifica o registro');
  assert.equal(scopeOf('Contato cadastrado', 'Ninguém', { actor: 'Dona Teste' }), 'restricted:dona');
  assert.equal(scopeOf('Contato cadastrado', 'Ninguém', { actor: 'Homônima' }), 'restricted:', 'nome repetido na equipe não libera o detalhe');
  assert.equal(scopeOf('Ação nova qualquer', `cita ${CNJ}`), 'private:dona');
  assert.equal(scopeOf('Lançamento financeiro registrado', 'Escritório: R$ 100,00 (pago)'), 'office');
  assert.equal(scopeOf('Prazo de guarda das cópias alterado', '30 dias'), 'office');
  assert.equal(scopeOf('Backup criado', 'Arquivo: atrium-backup-2026-12-25.json'), 'office');
  assert.equal(scopeOf('Documento restaurado', 'contrato.pdf', { documentId: 'doc-removido' }), 'office');
  // O navegador não escolhe o escopo: o que ele declara é refeito pelo registro.
  assert.equal(scopeOf('Processo cadastrado', `${CNJ} · ${CLIENT}`, { entityType: 'process', entityId: 'p-off' }), 'private:dona');

  const [hidden] = visibleAuditEntries([event('y', `Ação ${CNJ}`, `${CLIENT} · 5000000-00.2099.8.21.0009`, { details: CLIENT, entityId: 'z', scope: 'restricted', restrictedToUserId: 'dona' })], { id: 'gestor' }, state);
  assert.equal(leaks(hidden), false);
  assert.equal('details' in hidden || 'entityId' in hidden, false);
  assert.deepEqual(visibleAuditEntries([event('z', 'Processo cadastrado', CLIENT, { scope: 'private', privateOwnerUserId: '' })], { id: '' }, state), [], 'sem dono, ninguém lê');
});

test('R40A-P3-03: CPF e CNPJ são ocultados com o mesmo resultado na tela, na gravação e na exportação', () => {
  assert.equal(maskTaxIds('CPF 529.982.247-25'), 'CPF 529.***.***-25');
  assert.equal(maskTaxIds('cpf: 12345678900 e 52998224725'), 'cpf: 123.***.***-00 e 529.***.***-25');
  assert.equal(maskTaxIds('CNPJ 11.222.333/0001-81'), 'CNPJ 11.***.***/****-81');
  for (const kept of ['51999998888', OFFICE_CNJ, '50011111020998210001', 'R$ 1.234.567,89', 'protocolo 529982247251']) assert.equal(maskTaxIds(kept), kept);
  assert.equal(maskTaxIds(maskTaxIds('529.982.247-25')), '529.***.***-25');
});
