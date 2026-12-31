/**
 * ATRIUM — Mensagens públicas do Domicílio Eletrônico, no mesmo padrão do STJ.
 */
import { createPublicErrorSanitizer } from '../public-error.mjs';

export const DOMICILIO_PUBLIC_ERRORS = Object.freeze({
  DOMICILIO_OAB_MISSING: 'Informe a OAB (UF e número) do escritório para consultar a Central de Comunicações.',
  DOMICILIO_CENTRAL_UNAVAILABLE: 'A Central de Comunicações não expôs a consulta autenticada nesta execução. Nada foi lido.',
  DOMICILIO_CENTRAL_ORIGIN_BLOCKED: 'A consulta da Central de Comunicações apontou para uma origem não permitida. Nada foi lido.',
  DOMICILIO_CENTRAL_HTTP: 'A Central de Comunicações recusou a consulta.',
  DOMICILIO_CENTRAL_RESPONSE_INVALID: 'A Central de Comunicações retornou uma lista em formato inesperado. Janela mantida para nova tentativa.',
  DOMICILIO_CENTRAL_PARTIAL: 'Leitura parcial na Central de Comunicações. Janela mantida para nova tentativa.',
  DOMICILIO_CENTRAL_ERROR: 'Não foi possível concluir a leitura na Central de Comunicações.',
  DOMICILIO_CAPTURE_FAILED: 'Falha na captura pela Central de Comunicações.',
  DOMICILIO_PERSIST_FAILED: 'As comunicações foram lidas, mas não puderam ser gravadas no estado do escritório. A janela do Domicílio foi mantida para nova tentativa.',
  DOMICILIO_NO_VALID_COMMUNICATIONS: 'Nenhuma comunicação válida do Domicílio Eletrônico foi reconhecida no lote. A janela do Domicílio foi mantida para nova tentativa.',
  DOMICILIO_CREDENTIALS_MISSING: 'Configure o Certificado A1 ou a conta PDPJ para coletar no Domicílio Eletrônico.',
  DOMICILIO_PORTAL_BLOCKED: 'O portal do Domicílio Eletrônico recusou o acesso deste servidor. Nenhuma leitura foi feita.',
  DOMICILIO_AUTH_FAILED: 'Falha técnica ao autenticar no Domicílio Eletrônico (rede, navegador ou tempo esgotado). Nenhuma leitura foi feita; tente de novo no próximo ciclo.',
  DOMICILIO_LOGIN_REQUIRED: 'O portal exigiu interação humana (CAPTCHA/2FA) ou recusou as credenciais configuradas. Nada foi contornado.',
  IDENTITY_OWNER_REQUIRED: 'Certificado particular sem dono definido.',
  DOMICILIO_RUNNER_ERROR: 'Não foi possível concluir a captura do Domicílio Eletrônico.'
});

export const sanitizeDomicilioError = createPublicErrorSanitizer(DOMICILIO_PUBLIC_ERRORS, 'DOMICILIO_RUNNER_ERROR');
