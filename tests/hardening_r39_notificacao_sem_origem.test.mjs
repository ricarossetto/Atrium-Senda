/**
 * Rodada 39B — notificação de conclusão sem tarefa de origem: R39A-P3-04.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { NotificationDatabase, TASK_COMPLETION_RETENTION_DAYS } from '../lib/notifications/db.mjs';
import { office } from './r39-office.mjs';

test('R39A-P3-04: excluir a tarefa tira a notificação da tela e apaga o conteúdo guardado', async () => {
  const context = await office();
  const inbox = async () => (await (await context.get('/api/notifications/inbox')).json()).notifications;
  const until = async check => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const items = await inbox();
      if (check(items)) return items;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return inbox();
  };
  try {
    const process = { id: 'proc-r39', number: '5001234-12.2099.8.21.0001', client: 'CLIENTE-SENTINELA-R39', title: 'Processo sintético' };
    const open = ['t-some', 't-lixeira', 't-fica'].map(id => ({ id, title: `Tarefa ${id}`, status: 'andamento', priority: 'normal', process: process.number, processId: process.id, client: process.client }));
    await context.save(state => ({ ...state, processes: [process], tasks: open }));
    await context.save(state => ({ ...state, tasks: state.tasks.map(task => ({ ...task, status: 'concluida', completedAt: new Date().toISOString() })) }));
    const before = await until(items => items.length === 3);
    assert.equal(before.length, 3, 'as três conclusões aparecem');
    assert.ok(before.every(item => item.detail.includes(process.number)));

    // Tarefa excluída, tarefa na lixeira e tarefa que continua, com o processo já excluído.
    await context.save(state => ({
      ...state, processes: [], contacts: [],
      tasks: state.tasks.filter(task => task.id !== 't-some').map(task => task.id === 't-lixeira'
        ? { ...task, deletedAt: new Date().toISOString() }
        : { ...task, title: 'Título atual', process: '', processId: '', client: '' })
    }));
    const after = await inbox();
    assert.deepEqual(after.map(item => item.taskId), ['t-fica']);
    assert.equal(after[0].title, 'Título atual');
    assert.doesNotMatch(JSON.stringify(after), /SENTINELA|5001234/, 'a cópia antiga do cliente e do processo não aparece');

    await context.stop();
    const manager = await context.crypto();
    const db = new NotificationDatabase({ dbPath: path.join(context.dataDirectory, 'notifications.sqlite'), securityManager: manager });
    const kept = db.db.prepare("SELECT payload FROM notification_events WHERE event_type = 'TASK_COMPLETED'").all().map(row => JSON.parse(db.decryptField(row.payload)).taskId);
    db.close();
    assert.deepEqual(kept.sort(), ['t-fica', 't-lixeira'], 'o evento da tarefa excluída sai do banco');
  } finally {
    await context.end();
  }
});

test('R39A-P3-04: notificação de conclusão tem prazo de guarda e não afeta outros eventos', () => {
  const db = new NotificationDatabase({ inMemory: true });
  const workspaceId = 'ws-r39';
  const record = (id, eventType) => db.recordEvent({ workspaceId, eventType, fingerprint: id, payload: { taskId: id, title: id, audienceUserIds: ['u1'] } });
  for (const id of ['antiga', 'recente']) record(id, 'TASK_COMPLETED');
  record('publicacao-antiga', 'PUBLICATION_NEW');
  const old = new Date(Date.now() - (TASK_COMPLETION_RETENTION_DAYS + 1) * 86_400_000).toISOString();
  db.db.prepare("UPDATE notification_events SET created_at = ? WHERE fingerprint IN ('antiga', 'publicacao-antiga')").run(old);
  assert.deepEqual(db.listTaskCompletionInbox(workspaceId, { userId: 'u1' }).map(item => item.taskId), ['recente'], 'vencida já não aparece');
  assert.equal(db.purgeTaskCompletionEvents(workspaceId), 1);
  assert.deepEqual(db.db.prepare('SELECT fingerprint FROM notification_events ORDER BY fingerprint').all().map(row => row.fingerprint), ['publicacao-antiga', 'recente']);
  db.close();
});
