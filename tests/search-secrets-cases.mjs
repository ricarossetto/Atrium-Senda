/** Confere, pelo índice de busca, o que some e o que continua localizável em cada texto sintético. */
import assert from 'node:assert/strict';

import { SearchIndex } from '../lib/search-index.mjs';

/** `[texto, partes que somem, partes que continuam localizáveis]` */
export async function assertCases(cases) {
  const index = new SearchIndex({ defaultPrompts: [], now: () => '2026-12-25T12:00:00.000Z' });
  await index.ensure({ revision: 'r1', state: { tasks: cases.map(([description], position) => ({ id: `caso-${position}`, title: `Registro ${position}`, description })) } });
  for (const [position, [text, hidden, kept]] of cases.entries()) {
    const found = query => index.search(query).some(item => item.id === `caso-${position}`);
    const shown = JSON.stringify(index.search(`Registro ${position}`)).toLowerCase();
    for (const part of hidden) {
      assert.equal(found(part), false, `“${part}” não pode ser localizado em: ${text}`);
      assert.ok(!shown.includes(part.toLowerCase()), `“${part}” não pode aparecer no resultado de: ${text}`);
    }
    for (const part of kept) assert.equal(found(part), true, `“${part}” precisa ser localizado em: ${text}`);
  }
}
