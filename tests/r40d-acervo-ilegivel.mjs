/**
 * Pré-carregado no servidor de teste: com o arquivo R40D_DANIFICAR no lugar, o acervo é danificado logo
 * depois de o boletim sair (ou de o transporte recusar), antes de a auditoria ser gravada. Cada envio
 * concluído acrescenta uma linha a R40D_ENVIOS.
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

import { EmailService } from '../lib/email/email-service.mjs';

const { R40D_DANIFICAR: flag, R40D_ENVIOS: sent, R40D_RECUSAR: refuse, R40D_ACERVO: stateFile } = process.env;
const send = EmailService.prototype.sendPublicationsDigestEmail;
EmailService.prototype.sendPublicationsDigestEmail = async function sendPublicationsDigestEmail(...args) {
  try {
    if (existsSync(refuse)) throw Object.assign(new Error('O provedor recusou a mensagem.'), { statusCode: 502 });
    const result = await send.apply(this, args);
    appendFileSync(sent, 'boletim\n');
    return result;
  } finally {
    if (existsSync(flag)) writeFileSync(stateFile, '{"cortado":');
  }
};
