/**
 * Ambiente comum do servidor e dos scripts de manutenção: leitura do `.env`, escolha do
 * diretório de dados e localização dos escritórios sem gravar nada em disco.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const WORKSPACE_ID_PATTERN = /^ws-(?:default|[0-9a-f]{8}-[0-9a-f-]{27,})$/i;
const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

export function parseEnv(source) {
  const parsed = {};
  for (const rawLine of String(source).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    parsed[line.slice(0, separator).trim()] = line.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return parsed;
}

/** Carrega o arquivo sem sobrepor variáveis já definidas no processo. */
export async function loadEnvFile(file, env = process.env) {
  if (!existsSync(file)) return;
  for (const [key, value] of Object.entries(parseEnv(await readFile(file, 'utf8')))) if (!(key in env)) env[key] = value;
}

/** Fonte única da precedência do diretório de dados, usada também pelo servidor. */
export function resolveDataDirectory(root, env = process.env) {
  return path.resolve(env.JURISFLOW_DATA_DIR || env.KELLER_DATA_DIR || env.ATRIUM_DATA_DIR || path.join(root, 'data'));
}

/** Carrega o ambiente na mesma ordem do servidor e só então resolve o diretório de dados. */
export async function prepareCliEnvironment(root, { envFile = '', env = process.env } = {}) {
  const resolvedEnvFile = path.resolve(envFile || env.ATRIUM_ENV_FILE || path.join(root, '.env'));
  if (envFile && !existsSync(resolvedEnvFile)) throw new Error(`Arquivo de ambiente não encontrado: ${resolvedEnvFile}`);
  await loadEnvFile(resolvedEnvFile, env);
  if (String(env.KELLER_SKIP_COLLECTOR_ENV).toLowerCase() !== 'true') await loadEnvFile(path.join(root, '.env.collector'), env);
  return { envFile: resolvedEnvFile, dataDirectory: resolveDataDirectory(root, env) };
}

/** Lê `security.json` sem inicializar o gerenciador de contas, que criaria ou regravaria o arquivo. */
export async function readSecurityDocument(dataDirectory) {
  const file = path.join(dataDirectory, 'security.json');
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (cause) {
    throw new Error('O arquivo de contas (security.json) não pôde ser lido. Nada foi alterado.', { cause });
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

/**
 * Escritórios da instalação: o padrão fica na raiz do diretório de dados e os demais em
 * `workspaces/<id>`. Catálogo antigo em `tenants/<id>` também é reconhecido. Só leitura.
 */
export async function listOfficeDirectories(dataDirectory) {
  const offices = [];
  const securityDocument = await readSecurityDocument(dataDirectory);
  const defaultId = String(securityDocument?.defaultWorkspaceId || 'ws-default');
  if (securityDocument || existsSync(path.join(dataDirectory, 'app-state.json'))) {
    const records = (Array.isArray(securityDocument?.workspaces) ? securityDocument.workspaces : []).filter(item => item && typeof item.id === 'string');
    if (!records.some(item => item.id === defaultId)) records.unshift({ id: defaultId });
    for (const record of records) {
      if (record.id !== defaultId && !WORKSPACE_ID_PATTERN.test(record.id)) continue;
      offices.push({
        id: record.id,
        slug: record.id,
        name: String(record.name || ''),
        directory: record.id === defaultId ? dataDirectory : path.join(dataDirectory, 'workspaces', record.id)
      });
    }
  }
  const catalogFile = path.join(dataDirectory, 'system', 'tenants.json');
  if (existsSync(catalogFile)) {
    const catalog = JSON.parse(await readFile(catalogFile, 'utf8'));
    for (const tenant of Array.isArray(catalog) ? catalog : []) {
      const id = String(tenant?.id || '');
      if (!TENANT_ID_PATTERN.test(id)) continue;
      offices.push({ id, slug: String(tenant.slug || id), name: String(tenant.name || ''), directory: path.join(dataDirectory, 'tenants', id) });
    }
  }
  return offices;
}
