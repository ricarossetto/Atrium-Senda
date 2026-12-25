# ATRIUM Senda — instalação e ambiente (Edição Básica Local)

O **ATRIUM Senda** é a edição **Básica e Local** (licença FSL-1.1 Não-Concorrente): o advogado instala no próprio computador e opera localmente o escopo Básico (Processos, Publicações, Tarefas, Agenda e Contatos).

> **Prefere não instalar servidor local e precisa de Financeiro, Cálculos, Documentos com OCR, Equipe Ilimitada e o robô Atrium IA?**
> Teste gratuitamente por **14 dias (sem cartão)** o **[ATRIUM Pro na nuvem](https://atrium.adv.br/discover/)** ou veja o comparativo completo em **[senda.atrium.adv.br/discover](https://senda.atrium.adv.br/discover/)**.

## Instalação (usuários)

### Aplicativo desktop (Windows, Linux e macOS)

Baixe o pacote da sua plataforma em [releases](https://github.com/ricarossetto/Atrium-Senda/releases) e confira o `SHA256SUMS.txt`. O aplicativo abre o próprio servidor local; nenhum dado sai da máquina.

| Sistema | Pacote | Dados e logs |
| --- | --- | --- |
| Windows 10/11 | `.exe` (NSIS) ou `.msi` | `%APPDATA%\ATRIUM\data` e `...\logs` |
| Windows 11 ARM64 | `.exe` (NSIS) | idem |
| Debian 12+, Ubuntu 22.04+, Mint, Pop!_OS, Zorin | `.deb` | `${XDG_DATA_HOME:-~/.local/share}/atrium/data` e `.../logs` |
| Fedora (webkit2gtk4.1), RHEL 9+, Rocky, Alma, openSUSE | `.rpm` | idem |
| Arch, Manjaro, EndeavourOS | AppImage ou `PKGBUILD` anexado à release | idem |
| macOS 11+ (Apple Silicon ou Intel) | `.dmg` | `~/Library/Application Support/ATRIUM/data` e `.../logs` |

No Linux, o script oficial escolhe o formato pela distribuição e confere o SHA-256:

```bash
curl -fsSL https://raw.githubusercontent.com/ricarossetto/Atrium-Senda/main/packaging/linux/install.sh | bash
```

Para forçar um formato: `bash install.sh --deb`, `--rpm` ou `--appimage`. No Arch, use o `PKGBUILD` anexado à release: ele instala o AppImage como `atrium-senda-bin` e contém os hashes reais. O modelo em `packaging/arch/` não deve ser compilado diretamente.

No macOS, abra o `.dmg` e arraste o ATRIUM para Aplicativos. Se o Gatekeeper bloquear um build sem assinatura, use Ajustes do Sistema > Privacidade e Segurança > Abrir mesmo assim ou `xattr -dr com.apple.quarantine /Applications/ATRIUM.app`.

### Instalação manual (Node.js 24+)

```bash
git clone https://github.com/ricarossetto/Atrium-Senda.git
cd Atrium-Senda
pnpm install --frozen-lockfile
pnpm exec playwright install chromium   # somente para sessões assistidas de coleta judicial
pnpm start
```

Abra `http://127.0.0.1:4173` e siga o primeiro uso (administrador do escritório, verificação em duas etapas, OAB opcional). No Windows, o `ATRIUM.bat --doctor` diagnostica o ambiente sem alterar dados.

### Memória necessária

O ATRIUM abre o acervo inteiro na memória para ler, salvar, copiar e restaurar. Os arquivos dos documentos não entram nessa conta. Valores medidos no servidor, sem contar o sistema operacional e o navegador:

| Tamanho do acervo | Pico de memória do servidor | Recomendação para o computador |
| --- | --- | --- |
| até 1 MB | cerca de 0,2 GB | 2 GB de RAM |
| 30 MB | cerca de 1 GB | 4 GB de RAM |
| perto de 64 MB, o máximo de uma cópia | de 1,4 a 1,7 GB | 8 GB de RAM, com 2 GB livres |

Importar uma planilha abre um processo separado enquanto o arquivo é lido. Uma planilha comum usa cerca de 0,1 GB a mais; uma no limite de 500 mil células, até cerca de 0,8 GB. Um arquivo hostil pode levar esse processo a cerca de 1,3 GB antes de ser recusado. Até duas são lidas ao mesmo tempo, uma por pessoa.

Com acervo perto do limite, salvar, copiar ou restaurar pode deixar as outras telas esperando alguns segundos. Com pouca memória livre, o servidor pode encerrar no meio da operação; o acervo gravado antes dela é preservado. O diagnóstico do sistema mostra o tamanho do arquivo de estado, que é cerca de um terço maior que o acervo por estar cifrado.

## Primeiro acesso

Crie a conta como administrador no primeiro uso. Novos membros são adicionados pelo administrador em Configurações > Equipe > Escritório. Guarde os códigos de recuperação. A administração do escritório resolve backups, permissões e credenciais judiciais pelas telas autenticadas do produto.

A1 fica no cofre cifrado do workspace, no computador do escritório. Portais judiciais podem exigir certificado A1, PJeOffice, TOTP ou ação humana. Integrações judiciais são somente leitura e nunca produzem ciência, assinatura ou protocolo.

## Operação e dados

O repositório preserva `server.mjs`, `collector/`, `lib/judicial/`, Playwright e scripts de diagnóstico. Use Node.js >=24 e o pnpm fixado em `package.json`:

```powershell
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm check
```

`pnpm start` executa o servidor. Testes HTTP usam `tests/helpers.mjs` e diretórios temporários; a suíte A1 completa só vale em execução local explícita no Windows, sem certificado real.

Não copie `data/`, `.env`, PFX, perfis judiciais, chaves nem bases de produção para fixtures. `KELLER_DATA_DIR`/`JURISFLOW_DATA_DIR` são contratos de compatibilidade e operação do backend, não preferências do usuário final.

## Backup e restauração

O administrador pode exportar um backup cifrado (`.atrium-backup`) pela tela de administração; a restauração valida formato, checksum, schema e migrações, e cria um snapshot de segurança antes da troca atômica. Nunca restaure arquivo de origem desconhecida. Veja o [manual](USER_MANUAL.md).

A cópia `.atrium-backup` restaura somente na instalação em que foi criada. Ela é cifrada com `AUTH_ENCRYPTION_KEY` e vinculada ao identificador do escritório, que fica na pasta de dados. Em uma instalação nova, a restauração responde que o arquivo pertence a outro escritório.

### Recuperar em outro computador

1. No computador antigo, encerre o ATRIUM e copie a **pasta de dados inteira** para um local seguro. Faça isso periodicamente, além das cópias `.atrium-backup`.
2. Guarde também o arquivo `.env` da instalação, separado da pasta. Sem a `AUTH_ENCRYPTION_KEY` dele, os dados não abrem.
3. No computador novo, instale a mesma versão ou uma mais nova e não crie outro escritório.
4. Com o ATRIUM encerrado, coloque a pasta de dados e o `.env` nos locais usados pela instalação e abra o programa.
5. Entre com o usuário de sempre e confira processos, publicações, tarefas e documentos.

## Diagnóstico e recuperação

Para falha de login ou integração, observe o status exibido na UI e o diagnóstico sanitizado na tela de administração. Backup/restore exigem a rota oficial autenticada e step-up; nunca manipule SQLite, cofres ou estado real diretamente. Para dados de teste descartáveis, use apenas o diretório temporário dos helpers de teste.

Para dúvidas do usuário, consulte o [manual](USER_MANUAL.md) e as [especificações](../specs/README.md). Para autenticação e segurança, consulte [Limites de segurança](../specs/security-boundaries.md).
