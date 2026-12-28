/**
 * Rodada 43B — R43A-OBS-01: fallback de data do coletor usa o dia civil de São Paulo.
 *
 * Em madrugada UTC (domingo 27/12/2026 23h30 em São Paulo, 2026-12-28T02:30:00.000Z), uma data de
 * fonte ausente ou ilegível precisa cair em 2026-12-27, e não em 2026-12-28 (dia UTC). A data de
 * fonte válida continua prevalecendo. Os três pontos de `collector/agent.mjs` são executados a partir
 * do próprio arquivo (parser e auxiliares de lá); `collector/adapters/pje.mjs`, que tinha o mesmo
 * fallback, é importado diretamente. Sem rede, sem navegador, somente dados sintéticos.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { saoPauloDateOnly } from '../lib/publications/publication-funnel-weekly.mjs';
import { looksLikeSecrecySignal } from '../lib/judicial/secrecy-signal.mjs';
import { collectPje } from '../collector/adapters/pje.mjs';

const FIXED_NOW = '2026-12-28T02:30:00.000Z';
const SP_DAY = '2026-12-27';
const UTC_DAY = '2026-12-28';
const SOURCE_DATE_TEXT = '20/12/2026';
const SOURCE_DAY = '2026-12-20';
const CNJ_A = '5001234-00.2099.8.21.0001';
const CNJ_B = '5005678-00.2099.8.21.0001';

const agentSource = readFileSync(new URL('../collector/agent.mjs', import.meta.url), 'utf8');
const pjeSource = readFileSync(new URL('../collector/adapters/pje.mjs', import.meta.url), 'utf8');

/** Declaração da função como está em `collector/agent.mjs` (uma linha ou várias), sem copiar código à mão. */
function functionSource(source, name) {
  const single = new RegExp(`\\nfunction ${name}\\([^\\n]*\\) \\{[^\\n]*\\}\\n`).exec(source);
  if (single) return single[0];
  const multiline = new RegExp(`\\nfunction ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}\\n`).exec(source);
  assert.ok(multiline, `função ${name} não encontrada em collector/agent.mjs`);
  return multiline[0];
}

const agentDeclarations = [
  'parseBrazilianDate', 'normalizeLine', 'hash', 'inferClient', 'sanitizeEprocParties',
  'appendEprocNotifications', 'collectProcesses', 'collectIntimations'
].map(name => functionSource(agentSource, name)).join('\n');

const agentScope = {
  DATE_RE: /\b(\d{2})\/(\d{2})\/(\d{4})\b/,
  PROCESS_RE: /\b\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}\b/,
  saoPauloDateOnly,
  looksLikeSecrecySignal,
  configuredTermLabel: () => 'Advogada Teste · OAB/RS 000000',
  configuredResponsible: () => 'Advogada Teste',
  matchesMonitoredTerm: () => true
};

const agent = new Function(
  ...Object.keys(agentScope),
  `${agentDeclarations}\nreturn { parseBrazilianDate, appendEprocNotifications, collectProcesses, collectIntimations };`
)(...Object.values(agentScope));

test('R43A-OBS-01: coletor importa saoPauloDateOnly do módulo oficial do funil semanal', () => {
  assert.match(
    agentSource,
    /import\s*\{\s*saoPauloDateOnly\s*\}\s*from\s*'\.\.\/lib\/publications\/publication-funnel-weekly\.mjs';/,
    'collector/agent.mjs deve usar saoPauloDateOnly de lib/publications/publication-funnel-weekly.mjs'
  );
  assert.match(
    pjeSource,
    /import\s*\{\s*saoPauloDateOnly\s*\}\s*from\s*'\.\.\/\.\.\/lib\/publications\/publication-funnel-weekly\.mjs';/,
    'collector/adapters/pje.mjs deve usar saoPauloDateOnly de lib/publications/publication-funnel-weekly.mjs'
  );
});

test('R43A-OBS-01: fallback de data em agent.mjs grava o dia de São Paulo nos três pontos', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXED_NOW) });
  try {
    assert.equal(new Date().toISOString(), FIXED_NOW);
    assert.equal(saoPauloDateOnly(FIXED_NOW), SP_DAY, 'o instante crítico ainda é domingo 27/12 em São Paulo');
    assert.notEqual(SP_DAY, UTC_DAY);
    assert.equal(agent.parseBrazilianDate(SOURCE_DATE_TEXT), SOURCE_DAY);
    assert.equal(agent.parseBrazilianDate('sem data reconhecível'), '', 'o parser segue vazio quando não há data');

    // 1. Notificação do eproc (appendEprocNotifications, linha 660): publishedAt.
    const eprocTarget = { intimations: [], tasks: [] };
    agent.appendEprocNotifications([
      { process: CNJ_A, className: 'Procedimento', subject: 'Teste', event: 'Intimação sem data de fonte', sentAt: 'sem data', startsAt: '', deadlineAt: '' },
      { process: CNJ_B, className: 'Procedimento', subject: 'Teste', event: 'Intimação com data de fonte', sentAt: SOURCE_DATE_TEXT, startsAt: '', deadlineAt: '' }
    ], { id: 'eproc-teste', name: 'eproc Teste', court: 'Tribunal Teste' }, eprocTarget, false);
    assert.equal(eprocTarget.intimations.length, 2);
    assert.equal(eprocTarget.tasks.length, 2);
    assert.equal(eprocTarget.intimations[0].publishedAt, SP_DAY, 'eproc sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(eprocTarget.intimations[0].publishedAt, UTC_DAY, 'eproc não pode gravar o dia UTC seguinte');
    assert.equal(eprocTarget.intimations[1].publishedAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo no eproc');
    assert.equal(eprocTarget.intimations[0].createdAt, FIXED_NOW);
    assert.equal(eprocTarget.intimations[1].createdAt, FIXED_NOW);

    // 2. Processo genérico (collectProcesses, linha 739): lastMovementAt.
    const processesTarget = { processes: [] };
    agent.collectProcesses([
      `${CNJ_A} Andamento sem data de fonte`,
      `${CNJ_B} Andamento em ${SOURCE_DATE_TEXT}`
    ], { id: 'processos-teste', name: 'Portal Processos Teste' }, processesTarget);
    assert.equal(processesTarget.processes.length, 2);
    assert.equal(processesTarget.processes[0].number, CNJ_A);
    assert.equal(processesTarget.processes[0].lastMovementAt, SP_DAY, 'processo sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(processesTarget.processes[0].lastMovementAt, UTC_DAY, 'processo não pode gravar o dia UTC seguinte');
    assert.equal(processesTarget.processes[1].lastMovementAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo no processo');
    assert.equal(processesTarget.processes[0].monitoring, 'active');
    assert.equal(processesTarget.processes[1].monitoring, 'active');

    // 3. Intimação genérica (collectIntimations, linha 754): publishedAt.
    const intimationsTarget = { intimations: [] };
    agent.collectIntimations([
      `${CNJ_A} Intimação sem data de fonte`,
      `${CNJ_B} Intimação em ${SOURCE_DATE_TEXT}`
    ], { id: 'intimacoes-teste', name: 'Portal Intimações Teste', accountScoped: true }, intimationsTarget);
    assert.equal(intimationsTarget.intimations.length, 2);
    assert.equal(intimationsTarget.intimations[0].process, CNJ_A);
    assert.equal(intimationsTarget.intimations[0].publishedAt, SP_DAY, 'intimação sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(intimationsTarget.intimations[0].publishedAt, UTC_DAY, 'intimação não pode gravar o dia UTC seguinte');
    assert.equal(intimationsTarget.intimations[1].publishedAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo na intimação');
    assert.equal(intimationsTarget.intimations[0].createdAt, FIXED_NOW);
    assert.equal(intimationsTarget.intimations[1].createdAt, FIXED_NOW);
  } finally {
    t.mock.timers.reset();
  }
});

test('R43A-OBS-01: adaptador PJe usa o mesmo fallback de São Paulo em lastMovementAt e publishedAt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXED_NOW) });
  try {
    const lines = [
      `${CNJ_A} Intimação sem data de fonte`,
      `${CNJ_B} Intimação em ${SOURCE_DATE_TEXT}`
    ];
    const frame = {
      locator: () => ({ allInnerTexts: async () => lines }),
      getByRole: () => ({ count: async () => 0 }),
      getByText: () => ({ count: async () => 0 })
    };
    const page = {
      url: () => 'https://pje.tjmt.jus.br/pje/Painel/painel_usuario/advogado.seam',
      frames: () => [frame],
      waitForTimeout: async () => {}
    };
    const target = { processes: [], intimations: [], tasks: [] };
    const result = await collectPje(
      page,
      { id: 'pje-teste', name: 'PJe Teste', url: 'https://pje.tjmt.jus.br', court: 'TJMT Teste' },
      { monitoredTerm: { name: 'Advogada Teste', registration: 'OAB/RS 000000', shortName: 'Advogada Teste' } },
      target
    );
    assert.equal(result.processes, 2);
    assert.equal(result.intimations, 2);
    const processA = target.processes.find(item => item.number === CNJ_A);
    const processB = target.processes.find(item => item.number === CNJ_B);
    assert.equal(processA?.lastMovementAt, SP_DAY, 'processo do PJe sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(processA?.lastMovementAt, UTC_DAY, 'processo do PJe não pode gravar o dia UTC seguinte');
    assert.equal(processB?.lastMovementAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo no processo do PJe');
    const intimationA = target.intimations.find(item => item.process === CNJ_A);
    const intimationB = target.intimations.find(item => item.process === CNJ_B);
    assert.equal(intimationA?.publishedAt, SP_DAY, 'intimação do PJe sem data da fonte grava o dia civil de São Paulo');
    assert.notEqual(intimationA?.publishedAt, UTC_DAY, 'intimação do PJe não pode gravar o dia UTC seguinte');
    assert.equal(intimationB?.publishedAt, SOURCE_DAY, 'data da fonte válida continua prevalecendo na intimação do PJe');
  } finally {
    t.mock.timers.reset();
  }
});
