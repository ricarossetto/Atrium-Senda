/**
 * Rodada 40G — REV40F-OBS-01: a tarefa e a providência criadas de uma publicação usam o sigilo do cadastro do
 * mesmo acervo. O cadastro particular de alguém não esconde a tarefa do escritório nem abre a do processo
 * sigiloso, seja qual for a ordem da lista.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { registrationsLinkedTo } from '../lib/office/process-registrations.mjs';
import { isPublicationRestrictedIn } from '../lib/publications/publication-workflow.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const TITLE = 'Preparar manifestação sobre o laudo';
const NOTES = 'Orientação interna sintética';
const cnj = index => `50010${String(index).padStart(2, '0')}-11.2099.8.21.0001`;
const secrets = [{ restricted: true }, { secrecy: true }, { segredoJustica: true }, { isSecret: true }, { secrecyLevel: 1 }];

/**
 * Cadastros do número, a publicação e o que a tarefa deve ser: `aberta`, `restrita` ou `particular`. A
 * publicação cujo número só existe como particular já fica só com a dona dele.
 */
function scenarios(owner) {
  const own = { scope: 'private', privateOwnerUserId: owner };
  const office = (extra = {}) => ({ id: 'escritorio', scope: 'office', ...extra });
  const particular = (extra = {}) => ({ id: 'particular', ...own, ...extra });
  const list = [];
  const add = (name, processes, publication, expected) => {
    for (const ordered of processes.length > 1 ? [processes, processes.toReversed()] : [processes]) {
      const index = list.length; const number = cnj(index);
      list.push({
        name: `${name} (${ordered.map(item => item.id).join(', ')})`, expected, particular: !processes.some(item => item.scope === 'office') || publication.scope === 'private',
        processes: ordered.map(item => ({ ...item, id: `${item.id}-${index}`, number, title: 'Processo sintético' })),
        publication: { id: `pub-${index}`, externalId: `djen:${index}`, source: 'djen', title: 'Intimação', process: number, content: 'Texto sintético', treatmentStatus: 'untreated', ...publication, ...(publication.processId ? { processId: `${publication.processId}-${index}` } : {}) }
      });
    }
  };
  secrets.forEach((secret, index) => {
    const linked = index % 2 ? { processId: 'escritorio' } : {};
    add('escritório aberto, particular sigiloso', [office(), particular(secret)], { scope: 'office', ...linked }, 'aberta');
    add('escritório sigiloso, particular aberto', [office(secret), particular()], { scope: 'office', ...linked }, 'restrita');
  });
  add('escritório aberto, sem particular', [office()], { scope: 'office' }, 'aberta');
  add('escritório sigiloso, sem particular', [office({ restricted: true })], { scope: 'office' }, 'restrita');
  add('só o particular sigiloso tem o número', [particular({ restricted: true })], { scope: 'office' }, 'restrita');
  add('publicação sigilosa por si', [office(), particular()], { scope: 'office', segredoJustica: true }, 'restrita');
  add('publicação particular, escritório sigiloso', [office({ restricted: true }), particular()], { ...own }, 'particular');
  add('publicação particular, particular sigiloso', [office(), particular({ restricted: true })], { ...own }, 'restrita');
  return list;
}

test('REV40F-OBS-01: o sigilo vem do cadastro do mesmo acervo, e um cadastro sigiloso basta', () => {
  for (const { name, processes, publication, expected } of scenarios('dona')) {
    assert.equal(isPublicationRestrictedIn(processes, publication), expected === 'restrita', name);
  }
  const number = cnj(90);
  const publication = { id: 'pub', process: number, scope: 'office' };
  const open = { id: 'a', number, scope: 'office' }; const secret = { ...open, id: 'b', restricted: true };
  const deleted = { ...secret, id: 'c', captureSuppressed: true };
  for (const processes of [[open, secret], [secret, open]]) assert.equal(isPublicationRestrictedIn(processes, publication), true);
  for (const processes of [[open, deleted], [deleted, open]]) assert.equal(isPublicationRestrictedIn(processes, publication), false, 'o cadastro excluído não decide pelo ativo');
  assert.equal(isPublicationRestrictedIn([deleted], publication), true, 'só o excluído responde pelo número');
  assert.equal(isPublicationRestrictedIn([open], publication, secret), true, 'o processo escolhido também decide');
  assert.deepEqual([registrationsLinkedTo([open], {}), registrationsLinkedTo(null, publication), isPublicationRestrictedIn(null, publication)], [[], [], false]);
});

test('REV40F-OBS-01, por rota: tarefa e prazo da publicação aparecem para a equipe só quando o processo do escritório é aberto', async () => {
  const { context, people } = await officeWithMembers(['associada', 'estagiario']);
  try {
    const { titular, associada, estagiario } = people;
    const list = scenarios(associada.id);
    const base = (await titular.state()).state;
    await context.writeState({ ...base, processes: list.flatMap(item => item.processes), intimations: list.map(item => item.publication), tasks: [], agenda: [] });

    for (const { name, publication, expected, particular } of list) {
      const actor = particular ? associada : titular;
      const other = particular ? titular : associada;
      const suffix = publication.id;
      const send = async (route, body) => {
        const { revision } = await actor.state();
        const res = await actor.post(`/api/publications/${publication.id}/${route}`, { revision, ...body });
        assert.ok([200, 201].includes(res.status), `${name}: ${await res.clone().text()}`);
        return res.json();
      };
      const created = [
        (await send('task', { task: { id: `tarefa-${suffix}`, title: TITLE, description: NOTES } })).task,
        (await send('work-actions', { action: { id: `prazo-${suffix}`, type: 'deadline', title: TITLE, notes: NOTES, deadline: '2099-12-20' } })).entity,
        (await send('work-actions', { action: { id: `compromisso-${suffix}`, type: 'appointment', title: TITLE, notes: NOTES, date: '2099-12-20' } })).entity
      ];
      for (const record of created) {
        assert.equal(record.scope === 'private', expected !== 'aberta', `${name}: escopo de ${record.id}`);
        assert.equal(record.title === TITLE, expected !== 'restrita', `${name}: título de ${record.id}`);
        assert.equal(Boolean(record.restricted), expected === 'restrita', `${name}: ${record.id}`);
        if (expected === 'restrita') assert.equal(JSON.stringify(record).includes(NOTES), false, name);
      }
      const ids = created.map(record => record.id);
      const seen = async person => {
        const { state } = await person.state();
        return [...state.tasks, ...state.agenda].filter(item => ids.includes(item.id)).map(item => item.id).sort();
      };
      assert.deepEqual(await seen(actor), [...ids].sort(), `${name}: quem criou vê`);
      for (const person of [other, estagiario]) assert.deepEqual(await seen(person), expected === 'aberta' ? [...ids].sort() : [], `${name}: ${person.name}`);
      const { state } = await estagiario.state();
      assert.equal(state.intimations.some(item => item.id === publication.id), !particular, `${name}: publicação para a equipe`);
      if (particular) assert.equal((await other.post(`/api/publications/${publication.id}/task`, { revision: (await other.state()).revision, task: { title: TITLE } })).status, 404, name);
    }
  } finally {
    await context.end();
  }
});
