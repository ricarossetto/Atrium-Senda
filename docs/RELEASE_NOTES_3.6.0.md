# ATRIUM Senda 3.6.0

Esta versão amplia a nova interface (UI V2) e reúne as correções de segurança, privacidade, desempenho e instalação feitas desde a 3.5.1.

## O que muda para você

- **Atualização do aplicativo desktop.** A partir da 3.6.0, o ATRIUM avisa no título da janela quando há versão nova, mas não baixa, instala nem reinicia sozinho. Para atualizar, instale o pacote novo por cima.
- **Senha em navegador confiável.** Quando a sessão expira, a senha volta a ser pedida mesmo em um navegador confiável.
- **Endereços externos.** Links para outros sites não abrem mais dentro da janela do aplicativo.

## Segurança

- **Sessões e dispositivos confiáveis**: encerrar o acesso de alguém fecha na hora as telas que recebem atualizações em tempo real. Isso vale para desativação, exclusão, rebaixamento, troca de senha, transferência de titularidade, redefinição e bloqueio do escritório. O navegador confiável dispensa só o código da verificação em duas etapas: a senha volta a ser pedida quando a sessão expira. Cada conta guarda até 5 dispositivos confiáveis.
- **Verificação em duas etapas**: um código já usado não é aceito de novo, inclusive ao desativar a proteção, trocar a senha ou redefinir o escritório.
- **Permissões do escritório**: valores financeiros, leads, prazos e registros privados respeitam o papel de cada membro também na busca, na auditoria, no assistente e nas exportações.
- **Aplicativo desktop**: a janela só abre a tela local e o servidor do próprio ATRIUM. Se o gerador aleatório do sistema falhar, o aplicativo não cria chaves e mostra o motivo.
- **Instaladores**: `install.ps1`, `install.sh` e a montagem do aplicativo conferem o SHA-256 e param se o arquivo não constar da lista ou não conferir. `SHA256SUMS.txt` cobre todos os arquivos da release, inclusive o `.zip` usado pelo `install.ps1`.

## Privacidade

- **Arquivos restritos ao seu usuário**: no Linux e no macOS, dados, cópias de segurança, registros e chaves ficam acessíveis só à sua conta do sistema.
- **Saída limpa**: ao sair, o conteúdo da tela é apagado em todas as abas abertas.
- **Anexos do assistente**: ficam isolados por usuário e são apagados ao fim do prazo de guarda.

## Interface

- **UI V2**: telas próprias para carga, falha e recuperação dos dados; resolução de conflito com escolha explícita entre as versões; barra de situação com o próximo passo; ajustes de foco, teclado, contraste e alvos de toque no celular.

## Desempenho

- **Abertura e uso**: o servidor carrega o navegador de automação só quando ele é necessário, evita reenviar dados que não mudaram e guarda em memória as consultas mais frequentes.
- **Documentos e portais longos**: a leitura de páginas do eproc e de arquivos grandes não trava mais o servidor.

## Cálculos e importação

- **Cálculos**: valores ausentes, datas impossíveis e deduções negativas são recusados com mensagem clara, e os arredondamentos de centavos foram corrigidos.
- **Importação**: planilhas, extratos do CNIS, calendários e respostas de tribunais passam por limites de tamanho e validação de formato. As exportações CSV neutralizam fórmulas.

## Antes de atualizar e como voltar à 3.5.1

A versão do formato dos dados não mudou em relação à 3.5.1. Mesmo assim, guarde uma cópia antes de atualizar.

1. Feche o ATRIUM.
2. Copie a pasta de dados para um local seguro: `%APPDATA%\ATRIUM` no Windows, `~/Library/Application Support/ATRIUM` no macOS ou `~/.local/share/atrium` no Linux. Ela inclui o `.env`, sem o qual os dados cifrados não podem ser lidos.
3. Instale a 3.6.0 por cima da versão atual.
4. Para voltar, feche o ATRIUM e instale a 3.5.1 por cima. Se algo não abrir, restaure a cópia da pasta.

A 3.5.1 instala atualizações sozinha: aberta de novo depois do retorno, ela pode voltar para a 3.6.0.

## Limites conhecidos desta versão

- O instalador do Windows não tem assinatura Authenticode, e o `.dmg` do macOS não é notarizado. Confira o `SHA256SUMS.txt`.
- O ATRIUM Senda continua sendo a edição Básica e Local: Financeiro, Documentos com OCR, Atrium IA e módulos exclusivos do Pro seguem reservados ao plano Pro na nuvem.
