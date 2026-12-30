# Limites de segurança

Status: **CURRENT**

## Purpose

Preservar autenticação forte, autorização, criptografia, isolamento de arquivos e minimização de dados.

## Canonical authority

`lib/security.mjs`, `server.mjs`, `js/auth.js`, políticas em `supabase/` e serviços de segredo em `lib/`.

## Invariants

- Senhas são derivadas com algoritmo oficial; MFA/TOTP RFC 6238, recovery codes e trusted devices permanecem isolados por usuário.
- Cookies de sessão são protegidos; mutações exigem CSRF e RBAC. `NODE_ENV=production` ativa obrigatoriamente o modo cloud-only e a validação fail-closed de segredos, origem frontend e cookie seguro; flags legadas não podem desligar esses controles em produção.
- A criação do administrador titular acontece uma única vez por instalação: enquanto `configured` é falso, `beginSetup` aceita a requisição e depois `finishSetup` consolida a conta; qualquer nova tentativa depois de concluída é recusada com 409. A criação do primeiro administrador não exige token de ativação — a proteção do caminho é a unicidade do setup, o limite de tentativas por IP, o TOTP opcional e a sessão exigir CSRF nas mutações.
- Estado, backup, feedback e cofres sensíveis usam criptografia autenticada. A etiqueta GCM precisa ter 16 bytes; etiqueta mais curta é recusada.
- **Feedback com limite de envio**: cada pessoa envia até 10 registros por hora em `POST /api/system/feedback`; acima disso a resposta é `429` com `Retry-After`. Só registro aceito conta: envio inválido (`400`) ou que falhou ao gravar não consome a vaga. O arquivo guarda no máximo 100 registros e, quando enche, descarta o mais antigo de quem mais enviou (`lib/feedback-retention.mjs`), para que uma pessoa não apague os registros das demais.
- `security.json` com itens malformados abre sem eles, depois de copiar o arquivo original para `recovery/`. Se houver contas e a configuração inicial não constar como concluída, a partida é interrompida (`SECURITY_STATE_CORRUPT`): o cadastro inicial nunca reabre sobre contas existentes.
- Rotas estáticas usam allowlist e bloqueiam paths/arquivos privados. No Pages, HTML público (inclusive deep-links e fallback SPA) é `no-store`; CSS, JS e assets públicos são armazenáveis com revalidação obrigatória, inclusive fontes e imagens com URLs estáveis. O `Cache-Control` global não pode impor `no-store` aos assets, e as regras de cache dos caminhos estáticos não se sobrepõem. A API proxied permanece privada e sem cache; nenhum estado ou resposta autenticada recebe cache público.
- Recuperação de senha é opt-in por e-mail oficial do usuário: o token é aleatório, persistido apenas como hash, de uso único, com expiração curta, e a solicitação nunca revela existência de conta. Redefinição e alteração revogam sessões e trusted devices do usuário; a nova senha passa por `validatePassword` e contas com MFA continuam exigindo o segundo fator.
- **Aviso de link externo (anti-phishing)**: todo endereço renderizado como link em conteúdo de terceiro (links úteis do escritório, anexos RPI/INPI, suspensões registradas) é classificado por `js/core/link-safety.js` (puro) em `official` (sufixos `jus.br`/`gov.br`/`leg.br`/`mp.br`), `external` ou `unsafe` (http, IP literal, credenciais embutidas, domínio com caracteres especiais, porta não padrão). Externos e suspeitos recebem um aviso discreto com o motivo; o aviso é informativo e nunca bloqueia a navegação decidida pelo usuário. Domínio que apenas imita o sufixo oficial (ex.: `jus.br.exemplo`) permanece externo.
- **Relato de erro com consentimento**: erros relevantes recebem código próprio determinístico (`ATR-AAAAMMDD-XXXXXXXX`, SHA-256 de escopo+mensagem+detalhes redigidos) em `lib/admin/error-report.mjs` e `js/core/error-report.js`. A redação, os limites e o dia do código (horário de Brasília) vêm de um arquivo único, `js/core/error-report-text.js`, importado pelos dois lados; aplicar a redação de novo não muda o texto. Testes: `tests/hardening_r40b_relato_erro.test.mjs`, `tests/hardening_r40c_redacao.test.mjs`, `tests/hardening_r40d_redacao.test.mjs`, `tests/hardening_r40e_redacao.test.mjs`, `tests/hardening_r40f_redacao.test.mjs`, `tests/hardening_r40g_redacao.test.mjs`, `tests/hardening_r40h_redacao.test.mjs`, `tests/hardening_r40i_redacao.test.mjs` e `tests/hardening_r40j_redacao.test.mjs`. O overlay mostra o código, o contexto e a **prévia exata** do que será enviado; o envio é sempre explícito (`POST /api/system/error-report`, sessão + CSRF + limite de 20/hora por pessoa e 200/hora por escritório). O servidor reaplica a redação como autoridade (e-mail, CPF/CNPJ com ou sem pontuação, ou com espaço, tabulação, traço ou barra entre os grupos, telefone, número de processo, caminhos de arquivo, cookies, cabeçalhos de autorização e valores cujo nome indica segredo — senha, chave, token, PIN, `code_verifier` —, em JSON, em XML, em `curl -u`, em `docker login -p`, em campo de formulário (`<input type="password" value=…>`), em frase como “a senha do usuário é …”, “senha do certificado A1: …”, “senha (provisória): …”, “senha do gov.br: …” ou “senha da Dra. Teste: …”, na linha seguinte ao nome ou entre aspas com quebra de linha; em frase mais longa, ou depois de travessão, o valor só sai se tiver número, sinal ou maiúscula no meio, para “senha do PJe - inválida” continuar legível; o nome do portal pode vir entre aspas, inclusive angulares (`«…»`) e baixas, no plural, e seta (`->`, `=>`) vale como dois-pontos; situação da senha, nome de erro, resposta HTTP e tribunal com a UF, como em “senha do gov.br: inválida”, “TypeError”, “HTTP/401” e “TJ/RS”, não são tratados como senha, mas o valor escrito depois da situação, como em “senha inválida: …”, sai, também entre aspas de qualquer tipo com espaço no meio, depois de seta ou de uma dica (“errada, tente …”, “expirada; nova: …”); só nome de erro conhecido fica, e “DataKeyError” é tratado como senha; código como “ERR_AUTH_401” e nome de campo ou de arquivo sem número depois de “chave inválida”, “chave desconhecida” ou “chave não encontrada” ficam, a não ser que a chave seja de um portal (“chave do gov.br inválida: …”); reticências, aspas que abrem e não fecham e a linha seguinte à situação também são lidas (“senha errada… X”, “senha inválida:” com a senha embaixo); “chave inválida: processos[0].cliente” fica, porque é nome de campo, e “abcDEFghiJKL” sai, porque não tem forma de nome; limites conhecidos: palavra comum, só com letras minúsculas, depois de seta (`senha -> abacate`), chave só com minúsculas ou formada por palavras (`minhaChave`) e senha entre aspas sem número nem forma de credencial não são reconhecidas) e persiste o relato redigido em `data/system/error-reports.json` (0600, teto 200). Arquivo danificado é guardado como `error-reports.corrupt-*.json` antes de recomeçar, e a resposta só confirma o que foi gravado. O e-mail de suporte, se configurado pelo operador com `ATRIUM_SUPPORT_EMAIL`, usa o SMTP próprio do escritório; sem essa variável, o relato fica registrado no servidor e a interface declara que o suporte não está configurado. Nenhum conteúdo judicial, segredo ou dado pessoal é enviado.

- **Entrada da requisição** (`lib/http/request-guard.mjs`): antes de qualquer rota o servidor confere o `Host`. São aceitos endereços locais, o `HOST` configurado, os domínios de `ATRIUM_BASE_URL`, `ATRIUM_APP_URL`, `ATRIUM_FRONTEND_ORIGINS` e `ATRIUM_ALLOWED_HOSTS` e, quando o servidor escuta em todas as interfaces, qualquer IP literal. `Host` malformado responde 400 e desconhecido, 403. No modo nuvem sem domínio declarado, a lista não é aplicada e a partida avisa. Toda mutação, inclusive anterior ao login, recusa `Origin` externo e `Sec-Fetch-Site: cross-site` com 403; corpo JSON sem `Content-Type: application/json` responde 415. Webhook com corpo bruto e assinatura própria não passa pela exigência de tipo.
- Ativar a verificação em duas etapas troca o identificador da sessão e o token CSRF; o cookie anterior e as demais sessões deixam de valer.
- Login de conta inexistente executa a mesma derivação de senha da conta existente. Trocar o e-mail invalida links de redefinição pendentes, e concluir a redefinição libera os bloqueios da conta, sem zerar a contagem por endereço de origem.
- Convite aceito fica reservado até o cadastro terminar: volta a valer se o prazo de 10 minutos vencer e some só na conclusão. Revogar o convite encerra o cadastro em curso.
- **Scripts de manutenção** (`lib/core/cli-environment.mjs`): leem o mesmo `.env` e seguem a mesma precedência de diretório do servidor (`JURISFLOW_DATA_DIR`, `KELLER_DATA_DIR`, `ATRIUM_DATA_DIR`, `data/`). Os que gravam o estado exigem a trava de instância única, e diagnóstico não grava. `scripts/reset-judicial-connections.mjs` atua em um escritório por vez (`--workspace`) e limpa as mesmas conexões da redefinição feita pela tela.

## Allowed operations

- Autenticar, habilitar/desabilitar MFA por fluxos autorizados e rotacionar segredos com migration explícita.
- Retornar apenas status higienizado necessário à UI.

## Forbidden operations

- Logar/commitar senha, key, PFX, TOTP, cookie, token, recovery code ou dado real de cliente.
- Enfraquecer CSRF/MFA/RBAC/rate limit/CSP para facilitar teste.
- Servir `data/`, `.env`, `.git`, `lib/`, `tests/` ou traversal.
- Interpolar dados externos diretamente em HTML, atributo ou URL executável. Formulários compartilhados escapam rótulos, notas e nomes; previews de documentos e boletins passam pelo sanitizador de HTML permitido em `js/core/html-safety.js`. Logos aceitam somente URL http(s) ou imagem base64 validada por `js/core/link-safety.js`; SVG conserva referências internas inertes.

## State model

Usuário, role/status, MFA, sessão, trusted device e artefatos cifrados separados por autoridade.

## Security boundary

Backend determina ator/role/revision; frontend não é autoridade de permissão ou segredo.

Mutations administrativas sensíveis — gestão/exclusão de usuários, cadastro e convites de integrantes, backup/restore, credenciais de IA, ativação de envio de publicações, credenciais do cofre judicial e reconstrução de runtime (inclusive `POST /api/system/rebuild-runtime`) — exigem papel administrativo (assertAdmin/assertMasterAdmin) e CSRF; o segundo fator nunca é obrigatório nem bloqueia acesso; o próprio usuário habilita e desabilita em Configurações (`GET /api/auth/mfa/status`, `POST /api/auth/mfa/enroll|enable|disable`). Gestão/exclusão de usuários, backup/restore e mudanças de papel/registro mantêm step-up de senha, com código apenas quando o segundo fator estiver ativo. `POST /api/auth/register` não usa step-up por body.password (a senha do body pertence ao novo usuário). Consumidores de UI de rotas com step-up recebem reauth genérica (`withReauth`); documentos históricos de auditoria não são reescritos e divergências de contrato são resolvidas nesta spec.

## Failure semantics

Falha é deny-by-default, com mensagens sanitizadas e sem fallback inseguro.

Solicitação de recuperação responde de forma genérica e indistinguível para identificador existente ou inexistente: mesmo status, mesmo corpo e mesmo erro para token ausente, expirado ou reutilizado. A equalização de tempo é best-effort por trabalho constante; efeitos internos de auditoria e enfileiramento podem permanecer observáveis apenas por medição estatística. Rate limit por identidade e por endereço de origem é aplicado antes da resolução da conta, sempre com o endereço real do socket — cabeçalhos de proxy controláveis pelo cliente nunca decidem o controle. O teto diário de e-mails de redefinição por escritório é auditado quando suspende envios.

## Persistence semantics

Material sensível é cifrado e escrito de forma privada/atômica; chaves não entram no Store jurídico.

Chaves de acesso de processos eproc ficam no cofre judicial cifrado, isoladas por usuário + CNJ. A UI pode substituí-las, mas nunca as relê; o backend as resolve para consultas posteriores.

## Relevant tests

`tests/security.mjs`, `tests/security_migrations.mjs`, `tests/rls.mjs`, `tests/deployment.mjs`, `tests/backup_restore.mjs`, `tests/password_recovery.mjs`, `tests/ui_v2_password_recovery.mjs`, `tests/link-safety.test.mjs`, `tests/xss_dom_hardening.mjs`, `tests/error_report_feature.mjs`, `tests/error_report_http.mjs`, `tests/visual_ui_v2_error_report.mjs`.
