/**
 * ATRIUM — Execução da captura do Domicílio Eletrônico NO SERVIDOR.
 *
 * O ATRIUM é cloud-first: a captura não depende de instalação local. Este módulo
 * roda no processo do servidor (como o sweep do eproc), usando o Certificado A1
 * do cofre do workspace para autenticar no SSO do PDPJ/Jus.br em navegador
 * headless, lê a sessão da própria página e chama a API oficial somente leitura.
 *
 * Contrato:
 * - somente leitura: nunca informa ciência, nunca peticiona, nunca escreve no portal;
 * - a janela (7 dias na primeira captura por workspace, 2 dias nos ciclos) e a
 *   normalização são autoridade do servidor (`domicilio-sync-state.mjs`);
 * - sem A1 configurado o ciclo é `SKIPPED_NO_CERTIFICATE` (nunca sucesso presumido);
 * - se o portal exigir interação humana (CAPTCHA/2FA), o resultado é
 *   `HUMAN_ACTION_REQUIRED` e nada é contornado;
 * - o resultado nunca inclui PII: apenas contagens, datas e códigos.
 */
import { mkdir } from 'node:fs/promises';
import { plural } from '../../plural.mjs';
import path from 'node:path';
import { createModernizedPfx } from '../a1-sandbox.mjs';
import { authenticatePjeSession } from '../pje/auth/pdpj-auth.mjs';
import { createPrivateIdentityStateAccess } from '../identity-state-partition.mjs';
import { mergeExternalIntimations } from '../../publications/intimation-merge.mjs';
import { createDomicilioClient } from './domicilio-client.mjs';
import { resolveDomicilioSession } from './domicilio-session.mjs';
import { normalizeDomicilioBatch } from './domicilio-normalizer.mjs';
import { captureDomicilioFromPortal, mapPortalItemToDomicilio } from './domicilio-portal.mjs';
import { sanitizeDomicilioError } from './domicilio-errors.mjs';
import { computeDomicilioWindow, markDomicilioCaptured, markDomicilioPending, readDomicilioSyncState } from './domicilio-sync-state.mjs';

export const DOMICILIO_PORTAL_URL = 'https://portaldeservicos.pdpj.jus.br/';
export const DOMICILIO_SSO_ORIGINS = Object.freeze([
  'https://sso.cloud.pje.jus.br',
  'https://portaldeservicos.pdpj.jus.br',
  'https://gateway.cloud.pje.jus.br',
  'https://www.jus.br'
]);

/**
 * Descritor do portal para a máquina de autenticação PDPJ já usada por eproc/PJe
 * (`authenticatePjeSession`): login por Certificado A1, conta PDPJ (CPF + senha)
 * e 2FA TOTP, com detecção de estado e orçamento de transições.
 */
export const DOMICILIO_AUTH_PORTAL = Object.freeze({
  id: 'domicilio-eletronico',
  url: DOMICILIO_PORTAL_URL,
  trustedAuthOrigins: Object.freeze(['https://sso.cloud.pje.jus.br', 'https://sso.acesso.gov.br']),
  authenticatedSelectors: Object.freeze(['text=/account_circle/i', 'text=/Página Inicial/i']),
  authenticatedUrlPatterns: Object.freeze(['^https://portaldeservicos\\.pdpj\\.jus\\.br/(home|central-comunicacoes)'])
});

function sanitizeError(error) {
  return sanitizeDomicilioError(error);
}

/**
 * Recusa de autenticação que exige pessoa (CAPTCHA, 2FA, credencial recusada,
 * estado de login não reconhecido): erro classificado pela máquina PDPJ
 * (`errorCode`) ou com `humanRequired`. Erro sem classificação (rede, navegador)
 * ou `AUTH-TIMEOUT` sem pedido humano é falha técnica.
 */
export function isDomicilioAuthBlocker(error) {
  if (error?.humanRequired === true) return true;
  const code = typeof error?.errorCode === 'string' ? error.errorCode : '';
  return Boolean(code) && code !== 'AUTH-TIMEOUT';
}

/**
 * Egress opcional para o servidor: alguns portais do PDPJ recusam IPs de nuvem
 * (403). Quando `DOMICILIO_PROXY_URL` (ou `PORTAL_PROXY_URL`) está configurado, o
 * navegador do runner sai por esse proxy; sem ele, o bloqueio é declarado.
 */
export function resolveDomicilioProxy(env = process.env, explicit = undefined) {
  const raw = explicit !== undefined ? explicit : (env.DOMICILIO_PROXY_URL || env.PORTAL_PROXY_URL || '');
  const value = String(raw || '').trim();
  if (!value) return null;
  const proxy = { server: value };
  const username = String(env.DOMICILIO_PROXY_USERNAME || env.PORTAL_PROXY_USERNAME || '').trim();
  const password = String(env.DOMICILIO_PROXY_PASSWORD || env.PORTAL_PROXY_PASSWORD || '');
  if (username) proxy.username = username;
  if (password) proxy.password = password;
  return proxy;
}

function isPortalBlockedPage(title, body) {
  const text = `${title || ''} ${body || ''}`.toLowerCase();
  return /403 forbidden|access denied|acesso negado|request blocked|not acceptable for this server/.test(text);
}

function extractOabCandidate(oabValue, ufValue = '') {
  const raw = String(oabValue || '').trim();
  const uf = String(
    ufValue
      || raw.match(/OAB\s*[/-]?\s*([A-Z]{2})/i)?.[1]
      || raw.match(/^([A-Z]{2})\s*[-/]?\s*\d/i)?.[1]
      || raw.match(/[-/\s]([A-Z]{2})$/i)?.[1]
      || ''
  ).trim().toUpperCase();
  const numero = raw.replace(/\D/g, '');
  return /^[A-Z]{2}$/.test(uf) && numero ? { uf, numero } : null;
}

/**
 * @param {object} deps
 * @param {object} deps.credentialManager cofre do workspace (A1)
 * @param {object} deps.securityManager usado pelo PFX modernizado e pelo state
 * @param {string} deps.dataDirectory diretório de dados do workspace
 * @param {Function} deps.persistIntimations persistência oficial (server-side)
 * @param {Function} [deps.launchPersistentContext] injetável para teste
 */
export function createDomicilioRunner({
  credentialManager,
  securityManager,
  dataDirectory,
  persistIntimations,
  readStateEnvelope = null,
  saveState = null,
  planIdentityRuns = null,
  launchPersistentContext = null,
  createClient = null,
  modernizePfx = null,
  authenticateSession = null,
  captureFromPortal = null,
  resolveOab = null,
  proxy = undefined,
  allowHostPjeOffice = false,
  logger = console,
  now = () => new Date()
} = {}) {
  if (!credentialManager || typeof credentialManager.getCertificateSecrets !== 'function') {
    throw new TypeError('Cofre judicial é obrigatório para o runner do Domicílio.');
  }
  if (!dataDirectory) throw new TypeError('Diretório de dados do workspace é obrigatório.');

  const client = createClient ? createClient() : createDomicilioClient();

  const runSingle = async ({ headed = false, identity = null, onProgress = () => {} } = {}) => {
    const identityId = String(identity?.id || '').trim();
    const usesOwnIdentity = Boolean(identityId) && identityId !== 'office-primary';
    if (identity?.scope === 'private' && !String(identity?.holderUserId || '').trim()) {
      throw Object.assign(new Error('Certificado particular sem dono definido.'), { code: 'IDENTITY_OWNER_REQUIRED' });
    }

    const startedAt = now();
    const state = await readDomicilioSyncState(dataDirectory, usesOwnIdentity ? { identityId } : undefined);
    const window = computeDomicilioWindow(state, { now: startedAt });

    // Credenciais isoladas por identidade: nunca cai no certificado, conta ou TOTP do escritório.
    const certificate = usesOwnIdentity
      ? (typeof credentialManager.getIdentityCertificateSecrets === 'function'
        ? await credentialManager.getIdentityCertificateSecrets(identityId).catch(() => null)
        : null)
      : await credentialManager.getCertificateSecrets().catch(() => null);
    const accountCredentials = typeof credentialManager.getPortalCredentials === 'function'
      ? await (usesOwnIdentity
        ? credentialManager.getPortalCredentials('domicilio-eletronico', identityId)
        : credentialManager.getPortalCredentials('domicilio-eletronico')).catch(() => null)
      : null;
    const totpSecret = typeof credentialManager.getPortalTotpSecret === 'function'
      ? await (usesOwnIdentity
        ? credentialManager.getPortalTotpSecret('domicilio-eletronico', identityId)
        : credentialManager.getPortalTotpSecret('domicilio-eletronico')).catch(() => null)
      : null;
    if (!certificate?.path && !(accountCredentials?.username && accountCredentials?.password)) {
      return {
        status: 'SKIPPED_NO_CREDENTIALS',
        window,
        resumo: { recebidas: 0, normalizadas: 0 },
        error: {
          code: 'DOMICILIO_CREDENTIALS_MISSING',
          message: usesOwnIdentity
            ? 'Configure o Certificado A1 ou a conta PDPJ deste certificado para a captura no servidor.'
            : 'Configure o Certificado A1 ou a conta PDPJ (CPF + senha + 2FA) deste escritório para a captura no servidor.'
        }
      };
    }

    let context = null;
    let modernCert = null;
    try {
      onProgress({ phase: 'auth', action: 'Autenticando no Domicílio Eletrônico (Certificado A1 ou conta PDPJ)...' });
      const modernize = modernizePfx || createModernizedPfx;
      // PFX com passphrase vazia ('') é válido: só a ausência da senha impede o uso.
      modernCert = certificate?.path && certificate?.passphrase != null
        ? await modernize({ pfxPath: certificate.path, passphrase: certificate.passphrase })
        : null;
      const launch = launchPersistentContext || (async (dir, options) => {
        const { chromium } = await import('playwright');
        return chromium.launchPersistentContext(dir, options);
      });
      const profileDir = path.join(
        dataDirectory,
        'browser-profiles',
        usesOwnIdentity ? `domicilio-eletronico-${identityId}` : 'domicilio-eletronico'
      );
      await mkdir(profileDir, { recursive: true });
      const proxyConfig = resolveDomicilioProxy(process.env, proxy);
      context = await launch(profileDir, {
        headless: !headed,
        viewport: { width: 1440, height: 960 },
        locale: 'pt-BR',
        timezoneId: 'America/Sao_Paulo',
        // WAF do portal recusa o UA `HeadlessChrome`: identificação de navegador real.
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        ...(proxyConfig ? { proxy: proxyConfig } : {}),
        ...(modernCert ? {
          clientCertificates: DOMICILIO_SSO_ORIGINS.map(origin => ({
            origin,
            pfxPath: modernCert.modernPath,
            passphrase: modernCert.modernPassphrase
          }))
        } : {}),
        args: ['--renderer-process-limit=1', '--disable-gpu', '--disable-software-rasterizer', '--js-flags=--max-old-space-size=192']
      });

      const page = context.pages()[0] || (await context.newPage());

      // Bloqueio de rede/WAF (403) é transitório no portal: repete uma vez antes de
      // declarar PORTAL_BLOCKED — comprovado em produção (403 seguido de 200).
      let blockedInfo = null;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        await page.goto(DOMICILIO_PORTAL_URL, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => {});
        await page.waitForTimeout(2_000);
        const probe = await page.evaluate(() => ({
          title: document.title || '',
          body: (document.body?.innerText || '').slice(0, 400)
        })).catch(() => ({ title: '', body: '' }));
        if (!isPortalBlockedPage(probe.title, probe.body)) { blockedInfo = null; break; }
        blockedInfo = true;
        if (attempt < 2) {
          onProgress({ phase: 'auth', action: 'Portal respondeu 403 (WAF transitório); repetindo em 30s...' });
          await page.waitForTimeout(30_000);
        }
      }
      if (blockedInfo) {
        return {
          status: 'PORTAL_BLOCKED',
          window,
          resumo: { recebidas: 0, normalizadas: 0 },
          error: {
            code: 'DOMICILIO_PORTAL_BLOCKED',
            message: proxyConfig
              ? 'O portal do Domicílio Eletrônico recusou o acesso mesmo pelo proxy configurado (403). Nenhuma leitura foi feita.'
              : 'O portal do Domicílio Eletrônico recusou o acesso deste servidor (403). Configure DOMICILIO_PROXY_URL com uma saída aceita pelo portal para a captura no servidor.'
          }
        };
      }

      // Login pela máquina de autenticação PDPJ já usada por eproc/PJe: certificado
      // A1, conta PDPJ (CPF + senha) e 2FA TOTP, com detecção de estado e orçamento.
      const capturePortal = captureFromPortal || captureDomicilioFromPortal;
      let session = await resolveDomicilioSession(page, { client }).catch(() => null);
      let authenticated = Boolean(session);
      if (!session) {
        const authenticate = authenticateSession || authenticatePjeSession;
        const authenticateWithRetry = async args => {
          try {
            return await authenticate(args);
          } catch (firstError) {
            // CAPTCHA, 2FA ou credencial recusada: repetir dobraria tentativas e
            // arriscaria bloqueio da conta gov.br/PDPJ. Só falha técnica repete.
            if (isDomicilioAuthBlocker(firstError)) throw firstError;
            onProgress({ phase: 'auth', action: 'Domicílio: autenticação oscilou; repetindo o login...' });
            await page.goto(DOMICILIO_PORTAL_URL, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => {});
            await page.waitForTimeout(3_000).catch(() => {});
            return await authenticate(args);
          }
        };
        let authResult = null;
        try {
          authResult = await authenticateWithRetry({
            page,
            portal: DOMICILIO_AUTH_PORTAL,
            credentials: {
              username: accountCredentials?.username || accountCredentials?.cpf || '',
              password: accountCredentials?.password || '',
              totpSecret: totpSecret || ''
            },
            budget: { timeoutMs: 180_000, settleMs: 2_000, unknownTolerance: 6 },
            allowPjeOfficeHelper: Boolean(allowHostPjeOffice && !usesOwnIdentity),
            onEvent: event => onProgress({ phase: 'auth', action: `Domicílio: ${event.kind}` })
          });
          authenticated = authResult?.ok === true;
        } catch (authError) {
          onProgress({ phase: 'auth', action: 'Domicílio: autenticação não confirmou.' });
          // Rede, navegador ou tempo esgotado não é recusa de login: declara falha
          // técnica sanitizada. CAPTCHA/2FA/credencial recusada seguem como ação humana.
          if (!isDomicilioAuthBlocker(authError)) {
            const sanitized = sanitizeError({ code: 'DOMICILIO_AUTH_FAILED' });
            logger.warn?.(`[Domicílio] Falha técnica na autenticação: ${sanitized.message}`);
            return { status: 'FAILED', window, resumo: { recebidas: 0, normalizadas: 0 }, error: sanitized };
          }
        }
      }
      if (!authenticated) {
        return {
          status: 'HUMAN_ACTION_REQUIRED',
          window,
          resumo: { recebidas: 0, normalizadas: 0 },
          error: {
            code: 'DOMICILIO_LOGIN_REQUIRED',
            message: 'O portal exigiu interação humana (CAPTCHA/2FA) ou recusou as credenciais configuradas. Nada foi contornado.'
          }
        };
      }

      // Captura pela Central de Comunicações (same-origin): a própria página fornece
      // o Bearer e o texto INTEGRAL de cada comunicação.
      let oab = null;
      if (usesOwnIdentity) {
        oab = extractOabCandidate(identity?.holderOab, identity?.holderOabUf);
        if (!oab && typeof credentialManager.getJudicialIdentity === 'function') {
          const storedIdentity = await credentialManager.getJudicialIdentity(identityId).catch(() => null);
          oab = extractOabCandidate(storedIdentity?.holderOab, storedIdentity?.holderOabUf);
        }
        if (!oab) {
          oab = extractOabCandidate(accountCredentials?.oab, accountCredentials?.uf);
        }
        if (!oab && typeof resolveOab === 'function') {
          oab = await resolveOab(identity).catch(() => null);
        }
      } else {
        oab = typeof resolveOab === 'function' ? await resolveOab().catch(() => null) : null;
      }
      onProgress({ phase: 'capture', action: `Coletando comunicações de ${window.dataInicio} a ${window.dataFim}...` });
      await markDomicilioPending(dataDirectory, { window, ...(usesOwnIdentity ? { identityId } : {}) });
      const capture = await capturePortal(page, {
        ufOab: oab?.uf || '',
        numeroOab: oab?.numero || '',
        dataInicio: window.dataInicio,
        dataFim: window.dataFim,
        onProgress
      });
      if (capture.status !== 'ok' && capture.status !== 'partial') {
        const code = capture.error?.code || 'DOMICILIO_CAPTURE_FAILED';
        return {
          status: code === 'DOMICILIO_OAB_MISSING' ? 'SKIPPED_NO_OAB' : 'FAILED',
          window,
          resumo: { recebidas: 0, normalizadas: 0 },
          error: sanitizeError(capture.error || { code })
        };
      }

      const batch = normalizeDomicilioBatch((capture.items || []).map(mapPortalItemToDomicilio), { collectedAt: new Date(startedAt).toISOString() });
      if (batch.resumo.recebidas > 0 && batch.intimations.length === 0) {
        const currentState = await readDomicilioSyncState(dataDirectory, usesOwnIdentity ? { identityId } : undefined);
        logger.warn?.(`[Domicílio] lote sem comunicação válida (${batch.resumo.recebidas} recebidas); janela mantida para nova tentativa.`);
        return {
          status: 'FAILED',
          window,
          resumo: batch.resumo,
          persisted: null,
          state: currentState,
          error: sanitizeError({ code: 'DOMICILIO_NO_VALID_COMMUNICATIONS' })
        };
      }
      let persisted = null;
      if (batch.intimations.length > 0) {
        const identityRef = usesOwnIdentity
          ? { id: identityId, scope: identity.scope, holderUserId: identity.holderUserId || '' }
          : null;
        if (usesOwnIdentity && identity?.scope === 'private' && typeof readStateEnvelope === 'function' && typeof saveState === 'function') {
          const privateAccess = createPrivateIdentityStateAccess({
            readStateEnvelope,
            saveState,
            ownerUserId: identity.holderUserId
          });
          if (typeof persistIntimations === 'function') {
            persisted = await persistIntimations(batch.intimations, {
              trigger: 'domicilio',
              identity: identityRef,
              stateAccess: privateAccess,
              readStateEnvelope: privateAccess.readStateEnvelope,
              saveState: privateAccess.saveState
            });
          } else {
            const envelope = await privateAccess.readStateEnvelope();
            const currentState = envelope?.state && typeof envelope.state === 'object' ? envelope.state : {};
            const nextState = {
              ...currentState,
              intimations: mergeExternalIntimations(
                Array.isArray(currentState.intimations) ? currentState.intimations : [],
                batch.intimations
              )
            };
            persisted = await privateAccess.saveState(nextState, envelope?.revision ?? null);
          }
        } else if (typeof persistIntimations === 'function') {
          persisted = await persistIntimations(
            batch.intimations,
            identityRef ? { trigger: 'domicilio', identity: identityRef } : { trigger: 'domicilio' }
          );
        }
      }
      if (capture.status === 'partial') {
        logger.warn?.(`[Domicílio] leitura parcial (${batch.resumo.normalizadas} ${plural(batch.resumo.normalizadas, 'comunicação', 'comunicações')}) na janela ${window.dataInicio} a ${window.dataFim}; janela mantida para nova tentativa.`);
        return {
          status: 'PARTIAL',
          window,
          resumo: batch.resumo,
          persisted,
          state,
          error: sanitizeError(capture.error || { code: 'DOMICILIO_CENTRAL_PARTIAL' })
        };
      }
      const persistedOk = persisted === true || persisted?.persisted === true || persisted?.reason === 'NO_CHANGES';
      if (batch.intimations.length > 0 && !persistedOk) {
        const currentState = await readDomicilioSyncState(dataDirectory, usesOwnIdentity ? { identityId } : undefined);
        logger.warn?.('[Domicílio] leitura concluída, mas a persistência oficial não confirmou a gravação; janela mantida para nova tentativa.');
        return {
          status: 'FAILED',
          window,
          resumo: batch.resumo,
          persisted: persisted ?? null,
          state: currentState,
          error: sanitizeError({ code: 'DOMICILIO_PERSIST_FAILED' })
        };
      }
      const marked = await markDomicilioCaptured(dataDirectory, {
        now: startedAt,
        window,
        recebidas: batch.resumo.recebidas,
        normalizadas: batch.resumo.normalizadas,
        ...(usesOwnIdentity ? { identityId } : {})
      });
      logger.log?.(`[Domicílio] ok: ${batch.resumo.normalizadas} ${plural(batch.resumo.normalizadas, 'comunicação', 'comunicações')} na janela ${window.dataInicio} a ${window.dataFim}.`);
      return {
        status: 'COMPLETED',
        window,
        resumo: batch.resumo,
        persisted,
        state: marked,
        error: null
      };
    } catch (error) {
      const sanitized = sanitizeError(error);
      logger.warn?.(`[Domicílio] Falha na captura: ${sanitized.message}`);
      return { status: 'FAILED', window, resumo: { recebidas: 0, normalizadas: 0 }, error: sanitized };
    } finally {
      if (context) { try { await context.close(); } catch { /* contexto já encerrado */ } }
      if (modernCert?.cleanup) { try { await modernCert.cleanup(); } catch { /* arquivo já removido */ } }
    }
  };

  const run = async ({ headed = false, identity = null, onProgress = () => {} } = {}) => {
    if (identity) {
      return await runSingle({ headed, identity, onProgress });
    }
    const primaryResult = await runSingle({ headed, identity: null, onProgress });
    if (typeof planIdentityRuns !== 'function') {
      return primaryResult;
    }
    const runs = await Promise.resolve(planIdentityRuns()).catch(() => []);
    const identityRuns = [];
    for (const planned of Array.isArray(runs) ? runs : []) {
      if (!planned?.id || planned.id === 'office-primary') continue;
      try {
        const idResult = await runSingle({ headed, identity: planned, onProgress });
        identityRuns.push({
          identityId: planned.id,
          scope: planned.scope || 'office',
          status: idResult.status,
          window: idResult.window || null,
          resumo: idResult.resumo || { recebidas: 0, normalizadas: 0 },
          error: idResult.error || null
        });
      } catch (error) {
        const sanitized = sanitizeError(error);
        logger.warn?.(`[Domicílio] Identidade ${planned.id} falhou: ${sanitized.message}`);
        identityRuns.push({
          identityId: planned.id,
          scope: planned.scope || 'office',
          status: 'FAILED',
          window: null,
          resumo: { recebidas: 0, normalizadas: 0 },
          error: sanitized
        });
      }
    }
    return { ...primaryResult, identityRuns };
  };

  return { run };
}
