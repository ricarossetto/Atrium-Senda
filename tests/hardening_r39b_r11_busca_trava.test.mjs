/**
 * Rodada 39B-R11 — defeito encontrado ao sortear textos para a REV39B-R10-OBS-03: depois de "Senha → 2)", um sinal no lugar
 * do valor fazia a leitura recomeçar do início, sem fim, e a busca seguinte parava o servidor inteiro.
 *
 * O texto roda em outro processo, com prazo: se travar, só ele é encerrado.
 * 100% Node puro, zero Chromium/Playwright, 100% dados sintéticos.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Oculta cada texto em um processo à parte e devolve os resultados. */
async function hideApart(texts) {
  const script = `
    const { hideSecrets } = await import(${JSON.stringify(new URL('../lib/search-secrets.mjs', import.meta.url).href)});
    let input = '';
    for await (const piece of process.stdin.setEncoding('utf8')) input += piece;
    console.log(JSON.stringify(JSON.parse(input).map(hideSecrets)));`;
  const running = promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], { timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 });
  running.child.stdin.end(JSON.stringify(texts));
  return JSON.parse((await running).stdout);
}

test('sinal no lugar da senha, depois do item, não prende a leitura', async () => {
  const [bar, comma, bracket] = await hideApart(['Senha → 2)  | pardal', 'Senha --> 1.  , pardal', 'Senha -> INSS:  ) pardal']);
  assert.ok(bar.endsWith('| pardal') && comma.endsWith(', pardal') && bracket.endsWith(') pardal'), JSON.stringify([bar, comma, bracket]));
});

test('nenhuma combinação de rótulo, item, sinal e valor prende a leitura, e todo texto é lido até o fim', async () => {
  const labels = ['Senha → ', 'Senha --> ', 'Senha >> ', 'Senha: ', 'Senha - ', 'Senha é ', 'Senha INSS: ', 'Senhas: ', 'Senhas →\n', 'token -> ', 'Senha é a seguinte - ', 'Senha é a mesma do eproc: '];
  const items = ['', '2) ', '1.  ', 'a)  ', '(2)  ', '[2]\t', '- ', 'INSS: ', 'INSS -  ', '-> ', '- 1.  '];
  const signs = ['', '|', ',', ';', '.', ')', ']', '| ', ', ', ') ', ' | ', ' - ', '/ ', '" ', '“', '...', ')) ', '|\n', '\n'];
  const texts = labels.flatMap(label => items.flatMap(item => signs.flatMap(sign => ['pardal', ''].map(value => `${label}${item}${sign}${value}\nPerito Osvaldo`))));
  const hidden = await hideApart(texts);
  assert.equal(hidden.length, texts.length);
  hidden.forEach((text, index) => assert.ok(text.endsWith('\nPerito Osvaldo') || text.endsWith('[oculto]'), texts[index]));
});
