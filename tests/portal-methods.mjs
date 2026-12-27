/** Métodos do `App` de `js/portal.js`, que só existe dentro da página: o código é o do arquivo, com as dependências informadas aqui. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../js/portal.js', import.meta.url), 'utf8');

function sourceOf(name) {
  const [head, ...others] = [...source.matchAll(new RegExp(`^    (?:async )?${name}\\(.*\\{.*$`, 'gm'))];
  assert.ok(head && !others.length, `${name}: um método em js/portal.js`);
  if (head[0].endsWith('},')) return head[0];
  return source.slice(head.index, source.indexOf('\n    },\n', head.index) + 7);
}

/** `portalMethods(['toast'], { Toast })` devolve um objeto com os métodos pedidos. */
export function portalMethods(names, dependencies = {}) {
  return new Function(...Object.keys(dependencies), `return ({\n${names.map(sourceOf).join('\n')}\n});`)(...Object.values(dependencies));
}
