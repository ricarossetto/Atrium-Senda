/** Dados e servidor sintéticos das suítes de gravação da rodada 40I. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { officeWithMembers } from './r40b-office.mjs';

export const CNJ = '5006666-12.2099.8.21.0001';
export const RESERVED = 'ZZDONA CLIENTE';
export const OFFICE_CLIENT = 'Empresa Escritório Teste';
export const own = owner => ({ scope: 'private', privateOwnerUserId: owner });
export const officeProcess = { id: 'p-escritorio', number: CNJ, client: '', scope: 'office', assignmentStatus: 'assigned' };
export const ownProcess = owner => ({ id: 'p-dona', number: CNJ, client: RESERVED, contactId: 'c-dona', ...own(owner) });
export const ownContact = owner => ({ id: 'c-dona', name: RESERVED, contactRole: 'cliente', relatedProcessNumbers: [CNJ], ...own(owner) });
export const task = (id, more = {}) => ({ id, title: `Tarefa ${id}`, status: 'triagem', client: '', scope: 'office', ...more });
export const publication = (id, more = {}) => ({ id, externalId: `djen:${id}`, source: 'djen', title: 'Intimação', text: 'Texto sintético', treatmentStatus: 'untreated', client: '', scope: 'office', ...more });

/** Escritório com `read` e `write` no arquivo gravado e `inBothModes`, que repete o caso em cada modo de acesso. */
export async function scenario(run, roles = ['associada', 'gestor'], options = {}) {
  const { context, people } = await officeWithMembers(roles, options);
  try {
    const cipher = await context.crypto();
    const read = async () => JSON.parse(cipher.decrypt(JSON.parse(await readFile(context.stateFile, 'utf8')).encrypted));
    const write = async parts => { await context.writeState({ ...await read(), terms: [], leads: [], communications: [], processes: [], contacts: [], tasks: [], intimations: [], agenda: [], ...structuredClone(parts) }); };
    const inBothModes = async each => {
      for (const mode of ['shadow', 'enforced']) {
        const res = await fetch(context.url('/api/office'), { method: 'PATCH', headers: { ...people.titular.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessMode: mode }) });
        assert.equal(res.status, 200, await res.clone().text());
        await each(mode);
      }
    };
    await run({ context, people, read, write, inBothModes });
  } finally {
    await context.end();
  }
}
