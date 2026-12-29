# Readiness técnico — ATRIUM Senda

Status: **UI V2 MIGRATION COMPLETE**

A migração da interface foi concluída nas views oficiais. O produto opera com um único App, Store e backend. A interface V2 é a única interface oferecida ao usuário; o modo dual permanece apenas como registro histórico de engenharia.

## Arquitetura consolidada

- A arquitetura frontend foi modularizada por domínio, com features, componentes, apresentadores e um composition shell.
- O Store oficial continua sendo a fonte única de verdade do frontend.
- O backend é a autoridade de autenticação, autorização, concorrência e persistência.
- O estado oficial e os backups usam JSON cifrado com AES-256-GCM.
- A revisão e o conflito `409` continuam explícitos.
- Índices, caches e projeções são derivados e reconstruíveis.

O Frontend modular concluído não cria um segundo runtime, um segundo Store nem uma segunda regra de persistência.

## Limites de segurança

- Toda mutação autenticada exige CSRF.
- Segredos, certificados e chaves não ficam no Store do navegador.
- Integrações judiciais são somente leitura.
- Ciência, assinatura, petição e protocolo exigem ação humana fora do ATRIUM.
- Falhas de provedor não podem virar sucesso silencioso.
- Logs não devem conter senhas, tokens, cookies ou conteúdo judicial desnecessário.

## Gates de release

A promoção depende da validação local do escopo alterado e das suítes aplicáveis. O registro de cada execução deve informar comando, resultado e limitações.

Ao registrar uma varredura de suítes:

- conte só os arquivos executados até o fim, com log guardado; os que ficaram de fora aparecem em contagem separada, com o motivo;
- módulo auxiliar que só exporta funções termina com código 0 sem conferir nada: informe à parte quantos arquivos têm verificação. Em 25/12/2026, na rodada 39B-R11, os 699 arquivos `.mjs` de `tests/`, sem contar `tests/fixtures/`, eram 470 executados sem navegador (467 com verificação e três auxiliares, `r39-office`, `lc142-parity-core` e `fake_google_calendar`), 218 suítes de navegador, o executor geral, `judicial_sandbox` e outros nove auxiliares, que não são executados;
- `tests/judicial_sandbox.mjs` só vale em execução local no Windows. Em Linux ele entra como “não executado”, nunca como aprovado;
- `pnpm test:ci-fast` é uma sequência própria, sem navegador. Declare-a aprovada só com o log da sequência completa;
- `tests/run-all.mjs` é o executor geral, não uma suíte, e fica fora da contagem de suítes. Em 25/12/2026, os 219 arquivos que abrem navegador eram 218 suítes e esse executor;
- `tests/pje-api-http.mjs`, embora não importe o Playwright diretamente, pode abrir Chromium headless: o bloco T4 aciona `POST /api/integrations/judicial/pje/sync` com `runtime: 'server'` (`tests/pje-api-http.mjs:112` e `117`) e o servidor executa o job real do PJe (`openPjeBrowserSession` em `server.mjs` → `lib/judicial/pje/runtime/server-host.mjs`); o bloco T7 apenas aguarda e valida esse job real. Classifique-a no conjunto de suítes que podem abrir navegador, com no máximo 1 Chromium por vez (ver `docs/testing/REGRESSION_MATRIX.md`, seção 5); o comportamento do teste não foi alterado.
- `tests/security_audit_360_r2.test.mjs` abre Chromium no bloco de desligamento (Playwright) e precisa de `ATRIUM_SENDA_UNLOCK_PRO_DEV=1` no bloco de Documentos (`GET /api/documents`), declarado explicitamente no teste; classifique-a como suíte de navegador, com no máximo 1 Chromium por vez (ver `docs/testing/REGRESSION_MATRIX.md`, seção 5).
- as suítes `tests/hardening_*` não fazem parte de `tests/run-all.mjs` nem de `pnpm test:ci-fast`. Execute cada uma pelo nome e registre isso à parte;
- suítes que precisaram de `ATRIUM_SENDA_UNLOCK_PRO_DEV=1` são identificadas como tal. Em 25/12/2026 eram oito: `ai_attachments`, `ai_providers`, `document_intelligence`, `document_metadata`, `document_storage`, `full_text_search`, `hardening_r10` e `multi_workspace_collector_isolation`;
- `tests/hardening_r10.test.mjs` (também precisa do recurso acima), `tests/hardening_r12.test.mjs`, `tests/hardening_r14.test.mjs`, `tests/hardening_r15.test.mjs`, `tests/hardening_r35_concurrency_soak_mail_fuzz.test.mjs`, `tests/hardening_r38_routes_xss_storage_calc.test.mjs`, `tests/hardening_r39_planilhas.test.mjs`, `tests/hardening_r39b_r2_planilhas.test.mjs`, `tests/hardening_r39b_r3_busca.test.mjs`, `tests/hardening_r39b_r4_busca.test.mjs`, `tests/hardening_r39b_r6_busca_tempo.test.mjs`, `tests/hardening_r39b_r7_acentos_tempo.test.mjs`, `tests/hardening_r39b_r7_busca.test.mjs`, `tests/hardening_r39b_r8_busca.test.mjs`, `tests/hardening_r39b_r9_busca_tempo.test.mjs`, `tests/hardening_r39b_r10_busca_tempo.test.mjs`, `tests/hardening_r39b_r11_busca_tempo.test.mjs`, `tests/hardening_r40b_relato_erro.test.mjs`, `tests/hardening_r40d_fontes.test.mjs`, `tests/hardening_r40d_redacao.test.mjs`, `tests/hardening_r40e_datajud.test.mjs`, `tests/hardening_r40e_indice.test.mjs`, `tests/hardening_r40e_redacao.test.mjs`, `tests/hardening_r40e_fontes.test.mjs`, `tests/hardening_r40f_fontes.test.mjs`, `tests/hardening_r40f_redacao.test.mjs`, `tests/hardening_r40g_reparo.test.mjs`, `tests/hardening_r40g_redacao.test.mjs`, `tests/hardening_r40g_fontes.test.mjs`, `tests/hardening_r40h_reparo.test.mjs`, `tests/hardening_r40h_titulo.test.mjs`, `tests/hardening_r40h_redacao.test.mjs`, `tests/hardening_r40h_fontes.test.mjs`, `tests/hardening_r40j_titulo.test.mjs`, `tests/hardening_r40i_redacao.test.mjs`, `tests/hardening_r40i_fontes.test.mjs` e `tests/resilience_hardening_r7.test.mjs` medem tempo e podem reprovar com a máquina ocupada. Rode-as sozinhas, fora da varredura em paralelo e sem outra sessão pesada na máquina. Se uma falha persistir assim, compare com a versão anterior nas mesmas condições: se só a nova falhar, é defeito. Não aumente o limite. O mesmo vale para `hardening_r19_calc` (um caso com limite de 50 ms, que reprovou na varredura da R10 e passou sozinha), `hardening_r27_reports_imports_search` e `hardening_r36_collectors_docs_dav_mcp`, que têm um caso cada com limite de até 200 ms. Na rodada 39B-R9, `hardening_r39b_r2_planilhas`, `hardening_r39b_r3_busca` e `hardening_r39b_r4_busca` reprovaram na varredura em paralelo e passaram sozinhas: não foi regressão do leitor de planilhas, que não mudou. Também têm limite de tempo, mas com folga, e não reprovaram em varredura até aqui: `hardening_r21_collectors_vault.test.mjs`, `hardening_r39b_r3_isolamento.test.mjs`, `hardening_r39b_r4_resposta.test.mjs`, `hardening_r39b_r7_fila.test.mjs`, `hardening_r39b_r8_entrega.test.mjs`, `hardening_r39b_r8_fila.test.mjs`, `hardening_r39b_r3_planilhas.test.mjs`, `hardening_r39b_r5_busca.test.mjs`, `hardening_r39b_r5_entrega.test.mjs`, `hardening_r39b_r6_entrega.test.mjs`, `hardening_r39b_r7_entrega.test.mjs`, `hardening_r39b_r8_normalize.test.mjs`, `hardening_r40c_auditoria.test.mjs`, `hardening_r40c_fontes.test.mjs`, `hardening_r40c_redacao.test.mjs`, `hardening_r41b_acesso.test.mjs`, `hardening_r41b_importacao.test.mjs`, `hardening_r41b_validacao.test.mjs` e `tests/hardening_r66c_achados.test.mjs`. `tests/hardening_r39b_r11_busca_trava.test.mjs` só encerra, em 30 segundos, um processo que não termina. `tests/hardening_r39b_r10_docs.test.mjs` reprova quando uma suíte com `hardening` no nome, da 39B ou não, compara com um limite a duração que mediu, com qualquer nome de variável, e falta nesta lista;
- um teste de tempo da busca precisa de textos em que a repetição é seguida de outra palavra, de um traço ou de outro item. Sem esse final, a releitura não aparece: foi assim que o REV39B-R8-BLK-01 passou pelas suítes da R8;
- validação visual, suítes de navegador e exportações não exercitadas ficam declaradas como pendentes. Em 25/12/2026, na rodada 39B-R11, continuavam assim a validação visual, as 218 suítes de navegador, as exportações, os itens 6 a 10 da 39B, a execução no Windows, `judicial_sandbox`, uma planilha real com barra de ferramentas antiga e a entrega de planilhas com rede ou proxy reais;
- limites já declarados e ainda abertos na rodada 39B-R11: contas do escritório grande sem leitura com a fila de planilhas cheia, dez escritórios com um envio cada ocupando tudo, espera de até 11 minutos e cerca de 350 kbps (`specs/import-policy.md`), sem teste com rede ou proxy reais; 18 arquivos de `js/` que normalizam acentos sem limite, só no navegador da própria pessoa, scripts de terminal e a comparação alfabética do Node; as frases que a busca ainda mostra ou oculta a mais e os contornos que as guardas de `normalize` não veem (`specs/full-text-search.md`); os relatórios do eproc e do PJe e o texto corrido do CNIS, lidos no próprio servidor; o commit `5a2063c`, que ficou com teste vermelho e foi corrigido em `ab8eca8`; e os commits de `052dd28` a `600609f`, em que um texto como “Senha → 2)  | pardal” prendia a busca e o servidor inteiro, corrigidos em `215929f`: não faça versão a partir deles;
- decisões de produto não são tratadas como correção em rodada de testes. Aguardam decisão do responsável: recuperar cópias em instalação nova, capturar DJEN com mais de 60 dias depois de uma restauração, o prazo de guarda padrão e o recorte do diretório de membros para perfis sem `members.manage` em `GET /api/office` e `GET /api/auth/users` (R51B-P4-03, ver `specs/office-teams-access.md`).

1. `pnpm check`
2. `pnpm test:ui-v2`
3. `pnpm test:ui-v2-final`
4. `node tests/visual-qa.mjs`
5. contratos de instalação e distribuição
6. revisão do diff e da documentação da versão

Este documento registra o estado técnico e não atesta o ambiente de produção. A validação humana e a conferência dos instaladores publicados continuam necessárias.

## Persistência

A arquitetura atual usa o provider de estado cifrado do projeto. SQLite permanece uma possibilidade futura de backend dedicado, sujeita a decisão própria, migração, backup e testes de restauração. O SQLite não está implementado como o padrão atual do Store oficial.
