# ATRIUM Senda 3.6.2 — 31 de dezembro de 2026

Recomendamos a atualização, especialmente para escritórios que usam perfis personalizados de somente leitura.

## Correções

- Ao salvar o estado, o servidor preserva o acervo quando um usuário com perfil personalizado sem permissão de escrita tenta criar, alterar ou excluir registros, inclusive processos, tarefas e contatos. O aplicativo informa quando a alteração é recusada.
- Ao receber um documento, o servidor substitui caracteres invisíveis de largura zero no nome do arquivo por hífen. A correção não renomeia arquivos já armazenados.

## Atualização

Feche o ATRIUM, faça uma cópia da pasta de dados e instale o pacote da sua plataforma sobre a versão anterior. Confira o SHA-256 do arquivo na release. O aviso de atualização no aplicativo não inicia a instalação.

Esta versão mantém o escopo da edição Básica Local e não altera o formato dos dados da 3.6.1. Os instaladores Windows não têm assinatura Authenticode e os pacotes macOS não têm notarização.
