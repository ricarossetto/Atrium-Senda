/**
 * Pré-carregado no servidor de teste: além do bloqueio de rede da 40B, o DJEN responde o que estiver
 * em R40D_DJEN_FILE, um JSON com as publicações de cada OAB ou número de processo consultado.
 */
import { readFileSync } from 'node:fs';

import './r40b-offline.mjs';

const offlineFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== 'comunicaapi.pje.jus.br' || !process.env.R40D_DJEN_FILE) return offlineFetch(input, init);
  const answers = JSON.parse(readFileSync(process.env.R40D_DJEN_FILE, 'utf8'));
  const query = String(url.searchParams.get('numeroProcesso') || url.searchParams.get('numeroOab') || '').replace(/\D/g, '');
  const items = Number(url.searchParams.get('pagina') || 1) > 1 ? [] : answers[query] || [];
  return new Response(JSON.stringify({ status: 'success', count: items.length, items }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
