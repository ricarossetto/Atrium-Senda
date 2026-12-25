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
- módulo auxiliar que só exporta funções termina com código 0 sem conferir nada: informe à parte quantos arquivos têm verificação. Em 25/12/2026, na rodada 39B-R8, os 688 arquivos `.mjs` de `tests/` eram 460 executados sem navegador (457 com verificação e três auxiliares, `r39-office`, `lc142-parity-core` e `fake_google_calendar`), 218 suítes de navegador, o executor geral, `judicial_sandbox` e outros oito auxiliares, que não são executados;
- `tests/judicial_sandbox.mjs` só vale em execução local no Windows. Em Linux ele entra como “não executado”, nunca como aprovado;
- `pnpm test:ci-fast` é uma sequência própria, sem navegador. Declare-a aprovada só com o log da sequência completa;
- `tests/run-all.mjs` é o executor geral, não uma suíte, e fica fora da contagem de suítes. Em 25/12/2026, os 219 arquivos que abrem navegador eram 218 suítes e esse executor;
- as suítes `tests/hardening_*` não fazem parte de `tests/run-all.mjs` nem de `pnpm test:ci-fast`. Execute cada uma pelo nome e registre isso à parte;
- suítes que precisaram de `ATRIUM_SENDA_UNLOCK_PRO_DEV=1` são identificadas como tal. Em 25/12/2026 eram oito: `ai_attachments`, `ai_providers`, `document_intelligence`, `document_metadata`, `document_storage`, `full_text_search`, `hardening_r10` e `multi_workspace_collector_isolation`;
- `tests/hardening_r10.test.mjs` (também precisa do recurso acima), `tests/hardening_r14.test.mjs`, `tests/hardening_r15.test.mjs`, `tests/hardening_r35_concurrency_soak_mail_fuzz.test.mjs`, `tests/hardening_r38_routes_xss_storage_calc.test.mjs`, `tests/hardening_r39b_r6_busca_tempo.test.mjs`, `tests/hardening_r39b_r7_acentos_tempo.test.mjs`, `tests/hardening_r39b_r7_busca.test.mjs` e `tests/hardening_r39b_r8_busca.test.mjs` medem tempo e podem reprovar com a máquina ocupada. Rode-as sozinhas, fora da varredura em paralelo e sem outra sessão pesada na máquina. Se uma falha persistir assim, compare com a versão anterior nas mesmas condições: se só a nova falhar, é defeito. Não aumente o limite. O mesmo vale para `hardening_r27_reports_imports_search` e `hardening_r36_collectors_docs_dav_mcp`, que têm um caso cada com limite de até 200 ms;
- validação visual, suítes de navegador e exportações não exercitadas ficam declaradas como pendentes.

1. `pnpm check`
2. `pnpm test:ui-v2`
3. `pnpm test:ui-v2-final`
4. `node tests/visual-qa.mjs`
5. contratos de instalação e distribuição
6. revisão do diff e da documentação da versão

Este documento registra o estado técnico e não atesta o ambiente de produção. A validação humana e a conferência dos instaladores publicados continuam necessárias.

## Persistência

A arquitetura atual usa o provider de estado cifrado do projeto. SQLite permanece uma possibilidade futura de backend dedicado, sujeita a decisão própria, migração, backup e testes de restauração. O SQLite não está implementado como o padrão atual do Store oficial.
