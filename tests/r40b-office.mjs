/** Escritório sintético com vários perfis, para as suítes da rodada 40B. */
import assert from 'node:assert/strict';

import { postJson } from './helpers.mjs';
import { office, PASSWORD } from './r39-office.mjs';

const MEMBER_PASSWORD = 'Senha-Membro-R40B-2026!';

export const ROLES = Object.freeze({
  gestor: { officeRoleId: 'office_manager', memberKind: 'lawyer' },
  operacoes: { officeRoleId: 'operations', memberKind: 'staff' },
  socio: { officeRoleId: 'partner', memberKind: 'lawyer' },
  associada: { officeRoleId: 'associate', memberKind: 'lawyer' },
  contratada: { officeRoleId: 'contractor', memberKind: 'lawyer' },
  paralegal: { officeRoleId: 'paralegal', memberKind: 'staff' },
  estagiario: { officeRoleId: 'intern', memberKind: 'staff' },
  secretaria: { officeRoleId: 'secretary', memberKind: 'staff' },
  financeiro: { officeRoleId: 'finance', memberKind: 'staff' }
});

/** `people.titular` e um por perfil pedido: `{ id, name, get, post, state, save }`. */
export async function officeWithMembers(names, options = {}) {
  const context = await office(options);
  const person = (name, id, headers) => ({
    name,
    id,
    headers,
    get: route => fetch(context.url(route), { headers }),
    json: async route => (await fetch(context.url(route), { headers })).json(),
    post: (route, body = {}) => postJson(context.url(route), body, headers),
    state: async () => (await fetch(context.url('/api/state'), { headers })).json(),
    async save(edit) {
      const { state, revision } = await this.state();
      const res = await this.post('/api/state', { state: edit(state) || state, revision });
      assert.equal(res.status, 200, `${name}: ${await res.clone().text()}`);
      return res.json();
    }
  });
  const people = {};
  const pending = [];
  for (const name of names) {
    const username = `${name}.r40b`;
    let res = await context.post('/api/auth/register', { username, displayName: `Pessoa Teste ${name}`, email: `${username}@example.test`, password: MEMBER_PASSWORD, ...ROLES[name] });
    const created = await res.json();
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(created)}`);
    res = await postJson(context.url('/api/auth/register/verify'), { setupToken: created.setupToken, skipMfa: true });
    assert.equal(res.status, 200, `${name}: ${await res.clone().text()}`);
    pending.push({ name, username });
  }
  const { users } = await (await context.get('/api/auth/users')).json();
  for (const { name, username } of pending) {
    const { id } = users.find(user => user.username === username);
    let res = await context.post('/api/auth/users/manage', { userId: id, status: 'active', password: PASSWORD });
    assert.equal(res.status, 200, `${name}: ${await res.clone().text()}`);
    res = await postJson(context.url('/api/auth/login'), { username, password: MEMBER_PASSWORD });
    const body = await res.json();
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(body)}`);
    people[name] = person(name, id, { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': body.csrfToken });
  }
  const owner = users.find(user => user.username === 'titular.r39');
  people.titular = person('titular', owner.id, context.headers);
  return { context, people };
}

/** Ambiente sem rede externa nem processo Python, para as suítes que disparam coleta. */
export function offlineEnv(extra = {}) {
  return {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${new URL('./r40b-offline.mjs', import.meta.url).href}`.trim(),
    PYTHON_PATH: '/caminho-inexistente/python',
    PLAYWRIGHT_BROWSERS_PATH: '/caminho-inexistente/navegadores',
    ...extra
  };
}
