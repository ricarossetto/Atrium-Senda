import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (...parts) => readFile(path.join(ROOT, ...parts), 'utf8');

test('R29B-P1-01 & P3-02: desktop-release.yml exige inputs.tag validado, usa RELEASE_TAG e Node 24 em publish sem || true', async () => {
  const yml = await readRepoFile('.github', 'workflows', 'desktop-release.yml');

  // workflow_dispatch com inputs.tag obrigatório
  assert.match(yml, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+tag:\s*\n[\s\S]*?required:\s*true/);
  assert.match(yml, /RELEASE_TAG:\s*\$\{\{\s*github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.tag \|\| github\.ref_name\s*\}\}/);

  // Validação por regex ^v[0-9]+\.[0-9]+\.[0-9]+$ tanto em build quanto em publish
  const tagChecks = yml.match(/\[\[\s*"\$RELEASE_TAG"\s*=~\s*\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$\s*\]\]/g) || [];
  assert.equal(tagChecks.length, 2, 'build e publish devem validar RELEASE_TAG contra ^v[0-9]+\\.[0-9]+\\.[0-9]+$');

  // Checkout com ref resolvido em ambos os jobs
  const checkoutRefs = yml.match(/uses:\s*actions\/checkout@v4\s*\n\s+with:\s*\n\s+ref:\s*\$\{\{\s*env\.RELEASE_TAG\s*\}\}/g) || [];
  assert.equal(checkoutRefs.length, 2, 'build e publish devem fazer checkout em env.RELEASE_TAG');

  // tauri-action@v0 e gh release usam RELEASE_TAG (não github.ref_name direto)
  assert.match(yml, /tagName:\s*\$\{\{\s*env\.RELEASE_TAG\s*\}\}/);
  assert.match(yml, /releaseName:\s*ATRIUM Senda \$\{\{\s*env\.RELEASE_TAG\s*\}\}/);
  assert.match(yml, /tag_name:\s*\$\{\{\s*env\.RELEASE_TAG\s*\}\}/);
  assert.match(yml, /gh release download "\$RELEASE_TAG"/);
  assert.match(yml, /gh release upload "\$RELEASE_TAG" dist\/SHA256SUMS\.txt/);
  assert.equal(yml.includes('GITHUB_REF_NAME'), false, 'desktop-release.yml não deve mais usar GITHUB_REF_NAME diretamente');

  // Sem || true silencioso em sha256sum/shasum
  assert.equal(/sha256sum[\s\S]*?\|\|\s*true/.test(yml), false, 'sha256sum não pode mascarar erro com || true');
  assert.equal(/shasum[\s\S]*?\|\|\s*true/.test(yml), false, 'shasum não pode mascarar erro com || true');

  // Job publish configura Node.js 24 antes de chamar node scripts/generate-arch-pkgbuild.mjs
  const publishSection = yml.slice(yml.indexOf('\n  publish:'));
  assert.match(publishSection, /uses:\s*actions\/setup-node@v4\s*\n\s+with:\s*\n\s+node-version:\s*24/);
  assert.ok(
    publishSection.indexOf('actions/setup-node@v4') < publishSection.indexOf('node scripts/generate-arch-pkgbuild.mjs'),
    'setup-node 24 deve preceder scripts/generate-arch-pkgbuild.mjs no job publish'
  );
});

test('R29B-P1-02: desktop-macos.yml remove default v3.1.0, valida RELEASE_TAG e regenera SHA256SUMS.txt', async () => {
  const yml = await readRepoFile('.github', 'workflows', 'desktop-macos.yml');

  assert.equal(yml.includes('v3.1.0'), false, 'default obsoleto v3.1.0 deve ser removido');
  assert.match(yml, /inputs:\s*\n\s+tag:\s*\n[\s\S]*?required:\s*true/);
  assert.equal(/default:\s*v/.test(yml), false, 'inputs.tag não deve trazer default hardcoded');

  const tagChecks = yml.match(/\[\[\s*"\$RELEASE_TAG"\s*=~\s*\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$\s*\]\]/g) || [];
  assert.equal(tagChecks.length, 2, 'build e refresh-checksums devem validar RELEASE_TAG');

  assert.match(yml, /\n  refresh-checksums:\s*\n[\s\S]*?needs:\s*build/);
  assert.match(yml, /\n  refresh-checksums:[\s\S]*?permissions:\s*\n\s+contents:\s*write/);
  assert.match(yml, /gh release download "\$RELEASE_TAG" --repo "\$GITHUB_REPOSITORY" --dir release-assets/);
  assert.match(yml, /LC_ALL=C sort -k2 > SHA256SUMS\.txt/);
  assert.match(yml, /gh release upload "\$RELEASE_TAG" SHA256SUMS\.txt --repo "\$GITHUB_REPOSITORY" --clobber/);
});

test('R29B-P1-03 & P2-02: lib.rs trata aspas em .env, valida Base64 32 bytes, falha fechado e remove temp_dir de config_root', async () => {
  const src = await readRepoFile('desktop', 'src-tauri', 'src', 'lib.rs');

  // Aspas envolventes removidas em .env
  assert.match(src, /fn strip_env_quotes\(raw: &str\) -> &str/);
  assert.match(src, /strip_env_quotes\(value\)/);

  // Validação estrita Base64 32 bytes em is_valid_encryption_key
  assert.match(src, /fn is_valid_encryption_key\(value: &str\) -> bool[\s\S]*?is_ascii_alphanumeric\(\) \|\| matches!\(b, b'\+' \| b'\/'\)/);
  assert.match(src, /fn is_valid_encryption_key\(value: &str\) -> bool[\s\S]*?bytes\[42\]/);

  // Fail-closed quando AUTH_ENCRYPTION_KEY já existe não vazia mas inválida
  assert.match(
    src,
    /if let Some\(existing_key\) = values\.get\("AUTH_ENCRYPTION_KEY"\)\s*\{\s*if !is_valid_encryption_key\(existing_key\)\s*\{\s*return Err\(/
  );

  // config_root() retorna Result<PathBuf, String>, ignora env vazia, exige XDG_DATA_HOME absoluto e nunca usa temp_dir()
  const configRootBlock = src.slice(
    src.indexOf('fn config_root()'),
    src.indexOf('fn logs_dir()')
  );
  assert.match(configRootBlock, /fn config_root\(\) -> Result<PathBuf, String>/);
  assert.equal(configRootBlock.includes('temp_dir'), false, 'config_root não pode recorrer a temp_dir()');
  assert.match(configRootBlock, /non_empty_env_path\("XDG_DATA_HOME"\)\.filter\(\|path\| path\.is_absolute\(\)\)/);
  assert.match(configRootBlock, /non_empty_env_path\("APPDATA"\)/);
  assert.match(configRootBlock, /non_empty_env_path\("HOME"\)/);

  // tauri_plugin_shell não é inicializado em runtime
  assert.equal(src.includes('tauri_plugin_shell::init()'), false, 'plugin não utilizado não deve ser inicializado');
});

test('R29B-P2-03: process_guard.rs protege pid <= 1 / > i32::MAX e trata processo zumbi no Linux', async () => {
  const src = await readRepoFile('desktop', 'src-tauri', 'src', 'process_guard.rs');

  assert.match(src, /if pid <= 1 \|\| pid > i32::MAX as u32\s*\{\s*return;\s*\}/);
  assert.match(src, /fn is_linux_zombie\(pid: u32\) -> bool/);
  assert.match(src, /\/proc\/\{pid\}\/stat/);
  assert.match(src, /\.starts_with\('Z'\)/);
});

test('R29B-P2-04: packaging/linux/install.sh passa bash -n, usa --nogpgcheck, parsing seguro de SHA256SUMS, aarch64 e chmod _apt', async () => {
  const installShPath = path.join(ROOT, 'packaging', 'linux', 'install.sh');
  execFileSync('bash', ['-n', installShPath], { stdio: 'pipe' });

  const sh = await readRepoFile('packaging', 'linux', 'install.sh');
  assert.match(sh, /APPIMAGE_ARCH="amd64"/);
  assert.match(sh, /APPIMAGE_ARCH="aarch64"/);
  assert.match(sh, /appimage\) PATTERN="_\$\{APPIMAGE_ARCH\}\\\.AppImage\$"/);
  assert.match(sh, /run_sudo dnf install -y --nogpgcheck "\$FILE"/);
  assert.match(sh, /run_sudo yum install -y --nogpgcheck "\$FILE"/);
  assert.ok(
    sh.indexOf('SHA-256 confere.') < sh.indexOf('dnf install -y --nogpgcheck'),
    '--nogpgcheck só pode aparecer após conferência SHA-256'
  );
  assert.match(sh, /chmod a\+rx "\$TMP_DIR"/);
  assert.match(sh, /chmod a\+r "\$FILE"/);
  assert.ok(sh.includes('sub(/^[0-9a-fA-F]+[ \\t]+\\*?/, "", name)'), 'lookup_sha256 deve remover hash e * inicial preservando espaços no nome');
  assert.match(sh, /ICON_EXPECTED="\$\(lookup_sha256 "icon\.png"\)"/);

  // Valida dinamicamente o parsing awk com nome contendo espaços e prefixo '*'
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'senda-r29c-sums-'));
  try {
    const fakeHash = 'a'.repeat(64);
    const sumsFile = path.join(tmpDir, 'SHA256SUMS.txt');
    await writeFile(sumsFile, `${fakeHash} *ATRIUM 3.6.0 amd64.AppImage\n`, 'utf8');
    const parsed = execFileSync('awk', [
      '-v', 'f=ATRIUM 3.6.0 amd64.AppImage',
      '/^[0-9a-fA-F]{64}[ \\t]/ { hash = tolower($1); name = $0; sub(/^[0-9a-fA-F]+[ \\t]+\\*?/, "", name); if (name == f || name == "./" f) { print hash; exit } }',
      sumsFile
    ], { encoding: 'utf8' }).trim();
    assert.equal(parsed, fakeHash, 'parsing de SHA256SUMS.txt deve suportar nomes com espaços');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('R29B-P2-01 & P2-05: install.ps1 habilita TLS 1.2, protege -SourceRef, limpa upgrade e atrium-bootstrap.ps1 protege corepack', async () => {
  const ps1 = await readRepoFile('install.ps1');
  assert.match(ps1, /\[Net\.ServicePointManager\]::SecurityProtocol\s*=\s*\[Net\.ServicePointManager\]::SecurityProtocol\s*-bor\s*\[Net\.SecurityProtocolType\]::Tls12/);
  assert.match(ps1, /\[switch\]\$AllowUnverifiedSourceRef/);
  assert.match(ps1, /if\s*\(-not\s*\$AllowUnverifiedSourceRef\)\s*\{\s*Stop-Install/);
  assert.match(ps1, /\$preservedEntries\s*=\s*@\(\s*'\.env',\s*'\.env\.collector',\s*'data',\s*'node_modules'\s*\)/);
  assert.match(ps1, /\$managedCodeDirectories\s*=\s*@\(/);
  assert.match(ps1, /Remove-Item -LiteralPath \$existingCodeDir -Recurse -Force/);

  const bootstrap = await readRepoFile('scripts', 'windows', 'atrium-bootstrap.ps1');
  assert.match(bootstrap, /function Get-CorepackPnpmVersion/);
  assert.match(bootstrap, /\$ErrorActionPreference\s*=\s*'Continue'[\s\S]*?corepack pnpm --version[\s\S]*?finally[\s\S]*?\$ErrorActionPreference\s*=\s*\$previousPreference/);
});

test('R29B-P3-01 (README) & P3-02 (ci*.yml): desktop/README.md atualizado e ci*.yml com permissions read sem setup-node duplicado', async () => {
  const readme = await readRepoFile('desktop', 'README.md');
  const { version } = JSON.parse(await readRepoFile('package.json'));
  assert.equal(readme.includes('Windows-only'), false, 'desktop/README.md não deve mais dizer Windows-only');
  assert.equal(readme.includes('3.0.2'), false, 'desktop/README.md não deve mais referenciar 3.0.2');
  assert.ok(readme.includes(version), `desktop/README.md deve acompanhar a versão ${version} do pacote`);
  assert.match(readme, /Linux/);
  assert.match(readme, /macOS/);

  // Garante que as licenças de Cargo.toml e PKGBUILD não foram alteradas
  const cargoToml = await readRepoFile('desktop', 'src-tauri', 'Cargo.toml');
  assert.match(cargoToml, /^license\s*=\s*"MIT"$/m);
  const pkgbuild = await readRepoFile('packaging', 'arch', 'PKGBUILD');
  assert.match(pkgbuild, /^license=\('MIT'\)$/m);

  // Workflows ci*.yml com permissions: contents: read e sem setup-node duplicado por job
  const expectedSetupNodeCounts = {
    'ci.yml': 3,
    'ci-fast.yml': 1,
    'ci-judicial.yml': 1,
    'ci-ui.yml': 2
  };
  for (const [file, expectedCount] of Object.entries(expectedSetupNodeCounts)) {
    const content = await readRepoFile('.github', 'workflows', file);
    assert.match(content, /^permissions:\s*\n  contents:\s*read$/m, `${file} deve declarar permissions: contents: read`);
    const matches = content.match(/uses:\s*actions\/setup-node@v4/g) || [];
    assert.equal(matches.length, expectedCount, `${file} deve ter exatamente ${expectedCount} chamada(s) a actions/setup-node@v4 (1 por job)`);
  }
});
