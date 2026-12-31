/**
 * Rodada 78B — achados da Rodada 78A:
 * - P3-R78A-01: papel customizado somente leitura (read_all sem escrita) não pode criar,
 *   editar nem excluir processos/tarefas/contatos (e coleções análogas) via POST /api/state,
 *   em shadow e enforced, preservando o acervo oficial e o comportamento dos papéis legítimos.
 * Fixtures estritamente sintéticas.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { postJson, startTestServer } from './helpers.mjs';

const PRINCIPAL_PASSWORD = randomUUID() + 'Aa1!';
const MEMBER_PASSWORD = randomUUID() + 'Bb2!';
const READ_PERMISSIONS = [
  'processes.read_all', 'publications.read_all', 'tasks.read_all', 'clients.read_all',
  'crm.read_all', 'agenda.read_all', 'documents.read_all', 'finance.read',
  'reports.read_all', 'audit.read'
];
const CNJ = '5007800-01.2026.8.21.0001';

console.log('\n===============================================================');
console.log('  ATRIUM — R78B: papel somente leitura no flush de estado        ');
console.log('===============================================================\n');

const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
const auth = (cookie, csrf) => ({ Cookie: cookie, 'X-CSRF-Token': csrf, Accept: 'application/json' });
const jsonHeaders = (cookie, csrf) => ({ ...auth(cookie, csrf), 'Content-Type': 'application/json' });
const readState = async session => {
  const response = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: session.cookie } });
  return { status: response.status, ...(await response.json()) };
};
const flush = async (session, revision, state) => {
  const response = await fetch(`${server.baseUrl}/api/state`, {
    method: 'POST',
    headers: jsonHeaders(session.cookie, session.csrf),
    body: JSON.stringify({ revision, state })
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};

try {
  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'titular_r78b', displayName: 'Advogada Teste Titular', email: 'titular.r78b@example.test',
    oab: 'OAB/RS 000000', oabUf: 'RS', password: PRINCIPAL_PASSWORD, workspaceName: 'Escritório Teste R78B'
  });
  const setup = await response.json();
  assert.equal(response.status, 200);
  response = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken: setup.setupToken, skipMfa: true });
  const verified = await response.json();
  assert.equal(response.status, 200);
  const principal = { cookie: response.headers.get('set-cookie').split(';')[0], csrf: verified.csrfToken, id: verified.user?.id };

  response = await postJson(`${server.baseUrl}/api/office/roles`, {
    name: 'Somente leitura R78B', description: 'Papel sintético apenas leitura',
    memberKinds: ['lawyer', 'staff'], permissions: READ_PERMISSIONS
  }, auth(principal.cookie, principal.csrf));
  const roleBody = await response.json();
  assert.equal(response.status, 201);
  const readRoleId = roleBody.role.id;

  async function joinMember({ username, displayName, officeRoleId, memberKind = 'staff' }) {
    let res = await postJson(`${server.baseUrl}/api/auth/register`, {
      username, displayName, email: `${username}@example.test`, password: MEMBER_PASSWORD, officeRoleId, memberKind
    }, auth(principal.cookie, principal.csrf));
    const created = await res.json();
    assert.equal(res.status, 200);
    res = await postJson(`${server.baseUrl}/api/auth/register/verify`, { setupToken: created.setupToken, skipMfa: true });
    assert.equal(res.status, 200);
    const users = (await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: { Cookie: principal.cookie } })).json()).users;
    const member = users.find(user => user.username === username);
    assert.ok(member?.id, 'membro sintético deve existir');
    res = await postJson(`${server.baseUrl}/api/auth/users/manage`, {
      userId: member.id, status: 'active', password: PRINCIPAL_PASSWORD
    }, auth(principal.cookie, principal.csrf));
    assert.equal(res.status, 200);
    res = await postJson(`${server.baseUrl}/api/auth/login`, { username, password: MEMBER_PASSWORD });
    const login = await res.json();
    assert.equal(res.status, 200);
    assert.equal(login.user.role, 'collaborator');
    return { cookie: res.headers.get('set-cookie').split(';')[0], csrf: login.csrfToken, id: member.id };
  }

  const reader = await joinMember({ username: 'leitura_r78b', displayName: 'Leitura Teste', officeRoleId: readRoleId });
  const associate = await joinMember({ username: 'assoc_r78b', displayName: 'Associada Teste', officeRoleId: 'associate', memberKind: 'lawyer' });
  const secretary = await joinMember({ username: 'sec_r78b', displayName: 'Secretária Teste', officeRoleId: 'secretary' });
  const intern = await joinMember({ username: 'estag_r78b', displayName: 'Estagiário Teste', officeRoleId: 'intern' });
  const finance = await joinMember({ username: 'fin_r78b', displayName: 'Financeiro Teste', officeRoleId: 'finance' });
  assert.ok(reader.id && associate.id && secretary.id && intern.id && finance.id, 'sessões sintéticas criadas');

  const baseProcess = (id, responsibleId) => ({
    id, number: CNJ, client: 'Cliente Teste', scope: 'office', status: 'ativo',
    assignmentStatus: 'assigned', responsibleUserIds: [responsibleId], assignedTeamIds: [], accessGrants: []
  });
  const baseTask = (id, processId, title) => ({
    id, title, processId, process: CNJ, status: 'a_fazer', priority: 'normal', scope: 'office', deadline: '2099-12-31'
  });
  const baseContact = id => ({ id, name: 'Contato Teste', contactRole: 'cliente', scope: 'office' });
  const envelope = await readState(principal);
  assert.ok(!envelope.state, 'escritório sintético começa sem estado');
  {
    const initial = await flush(reader, envelope.revision, { tasks: [baseTask('initial', '', 'Inicial')], contacts: [baseContact('initial')] });
    assert.equal(initial.status, 200);
    const after = await readState(principal);
    assert.ok(!after.state.tasks?.length && !after.state.contacts?.length, 'primeira gravação também protegida');
    Object.assign(envelope, after);
  }
  const seed = {
    ...(envelope.state || {}),
    processes: [
      baseProcess('proc-r78b', reader.id),
      baseProcess('proc-assoc-r78b', associate.id),
      baseProcess('proc-sec-r78b', secretary.id),
      baseProcess('proc-estag-r78b', intern.id)
    ],
    tasks: [
      baseTask('task-r78b', 'proc-r78b', 'Tarefa original'),
      baseTask('task-assoc-r78b', 'proc-assoc-r78b', 'Tarefa associada'),
      baseTask('task-sec-r78b', 'proc-sec-r78b', 'Tarefa secretaria'),
      baseTask('task-estag-r78b', 'proc-estag-r78b', 'Tarefa estágio')
    ],
    contacts: [baseContact('contact-r78b')],
    officeExpenses: [{ id: 'fin-r78b', description: 'Despesa sintética', amount: 100, status: 'pendente', date: '2026-12-01', processId: 'proc-r78b' }]
  };
  let saved = await flush(principal, envelope.revision, seed);
  assert.equal(saved.status, 200);

  response = await fetch(`${server.baseUrl}/api/office`, {
    method: 'PATCH', headers: jsonHeaders(principal.cookie, principal.csrf), body: JSON.stringify({ accessMode: 'enforced' })
  });
  assert.equal(response.status, 200, await response.text());

  for (const mode of ['enforced', 'shadow']) {
    response = await fetch(`${server.baseUrl}/api/office`, {
      method: 'PATCH', headers: jsonHeaders(principal.cookie, principal.csrf), body: JSON.stringify({ accessMode: mode })
    });
    assert.equal(response.status, 200, await response.text());

    // Leitura continua 200 e vê o acervo autorizado.
    const view = await readState(reader);
    assert.equal(view.status, 200, `${mode}: leitura 200`);
    assert.ok(view.state.processes.some(item => item.id === 'proc-r78b'), `${mode}: leitura vê processo`);
    assert.ok(view.state.tasks.some(item => item.id === 'task-r78b'), `${mode}: leitura vê tarefa`);
    assert.ok(view.state.contacts.some(item => item.id === 'contact-r78b'), `${mode}: leitura vê contato`);

    // Edição de processo, tarefa e contato: negada e versão oficial preservada.
    const edited = structuredClone(view.state);
    edited.processes.find(item => item.id === 'proc-r78b').client = 'HACK_LEITURA';
    edited.tasks.find(item => item.id === 'task-r78b').title = 'HACK_TITULO';
    edited.contacts.find(item => item.id === 'contact-r78b').name = 'HACK_CONTATO';
    saved = await flush(reader, view.revision, edited);
    assert.equal(saved.status, 200, `${mode}: edição responde 200`);
    assert.deepEqual([...(saved.body.discardedCollections || [])].sort(), ['contacts', 'processes', 'tasks'], `${mode}: edição descartada por coleção`);
    assert.ok((saved.body.restoredRecords || []).some(item => item.collection === 'processes' && item.id === 'proc-r78b'), `${mode}: processo devolvido`);
    assert.ok((saved.body.restoredRecords || []).some(item => item.collection === 'tasks' && item.id === 'task-r78b'), `${mode}: tarefa devolvida`);
    assert.ok((saved.body.restoredRecords || []).some(item => item.collection === 'contacts' && item.id === 'contact-r78b'), `${mode}: contato devolvido`);
    let official = (await readState(principal)).state;
    assert.equal(official.processes.find(item => item.id === 'proc-r78b').client, 'Cliente Teste', `${mode}: cliente oficial preservado`);
    assert.equal(official.tasks.find(item => item.id === 'task-r78b').title, 'Tarefa original', `${mode}: título oficial preservado`);
    assert.equal(official.contacts.find(item => item.id === 'contact-r78b').name, 'Contato Teste', `${mode}: contato oficial preservado`);

    // Exclusão por omissão de processo/tarefa/contato: negada e registros preservados.
    const omitted = structuredClone(view.state);
    omitted.processes = omitted.processes.filter(item => item.id !== 'proc-r78b');
    omitted.tasks = omitted.tasks.filter(item => item.id !== 'task-r78b');
    omitted.contacts = omitted.contacts.filter(item => item.id !== 'contact-r78b');
    saved = await flush(reader, (await readState(reader)).revision, omitted);
    assert.equal(saved.status, 200, `${mode}: exclusão responde 200`);
    assert.deepEqual([...(saved.body.discardedCollections || [])].sort(), ['contacts', 'processes', 'tasks'], `${mode}: exclusão descartada`);
    official = (await readState(principal)).state;
    assert.ok(official.processes.some(item => item.id === 'proc-r78b'), `${mode}: processo não excluído`);
    assert.ok(official.tasks.some(item => item.id === 'task-r78b'), `${mode}: tarefa não excluída`);
    assert.ok(official.contacts.some(item => item.id === 'contact-r78b'), `${mode}: contato não excluído`);

    // Criação de tarefa/contato/processo: negada e nada persistido.
    const fresh = await readState(reader);
    const created = structuredClone(fresh.state);
    created.tasks.push(baseTask('task-hack-r78b', 'proc-r78b', 'HACK_CRIADA'));
    created.contacts.push(baseContact('contact-hack-r78b'));
    created.processes.push({ ...baseProcess('proc-hack-r78b', reader.id), number: '5007800-99.2026.8.21.0001' });
    created.officeExpenses.push({ id: 'fin-hack-r78b', description: 'HACK', amount: 1, status: 'pendente', date: '2026-12-01', processId: 'proc-r78b' });
    saved = await flush(reader, fresh.revision, created);
    assert.equal(saved.status, 200, `${mode}: criação responde 200`);
    const discarded = saved.body.discardedCollections || [];
    for (const collection of ['processes', 'tasks', 'contacts', 'officeExpenses']) {
      assert.ok(discarded.includes(collection), `${mode}: ${collection} em discardedCollections`);
    }
    official = (await readState(principal)).state;
    assert.equal(official.tasks.some(item => item.id === 'task-hack-r78b'), false, `${mode}: tarefa nova não criada`);
    assert.equal(official.contacts.some(item => item.id === 'contact-hack-r78b'), false, `${mode}: contato novo não criado`);
    assert.equal(official.processes.some(item => item.id === 'proc-hack-r78b'), false, `${mode}: processo novo não criado`);
    assert.equal(official.officeExpenses.find(item => item.id === 'fin-r78b').amount, 100, `${mode}: despesa oficial preservada`);
    assert.equal(official.officeExpenses.some(item => item.id === 'fin-hack-r78b'), false, `${mode}: despesa nova não criada`);

    // Flush sem mudança não anuncia descarte.
    const clean = await readState(reader);
    saved = await flush(reader, clean.revision, clean.state);
    assert.equal(saved.status, 200, `${mode}: flush limpo 200`);
    assert.equal(Object.prototype.hasOwnProperty.call(saved.body, 'discardedCollections'), false, `${mode}: flush limpo sem descarte`);
  }

  // Regressão de papéis legítimos em enforced.
  response = await fetch(`${server.baseUrl}/api/office`, {
    method: 'PATCH', headers: jsonHeaders(principal.cookie, principal.csrf), body: JSON.stringify({ accessMode: 'enforced' })
  });
  assert.equal(response.status, 200, await response.text());

  const assocView = await readState(associate);
  assert.ok(assocView.state.tasks.some(item => item.id === 'task-assoc-r78b'), 'associada vê a própria tarefa');
  const assocEdit = structuredClone(assocView.state);
  assocEdit.tasks.find(item => item.id === 'task-assoc-r78b').title = 'Tarefa editada pela associada';
  assocEdit.tasks.push(baseTask('task-assoc-new-r78b', 'proc-assoc-r78b', 'Nova tarefa da associada'));
  saved = await flush(associate, assocView.revision, assocEdit);
  assert.equal(saved.status, 200);
  assert.equal((saved.body.discardedCollections || []).includes('tasks'), false, 'associada grava tarefa');
  let official = (await readState(principal)).state;
  assert.equal(official.tasks.find(item => item.id === 'task-assoc-r78b').title, 'Tarefa editada pela associada');
  assert.ok(official.tasks.some(item => item.id === 'task-assoc-new-r78b'), 'associada cria tarefa');

  const secView = await readState(secretary);
  assert.ok(secView.state.tasks.some(item => item.id === 'task-sec-r78b'), 'secretária vê a própria tarefa');
  const secEdit = structuredClone(secView.state);
  secEdit.tasks.find(item => item.id === 'task-sec-r78b').title = 'Tarefa editada pela secretaria';
  secEdit.contacts.push(baseContact('contact-sec-new-r78b'));
  saved = await flush(secretary, secView.revision, secEdit);
  assert.equal(saved.status, 200);
  assert.equal((saved.body.discardedCollections || []).includes('tasks'), false, 'secretária grava tarefa');
  assert.equal((saved.body.discardedCollections || []).includes('contacts'), false, 'secretária grava contato');
  official = (await readState(principal)).state;
  assert.equal(official.tasks.find(item => item.id === 'task-sec-r78b').title, 'Tarefa editada pela secretaria');
  assert.ok(official.contacts.some(item => item.id === 'contact-sec-new-r78b'), 'secretária cria contato');

  const internView = await readState(intern);
  assert.ok(internView.state.tasks.some(item => item.id === 'task-estag-r78b'), 'estagiário vê a tarefa atribuída');
  const internEdit = structuredClone(internView.state);
  internEdit.tasks.find(item => item.id === 'task-estag-r78b').title = 'Tarefa editada pelo estágio';
  saved = await flush(intern, internView.revision, internEdit);
  assert.equal(saved.status, 200);
  assert.equal((saved.body.discardedCollections || []).includes('tasks'), false, 'estagiário grava tarefa atribuída');
  official = (await readState(principal)).state;
  assert.equal(official.tasks.find(item => item.id === 'task-estag-r78b').title, 'Tarefa editada pelo estágio');

  const finView = await readState(finance);
  assert.ok(finView.state.officeExpenses.some(item => item.id === 'fin-r78b'), 'financeiro vê o lançamento');
  const finEdit = structuredClone(finView.state);
  finEdit.officeExpenses.find(item => item.id === 'fin-r78b').amount = 250;
  saved = await flush(finance, finView.revision, finEdit);
  assert.equal(saved.status, 200);
  assert.equal((saved.body.discardedCollections || []).includes('officeExpenses'), false, 'financeiro grava financeiro');
  official = (await readState(principal)).state;
  assert.equal(official.officeExpenses.find(item => item.id === 'fin-r78b').amount, 250, 'financeiro atualiza lançamento');

  // Admin/principal continua gravando tudo.
  const adminView = await readState(principal);
  const adminEdit = structuredClone(adminView.state);
  adminEdit.processes.find(item => item.id === 'proc-r78b').client = 'Cliente Teste Atualizado';
  saved = await flush(principal, adminView.revision, adminEdit);
  assert.equal(saved.status, 200);
  assert.equal((saved.body.discardedCollections || []).includes('processes'), false, 'admin grava processo');
  official = (await readState(principal)).state;
  assert.equal(official.processes.find(item => item.id === 'proc-r78b').client, 'Cliente Teste Atualizado');

  console.log('[PASS] P3-R78A-01: papel somente leitura não cria/edita/exclui; leitura 200; papéis legítimos preservados.');
  console.log('\n[PASS] hardening_r78b_readonly_role');
} finally {
  await server.stop();
}
process.exit(0);
