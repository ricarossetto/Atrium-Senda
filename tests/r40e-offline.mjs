/**
 * Pré-carregado no servidor de teste: além do bloqueio de rede e do DJEN sintético da 40D, o DataJud responde
 * o que estiver em R40E_DATAJUD_FILE, um JSON com o registro de cada número de processo consultado.
 */
import { readFileSync } from 'node:fs';

import './r40d-offline.mjs';

const offlineFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== 'api-publica.datajud.cnj.jus.br' || !process.env.R40E_DATAJUD_FILE) return offlineFetch(input, init);
  const answers = JSON.parse(readFileSync(process.env.R40E_DATAJUD_FILE, 'utf8'));
  const asked = [...new Set(String(init?.body || '').match(/\d{20}/g) || [])];
  const hits = asked.filter(number => answers[number]).map(number => ({ _source: { numeroProcesso: number, ...answers[number] } }));
  return new Response(JSON.stringify({ _shards: { failed: 0 }, hits: { hits } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
