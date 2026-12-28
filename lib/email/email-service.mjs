import nodemailer from 'nodemailer';
import { plural } from '../plural.mjs';
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, ensurePrivateFileMode } from '../core/private-fs.mjs';
import { isStrictEmailAddress, sanitizeEmailHeaderValue } from './email-validation.mjs';
import { readablePublicationText } from '../notifications/templates/email-templates.mjs';
import { isPrivateNetworkAddress } from '../security/network-guard.mjs';

// Fuso fixo das datas exibidas em e-mail. Sem ele, a formatação herda o fuso do
// processo: em servidor UTC a data de um envio feito à noite (BRT) sairia com o
// dia anterior. Mesmo fuso usado em notifications/templates/email-templates.mjs.
const EMAIL_TIME_ZONE = 'America/Sao_Paulo';

// Envio manual de publicação: ação humana explícita (admin/master_admin + CSRF)
// que mantém o conteúdo oficial completo, sem a redação do boletim automático.
export const MANUAL_EMAIL_CONTENT_POLICY = 'manual-full-official';

export function publicationHasRestrictedOrPrivateContent(publication) {
  const pubNivel = publication?.nivelSigilo;
  const domNivel = publication?.domicilioMeta?.nivelSigilo;
  return Boolean(
    publication?.secrecy
    || publication?.restricted
    || publication?.segredoJustica
    || publication?.isSecret
    || publication?.domicilioMeta?.segredoJustica === true
    || /segredo-de-justica/i.test(String(publication?.tags || ''))
    || (pubNivel !== null && pubNivel !== undefined && pubNivel !== '' && Number(pubNivel) > 0)
    || (domNivel !== null && domNivel !== undefined && domNivel !== '' && Number(domNivel) > 0)
    || publication?.scope === 'private'
    || Boolean(publication?.privateOwnerUserId)
    || Boolean(publication?.captureSuppressed)
  );
}

function maskEmail(val) {
  if (!val || typeof val !== 'string') return '';
  const str = val.trim();
  const atIdx = str.indexOf('@');
  if (atIdx > 0) {
    const user = str.slice(0, atIdx);
    const domain = str.slice(atIdx);
    if (user.length <= 2) {
      return `${user.charAt(0)}***${domain}`;
    }
    return `${user.slice(0, 2)}***${domain}`;
  }
  if (str.length <= 2) return `${str.charAt(0)}***`;
  return `${str.slice(0, 2)}***`;
}

function isValidEmail(email) {
  return isStrictEmailAddress(email);
}

function sanitizeHeaderField(value) {
  return sanitizeEmailHeaderValue(value);
}

function normalizeSmtpHostname(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
}

/**
 * Escolhe o único endereço que será fixado na conexão. Prefere IPv4 pela
 * disponibilidade típica dos servidores SMTP; sem IPv4, usa o primeiro
 * endereço validado (inclusive IPv6). Como no DavIntegrationService, a
 * conexão usa um endereço já conferido em vez de deixar o cliente escolher
 * outro na hora de abrir o socket. O custo é não haver fallback automático
 * entre famílias na mesma tentativa; a tentativa seguinte revalida o host.
 */
function selectPinnedAddress(addresses) {
  if (!Array.isArray(addresses) || addresses.length === 0) return null;
  const chosen = addresses.find(entry => (Number(entry?.family) || isIP(entry?.address)) === 4) || addresses[0];
  if (!chosen?.address) return null;
  const family = Number(chosen.family) || isIP(chosen.address) || 4;
  return { address: chosen.address, family };
}

function formatFromAddress(config) {
  const address = sanitizeHeaderField(config?.fromAddress);
  if (!address || !isValidEmail(address) || /[<>",;\\]/.test(address)) {
    throw Object.assign(new Error('Informe um e-mail de remetente válido.'), { statusCode: 400 });
  }
  const name = sanitizeHeaderField(config?.fromName);
  if (!name) return address;
  const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}" <${address}>`;
}

/**
 * Endereço de suporte configurado pelo operador (ATRIUM_SUPPORT_EMAIL). Na edição
 * aberta self-hosted não há destinatário embutido: sem configuração, o relato fica
 * registrado no servidor e a interface declara isso. Não é um endereço pessoal nem
 * destinatário padrão de conteúdo judicial.
 */
export const PLATFORM_SUPPORT_EMAIL = String(process.env.ATRIUM_SUPPORT_EMAIL || '').trim();

export class EmailService {
  constructor({ dataDirectory, securityManager, workspaceId = '', testTransporter = null, lookupFn = lookup, allowInsecureSmtpForTest = false }) {
    this.dataDirectory = dataDirectory;
    this.security = securityManager;
    this.workspaceId = String(workspaceId || '').trim();
    this.secretsFile = path.join(dataDirectory, 'email-integrations.json');
    this.testTransporter = testTransporter;
    this._allowInsecureSmtpForTest = Boolean(allowInsecureSmtpForTest);
    // Resolução injetável (mesmo padrão do DavIntegrationService): o teste
    // simula um DNS que rebinda sem precisar de rede.
    this.lookup = typeof lookupFn === 'function' ? lookupFn : lookup;
    this._writeQueue = Promise.resolve();
    this._configQueue = Promise.resolve();
  }

  _enqueueWrite(operation) {
    const run = this._writeQueue.then(operation, operation);
    this._writeQueue = run.catch(() => {});
    return run;
  }

  _withConfigLock(operation) {
    const run = this._configQueue.then(operation, operation);
    this._configQueue = run.catch(() => {});
    return run;
  }

  async init() {
    await ensurePrivateDir(this.dataDirectory);
  }

  defaultConfig() {
    return {
      configured: false,
      host: '',
      port: 465,
      secure: true,
      user: '',
      password: '',
      fromName: '',
      fromAddress: '',
      lastTestAt: null,
      lastTestStatus: null,
      receivers: []
    };
  }

  async readRawConfig() {
    try {
      if (!existsSync(this.secretsFile)) {
        return this.defaultConfig();
      }
      const envelope = JSON.parse(await readFile(this.secretsFile, 'utf8'));
      const decrypted = JSON.parse(this.security.decrypt(envelope.encrypted));
      return {
        ...this.defaultConfig(),
        ...decrypted,
        receivers: Array.isArray(decrypted.receivers) ? decrypted.receivers : []
      };
    } catch (err) {
      if (existsSync(this.secretsFile)) {
        throw new Error('Falha ao descriptografar as credenciais SMTP salvas.', { cause: err });
      }
      return this.defaultConfig();
    }
  }

  async saveRawConfig(config) {
    return this._enqueueWrite(async () => {
      await this.init();
      const envelope = {
        version: 1,
        algorithm: 'aes-256-gcm',
        updatedAt: new Date().toISOString(),
        encrypted: this.security.encrypt(JSON.stringify(config))
      };
      const temporary = `${this.secretsFile}.tmp-${randomBytes(6).toString('hex')}`;
      try {
        await writeFile(temporary, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 });
        await ensurePrivateFileMode(temporary);
        await rename(temporary, this.secretsFile);
      } catch (err) {
        await unlink(temporary).catch(() => {});
        throw err;
      }
    });
  }

  /**
   * Valida o host SMTP e devolve o endpoint já resolvido que deve ser fixado
   * na conexão. A resolução acontece uma única vez, aqui; o Nodemailer recebe
   * o IP em `host` (ver createTransporter), então não há segunda consulta de
   * DNS entre a validação e o socket (janela de rebind TOCTOU fechada).
   */
  async _validateSmtpHost(host) {
    const normalizedHost = String(host || '').trim();
    const cleanHost = normalizeSmtpHostname(normalizedHost);
    if (!cleanHost || cleanHost === 'localhost' || cleanHost.endsWith('.localhost')
      || (isIP(cleanHost) && isPrivateNetworkAddress(cleanHost))) {
      throw Object.assign(new Error('Endereços locais ou de rede privada não são permitidos como servidor SMTP.'), { statusCode: 400 });
    }
    const literalFamily = isIP(cleanHost);
    if (literalFamily) {
      return { address: cleanHost, family: literalFamily, hostname: '' };
    }
    if (this.testTransporter || process.env.ATRIUM_MOCK_SMTP === 'true') {
      // Transporte falso: não há conexão, logo não há DNS a resolver.
      return { address: cleanHost, family: 0, hostname: cleanHost };
    }
    let addresses = [];
    try {
      addresses = await this.lookup(cleanHost, { all: true, verbatim: true });
    } catch {
      throw Object.assign(new Error(`Não foi possível resolver o servidor SMTP (${normalizedHost}).`), { statusCode: 400 });
    }
    if (!addresses.length || addresses.some(entry => isPrivateNetworkAddress(entry.address))) {
      throw Object.assign(new Error('O servidor SMTP deve apontar para um endereço público seguro.'), { statusCode: 400 });
    }
    const pinned = selectPinnedAddress(addresses);
    if (!pinned) {
      throw Object.assign(new Error('O servidor SMTP deve apontar para um endereço público seguro.'), { statusCode: 400 });
    }
    return { ...pinned, hostname: cleanHost };
  }

  async getStatus() {
    const config = await this.readRawConfig();
    return {
      configured: Boolean(config.configured),
      host: config.host || '',
      port: Number(config.port) || 465,
      secure: Boolean(config.secure),
      userMasked: maskEmail(config.user),
      fromName: config.fromName || '',
      fromAddress: config.fromAddress || '',
      lastTestAt: config.lastTestAt || null,
      lastTestStatus: config.lastTestStatus || null
    };
  }

  createTransporter(config, endpoint = null) {
    if (this.testTransporter) return this.testTransporter;
    if (process.env.ATRIUM_MOCK_SMTP === 'true') {
      return {
        verify: async () => true,
        sendMail: async (opts) => ({ messageId: `mock-msg-${Date.now()}` })
      };
    }
    // Pin de DNS: `host` recebe o IP já resolvido e validado por
    // _validateSmtpHost. O Nodemailer não consulta DNS quando `host` já é IP
    // (shared.resolveHostname retorna o próprio host), então some a segunda
    // resolução que reabria o rebind entre a checagem e o socket.
    // `servername` é o que o smtp-connection usa para SNI e para conferir o
    // certificado: o nome configurado continua sendo a identidade TLS, não o
    // IP, então o pin não enfraquece a validação. O transporte SMTP não expõe
    // um `lookup` customizável (as opções de conexão são montadas internamente
    // em connect()), por isso a fixação é feita trocando o host, como no
    // DavIntegrationService.
    const pinned = endpoint && endpoint.address ? endpoint : null;
    const isSecure = Boolean(config.secure);
    const options = {
      host: pinned ? pinned.address : config.host,
      port: Number(config.port),
      secure: isSecure,
      requireTLS: !isSecure && !this._allowInsecureSmtpForTest,
      auth: {
        user: config.user,
        pass: config.password
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000
    };
    if (pinned && pinned.hostname) {
      options.servername = pinned.hostname;
    }
    return nodemailer.createTransport(options);
  }

  async configure({ host, port, secure, user, password, fromName, fromAddress }) {
    const normalizedHost = String(host || '').trim();
    const normalizedPort = Number(port);
    const isSecure = Boolean(secure);
    const normalizedUser = String(user || '').trim();
    const rawPassword = String(password ?? '');
    const normalizedFromName = sanitizeHeaderField(fromName);
    const normalizedFromAddress = sanitizeHeaderField(fromAddress);

    if (!normalizedHost) {
      throw Object.assign(new Error('Informe o servidor SMTP (Host).'), { statusCode: 400 });
    }
    if (!normalizedPort || isNaN(normalizedPort) || normalizedPort < 1 || normalizedPort > 65535) {
      throw Object.assign(new Error('Informe uma porta SMTP válida (ex: 465 ou 587).'), { statusCode: 400 });
    }
    if (!normalizedUser) {
      throw Object.assign(new Error('Informe o usuário ou e-mail de autenticação SMTP.'), { statusCode: 400 });
    }

    let effectivePassword = rawPassword;
    if (!effectivePassword) {
      const existing = await this.readRawConfig();
      if (existing.configured && existing.password) {
        effectivePassword = existing.password;
      }
    }
    if (!effectivePassword) {
      throw Object.assign(new Error('Informe a senha SMTP ou senha de aplicativo.'), { statusCode: 400 });
    }

    if (!normalizedFromAddress || !isValidEmail(normalizedFromAddress) || /[<>",;\\]/.test(normalizedFromAddress)) {
      throw Object.assign(new Error('Informe um e-mail de remetente válido.'), { statusCode: 400 });
    }

    const smtpEndpoint = await this._validateSmtpHost(normalizedHost);

    const testConfig = {
      host: normalizedHost,
      port: normalizedPort,
      secure: isSecure,
      user: normalizedUser,
      password: effectivePassword
    };

    const transporter = this.createTransporter(testConfig, smtpEndpoint);

    try {
      await transporter.verify();
    } catch (err) {
      let cleanMessage = 'Não foi possível autenticar no servidor de e-mail. Confira usuário, senha de aplicativo e configurações SMTP.';
      if (err.code === 'EAUTH' || err.responseCode === 535) {
        cleanMessage = 'Falha de autenticação SMTP: Usuário ou senha incorretos. Caso utilize Gmail, Outlook ou Zoho, utilize uma Senha de Aplicativo.';
      } else if (err.code === 'ESOCKET' || err.code === 'ETIMEDOUT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
        cleanMessage = `Não foi possível conectar ao servidor SMTP (${normalizedHost}:${normalizedPort}). Verifique o host, a porta e a conexão de rede.`;
      }
      throw Object.assign(new Error(cleanMessage), { statusCode: 400 });
    }

    await this._withConfigLock(async () => {
      const existing = await this.readRawConfig();
      const newConfig = {
        ...existing,
        configured: true,
        host: normalizedHost,
        port: normalizedPort,
        secure: isSecure,
        user: normalizedUser,
        password: effectivePassword,
        fromName: normalizedFromName,
        fromAddress: normalizedFromAddress,
        lastTestAt: null,
        lastTestStatus: null,
        receivers: Array.isArray(existing.receivers) ? existing.receivers : []
      };

      await this.saveRawConfig(newConfig);
    });
    return this.getStatus();
  }

  async sendTestEmail({ recipient }) {
    const normalizedRecipient = String(recipient || '').trim();
    if (!normalizedRecipient || !isValidEmail(normalizedRecipient)) {
      throw Object.assign(new Error('Informe um endereço de e-mail de destinatário válido.'), { statusCode: 400 });
    }

    const config = await this.readRawConfig();
    if (!config.configured || !config.host || !config.user || !config.password) {
      throw Object.assign(new Error('Serviço de e-mail não configurado. Configure o servidor SMTP antes de realizar o teste.'), { statusCode: 400 });
    }

    const smtpEndpoint = await this._validateSmtpHost(config.host);
    const transporter = this.createTransporter(config, smtpEndpoint);
    const sender = formatFromAddress(config);

    const mailOptions = {
      from: sender,
      to: normalizedRecipient,
      subject: 'ATRIUM — Teste de integração de e-mail',
      text: 'A integração de e-mail do Atrium está funcionando corretamente.\n\nEste é um envio de teste.\nNenhuma publicação judicial foi incluída.',
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff; color: #1e293b;">
          <div style="margin-bottom: 20px; border-bottom: 2px solid #d4af37; padding-bottom: 12px;">
            <h2 style="margin: 0; color: #0f172a; font-size: 20px;">ATRIUM</h2>
            <p style="margin: 4px 0 0; color: #64748b; font-size: 13px;">Escritório Integrado</p>
          </div>
          <p style="font-size: 15px; line-height: 1.5; color: #334155;">Olá,</p>
          <p style="font-size: 15px; line-height: 1.5; color: #334155;">A integração de e-mail do <strong>ATRIUM</strong> está funcionando corretamente.</p>
          <div style="margin: 20px 0; padding: 14px; background: #f8fafc; border-left: 4px solid #10b981; border-radius: 4px;">
            <p style="margin: 0; font-size: 14px; color: #0f766e; font-weight: 600;">A conexão de e-mail está funcionando.</p>
            <p style="margin: 6px 0 0; font-size: 13px; color: #64748b;">Este é um envio de teste. Nenhuma publicação judicial foi incluída.</p>
          </div>
          <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0 16px;">
          <p style="margin: 0; font-size: 12px; color: #94a3b8; text-align: center;">Enviado por ATRIUM em ${new Date().toLocaleString('pt-BR', { timeZone: EMAIL_TIME_ZONE })}</p>
        </div>
      `
    };

    try {
      const info = await transporter.sendMail(mailOptions);
      await this._withConfigLock(async () => {
        const latest = await this.readRawConfig();
        latest.lastTestAt = new Date().toISOString();
        latest.lastTestStatus = 'success';
        await this.saveRawConfig(latest);
      });
      return {
        ok: true,
        recipient: normalizedRecipient,
        messageId: info?.messageId || 'test-sent',
        message: `E-mail de teste enviado com sucesso para ${normalizedRecipient}.`
      };
    } catch (err) {
      await this._withConfigLock(async () => {
        const latest = await this.readRawConfig();
        latest.lastTestAt = new Date().toISOString();
        latest.lastTestStatus = 'failed';
        await this.saveRawConfig(latest);
      }).catch(() => {});

      let cleanMessage = 'Falha ao enviar e-mail de teste. Verifique as configurações SMTP.';
      if (err.message && !err.message.includes(config.password)) {
        cleanMessage = `Falha no envio SMTP: ${err.message}`;
      }
      throw Object.assign(new Error(cleanMessage), { statusCode: 400 });
    }
  }

  async _sendPreparedEmail({ recipient, subject, text, html, successMessage, failureMessage }) {
    if (!isValidEmail(recipient)) {
      throw Object.assign(new Error('Informe um endereço de e-mail de destinatário válido.'), { statusCode: 400 });
    }
    const normalizedRecipient = recipient.trim();
    const safeSubject = sanitizeHeaderField(subject);

    const config = await this.readRawConfig();
    if (!config.configured || !config.host || !config.user || !config.password) {
      throw Object.assign(new Error('A integração de e-mail ainda não foi configurada. Configure o SMTP em Integrações.'), { statusCode: 409 });
    }

    const smtpEndpoint = await this._validateSmtpHost(config.host);
    const transporter = this.createTransporter(config, smtpEndpoint);
    const sender = formatFromAddress(config);

    try {
      const info = await transporter.sendMail({ from: sender, to: normalizedRecipient, subject: safeSubject, text, html });
      return {
        ok: true,
        recipient: normalizedRecipient,
        subject: safeSubject,
        messageId: info?.messageId || 'sent',
        message: successMessage(normalizedRecipient)
      };
    } catch (err) {
      let cleanMessage = failureMessage;
      if (err.message && !err.message.includes(config.password)) {
        cleanMessage = `Falha no envio SMTP: ${err.message}`;
      }
      throw Object.assign(new Error(cleanMessage), { statusCode: 502 });
    }
  }

  async sendSupportReportEmail({ code, scope, message, details = '', workspaceId = '', appVersion = '', at = '' }) {
    const safeCode = String(code || '').trim();
    if (!/^ATR-\d{8}-[0-9A-F]{8}$/.test(safeCode)) {
      throw Object.assign(new Error('Código de erro inválido para envio ao suporte.'), { statusCode: 400 });
    }
    if (!PLATFORM_SUPPORT_EMAIL) {
      throw Object.assign(new Error('Suporte não configurado neste escritório.'), { statusCode: 409 });
    }
    const cleanScope = String(scope || 'ATRIUM').replace(/[\r\n]+/g, ' ').slice(0, 120);
    const cleanMessage = String(message || '').replace(/[\r\n]+/g, ' ').slice(0, 1_200);
    const cleanDetails = String(details || '').slice(0, 4_000);
    const context = [
      workspaceId ? `Workspace: ${workspaceId}` : '',
      appVersion ? `Versão: ${appVersion}` : '',
      at ? `Registrado em: ${at}` : ''
    ].filter(Boolean).join(' · ');
    const subject = `[ATRIUM] Erro ${safeCode} — ${cleanScope}`.replace(/[\r\n]+/g, ' ');
    const text = [
      `Código: ${safeCode}`,
      `Escopo: ${cleanScope}`,
      `Mensagem: ${cleanMessage}`,
      context,
      cleanDetails ? `\nDetalhes técnicos:\n${cleanDetails}` : '',
      '',
      'Relato enviado pelo próprio usuário na interface do ATRIUM (consentimento explícito).'
    ].filter(Boolean).join('\n');
    const html = `<div style="font-family:system-ui,sans-serif;color:#252A2E;">
      <p><strong>Código:</strong> ${escapeHtml(safeCode)}</p>
      <p><strong>Escopo:</strong> ${escapeHtml(cleanScope)}</p>
      <p><strong>Mensagem:</strong> ${escapeHtml(cleanMessage)}</p>
      ${context ? `<p style="color:#737B80;font-size:12px;">${escapeHtml(context)}</p>` : ''}
      ${cleanDetails ? `<pre style="white-space:pre-wrap;background:#F3F4F2;padding:12px;border-radius:10px;font-size:12px;">${escapeHtml(cleanDetails)}</pre>` : ''}
      <p style="color:#737B80;font-size:12px;">Relato enviado pelo próprio usuário na interface do ATRIUM (consentimento explícito).</p>
    </div>`;
    return this._sendPreparedEmail({
      recipient: PLATFORM_SUPPORT_EMAIL,
      subject,
      text,
      html,
      successMessage: () => `Relato ${safeCode} enviado ao suporte da plataforma.`,
      failureMessage: `Não foi possível enviar o relato ${safeCode} por e-mail.`
    });
  }

  async sendPublicationEmail({ recipient, publication }) {
    if (!publication || typeof publication !== 'object') {
      throw Object.assign(new Error('Publicação inválida ou não informada.'), { statusCode: 400 });
    }

    const processNum = sanitizeHeaderField(publication.process || publication.number || '').slice(0, 80);
    const courtLabel = sanitizeHeaderField(publication.court || '').slice(0, 80);
    const subject = sanitizeHeaderField(processNum
      ? `ATRIUM — Publicação judicial — ${processNum}${courtLabel ? ` — ${courtLabel}` : ''}`
      : 'ATRIUM — Nova publicação judicial');

    const client = String(publication.client || '').trim();
    const court = String(publication.court || '').trim();
    const source = String(publication.source || 'Diário de Justiça Eletrônico Nacional').trim();
    const term = String(publication.term || '').trim();
    const rawText = readablePublicationText(publication.ln || publication.fullText || publication.text || publication.sourceText || publication.description || 'Sem conteúdo adicional.', publication.fullTextSource);

    let pubDateFormatted = 'Não informada';
    if (publication.publishedAt) {
      const dateStr = String(publication.publishedAt).trim();
      const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        pubDateFormatted = `${m[3]}/${m[2]}/${m[1]}`;
      } else {
        try {
          const d = new Date(dateStr);
          if (!isNaN(d.getTime())) {
            pubDateFormatted = d.toLocaleDateString('pt-BR', { timeZone: EMAIL_TIME_ZONE });
          } else {
            pubDateFormatted = dateStr;
          }
        } catch {
          pubDateFormatted = dateStr;
        }
      }
    }

    // Montagem da versão texto puro (Plain Text)
    let plain = 'ATRIUM\nPublicação Judicial\n\n';
    if (processNum) plain += `Processo:\n${processNum}\n\n`;
    if (client) plain += `Cliente:\n${client}\n\n`;
    if (court) plain += `Tribunal:\n${court}\n\n`;
    plain += `Data da publicação:\n${pubDateFormatted}\n\n`;
    plain += `Fonte:\n${source}\n\n`;
    if (term) plain += `Termo monitorado:\n${term}\n\n`;
    plain += '--------------------------------\n\n';
    plain += 'Conteúdo da publicação:\n\n';
    plain += `${rawText}\n\n`;
    plain += '--------------------------------\n\n';
    plain += 'Esta mensagem foi enviada pelo ATRIUM a partir de uma publicação capturada e armazenada no sistema.\n';

    // Montagem da versão HTML com escape estrito de segurança contra XSS
    const safeProcess = escapeHtml(processNum);
    const safeClient = escapeHtml(client);
    const safeCourt = escapeHtml(court);
    const safeDate = escapeHtml(pubDateFormatted);
    const safeSource = escapeHtml(source);
    const safeTerm = escapeHtml(term);
    const safeEscapedText = escapeHtml(rawText).replace(/\r?\n/g, '<br>');

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff; color: #1e293b; line-height: 1.5;">
        <div style="margin-bottom: 20px; border-bottom: 2px solid #d4af37; padding-bottom: 12px;">
          <h2 style="margin: 0; color: #0f172a; font-size: 20px;">ATRIUM</h2>
          <p style="margin: 4px 0 0; color: #64748b; font-size: 13px;">Publicação Judicial</p>
        </div>

        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
          ${safeProcess ? `<tr><td style="padding: 6px 0; color: #64748b; width: 140px; font-weight: 600;">Processo:</td><td style="padding: 6px 0; color: #0f172a; font-weight: 700;">${safeProcess}</td></tr>` : ''}
          ${safeClient ? `<tr><td style="padding: 6px 0; color: #64748b; font-weight: 600;">Cliente:</td><td style="padding: 6px 0; color: #1e293b;">${safeClient}</td></tr>` : ''}
          ${safeCourt ? `<tr><td style="padding: 6px 0; color: #64748b; font-weight: 600;">Tribunal:</td><td style="padding: 6px 0; color: #1e293b;">${safeCourt}</td></tr>` : ''}
          <tr><td style="padding: 6px 0; color: #64748b; font-weight: 600;">Data da publicação:</td><td style="padding: 6px 0; color: #1e293b;">${safeDate}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b; font-weight: 600;">Fonte:</td><td style="padding: 6px 0; color: #1e293b;">${safeSource}</td></tr>
          ${safeTerm ? `<tr><td style="padding: 6px 0; color: #64748b; font-weight: 600;">Termo monitorado:</td><td style="padding: 6px 0; color: #1e293b;">${safeTerm}</td></tr>` : ''}
        </table>

        <div style="border-top: 1px solid #e2e8f0; padding-top: 16px; margin-bottom: 20px;">
          <p style="margin: 0 0 10px; font-size: 13px; font-weight: 700; color: #475569; text-transform: uppercase; letter-spacing: 0.05em;">Conteúdo da publicação:</p>
          <div style="background: #f8fafc; padding: 16px; border-radius: 6px; border: 1px solid #e2e8f0; font-size: 13.5px; color: #334155; line-height: 1.6; word-break: break-word;">
            ${safeEscapedText}
          </div>
        </div>

        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0 16px;">
        <p style="margin: 0; font-size: 12px; color: #94a3b8; text-align: center; line-height: 1.4;">
          Esta mensagem foi enviada pelo ATRIUM a partir de uma publicação capturada e armazenada no sistema.
        </p>
      </div>
    `;

    const result = await this._sendPreparedEmail({
      recipient,
      subject,
      text: plain,
      html,
      successMessage: normalizedRecipient => `Publicação enviada com sucesso para ${normalizedRecipient}.`,
      failureMessage: 'Falha ao enviar publicação por e-mail. Verifique as configurações SMTP.'
    });
    return {
      ...result,
      contentPolicy: MANUAL_EMAIL_CONTENT_POLICY,
      includesRestrictedContent: publicationHasRestrictedOrPrivateContent(publication)
    };
  }

  async sendPublicationsDigestEmail({ recipient, publications }) {
    if (!Array.isArray(publications) || publications.length === 0) {
      throw Object.assign(new Error('Informe ao menos uma publicação para gerar o boletim.'), { statusCode: 400 });
    }
    if (publications.length > 100) {
      throw Object.assign(new Error('O boletim aceita no máximo 100 publicações por envio.'), { statusCode: 400 });
    }
    if (publications.some(publication => !publication || typeof publication !== 'object')) {
      throw Object.assign(new Error('O boletim contém uma publicação inválida.'), { statusCode: 400 });
    }

    const dateLabel = new Date().toLocaleDateString('pt-BR', { timeZone: EMAIL_TIME_ZONE });
    const subject = `ATRIUM — Boletim de publicações — ${dateLabel} — ${publications.length} ${publications.length === 1 ? 'publicação' : 'publicações'}`;
    const htmlItems = [];
    const textItems = [];

    publications.forEach((publication, index) => {
      const processNum = String(publication.process || publication.number || 'Processo sem número').trim();
      const court = String(publication.court || publication.source || 'Diário de Justiça Eletrônico Nacional').trim();
      const county = String(publication.county || publication.courtUnit || '').trim();
      const client = String(publication.client || '').trim();
      const opposingParty = String(publication.opposingParty || '').trim();
      const term = String(publication.term || '').trim();
      const lawyers = String(publication.lawyers || '').trim();
      const rawText = readablePublicationText(publication.ln || publication.fullText || publication.text || publication.sourceText || publication.description || 'Sem conteúdo adicional.', publication.fullTextSource);
      const rawLink = String(publication.link || '').trim();
      const safeLink = /^https?:\/\//i.test(rawLink) ? rawLink : '';
      const publicationDate = formatPublicationDate(publication.publishedAt);
      const availableDate = formatPublicationDate(publication.disponibilizadoEm, publicationDate);
      const parties = [client, opposingParty].filter(Boolean).join(' vs ');

      const isInpi = publication.source === 'INPI' || publication.origin === 'inpi_rpi' || /inpi/i.test(court);

      if (isInpi) {
        htmlItems.push(`
        <section style="margin-bottom: 28px; padding-bottom: 20px; border-bottom: 1px solid #e2e8f0;">
          <p style="margin: 0 0 4px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #64748b;">Título</p>
          <p style="margin: 0 0 10px; font-weight: 700; color: #0f172a; font-size: 15px;">${escapeHtml(publication.title || `Marcas. Revista da Propriedade Industrial RPI de ${publicationDate}`)}</p>
          ${term ? `
          <div style="margin-bottom: 12px; padding: 8px 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px;">
            <span style="font-size: 11px; color: #64748b; font-weight: 600; text-transform: uppercase; display: block; margin-bottom: 2px;">Termo encontrado</span>
            <strong style="color: #0f172a; font-size: 14px;">${escapeHtml(term)}</strong>
          </div>` : ''}
          <table style="width: 100%; border-collapse: collapse; margin-bottom: 12px; font-size: 13px;">
            <tr>
              <td style="padding: 4px 0; color: #64748b; width: 140px;"><strong>Data de publicação:</strong></td>
              <td style="padding: 4px 0; color: #0f172a;">${escapeHtml(publicationDate)}</td>
            </tr>
            <tr>
              <td style="padding: 4px 0; color: #64748b;"><strong>Diário:</strong></td>
              <td style="padding: 4px 0; color: #0f172a;">INPI / RPI Marcas</td>
            </tr>
          </table>
          <p style="margin: 0 0 4px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #64748b;">Publicação</p>
          <div style="margin-top: 4px; padding: 14px; background: #f8fafc; border-left: 4px solid #DFBE6A; border-radius: 0 8px 8px 0; font-size: 13px; line-height: 1.6; color: #1e293b; word-break: break-word;">${escapeHtml(rawText)}</div>
          ${safeLink ? `<p style="margin: 14px 0 0;"><a href="${escapeHtml(safeLink)}" style="display: inline-block; padding: 9px 18px; background: #0f172a; color: #DFBE6A; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 13px; border: 1px solid #DFBE6A;">Acessar publicação →</a></p>` : ''}
        </section>`);
      } else {
        htmlItems.push(`
        <section style="margin-bottom: 28px; padding-bottom: 20px; border-bottom: 1px solid #e2e8f0;">
          <p style="margin: 0 0 4px; font-weight: 700; color: #0f172a; font-size: 15px;">${escapeHtml(court)}</p>
          ${county ? `<p style="margin: 0 0 4px; color: #475569;">Vara: ${escapeHtml(county)}</p>` : ''}
          <p style="margin: 0 0 10px; color: #64748b; font-size: 13px;">Disponibilizado em ${escapeHtml(availableDate)} — publicado em ${escapeHtml(publicationDate)}</p>
          <p style="margin: 0 0 6px;"><strong>Processo:</strong> <span style="font-family: monospace;">${escapeHtml(processNum)}</span></p>
          ${term ? `<p style="margin: 0 0 6px;"><strong>Termo monitorado:</strong> ${escapeHtml(term)}</p>` : ''}
          ${parties ? `<p style="margin: 0 0 6px;"><strong>Partes:</strong> ${escapeHtml(parties)}</p>` : ''}
          ${lawyers ? `<p style="margin: 0 0 8px;"><strong>Advogados:</strong> ${escapeHtml(lawyers)}</p>` : ''}
          <div style="margin-top: 10px; padding: 14px; background: #f8fafc; border-left: 4px solid #b8860b; border-radius: 0 8px 8px 0; white-space: pre-wrap; word-break: break-word;">${escapeHtml(rawText)}</div>
          ${safeLink ? `<p style="margin: 10px 0 0;"><a href="${escapeHtml(safeLink)}" style="color: #2563eb;">Consultar fonte oficial</a></p>` : ''}
        </section>`);
      }

      textItems.push([
        `PUBLICAÇÃO ${index + 1}`,
        court,
        county ? `Vara: ${county}` : '',
        `Disponibilizado em ${availableDate} — publicado em ${publicationDate}`,
        `Processo: ${processNum}`,
        term ? `Termo monitorado: ${term}` : '',
        parties ? `Partes: ${parties}` : '',
        lawyers ? `Advogados: ${lawyers}` : '',
        '',
        rawText,
        safeLink ? `Fonte oficial: ${safeLink}` : ''
      ].filter(line => line !== '').join('\n'));
    });

    const text = [
      'ATRIUM',
      `Boletim de publicações de ${dateLabel}`,
      `${publications.length} ${plural(publications.length, 'publicação', 'publicações')} ${plural(publications.length, 'selecionada', 'selecionadas')}.`,
      '',
      textItems.join('\n\n------------------------------------------------------------\n\n'),
      '',
      'Este boletim foi enviado manualmente pelo ATRIUM a partir de publicações capturadas e armazenadas no sistema.'
    ].join('\n');

    const html = `<!DOCTYPE html>
      <html lang="pt-BR">
        <head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
        <body style="margin: 0; padding: 24px; background: #f4f6f8; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1e293b;">
          <main style="max-width: 680px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
            <header style="background: #0f172a; padding: 24px 32px; border-bottom: 3px solid #b8860b; color: #ffffff;">
              <h1 style="margin: 0; color: #d4af37; font-size: 20px;">ATRIUM</h1>
              <p style="margin: 4px 0 0; color: #cbd5e1; font-size: 13px;">Boletim de Publicações</p>
            </header>
            <div style="padding: 32px; font-size: 14px; line-height: 1.6;">
              <p style="margin: 0 0 24px;">Este boletim contém <strong>${publications.length} ${plural(publications.length, 'publicação', 'publicações')}</strong> ${plural(publications.length, 'selecionada', 'selecionadas')} em ${escapeHtml(dateLabel)}.</p>
              ${htmlItems.join('')}
              <p style="margin: 24px 0 0; color: #64748b; font-size: 12px; text-align: center;">Enviado manualmente pelo ATRIUM.</p>
            </div>
          </main>
        </body>
      </html>`;

    const result = await this._sendPreparedEmail({
      recipient,
      subject,
      text,
      html,
      successMessage: normalizedRecipient => `Boletim com ${publications.length} ${plural(publications.length, 'publicação', 'publicações')} enviado com sucesso para ${normalizedRecipient}.`,
      failureMessage: 'Falha ao enviar o boletim de publicações. Verifique as configurações SMTP.'
    });

    return {
      ...result,
      count: publications.length,
      emailHtml: html,
      emailText: text,
      contentPolicy: MANUAL_EMAIL_CONTENT_POLICY,
      includesRestrictedContent: publications.some(publicationHasRestrictedOrPrivateContent)
    };
  }

  async getReceivers() {
    const config = await this.readRawConfig();
    const storedReceivers = Array.isArray(config.receivers) ? config.receivers : [];
    const users = this.workspaceId ? (this.security?.listUsers?.(this.workspaceId) || []) : [];

    return storedReceivers.map(r => {
      if (r.type === 'internal') {
        const user = users.find(u => u.id === r.userId || u.username === r.userId);
        if (user) {
          const userStatus = user.status || 'active';
          const effectiveEnabled = Boolean(r.enabled && userStatus === 'active');
          return {
            id: r.id,
            type: 'internal',
            userId: user.id || r.userId,
            name: user.displayName || user.username,
            email: (user.email || '').trim().toLowerCase(),
            enabled: Boolean(r.enabled),
            userStatus,
            effectiveEnabled,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt
          };
        } else {
          return {
            id: r.id,
            type: 'internal',
            userId: r.userId,
            name: r.name || 'Usuário Inativo',
            email: (r.email || '').trim().toLowerCase(),
            enabled: Boolean(r.enabled),
            userStatus: 'inactive',
            effectiveEnabled: false,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt
          };
        }
      }

      // External receiver
      return {
        id: r.id,
        type: 'external',
        userId: null,
        name: r.name,
        email: (r.email || '').trim().toLowerCase(),
        enabled: Boolean(r.enabled),
        userStatus: null,
        effectiveEnabled: Boolean(r.enabled),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt
      };
    });
  }

  async addReceiver({ type, userId, name, email }) {
    const normalizedType = type === 'internal' ? 'internal' : 'external';
    let resolvedName = '';
    let resolvedEmail = '';
    let targetUserId = null;

    if (normalizedType === 'internal') {
      const cleanUserId = String(userId || '').trim();
      if (!cleanUserId) {
        throw Object.assign(new Error('Selecione um usuário interno válido.'), { statusCode: 400 });
      }
      const users = this.workspaceId ? (this.security?.listUsers?.(this.workspaceId) || []) : [];
      const user = users.find(u => u.id === cleanUserId || u.username === cleanUserId);
      if (!user) {
        throw Object.assign(new Error('Usuário interno não localizado.'), { statusCode: 404 });
      }
      if (user.status !== 'active') {
        throw Object.assign(new Error('Somente usuários ativos podem ser cadastrados como destinatários.'), { statusCode: 400 });
      }
      const userEmail = String(user.email || '').trim().toLowerCase();
      if (!userEmail || !isValidEmail(userEmail)) {
        throw Object.assign(new Error('O usuário selecionado não possui um endereço de e-mail válido cadastrado.'), { statusCode: 400 });
      }
      resolvedName = user.displayName || user.username;
      resolvedEmail = userEmail;
      targetUserId = user.id || cleanUserId;
    } else {
      const cleanName = String(name || '').trim();
      if (cleanName.length < 2 || cleanName.length > 120) {
        throw Object.assign(new Error('O nome do destinatário deve ter entre 2 e 120 caracteres.'), { statusCode: 400 });
      }
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail || !isValidEmail(cleanEmail) || cleanEmail.length > 254) {
        throw Object.assign(new Error('Informe um endereço de e-mail válido para o destinatário.'), { statusCode: 400 });
      }
      resolvedName = cleanName;
      resolvedEmail = cleanEmail;
    }

    return this._withConfigLock(async () => {
      // Validação de Duplicidade (case-insensitive trim) contra todos os destinatários existentes
      const currentReceivers = await this.getReceivers();
      const duplicate = currentReceivers.find(r => r.email.toLowerCase() === resolvedEmail);
      if (duplicate) {
        throw Object.assign(new Error('Este endereço já está cadastrado como destinatário.'), { statusCode: 409 });
      }

      const id = `rcv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const now = new Date().toISOString();
      const newRecord = {
        id,
        type: normalizedType,
        userId: targetUserId,
        name: resolvedName,
        email: resolvedEmail,
        enabled: true,
        createdAt: now,
        updatedAt: now
      };

      const config = await this.readRawConfig();
      config.receivers = Array.isArray(config.receivers) ? config.receivers : [];
      config.receivers.push(newRecord);
      await this.saveRawConfig(config);

      const all = await this.getReceivers();
      return all.find(r => r.id === id);
    });
  }

  async updateReceiver(id, { name, email, enabled }) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw Object.assign(new Error('ID do destinatário não informado.'), { statusCode: 400 });
    }

    return this._withConfigLock(async () => {
      const config = await this.readRawConfig();
      config.receivers = Array.isArray(config.receivers) ? config.receivers : [];
      const index = config.receivers.findIndex(r => r.id === cleanId);
      if (index === -1) {
        throw Object.assign(new Error('Destinatário não encontrado.'), { statusCode: 404 });
      }

      const record = config.receivers[index];
      const now = new Date().toISOString();

      if (enabled !== undefined) {
        record.enabled = Boolean(enabled);
      }

      if (record.type === 'external') {
        if (name !== undefined) {
          const cleanName = String(name || '').trim();
          if (cleanName.length < 2 || cleanName.length > 120) {
            throw Object.assign(new Error('O nome do destinatário deve ter entre 2 e 120 caracteres.'), { statusCode: 400 });
          }
          record.name = cleanName;
        }
        if (email !== undefined) {
          const cleanEmail = String(email || '').trim().toLowerCase();
          if (!cleanEmail || !isValidEmail(cleanEmail) || cleanEmail.length > 254) {
            throw Object.assign(new Error('Informe um endereço de e-mail válido para o destinatário.'), { statusCode: 400 });
          }
          // Validação de Duplicidade contra os OUTROS destinatários
          const currentReceivers = await this.getReceivers();
          const duplicate = currentReceivers.find(r => r.id !== cleanId && r.email.toLowerCase() === cleanEmail);
          if (duplicate) {
            throw Object.assign(new Error('Este endereço já está cadastrado como destinatário.'), { statusCode: 409 });
          }
          record.email = cleanEmail;
        }
      }

      record.updatedAt = now;
      config.receivers[index] = record;
      await this.saveRawConfig(config);

      const all = await this.getReceivers();
      return all.find(r => r.id === cleanId);
    });
  }

  async deleteReceiver(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw Object.assign(new Error('ID do destinatário não informado.'), { statusCode: 400 });
    }

    return this._withConfigLock(async () => {
      const config = await this.readRawConfig();
      config.receivers = Array.isArray(config.receivers) ? config.receivers : [];
      const index = config.receivers.findIndex(r => r.id === cleanId);
      if (index === -1) {
        throw Object.assign(new Error('Destinatário não encontrado.'), { statusCode: 404 });
      }

      const removed = config.receivers.splice(index, 1)[0];
      await this.saveRawConfig(config);

      return {
        ok: true,
        removedId: cleanId,
        removed
      };
    });
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatPublicationDate(value, fallback = 'Não informada') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return `${match[3]}/${match[2]}/${match[1]}`;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? raw : date.toLocaleDateString('pt-BR', { timeZone: EMAIL_TIME_ZONE });
}

export { maskEmail, isValidEmail };
