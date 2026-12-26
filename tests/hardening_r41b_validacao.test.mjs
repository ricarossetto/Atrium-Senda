/**
 * Rodadas 41B e 41C — R41A-P3-06 e REV41B-OBS-08: o servidor recusa data e horário que não existem em tarefa e compromisso novos, sem impedir
 * que o acervo antigo abra e seja salvo.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { impossibleMomentProblem } from '../lib/state-record-rules.mjs';
import { baseState, office } from './r39-office.mjs';

const task = (id, more = {}) => ({ id, title: `Tarefa ${id}`, status: 'triagem', ...more });

test('R41A-P3-06: regra de data e horário por campo', () => {
  for (const value of ['2099-02-31', 'abc', '31/02/2099', '2099-13-01', 20990101, {}]) {
    for (const field of ['fatalDeadline', 'deadline', 'date']) assert.ok(impossibleMomentProblem('tasks', task('t', { [field]: value })), `${field}: ${JSON.stringify(value)}`);
    for (const field of ['date', 'endDate']) assert.ok(impossibleMomentProblem('agenda', task('a', { [field]: value })), `${field}: ${JSON.stringify(value)}`);
  }
  for (const value of ['99:99', '24:00', '10:60', 'abc', 930, '14h60min', '25h30min', '14:00-25:00', '99:99-15:00', '14:00-', '-15:00', '14:00-15:00-16:00', '14:00min', '14:0015:00']) for (const field of ['time', 'endTime']) assert.ok(impossibleMomentProblem('agenda', task('a', { [field]: value })), `${field}: ${value}`);
  for (const value of ['', null, undefined, '2096-02-29', '2099-02-28T10:00:00-03:00']) assert.equal(impossibleMomentProblem('tasks', task('t', { deadline: value })), null, String(value));
  for (const value of ['', null, undefined, '00:00', '9:30', '23:59', '10:15:30', '14h', '10h30', '14h30min', '9h05m', '14 h', '14:00-15:00', '14:00 – 15:30', '14h às 15h30min', '9:30 até 10:00', '14h-15h']) assert.equal(impossibleMomentProblem('agenda', task('a', { time: value })), null, String(value));
  assert.equal(impossibleMomentProblem('processes', { date: 'abc' }), null, 'outras coleções têm regra própria');
  assert.equal(impossibleMomentProblem('agenda', { externalId: 'fonte:1', time: 'Sessão virtual' }), null, 'evento da fonte externa vem como a fonte escreveu');
  assert.equal(impossibleMomentProblem('tasks', task('t', { deadline: 'abc' }), { deadline: 'abc' }), null, 'valor que já estava gravado');
  assert.match(impossibleMomentProblem('tasks', task('t', { deadline: '2099-02-31' })), /^Prazo da tarefa inválido em “Tarefa t”: "2099-02-31"\. Corrija e salve de novo\.$/);
  assert.match(impossibleMomentProblem('agenda', task('a', { date: '31/02/2099' })), /^Data inválida em “Tarefa a”/);
});

test('R41A-P3-06: a gravação recusa o valor novo, e o registro antigo abre, é editado e continua sendo salvo', async () => {
  const context = await office();
  try {
    await context.stop();
    await context.writeState(baseState({
      tasks: [task('antiga', { deadline: '2099-02-31', time: '99:99' })],
      agenda: [{ id: 'serie', title: 'Reunião antiga', date: '2099-03-02', time: '25:00', recurrence: { frequency: 'weekly', interval: 1 } }]
    }));
    await context.start();
    await context.login();
    const opened = await context.state();
    assert.equal(opened.stateStatus ?? 'READY', 'READY');
    assert.equal(opened.state.tasks[0].deadline, '2099-02-31');

    await context.save(state => ({ ...state, tasks: state.tasks.map(item => ({ ...item, title: 'Tarefa renomeada' })) }));
    // A ocorrência avulsa traz o horário antigo da série.
    await context.save(state => ({ ...state, agenda: [...state.agenda, { id: 'avulsa', title: 'Reunião antiga', date: '2099-03-10', time: '25:00', recurrence: { exceptionOf: 'serie', occurrenceDate: '2099-03-09' } }] }));

    const { state, revision } = await context.state();
    assert.equal(state.tasks[0].title, 'Tarefa renomeada');
    for (const [collection, record, message] of [
      ['tasks', task('nova', { deadline: '2099-02-31' }), /^Prazo da tarefa inválido/],
      ['tasks', { ...state.tasks[0], deadline: '2099-02-30' }, /^Prazo da tarefa inválido/],
      ['agenda', { id: 'evento', title: 'Audiência Teste', date: '2099-03-01', time: '99:99' }, /^Horário inválido em “Audiência Teste”/]
    ]) {
      const next = { ...state, [collection]: [...state[collection].filter(item => item.id !== record.id), record] };
      const res = await context.post('/api/state', { state: next, revision });
      const body = await res.json();
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(body.message, message);
      assert.equal((await context.state()).revision, revision, 'nada foi gravado');
    }
  } finally {
    await context.end();
  }
});
