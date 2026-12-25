import { WebhookVerifier } from './webhook-verifier.mjs';
import { resolveOpaqueTag } from './routing-tags.mjs';

const STATUS_BY_EVENT = Object.freeze({
  'email.sent': 'SENT',
  'email.delivered': 'DELIVERED',
  'email.delivery_delayed': 'DELAYED',
  'email.bounced': 'BOUNCED',
  'email.complained': 'COMPLAINED',
  'email.failed': 'FAILED',
  'email.suppressed': 'SUPPRESSED'
});

/**
 * Extracts routing tags from Resend webhook payload.
 * Resend payload tags can be an array [{ name, value }] or an object.
 */
export function extractWebhookTags(body) {
  const result = {};
  if (!body || typeof body !== 'object') return result;

  const rawTags = body.data?.tags;
  if (Array.isArray(rawTags)) {
    for (const t of rawTags) {
      if (t && t.name && t.value) {
        result[t.name] = String(t.value);
      }
    }
  } else if (rawTags && typeof rawTags === 'object') {
    for (const [k, v] of Object.entries(rawTags)) {
      result[k] = String(v);
    }
  }

  return result;
}

/**
 * Processes incoming Resend webhooks with strict tenant routing and provider correlation.
 * Never searches sequentially across all tenant databases.
 */
export async function processResendWebhook({
  rawBody,
  headers,
  getTenantDb, // (tenantId) => NotificationDatabase | Promise<NotificationDatabase>
  verifier = null,
  secret = null,
  logger = console
}) {
  const activeVerifier = verifier || new WebhookVerifier({ secret });

  // 1. Cryptographic and temporal verification (Raw Body, Svix headers)
  let verifyResult;
  try {
    verifyResult = activeVerifier.verify({ payload: rawBody, headers });
  } catch (err) {
    logger.warn?.(`[WebhookHandler] Falha de verificação criptográfica: ${err.message}`);
    return {
      status: 400,
      ok: false,
      error: 'Assinatura ou timestamp do webhook inválido.'
    };
  }

  // 2. Parse verified payload
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, ok: false, error: 'JSON inválido no corpo do webhook.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 400, ok: false, error: 'Corpo do webhook deve ser um objeto JSON.' };
  }

  const eventType = parsed.type; // e.g. 'email.delivered', 'email.bounced', 'email.suppressed'
  const emailId = parsed.data?.email_id || parsed.data?.id;

  // 3. Extract and validate routing tags
  const tags = extractWebhookTags(parsed);
  const rawTenantTag = tags.atrium_tenant;
  const rawOutboxTag = tags.atrium_outbox;

  if (!rawTenantTag || !rawOutboxTag) {
    logger.warn?.(`[WebhookHandler] Webhook ignorado: tags de roteamento ausentes (email_id: ${emailId || 'unknown'})`);
    return {
      status: 422,
      ok: false,
      ignored: true,
      reason: 'ROUTING_TAGS_MISSING'
    };
  }

  const routingSecret = secret || activeVerifier.secret || process.env.RESEND_WEBHOOK_SECRET || '';
  const tenantId = resolveOpaqueTag(rawTenantTag, routingSecret);
  const outboxId = resolveOpaqueTag(rawOutboxTag, routingSecret);

  if (!tenantId) {
    logger.warn?.(`[WebhookHandler] Webhook ignorado: atrium_tenant adulterado ou inválido`);
    return {
      status: 403,
      ok: false,
      ignored: true,
      reason: 'INVALID_TENANT_TAG'
    };
  }

  if (!outboxId) {
    logger.warn?.(`[WebhookHandler] Webhook ignorado: atrium_outbox adulterado ou inválido`);
    return {
      status: 403,
      ok: false,
      ignored: true,
      reason: 'INVALID_OUTBOX_TAG'
    };
  }

  // 4. Resolve strictly the target tenant database
  let tenantDb;
  try {
    tenantDb = typeof getTenantDb === 'function' ? await getTenantDb(tenantId) : null;
  } catch (err) {
    logger.error?.(`[WebhookHandler] Falha ao abrir banco do tenant ${tenantId}: ${err.message}`);
    return {
      status: 503,
      ok: false,
      error: 'Banco de dados do tenant temporariamente indisponível.'
    };
  }

  if (!tenantDb) {
    logger.warn?.(`[WebhookHandler] Tenant ${tenantId} não encontrado no sistema.`);
    return {
      status: 404,
      ok: false,
      ignored: true,
      reason: 'TENANT_NOT_FOUND'
    };
  }

  // 5. Verify outbox record exists in target tenant
  const outboxItem = tenantDb.getOutboxItemById(outboxId);
  if (!outboxItem) {
    logger.warn?.(`[WebhookHandler] Outbox item ${outboxId} não localizado no tenant ${tenantId}.`);
    return {
      status: 404,
      ok: false,
      ignored: true,
      reason: 'OUTBOX_NOT_FOUND'
    };
  }

  // 6. Registro do evento, conferência da entrega e atualização, em uma única transação.
  let result;
  try {
    result = tenantDb.processWebhookEvent({
      eventId: verifyResult.svixId,
      eventType,
      payload: parsed,
      outboxId,
      providerMessageId: emailId || null,
      status: STATUS_BY_EVENT[eventType] || null,
      timestamp: parsed.created_at || new Date().toISOString(),
      error: parsed.data?.bounce?.message || parsed.data?.error || null,
      bounce: parsed.data?.bounce || null
    });
  } catch (err) {
    // Nada foi gravado. O 503 faz o provedor reenviar o mesmo evento.
    logger.error?.(`[WebhookHandler] Evento ${eventType} não gravado: ${err?.code || err?.message}`);
    return { status: 503, ok: false, retry: true, reason: 'EVENT_NOT_PERSISTED' };
  }

  if (result.mismatch) {
    logger.warn?.(`[WebhookHandler] Correlação inválida: provider_message_id esperado (${result.expected}) difere de email_id recebido (${emailId})`);
    return {
      status: 409,
      ok: false,
      ignored: true,
      reason: 'PROVIDER_MESSAGE_ID_MISMATCH'
    };
  }
  if (result.notReady) {
    logger.warn?.(`[WebhookHandler] Evento ${eventType} chegou antes do registro da entrega; aguardando reenvio do provedor.`);
    return { status: 503, ok: false, retry: true, reason: 'DELIVERY_NOT_READY' };
  }
  if (result.duplicate) {
    return {
      status: 200,
      ok: true,
      duplicate: true,
      message: 'Evento de webhook já processado anteriormente.'
    };
  }

  return {
    status: 200,
    ok: true,
    processed: true,
    tenantId,
    outboxId,
    eventType
  };
}
