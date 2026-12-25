/** Titular e estágio com sessão aberta em um servidor de teste recém-criado. */
import assert from 'node:assert/strict';

import { postJson } from './helpers.mjs';

const OWNER_PASSWORD = 'Senha-Titular-R39B-2026!';
const INTERN_PASSWORD = 'Senha-Estagio-R39B-2026!';

export async function signInOwnerAndIntern(server) {
  let res = await postJson(`${server.baseUrl}/api/auth/setup`, { username: 'titular.r39r3', displayName: 'Advogada Teste', email: 'titular.r39r3@example.test', password: OWNER_PASSWORD });
  const { setupToken } = await res.json();
  res = await postJson(`${server.baseUrl}/api/auth/setup/verify`, { setupToken, skipMfa: true });
  const owner = { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await res.json()).csrfToken };

  const username = 'estagio.r39r3';
  res = await postJson(`${server.baseUrl}/api/auth/register`, { username, displayName: 'Estagiário Teste', email: `${username}@example.test`, password: INTERN_PASSWORD, officeRoleId: 'intern' }, owner);
  await postJson(`${server.baseUrl}/api/auth/register/verify`, { setupToken: (await res.json()).setupToken, skipMfa: true });
  const { users } = await (await fetch(`${server.baseUrl}/api/auth/users`, { headers: owner })).json();
  await postJson(`${server.baseUrl}/api/auth/users/manage`, { userId: users.find(user => user.username === username).id, status: 'active', password: OWNER_PASSWORD }, owner);
  res = await postJson(`${server.baseUrl}/api/auth/login`, { username, password: INTERN_PASSWORD });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return { owner, intern: { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': body.csrfToken } };
}
