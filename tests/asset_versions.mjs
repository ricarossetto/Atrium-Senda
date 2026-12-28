import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkAssetVersions, findUnversionedLocalImports, REQUIRED_MANIFEST_ASSETS } from '../scripts/asset-version-manifest.mjs';

console.log('--- Iniciando Testes: Versões de asset (cache-busting do frontend) ---');

// O guardião existe porque um módulo alterado sem rebump do `?v=` continua sendo servido do
// cache do navegador depois do deploy — foi a causa real do botão novo "não aparecer" na tela.
const result = await checkAssetVersions({ write: false });

assert.ok(result.references >= 20, `esperava dezenas de referências versionadas, achei ${result.references}`);
assert.deepEqual(
  result.stale,
  [],
  `asset alterado sem rebump do ?v=: ${result.stale.map(item => `${item.asset} (?v=${item.version})`).join(', ')}`
);
assert.deepEqual(
  result.missing,
  [],
  `módulo da cadeia de entrada sem chave no manifesto: ${result.missing.join(', ')}`
);

const manifest = JSON.parse(await readFile(new URL('../asset-version-manifest.json', import.meta.url), 'utf8'));
assert.equal(manifest.version, 1, 'manifesto versionado');
const keys = Object.keys(manifest.assets);
assert.ok(keys.every(key => key.includes('|')), 'manifesto guarda asset|versão -> hash');
assert.ok(keys.some(key => key.startsWith('js/app/bootstrap.js|')), 'cadeia de entrada registrada');
assert.ok(keys.some(key => key.startsWith('js/views/ui-v2/shell.js|')), 'módulos de UI registrados');
assert.ok(keys.some(key => key.startsWith('css/views/ui-v2/publications.css|')), 'CSS de publicações registrado');
const COVERED_ENTRY_ASSETS = ['js/app/bootstrap.js', 'js/portal.js', 'js/core/environment-badge.js'];
assert.deepEqual(
  [...REQUIRED_MANIFEST_ASSETS].sort(),
  [...COVERED_ENTRY_ASSETS].sort(),
  'o guardião precisa cobrir bootstrap, portal e selo de ambiente'
);
for (const asset of COVERED_ENTRY_ASSETS) {
  assert.ok(keys.some(key => key.startsWith(`${asset}|`)), `${asset} precisa constar no manifesto de versões`);
}

const stable = await checkAssetVersions({ write: false });
assert.equal(stable.stale.length, 0, 'verificação é estável entre execuções');
assert.equal(stable.missing.length, 0, 'módulos cobertos seguem registrados entre execuções');

const unversioned = await findUnversionedLocalImports();
assert.deepEqual(
  unversioned,
  [],
  `import local sem ?v=: ${unversioned.map(item => `${item.source}:${item.line} (${item.spec})`).join(', ')}`
);

// Fixture sintética: o guardião precisa recusar a ausência de chave de módulo coberto,
// continuar aceitando asset novo como fresh e registrar o bump pelo --write.
const scriptSource = await readFile(new URL('../scripts/asset-version-manifest.mjs', import.meta.url), 'utf8');
const fixture = await mkdtemp(path.join(os.tmpdir(), 'senda-asset-manifest-'));
try {
  await mkdir(path.join(fixture, 'scripts'), { recursive: true });
  await mkdir(path.join(fixture, 'js/app'), { recursive: true });
  await mkdir(path.join(fixture, 'js/core'), { recursive: true });
  await writeFile(path.join(fixture, 'scripts/asset-version-manifest.mjs'), scriptSource);
  await writeFile(path.join(fixture, 'index.html'), '<script type="module" src="js/app/bootstrap.js?v=1.0.0"></script>\n');
  await writeFile(path.join(fixture, 'js/app/bootstrap.js'), "import '../portal.js?v=1.0.0';\nimport '../core/environment-badge.js?v=1.0.0';\n");
  await writeFile(path.join(fixture, 'js/portal.js'), 'export const portal = 1;\n');
  await writeFile(path.join(fixture, 'js/core/environment-badge.js'), 'export const badge = 1;\n');
  const manifestFile = path.join(fixture, 'asset-version-manifest.json');
  const runCli = (...args) => spawnSync(process.execPath, [path.join(fixture, 'scripts/asset-version-manifest.mjs'), ...args], { cwd: fixture, encoding: 'utf8' });

  let cli = runCli('--write');
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const complete = JSON.parse(await readFile(manifestFile, 'utf8'));

  for (const asset of COVERED_ENTRY_ASSETS) {
    const key = `${asset}|1.0.0`;
    assert.ok(complete.assets[key], `fixture: ${key} registrado pelo --write`);
    const without = { ...complete, assets: { ...complete.assets } };
    delete without.assets[key];
    await writeFile(manifestFile, `${JSON.stringify(without, null, 2)}\n`);
    cli = runCli();
    assert.equal(cli.status, 1, `sem ${key} a verificação deve falhar`);
    assert.ok(cli.stderr.includes(key), `falha deve apontar a chave ausente ${key}: ${cli.stderr}`);
    cli = runCli('--write');
    assert.equal(cli.status, 0, `--write deve registrar de novo ${key}: ${cli.stderr || cli.stdout}`);
  }

  await writeFile(path.join(fixture, 'js/extra.js'), 'export const extra = 1;\n');
  await writeFile(path.join(fixture, 'index.html'), '<script type="module" src="js/app/bootstrap.js?v=1.0.0"></script>\n<script type="module" src="js/extra.js?v=1.0.0"></script>\n');
  cli = runCli();
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.match(cli.stdout, /1 novas/, 'asset novo fora da cadeia de entrada segue aceito como fresh');
  cli = runCli('--write');
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  cli = runCli();
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.match(cli.stdout, /0 novas/, 'após --write o asset novo está registrado');

  await writeFile(path.join(fixture, 'index.html'), '<script type="module" src="js/app/bootstrap.js?v=1.0.1"></script>\n<script type="module" src="js/extra.js?v=1.0.0"></script>\n');
  await writeFile(path.join(fixture, 'js/app/bootstrap.js'), "import '../portal.js?v=1.0.1';\nimport '../core/environment-badge.js?v=1.0.1';\n");
  cli = runCli();
  assert.equal(cli.status, 1, 'bump da cadeia de entrada exige registrar as novas chaves');
  cli = runCli('--write');
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  cli = runCli();
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.match(cli.stdout, /0 novas/, 'após o --write do bump a verificação volta a passar');
} finally {
  await rm(fixture, { recursive: true, force: true });
}

console.log(`  OK: ${result.references} referências versionadas conferidas; nenhum asset mudou sem bump.`);
console.log(`  OK: ${unversioned.length} importações locais sem versão (esperado: 0).`);
console.log('\n[PASS] Cache-busting do frontend validado.');
