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

/** Declarações que valem para o elemento nessa largura. */
function styleOf(text, viewport, containers = {}) {
  const path = pathOf(text);
  const won = {};
  for (const { conditions, selectors, declarations } of rules) {
    if (!conditions.every(condition => holds(condition, { viewport, containers }))) continue;
    const score = Math.max(...selectors.map(selector => matchSelector(selector, path) ?? -1));
    if (score < 0) continue;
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
