/** Rodada 40D — boletim enviado não vira erro quando a auditoria não pode ser gravada: REV40C-OBS-07. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { office } from './r39-office.mjs';
import { offlineEnv } from './r40b-office.mjs';

const CNJ = '5001111-10.2099.8.21.0001';
const publication = (id, extra = {}) => ({ id, externalId: id, title: `Publicação ${id}`, process: CNJ, source: 'DJEN', publishedAt: '2026-12-10', text: `Texto sintético de ${id}.`, ...extra });

test('REV40C-OBS-07: com o acervo ilegível depois do envio, a resposta é de sucesso e repetir não reenvia', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r40d-boletim-'));
  const file = name => path.join(directory, name);
  await writeFile(file('envios'), '');
  const env = { ATRIUM_MOCK_SMTP: 'true', R40D_DANIFICAR: file('danificar'), R40D_ENVIOS: file('envios'), R40D_RECUSAR: file('recusar'), NODE_OPTIONS: `--import=${new URL('./r40d-acervo-ilegivel.mjs', import.meta.url).href}` };
  const context = await office({ env: offlineEnv(env) });
  const sent = async () => (await readFile(file('envios'), 'utf8')).split('\n').filter(Boolean).length;
  const batch = async (ids, key) => {
    const res = await fetch(context.url('/api/publications/email/batch'), {
      method: 'POST', headers: { ...context.headers, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify({ publicationIds: ids, recipient: 'destino.reservado@example.test' })
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    // O preload precisa saber onde está o acervo, que só existe depois de o escritório ser criado.
    context.keys.R40D_ACERVO = context.stateFile;
    await context.stop();
    await context.start();
    await context.login();
    let res = await context.post('/api/integrations/email/configure', { host: 'smtp.example.test', port: 465, secure: true, user: 'envio@example.test', password: 'Senha-Sintetica-R40D', fromName: 'Escritório Teste', fromAddress: 'envio@example.test' });
    assert.equal(res.status, 200, await res.clone().text());
    await context.save(state => ({ ...state, intimations: [publication('pub-1'), publication('pub-2')] }));

    // Caminho normal: um envio, um evento do escritório.
    const normal = await batch(['pub-1', 'pub-2'], randomUUID());
    assert.equal(normal.status, 200, JSON.stringify(normal.body));
    const event = (await context.state()).state.audit.find(entry => entry.action === 'Boletim de publicações enviado por e-mail');
    assert.match(event.detail, /^2 publicações \[pub-1, pub-2\] para de\*\*\*@example\.test$/);
    assert.equal(event.scope, 'office');

    const healthy = await readFile(context.stateFile, 'utf8');
    await writeFile(file('danificar'), '');
    const key = randomUUID();
    const first = await batch(['pub-1', 'pub-2'], key);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.ok, true);
    assert.equal(await sent(), 2);
    assert.equal(await readFile(context.stateFile, 'utf8'), '{"cortado":', 'o acervo ficou mesmo ilegível, e ninguém gravou por cima');

    // Falha da auditoria fica no registro do servidor, sem destinatário nem conteúdo.
    const log = context.server.output();
    assert.match(log, /\[ATRIUM Auditoria\] Falha ao registrar "Boletim de publicações enviado por e-mail"/);
    assert.equal(/destino\.reservado|Texto sintético|5001111/.test(log), false);

    // Com o acervo de volta, a mesma solicitação devolve o mesmo resultado sem enviar de novo.
    await rm(file('danificar'));
    await writeFile(context.stateFile, healthy);
    const repeated = await batch(['pub-1', 'pub-2'], key);
    assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
    assert.equal(await sent(), 2, 'repetir não reenvia');

    // Se o provedor recusar, o motivo dele é o que aparece, mesmo com o acervo ilegível.
    await writeFile(file('recusar'), '');
    await writeFile(file('danificar'), '');
    const refused = await batch(['pub-1'], randomUUID());
    assert.equal(refused.status, 502, JSON.stringify(refused.body));
    assert.equal(refused.body.message, 'O provedor recusou a mensagem.');
    assert.equal(await sent(), 2);
    await writeFile(context.stateFile, healthy);
  } finally {
    await context.end();
    await rm(directory, { recursive: true, force: true });
  }
});
