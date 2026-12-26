/**
 * Pré-carregado no servidor de teste: além do bloqueio de rede e das fontes sintéticas da 40E, o provedor de IA
 * responde as sugestões de R40F_AI_FILE e cada pergunta recebida fica em R40F_AI_LOG.
 */
import { appendFileSync, readFileSync } from 'node:fs';

import './r40e-offline.mjs';

const offlineFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== 'generativelanguage.googleapis.com' || !process.env.R40F_AI_FILE) return offlineFetch(input, init);
  appendFileSync(process.env.R40F_AI_LOG, `${JSON.stringify(JSON.parse(init.body).contents)}\n`);
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: readFileSync(process.env.R40F_AI_FILE, 'utf8') }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
