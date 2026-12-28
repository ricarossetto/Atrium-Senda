import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SecurityManager } from '../lib/security.mjs';
import { EmailService, MANUAL_EMAIL_CONTENT_POLICY, publicationHasRestrictedOrPrivateContent } from '../lib/email/email-service.mjs';
import { isPublicationRestricted, isPublicationRestrictedIn } from '../lib/publications/publication-workflow.mjs';
import { freshTotp, postJson, startTestServer } from './helpers.mjs';

// Contrato do envio manual de publicação por e-mail (R51B-P4-02):
// ação humana explícita de admin/master_admin + CSRF, conteúdo oficial completo
// preservado (sem a redação do boletim automático), aviso na UI e sinalização
// de conteúdo restrito/privado na resposta. Fixtures 100% sintéticas.

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexSource = await readFile(path.join(ROOT, 'index.html'), 'utf8');

console.log('\n=== Política de envio manual de publicação por e-mail (R51B-P4-02) ===\n');

// 1. UI: os dois modais de envio manual exibem o aviso de conteúdo completo.
assert.match(
  indexSource,
  /id="publicationEmailPolicyNotice"[\s\S]*?conteúdo oficial completo[\s\S]*?restritas ou privadas/i,
  'Modal individual deve avisar que o envio manual inclui conteúdo oficial completo, inclusive restrito/privado.'
);
assert.match(
  indexSource,
  /id="publicationsEmailPolicyNotice"[\s\S]*?conteúdo oficial completo[\s\S]*?restritas ou privadas/i,
  'Modal de boletim manual deve avisar que o envio manual inclui conteúdo oficial completo, inclusive restrito/privado.'
);
console.log('[OK] 1. Aviso de política presente nos dois modais de envio manual.');

// 2. EmailService direto (transporte falso): mantém o teor completo e informa a política.
const sentMessages = [];
const unitDir = await mkdtemp(path.join(tmpdir(), 'atrium-manual-email-policy-unit-'));
try {
  const security = new SecurityManager({
    dataDirectory: unitDir,
    sessionSecret: 'a'.repeat(48),
    encryptionKey: Buffer.alloc(32, 1).toString('base64'),
    secureCookies: false
  });
  await security.init();
  const service = new EmailService({
    dataDirectory: unitDir,
    securityManager: security,
    workspaceId: security.state?.defaultWorkspaceId,
    testTransporter: {
      verify: async () => true,
      sendMail: async options => {
        sentMessages.push(options);
        return { messageId: 'mock-policy-email' };
      }
    }
  });
  await service.configure({
    host: 'smtp.escritorio-teste.adv.br',
    port: 465,
    secure: true,
    user: 'master@escritorio-teste.adv.br',
    password: 'Senha-Smtp-Sintetica-12345!',
    fromName: 'Escritório Teste',
    fromAddress: 'notificacoes@escritorio-teste.adv.br'
  });

  const publicPublication = {
    id: 'pub-politica-publica',
    process: '5000000-10.2026.8.21.0001',
    court: 'TJRS — 1ª Vara Cível',
    client: 'Cliente Teste',
    text: 'TEOR_PUBLICO_SINTETICO_POLITICA_UNIT',
    publishedAt: '2026-12-20'
  };
  const secretPublication = {
    ...publicPublication,
    id: 'pub-politica-sigilo',
    process: '5000000-11.2026.8.21.0001',
    text: 'TEOR_SIGILOSO_SINTETICO_POLITICA_UNIT',
    secrecy: true
  };
  const privatePublication = {
    ...publicPublication,
    id: 'pub-politica-privada',
    process: '5000000-12.2026.8.21.0001',
    text: 'TEOR_PRIVADO_SINTETICO_POLITICA_UNIT',
    scope: 'private',
    privateOwnerUserId: 'usuario-titular-sintetico'
  };

  const publicResult = await service.sendPublicationEmail({ recipient: 'destino@example.test', publication: publicPublication });
  assert.equal(publicResult.ok, true);
  assert.equal(publicResult.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(publicResult.includesRestrictedContent, false);
  assert(sentMessages.at(-1).text.includes('TEOR_PUBLICO_SINTETICO_POLITICA_UNIT'));

  const secretResult = await service.sendPublicationEmail({ recipient: 'destino@example.test', publication: secretPublication });
  assert.equal(secretResult.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(secretResult.includesRestrictedContent, true, 'Publicação sigilosa deve ser sinalizada na resposta.');
  assert(sentMessages.at(-1).text.includes('TEOR_SIGILOSO_SINTETICO_POLITICA_UNIT'), 'Envio manual individual mantém o teor oficial completo.');
  assert(sentMessages.at(-1).html.includes('TEOR_SIGILOSO_SINTETICO_POLITICA_UNIT'));

  const digestResult = await service.sendPublicationsDigestEmail({
    recipient: 'destino@example.test',
    publications: [secretPublication, privatePublication]
  });
  assert.equal(digestResult.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(digestResult.includesRestrictedContent, true, 'Lote com publicação restrita/privada deve ser sinalizado.');
  assert(digestResult.emailText.includes('TEOR_SIGILOSO_SINTETICO_POLITICA_UNIT'));
  assert(digestResult.emailText.includes('TEOR_PRIVADO_SINTETICO_POLITICA_UNIT'));
  assert(digestResult.emailHtml.includes('TEOR_SIGILOSO_SINTETICO_POLITICA_UNIT'));

  // Bordas de restrição (R51D-REV-02): nível textual não numérico e tag do processo vinculado.
  const textualLevelPublication = {
    ...publicPublication,
    id: 'pub-politica-nivel-textual-unit',
    process: '5000000-15.2026.8.21.0001',
    text: 'TEOR_NIVEL_TEXTUAL_SINTETICO_POLITICA_UNIT',
    nivelSigilo: 'Segredo de Justiça (Nível 1)'
  };
  assert.equal(publicationHasRestrictedOrPrivateContent(textualLevelPublication), true, 'Nível de sigilo textual deve ser sinalizado.');
  assert.equal(isPublicationRestricted(textualLevelPublication), true, 'Classificação do produto também reconhece o nível textual.');
  const textualLevelResult = await service.sendPublicationEmail({ recipient: 'destino@example.test', publication: textualLevelPublication });
  assert.equal(textualLevelResult.includesRestrictedContent, true, 'Nível de sigilo textual deve ser sinalizado na resposta individual.');
  assert.equal(publicationHasRestrictedOrPrivateContent({ ...publicPublication, nivelSigilo: 0 }), false, 'Nível zero continua público.');
  assert.equal(publicationHasRestrictedOrPrivateContent(publicPublication), false, 'Publicação pública continua não restrita.');

  // Rótulo textual de nível zero (R52B-REV-01): "Sem Sigilo (Nível 0)" não restringe.
  const zeroLabelPublication = {
    ...publicPublication,
    id: 'pub-politica-nivel-zero-rotulo-unit',
    process: '5000000-18.2026.8.21.0001',
    text: 'TEOR_NIVEL_ZERO_ROTULO_SINTETICO_POLITICA_UNIT',
    nivelSigilo: 'Sem Sigilo (Nível 0)'
  };
  assert.equal(publicationHasRestrictedOrPrivateContent(zeroLabelPublication), false, 'Rótulo textual de nível zero não deve ser sinalizado.');
  assert.equal(isPublicationRestricted(zeroLabelPublication), false, 'Classificação do produto também reconhece o rótulo textual de nível zero.');
  assert.equal(publicationHasRestrictedOrPrivateContent({ ...publicPublication, nivelSigilo: 'Nível 0' }), false, 'Rótulo "Nível 0" continua público.');
  const zeroLabelResult = await service.sendPublicationEmail({ recipient: 'destino@example.test', publication: zeroLabelPublication });
  assert.equal(zeroLabelResult.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(zeroLabelResult.includesRestrictedContent, false, 'Rótulo textual de nível zero não deve ser sinalizado na resposta individual.');

  const taggedProcess = { id: 'proc-tag-unit', number: '5000000-16.2026.8.21.0001', scope: 'office', tags: ['eproc', 'segredo-de-justica'] };
  const linkedTaggedPublication = { ...publicPublication, id: 'pub-politica-tag-processo-unit', process: taggedProcess.number };
  assert.equal(isPublicationRestrictedIn([taggedProcess], linkedTaggedPublication), true, 'Processo vinculado só com a tag segredo-de-justica deve restringir.');
  assert.equal(isPublicationRestricted(linkedTaggedPublication, taggedProcess), true, 'Classificação do produto reconhece a tag do processo.');
  const openProcess = { ...taggedProcess, id: 'proc-aberto-unit', number: '5000000-17.2026.8.21.0001', tags: ['eproc'] };
  assert.equal(isPublicationRestrictedIn([openProcess], { ...publicPublication, process: openProcess.number }), false, 'Processo público vinculado continua não restrito.');
  const textualDigest = await service.sendPublicationsDigestEmail({
    recipient: 'destino@example.test',
    publications: [textualLevelPublication, publicPublication]
  });
  assert.equal(textualDigest.includesRestrictedContent, true, 'Lote com nível textual deve ser sinalizado.');
  console.log('[OK] 2. EmailService preserva teor completo e sinaliza contentPolicy/includesRestrictedContent.');
} finally {
  await rm(unitDir, { recursive: true, force: true });
}

// 3. Rotas HTTP oficiais: individual, alias e lote, com sigilo, privado próprio,
//    sigilo do processo vinculado e recusa de privado de outro membro.
const server = await startTestServer({ env: { ATRIUM_SENDA_UNLOCK_PRO_DEV: '1', ATRIUM_MOCK_SMTP: 'true' } });
try {
  const adminPassword = 'Senha-Politica-Email-2026!';
  let response = await postJson(`${server.baseUrl}/api/auth/setup`, {
    username: 'titular_politica_email',
    displayName: 'Advogada Teste',
    email: 'titular.politica@example.test',
    password: adminPassword
  });
  let body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const manualSecret = body.manualSecret;
  response = await postJson(`${server.baseUrl}/api/auth/setup/verify`, {
    setupToken: body.setupToken,
    code: await freshTotp(manualSecret)
  });
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const csrf = body.csrfToken;
  const headers = { Cookie: cookie, 'X-CSRF-Token': csrf };

  const officeResponse = await fetch(`${server.baseUrl}/api/office`, { headers: { Cookie: cookie } });
  const office = await officeResponse.json();
  assert.equal(officeResponse.status, 200);
  const adminId = office.members.find(member => member.role === 'master_admin')?.id;
  assert.ok(adminId, 'Titular deve estar no diretório do escritório.');

  const stateResponse = await fetch(`${server.baseUrl}/api/state`, { headers: { Cookie: cookie } });
  const statePayload = await stateResponse.json();
  assert.equal(stateResponse.status, 200);
  const state = statePayload.state || {};
  state.processes = [
    ...(Array.isArray(state.processes) ? state.processes : []),
    { id: 'proc-politica-sigilo', number: '5000000-13.2026.8.21.0001', client: 'Cliente Teste', secrecy: true },
    { id: 'proc-politica-tag', number: '5000000-16.2026.8.21.0001', client: 'Cliente Teste', tags: ['eproc', 'segredo-de-justica'] }
  ];
  state.intimations = [
    ...(Array.isArray(state.intimations) ? state.intimations : []),
    {
      id: 'pub-politica-publica',
      process: '5000000-10.2026.8.21.0001',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_PUBLICO_SINTETICO_POLITICA_HTTP',
      publishedAt: '2026-12-20'
    },
    {
      id: 'pub-politica-sigilo',
      process: '5000000-11.2026.8.21.0001',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_SIGILOSO_SINTETICO_POLITICA_HTTP',
      secrecy: true,
      publishedAt: '2026-12-20'
    },
    {
      id: 'pub-politica-privada-propria',
      process: '5000000-12.2026.8.21.0001',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_PRIVADO_PROPRIO_SINTETICO_POLITICA_HTTP',
      scope: 'private',
      privateOwnerUserId: adminId,
      publishedAt: '2026-12-20'
    },
    {
      id: 'pub-politica-privada-alheia',
      process: '5000000-14.2026.8.21.0001',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_PRIVADO_ALHEIO_SINTETICO_POLITICA_HTTP',
      scope: 'private',
      privateOwnerUserId: 'usuario-outro-sintetico',
      publishedAt: '2026-12-20'
    },
    {
      id: 'pub-politica-sigilo-processo',
      process: '5000000-13.2026.8.21.0001',
      processId: 'proc-politica-sigilo',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_SIGILO_PROCESSO_SINTETICO_POLITICA_HTTP',
      publishedAt: '2026-12-20'
    },
    {
      id: 'pub-politica-nivel-textual',
      process: '5000000-15.2026.8.21.0001',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_NIVEL_TEXTUAL_SINTETICO_POLITICA_HTTP',
      nivelSigilo: 'Segredo de Justiça (Nível 1)',
      publishedAt: '2026-12-20'
    },
    {
      id: 'pub-politica-nivel-zero-rotulo',
      process: '5000000-18.2026.8.21.0001',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_NIVEL_ZERO_ROTULO_SINTETICO_POLITICA_HTTP',
      nivelSigilo: 'Nível 0',
      publishedAt: '2026-12-20'
    },
    {
      id: 'pub-politica-tag-processo',
      process: '5000000-16.2026.8.21.0001',
      processId: 'proc-politica-tag',
      court: 'TJRS — 1ª Vara Cível',
      client: 'Cliente Teste',
      text: 'TEOR_TAG_PROCESSO_SINTETICO_POLITICA_HTTP',
      publishedAt: '2026-12-20'
    }
  ];
  response = await postJson(`${server.baseUrl}/api/state`, { state }, headers);
  assert.equal(response.status, 200, JSON.stringify(await response.json()));

  response = await postJson(`${server.baseUrl}/api/integrations/email/configure`, {
    host: 'smtp.servidor-teste.adv.br',
    port: 465,
    secure: true,
    user: 'master@servidor-teste.adv.br',
    password: 'Senha-Smtp-Sintetica-12345!',
    fromName: 'Escritório Teste',
    fromAddress: 'notificacoes@servidor-teste.adv.br'
  }, headers);
  assert.equal(response.status, 200, JSON.stringify(await response.json()));

  // Individual: sigilosa, pública, privada própria e sigilo por processo.
  response = await postJson(`${server.baseUrl}/api/intimations/email`, {
    publicationId: 'pub-politica-sigilo',
    recipient: 'destino.sigilo@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(body.includesRestrictedContent, true, 'Individual sigilosa deve sinalizar conteúdo restrito.');

  response = await postJson(`${server.baseUrl}/api/intimations/email`, {
    publicationId: 'pub-politica-publica',
    recipient: 'destino.publico@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(body.includesRestrictedContent, false, 'Individual pública não deve sinalizar conteúdo restrito.');

  response = await postJson(`${server.baseUrl}/api/publications/email`, {
    publicationId: 'pub-politica-privada-propria',
    recipient: 'destino.privado@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.includesRestrictedContent, true, 'Privada do próprio titular deve ser sinalizada.');

  response = await postJson(`${server.baseUrl}/api/intimations/email`, {
    publicationId: 'pub-politica-sigilo-processo',
    recipient: 'destino.processo@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.includesRestrictedContent, true, 'Sigilo do processo vinculado deve ser sinalizado.');

  response = await postJson(`${server.baseUrl}/api/intimations/email`, {
    publicationId: 'pub-politica-nivel-textual',
    recipient: 'destino.nivel.textual@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.includesRestrictedContent, true, 'Nível de sigilo textual deve ser sinalizado.');

  response = await postJson(`${server.baseUrl}/api/intimations/email`, {
    publicationId: 'pub-politica-nivel-zero-rotulo',
    recipient: 'destino.nivel.zero@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(body.includesRestrictedContent, false, 'Rótulo textual de nível zero não deve ser sinalizado no HTTP.');

  response = await postJson(`${server.baseUrl}/api/intimations/email`, {
    publicationId: 'pub-politica-tag-processo',
    recipient: 'destino.tag.processo@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.includesRestrictedContent, true, 'Processo vinculado marcado só com a tag segredo-de-justica deve ser sinalizado.');

  // Privada de outro membro continua negada (404) nas duas rotas.
  response = await postJson(`${server.baseUrl}/api/intimations/email`, {
    publicationId: 'pub-politica-privada-alheia',
    recipient: 'destino.negado@example.test'
  }, headers);
  assert.equal(response.status, 404, 'Individual não pode enviar privada de outro membro.');

  response = await postJson(`${server.baseUrl}/api/publications/email/batch`, {
    publicationIds: ['pub-politica-privada-alheia'],
    recipient: 'destino.negado@example.test'
  }, headers);
  assert.equal(response.status, 404, 'Lote não pode enviar privada de outro membro.');

  // Lote manual: mantém teor completo de sigilosa e privada própria, com sinalização.
  response = await postJson(`${server.baseUrl}/api/publications/email/batch`, {
    publicationIds: ['pub-politica-sigilo', 'pub-politica-privada-propria'],
    recipient: 'destino.lote@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.count, 2);
  assert.equal(body.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(body.includesRestrictedContent, true, 'Lote manual com restrita/privada deve sinalizar.');
  assert(body.emailText.includes('TEOR_SIGILOSO_SINTETICO_POLITICA_HTTP'), 'Lote manual mantém teor sigiloso completo.');
  assert(body.emailText.includes('TEOR_PRIVADO_PROPRIO_SINTETICO_POLITICA_HTTP'), 'Lote manual mantém teor privado próprio completo.');
  assert(body.emailHtml.includes('TEOR_SIGILOSO_SINTETICO_POLITICA_HTTP'));

  // Lote manual só com publicação pública não sinaliza conteúdo restrito.
  response = await postJson(`${server.baseUrl}/api/publications/email/batch`, {
    publicationIds: ['pub-politica-publica'],
    recipient: 'destino.lote.publico@example.test'
  }, headers);
  body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.contentPolicy, MANUAL_EMAIL_CONTENT_POLICY);
  assert.equal(body.includesRestrictedContent, false, 'Lote só com publicação pública não deve sinalizar conteúdo restrito.');
  assert(body.emailText.includes('TEOR_PUBLICO_SINTETICO_POLITICA_HTTP'));
  console.log('[OK] 3. Rotas manuais mantêm conteúdo oficial completo, sinalizam restrito/privado e negam privado alheio.');
} finally {
  await server.stop();
}

console.log('\n[PASS] Política de envio manual de publicação por e-mail validada.\n');
