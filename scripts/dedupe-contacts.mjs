// ATRIUM — deduplicação de contatos (offline, por workspace).
//
// Uso (no servidor, com o serviço PARADO):
//   node scripts/dedupe-contacts.mjs [--data-dir <diretório>] [--env-file <arquivo>] [--tenant <id|slug>] [--execute] [--json]
//
// Sem --execute: somente diagnóstico (dry-run), sem tocar em nada.
// Com --execute: backup automático do workspace (cp -a), fusão dos grupos
// automáticos, religação de referências, auditoria e salvamento com revisão.
//
// Regra de segurança: funde automaticamente só grupos com documento ou
// externalId compartilhado, ou mesmo nome + canal/vínculo compartilhado
// (processo, telefone ou e-mail). Homônimos sem vínculo vão para revisão
// humana e NÃO são tocados.

import { cpSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { contactGroupKey, mergeDuplicateGroup, normalizeContactDocument, normalizeContactName, pickKeeperIndex, rewireContactReferences } from '../js/core/contact-identity.js';
import { listOfficeDirectories, prepareCliEnvironment } from '../lib/core/cli-environment.mjs';
import { assertInstanceNotRunning } from '../lib/core/instance-lock.mjs';
import { ensurePrivateDirSync } from '../lib/core/private-fs.mjs';
import { contar } from '../lib/plural.mjs';
import { SecurityManager } from '../lib/security.mjs';
import { writeIsolatedRecords } from '../lib/state-backup.mjs';
import { readStateFile, writeStateFile } from '../lib/state-file.mjs';
import { runStateMigrations } from '../lib/state-migrations.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version: APP_VERSION } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function valueOf(argv, index, flag) {
  const value = argv[index];
  if (!value || value.startsWith('--')) throw new Error(`Informe um valor para ${flag}.`);
  return value;
}

function parseArgs(argv) {
  const args = { dataDir: null, envFile: null, tenants: [], execute: false, json: false };
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--execute') args.execute = true;
    else if (flag === '--json') args.json = true;
    else if (flag === '--data-dir') args.dataDir = valueOf(argv, ++i, flag);
    else if (flag === '--env-file') args.envFile = valueOf(argv, ++i, flag);
    else if (flag === '--tenant') args.tenants.push(valueOf(argv, ++i, flag));
    else throw new Error(`Flag desconhecida: ${flag}`);
  }
  return args;
}

function channelSet(record) {
  const channels = new Set();
  for (const value of [...(record?.relatedProcessNumbers || [])]) {
    const digits = String(value || '').replace(/\D/g, '');
    if (digits) channels.add(`proc:${digits}`);
  }
  for (const value of [record?.mobile, record?.phone, record?.email]) {
    const normalized = normalizeContactName(value);
    if (normalized) channels.add(`chan:${normalized}`);
  }
  return channels;
}

// Plano puro (sem I/O): agrupa e classifica. Testável sem servidor.
export function planWorkspace(state) {
  const contacts = Array.isArray(state?.contacts) ? state.contacts : [];
  const byKey = new Map();
  contacts.forEach((record, index) => {
    if (!record || typeof record !== 'object') return;
    const key = contactGroupKey(record);
    if (!key) return;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(index);
  });
  const autoGroups = [];
  const reviewGroups = [];
  for (const [key, indexes] of byKey) {
    if (indexes.length < 2) continue;
    const members = indexes.map(i => contacts[i]);
    const docs = new Set(members.map(m => normalizeContactDocument(m?.document || m?.cpf || m?.cnpj)).filter(Boolean));
    const exts = new Set(members.map(m => String(m?.externalId || '').trim()).filter(Boolean));
    const sample = members.slice(0, 2).map(m => String(m?.name || '').slice(0, 80));
    if (docs.size === 1 || exts.size === 1) {
      autoGroups.push({ key, size: indexes.length, sample, basis: docs.size === 1 ? 'documento' : 'externalId' });
      continue;
    }
    const baseKey = key.includes('|') ? key.slice(key.indexOf('|') + 1) : key;
    if (baseKey.startsWith('name:')) {
      const channels = members.map(channelSet);
      const shared = channels.slice(1).every(set => [...set].some(channel => channels[0].has(channel)));
      const anyChannel = channels.some(set => set.size > 0);
      if (anyChannel && shared) {
        autoGroups.push({ key, size: indexes.length, sample, basis: 'nome+vínculo' });
        continue;
      }
    }
    reviewGroups.push({ key, size: indexes.length, sample });
  }
  const loserIdSet = new Set();
  for (const group of autoGroups) {
    const indexes = byKey.get(group.key);
    const keeperIndex = pickKeeperIndex(contacts, indexes);
    group.keeperId = String(contacts[keeperIndex]?.id || '');
    group.removedIds = indexes.filter(i => i !== keeperIndex).map(i => String(contacts[i]?.id || '')).filter(Boolean);
    for (const id of group.removedIds) loserIdSet.add(id);
  }
  let refsToMove = 0;
  if (loserIdSet.size) {
    const has = value => value !== '' && loserIdSet.has(String(value || ''));
    for (const process of state?.processes || []) if (process && has(process.contactId)) refsToMove++;
    for (const collection of [state?.tasks, state?.agenda, state?.events, state?.intimations, state?.financialEntries, state?.leads, state?.officeExpenses]) {
      for (const record of collection || []) {
        if (!record) continue;
        if (has(record.contactId)) refsToMove++;
        if (has(record.clientContactId)) refsToMove++;
      }
    }
    for (const rule of state?.officeImportRules || []) {
      if (rule && typeof rule.linkId === 'string' && rule.linkId.startsWith('contact:') && has(rule.linkId.slice('contact:'.length))) {
        refsToMove++;
      }
    }
    for (const document of state?.documents || []) {
      if (!document) continue;
      if (document.ownerType === 'contact' && has(document.ownerId)) refsToMove++;
      if (has(document.contactId)) refsToMove++;
    }
  }
  return {
    total: contacts.length,
    autoGroups,
    reviewGroups,
    autoRemoveCount: autoGroups.reduce((sum, group) => sum + group.removedIds.length, 0),
    reviewCount: reviewGroups.reduce((sum, group) => sum + group.size, 0),
    refsToMove
  };
}

// Aplica o plano (muta o estado em memória). Devolve resumo aplicado.
export function applyPlan(state, plan) {
  let removed = 0;
  let moved = 0;
  let keepers = 0;
  for (const group of plan.autoGroups) {
    const indexes = [];
    (state.contacts || []).forEach((record, index) => {
      if (String(record?.id || '') === group.keeperId || group.removedIds.includes(String(record?.id || ''))) indexes.push(index);
    });
    if (indexes.length < 2) continue;
    const { keeper, removedIds } = mergeDuplicateGroup(state.contacts, indexes);
    const doomed = new Set(removedIds.map(String));
    state.contacts = (state.contacts || []).filter(record => !doomed.has(String(record?.id || '')));
    const at = (state.contacts || []).findIndex(record => String(record?.id) === String(keeper.id));
    if (at >= 0) state.contacts[at] = keeper;
    else state.contacts.unshift(keeper);
    moved += rewireContactReferences(state, String(keeper.id), removedIds);
    removed += removedIds.length;
    keepers++;
  }
  state.contacts = Array.isArray(state.contacts) ? state.contacts : [];
  return { removed, moved, keepers };
}

async function main() {
  const args = parseArgs(process.argv);
  const environment = await prepareCliEnvironment(ROOT, { envFile: args.envFile || '' });
  if (!process.env.AUTH_ENCRYPTION_KEY) throw new Error('AUTH_ENCRYPTION_KEY ausente: informe --env-file com o .env do servidor.');
  const dataDir = args.dataDir ? path.resolve(args.dataDir) : environment.dataDirectory;
  if (args.execute) assertInstanceNotRunning(dataDir, 'Deduplicação de contatos');

  let offices = await listOfficeDirectories(dataDir);
  if (args.tenants.length) {
    const wanted = new Set(args.tenants.map(String));
    offices = offices.filter(office => wanted.has(office.id) || wanted.has(office.slug));
  }
  if (!offices.length) throw new Error(args.tenants.length ? 'Nenhum escritório corresponde ao filtro.' : `Nenhum escritório encontrado em ${dataDir}.`);

  // Só cifra e decifra. `init()` criaria ou regravaria security.json, inclusive no diagnóstico.
  const security = new SecurityManager({
    dataDirectory: dataDir,
    sessionSecret: process.env.AUTH_SESSION_SECRET || randomBytes(48).toString('base64url'),
    encryptionKey: process.env.AUTH_ENCRYPTION_KEY
  });
  const report = { mode: args.execute ? 'execute' : 'dry-run', tenants: [] };
  for (const office of offices) {
    const file = path.join(office.directory, 'app-state.json');
    const stored = await readStateFile(file, security);
    if (!stored) {
      report.tenants.push({ id: office.id, slug: office.slug, skipped: 'sem app-state.json' });
      continue;
    }
    const migration = runStateMigrations(stored.state, APP_VERSION);
    const { state } = migration;
    const plan = planWorkspace(state);
    const entry = { id: office.id, slug: office.slug, total: plan.total, autoGroups: plan.autoGroups.length, autoRemoveCount: plan.autoRemoveCount, reviewGroups: plan.reviewGroups.length, reviewCount: plan.reviewCount, refsToMove: plan.refsToMove, backup: null, applied: null };
    if (!args.json) {
      console.log(`\n== ${office.slug}: ${plan.total} contatos ==`);
      console.log(`Automáticos: ${plan.autoGroups.length} grupos, ${plan.autoRemoveCount} registros, ${plan.refsToMove} referências.`);
      for (const group of plan.autoGroups.slice(0, 20)) {
        console.log(`  - [${group.basis}] ${group.size}x <- ${group.sample.join(' | ')}`);
      }
      if (plan.autoGroups.length > 20) console.log(`  ... e mais ${plan.autoGroups.length - 20} grupos.`);
      console.log(`Revisão humana: ${plan.reviewGroups.length} grupos, ${plan.reviewCount} registros.`);
    }
    if (args.execute && plan.autoRemoveCount > 0) {
      const backupsRoot = path.join(dataDir, 'backups');
      const backupDir = path.join(backupsRoot, `dedupe-${Date.now()}`);
      ensurePrivateDirSync(backupDir, { ancestors: [dataDir, backupsRoot] });
      const backupTarget = path.join(backupDir, office.id);
      copyOfficeDirectory(office.directory, backupTarget, dataDir);
      entry.backup = backupTarget;
      const applied = applyPlan(state, plan);
      state.audit = Array.isArray(state.audit) ? state.audit : [];
      state.audit.unshift({
        id: `aud-dedupe-${Date.now()}-${randomBytes(4).toString('hex')}`,
        at: new Date().toISOString(),
        action: 'Deduplicação de contatos',
        detail: `${contar(applied.removed, 'duplicado fundido', 'duplicados fundidos')} em ${contar(applied.keepers, 'registro', 'registros')}; ${contar(applied.moved, 'referência religada', 'referências religadas')}.`,
        actor: 'Sistema'
      });
      assertInstanceNotRunning(dataDir, 'Deduplicação de contatos');
      await writeIsolatedRecords(migration.isolatedRecords, { security, directory: path.join(office.directory, 'recovery'), appVersion: APP_VERSION });
      const { revision } = await writeStateFile(file, state, { security, appVersion: APP_VERSION });
      entry.applied = { ...applied, revision };
      if (!args.json) console.log(`Aplicado: ${applied.removed} removidos, ${applied.moved} religados. Backup: ${entry.backup}. Revisão: ${revision}.`);
    }
    report.tenants.push(entry);
  }
  if (args.json) console.log(JSON.stringify(report, null, 2));
  if (report.tenants.every(entry => entry.skipped)) throw new Error('Nenhum escritório com dados foi encontrado; nada foi analisado.');
  if (!args.execute && !args.json) console.log('\nDry-run: nada foi alterado. Rode com --execute para aplicar (com backup automático).');
}

// O escritório padrão mora na raiz do diretório de dados: as cópias e os outros escritórios
// ficam de fora para a cópia não conter a si mesma nem misturar dados.
function copyOfficeDirectory(source, target, dataDir) {
  const skipped = source === dataDir ? new Set(['backups', 'workspaces', 'tenants', 'system'].map(name => path.join(dataDir, name))) : new Set();
  ensurePrivateDirSync(target);
  for (const name of readdirSync(source)) {
    const from = path.join(source, name);
    if (!skipped.has(from)) cpSync(from, path.join(target, name), { recursive: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  main().catch(error => { console.error(`Falha: ${error.message}`); process.exit(1); });
}
