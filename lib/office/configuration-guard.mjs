import { protectTaskDefinitions } from '../tasks/task-catalog-guard.mjs';

/**
 * Guarda de `configuration` no envio do navegador (`POST /api/state`).
 *
 * O envio leva o estado inteiro, então cada seção é conferida contra a versão oficial:
 * - administração do escritório (`office.manage`, `settings.manage`): todas as seções;
 * - `integrations.manage`: somente a seção `integrations`;
 * - demais pessoas: incluir modelo de tarefa em `taskDefinitions` (`protectTaskDefinitions`);
 * - secretaria: nenhuma, como nas outras coleções preservadas para esse papel.
 *
 * Seção que a pessoa não administra mantém a versão oficial, inclusive quando o envio a omite
 * ou inventa outra. As recusas saem em `refused`, para a tela avisar e a auditoria não narrar
 * uma alteração que não aconteceu.
 */
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Diferença criada pelo próprio navegador ao completar o estado (`Store.ensureShape`): seção
 * ausente preenchida e integração de fábrica nova acrescentada ao fim. Não é gravada nem é
 * recusa a informar.
 */
function isClientSeed(section, official, submitted, defaults) {
  const factory = Array.isArray(defaults?.[section]) ? defaults[section] : [];
  if (official === undefined) return same(submitted, []) || same(submitted, factory);
  if (section !== 'integrations' || !Array.isArray(official) || !Array.isArray(submitted)) return false;
  if (!official.every((item, index) => same(item, submitted[index]))) return false;
  return submitted.slice(official.length).every(item => factory.some(entry => same(entry, item)));
}

export function protectConfiguration(official, submitted, {
  canManageAll = false,
  canManageIntegrations = false,
  canAddTaskModels = false,
  defaults = {}
} = {}) {
  const current = isPlainObject(official) ? official : {};
  if (!isPlainObject(submitted)) return { configuration: structuredClone(current), refused: [] };
  if (canManageAll) return { configuration: submitted, refused: [] };

  const configuration = structuredClone(current);
  const refused = [];
  for (const section of new Set([...Object.keys(current), ...Object.keys(submitted)])) {
    const officialSection = Object.hasOwn(current, section) ? current[section] : undefined;
    const submittedSection = Object.hasOwn(submitted, section) ? submitted[section] : undefined;
    if (section === 'taskDefinitions' && canAddTaskModels) {
      const guarded = protectTaskDefinitions(officialSection, submittedSection, { seed: defaults.taskDefinitions });
      configuration.taskDefinitions = guarded.taskDefinitions;
      if (guarded.reverted) refused.push(section);
    } else if (section === 'integrations' && canManageIntegrations && Array.isArray(submittedSection)) {
      configuration.integrations = submittedSection;
    } else if (!same(officialSection, submittedSection) && !isClientSeed(section, officialSection, submittedSection, defaults)) {
      refused.push(section);
    }
  }
  return { configuration, refused };
}

/** Narrativa de alteração em seção recusada, que não pode entrar na auditoria. */
export function describesRefusedConfiguration(entry, refused) {
  if (!refused.length || !/^(?:Configuração|Status de configuração) /.test(String(entry?.action || ''))) return false;
  const section = /^\w+/.exec(String(entry?.detail || ''))?.[0];
  return refused.includes(section);
}
