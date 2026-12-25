/**
 * Rodada 39B-R12 — achados da conferência no navegador (39F): R39F-F-01 a R39F-F-05 e R39F-F-07.
 *
 * O leiaute é conferido pelo CSS que a página carrega: a mesma ordem de arquivos do index.html, com especificidade,
 * `@media` e `@container`. As larguras de texto usadas aqui foram medidas no navegador na rodada 39F. Isto não
 * substitui a conferência visual, que abre a tela e lê a imagem.
 *
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createBackupFilesPanel } from '../js/features/backup-files.js';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

// ============================================================================
// Cascata: qual declaração vale para um elemento em cada largura
// ============================================================================

/** Divide no separador, sem entrar em parênteses nem colchetes. */
function split(text, separator) {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if ('(['.includes(char)) depth += 1;
    if (')]'.includes(char)) depth -= 1;
    if (!depth && separator.test(char)) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map(part => part.trim()).filter(Boolean);
}

/** Regras na ordem do arquivo, cada uma com as condições dos blocos em que está. */
function parseRules(css, conditions = [], rules = []) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (let at = 0; at < clean.length;) {
    const open = clean.indexOf('{', at);
    if (open < 0) break;
    const prelude = clean.slice(at, open).split(';').pop().trim();
    let close = open + 1;
    for (let depth = 1; depth; close += 1) depth += { '{': 1, '}': -1 }[clean[close]] || 0;
    const body = clean.slice(open + 1, close - 1);
    if (/^@(media|container)/.test(prelude)) parseRules(body, [...conditions, prelude], rules);
    else if (!prelude.startsWith('@')) rules.push({ conditions, selectors: split(prelude, /,/), declarations: split(body, /;/) });
    at = close;
  }
  return rules;
}

/** Especificidade se o elemento atende à parte do seletor; `null` se não atende ou se depende de estado, como `:hover`. */
function matchCompound(compound, element) {
  let score = 0;
  let rest = compound;
  const functional = /:(is|where|not)\(((?:[^()]|\([^()]*\))*)\)/;
  for (let found = functional.exec(rest); found; found = functional.exec(rest)) {
    const scores = split(found[2], /,/).map(option => (/[\s>+~]/.test(option) ? null : matchCompound(option, element))).filter(value => value !== null);
    if ((found[1] === 'not') === scores.length > 0) return null;
    if (found[1] === 'is') score += Math.max(...scores);
    if (found[1] === 'not') score += 100;
    rest = rest.replace(found[0], '');
  }
  if (rest.includes(':')) return null;
  for (const [token] of rest.matchAll(/[#.]?[\w-]+|\[[^\]]+\]|\*/g)) {
    if (token === '*') continue;
    const value = token.slice(1);
    const [, name, expected] = /^\[([\w-]+)(?:="?([^"]*)"?)?\]$/.exec(token) || [];
    const matches = token[0] === '#' ? element.id === value
      : token[0] === '.' ? element.classes.includes(value)
        : name ? name in element.attributes && (expected === undefined || element.attributes[name] === expected)
          : element.tag === token;
    if (!matches) return null;
    score += token[0] === '#' ? 10_000 : /^[.[]/.test(token) ? 100 : 1;
  }
  return score;
}

function matchSelector(selector, path) {
  // `:is()` e `:where()` com descendentes dentro não são usados nos elementos conferidos aqui.
  const parts = split(selector.replace(/\s*>\s*/g, ' >'), /\s/);
  const walk = (part, at) => {
    const child = parts[part].startsWith('>');
    const own = matchCompound(parts[part].replace('>', ''), path[at]);
    if (own === null) return null;
    if (part === 0) return own;
    for (let parent = at - 1; parent >= (child ? Math.max(at - 1, 0) : 0); parent -= 1) {
      const above = walk(part - 1, parent);
      if (above !== null) return above + own;
    }
    return null;
  };
  return walk(parts.length - 1, path.length - 1);
}

/** "section.document-archive#x" vira um elemento; o caminho vai da raiz até o elemento conferido. */
const element = text => ({
  tag: /^[\w-]+/.exec(text)[0], id: /#([\w-]+)/.exec(text)?.[1] || '', classes: [...text.matchAll(/\.([\w-]+)/g)].map(match => match[1]),
  attributes: text.startsWith('html') ? { 'data-ui': 'v2', 'data-theme': 'light' } : {}
});
const pathOf = text => ['html', 'body', 'div#appShell', ...text.split(' ')].map(element);

function holds(condition, { viewport, containers }) {
  const [, kind, name] = /^@(media|container)\s*([\w-]*)/.exec(condition);
  const width = kind === 'media' ? viewport : name ? containers[name] : undefined;
  return condition.split(/\band\b/).every(part => {
    const [, limit, value] = /\((min|max)-width:\s*(\d+)px\)/.exec(part) || [];
    if (!limit) return !part.includes('(');
    return width !== undefined && (limit === 'min' ? width >= Number(value) : width <= Number(value));
  });
}

const page = await read('index.html');
const rules = [];
for (const [, href] of page.matchAll(/<link rel="stylesheet" href="(css\/[^"?]+)/g)) parseRules(await read(href), [], rules);
assert.ok(rules.length > 5_000, `${rules.length} regras lidas`);
const TOKENS = Object.fromEntries([...(await read('css/views/ui-v2/tokens.css')).matchAll(/(--v2-space-\d+): (\d+(?:px)?);/g)].map(([, name, value]) => [name, value]));

const matched = new Map();
/** Regras que alcançam o elemento, com a especificidade; a largura só decide quais delas estão ligadas. */
function rulesFor(text) {
  if (!matched.has(text)) {
    const path = pathOf(text);
    matched.set(text, rules.map(({ conditions, selectors, declarations }) => ({ conditions, declarations, score: Math.max(...selectors.map(selector => matchSelector(selector, path) ?? -1)) }))
      .filter(({ score }) => score >= 0));
  }
  return matched.get(text);
}

/** Declarações que valem para o elemento nessa largura. */
function styleOf(text, viewport, containers = {}) {
  const won = {};
  for (const { conditions, declarations, score } of rulesFor(text)) {
    if (!conditions.every(condition => holds(condition, { viewport, containers }))) continue;
    for (const declaration of declarations) {
      const [, name, raw, important] = /^([\w-]+)\s*:\s*([\s\S]*?)\s*(!important)?$/.exec(declaration) || [];
      const weight = score + (important ? 1_000_000 : 0);
      if (name && !(won[name]?.weight > weight)) won[name] = { weight, value: raw.replace(/var\((--v2-space-\d+)\)/g, (_, token) => TOKENS[token]) };
    }
  }
  return Object.fromEntries(Object.entries(won).map(([name, { value }]) => [name, value]));
}

// ============================================================================
// R39F-F-01 — Cópias de segurança: vínculo do arquivo
// ============================================================================

test('R39F-F-01: a caixa "Vincular a" encolhe com o painel, e os botões não saem dele', () => {
  const owner = 'section#view-configuration div.backup-files ul.backup-files-list li div.backup-files-owner';
  for (const viewport of [390, 760, 761, 860, 861, 901, 1250, 1920]) {
    const box = styleOf(owner, viewport);
    // Um item flexível só fica menor que o conteúdo com o mínimo zerado: `max-width` na caixa de seleção não basta.
    assert.equal(box['min-width'], '0', `${viewport} px`);
    assert.equal(box.display, 'flex', `${viewport} px`);
    assert.equal(box['flex-wrap'], 'wrap', `${viewport} px: os botões descem quando não cabem`);
    const select = styleOf(`${owner} select`, viewport);
    assert.equal(select['min-width'], '0', `${viewport} px`);
    assert.equal(select['max-width'], '100%', `${viewport} px`);
    assert.match(select.flex, /^1 1 /, `${viewport} px`);
  }
});

// ============================================================================
// R39F-F-02 e R39F-F-07 — Documentos: aviso de arquivo indisponível e nome do arquivo
// ============================================================================

const pixels = value => Number.parseFloat(value) || 0;

/** Largura das colunas de uma grade: mínimos, crescimento até o máximo e, por fim, as frações. `auto` traz [mínimo, máximo]. */
function solveTracks(template, width, gap, auto = [0, 0]) {
  const tracks = split(template, /\s/).map(track => {
    const [min, max = min] = track.startsWith('minmax(') ? split(track.slice(7, -1), /,/) : track === 'auto' ? auto.map(value => `${value}px`) : track.endsWith('fr') ? ['0', track] : [track];
    return { size: pixels(min), limit: max.endsWith('fr') ? null : pixels(max), share: max.endsWith('fr') ? pixels(max) : 0 };
  });
  const free = () => width - gap * (tracks.length - 1) - tracks.reduce((sum, { size }) => sum + size, 0);
  for (const track of tracks) if (track.limit !== null) track.size += Math.max(0, Math.min(free(), track.limit - track.size));
  // Uma coluna cujo mínimo já passa da fração dela fica no mínimo; as outras dividem o resto.
  let flexible = tracks.filter(track => track.share);
  for (let settled = false; flexible.length && !settled;) {
    const space = free() + flexible.reduce((sum, { size }) => sum + size, 0);
    const unit = space / flexible.reduce((sum, { share }) => sum + share, 0);
    const kept = flexible.filter(track => track.size <= unit * track.share);
    settled = kept.length === flexible.length;
    if (settled) for (const track of flexible) track.size = unit * track.share;
    flexible = kept;
  }
  return { sizes: tracks.map(({ size }) => size), overflow: Math.max(0, -free()) };
}

const ARCHIVE = 'section#view-documents section#documentArchiveWorkspace.document-archive.v2-only';
const PANEL = `${ARCHIVE} div.document-archive-layout div.document-library-panel`;
const RECORD = `${PANEL} div#documentArchiveList.document-archive-list article.document-record`;
const NAME_WIDTH = 201; // "laudo-pericial-sem-arquivo.txt", medido na 39F
const ACTION_WIDTH = 127; // "Usar no Assistente", o botão mais largo que não quebra

/**
 * Medidas do acervo na largura de janela. Com o CSS de `132c789`, a conta dá as larguras que o navegador mediu na 39F para
 * a coluna do texto: 35 px em 860, 0 em 861 e 901, 139 em 1280. Até 860 px o menu lateral sai da tela; acima disso, ocupa
 * 240 px aberto e 70 px recolhido.
 */
function documentsLayout(viewport, sidebarOpen = true) {
  const outside = viewport <= 860 ? 36 : sidebarOpen ? 304 : 134;
  const archive = viewport - outside - 2;
  const contained = /^document-archive \/ inline-size$/.test(styleOf(ARCHIVE, viewport).container);
  const at = text => styleOf(text, viewport, contained ? { 'document-archive': archive } : {});
  const outer = solveTracks(at(`${ARCHIVE} div.document-archive-layout`)['grid-template-columns'], archive, 0);
  const panel = outer.sizes.at(-1) - 2 * pixels(at(PANEL).padding);

  const toolbar = at(`${PANEL} div.document-library-toolbar`);
  const [, side = toolbar.padding] = toolbar.padding.split(' ');
  const naming = solveTracks(toolbar['grid-template-columns'], panel - 2 * pixels(side), pixels(toolbar.gap), [130, 130]);

  const record = at(RECORD);
  const inner = panel - 2 - 2 * pixels(record.padding);
  const actions = at(`${RECORD} div.document-record-actions`);
  const cells = solveTracks(record['grid-template-columns'], inner, pixels(record.gap), [ACTION_WIDTH, pixels(actions['max-width'])]);
  const beside = cells.sizes.length === 3;
  return {
    archive, stacked: outer.sizes.length === 1, beside,
    copy: Math.floor(cells.sizes[1]),
    actions: Math.floor(beside ? cells.sizes[2] : actions['grid-column'] === '2' ? cells.sizes[1] : inner),
    naming: naming.sizes[0],
    overflow: Math.round(outer.overflow + naming.overflow + cells.overflow)
  };
}

test('R39F-F-02: o aviso de arquivo indisponível e o nome do arquivo quebram a linha em qualquer largura', () => {
  for (const viewport of [390, 760, 761, 860, 861, 901, 1250, 1920]) {
    for (const target of ['div strong', 'small.document-unavailable-status']) {
      const text = styleOf(`${RECORD} div.document-record-copy ${target}`, viewport);
      assert.equal(text['white-space'], 'normal', `${target} em ${viewport} px`);
      assert.equal(text['overflow-wrap'], 'anywhere', `${target} em ${viewport} px`);
    }
    // Os dados de apoio continuam em uma linha só, com reticências.
    assert.equal(styleOf(`${RECORD} div.document-record-copy small`, viewport)['white-space'], 'nowrap');
  }
});

test('R39F-F-07: o nome do arquivo tem espaço, e nada passa do painel, com o menu lateral aberto ou recolhido', () => {
  for (const sidebarOpen of [true, false]) {
    for (let viewport = 390; viewport <= 2560; viewport += viewport < 760 || viewport > 1500 ? 37 : 1) {
      const layout = documentsLayout(viewport, sidebarOpen);
      const where = `${viewport} px: ${JSON.stringify(layout)}`;
      assert.ok(layout.copy >= NAME_WIDTH, where);
      assert.ok(layout.actions >= ACTION_WIDTH, where);
      assert.ok(layout.naming >= 130, where);
      assert.equal(layout.overflow, 0, where);
    }
  }
});

test('R39F-F-07: ações abaixo do texto só onde falta espaço; 390 e 1920 px continuam como eram', () => {
  for (const viewport of [761, 860, 861, 901, 1024, 1100]) {
    const layout = documentsLayout(viewport);
    assert.deepEqual([layout.stacked, layout.beside], [true, false], `${viewport} px`);
  }
  for (const viewport of [1250, 1280]) {
    const layout = documentsLayout(viewport);
    assert.deepEqual([layout.stacked, layout.beside], [false, false], `${viewport} px`);
    assert.ok(layout.copy >= 417, `${viewport} px: o aviso cabe em uma linha`);
  }
  // Coluna do texto medida no navegador na 39F: 246 px em 390 e 576 px em 1920.
  const phone = documentsLayout(390);
  assert.deepEqual([phone.stacked, phone.beside, phone.copy, phone.actions], [true, false, 246, 294]);
  const wide = documentsLayout(1920);
  assert.deepEqual([wide.stacked, wide.beside, wide.copy, wide.actions], [false, true, 576, 390]);
});

// ============================================================================
// R39F-F-03 — a suíte de navegador `store_module` espera as mensagens atuais
// ============================================================================

test('R39F-F-03: as frases que store_module espera são as que a gravação recusada mostra', async () => {
  // `store_module` abre navegador e não roda em toda rodada; aqui, os mesmos casos passam pelo Store de verdade.
  const [, list] = /async function assertSafeHttpReasons\(\) \{\s*const scenarios = (\[[\s\S]*?\n {2}\]);/.exec(await read('tests/store_module.mjs')) || [];
  const scenarios = new Function(`return ${list}`)();
  assert.deepEqual(scenarios.map(({ status }) => status), [400, 401, 403, 413, 423, 500]);
  const previous = Object.fromEntries(['KellerAuth', 'localStorage', 'dispatchEvent'].map(name => [name, globalThis[name]]));
  const failures = [];
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.dispatchEvent = event => failures.push(event);
  try {
    const { Store } = await import('../js/core/store.js?r39b-r12');
    for (const { status, backendMessage, expected } of scenarios) {
      globalThis.KellerAuth = { secureFetch: async () => new Response(JSON.stringify({ message: backendMessage }), { status, headers: { 'Content-Type': 'application/json' } }) };
      Store.state = { audit: [], settings: { marker: 'Cliente Teste Protegido' } };
      Store.revision = 'r0';
      assert.equal(await Store.flush(), false, `${status}: a recusa não vira sucesso`);
      const { detail } = failures.pop();
      assert.equal(detail.status, status);
      assert.match(detail.reason, expected, String(status));
      assert.doesNotMatch(JSON.stringify(detail), /Cliente Teste Protegido|MARCADOR_SIGILOSO/, String(status));
    }
    clearTimeout(Store.saveTimer);
  } finally {
    Object.assign(globalThis, previous);
  }
});

// ============================================================================
// R39F-F-05 — "Vincular e recuperar" é a ação principal da linha
// ============================================================================

test('R39F-F-05: "Vincular e recuperar" usa a ação principal do produto, e "Cancelar" continua secundária', async () => {
  const region = { innerHTML: '', addEventListener() {}, querySelector: () => null };
  const answers = {
    files: { ok: true, files: [], totalBytes: 0, retention: { days: 0, keep: 3, options: [{ days: 0, expired: 0 }] } },
    'orphan-documents': { ok: true, totalBytes: 1, documents: [{ checksum: 'a', name: 'Arquivo sem identificação', size: 1, recoverable: true, needsOwner: true }] }
  };
  const panel = createBackupFilesPanel({
    store: { state: {} }, byId: id => (id === 'backupFilesRegion' ? region : null), windowRef: {}, secureFetch() {}, withReauth() {}, showToast() {},
    fetchFn: async url => ({ ok: true, status: 200, json: async () => answers[url.split('/').pop()] }), escapeHtml: String, iconSvg: () => ''
  });
  await panel.mount();
  panel.run('choose-owner', { id: 'a' });
  const buttons = Object.fromEntries([...region.innerHTML.matchAll(/<button type="button" class="([^"]*)"[^>]*>([^<]*)</g)].map(([, classes, label]) => [label, classes]));
  assert.equal(buttons['Vincular e recuperar'], 'button gold');
  for (const label of ['Cancelar', 'Excluir', 'Salvar prazo']) assert.equal(buttons[label], 'button ghost', label);
  assert.equal(Object.values(buttons).filter(classes => classes !== 'button ghost').length, 1, 'uma ação principal por contexto, e nenhum botão sem variante');

  // `gold` é o nome da classe; a cor vem da ação principal da paleta, com alvo de toque de 44 px.
  const owner = 'section#view-configuration div.backup-files section.backup-files-group ul.backup-files-list li div.backup-files-owner';
  for (const viewport of [390, 860, 1250, 1920]) {
    const primary = styleOf(`${owner} button.button.gold`, viewport);
    assert.match(primary.background, /--v2-action-primary-bg/);
    assert.match(primary.color, /--v2-action-primary-text/);
    assert.equal(primary['min-height'], '44px');
    assert.doesNotMatch(styleOf(`${owner} button.button.ghost`, viewport).background, /--v2-action-primary-bg/);
  }
});
