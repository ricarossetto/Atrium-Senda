import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { generateTotp } from '../lib/security.mjs';
import { createAssistantFeature } from '../js/features/assistant.js';
import { postJson, startTestServer } from './helpers.mjs';

const assistantSource = fs.readFileSync(new URL('../js/features/assistant.js', import.meta.url), 'utf8');
const portalSource = fs.readFileSync(new URL('../js/portal.js', import.meta.url), 'utf8');
assert.match(assistantSource, /export function createAssistantFeature\(/);
const assistantImports = [...assistantSource.matchAll(/^\s*import\s[^'"]*['"]([^'"?]+)/gm)].map(([, file]) => file);
assert.ok(assistantImports.every(file => /^\.\.\/core\/[\w-]+\.js$/.test(file)), `assistant.js só pode importar do núcleo, e não do portal ou de features: ${assistantImports}`);
assert.doesNotMatch(assistantSource, /\bfetch\s*\(/, 'assistant.js deve usar apenas secureFetch injetado');
assert.doesNotMatch(assistantSource, /localStorage|sessionStorage|Store\.|store\.state/);
assert.match(portalSource, /checkAiStatus\(\)\s*\{\s*if\s*\(!this\.isStateReadyForRender\(\)\)\s*return false;\s*return getAssistantFeature\(\)\.checkStatus\(\);\s*\}/);
assert.doesNotMatch(portalSource, /aiChatHistory:\s*\[\]|aiConfigured:\s*false|isAiTyping:\s*false/);
assert.doesNotMatch(assistantSource, /<datalist/);
assert.doesNotMatch(assistantSource, /['"]aiProviderModelList['"]/);
assert.match(assistantSource, /data-combobox-option/);
assert.match(assistantSource, /renderModelOptions/);
assert.match(portalSource, /installModalComboboxes/);
assert.match(portalSource, /installComboboxes:\s*installModalComboboxes/);

function makeElement() {
  const listeners = new Map();
  return {
    dataset: {},
    style: {},
    classList: { add() {}, remove() {}, contains() { return true; } },
    addEventListener(type, listener) {
      const entries = listeners.get(type) || [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    emit(type, event = {}) { for (const listener of listeners.get(type) || []) listener({ target: this, preventDefault() {}, ...event }); },
    count(type) { return (listeners.get(type) || []).length; },
    requestSubmit() { this.submitCount = (this.submitCount || 0) + 1; }
  };
}

const listenerIds = ['btnOpenGeminiKeyModal', 'geminiKeyClose', 'geminiKeyCancel', 'geminiKeyBackdrop', 'geminiKeyForm', 'btnOpenKeyModalFromCard', 'btnRetryAiProviders', 'btnClearAiConversation', 'assistantContextSelect', 'aiChatForm', 'aiChatInput', 'btnApplyCodexSkill'];
const listenerElements = Object.fromEntries(listenerIds.map(id => [id, makeElement()]));
const quickPrompt = makeElement();
quickPrompt.dataset.prompt = 'PROMPT RÁPIDO SINTÉTICO';
const listenerDocument = {
  body: { style: {} },
  getElementById: id => listenerElements[id] || null,
  querySelectorAll: selector => selector === '.quick-prompt-btn' ? [quickPrompt] : []
};
let comboboxInstalls = 0;
const listenerFeature = createAssistantFeature({
  documentRef: listenerDocument,
  windowRef: { setTimeout },
  secureFetch: async () => ({ ok: true, json: async () => ({}) }),
  installComboboxes: element => { comboboxInstalls++; assert.equal(element, listenerElements.geminiKeyBackdrop); }
});
assert.equal(listenerFeature.init(), true);
assert.equal(listenerFeature.init(), false);
assert.equal(comboboxInstalls, 1, 'combobox oficial deve ser instalado uma única vez no backdrop de IA');
for (const element of [...Object.values(listenerElements), quickPrompt]) {
  for (const type of ['click', 'submit', 'keydown']) assert.ok(element.count(type) <= 1, `listener duplicado: ${type}`);
}
listenerElements.aiChatInput.emit('keydown', { key: 'Enter', shiftKey: false });
assert.equal(listenerElements.aiChatForm.submitCount, 1);
listenerElements.aiChatInput.emit('keydown', { key: 'Enter', shiftKey: true });
assert.equal(listenerElements.aiChatForm.submitCount, 1);
let quickCalls = 0;
listenerFeature.sendQuickPrompt = text => { quickCalls++; assert.equal(text, quickPrompt.dataset.prompt); };
quickPrompt.emit('click');
assert.equal(quickCalls, 1);
await assert.rejects(() => listenerFeature.saveKey('curta'), /Chave inválida/);

const MARKDOWN_FIXTURE = `# Título Sintético

Texto com **negrito**, *itálico* e \`código inline\`.

\`\`\`js
const valor = "<script>alert(1)</script>";
\`\`\`

- item um
- item dois

> citação sintética

linha um
linha dois

<script>alert(1)</script>`;

const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1' } });
const browser = await chromium.launch({ headless: true });

try {
  const session = await setupMaster(server.baseUrl);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const separator = session.cookie.indexOf('=');
  await context.addCookies([{
    name: session.cookie.slice(0, separator),
    value: session.cookie.slice(separator + 1),
    url: server.baseUrl
  }]);
  const page = await context.newPage();
  await page.addInitScript(() => {
    const NativeDate = Date;
    const fixedNow = NativeDate.parse('2026-08-29T12:00:00-03:00');
    class FixedDate extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [fixedNow])); }
      static now() { return fixedNow; }
    }
    window.Date = FixedDate;
    localStorage.setItem('jurisflow_tour_completed', 'true');
    localStorage.setItem('jurisflow_tour_seen', 'true');
    localStorage.setItem('atrium_tour_seen', 'true');
  });
  await page.goto(server.baseUrl, { waitUntil: 'networkidle' });
  await page.locator('#appShell:not(.hidden)').waitFor();

  const characterization = await page.evaluate(async markdownFixture => {
    const app = window.portalApp;
    const store = window.Atrium.Store;
    const makeResponse = (ok, payload) => ({ ok, async json() { return payload; } });
    const requests = [];
    const audits = [];
    const originalAudit = store.audit.bind(store);
    store.audit = (action, detail) => {
      audits.push({ action, detail });
      return originalAudit(action, detail);
    };
    let statusMode = 'configured';
    window.KellerAuth.secureFetch = async (url, options = {}) => {
      requests.push({ url, options: { ...options, body: options.body ? JSON.parse(options.body) : undefined } });
      if (url === '/api/ai/status') {
        if (statusMode === 'failure') throw new Error('Falha sintética de status');
        return makeResponse(true, { configured: statusMode === 'configured' });
      }
      if (url === '/api/ai/configure') return makeResponse(true, { message: 'Chave sintética validada', model: 'modelo-sintetico' });
      if (url === '/api/ai/providers') return makeResponse(true, {
        active: 'gemini',
        providers: [
          { id: 'gemini', label: 'Google Gemini', kind: 'gemini', defaultModel: 'gemini-3.5-flash-lite', configured: true },
          { id: 'zen-go', label: 'OpenCode Go', kind: 'openai-compatible', defaultModel: 'deepseek-v4.1-flash', baseUrl: 'https://opencode.ai/zen/go/v1', configured: false }
        ]
      });
      if (url === '/api/ai/chat') return makeResponse(true, { reply: markdownFixture, model: '' });
      throw new Error(`Endpoint inesperado: ${url}`);
    };

    const chip = document.getElementById('aiKeyStatusChip');
    const banner = document.getElementById('aiOnboardingBanner');
    const statuses = {};
    for (const mode of ['configured', 'unconfigured', 'failure']) {
      statusMode = mode;
      banner.style.display = 'block';
      await app.checkAiStatus();
      statuses[mode] = {
        configured: app.aiConfigured,
        chipText: chip.textContent,
        chipClass: chip.className,
        bannerDisplay: banner.style.display
      };
    }

    statusMode = 'configured';
    await app.openGeminiKeyModal();
    await new Promise(resolve => setTimeout(resolve, 80));
    const syntheticKey = 'synthetic-gemini-key-000000000000';
    await app.saveGeminiKey(`  ${syntheticKey}  `);
    app.closeGeminiKeyModal();

    store.state.intimations = [{
      id: 'intimation-test-001',
      title: 'Publicação Sintética',
      text: 'Texto judicial inteiramente sintético',
      process: '0000000-00.0000.0.00.0000'
    }];
    app.selectedIntimation = 'intimation-test-001';
    app.aiConfigured = true;
    app.aiChatHistory = Array.from({ length: 14 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      text: `histórico sintético ${index}`
    }));
    await app.sendAiMessage('Mensagem sintética\ncom segunda linha');
    const chatRequest = requests.findLast(item => item.url === '/api/ai/chat');
    const assistantMessage = document.querySelector('#aiChatMessages .assistant-message:last-child');
    const markdownHtml = assistantMessage.querySelector('.message-text').innerHTML;

    window.CODEX_LEGAL_SKILLS = [{
      id: 'skill-sintetica',
      title: 'Skill Sintética',
      name: 'Skill de Teste',
      description: 'Descrição sintética',
      instructions: 'I'.repeat(460)
    }];
    const skillSelect = document.getElementById('codexSkillSelect');
    skillSelect.innerHTML = '<option value="skill-sintetica">Skill Sintética</option>';
    skillSelect.value = 'skill-sintetica';
    skillSelect.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('btnApplyCodexSkill').click();

    return {
      statuses,
      configureRequest: requests.find(item => item.url === '/api/ai/configure'),
      chatPayload: chatRequest.options.body,
      markdownHtml,
      scriptElements: assistantMessage.querySelectorAll('script').length,
      history: app.aiChatHistory,
      skillDescription: document.getElementById('codexSkillDescription').textContent,
      skillTemplate: document.getElementById('aiChatInput').value,
      audits,
      keyInStore: JSON.stringify(store.state).includes(syntheticKey)
    };
  }, MARKDOWN_FIXTURE);

  const modelInjection = await page.evaluate(async () => {
    const payload = '<img src=x onerror="globalThis.__assistantModelInjected=true">';
    window.__assistantModelInjected = false;
    window.KellerAuth.secureFetch = async url => {
      if (url === '/api/ai/chat') return { ok: true, json: async () => ({ reply: 'Resposta sintética', model: payload }) };
      return { ok: true, json: async () => ({ configured: true }) };
    };
    await window.portalApp.sendAiMessage('Consulta sintética');
    const message = document.querySelector('#aiChatMessages .assistant-message:last-child');
    await new Promise(resolve => setTimeout(resolve, 50));
    return {
      text: message?.querySelector('.message-meta')?.textContent,
      injectedElements: message?.querySelectorAll('.message-meta img').length,
      executed: window.__assistantModelInjected
    };
  });
  assert.match(modelInjection.text || '', /<img src=x onerror=/);
  assert.equal(modelInjection.injectedElements, 0, 'Modelo do provedor não pode gerar elemento HTML.');
  assert.equal(modelInjection.executed, false, 'Modelo do provedor não pode executar handler.');

  const interactionCoverage = await page.evaluate(async () => {
    const app = window.portalApp;
    const input = document.getElementById('aiChatInput');
    const container = document.getElementById('aiChatMessages');
    const makeResponse = (ok, payload) => ({ ok, async json() { return payload; } });
    let requests = 0;
    const auxiliaryRequests = [];
    let release;
    window.KellerAuth.secureFetch = async (url, options = {}) => {
      auxiliaryRequests.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
      if (url === '/api/ai/chat') {
        requests++;
        return new Promise(resolve => { release = () => resolve(makeResponse(true, { reply: 'Resposta dupla sintética' })); });
      }
      if (url === '/api/ai/status') return makeResponse(true, { configured: true });
      return makeResponse(true, { model: 'modelo-sintetico' });
    };

    const baseFetch = window.KellerAuth.secureFetch;
    window.KellerAuth.secureFetch = async (url, options) => {
      if (url === '/api/ai/providers') return makeResponse(false, { message: 'falha sintetica de catalogo' });
      return baseFetch(url, options);
    };
    document.getElementById('btnOpenKeyModalFromCard').click();
    await new Promise(resolve => setTimeout(resolve, 80));
    const providerSelect = document.getElementById('aiProviderSelect');
    const providerFailure = {
      options: providerSelect.options.length,
      disabled: providerSelect.disabled,
      feedback: document.getElementById('aiProviderFeedbackText').textContent,
      retryVisible: !document.getElementById('btnRetryAiProviders').classList.contains('hidden')
    };

    window.KellerAuth.secureFetch = async (url, options) => {
      if (url === '/api/ai/providers') return makeResponse(true, {
        active: 'zen-go',
        providers: [
          { id: 'zen-go', label: 'OpenCode Go', kind: 'openai-compatible', defaultModel: 'deepseek-v4.1-flash', baseUrl: 'https://opencode.ai/zen/go/v1', configured: false, models: ['deepseek-v4.1-flash', 'kimi-k3', 'gpt-5.6-luna', 'deepseek-v4-flash-free'] },
          { id: 'gemini', label: 'Google Gemini', kind: 'gemini', defaultModel: 'gemini-3.5-flash-lite', configured: false }
        ]
      });
      return baseFetch(url, options);
    };
    document.getElementById('btnRetryAiProviders').click();
    await new Promise(resolve => setTimeout(resolve, 80));
    const providerRecovered = {
      options: [...providerSelect.options].map(option => option.value),
      selected: providerSelect.value,
      disabled: providerSelect.disabled,
      baseUrlVisible: !document.getElementById('aiProviderBaseUrlField').classList.contains('hidden'),
      modelValue: document.getElementById('aiProviderModel').value
    };

    const modelInput = document.getElementById('aiProviderModel');
    const modelListbox = document.getElementById('aiProviderModelListbox');
    const comboboxState = () => ({
      expanded: modelInput.getAttribute('aria-expanded'),
      hidden: modelListbox.classList.contains('hidden'),
      visible: [...modelListbox.querySelectorAll('[data-combobox-option]')]
        .filter(option => !option.classList.contains('hidden'))
        .map(option => option.getAttribute('data-value'))
    });
    const comboboxClosed = comboboxState();
    modelInput.click();
    await new Promise(resolve => setTimeout(resolve, 40));
    const comboboxOpen = {
      ...comboboxState(),
      groups: [...modelListbox.querySelectorAll('.modal-combobox-group-title')].map(node => node.textContent)
    };
    modelInput.value = 'kimi';
    modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 20));
    const comboboxFiltered = comboboxState();
    modelListbox.querySelector('[data-combobox-option]:not(.hidden)')?.click();
    const comboboxChosen = {
      value: modelInput.value,
      expanded: modelInput.getAttribute('aria-expanded'),
      hidden: modelListbox.classList.contains('hidden')
    };
    providerRecovered.modelCombobox = {
      closed: comboboxClosed,
      open: comboboxOpen,
      filtered: comboboxFiltered,
      chosen: comboboxChosen,
      datalistAbsent: !document.getElementById('aiProviderModelList')
    };

    const keyBackdrop = document.getElementById('geminiKeyBackdrop');
    app.openGeminiKeyModal();
    keyBackdrop.firstElementChild.click();
    const openAfterInsideClick = !keyBackdrop.classList.contains('hidden');
    keyBackdrop.click();
    const closedAfterBackdropClick = keyBackdrop.classList.contains('hidden');

    app.aiConfigured = true;
    app.aiChatHistory = [];
    const first = app.sendAiMessage('Primeira submissão sintética');
    await Promise.resolve();
    const second = app.sendAiMessage('Segunda submissão bloqueada');
    await Promise.resolve();
    const duringRequest = { requests, typingRows: container.querySelectorAll('.ai-typing-row').length };
    release();
    await Promise.all([first, second]);

    let failedRequests = 0;
    window.KellerAuth.secureFetch = async url => {
      if (url === '/api/ai/chat') {
        failedRequests++;
        return makeResponse(false, { message: '<script>erro sintético</script>' });
      }
      return makeResponse(true, { configured: true });
    };
    const historyBeforeFailure = app.aiChatHistory.length;
    await app.sendAiMessage('Falha sintética');
    const lastMessage = container.querySelector('.assistant-message:last-child');
    const failure = {
      requests: failedRequests,
      historyBefore: historyBeforeFailure,
      historyAfter: app.aiChatHistory.length,
      typingRows: container.querySelectorAll('.ai-typing-row').length,
      scriptElements: lastMessage.querySelectorAll('script').length,
      escapedText: lastMessage.textContent.includes('<script>erro sintético</script>')
    };

    app.clearAiConversation();
    const clear = { history: structuredClone(app.aiChatHistory), text: container.textContent.replace(/\s+/g, ' ').trim() };

    let enterRequests = 0;
    const enterUrls = [];
    window.KellerAuth.secureFetch = async url => {
      // O contrato é "um Enter = um envio de chat": chamadas auxiliares de status
      // e catálogo não contam (e podem ocorrer em paralelo por design).
      if (String(url) === '/api/ai/chat') enterRequests++;
      enterUrls.push(String(url));
      return makeResponse(true, { reply: 'Resposta via teclado' });
    };
    input.value = 'Mensagem Shift+Enter';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    await Promise.resolve();
    const afterShiftEnter = enterRequests;
    input.value = 'Mensagem Enter';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));

    return { providerFailure, providerRecovered, modalBackdrop: { openAfterInsideClick, closedAfterBackdropClick }, duringRequest, afterRequestTyping: container.querySelectorAll('.ai-typing-row').length, failure, clear, afterShiftEnter, afterEnter: enterRequests, enterUrls };
  });

  assert.deepEqual(characterization.statuses, {
    configured: { configured: true, chipText: 'Chave ativa', chipClass: 'status-chip connected', bannerDisplay: 'none' },
    unconfigured: { configured: false, chipText: 'Chave não configurada', chipClass: 'status-chip warning', bannerDisplay: 'block' },
    failure: { configured: false, chipText: 'Chave não configurada', chipClass: 'status-chip warning', bannerDisplay: 'block' }
  });
  assert.equal(characterization.configureRequest.url, '/api/ai/configure');
  assert.equal(characterization.configureRequest.options.method, 'POST');
  assert.deepEqual(characterization.configureRequest.options.body, { apiKey: 'synthetic-gemini-key-000000000000', provider: 'gemini' });
  assert.deepEqual(Object.keys(characterization.chatPayload), ['message', 'context', 'history']);
  assert.equal(characterization.chatPayload.history.length, 12);
  assert.equal(characterization.chatPayload.history[0].text, 'histórico sintético 2');
  assert.deepEqual(Object.keys(characterization.chatPayload.context), ['intimation']);
  assert.equal(characterization.chatPayload.context.intimation.id, 'intimation-test-001');
  assert.equal(characterization.history.at(-2).role, 'user');
  assert.equal(characterization.history.at(-1).role, 'assistant');
  assert.equal(createHash('sha256').update(characterization.markdownHtml, 'utf8').digest('hex'), '3f130f88bb3dcdc97af83a4056377cf8fd6b95ba75167ad58f7398157a73e640');
  assert.equal(characterization.scriptElements, 0);
  assert.equal(characterization.skillDescription, 'Skill Sintética: Descrição sintética');
  assert.equal(createHash('sha256').update(characterization.skillTemplate, 'utf8').digest('hex'), '6cf17ec6d1e86d4107e31c355a7d4b0153cfa3b94b33c8a61e457d79dd7d3e46');
  assert.equal(characterization.keyInStore, false);
  assert.equal(JSON.stringify(characterization.audits).includes('synthetic-gemini-key'), false);
  assert.equal(interactionCoverage.providerFailure.disabled, true, 'select fica desabilitado quando o catálogo falha');
  assert.equal(interactionCoverage.providerFailure.feedback, 'Não foi possível carregar os provedores de IA.');
  assert.equal(interactionCoverage.providerFailure.retryVisible, true);
  assert.deepEqual(interactionCoverage.providerRecovered.options, ['zen-go', 'gemini']);
  assert.equal(interactionCoverage.providerRecovered.selected, 'zen-go', 'provedor ativo deve ser pré-selecionado');
  assert.equal(interactionCoverage.providerRecovered.disabled, false);
  assert.equal(interactionCoverage.providerRecovered.baseUrlVisible, true, 'OpenCode Go exige URL base visível');
  assert.equal(interactionCoverage.providerRecovered.modelValue, 'deepseek-v4.1-flash');
  const modelCombobox = interactionCoverage.providerRecovered.modelCombobox;
  assert.deepEqual(modelCombobox.closed, {
    expanded: 'false',
    hidden: true,
    visible: ['gpt-5.6-luna', 'deepseek-v4.1-flash', 'kimi-k3', 'deepseek-v4-flash-free']
  });
  assert.deepEqual(modelCombobox.open, {
    expanded: 'true',
    hidden: false,
    visible: ['deepseek-v4.1-flash'],
    groups: ['GPT (OpenAI)', 'DeepSeek', 'Kimi (Moonshot)', 'Opções gratuitas']
  });
  assert.deepEqual(modelCombobox.filtered, { expanded: 'true', hidden: false, visible: ['kimi-k3'] });
  assert.deepEqual(modelCombobox.chosen, { value: 'kimi-k3', expanded: 'false', hidden: true });
  assert.equal(modelCombobox.datalistAbsent, true, 'datalist nativo deve ter sido removido do modal de IA');
  assert.deepEqual(interactionCoverage.modalBackdrop, { openAfterInsideClick: true, closedAfterBackdropClick: true });
  assert.deepEqual(interactionCoverage.duringRequest, { requests: 1, typingRows: 1 });
  assert.equal(interactionCoverage.afterRequestTyping, 0);
  assert.deepEqual(interactionCoverage.failure, { requests: 1, historyBefore: 2, historyAfter: 2, typingRows: 0, scriptElements: 0, escapedText: true });
  assert.deepEqual(interactionCoverage.clear.history, []);
  assert.match(interactionCoverage.clear.text, /Conversa reiniciada\. Em que posso auxiliá-lo\(a\) agora com suas intimações, prazos ou minutas\?/);
  assert.equal(interactionCoverage.afterShiftEnter, 0);
  assert.equal(interactionCoverage.afterEnter, 1, `Chamadas no Enter: ${JSON.stringify(interactionCoverage.enterUrls)}`);
  console.log('✓ Feature modular do Assistente IA: arquitetura, segurança e contratos preservados.');
  await context.close();
} finally {
  await browser.close();
  await server.stop();
}

async function setupMaster(baseUrl) {
  let responseValue = await postJson(`${baseUrl}/api/auth/setup`, {
    username: 'admin.assistant.feature',
    displayName: 'Administradora Assistente Sintética',
    password: 'Assistant-Feature-2026!'
  });
  const setup = await responseValue.json();
  assert.equal(responseValue.status, 200);
  responseValue = await postJson(`${baseUrl}/api/auth/setup/verify`, {
    setupToken: setup.setupToken,
    code: generateTotp(setup.manualSecret)
  });
  assert.equal(responseValue.status, 200);
  return { cookie: responseValue.headers.get('set-cookie').split(';')[0] };
}
