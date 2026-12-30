#!/usr/bin/env node
/**
 * ATRIUM State Doctor — diagnóstico e manutenção do estado pela linha de comando.
 *
 * Uso:
 *   node scripts/state-doctor.mjs status        — mostra versões, totais, backups e quarentena (só leitura)
 *   node scripts/state-doctor.mjs validate      — confere o estado e aponta o registro com problema (só leitura)
 *   node scripts/state-doctor.mjs backup        — gera cópia cifrada, restaurável em Configurações
 *   node scripts/state-doctor.mjs migrate       — aplica migrações pendentes, com cópia prévia
 *   node scripts/state-doctor.mjs list-profiles — lista perfis de sessão judicial em disco (só leitura)
 */
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCliEnvironment, readSecurityDocument } from '../lib/core/cli-environment.mjs';
import { assertInstanceNotRunning } from '../lib/core/instance-lock.mjs';
import { ensurePrivateDir, writeFileAtomicDurable } from '../lib/core/private-fs.mjs';
import { summarizeNormalization } from '../lib/legacy-state-normalizer.mjs';
import { contar } from '../lib/plural.mjs';
import { SecurityManager } from '../lib/security.mjs';
import { ENCRYPTED_BACKUP_FORMAT, writeIsolatedRecords } from '../lib/state-backup.mjs';
import { readStateFile, writeStateBackup, writeStateFile } from '../lib/state-file.mjs';
import { CURRENT_SCHEMA_VERSION, resolveStrictSchemaVersion, runStateMigrations, validateAppState } from '../lib/state-migrations.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version: APP_VERSION } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
const { dataDirectory: DATA_DIR } = await prepareCliEnvironment(ROOT);
const APP_STATE_FILE = path.join(DATA_DIR, 'app-state.json');
const MIGRATIONS_DIR = path.join(DATA_DIR, 'migrations', 'pre-migration');
const RECOVERY_DIR = path.join(DATA_DIR, 'recovery');

/** Só cifra e decifra. `init()` nunca é chamado: criaria ou regravaria security.json. */
function openCipher() {
  if (!process.env.AUTH_ENCRYPTION_KEY) throw new Error('AUTH_ENCRYPTION_KEY ausente. Informe o .env da instalação em ATRIUM_ENV_FILE.');
  return new SecurityManager({
    dataDirectory: DATA_DIR,
    sessionSecret: process.env.AUTH_SESSION_SECRET || randomBytes(48).toString('base64url'),
    encryptionKey: process.env.AUTH_ENCRYPTION_KEY,
    secureCookies: false
  });
}

function title(text) {
  console.log(`\nATRIUM STATE DOCTOR — ${text}\n`);
  console.log('─'.repeat(60));
}

const ok = message => console.log(`[OK] ${message}`);
const warn = message => console.log(`[AVISO] ${message}`);
function fail(message) {
  console.log(`[ERRO] ${message}`);
  process.exitCode = 1;
}

const schemaOf = state => resolveStrictSchemaVersion(state);

function invalidSchemaMessage(state) {
  const raw = Object.prototype.hasOwnProperty.call(state || {}, 'schemaVersion') && state.schemaVersion !== undefined
    ? state.schemaVersion
    : state?.version;
  return `Versão de schema inválida no estado: ${JSON.stringify(raw)}.`;
}

async function countFiles(directory, extension) {
  if (!existsSync(directory)) return 0;
  return (await readdir(directory).catch(() => [])).filter(name => name.endsWith(extension)).length;
}

/** Simula a abertura do servidor, sem gravar, para dizer o que seria ajustado. */
function previewOpening(state) {
  try {
    const { adjustments, isolatedRecords } = runStateMigrations(state, APP_VERSION);
    if (isolatedRecords.length) warn(`${contar(isolatedRecords.length, 'registro sem conserto seria separado', 'registros sem conserto seriam separados')} em recovery/.`);
    if (adjustments.length) warn(`Ao abrir, o ATRIUM ajustaria ${contar(adjustments.length, 'ponto', 'pontos')}: ${summarizeNormalization({ adjustments, isolatedRecords }, 50)}.`);
    else console.log('Ao abrir, nenhum registro precisaria de ajuste.');
  } catch (error) {
    fail(`A abertura deste estado falharia: ${error.message}`);
  }
}

async function cmdStatus() {
  title('STATUS');
  console.log(`Arquivo de estado:    ${existsSync(APP_STATE_FILE) ? 'presente' : 'não encontrado'}`);
  console.log(`Diretório de dados:   ${DATA_DIR}`);
  console.log(`Schema esperado:      v${CURRENT_SCHEMA_VERSION}`);
  if (!existsSync(APP_STATE_FILE)) {
    console.log('\nNenhum estado gravado. O servidor iniciará como instalação nova.');
    return;
  }

  const info = await stat(APP_STATE_FILE);
  console.log(`Tamanho:              ${(info.size / 1024).toFixed(1)} KB`);
  console.log(`Última modificação:   ${info.mtime.toISOString()}`);
  try {
    const { envelope, state } = await readStateFile(APP_STATE_FILE, openCipher());
    const found = schemaOf(state);
    console.log(`Schema do envelope:   ${envelope.schemaVersion || '(não declarado)'}`);
    console.log(`Revisão:              ${envelope.revision || envelope.updatedAt || '?'}`);
    console.log(`Schema interno:       ${Number.isInteger(found) && found >= 0 ? `v${found}` : 'inválido'}`);
    console.log(`Versão dos dados:     ${state.dataVersion || '?'}`);
    console.log(`Versão do ATRIUM:     ${state.appVersion || '?'}`);
    console.log(`Última migração:      ${state.migratedAt || 'nunca'}`);
    console.log(`Migrações no registro: ${Array.isArray(state.migrationHistory) ? state.migrationHistory.length : 0}`);
    console.log('\nRegistros:');
    for (const name of ['processes', 'contacts', 'tasks', 'intimations', 'agenda', 'audit', 'terms', 'sources']) {
      console.log(`  ${name.padEnd(16)} ${Array.isArray(state[name]) ? state[name].length : 0}`);
    }
    console.log('');
    if (!Number.isInteger(found) || found < 0) {
      fail(invalidSchemaMessage(state));
    } else if (found < CURRENT_SCHEMA_VERSION) {
      warn(`Migração pendente: v${found} para v${CURRENT_SCHEMA_VERSION}. O servidor a aplica ao abrir, com cópia prévia.`);
    } else if (found > CURRENT_SCHEMA_VERSION) {
      fail(`O estado é da versão v${found}, mais nova que v${CURRENT_SCHEMA_VERSION}. Atualize o ATRIUM.`);
    } else {
      ok(`Schema atual (v${CURRENT_SCHEMA_VERSION}), sem migrações pendentes.`);
    }
  } catch (error) {
    fail(error.message);
  }
  console.log(`Cópias pré-migração:  ${await countFiles(MIGRATIONS_DIR, '.atrium-backup')}`);
  console.log(`Arquivos em recovery: ${await countFiles(RECOVERY_DIR, '.json')}`);
}

async function cmdValidate() {
  title('VALIDATE');
  const stored = await readStateFile(APP_STATE_FILE, openCipher());
  if (!stored) return fail('Arquivo de estado não encontrado. Nada a validar.');
  const found = schemaOf(stored.state);
  if (!Number.isInteger(found) || found < 0) return fail(invalidSchemaMessage(stored.state));
  if (found > CURRENT_SCHEMA_VERSION) return fail(`O estado é da versão v${found}, mais nova que v${CURRENT_SCHEMA_VERSION}. Atualize o ATRIUM.`);
  try {
    validateAppState(stored.state, null);
    ok(`Estado válido — schema v${found}.`);
    if (found < CURRENT_SCHEMA_VERSION) {
      warn(`Schema anterior ao atual (v${CURRENT_SCHEMA_VERSION}). Execute "migrate" ou abra o ATRIUM.`);
      previewOpening(stored.state);
    }
  } catch (error) {
    fail(`Estado fora das regras: ${error.message}`);
    previewOpening(stored.state);
  }
}

async function cmdBackup() {
  title('BACKUP');
  const security = openCipher();
  const stored = await readStateFile(APP_STATE_FILE, security);
  if (!stored) return fail('Nenhum estado para copiar.');
  const accounts = await readSecurityDocument(DATA_DIR);
  await ensurePrivateDir(MIGRATIONS_DIR, { ancestors: [DATA_DIR, path.dirname(MIGRATIONS_DIR)] });
  const target = await writeStateBackup(MIGRATIONS_DIR, 'manual-backup', stored.state, {
    security,
    appVersion: APP_VERSION,
    workspaceId: accounts?.defaultWorkspaceId || 'ws-default',
    createdBy: 'state-doctor',
    purpose: 'manual-cli-backup',
    sourceRevision: stored.envelope.revision
  });
  ok(`Cópia criada (formato ${ENCRYPTED_BACKUP_FORMAT}): ${target}`);
}

async function cmdMigrate() {
  title('MIGRATE');
  assertInstanceNotRunning(DATA_DIR, 'Migração CLI de estado');
  const security = openCipher();
  const stored = await readStateFile(APP_STATE_FILE, security);
  if (!stored) return fail('Nenhum estado para migrar.');
  const found = schemaOf(stored.state);
  if (!Number.isInteger(found) || found < 0) return fail(invalidSchemaMessage(stored.state));
  if (found === CURRENT_SCHEMA_VERSION && isValid(stored.state)) return ok(`Já na versão atual (v${found}). Sem migrações pendentes.`);

  const result = runStateMigrations(stored.state, APP_VERSION);
  await ensurePrivateDir(MIGRATIONS_DIR, { ancestors: [DATA_DIR, path.dirname(MIGRATIONS_DIR)] });
  const backupFile = path.join(MIGRATIONS_DIR, `pre-migration-${new Date().toISOString().replace(/[:.]/g, '-')}.atrium-backup`);
  await writeFileAtomicDurable(backupFile, JSON.stringify(stored.envelope, null, 2));
  ok(`Cópia pré-migração: ${path.basename(backupFile)}`);

  const isolatedFile = await writeIsolatedRecords(result.isolatedRecords, { security, directory: RECOVERY_DIR, appVersion: APP_VERSION });
  await writeStateFile(APP_STATE_FILE, result.state, { security, appVersion: APP_VERSION });
  ok(`Estado gravado na versão v${CURRENT_SCHEMA_VERSION}. Migrações aplicadas: ${result.migrationsApplied.join(', ') || 'nenhuma'}.`);
  if (result.adjustments.length) warn(`${contar(result.adjustments.length, 'ajuste', 'ajustes')} em registros antigos: ${summarizeNormalization(result, 50)}.`);
  if (isolatedFile) warn(`${contar(result.isolatedRecords.length, 'registro sem conserto separado', 'registros sem conserto separados')} em ${isolatedFile}.`);
}

function isValid(state) {
  try {
    validateAppState(state, CURRENT_SCHEMA_VERSION);
    return true;
  } catch {
    return false;
  }
}

async function cmdListProfiles() {
  title('LIST PROFILES');
  const profilesDir = path.join(DATA_DIR, 'browser-profiles');
  if (!existsSync(profilesDir)) {
    console.log('Nenhum perfil de tribunal encontrado.');
    return;
  }
  let count = 0;
  for (const user of await readdir(profilesDir, { withFileTypes: true })) {
    if (!user.isDirectory()) continue;
    for (const portal of await readdir(path.join(profilesDir, user.name), { withFileTypes: true })) {
      if (!portal.isDirectory()) continue;
      const info = await stat(path.join(profilesDir, user.name, portal.name)).catch(() => null);
      console.log(`  ${user.name} / ${portal.name} — modificado: ${info ? info.mtime.toISOString() : '(sem informação)'}`);
      count += 1;
    }
  }
  console.log(`\nTotal: ${contar(count, 'perfil', 'perfis')} de tribunal.`);
}

const commands = { status: cmdStatus, validate: cmdValidate, backup: cmdBackup, migrate: cmdMigrate, 'list-profiles': cmdListProfiles };
const command = process.argv[2] || 'status';
if (!Object.hasOwn(commands, command)) {
  fail(`Comando desconhecido: ${command}`);
  console.log(`Uso: node scripts/state-doctor.mjs [${Object.keys(commands).join('|')}]`);
} else {
  await commands[command]().catch(error => fail(error.message));
}
