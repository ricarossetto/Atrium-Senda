/**
 * Rodada 39B — avisos do provedor de e-mail: R39A-P2-03 (nada se perde) e R39A-P3-02 (situação só avança).
 *
 * 100% Node puro, zero Chromium/Playwright, zero rede, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';

import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { createOpaqueTag } from '../lib/notifications/routing-tags.mjs';
import { processResendWebhook } from '../lib/notifications/webhook-handler.mjs';

const SECRET = 'segredo-sintetico-webhook-r39';
const TENANT = 'ws-r39-sintetico';
const RECIPIENT = 'destinatario@example.test';
const logger = { warn() {}, error() {} };

function scenario() {
  const db = new NotificationDatabase({ inMemory: true });
  const outbox = db.enqueueOutbox({ workspaceId: TENANT, eventType: 'PUBLICATION_NEW', recipient: RECIPIENT, payload: {}, idempotencyKey: `chave-${randomBytes(4).toString('hex')}` });
  const deliver = (type, { id = `evt-${randomBytes(6).toString('hex')}`, emailId = 'msg-r39', data = {}, at = new Date().toISOString() } = {}) => {
    const rawBody = JSON.stringify({
      type, created_at: at,
      data: { email_id: emailId, tags: { atrium_tenant: createOpaqueTag(TENANT, SECRET), atrium_outbox: createOpaqueTag(outbox.id, SECRET) }, ...data }
    });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac('sha256', Buffer.from(SECRET, 'utf8')).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
    return processResendWebhook({
      rawBody, secret: SECRET, logger, getTenantDb: () => db,
      headers: { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` }
    });
  };
  return {
    db, outbox, deliver,
    delivery: () => db.db.prepare('SELECT * FROM notification_deliveries WHERE outbox_id = ?').get(outbox.id),
    events: () => db.db.prepare('SELECT count(*) AS n FROM notification_webhook_events').get().n
  };
}
const bounce = { data: { bounce: { type: 'Permanent', message: 'caixa inexistente' } } };

test('R39A-P2-03: devolução que chega antes do registro da entrega é pedida de novo e vale no reenvio', async () => {
  const { db, outbox, deliver, delivery, events } = scenario();
  const early = await deliver('email.bounced', { id: 'evt-cedo', ...bounce });
  assert.equal(early.status, 503, 'o provedor precisa reenviar');
  assert.equal(early.reason, 'DELIVERY_NOT_READY');
  assert.equal(events(), 0, 'o evento não é consumido');

  db.markOutboxSent(outbox.id, { providerMessageId: 'msg-r39' });
  const again = await deliver('email.bounced', { id: 'evt-cedo', ...bounce });
  assert.equal(again.status, 200);
  assert.equal(again.duplicate, undefined);
  assert.equal(delivery().status, 'BOUNCED');
  assert.equal(db.isSuppressed(RECIPIENT), true, 'o endereço inválido é bloqueado');

  const replay = await deliver('email.bounced', { id: 'evt-cedo', ...bounce });
  assert.equal(replay.duplicate, true, 'depois de aplicado, o reenvio é repetição');
  assert.equal(events(), 1);
  db.close();
});

test('R39A-P2-03: falha do banco no meio desfaz tudo, e o reenvio é processado', async () => {
  const { db, outbox, deliver, delivery, events } = scenario();
  db.markOutboxSent(outbox.id, { providerMessageId: 'msg-r39' });
  const addSuppression = db.addSuppression;
  db.addSuppression = () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); };
  const failed = await deliver('email.bounced', { id: 'evt-busy', ...bounce });
  assert.equal(failed.status, 503);
  assert.equal(failed.reason, 'EVENT_NOT_PERSISTED');
  assert.equal(events(), 0, 'evento desfeito');
  assert.equal(delivery().status, 'SENT', 'entrega desfeita');

  db.addSuppression = addSuppression;
  assert.equal((await deliver('email.bounced', { id: 'evt-busy', ...bounce })).status, 200);
  assert.equal(delivery().status, 'BOUNCED');
  assert.equal(db.isSuppressed(RECIPIENT), true);
  db.close();
});

test('R39A-P2-03: envio encerrado sem entrega registrada ainda bloqueia o endereço devolvido', async () => {
  const { db, outbox, deliver, events } = scenario();
  db.markOutboxFailed(outbox.id, 'resposta do provedor perdida');
  assert.equal((await deliver('email.bounced', bounce)).status, 200, 'não pede reenvio para sempre');
  assert.equal(events(), 1);
  assert.equal(db.isSuppressed(RECIPIENT), true);
  db.close();
});

test('R39A-P2-03: devolução transitória não bloqueia, e e-mail de outra entrega é recusado sem consumir o evento', async () => {
  const { db, outbox, deliver, delivery, events } = scenario();
  db.markOutboxSent(outbox.id, { providerMessageId: 'msg-r39' });
  const other = await deliver('email.bounced', { emailId: 'msg-de-outra-entrega', ...bounce });
  assert.equal(other.status, 409);
  assert.equal(other.reason, 'PROVIDER_MESSAGE_ID_MISMATCH');
  assert.equal(events(), 0);
  assert.equal(delivery().status, 'SENT');
  await deliver('email.bounced', { data: { bounce: { type: 'Transient' } } });
  assert.equal(delivery().status, 'BOUNCED');
  assert.equal(db.isSuppressed(RECIPIENT), false);
  db.close();
});

test('R39A-P3-02: a situação só avança, em qualquer ordem de chegada', async () => {
  const cases = [
    [['email.delivered', 'email.sent'], 'DELIVERED'],
    [['email.delivered', 'email.delivery_delayed'], 'DELIVERED'],
    [['email.complained', 'email.delivered'], 'COMPLAINED'],
    [['email.complained', 'email.bounced', 'email.sent'], 'COMPLAINED'],
    [['email.bounced', 'email.delivered'], 'BOUNCED'],
    [['email.sent', 'email.delivery_delayed', 'email.delivered', 'email.complained'], 'COMPLAINED']
  ];
  for (const [types, expected] of cases) {
    const { db, outbox, deliver, delivery } = scenario();
    db.markOutboxSent(outbox.id, { providerMessageId: 'msg-r39' });
    for (const type of types) assert.equal((await deliver(type, type === 'email.bounced' ? bounce : {})).status, 200);
    assert.equal(delivery().status, expected, types.join(' → '));
    assert.equal(db.getStats().delivery[expected], 1, 'a estatística acompanha');
    if (types.includes('email.delivered')) assert.ok(delivery().delivered_at, 'a data da entrega é guardada mesmo sem mudar a situação');
    if (types.includes('email.complained')) assert.equal(db.isSuppressed(RECIPIENT), true);
    db.close();
  }
});
