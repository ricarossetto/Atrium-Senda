import assert from 'node:assert/strict';
import { hasPositiveSecrecyLevel, isSecretOrRestrictedRecord, isTruthySecrecyFlag, selectedContextHasSecretRecord } from '../lib/ai-context.mjs';
import { isPublicationRestricted, isPublicationRestrictedIn } from '../lib/publications/publication-workflow.mjs';
import { publicationHasRestrictedOrPrivateContent } from '../lib/email/email-service.mjs';
import { NotificationService } from '../lib/notifications/notification-service.mjs';
import { computeMergePlan } from '../lib/publications/intimation-merge-engine.mjs';
import { buildBulletinContext } from '../lib/notifications/helpers-bulletin-cadence.mjs';
import { renderPublicationDigest } from '../lib/notifications/templates/email-templates.mjs';

// Contrato de rótulos textuais de nível de sigilo (R52B-REV-01, R53B-REV-01 e R53B-REV-02):
// nível zero por extenso não restringe; negação só vale quando explícita e delimitada;
// estado desconhecido e rótulos compostos com termo positivo seguem conservadores;
// rótulos positivos e casos numéricos permanecem iguais. Fixtures 100% sintéticas.

console.log('\n=== Rótulos textuais de nível de sigilo (R52B-REV-01/R53B-REV-01/R53B-REV-02) ===\n');

const ZERO_LEVEL_LABELS = [
  'Sem Sigilo (Nível 0)',
  'Sem sigilo (Nivel 0)',
  'SEM SIGILO (NIVEL 0)',
  'Sem Sigilo (NÍVEL 0)',
  'Nível 0',
  'nivel 0',
  'NÍVEL 0',
  'Nível de sigilo: 0 (Público)',
  'Nível de Sigilo: 0',
  'Sigilo: 0',
  'Sigilo: Não',
  'Sigilo: Nao',
  'Sigilo: Não.',
  'Sigilo: Nenhum',
  'Sigilo: Zero',
  'Sem Sigilo',
  '(Nível 0)',
  'Processo não sigiloso'
];

const POSITIVE_LEVEL_LABELS = [
  'Segredo de Justiça (Nível 1)',
  'Segredo de Justica (Nivel 2)',
  'Nível 1',
  'nivel 2',
  'NÍVEL 3',
  'Nível de sigilo: 1',
  'Nível de Sigilo: 2',
  'Nível 10',
  'Nível 01',
  'Sigilo: Sim',
  'Sigilo: S',
  'Segredo de Justiça',
  'Restrito',
  'Manual',
  // R53B-REV-01: ausência/desconhecimento permanece conservadoramente positivo.
  'Sigilo: não informado',
  'Nível de sigilo não informado',
  'Sigilo não declarado',
  'Sigilo: não aplicável',
  'Sigilo não consta',
  // R53B-REV-02: token numérico incompleto e rótulo composto com termo positivo.
  'Nível 0.5',
  'Nível 0,5',
  'Nível 0/2',
  'Segredo de Justiça (Nível 0)',
  'Sigilo 0 - Segredo de Justiça',
  'Sem Sigilo (Nível 0) - Restrito'
];

const FALSY_STRINGS = [
  '', 'false', 'FALSE', '0', '00', '00.0', 'nao', 'não', 'NAO', 'no', 'off', 'none', 'publico', 'público', 'Público', 'PÚBLICO'
];

for (const label of ZERO_LEVEL_LABELS) {
  assert.equal(hasPositiveSecrecyLevel(label), false, `Rótulo zero deve ser falso: ${label}`);
  const record = { id: 'proc-rotulo-zero', nivelSigilo: label };
  assert.equal(isSecretOrRestrictedRecord(record), false, `Registro com rótulo zero não pode ser restrito: ${label}`);
  assert.equal(isSecretOrRestrictedRecord({ id: 'proc-rotulo-zero-secrecy', secrecyLevel: label }), false, `secrecyLevel zero não pode restringir: ${label}`);
  assert.equal(isSecretOrRestrictedRecord({ id: 'proc-rotulo-zero-dom', domicilioMeta: { nivelSigilo: label } }), false, `domicilioMeta zero não pode restringir: ${label}`);
  assert.equal(isPublicationRestricted(record), false, `Publicação com rótulo zero não pode ser restrita: ${label}`);
  assert.equal(publicationHasRestrictedOrPrivateContent(record), false, `Cálculo informativo do e-mail deve ignorar rótulo zero: ${label}`);
}

for (const label of POSITIVE_LEVEL_LABELS) {
  assert.equal(hasPositiveSecrecyLevel(label), true, `Rótulo positivo deve ser verdadeiro: ${label}`);
  const record = { id: 'proc-rotulo-positivo', nivelSigilo: label };
  assert.equal(isSecretOrRestrictedRecord(record), true, `Registro com rótulo positivo deve ser restrito: ${label}`);
  assert.equal(isSecretOrRestrictedRecord({ id: 'proc-rotulo-positivo-secrecy', secrecyLevel: label }), true, `secrecyLevel positivo deve restringir: ${label}`);
  assert.equal(isSecretOrRestrictedRecord({ id: 'proc-rotulo-positivo-dom', domicilioMeta: { nivelSigilo: label } }), true, `domicilioMeta positivo deve restringir: ${label}`);
  assert.equal(isPublicationRestricted(record), true, `Publicação com rótulo positivo deve ser restrita: ${label}`);
  assert.equal(publicationHasRestrictedOrPrivateContent(record), true, `Cálculo informativo do e-mail deve sinalizar rótulo positivo: ${label}`);
}
console.log('[OK] 1. Rótulos textuais de nível zero e positivos conferem nos quatro consumidores.');

// Casos numéricos, booleanos, nulos e strings falsas continuam com o comportamento anterior.
for (const falsy of [null, undefined, false, 0, -1, '', '   ', ...FALSY_STRINGS]) {
  assert.equal(hasPositiveSecrecyLevel(falsy), false, `Valor deve permanecer falso: ${String(falsy)}`);
}
for (const truthy of [true, 1, 2, 3, 2.5, '1', '2', '2.5', '0.5']) {
  assert.equal(hasPositiveSecrecyLevel(truthy), true, `Valor deve permanecer verdadeiro: ${String(truthy)}`);
}
assert.equal(hasPositiveSecrecyLevel('0.5'), true, 'String numérica fracionária 0.5 continua positiva por Number.');
assert.equal(isSecretOrRestrictedRecord({ id: 'proc-num-fracionario', nivelSigilo: '0.5' }), true, 'Nível numérico fracionário textual 0.5 restringe.');
assert.equal(isPublicationRestricted({ id: 'pub-num-fracionario', nivelSigilo: '0.5' }), true, 'Publicação com nível numérico fracionário 0.5 restringe.');
assert.equal(publicationHasRestrictedOrPrivateContent({ id: 'pub-num-fracionario', nivelSigilo: '0.5' }), true, 'E-mail com nível numérico fracionário 0.5 sinaliza.');
assert.equal(hasPositiveSecrecyLevel([]), false, 'Entrada não textual com Number 0 permanece falsa.');
assert.equal(hasPositiveSecrecyLevel({ marcador: 'sintetico' }), true, 'Objeto não textual não vazio permanece conservadoramente positivo.');
for (const zero of [0, '0', '00', null, '', false]) {
  assert.equal(isSecretOrRestrictedRecord({ id: 'proc-num-zero', nivelSigilo: zero }), false, `Nível numérico/falso não restringe: ${String(zero)}`);
}
for (const positive of [1, 2, 3, '1', '2']) {
  assert.equal(isSecretOrRestrictedRecord({ id: 'proc-num-positivo', nivelSigilo: positive }), true, `Nível numérico positivo restringe: ${String(positive)}`);
  assert.equal(isPublicationRestricted({ id: 'pub-num-positivo', nivelSigilo: positive }), true, `Publicação numérica positiva restringe: ${String(positive)}`);
  assert.equal(publicationHasRestrictedOrPrivateContent({ id: 'pub-num-positivo', nivelSigilo: positive }), true, `E-mail numérico positivo sinaliza: ${String(positive)}`);
}
console.log('[OK] 2. Casos numéricos, booleanos, nulos, strings falsas e entradas não textuais preservados.');

// Processo vinculado: rótulo zero não restringe; positivo restringe; flags e tag seguem iguais.
const basePublication = {
  id: 'pub-rotulo',
  process: '5000000-20.2026.8.21.0001',
  text: 'TEOR_SINTETICO_ROTULO_SIGILO'
};
const zeroProcess = { id: 'proc-vinculado-zero', number: basePublication.process, scope: 'office', nivelSigilo: 'Sem Sigilo (Nível 0)' };
const positiveProcess = { id: 'proc-vinculado-positivo', number: basePublication.process, scope: 'office', nivelSigilo: 'Segredo de Justiça (Nível 1)' };
assert.equal(isPublicationRestricted(basePublication, zeroProcess), false, 'Processo vinculado com rótulo zero não restringe.');
assert.equal(isPublicationRestrictedIn([zeroProcess], basePublication), false, 'Acervo com processo de rótulo zero não restringe.');
assert.equal(isPublicationRestricted(basePublication, positiveProcess), true, 'Processo vinculado com rótulo positivo restringe.');
assert.equal(isPublicationRestrictedIn([positiveProcess], basePublication), true, 'Acervo com processo de rótulo positivo restringe.');
assert.equal(isPublicationRestricted({ ...basePublication, nivelSigilo: 'Nível 0' }, positiveProcess), true, 'Sigilo do processo vinculado prevalece sobre rótulo zero da publicação.');
assert.equal(isPublicationRestricted({ ...basePublication, tags: ['segredo-de-justica'] }), true, 'Tag segredo-de-justica continua restringindo.');
assert.equal(isPublicationRestricted({ ...basePublication, secrecy: 'false', restricted: 'false', segredoJustica: 'false' }), false, 'Flags textuais falsas continuam não restritas.');
assert.equal(isPublicationRestricted({ ...basePublication, secrecy: 'true' }), true, 'Flag textual verdadeira continua restrita.');
assert.equal(publicationHasRestrictedOrPrivateContent({ ...basePublication, scope: 'private' }), true, 'Escopo privado continua sinalizado independentemente do nível.');
console.log('[OK] 3. Processo vinculado, flags, tag e escopo privado preservados.');

// R55B-01: flag booleana persistida como número 1 ou texto afirmativo (yes/on) restringe
// nos mesmos consumidores que a flag booleana. Falsos, vazios, nulos e negativas seguem falsos.
const TRUE_FLAGS = [true, 1, 2, '1', 'true', 'TRUE', 'sim', 'SIM', 'yes', 'YES', 'Yes', 'on', 'ON', ' on '];
const FALSE_FLAGS = [false, 0, -1, '', '   ', null, undefined, '0', 'false', 'FALSE', 'nao', 'não', 'no', 'off', 'none', 'público'];
const FLAG_RECORDS = [
  ['restricted', flag => ({ id: 'proc-flag-restricted', restricted: flag })],
  ['segredoJustica', flag => ({ id: 'proc-flag-segredo', segredoJustica: flag })],
  ['secrecy', flag => ({ id: 'proc-flag-secrecy', secrecy: flag })],
  ['isSecret', flag => ({ id: 'proc-flag-issecret', isSecret: flag })],
  ['domicilioMeta.segredoJustica', flag => ({ id: 'proc-flag-domicilio', domicilioMeta: { segredoJustica: flag } })]
];

for (const [field, makeRecord] of FLAG_RECORDS) {
  for (const flag of TRUE_FLAGS) {
    const record = makeRecord(flag);
    assert.equal(isSecretOrRestrictedRecord(record), true, `Flag afirmativa deve restringir (${field}=${JSON.stringify(flag)}).`);
    assert.equal(isPublicationRestricted(record), true, `Publicação com flag afirmativa deve ser restrita (${field}=${JSON.stringify(flag)}).`);
    assert.equal(isPublicationRestrictedIn([], record), true, `Acervo com publicação de flag afirmativa deve ser restrito (${field}=${JSON.stringify(flag)}).`);
    assert.equal(publicationHasRestrictedOrPrivateContent(record), true, `E-mail com flag afirmativa deve sinalizar (${field}=${JSON.stringify(flag)}).`);
    assert.equal(selectedContextHasSecretRecord({ intimation: record }, {}), true, `Contexto com flag afirmativa deve ser secreto (${field}=${JSON.stringify(flag)}).`);
  }
  for (const flag of FALSE_FLAGS) {
    const record = makeRecord(flag);
    assert.equal(isSecretOrRestrictedRecord(record), false, `Flag falsa não pode restringir (${field}=${JSON.stringify(flag)}).`);
    assert.equal(isPublicationRestricted(record), false, `Publicação com flag falsa não pode ser restrita (${field}=${JSON.stringify(flag)}).`);
    assert.equal(isPublicationRestrictedIn([], record), false, `Acervo com publicação de flag falsa não pode ser restrito (${field}=${JSON.stringify(flag)}).`);
    assert.equal(publicationHasRestrictedOrPrivateContent(record), false, `E-mail com flag falsa não pode sinalizar (${field}=${JSON.stringify(flag)}).`);
  }
}

const numericFlagProcess = { id: 'proc-flag-numerica', number: basePublication.process, scope: 'office', segredoJustica: 1 };
assert.equal(isPublicationRestricted(basePublication, numericFlagProcess), true, 'Processo vinculado com segredoJustica numérico 1 restringe.');
assert.equal(isPublicationRestrictedIn([numericFlagProcess], basePublication), true, 'Acervo com processo de segredoJustica numérico 1 restringe.');
assert.equal(isSecretOrRestrictedRecord({ id: 'pub-flag-num', segredoJustica: 1 }), true, 'Registro persistido com segredoJustica: 1 deve ser restrito.');
assert.equal(publicationHasRestrictedOrPrivateContent({ ...basePublication, segredoJustica: 1 }), true, 'E-mail de publicação com segredoJustica: 1 deve sinalizar conteúdo restrito.');
console.log('[OK] 4. Flags afirmativas numéricas/textuais restringem e falsas/negativas continuam liberadas.');

// R56B: a normalização do rótulo textual passa pelo limite de marcas (bounded-normalize),
// então uma sequência longa de acentos não degrada o custo nem altera a classificação.
const longAccents = '\u0301\u0316'.repeat(20_000);
const zeroWithAccents = `Sem Sigilo (Nível 0)${longAccents}`;
const positiveWithAccents = `Segredo de Justiça (Nível 1)${longAccents}`;
const startedAt = performance.now();
assert.equal(hasPositiveSecrecyLevel(zeroWithAccents), false, 'Rótulo zero com acentos longos continua falso.');
assert.equal(hasPositiveSecrecyLevel(positiveWithAccents), true, 'Rótulo positivo com acentos longos continua verdadeiro.');
const elapsedMs = performance.now() - startedAt;
assert.ok(elapsedMs < 250, `Normalização de rótulo com 40 mil acentos levou ${Math.round(elapsedMs)} ms.`);
console.log('[OK] 5. Rótulo textual com acentos longos permanece classificado e com custo limitado.');

// R58B-01: notificação e fusão leem as flags de sigilo pela mesma regra do núcleo.
// Matriz de 4 campos x 25 valores + domicilioMeta.segredoJustica, sem divergência em nenhum sentido.
const SECRECY_FLAG_FIELDS = ['restricted', 'segredoJustica', 'secrecy', 'isSecret'];
const SECRECY_FLAG_VALUES = [
  true, false, 1, 0, 2, -1, 1.5, 'true', 'false', '1', '0', 'yes', 'on', 'sim', 'no', 'off',
  ' 1 ', ' 0 ', 'true ', '', null, undefined, 'TRUE', 'Yes', '__proto__'
];
const EXPECTED_TRUE_VALUES = [true, 1, 2, 1.5, 'true', 'true ', '1', 'yes', 'on', 'sim', ' 1 ', 'TRUE', 'Yes'];
const EXPECTED_FALSE_VALUES = [false, 0, -1, 'false', '0', 'no', 'off', ' 0 ', '', null, undefined, '__proto__'];
assert.equal(EXPECTED_TRUE_VALUES.every(value => isTruthySecrecyFlag(value)), true, 'Valores realmente positivos continuam restritos.');
assert.equal(EXPECTED_FALSE_VALUES.every(value => !isTruthySecrecyFlag(value)), true, 'Valores falsos, negativos e textuais falsos não restringem.');

const notificationService = new NotificationService({ db: { recordEvent: () => ({ isNew: true }) }, provider: {} });
const flagLabel = value => value === undefined ? 'undefined' : JSON.stringify(value);
let flagMatrixChecks = 0;
for (const field of SECRECY_FLAG_FIELDS) {
  for (const value of SECRECY_FLAG_VALUES) {
    const expected = EXPECTED_TRUE_VALUES.includes(value);
    const record = {
      id: `pub-flag-${field}`,
      externalId: `djen:flag-${field}`,
      text: 'Teor sintetico flags de sigilo',
      process: '5000000-00.2026.8.21.0000',
      [field]: value
    };
    assert.equal(isTruthySecrecyFlag(value), expected, `Regra do núcleo para ${field}=${flagLabel(value)}.`);
    assert.equal(isSecretOrRestrictedRecord(record), expected, `Núcleo classifica ${field}=${flagLabel(value)}.`);
    assert.equal(isPublicationRestricted(record), expected, `Publicação classifica ${field}=${flagLabel(value)}.`);
    assert.equal(isPublicationRestrictedIn([], record), expected, `Publicação no acervo classifica ${field}=${flagLabel(value)}.`);
    assert.equal(publicationHasRestrictedOrPrivateContent(record), expected, `E-mail classifica ${field}=${flagLabel(value)}.`);

    let publicationEvent = null;
    notificationService.db = { recordEvent: event => { publicationEvent = event; return { isNew: true }; } };
    await notificationService.onNewPublications('ws-contrato', [record]);
    assert.equal(publicationEvent?.payload?.restricted, expected, `Notificação de publicação classifica ${field}=${flagLabel(value)}.`);

    let hearingEvent = null;
    notificationService.db = { recordEvent: event => { hearingEvent = event; return { isNew: true }; } };
    await notificationService.onNewHearings('ws-contrato', [{ ...record, id: `hearing-flag-${field}`, date: '2026-12-30', time: '10:00' }]);
    assert.equal(hearingEvent?.payload?.restricted, expected, `Notificação de audiência classifica ${field}=${flagLabel(value)}.`);

    const keeper = { id: 'keeper-flag', externalId: 'djen:keeper-flag', text: 'Keeper sintetico', process: record.process, treatmentStatus: 'untreated', [field]: value };
    const loser = { id: 'loser-flag', externalId: 'djen:loser-flag', text: 'Loser sintetico', process: record.process, treatmentStatus: 'untreated', [field]: value };
    const plan = computeMergePlan(keeper, loser);
    assert.equal(plan.mergeable, true, `Fusão elegível para ${field}=${flagLabel(value)}.`);
    assert.equal(plan.merged?.restricted === true, expected, `Fusão classifica ${field}=${flagLabel(value)}.`);
    assert.equal(plan.merged?.[field] === true, expected, `Fusão preserva/normaliza ${field}=${flagLabel(value)} sem super-restrição.`);
    flagMatrixChecks++;
  }
}

for (const value of SECRECY_FLAG_VALUES) {
  const expected = EXPECTED_TRUE_VALUES.includes(value);
  const record = { id: 'pub-flag-domicilio', externalId: 'djen:flag-domicilio', text: 'Teor sintetico domicilio', domicilioMeta: { segredoJustica: value } };
  assert.equal(isSecretOrRestrictedRecord(record), expected, `Núcleo classifica domicilioMeta.segredoJustica=${flagLabel(value)}.`);
  assert.equal(isPublicationRestricted(record), expected, `Publicação classifica domicilioMeta.segredoJustica=${flagLabel(value)}.`);
  assert.equal(publicationHasRestrictedOrPrivateContent(record), expected, `E-mail classifica domicilioMeta.segredoJustica=${flagLabel(value)}.`);

  let publicationEvent = null;
  notificationService.db = { recordEvent: event => { publicationEvent = event; return { isNew: true }; } };
  await notificationService.onNewPublications('ws-contrato', [record]);
  assert.equal(publicationEvent?.payload?.restricted, expected, `Notificação classifica domicilioMeta.segredoJustica=${flagLabel(value)}.`);

  const keeper = { id: 'keeper-domicilio', externalId: 'djen:keeper-domicilio', text: 'Keeper sintetico', treatmentStatus: 'untreated', domicilioMeta: { segredoJustica: value } };
  const loser = { id: 'loser-domicilio', externalId: 'djen:loser-domicilio', text: 'Loser sintetico', treatmentStatus: 'untreated', domicilioMeta: { segredoJustica: value } };
  const plan = computeMergePlan(keeper, loser);
  assert.equal(plan.mergeable, true, `Fusão elegível para domicilioMeta.segredoJustica=${flagLabel(value)}.`);
  assert.equal(plan.merged?.restricted === true, expected, `Fusão classifica domicilioMeta.segredoJustica=${flagLabel(value)}.`);
  assert.equal(plan.merged?.domicilioMeta?.segredoJustica === true, expected, `Fusão preserva/normaliza domicilioMeta.segredoJustica=${flagLabel(value)}.`);
  flagMatrixChecks++;
}
assert.equal(flagMatrixChecks, SECRECY_FLAG_FIELDS.length * SECRECY_FLAG_VALUES.length + SECRECY_FLAG_VALUES.length, 'Matriz completa conferida.');

// Boletim e modelo de e-mail também leem as flags pela mesma regra do núcleo.
for (const value of SECRECY_FLAG_VALUES) {
  const expected = EXPECTED_TRUE_VALUES.includes(value);
  const state = {
    processes: [{ id: 'proc-boletim', number: '5000001-00.2026.8.21.0000', scope: 'office' }],
    tasks: [{ id: 'task-boletim', title: 'Tarefa sintetica', deadline: '2026-12-29', process: '5000001-00.2026.8.21.0000', segredoJustica: value }]
  };
  const context = buildBulletinContext(state, '2026-12-29');
  assert.equal(context.deadlines[0]?.restricted, expected, `Boletim classifica segredoJustica=${flagLabel(value)}.`);
  assert.equal(context.deadlines[0]?.segredoJustica, expected, `Boletim projeta segredoJustica=${flagLabel(value)}.`);
  const digest = renderPublicationDigest({
    publications: [{ id: 'pub-boletim-flag', process: 'Processo sintetico', text: 'TEOR DIGESTO SINTETICO', segredoJustica: value }],
    syncCompletedAt: '2026-12-29T12:00:00Z'
  });
  assert.equal(/Publicação com acesso restrito/.test(digest.html), expected, `E-mail do boletim classifica segredoJustica=${flagLabel(value)}.`);
  assert.equal(/TEOR DIGESTO SINTETICO/.test(digest.html + digest.text), !expected, `E-mail do boletim redige segredoJustica=${flagLabel(value)}.`);
}
console.log(`[OK] 6. Paridade de flags de sigilo entre núcleo, notificação, boletim e fusão em ${flagMatrixChecks} casos (0 divergências).`);

console.log('\n[PASS] Contrato de rótulos textuais de nível de sigilo validado.\n');
