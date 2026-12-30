[CmdletBinding()]
param(
    [string]$ReleaseTag = 'v3.6.1',
    [string]$SourceRef = '',
    [switch]$AllowUnverifiedSourceRef,
    [string]$InstallDirectory = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ATRIUM')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Repository = 'ricarossetto/Atrium-Senda'
$ResolvedInstallDirectory = [System.IO.Path]::GetFullPath($InstallDirectory)
$TemporaryDirectory = Join-Path ([System.IO.Path]::GetTempPath()) ("atrium-install-" + [Guid]::NewGuid().ToString('N'))

function Stop-Install([string]$Message) {
    Write-Host "[ERRO] $Message" -ForegroundColor Red
    throw $Message
}

function Resolve-OfficialArchive {
    if ($SourceRef) {
        if (-not $AllowUnverifiedSourceRef) {
            Stop-Install 'O parâmetro -SourceRef baixa um arquivo de branch sem verificação SHA-256. Informe também -AllowUnverifiedSourceRef para confirmar explicitamente o uso sem verificação de integridade.'
        }
        if ($SourceRef -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$' -or
            $SourceRef.Contains('..') -or $SourceRef.Contains('//') -or
            $SourceRef.StartsWith('/') -or $SourceRef.EndsWith('/')) {
            Stop-Install 'SourceRef inválido. Use somente o nome de uma branch do repositório oficial.'
        }
        Write-Host "[AVISO] -SourceRef ($SourceRef) ignora verificação SHA-256 porque o pacote não provém de uma release publicada." -ForegroundColor Yellow
        return [pscustomobject]@{
            Label = "branch $SourceRef"
            Url = "https://github.com/$Repository/archive/refs/heads/$SourceRef.zip"
            ExpectedVersion = $null
        }
    }

    if ($ReleaseTag -notmatch '^v\d+\.\d+\.\d+$') {
        Stop-Install 'Informe uma tag estável no formato v3.6.1.'
    }
    # O pacote é um ativo da própria release, listado em SHA256SUMS.txt. O .zip que o
    # GitHub gera em /archive/ não tem bytes estáveis e não entra no arquivo de somas.
    $archiveName = "Atrium-Senda-$($ReleaseTag.Substring(1)).zip"
    return [pscustomobject]@{
        Label = "release $ReleaseTag"
        Url = "https://github.com/$Repository/releases/download/$ReleaseTag/$archiveName"
        ChecksumsUrl = "https://github.com/$Repository/releases/download/$ReleaseTag/SHA256SUMS.txt"
        ArchiveName = $archiveName
        ExpectedVersion = $ReleaseTag.Substring(1)
    }
}

function Assert-ArchiveSha256([string]$ArchivePath, [pscustomobject]$Source) {
    if (-not $Source.PSObject.Properties['ChecksumsUrl'] -or [string]::IsNullOrWhiteSpace($Source.ChecksumsUrl)) {
        Write-Host '[AVISO] Verificação SHA-256 ignorada explicitamente para instalação via -SourceRef (-AllowUnverifiedSourceRef).' -ForegroundColor Yellow
        return
    }
    $sumsPath = Join-Path (Split-Path -Parent $ArchivePath) 'SHA256SUMS.txt'
    Write-Host 'Conferindo integridade SHA-256 da release oficial...' -ForegroundColor DarkYellow
    try {
        Invoke-WebRequest -Uri $Source.ChecksumsUrl -OutFile $sumsPath -UseBasicParsing
    } catch {
        Stop-Install "Não foi possível baixar SHA256SUMS.txt da release ($($Source.ChecksumsUrl)). Instalação interrompida por segurança."
    }
    $expectedHash = $null
    foreach ($line in (Get-Content -LiteralPath $sumsPath)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(?:\./)?(.+?)\s*$') {
            $hash = $Matches[1].ToLowerInvariant()
            $name = $Matches[2].Trim()
            if ($name -eq $Source.ArchiveName) {
                $expectedHash = $hash
                break
            }
        }
    }
    if (-not $expectedHash) {
        Stop-Install "O arquivo $($Source.ArchiveName) não consta em SHA256SUMS.txt. Instalação interrompida por segurança."
    }
    $actualHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        Stop-Install "SHA-256 não confere para $($Source.ArchiveName) (esperado: $expectedHash, obtido: $actualHash). Instalação interrompida."
    }
    Write-Host '[OK] SHA-256 verificado com sucesso.' -ForegroundColor Green
}

function Assert-DownloadedPackage([string]$SourceDirectory, [AllowNull()][string]$ExpectedVersion) {
    foreach ($relativePath in @('ATRIUM.bat', 'package.json', 'pnpm-lock.yaml', 'server.mjs', 'index.html', 'scripts\windows\atrium-bootstrap.ps1', 'scripts\windows\atrium-server.ps1')) {
        if (-not (Test-Path -LiteralPath (Join-Path $SourceDirectory $relativePath))) {
            Stop-Install "O pacote oficial está incompleto: $relativePath não foi encontrado."
        }
    }
    try {
        $package = Get-Content -LiteralPath (Join-Path $SourceDirectory 'package.json') -Raw | ConvertFrom-Json
    } catch {
        Stop-Install 'O package.json do pacote oficial é inválido.'
    }
    if (@('atrium', 'atrium-senda') -notcontains $package.name -or $package.version -notmatch '^\d+\.\d+\.\d+$') {
        Stop-Install 'O pacote baixado não foi reconhecido como uma distribuição do ATRIUM.'
    }
    if ($ExpectedVersion -and $package.version -ne $ExpectedVersion) {
        Stop-Install "A versão do pacote ($($package.version)) não corresponde à tag solicitada ($ExpectedVersion)."
    }
}

function New-AtriumShortcut([string]$ShortcutPath) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = Join-Path $ResolvedInstallDirectory 'ATRIUM.bat'
    $shortcut.WorkingDirectory = $ResolvedInstallDirectory
    $shortcut.Description = 'ATRIUM — Escritório Integrado'
    $shortcut.WindowStyle = 1
    $shortcut.IconLocation = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe,0"
    $shortcut.Save()
}

function Install-AtriumShortcuts {
    $desktopDirectory = [Environment]::GetFolderPath('Desktop')
    $startMenuDirectory = [Environment]::GetFolderPath('Programs')
    if ([string]::IsNullOrWhiteSpace($desktopDirectory) -or [string]::IsNullOrWhiteSpace($startMenuDirectory)) {
        Stop-Install 'O Windows não informou os diretórios da Área de Trabalho e do Menu Iniciar.'
    }
    New-AtriumShortcut (Join-Path $desktopDirectory 'ATRIUM.lnk')
    New-AtriumShortcut (Join-Path $startMenuDirectory 'ATRIUM.lnk')
    Write-Host '[OK] Atalhos ATRIUM criados na Área de Trabalho e no Menu Iniciar.' -ForegroundColor Green
    Write-Host '[INFO] Como o pacote não inclui um .ico oficial, os atalhos usam o ícone nativo do Windows PowerShell.' -ForegroundColor DarkGray
}

$source = Resolve-OfficialArchive
$installRoot = [System.IO.Path]::GetPathRoot($ResolvedInstallDirectory)
if ($ResolvedInstallDirectory.TrimEnd('\') -eq $installRoot.TrimEnd('\')) {
    Stop-Install 'O diretório de instalação não pode ser a raiz de uma unidade.'
}

if (Test-Path -LiteralPath $ResolvedInstallDirectory) {
    Write-Host "Já existe uma instalação em $ResolvedInstallDirectory." -ForegroundColor Yellow
    $confirmation = Read-Host 'Deseja atualizar somente os arquivos do aplicativo, preservando .env, .env.collector e data? [s/N]'
    if ($confirmation -notmatch '^[sS]$') { Stop-Install 'Atualização cancelada; nenhum arquivo foi alterado.' }
}

New-Item -ItemType Directory -Path $TemporaryDirectory -Force | Out-Null
try {
    $archivePath = Join-Path $TemporaryDirectory 'atrium.zip'
    Write-Host "Baixando ATRIUM ($($source.Label)) do repositório oficial..." -ForegroundColor DarkYellow
    Invoke-WebRequest -Uri $source.Url -OutFile $archivePath -UseBasicParsing
    if (-not (Test-Path -LiteralPath $archivePath) -or (Get-Item -LiteralPath $archivePath).Length -lt 1024) {
        Stop-Install 'O download do pacote oficial está vazio ou incompleto.'
    }
    Assert-ArchiveSha256 $archivePath $source
    Expand-Archive -LiteralPath $archivePath -DestinationPath $TemporaryDirectory -Force

    $sourceDirectory = Get-ChildItem -LiteralPath $TemporaryDirectory -Directory |
        Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'ATRIUM.bat') } |
        Select-Object -First 1
    if (-not $sourceDirectory) { Stop-Install 'O pacote baixado não contém uma distribuição válida do ATRIUM.' }
    Assert-DownloadedPackage $sourceDirectory.FullName $source.ExpectedVersion

    New-Item -ItemType Directory -Path $ResolvedInstallDirectory -Force | Out-Null
    $preservedEntries = @('.env', '.env.collector', 'data', 'node_modules')
    $managedCodeDirectories = @('assets', 'collector', 'css', 'desktop', 'docs', 'js', 'lib', 'packaging', 'scripts', 'specs', 'tests')
    foreach ($codeDir in $managedCodeDirectories) {
        $existingCodeDir = Join-Path $ResolvedInstallDirectory $codeDir
        if (Test-Path -LiteralPath $existingCodeDir) {
            Remove-Item -LiteralPath $existingCodeDir -Recurse -Force
        }
    }
    Get-ChildItem -LiteralPath $sourceDirectory.FullName -Force | ForEach-Object {
        if ($_.Name -in $preservedEntries) { return }
        Copy-Item -LiteralPath $_.FullName -Destination $ResolvedInstallDirectory -Recurse -Force
    }

    $bootstrap = Join-Path $ResolvedInstallDirectory 'scripts\windows\atrium-bootstrap.ps1'
    if (-not (Test-Path -LiteralPath $bootstrap)) { Stop-Install 'O inicializador do Windows não foi encontrado no pacote instalado.' }

    Write-Host 'Arquivos validados. Preparando dependências do ATRIUM...' -ForegroundColor Green
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $bootstrap -InstallOnly
    if ($LASTEXITCODE -ne 0) { Stop-Install "A preparação do ATRIUM falhou com o código $LASTEXITCODE." }

    Install-AtriumShortcuts

    Write-Host 'Iniciando o ATRIUM e aguardando o servidor ficar saudável...' -ForegroundColor DarkYellow
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $bootstrap
    if ($LASTEXITCODE -ne 0) { Stop-Install "O ATRIUM não iniciou corretamente (código $LASTEXITCODE)." }

    Write-Host ''
    Write-Host 'ATRIUM instalado com sucesso. O navegador foi aberto automaticamente.' -ForegroundColor Green
} finally {
    if (Test-Path -LiteralPath $TemporaryDirectory) {
        Remove-Item -LiteralPath $TemporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
}
