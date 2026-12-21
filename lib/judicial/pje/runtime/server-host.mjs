import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { buildPjeClientCertificateEntries } from './browser-host.mjs';

async function loadPlaywrightChromium() {
  const { chromium } = await import('playwright');
  return chromium;
}

const DEFAULT_VIEWPORT = Object.freeze({ width: 1440, height: 960 });

// Display do Xvfb do host para sessoes headed (portais Angular como o TRT4).
// Estavel por variavel (PJE_DISPLAY / DISPLAY / XVFB_AUTHORITY) quando existir;
// senao prefere o Xvfb :99 ativo ou descobre o display dinamico aberto pelo
// xvfb-run -a (ex.: :103) junto com seu -auth em /tmp. Sem cookie de auth o
// Xvfb recusa a conexao.
export function resolveHeadedDisplayEnv({ env = process.env, fs = { existsSync, readdirSync, readFileSync, statSync } } = {}) {
  const explicitDisplay = env.PJE_DISPLAY || env.DISPLAY || '';
  let display = explicitDisplay || ':99';
  let xauthority = env.XVFB_AUTHORITY || env.XAUTHORITY || '';
  if (!xauthority) {
    if (explicitDisplay) {
      xauthority = authorityOfRunningXvfb(explicitDisplay, fs) || newestXvfbRunAuthority(fs);
    } else {
      const preferred = authorityOfRunningXvfb(':99', fs);
      if (preferred) {
        xauthority = preferred;
      } else {
        const discovered = discoverRunningXvfb(fs);
        if (discovered) {
          display = discovered.display;
          xauthority = discovered.xauthority || newestXvfbRunAuthority(fs);
        } else {
          xauthority = newestXvfbRunAuthority(fs);
        }
      }
    }
  }
  return { display, xauthority };
}

function discoverRunningXvfb(fs) {
  try {
    let best = null;
    let bestTime = -Infinity;
    for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      let args;
      try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
      if (!/(^|\/)Xvfb$/.test(args[0] || '')) continue;
      const foundDisplay = args.slice(1).find(arg => /^:\d+$/.test(arg || ''));
      if (!foundDisplay) continue;
      const authIndex = args.indexOf('-auth');
      const candidate = authIndex >= 0 ? args[authIndex + 1] : '';
      const validAuth = candidate && fs.existsSync(candidate) ? candidate : '';
      let mtime = -Infinity;
      if (validAuth) {
        try { mtime = fs.statSync(validAuth).mtimeMs; } catch { mtime = 0; }
      }
      if (!best || (validAuth && !best.xauthority) || (validAuth && mtime > bestTime)) {
        best = { display: foundDisplay, xauthority: validAuth };
        bestTime = mtime;
      }
    }
    return best;
  } catch {
    return null;
  }
}

function authorityOfRunningXvfb(display, fs) {
  try {
    for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      let args;
      try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
      if (!/(^|\/)Xvfb$/.test(args[0] || '') || !args.includes(display)) continue;
      const authIndex = args.indexOf('-auth');
      const candidate = authIndex >= 0 ? args[authIndex + 1] : '';
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // /proc inacessível: cai para o arquivo mais recente em /tmp.
  }
  return '';
}

function newestXvfbRunAuthority(fs) {
  try {
    let best = '';
    let bestTime = -Infinity;
    for (const dir of fs.readdirSync('/tmp').filter(name => name.startsWith('xvfb-run.'))) {
      const candidate = `/tmp/${dir}/Xauthority`;
      if (!fs.existsSync(candidate)) continue;
      const time = fs.statSync(candidate).mtimeMs;
      if (time > bestTime) { best = candidate; bestTime = time; }
    }
    return best;
  } catch {
    // /tmp inacessivel: segue sem XAUTHORITY e o launch falha fechado, sem bypass.
    return '';
  }
}

export async function openServerPjeSession({
  portal,
  profileDir,
  certificate,
  headless = true,
  viewport = DEFAULT_VIEWPORT,
  deps = {}
} = {}) {
  const launch = deps.launchPersistentContext
    || (async (directory, options) => {
      const chromium = await loadPlaywrightChromium();
      return chromium.launchPersistentContext(directory, options);
    });
  const clientCertificates = buildPjeClientCertificateEntries(portal, certificate);
  const headed = headless === false;
  const launchOptions = {
    headless,
    viewport,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    acceptDownloads: false,
    clientCertificates,
    args: headed
      ? ['--renderer-process-limit=1', '--disable-gpu', '--js-flags=--max-old-space-size=192']
      : ['--renderer-process-limit=1', '--disable-gpu', '--disable-software-rasterizer', '--js-flags=--max-old-space-size=192']
  };
  if (headed) {
    // Headed exige display real: o Xvfb do host. Sem DISPLAY/XAUTHORITY validos o
    // launch falha fechado em vez de fingir coleta.
    const displayEnv = resolveHeadedDisplayEnv();
    launchOptions.env = {
      ...process.env,
      DISPLAY: displayEnv.display,
      ...(displayEnv.xauthority ? { XAUTHORITY: displayEnv.xauthority } : {})
    };
  }
  const context = await launch(profileDir, launchOptions);
  let page;
  try {
    page = context.pages()[0] || (await context.newPage());
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
  return {
    runtime: 'server',
    portalId: portal?.id || '',
    context,
    page,
    close: () => context.close()
  };
}
