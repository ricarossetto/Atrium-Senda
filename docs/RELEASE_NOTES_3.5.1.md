# ATRIUM Senda 3.5.1

## Destaques

- **Servidor local sobe ao reabrir no Windows (SEN-01).** O servidor do aplicativo desktop entra em um Job Object do Windows e é encerrado junto com o ATRIUM, mesmo quando o aplicativo é fechado à força. Na reabertura, um servidor anterior que ainda segure os dados só é encerrado se for o Node desta instalação; caso contrário, nada é encerrado e a tela de erro explica o motivo. Porta ocupada na abertura leva a nova tentativa em outra porta.
- **Gravação mais tolerante a bloqueios do Windows (SEN-01).** A gravação de `app-state.json` repete por menos de 1 segundo quando o arquivo está preso por antivírus ou indexador (`EPERM`/`EBUSY`), e os bancos SQLite de notificações, agendamento do eproc e cache judicial esperam até 5 segundos por um bloqueio (`busy_timeout`).
- **Tela de erro em vez de janela vazia (SEN-03).** Se o servidor local não responder em 20 segundos ou for encerrado durante a abertura, a janela mostra o motivo, o caminho completo do `server.log` e o botão "Tentar de novo". O aplicativo não fecha mais sem aviso.
- **Tela inicial no tema do sistema (SEN-04).** A tela de abertura e a tela de erro seguem o tema claro ou escuro do sistema e não dependem de rede.
- **Sem servidor órfão (SEN-05).** Cada abertura, nova tentativa e servidor anterior encerrado fica registrado com data e hora no `server.log`.
- **Versão 3.5.1 e cache do frontend.** Pacote, aplicativo desktop (Tauri e Cargo), entrada `index.html` → `bootstrap.js` → `portal.js` e manifesto de versões de ativos alinhados para `3.5.1`.

## Voltar para a 3.5.0 sem perder dados

O formato dos dados não mudou: `app-state.json`, bancos SQLite e trava de instância são os mesmos da 3.5.0. O único arquivo novo é `%APPDATA%\ATRIUM\server.pid`, que a 3.5.0 ignora.

1. Feche o ATRIUM.
2. Copie a pasta `%APPDATA%\ATRIUM\data` para um local de backup.
3. Instale o instalador da 3.5.0 por cima da 3.5.1. O instalador não altera `%APPDATA%\ATRIUM`.
4. Se quiser, apague `%APPDATA%\ATRIUM\server.pid`.

## Planos atuais

- ATRIUM Basic: R$ 49/mês por escritório.
- ATRIUM Pro: R$ 119/mês por escritório, com o Atrium IA incluído.
- 14 dias de degustação, sem cartão. Pagamento pelo Mercado Pago.

## Limites conhecidos desta versão

- O ATRIUM Senda continua sendo a edição Básica e Local: Financeiro, Documentos com OCR, Atrium IA e módulos exclusivos do Pro seguem reservados ao plano Pro na nuvem.
