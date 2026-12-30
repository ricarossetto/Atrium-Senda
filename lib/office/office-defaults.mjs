import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let cached = null;

/**
 * Configuração de fábrica (`js/office-data.js`), a mesma que o navegador usa para completar um
 * escritório sem catálogo. O arquivo é um script de navegador: roda isolado para não criar
 * variável global no servidor.
 */
export function officeDefaultData() {
  if (cached) return cached;
  try {
    const sandbox = { module: { exports: {} } };
    vm.runInNewContext(readFileSync(new URL('../../js/office-data.js', import.meta.url), 'utf8'), sandbox, { timeout: 1_000 });
    cached = JSON.parse(JSON.stringify(sandbox.module.exports));
  } catch (error) {
    console.warn('[Configuração] Dados de fábrica indisponíveis:', error.message);
    cached = {};
  }
  return cached;
}
