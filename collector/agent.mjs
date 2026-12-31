import { readFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTotp, SecurityManager } from '../lib/security.mjs';
import { JudicialSessionManager, SESSION_STATUS } from '../lib/judicial/session-manager.mjs';
import { createModernizedPfx } from '../lib/judicial/a1-sandbox.mjs';
import { getAuthAdapter, AUTH_STRATEGIES } from '../lib/judicial/auth-adapters.mjs';
import { computeNextRefresh, isRefreshDue, sanitizeJudicialError } from '../lib/judicial/managed-connectivity.mjs';
import { collectDjen } from './adapters/djen.mjs';
import { collectDatajud } from './adapters/datajud.mjs';
import { collectPje } from './adapters/pje.mjs';
import { openEprocProcessDetails, downloadAndOrganizeProcessDocuments, isEprocSessionActive } from './adapters/eproc.mjs';
import { captureDomicilioRaw } from './adapters/domicilio.mjs';
import { readDomicilioSession } from '../lib/judicial/domicilio/domicilio-session.mjs';
import { authStateRequiresHumanAction, classifyJudicialAuthState, findAuthenticatedJudicialPage, JUDICIAL_AUTH_STATES } from './auth-state.mjs';
import { resolveAgentWorkspace } from '../lib/collectors/collector-context.mjs';
import { looksLikeSecrecySignal } from '../lib/judicial/secrecy-signal.mjs';
import { normalizeBounded } from '../lib/bounded-normalize.mjs';
import { saoPauloDateOnly } from '../lib/publications/publication-funnel-weekly.mjs';
import { parseStrictDateOnly } from '../lib/core/strict-date.mjs';

let cachedChromium = null;
async function loadChromium() {
  if (!cachedChromium) {
    const pw = await import('playwright');
    cachedChromium = pw.chromium;
  }
  return cachedChromium;
}

const COLLECTOR_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(COLLECTOR_DIR);
let workspaceContext;
try {
  workspaceContext = resolveAgentWorkspace({ env: process.env, root: ROOT });
} catch (error) {
  console.error(`[coletor] Contexto de workspace inválido: ${error.message}`);
  process.exit(1);
}
const workspaceId = workspaceContext.workspaceId;
const DATA_DIR = workspaceContext.dataDir;
const IS_DEFAULT_WORKSPACE = workspaceContext.isDefault;
const ALLOW_GLOBAL_FALLBACKS = workspaceContext.allowGlobalFallbacks;
const JUDICIAL_INTEGRATIONS_FILE = path.join(DATA_DIR, 'judicial-integrations.json');
const PROCESS_RE = /\b\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}\b/;
const DATE_RE = /\b(\d{2})\/(\d{2})\/(\d{4})\b/;
const KEEP_BROWSER_PROFILE = /^(?:1|true|yes|on)$/i.test(String(process.env.ATRIUM_KEEP_BROWSER_PROFILE || ''));

await loadEnv(path.join(ROOT, '.env'));
if (IS_DEFAULT_WORKSPACE) await loadEnv(path.join(ROOT, '.env.collector'));
if (!IS_DEFAULT_WORKSPACE && !process.env.COLLECTOR_INGEST_TOKEN) {
  console.error('[coletor] Workspace não-default exige token do coletor pareado (COLLECTOR_INGEST_TOKEN).');
  process.exit(1);
}
const judicialSecrets = await loadJudicialSecrets();
const sessionManager = new JudicialSessionManager({ dataDirectory: DATA_DIR });
await sessionManager.init();

const CENTRAL_URL = process.env.CENTRAL_URL || 'http://127.0.0.1:4173';
const headless = process.env.COLLECTOR_HEADLESS !== undefined
  ? String(process.env.COLLECTOR_HEADLESS).toLowerCase() === 'true'
  : (!process.env.DISPLAY && process.platform !== 'win32');
const interactive = String(process.env.COLLECTOR_INTERACTIVE ?? 'true').toLowerCase() === 'true';
const loginWaitMs = Math.max(0, Number(process.env.LOGIN_WAIT_SECONDS || 900)) * 1000;
const judicialIdentityId = String(process.env.JUDICIAL_IDENTITY_ID || 'office-primary').replace(/[^a-zA-Z0-9_-]/g, '_');
const configFile = existsSync(path.join(COLLECTOR_DIR, 'portals.json')) ? path.join(COLLECTOR_DIR, 'portals.json') : path.join(COLLECTOR_DIR, 'portals.example.json');
const config = JSON.parse(await readFile(configFile, 'utf8'));
// H3: termos e identidades monitoradas vêm do estado do workspace (injetados pelo servidor),
// nunca do catálogo global de portais quando o workspace os define.
const runtimeTermsRaw = String(process.env.ATRIUM_JUDICIAL_TERMS || '').trim();
if (runtimeTermsRaw) {
  try {
    const parsedTerms = JSON.parse(runtimeTermsRaw);
    if (Array.isArray(parsedTerms) && parsedTerms.length) {
      config.monitoredTerms = parsedTerms;
      config.monitoredTerm = { ...(config.monitoredTerm || {}), ...parsedTerms[0] };
      const primaryTerm = parsedTerms.find(term => term?.uf && term?.num) || parsedTerms[0];
      for (const portal of config.portals || []) {
        if (portal.strategy === 'djen' && primaryTerm?.uf && primaryTerm?.num) {
          portal.ufOab = primaryTerm.uf;
          portal.numeroOab = primaryTerm.num;
        }
      }
    }
  } catch { console.warn('[coletor] ATRIUM_JUDICIAL_TERMS inválido; mantendo catálogo local.'); }
}
const runtimeOabUf = String(process.env.JUDICIAL_OAB_UF || '').trim().toUpperCase();
const runtimeOabNumber = String(process.env.JUDICIAL_OAB_NUMBER || '').replace(/\D/g, '');
if (runtimeOabUf && runtimeOabNumber) {
  config.monitoredTerm = {
    ...(config.monitoredTerm || {}),
    registration: `OAB/${runtimeOabUf} ${runtimeOabNumber}`,
    oabUf: runtimeOabUf,
    oabNumber: runtimeOabNumber
  };
  for (const portal of config.portals || []) {
    if (portal.strategy === 'djen') {
      portal.ufOab = runtimeOabUf;
      portal.numeroOab = runtimeOabNumber;
    }
  }
}
const requestedPortalIds = new Set(String(process.env.COLLECTOR_PORTAL_IDS || '').split(',').map(value => value.trim()).filter(Boolean));
const portals = (config.portals || []).filter(portal => requestedPortalIds.size ? requestedPortalIds.has(portal.id) : portal.enabled);

if (!portals.length) throw new Error('Nenhum portal habilitado em collector/portals.json.');

const publicPortals = portals.filter(portal => ['djen', 'datajud'].includes(portal.strategy));
const preBrowserPortals = publicPortals.filter(portal => portal.strategy === 'djen');
const postBrowserPortals = publicPortals.filter(portal => portal.strategy === 'datajud');
const browserPortals = portals.filter(portal => !['djen', 'datajud'].includes(portal.strategy));

const payload = { events: [], tasks: [], intimations: [], processes: [], contacts: [], sources: [], documents: [] };
const existingProcessNumbers = await loadExistingProcessNumbers();

const activeCleanupTasks = new Set();
let signalShuttingDown = false;
async function runSignalCleanup(signal) {
  if (signalShuttingDown) return;
  signalShuttingDown = true;
  for (const cleanup of [...activeCleanupTasks].reverse()) {
    try { await cleanup(); } catch {}
  }
  activeCleanupTasks.clear();
  process.exit(signal === 'SIGINT' ? 130 : 143);
}
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    runSignalCleanup(sig).catch(() => process.exit(1));
  });
}

try {
  for (const portal of preBrowserPortals) await collectPublicPortal(portal, payload);

  for (const portal of browserPortals) {
    const previousSession = await sessionManager.getSessionStatus('agent-local', portal.id, judicialIdentityId);
    if (!requestedPortalIds.size && !isRefreshDue(previousSession)) {
      payload.sources.push(source(portal, previousSession.status === SESSION_STATUS.CONNECTED ? 'ok' : 'attention', previousSession.lastCheckedAt, `Próxima atualização gerenciada: ${previousSession.nextRefreshAt || 'aguardando intervenção humana'}.`));
      continue;
    }
    const profileDir = sessionManager.getProfileDir('agent-local', portal.id, judicialIdentityId);
    await mkdir(profileDir, { recursive: true });
    let releaseLock = null;
    let modernCertCleanup = null;
    let context = null;
    let removeProfileOnExit = true;
    let cleanedUp = false;
    const cleanupPortalResources = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (context) { try { await context.close(); } catch {} context = null; }
      if (modernCertCleanup) { try { await modernCertCleanup(); } catch {} modernCertCleanup = null; }
      if (removeProfileOnExit && !KEEP_BROWSER_PROFILE) {
        try { await rm(profileDir, { recursive: true, force: true }); } catch {}
      }
      if (releaseLock) { try { releaseLock(); } catch {} releaseLock = null; }
    };
    activeCleanupTasks.add(cleanupPortalResources);

    try {
      releaseLock = await sessionManager.acquireLock('agent-local', portal.id, judicialIdentityId);
      const attemptedAt = new Date().toISOString();
      await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.AUTHENTICATING, {
        lastAttemptAt: attemptedAt,
        error: null,
        humanAction: null
      }, judicialIdentityId);
      const clientCerts = [];
      const envA1Path = ALLOW_GLOBAL_FALLBACKS ? process.env.A1_PFX_PATH : '';
      const authStrategy = portal.authStrategy || (
        portal.strategy === 'pje' ? AUTH_STRATEGIES.PJEOFFICE_LOCAL :
        (portal.strategy === 'eproc' && (portal.certificateMode === 'pfx-mtls' || portal.usesCertificate || judicialSecrets.certificate || envA1Path))
          ? AUTH_STRATEGIES.CLIENT_CERT_MTLS :
        portal.strategy === 'eproc' ? AUTH_STRATEGIES.CREDENTIALS_TOTP :
        AUTH_STRATEGIES.MANUAL_PERSISTENT_SESSION
      );
      // Sessão manual persistente depende do perfil em disco; nas demais o login é
      // automatizado por A1/TOTP e o perfil pode ser descartado ao fim do ciclo.
      removeProfileOnExit = authStrategy !== AUTH_STRATEGIES.MANUAL_PERSISTENT_SESSION;
      const authAdapter = getAuthAdapter(authStrategy);
      const portalCreds = judicialSecrets.portalCredentials?.[portal.id] || null;
      let totpSecret = judicialSecrets.totpSecrets?.[portal.id]?.secret
        || (ALLOW_GLOBAL_FALLBACKS && portal.autoTotpEnv ? process.env[portal.autoTotpEnv] : null);
      if (!totpSecret && ALLOW_GLOBAL_FALLBACKS && /eproc/i.test(portal.id)) {
        // Fallback restrito ao mesmo tribunal/escopo (ex.: tjrs-eproc-2g herda eproc-tjrs-1g);
        // nunca reaproveita o TOTP de outro tribunal, que geraria código inválido.
        const scopeToken = String(portal.credentialScope || portal.id).split('-')[0].toLowerCase();
        const matchingKey = Object.keys(judicialSecrets.totpSecrets || {})
          .find(k => k.toLowerCase().includes(scopeToken));
        if (matchingKey) totpSecret = judicialSecrets.totpSecrets[matchingKey].secret;
      }
      const credentials = portalCreds ? { ...portalCreds, totpSecret } : (totpSecret ? { totpSecret } : null);

      if (authStrategy === AUTH_STRATEGIES.CLIENT_CERT_MTLS || portal.usesCertificate || portal.certificateMode === 'pfx-mtls' || (portal.strategy === 'eproc' && (judicialSecrets.certificate || envA1Path))) {
        let pfxPath = judicialSecrets.certificate?.path || envA1Path;
        if (pfxPath && !path.isAbsolute(pfxPath)) {
          pfxPath = path.resolve(ROOT, pfxPath);
        }
        const passphrase = judicialSecrets.certificate?.passphrase || (ALLOW_GLOBAL_FALLBACKS ? process.env.A1_PFX_PASSPHRASE : null);
        if (pfxPath && passphrase && existsSync(pfxPath)) {
          try {
            const modernCert = await createModernizedPfx({ pfxPath, passphrase });
            modernCertCleanup = modernCert.cleanup;
            const candidateOrigins = new Set([
              new URL(portal.url).origin,
              ...(portal.trustedAuthOrigins || [])
            ]);
            if (/tjrs\.jus\.br/i.test(portal.url) || portal.id.includes('tjrs')) {
              candidateOrigins.add('https://keycloak-httpd-mtls.tjrs.jus.br');
            }
            for (const origin of candidateOrigins) {
              clientCerts.push({
                origin,
                pfxPath: modernCert.modernPath,
                passphrase: modernCert.modernPassphrase
              });
            }
          } catch (certErr) {
            console.warn(`[A1 Sandbox] Aviso ao modernizar PFX para ${portal.name}:`, certErr.message);
          }
        }
      }

  const chromium = await loadChromium();
  context = await chromium.launchPersistentContext(profileDir, {
    headless,
    viewport: { width: 1440, height: 960 },
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    clientCertificates: clientCerts.length ? clientCerts : undefined,
    args: ['--renderer-process-limit=1', '--disable-gpu', '--disable-software-rasterizer', '--js-flags=--max-old-space-size=192']
  });

      const collection = await collectPortal(context, portal, payload, authAdapter, credentials);
      if (collection.state === SESSION_STATUS.ACTION_REQUIRED) {
        await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.ACTION_REQUIRED, {
          lastAttemptAt: attemptedAt,
          nextRefreshAt: null,
          failureCount: Number(previousSession.failureCount || 0),
          humanAction: collection.humanAction,
          error: null
        }, judicialIdentityId);
      } else if (collection.state === SESSION_STATUS.ERROR) {
        const failureCount = Number(previousSession.failureCount || 0) + 1;
        await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.ERROR, {
          lastAttemptAt: attemptedAt,
          nextRefreshAt: computeNextRefresh({ failureCount }),
          failureCount,
          error: collection.error,
          humanAction: null
        }, judicialIdentityId);
      } else {
        const completedAt = new Date().toISOString();
        await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.CONNECTED, {
          lastAttemptAt: attemptedAt,
          lastSuccessfulSyncAt: completedAt,
          nextRefreshAt: computeNextRefresh({ success: true }),
          failureCount: 0,
          humanAction: null,
          error: null
        }, judicialIdentityId);
      }
    } catch (portalError) {
      const failureCount = Number(previousSession.failureCount || 0) + 1;
      const safeError = sanitizeJudicialError(portalError);
      console.error(`Erro na coleta do portal ${portal.name}:`, safeError);
      await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.ERROR, {
        lastAttemptAt: new Date().toISOString(),
        nextRefreshAt: computeNextRefresh({ failureCount }),
        failureCount,
        error: safeError,
        humanAction: null
      }, judicialIdentityId);
    } finally {
      await cleanupPortalResources();
      activeCleanupTasks.delete(cleanupPortalResources);
    }
  }

  for (const portal of postBrowserPortals) await collectPublicPortal(portal, payload);
  const response = await fetch(`${CENTRAL_URL}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.COLLECTOR_INGEST_TOKEN ? { Authorization: `Bearer ${process.env.COLLECTOR_INGEST_TOKEN}` } : {}),
      ...(process.env.ATRIUM_WORKSPACE_ID ? { 'X-ATRIUM-Workspace-ID': process.env.ATRIUM_WORKSPACE_ID } : {})
    },
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw new Error(`A Central recusou a coleta (HTTP ${response.status}).`);
  const result = await response.json();
  console.log(`Coleta concluída: ${result.imported} registro(s) recebido(s) pela Central.`);
} catch (error) { throw error; }

async function collectPublicPortal(portal, target) {
  const previousSession = await sessionManager.getSessionStatus('agent-local', portal.id, judicialIdentityId);
  if (!requestedPortalIds.size && !isRefreshDue(previousSession)) {
    target.sources.push(source(portal, previousSession.status === SESSION_STATUS.CONNECTED ? 'ok' : 'attention', previousSession.lastCheckedAt, `Próxima atualização gerenciada: ${previousSession.nextRefreshAt || 'aguardando intervenção humana'}.`));
    return;
  }

  const checkedAt = new Date().toISOString();
  let releaseLock = null;
  try {
    releaseLock = await sessionManager.acquireLock('agent-local', portal.id, judicialIdentityId);
    await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.AUTHENTICATING, {
      authStrategy: AUTH_STRATEGIES.PUBLIC,
      lastAttemptAt: checkedAt,
      error: null,
      humanAction: null
    }, judicialIdentityId);
    console.log(`Verificando ${portal.name}…`);
    if (portal.strategy === 'datajud') {
      const result = await collectDatajud(portal, config, target, { seedProcessNumbers: existingProcessNumbers });
      const status = result.complete ? 'ok' : 'attention';
      const refresh = result.refreshedKey ? ' Chave pública atualizada pela página oficial do CNJ.' : '';
      target.sources.push(source(portal, status, checkedAt, `${result.queried} processo(s) consultado(s) · ${result.found} localizado(s) · ${result.updated} atualizado(s) · ${result.failed} falha(s) · ${result.partial} resposta(s) parcial(is).${refresh}`));
    } else {
      const result = await collectDjen(portal, config, target);
      const status = result.complete ? 'ok' : 'attention';
      const completeness = result.complete ? '' : ' Coleta parcial; será repetida no próximo ciclo.';
      target.sources.push(source(portal, status, checkedAt, `${result.records} publicação(ões) única(s) entre ${result.start} e ${result.end}.${completeness}`));
    }
    const completedAt = new Date().toISOString();
    await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.CONNECTED, {
      authStrategy: AUTH_STRATEGIES.PUBLIC,
      lastAttemptAt: checkedAt,
      lastSuccessfulSyncAt: completedAt,
      nextRefreshAt: computeNextRefresh({ success: true }),
      failureCount: 0,
      humanAction: null,
      error: null
    }, judicialIdentityId);
  } catch (error) {
    const failureCount = Number(previousSession.failureCount || 0) + 1;
    const safeError = sanitizeJudicialError(error);
    target.sources.push(source(portal, 'error', checkedAt, safeError));
    await sessionManager.updateSessionStatus('agent-local', portal.id, SESSION_STATUS.ERROR, {
      authStrategy: AUTH_STRATEGIES.PUBLIC,
      lastAttemptAt: checkedAt,
      nextRefreshAt: computeNextRefresh({ failureCount }),
      failureCount,
      humanAction: null,
      error: safeError
    }, judicialIdentityId);
    console.error(`${portal.name}: ${safeError}`);
  } finally {
    if (releaseLock) releaseLock();
  }
}

async function collectPortal(context, portal, target, authAdapter = null, credentials = null) {
  const checkedAt = new Date().toISOString();
  const page = await context.newPage();
  let activePage = page;
  try {
    console.log(`Verificando ${portal.name}…`);
    if (authAdapter && authAdapter.strategy === AUTH_STRATEGIES.PJEOFFICE_LOCAL) {
      const pjeCheck = await authAdapter.checkHealth();
      if (!pjeCheck.available) {
        target.sources.push(source(portal, 'attention', checkedAt, 'PJeOffice Pro oficial não está respondendo em 127.0.0.1:8800. Inicie o aplicativo e autentique novamente.'));
        return { state: SESSION_STATUS.ACTION_REQUIRED, humanAction: 'Abra o PJeOffice Pro e reconecte este portal.' };
      }
    }

    await page.goto(portal.dataUrl || portal.url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.waitForTimeout(2_000);

    if (await needsHumanAuthentication(activePage, portal)) {
      if (authAdapter) {
        try {
          await authAdapter.authenticate(context, activePage, portal, credentials);
        } catch (authErr) {
          console.warn(`[AuthAdapter] Tentativa automatizada em ${portal.name}:`, authErr.message);
        }
      }

      await activePage.waitForTimeout(2_000).catch(() => {});
      activePage = await findAuthenticatedPortalPage(context, portal, activePage) || activePage;
      if (interactive && !headless && (await needsHumanAuthentication(activePage, portal))) {
        console.log(`${portal.name}: conclua login, QR code, CAPTCHA ou 2FA na janela aberta. Aguardando até ${Math.round(loginWaitMs / 1000)} segundos…`);
        activePage = await waitForHumanAuthentication(context, activePage, portal, loginWaitMs) || activePage;
      }
      activePage = await findAuthenticatedPortalPage(context, portal, activePage) || activePage;
      if (await needsHumanAuthentication(activePage, portal)) {
        target.sources.push(source(portal, 'attention', checkedAt, 'Autenticação manual necessária; nenhuma tentativa de contornar CAPTCHA ou 2FA foi feita.'));
        return { state: SESSION_STATUS.ACTION_REQUIRED, humanAction: 'Conclua o login, CAPTCHA ou segundo fator no portal.' };
      }
    }

    if (portal.dataUrl && activePage.url() !== portal.dataUrl) {
      await activePage.goto(portal.dataUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await activePage.waitForTimeout(2_000);
    }

    if (portal.strategy === 'eproc') {
      const result = await collectEproc(activePage, portal, target);
      let autosDownloadFailures = 0;
      if (portal.downloadAutos || process.env.DOWNLOAD_AUTOS === 'true' || process.env.TARGET_CNJ) {
        const targetNumber = (process.env.TARGET_CNJ || '').replace(/\D/g, '');
        const procsToDownload = targetNumber
          ? (result.collectedProcesses || []).filter(p => p.number.replace(/\D/g, '').includes(targetNumber) || targetNumber.includes(p.number.replace(/\D/g, '')))
          : (result.collectedProcesses || []).slice(0, 5);

        for (const proc of procsToDownload) {
          try {
            console.log(`[eproc] Baixando autos do processo ${proc.number} (${proc.client})...`);
            await openEprocProcessDetails(activePage, proc.number);
            const downloadResult = await downloadAndOrganizeProcessDocuments(activePage, {
              cnj: proc.number,
              clientName: proc.client,
              // H3: autos de um workspace nunca caem no storage de outro/default.
              targetBaseDir: path.join(
                DATA_DIR,
                'storage',
                'processos',
                String(proc.client || 'Processos').replace(/[^\w.-]+/g, '_'),
                String(proc.number || '').replace(/[^\w.-]/g, '_')
              )
            });
            if (downloadResult?.files?.length && Array.isArray(target.documents)) {
              for (const f of downloadResult.files) {
                target.documents.push({
                  id: `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                  name: f.name,
                  originalName: f.name,
                  mime: 'application/pdf',
                  size: f.size || 1024,
                  createdAt: new Date().toISOString(),
                  ownerType: 'process',
                  ownerId: proc.number,
                  documentType: f.type === 'indice' ? 'Índice de Autos' : 'Peça Processual',
                  metadata: {
                    origin: 'eproc TJRS',
                    tags: ['eproc', 'autos', 'tjrs'],
                    localPath: f.path,
                    description: f.description || ''
                  }
                });
              }
            }
          } catch (dlErr) {
            autosDownloadFailures += 1;
            console.warn(`[eproc] Aviso ao baixar autos do processo ${proc.number}:`, dlErr.message);
          }
        }
      }
      const autosDetail = autosDownloadFailures > 0 ? ` · ${autosDownloadFailures} falha(s) ao baixar autos` : '';
      target.sources.push(source(
        portal,
        autosDownloadFailures > 0 ? 'attention' : 'ok',
        checkedAt,
        `${result.processes} processo(s) · ${result.deadlines} prazo(s) · ${result.pending} intimação(ões) pendente(s)${autosDetail}.`
      ));
      return { state: SESSION_STATUS.CONNECTED, counts: { ...result, autosDownloadFailures } };
    }

    if (portal.strategy === 'pje') {
      const result = await collectPje(activePage, portal, config, target);
      target.sources.push(source(portal, 'ok', checkedAt, `${result.processes} processo(s) · ${result.intimations} expediente(s), em modo somente leitura.`));
      return { state: SESSION_STATUS.CONNECTED, counts: result };
    }

    if (portal.strategy === 'domicilio') {
      // Redundância declarada: a janela é do servidor (7 dias na primeira captura por
      // workspace, 2 dias depois) e a normalização/persistência oficial também. O
      // coletor só lê a sessão do próprio usuário e envia os DTOs oficiais.
      const collectorHeaders = {
        'Content-Type': 'application/json',
        ...(process.env.COLLECTOR_INGEST_TOKEN ? { Authorization: `Bearer ${process.env.COLLECTOR_INGEST_TOKEN}` } : {}),
        ...(process.env.ATRIUM_WORKSPACE_ID ? { 'X-ATRIUM-Workspace-ID': process.env.ATRIUM_WORKSPACE_ID } : {})
      };
      const windowResponse = await fetch(`${CENTRAL_URL}/api/judicial/domicilio/window`, { headers: collectorHeaders });
      if (!windowResponse.ok) {
        throw new Error(`A Central não informou a janela do Domicílio (HTTP ${windowResponse.status}).`);
      }
      const window = (await windowResponse.json()).window;
      const capture = await captureDomicilioRaw(activePage, {
        dataInicio: window.dataInicio,
        dataFim: window.dataFim,
        maxPages: Number(portal.maxPages) || undefined
      });
      if (capture.status === 'sem-sessao') {
        target.sources.push(source(portal, 'attention', checkedAt, 'Sessão do Domicílio Eletrônico não localizada; autentique-se no portal para retomar a captura.'));
        return { state: SESSION_STATUS.ACTION_REQUIRED, humanAction: 'Autentique-se no Domicílio Eletrônico (PDPJ/Jus.br) na sessão deste navegador.' };
      }
      if (capture.status === 'failed') {
        target.sources.push(source(portal, 'error', checkedAt, capture.error?.message || 'Falha na captura do Domicílio Eletrônico.'));
        return { state: SESSION_STATUS.ERROR, error: capture.error?.message };
      }
      const ingestResponse = await fetch(`${CENTRAL_URL}/api/judicial/domicilio/ingest`, {
        method: 'POST',
        headers: collectorHeaders,
        body: JSON.stringify({ comunicacoes: capture.comunicacoes })
      });
      if (!ingestResponse.ok) {
        throw new Error(`A Central recusou a ingestão do Domicílio (HTTP ${ingestResponse.status}).`);
      }
      const ingested = await ingestResponse.json();
      const resumo = ingested.resumo || {};
      target.sources.push(source(
        portal,
        capture.status === 'partial' ? 'attention' : 'ok',
        checkedAt,
        `${resumo.recebidas || 0} comunicação(ões) na janela ${window.dataInicio} a ${window.dataFim} · ${resumo.normalizadas || 0} normalizada(s) · ${resumo.comReferenciaDePrazo || 0} com prazo declarado (referência) · ${resumo.comReferenciaDeCiencia || 0} com ciência declarada (referência).${capture.status === 'partial' ? ' Coleta parcial; repete no próximo ciclo.' : ''}`
      ));
      return { state: SESSION_STATUS.CONNECTED, counts: { recebidas: resumo.recebidas || 0, normalizadas: resumo.normalizadas || 0, paginas: capture.paginas || 0 } };
    }

    const selector = portal.itemSelector || 'table tbody tr';
    const items = await activePage.locator(selector).allInnerTexts();
    const unique = [...new Set(items.map(normalizeLine).filter(text => text.length > 5))].slice(0, Number(portal.maxItems || 500));
    if (portal.strategy === 'processes') collectProcesses(unique, portal, target);
    else if (portal.strategy === 'intimations') collectIntimations(unique, portal, target);
    else collectTasks(unique, portal, target);
    target.sources.push(source(portal, 'ok', checkedAt, `${unique.length} item(ns) visível(is) analisado(s).`));
    return { state: SESSION_STATUS.CONNECTED, counts: { items: unique.length } };
  } catch (error) {
    const safeError = sanitizeJudicialError(error);
    target.sources.push(source(portal, 'error', checkedAt, safeError));
    console.error(`${portal.name}: ${safeError}`);
    return { state: SESSION_STATUS.ERROR, error: safeError };
  } finally {
    await page.close().catch(() => {});
  }
}

async function collectEproc(page, portal, target) {
  await navigateToEprocProcessReport(page);
  const processes = await collectEprocProcessPages(page, portal);
  target.processes.push(...processes);

  await navigateToEprocPanel(page);
  const deadlineHref = await firstVisibleHref(page, 'a[href*="acao=citacao_intimacao_prazo_aberto_listar"]', href => !/urgente=true|vence_hoje=/i.test(href) && !/acao=controlador_links/i.test(href));
  let deadlines = [];
  if (deadlineHref) {
    await page.goto(deadlineHref, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    deadlines = await readEprocDeadlineRows(page);
    appendEprocNotifications(deadlines, portal, target, false);
  }

  await navigateToEprocPanel(page);
  const pendingHref = await firstVisibleHref(page, 'a[href*="acao=citacao_intimacao_pendente_listar"]', href => /[?&]acao=citacao_intimacao_pendente_listar(?:&|$)/i.test(href));
  let pending = [];
  if (pendingHref) {
    const count = await linkVisibleText(page, pendingHref);
    if (Number(count) > 0) {
      await page.goto(pendingHref, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      pending = await readEprocDeadlineRows(page);
      appendEprocNotifications(pending, portal, target, true);
    }
  }

  return { processes: processes.length, deadlines: deadlines.length, pending: pending.length, collectedProcesses: processes };
}

async function navigateToEprocProcessReport(page) {
  if (await hasEprocProcessTable(page)) return;
  const isProcessReport = value => /acao=(?:relatorio_)?processo_(?:procurador_)?listar/i.test(value) && !/ord_ultimas_movimentacoes=/i.test(value);
  let href = await firstVisibleHrefAcrossFrames(page, 'a', isProcessReport);
  if (!href) {
    for (const frame of page.frames()) {
      const reports = frame.getByRole('link', { name: /relat[oó]rios/i }).first();
      if (!(await reports.count().catch(() => 0)) || !(await reports.isVisible().catch(() => false))) continue;
      await reports.click().catch(() => {});
      await page.waitForTimeout(500);
      href = await firstVisibleHrefAcrossFrames(page, 'a', isProcessReport);
      if (href) break;
    }
  }
  if (!href) {
    href = await firstVisibleHrefAcrossFrames(page, 'a', (_value, text) => /rela[cç][aã]o de processos|processos do procurador|meus processos/i.test(text));
  }
  if (!href) throw new Error('A sessão foi autenticada, mas o atalho para a relação de processos não foi localizado no menu atual do eproc.');
  await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  if (!(await hasEprocProcessTable(page))) throw new Error('A tabela de processos do eproc não foi carregada.');
}

async function navigateToEprocPanel(page) {
  if (/acao=painel_adv(?:ogado)?_listar/i.test(page.url())) return;
  const href = await firstVisibleHref(page, 'a', value => /acao=painel_adv(?:ogado)?_listar/i.test(value));
  if (!href) throw new Error('O Painel do Advogado não foi localizado no eproc.');
  await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 90_000 });
}

async function hasEprocProcessTable(page) {
  return page.locator('table').evaluateAll(tables => tables.some(table => {
    const headers = [...table.querySelectorAll('th')].map(cell => cell.textContent.trim());
    return headers.includes('Número Processo') && headers.includes('Último Evento');
  })).catch(() => false);
}

async function collectEprocProcessPages(page, portal) {
  const collected = [];
  const totalPages = Math.max(1, await page.locator('select#selInfraPaginacaoSuperior option').count().catch(() => 0));
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
    const rows = await page.locator('table').evaluateAll((tables, metadata) => {
      const table = tables.find(candidate => {
        const headers = [...candidate.querySelectorAll('th')].map(cell => cell.textContent.trim());
        return headers.includes('Número Processo') && headers.includes('Último Evento');
      });
      if (!table) return [];
      return [...table.rows].slice(1).map(row => {
        const cells = [...row.cells].map(cell => cell.innerText.trim().replace(/\s+/g, ' '));
        const number = (cells[1] || '').match(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/)?.[0] || '';
        const secrecyTitle = [...row.querySelectorAll('[title], [aria-label]')]
          .map(element => `${element.getAttribute('title') || ''} ${element.getAttribute('aria-label') || ''}`)
          .join(' ');
        return {
          id: `${metadata.id}:process:${number}`, externalId: `${metadata.id}:process:${number}`, number,
          client: cells[3] || 'Cliente não identificado', opposingParty: cells[4] || '',
          court: `${metadata.court}${cells[5] ? ` · ${cells[5]}` : ''}`, locality: cells[5] || '',
          actionType: cells[2] || '', subject: cells[6] || '', lastMovement: cells[7] || '',
          lastMovementAt: cells[8] || '', filedAt: cells[9] || '', caseValue: cells[10] || '',
          secrecyTitle, rowText: row.innerText || '',
          monitoring: 'active', source: metadata.name, collectedAt: new Date().toISOString()
        };
      }).filter(record => record.number);
    }, { id: portal.id, name: portal.name, court: portal.court || portal.name });
    for (const row of rows) {
      row.secrecy = looksLikeSecrecySignal(row.secrecyTitle) || looksLikeSecrecySignal(row.rowText);
      delete row.secrecyTitle;
      delete row.rowText;
      row.lastMovementAt = parseBrazilianDate(row.lastMovementAt);
      row.filedAt = parseStrictDateOnly(row.filedAt);
    }
    collected.push(...rows);
    if (pageIndex + 1 >= totalPages) break;
    const pager = page.locator('select#selInfraPaginacaoSuperior').first();
    const nextValue = await pager.locator('option').nth(pageIndex + 1).getAttribute('value');
    if (nextValue === null) break;
    await pager.selectOption(nextValue).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(700);
  }
  return uniqueBy(collected, 'number');
}

async function readEprocDeadlineRows(page) {
  return page.locator('table').evaluateAll(tables => {
    const table = tables.find(candidate => {
      const headers = [...candidate.querySelectorAll('th')].map(cell => cell.textContent.trim());
      return headers.includes('Processo') && headers.includes('Evento e Prazo') && headers.includes('Final Prazo');
    });
    if (!table) return [];
    return [...table.rows].slice(1).map(row => {
      const cells = [...row.cells].map(cell => cell.innerText.trim().replace(/\s+/g, ' '));
      return {
        process: (cells[1] || '').match(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/)?.[0] || '',
        processDetails: cells[1] || '', className: cells[2] || '', subject: cells[3] || '',
        event: cells[4] || 'Intimação eletrônica', sentAt: cells[5] || '', startsAt: cells[6] || '', deadlineAt: cells[7] || ''
      };
    }).filter(record => record.process);
  });
}

function appendEprocNotifications(rows, portal, target, pending) {
  const now = new Date().toISOString();
  const term = configuredTermLabel();
  for (const row of rows) {
    const sourcePublishedAt = parseBrazilianDate(row.sentAt);
    const publishedAt = sourcePublishedAt || saoPauloDateOnly(now);
    const startsAt = parseBrazilianDate(row.startsAt);
    const deadline = parseBrazilianDate(row.deadlineAt);
    const parties = sanitizeEprocParties(row.processDetails, row.process);
    const externalId = `${portal.id}:${pending ? 'pending' : 'deadline'}:${row.process}:${hash(`${row.event}:${publishedAt}:${deadline}`)}`;
    // R43B-OBS-03: linha sem data de fonte coletada entre 21h e 23h59 BRT tinha o hash
    // calculado com o dia UTC de coleta no fallback antigo. O ID legado fica como alias
    // para o merge reconhecer o registro já persistido sem duplicar; data de fonte real
    // mantém exatamente o ID e o formato anteriores.
    const legacyPublishedAt = sourcePublishedAt || now.slice(0, 10);
    const legacyExternalId = legacyPublishedAt === publishedAt
      ? ''
      : `${portal.id}:${pending ? 'pending' : 'deadline'}:${row.process}:${hash(`${row.event}:${legacyPublishedAt}:${deadline}`)}`;
    const description = normalizeLine([row.className, row.subject, parties, pending ? row.startsAt : `Prazo de ${startsAt || '—'} a ${deadline || '—'}`].filter(Boolean).join(' · '));
    target.intimations.push({
      id: `int:${externalId}`, externalId: `int:${externalId}`, source: portal.name, status: 'nova', unread: true,
      ...(legacyExternalId ? { sourceAliases: [`int:${legacyExternalId}`] } : {}),
      title: row.event, process: row.process, client: parties, court: portal.court || portal.name,
      publishedAt, text: description, term, createdAt: now, sourceDeadline: deadline || '', publicationStatus: pending ? row.startsAt : ''
    });
    target.tasks.push({
      id: `task:${externalId}`, externalId: `task:${externalId}`,
      ...(legacyExternalId ? { sourceAliases: [`task:${legacyExternalId}`] } : {}),
      title: pending ? 'Acompanhar publicação no DJEN' : row.event, description,
      status: pending ? 'aguardando' : 'triagem', source: portal.name, client: parties, process: row.process,
      deadline: '', sourceDeadline: deadline || '', priority: 'normal',
      responsible: configuredResponsible(), createdAt: now
    });
  }
}

async function firstVisibleHref(page, selector, predicate = () => true) {
  const links = await page.locator(selector).evaluateAll(elements => elements.map(element => ({
    href: element.href || '', text: element.textContent?.replace(/\s+/g, ' ').trim() || '', visible: Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length)
  })));
  return links.find(link => link.visible && predicate(link.href, link.text))?.href || '';
}

async function firstVisibleHrefAcrossFrames(page, selector, predicate = () => true) {
  for (const frame of page.frames()) {
    const href = await firstVisibleHref(frame, selector, predicate).catch(() => '');
    if (href) return href;
  }
  return '';
}

async function linkVisibleText(page, href) {
  return page.locator(`a[href="${cssEscape(href)}"]`).first().innerText().catch(() => '');
}

function sanitizeEprocParties(value, number) {
  return normalizeLine(String(value || '')
    .replace(number, '')
    .replace(/Juízo:\s*\S+/i, '')
    .replace(/Cadastrar Lembrete/gi, '')
    .replace(/\s*\(\d{11,14}\)/g, ''));
}

function uniqueBy(records, key) {
  return [...new Map(records.map(record => [record[key] || record.id, record])).values()];
}

function cssEscape(value) {
  return String(value).replace(/(["\\])/g, '\\$1');
}

function collectTasks(lines, portal, target) {
  const now = new Date().toISOString();
  for (const [index, text] of lines.entries()) {
    const process = text.match(PROCESS_RE)?.[0] || '';
    const date = parseBrazilianDate(text);
    const externalId = `${portal.id}:task:${hash(`${text}:${index}`)}`;
    target.tasks.push({
      id: externalId, externalId, title: text.slice(0, 180), description: text,
      status: 'triagem', source: portal.name, client: '', process,
      deadline: '', sourceDate: date || '', priority: 'normal', responsible: configuredResponsible(), createdAt: now
    });
  }
}

function collectProcesses(lines, portal, target) {
  const now = new Date().toISOString();
  for (const text of lines) {
    const number = text.match(PROCESS_RE)?.[0];
    if (!number) continue;
    target.processes.push({
      id: `${portal.id}:process:${number}`, externalId: `${portal.id}:process:${number}`, number,
      client: inferClient(text, number), court: portal.name,
      secrecy: looksLikeSecrecySignal(text),
      lastMovement: text.slice(0, 500), lastMovementAt: parseBrazilianDate(text) || saoPauloDateOnly(now), monitoring: 'active'
    });
  }
}

function collectIntimations(lines, portal, target) {
  const now = new Date().toISOString();
  const term = configuredTermLabel();
  for (const [index, text] of lines.entries()) {
    if (!portal.accountScoped && !matchesMonitoredTerm(text)) continue;
    const process = text.match(PROCESS_RE)?.[0] || '';
    const externalId = `${portal.id}:intimation:${hash(`${text}:${index}`)}`;
    target.intimations.push({
      id: externalId, externalId, source: portal.name, status: 'nova', unread: true,
      title: text.slice(0, 180), process, client: '', court: portal.name,
      publishedAt: parseBrazilianDate(text) || saoPauloDateOnly(now), text, term, createdAt: now
    });
  }
}

async function needsHumanAuthentication(page, portal = null) {
  const state = await detectAuthenticationState(page, portal);
  return authStateRequiresHumanAction(state, { accountScoped: portal?.accountScoped !== false });
}

async function detectAuthenticationState(page, portal = null) {
  if (page.isClosed()) return JUDICIAL_AUTH_STATES.SESSION_EXPIRED;
  if (portal?.strategy === 'domicilio') {
    // O sinal de sessão do Domicílio é o próprio token da API oficial: é ele que a
    // captura usa, então é ele que decide se ainda falta login humano.
    const session = await readDomicilioSession(page).catch(() => null);
    if (session?.accessToken) return JUDICIAL_AUTH_STATES.AUTHENTICATED_SESSION;
    const state = await classifyJudicialAuthState({
      url: page.url(),
      body: (await Promise.all(page.frames().map(frame => frame.locator('body').innerText({ timeout: 3_000 }).catch(() => '')))).join('\n').slice(0, 24_000),
      hasPasswordField: await hasVisibleFieldAcrossFrames(page.frames(), 'input[type="password"]'),
      hasOneTimeCodeField: await hasVisibleFieldAcrossFrames(page.frames(), 'input[autocomplete="one-time-code"], input[maxlength="6"]'),
      strategy: 'domicilio'
    });
    return state === JUDICIAL_AUTH_STATES.UNKNOWN_STATE ? JUDICIAL_AUTH_STATES.LOGIN_PAGE : state;
  }
  if (portal?.strategy === 'eproc') {
    if (await isEprocSessionActive(page).catch(() => false)) return JUDICIAL_AUTH_STATES.AUTHENTICATED_SESSION;
    const authenticatedNavigation = await firstVisibleHrefAcrossFrames(page, 'a', (href, text) =>
      /acao=(?:relatorio_)?processo_(?:procurador_)?listar|acao=citacao_intimacao_(?:prazo_aberto|pendente)_listar/i.test(href)
      || /rela[cç][aã]o de processos|processos do procurador|intima[cç][oõ]es pendentes/i.test(text));
    if (authenticatedNavigation) return JUDICIAL_AUTH_STATES.AUTHENTICATED_SESSION;
  }
  const frames = page.frames();
  const body = (await Promise.all(frames.map(frame => frame.locator('body').innerText({ timeout: 3_000 }).catch(() => '')))).join('\n').slice(0, 24_000);
  const oneTimeCodeSelector = [
    'input[autocomplete="one-time-code"]', 'input[maxlength="6"]',
    'input[name*="otp" i]', 'input[id*="otp" i]', 'input[name*="token" i]', 'input[id*="token" i]',
    'input[name*="codigo" i]', 'input[id*="codigo" i]', 'input[name*="2fa" i]', 'input[id*="2fa" i]'
  ].join(',');
  return classifyJudicialAuthState({
    url: page.url(),
    body,
    hasPasswordField: await hasVisibleFieldAcrossFrames(frames, 'input[type="password"]'),
    hasOneTimeCodeField: await hasVisibleFieldAcrossFrames(frames, oneTimeCodeSelector),
    strategy: portal?.strategy || ''
  });
}

async function hasVisibleFieldAcrossFrames(frames, selector) {
  for (const frame of frames) {
    const fields = frame.locator(selector);
    const count = await fields.count().catch(() => 0);
    for (let index = 0; index < count; index += 1) {
      if (await fields.nth(index).isVisible().catch(() => false)) return true;
    }
  }
  return false;
}

async function findAuthenticatedPortalPage(context, portal, preferredPage = null) {
  const openPages = context.pages().filter(candidate => !candidate.isClosed());
  const candidates = preferredPage && openPages.includes(preferredPage)
    ? [preferredPage, ...openPages.filter(candidate => candidate !== preferredPage).reverse()]
    : [...openPages].reverse();
  return findAuthenticatedJudicialPage(candidates, candidate => detectAuthenticationState(candidate, portal));
}

async function waitForHumanAuthentication(context, page, portal, timeout) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const openPages = context.pages().filter(candidate => !candidate.isClosed());
    if (!openPages.length) return null;
    const timerPage = openPages.includes(page) ? page : openPages.at(-1);
    await timerPage.waitForTimeout(2_000).catch(() => {});
    for (const candidate of context.pages().filter(item => !item.isClosed())) {
      await tryAutomatedTotp(candidate, portal).catch(() => false);
    }
    const authenticatedPage = await findAuthenticatedPortalPage(context, portal, page);
    if (authenticatedPage) {
      console.log(`${portal.name}: sessão autenticada reconhecida em ${authenticatedPage === page ? 'sua aba original' : 'uma nova aba'}; iniciando coleta.`);
      return authenticatedPage;
    }
  }
  console.log(`${portal.name}: tempo de autenticação manual encerrado.`);
  return null;
}

function matchesMonitoredTerm(text) {
  const compact = normalizeSearch(text);
  return configuredMonitoredTerms().some(term => {
    const name = normalizeSearch(term?.name || '');
    const registration = normalizeSearch(term?.registration || '');
    return Boolean((name && compact.includes(name)) || (registration && compact.includes(registration)));
  });
}

function configuredMonitoredTerms() {
  const terms = Array.isArray(config.monitoredTerms) ? config.monitoredTerms : [];
  return [...terms, config.monitoredTerm].filter(term => term && typeof term === 'object');
}

function configuredTermLabel() {
  const terms = configuredMonitoredTerms();
  if (!terms.length) return 'Advogado(a) Monitorado(a) · OAB/UF 000000';
  return terms.map(term => `${term.name || 'Advogado(a) Monitorado(a)'} · ${term.registration || 'OAB/UF 000000'}`).join(' | ');
}

function configuredResponsible() {
  const terms = configuredMonitoredTerms();
  return terms.length === 1 ? (terms[0].shortName || terms[0].name || 'Advogado(a)') : 'Equipe jurídica';
}

function source(portal, status, lastCheck, detail) {
  const method = portal.strategy === 'djen'
    ? 'API pública oficial CNJ'
    : portal.strategy === 'datajud'
      ? 'API Pública DataJud/CNJ'
    : portal.certificateMode === 'pjeoffice'
      ? 'PJeOffice Pro oficial + sessão local'
      : portal.certificateMode === 'windows-store'
        ? 'Certificado do Windows + sessão'
        : portal.usesCertificate ? 'Certificado A1' : 'Sessão local';
  return { id: portal.id, name: portal.name, short: portal.short || portal.name.slice(0, 3).toUpperCase(), method, status, lastCheck, detail };
}

async function tryAutomatedTotp(page, portal) {
  const secret = judicialSecrets.totpSecrets?.[portal.id]?.secret
    || (ALLOW_GLOBAL_FALLBACKS && portal.autoTotpEnv ? process.env[portal.autoTotpEnv] : '');
  if (!secret) return false;
  const allowedOrigins = new Set([new URL(portal.url).origin, ...(portal.trustedAuthOrigins || [])]);
  if (/tjrs\.jus\.br/i.test(portal.url) || portal.id.includes('tjrs')) {
    allowedOrigins.add('https://keycloak-httpd-mtls.tjrs.jus.br');
  }
  if (!allowedOrigins.has(new URL(page.url()).origin)) return false;

  // Seletores abrangentes para captura de campos 2FA/TOTP em eproc, PJe, PDPJ e portais de autenticação
  const selectors = [
    '#otp',
    'input[name="otp"]',
    'input[name="totp"]',
    'input[name="code"]',
    'input[autocomplete="one-time-code"]',
    'input#txtCodAutenticacao',
    'input#txtCodigo',
    'input[name="txtCodAutenticacao"]',
    'input[name="txtCodigo"]',
    'input[name*="otp" i]',
    'input[id*="otp" i]',
    'input[name*="token" i]',
    'input[id*="token" i]',
    'input[name*="codigo" i]',
    'input[id*="codigo" i]',
    'input[name*="2fa" i]',
    'input[id*="2fa" i]',
    'input[name*="totp" i]',
    'input[id*="totp" i]',
    'input[placeholder*="código" i]',
    'input[placeholder*="digite" i]',
    'input[maxlength="6"]'
  ];

  let input = null;
  for (const sel of selectors) {
    const candidate = page.locator(sel).first();
    if (await candidate.count().catch(() => 0) && await candidate.isVisible().catch(() => false)) {
      input = candidate;
      break;
    }
  }

  if (!input) {
    for (const frame of page.frames()) {
      for (const sel of selectors) {
        const candidate = frame.locator(sel).first();
        if (await candidate.count().catch(() => 0) && await candidate.isVisible().catch(() => false)) {
          input = candidate;
          break;
        }
      }
      if (input) break;
    }
  }

  if (!input) return false;

  const currentCode = generateTotp(secret);
  console.log(`[2FA Robô]: Código TOTP gerado e injetado automaticamente em ${portal.name}.`);
  await input.fill(currentCode).catch(() => {});
  await page.waitForTimeout(300);

  const submitCandidates = [
    page.locator('#kc-login, button[name="login"], input[name="login"]').first(),
    page.locator('button[type="submit"], input[type="submit"], input#sbmEntrar, button#btnEntrar, input#btnEntrar, button#sbmEntrar').first(),
    page.getByRole('button', { name: /^(validar|entrar|continuar|confirmar|acessar|verificar)$/i }).first()
  ];

  for (const submit of submitCandidates) {
    if (await submit.count().catch(() => 0) && await submit.isVisible().catch(() => false)) {
      await submit.click().catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1_500);
      return true;
    }
  }

  await input.press('Enter').catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1_500);
  return true;
}

function normalizeLine(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
function normalizeSearch(value) { return normalizeBounded(normalizeLine(value), 'NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
function parseBrazilianDate(text) { const match = text.match(DATE_RE); return match ? `${match[3]}-${match[2]}-${match[1]}` : ''; }
function inferClient(text, number) { return normalizeLine(text.replace(number, '')).slice(0, 120) || 'Cliente não identificado'; }
function hash(value) { let hashValue = 2166136261; for (const char of value) { hashValue ^= char.charCodeAt(0); hashValue = Math.imul(hashValue, 16777619); } return (hashValue >>> 0).toString(36); }

async function loadEnv(file) {
  if (!existsSync(file)) return;
  const source = await readFile(file, 'utf8');
  const parsed = {};
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    parsed[key] = value;
  }
  for (const [key, value] of Object.entries(parsed)) if (!(key in process.env)) process.env[key] = value;
}

async function loadExistingProcessNumbers() {
  const runtimeFile = path.join(DATA_DIR, 'runtime.json');
  if (!existsSync(runtimeFile) || !process.env.AUTH_SESSION_SECRET || !process.env.AUTH_ENCRYPTION_KEY) return [];
  try {
    // Usa SecurityManager apenas para decrypt() sem chamar init()/save() concorrente ao server.mjs.
    const security = new SecurityManager({
      dataDirectory: DATA_DIR,
      sessionSecret: process.env.AUTH_SESSION_SECRET,
      encryptionKey: process.env.AUTH_ENCRYPTION_KEY,
      secureCookies: false
    });
    const envelope = JSON.parse(await readFile(runtimeFile, 'utf8'));
    const state = JSON.parse(security.decrypt(envelope.encrypted));
    return [...new Set((state.processes || []).map(record => record.number).filter(Boolean))];
  } catch {
    return [];
  }
}

async function loadJudicialSecrets() {
  if (!existsSync(JUDICIAL_INTEGRATIONS_FILE) || !process.env.AUTH_SESSION_SECRET || !process.env.AUTH_ENCRYPTION_KEY) return { certificate: null, totpSecrets: {}, allowAutomatedTotp: false };
  try {
    // Usa SecurityManager apenas para decrypt() sem chamar init()/save() concorrente ao server.mjs.
    const security = new SecurityManager({
      dataDirectory: DATA_DIR,
      sessionSecret: process.env.AUTH_SESSION_SECRET,
      encryptionKey: process.env.AUTH_ENCRYPTION_KEY,
      secureCookies: false
    });
    const envelope = JSON.parse(await readFile(JUDICIAL_INTEGRATIONS_FILE, 'utf8'));
    return { certificate: null, totpSecrets: {}, allowAutomatedTotp: false, ...JSON.parse(security.decrypt(envelope.encrypted)) };
  } catch {
    return { certificate: null, totpSecrets: {}, allowAutomatedTotp: false };
  }
}
