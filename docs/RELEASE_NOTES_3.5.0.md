# ATRIUM Senda 3.5.0

## Destaques

- **Sincronização com o ATRIUM Pro v6.168.0 (parcial e local).** A `main` local recebeu módulos compartilhados de estado, acesso do escritório, notificações, integrações judiciais (eproc, PJe e Domicílio), cálculos, processos e publicações.
- **Estado mais seguro na abertura.** O Store valida o envelope de `GET /api/state` antes de alterar a tela: falha de rede ou resposta incompleta não finge mais instalação nova, não mostra "0 publicações" e não salva por cima do estado existente.
- **Transporte HTTP.** O servidor fecha a conexão em respostas `413` e devolve `400` para estado corrompido enviado pelo cliente.
- **OAB privada.** O termo de OAB casa exclusivamente pelo número da inscrição, sem sequestrar publicações de outra OAB com o mesmo nome.
- **Interface.** Correções em auditoria (histórico de acessos em português natural), contatos, painel, primeiros passos, leads, monitoramento, identidade do escritório, háptica e telas compartilhadas.
- **Tarefas.** A preferência Lista/Kanban agora sobrevive ao recarregamento da página.

## Planos atuais

- ATRIUM Basic: R$ 49/mês por escritório.
- ATRIUM Pro: R$ 119/mês por escritório, com o Atrium IA incluído.
- 14 dias de degustação, sem cartão. Pagamento pelo Mercado Pago.

## Limites conhecidos desta versão

- A sincronização com o Pro não foi concluída. Faltam, entre outros, o ACL do `POST /api/state`, a reautenticação, o bloqueio de `office.principal`, as duas datas em Tarefas, a busca local e o editor de imagens. A matriz completa foi entregue ao gerente com o relatório desta rodada.
- O instalador Windows (Tauri/NSIS/MSI) não pôde ser gerado nesta máquina por falta do linker MSVC (`link.exe`). O aplicativo empacotado com o Node oficial foi iniciado e respondeu em `/api/health`.
- O ATRIUM Senda continua sendo a edição Básica e Local: Financeiro, Documentos com OCR, Atrium IA e módulos exclusivos do Pro seguem bloqueados pelo paywall.
