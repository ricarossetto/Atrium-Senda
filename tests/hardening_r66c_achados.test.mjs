/**
 * Rodada 66C — regressões dos achados R66B-NEW-01 a R66B-NEW-04.
 * 100% Node puro, sem navegador, dados sintéticos.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { isSecretOrRestrictedRecord } from '../lib/ai-context.mjs';
import { isPublicationRestricted, isPublicationRestrictedIn } from '../lib/publications/publication-workflow.mjs';
import { publicationHasRestrictedOrPrivateContent } from '../lib/email/email-service.mjs';
import { NotificationDatabase } from '../lib/notifications/db.mjs';
import { EVENT_TYPES, NotificationService } from '../lib/notifications/notification-service.mjs';
import { buildBulletinContext } from '../lib/notifications/helpers-bulletin-cadence.mjs';
import {
  renderDeadlineCritical,
  renderHearingNew,
  renderPublicationDigest,
  renderTaskCompletionDigest
} from '../lib/notifications/templates/email-templates.mjs';
import { derivePublicationDate, nextBusinessDay } from '../lib/core/business-days.mjs';
import { migrate11To12 } from '../lib/state-migrations.mjs';
import { appendDjenItem } from '../collector/adapters/djen.mjs';
import { applyRecurrenceEdit, expandOccurrences, materializeSeries } from '../js/core/recurrence.js';
import { impossibleMomentProblem, isValidCalendarIsoDate } from '../lib/state-record-rules.mjs';
import { office, PASSWORD } from './r39-office.mjs';
import { postJson } from './helpers.mjs';

const CNJ = '5000000-00.2026.8.21.0001';
const WS = 'ws-r66c';

test('R66B-NEW-01: sigilo por nível/rótulo redige notificação, boletim, outbox e templates', async () => {
  const restrictedCases = [
    ['nivelSigilo 1', { nivelSigilo: 1 }],
    ['nivelSigilo 2', { nivelSigilo: 2 }],
    ['nivelSigilo "1"', { nivelSigilo: '1' }],
    ['secrecyLevel textual', { secrecyLevel: 'Segredo de Justiça (Nível 1)' }],
    ['domicilioMeta.nivelSigilo', { domicilioMeta: { nivelSigilo: 1 } }]
  ];
  const unrestrictedCases = [
    ['sem marcador', {}],
    ['nivelSigilo 0', { nivelSigilo: 0 }],
    ['nivelSigilo zero textual', { nivelSigilo: 'Sem Sigilo (Nível 0)' }],
    ['secrecyLevel false', { secrecyLevel: 'false' }],
    ['domicilioMeta.nivelSigilo 0', { domicilioMeta: { nivelSigilo: 0 } }]
  ];
  const basePub = { id: 'pub-nivel', process: CNJ, text: 'TEOR SINTETICO NORMAL', fullText: 'INTEGRA SINTETICA NORMAL' };
  const service = new NotificationService({ db: { recordEvent: () => ({ isNew: true }) }, provider: {} });
  for (const [label, extra] of restrictedCases) {
    const record = { ...basePub, ...extra };
    assert.equal(isSecretOrRestrictedRecord(record), true, `nucleo restringe ${label}`);
    assert.equal(isPublicationRestricted(record), true, `publicacao restringe ${label}`);
    assert.equal(publicationHasRestrictedOrPrivateContent(record), true, `politica manual sinaliza ${label}`);
    let event = null;
    service.db = { recordEvent: item => { event = item; return { isNew: true }; } };
    await service.onNewPublications(WS, [record]);
    assert.equal(event.payload.restricted, true, `notificacao de publicacao restringe ${label}`);
    await service.onNewHearings(WS, [{ id: 'aud-nivel', process: CNJ, date: '2026-12-29', time: '10:00', title: 'AUDIENCIA SINTETICA SIGILOSA', ...extra }]);
    assert.equal(event.payload.restricted, true, `notificacao de audiencia restringe ${label}`);
    await service.onNewMovements(WS, [{ process: CNJ, date: '2026-12-29', description: 'ANDAMENTO SINTETICO SIGILOSO', ...extra }]);
    assert.equal(event.payload.restricted, true, `notificacao de andamento restringe ${label}`);
    await service.checkDeadlines(WS, [{ id: 'tarefa-nivel', title: 'TAREFA SINTETICA SIGILOSA', deadline: '2026-12-30', ...extra }], { now: new Date('2026-12-29T12:00:00Z') });
    assert.equal(event.payload.restricted, true, `notificacao de prazo restringe ${label}`);

    const state = {
      processes: [{ id: 'proc-nivel', number: CNJ, scope: 'office' }],
      agenda: [{ id: 'ag-nivel', title: 'AGENDA SINTETICA SIGILOSA', client: 'CLIENTE SINTETICO SIGILOSO', date: '2026-12-29', time: '10:00', process: CNJ, ...extra }],
      tasks: [{ id: 'tk-nivel', title: 'PRAZO SINTETICO SIGILOSO', client: 'CLIENTE SINTETICO SIGILOSO', deadline: '2026-12-30', process: CNJ, ...extra }]
    };
    const context = buildBulletinContext(state, '2026-12-29');
    assert.equal(context.agendaToday[0]?.restricted, true, `contexto de agenda restringe ${label}`);
    assert.equal(context.agendaToday[0]?.title, 'Registro restrito', `contexto de agenda redige ${label}`);
    assert.equal(context.deadlines[0]?.restricted, true, `contexto de prazo restringe ${label}`);
    assert.equal(context.deadlines[0]?.title, 'Registro restrito', `contexto de prazo redige ${label}`);

    const digest = renderPublicationDigest({ publications: [record], syncCompletedAt: '2026-12-29T12:00:00Z' });
    assert.match(digest.html, /Publicação com acesso restrito/, `boletim redige ${label}`);
    assert.equal((digest.html + digest.text).includes('INTEGRA SINTETICA NORMAL'), false, `boletim nao vaza integra ${label}`);
    assert.equal((digest.html + digest.text).includes('TEOR SINTETICO NORMAL'), false, `boletim nao vaza teor ${label}`);

    const deadlineMail = renderDeadlineCritical({ task: { title: 'TAREFA SINTETICA SIGILOSA', process: CNJ, deadline: '2026-12-30', ...extra }, hoursRemaining: 12, baseUrl: 'https://example.test' });
    assert.equal((deadlineMail.subject + deadlineMail.html + deadlineMail.text).includes('TAREFA SINTETICA SIGILOSA'), false, `template de prazo redige ${label}`);
    assert.equal((deadlineMail.subject + deadlineMail.html + deadlineMail.text).includes(CNJ), false, `template de prazo oculta processo ${label}`);
    const hearingMail = renderHearingNew({ hearing: { title: 'AUDIENCIA SINTETICA SIGILOSA', process: CNJ, date: '2026-12-29', ...extra }, baseUrl: 'https://example.test' });
    assert.equal((hearingMail.subject + hearingMail.html + hearingMail.text).includes('AUDIENCIA SINTETICA SIGILOSA'), false, `template de audiencia redige ${label}`);
    const completionMail = renderTaskCompletionDigest({ items: [{ title: 'TAREFA CONCLUIDA SIGILOSA', process: CNJ, client: 'CLIENTE SIGILOSO', restricted: true }], date: new Date('2026-12-29T22:00:00Z'), baseUrl: 'https://example.test' });
    assert.equal((completionMail.html + completionMail.text).includes('TAREFA CONCLUIDA SIGILOSA'), false, 'resumo de conclusao redige restrito');
  }

  for (const [label, extra] of unrestrictedCases) {
    const record = { ...basePub, ...extra };
    assert.equal(isSecretOrRestrictedRecord(record), false, `nucleo preserva ${label}`);
    assert.equal(isPublicationRestricted(record), false, `publicacao preserva ${label}`);
    let event = null;
    service.db = { recordEvent: item => { event = item; return { isNew: true }; } };
    await service.onNewPublications(WS, [record]);
    assert.equal(event.payload.restricted, false, `notificacao preserva ${label}`);
    const digest = renderPublicationDigest({ publications: [record], syncCompletedAt: '2026-12-29T12:00:00Z' });
    assert.match(digest.html, /INTEGRA SINTETICA NORMAL/, `boletim preserva nao restrito ${label}`);
    const context = buildBulletinContext({ processes: [{ id: 'proc-livre', number: CNJ, scope: 'office' }], tasks: [{ id: 'tk-livre', title: 'PRAZO SINTETICO LIVRE', deadline: '2026-12-30', process: CNJ, ...extra }] }, '2026-12-29');
    assert.equal(context.deadlines[0]?.restricted, false, `contexto preserva ${label}`);
  }

  // Processo vinculado só com nível restringe a publicação e a tarefa do processo.
  const linkedProcess = { id: 'proc-sigiloso', number: CNJ, scope: 'office', nivelSigilo: 1 };
  const plainPub = { id: 'pub-processo', process: CNJ, text: 'TEOR SINTETICO DO PROCESSO', fullText: 'INTEGRA SINTETICA DO PROCESSO' };
  assert.equal(isPublicationRestricted(plainPub, linkedProcess), true, 'processo vinculado só com nível restringe publicação');
  assert.equal(isPublicationRestrictedIn([linkedProcess], plainPub), true, 'acervo com processo só com nível restringe publicação');
  const linkedContext = buildBulletinContext({ processes: [linkedProcess], tasks: [{ id: 'tk-proc', title: 'PRAZO DO PROCESSO SIGILOSO', deadline: '2026-12-30', process: CNJ }] }, '2026-12-29');
  assert.equal(linkedContext.deadlines[0]?.restricted, true, 'tarefa vinculada a processo só com nível restringe');
  assert.equal(linkedContext.deadlines[0]?.title, 'Registro restrito');

  // Dispatch real enfileira outbox sem teor, íntegra, título de tarefa/agenda ou título de processo sigiloso.
  const users = [{ id: 'u-admin', username: 'admin', displayName: 'Admin Teste', email: 'admin@example.test', role: 'admin', status: 'active' }];
  const db = new NotificationDatabase({ inMemory: true });
  try {
    db.setSetting('notifications_enabled_at', '2026-12-28T00:00:00.000Z');
    const provider = { getFromAddress: () => 'teste@example.test', checkBudget: () => ({ allowed: true }), sendEmail: async () => ({ providerMessageId: 'sintetica' }) };
    const fullService = new NotificationService({ db, provider, routingSecret: 'synthetic-routing-secret-test', securityManager: { listUsers: () => users }, logger: { warn() {} } });
    const state = {
      processes: [{ id: 'proc-sigiloso', number: CNJ, scope: 'office', responsibleUserIds: ['u-admin'], nivelSigilo: 1 }],
      intimations: [
        { ...plainPub, externalId: 'djen:pub-processo', scope: 'office' },
        { id: 'pub-nivel', externalId: 'djen:pub-nivel', process: CNJ, scope: 'office', text: 'TEOR_SIGILOSO_NIVEL_1', fullText: 'INTEGRA_SIGILOSA_NIVEL_1', nivelSigilo: 1 }
      ],
      tasks: [{ id: 't1', title: 'TAREFA_SIGILOSA_NIVEL_1', deadline: '2026-12-30', process: CNJ, status: 'a_fazer', scope: 'office', nivelSigilo: 1 }],
      agenda: [{ id: 'a1', title: 'AGENDA_SIGILOSA_NIVEL_1', process: CNJ, date: '2026-12-29', time: '10:00', scope: 'office', nivelSigilo: 1 }]
    };
    await fullService.onNewPublications(WS, state.intimations);
    await fullService.onNewHearings(WS, [state.agenda[0]]);
    const now = new Date('2026-12-29T15:00:00Z');
    await fullService.checkDeadlines(WS, state.tasks, { now, processes: state.processes });
    db.db.prepare('UPDATE notification_events SET created_at = ?').run(new Date('2026-12-29T10:00:00Z').toISOString());
    const result = await fullService.dispatchScheduledBulletins(WS, users, state, { now });
    assert.equal(result.enqueued, 1);
    const row = db.db.prepare("SELECT id FROM notification_outbox WHERE event_type = 'OPERATIONAL_BULLETIN'").get();
    const payload = db.getOutboxItemById(row.id).payload;
    const blob = JSON.stringify(payload);
    for (const sensitive of ['INTEGRA_SIGILOSA_NIVEL_1', 'INTEGRA SINTETICA DO PROCESSO', 'TEOR_SIGILOSO_NIVEL_1', 'TEOR SINTETICO DO PROCESSO', 'TAREFA_SIGILOSA_NIVEL_1', 'AGENDA_SIGILOSA_NIVEL_1']) {
      assert.equal(blob.includes(sensitive), false, `outbox não contém ${sensitive}`);
    }
    assert.match(payload.html, /Publicação com acesso restrito/);
    assert.match(payload.html, /Compromisso com acesso restrito/);
  } finally {
    db.close();
  }
});

test('R66B-NEW-02: próximo dia útil recusa acima de 9999 sem laço e migração/DJEN seguem seguros', () => {
  const started = performance.now();
  assert.equal(nextBusinessDay('9999-12-31'), null);
  const derived = derivePublicationDate('9999-12-31');
  assert.equal(derived.availableAt, '9999-12-31');
  assert.equal(derived.publishedAt, null);
  assert.equal(derived.shifted, false);
  assert.ok(performance.now() - started < 1000, 'borda 9999 responde sem laço');

  const migrated = migrate11To12({ intimations: [{ id: 'i1', externalId: 'djen:1', type: 'djen', disponibilizadoEm: '9999-12-31', publishedAt: '9999-12-31' }] });
  assert.equal(migrated.intimations[0].disponibilizadoEm, '9999-12-31');
  assert.equal(migrated.intimations[0].publishedAt, '9999-12-31');

  const target = { processes: [], intimations: [], contacts: [] };
  const djenStarted = performance.now();
  const outcome = appendDjenItem(
    { id: 'borda-9999', numeroProcesso: CNJ, data_disponibilizacao: '9999-12-31', texto: 'Teor sintético de borda.' },
    { name: 'DJEN/CNJ' },
    { monitoredTerm: { name: 'Advogada Teste', registration: 'OAB/RS 000000' }, monitoredTerms: [] },
    target
  );
  assert.equal(outcome, 'added');
  assert.equal(target.intimations[0].publishedAt, '9999-12-31');
  assert.ok(performance.now() - djenStarted < 1000, 'adaptador DJEN responde sem laço');
});

function referenceOccurrences(rule, start, from, to, max = 60) {
  const addDays = (iso, days) => {
    const date = new Date(`${iso}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  const addMonths = (iso, months) => {
    const [year, month, day] = iso.split('-').map(Number);
    const target = new Date(Date.UTC(year, month - 1 + months, 1, 12));
    const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0, 12)).getUTCDate();
    target.setUTCDate(Math.min(day, lastDay));
    return target.toISOString().slice(0, 10);
  };
  const at = index => {
    if (rule.frequency === 'daily') return addDays(start, index * rule.interval);
    if (rule.frequency === 'weekly') return addDays(start, index * 7 * rule.interval);
    if (rule.frequency === 'monthly') return addMonths(start, index * rule.interval);
    return addMonths(start, index * 12 * rule.interval);
  };
  const until = rule.until || null;
  const count = rule.count || null;
  const end = to || until;
  const dates = [];
  for (let index = 0; index < 100_000 && dates.length < max; index += 1) {
    if (count && index >= count) break;
    const cursor = at(index);
    if (until && cursor > until) break;
    if (end && cursor > end) break;
    if (!from || cursor >= from) dates.push(cursor);
  }
  return dates;
}

test('R66B-NEW-03: série antiga materializa janela atual/futura por aritmética, sem perder regras', () => {
  const window = { from: '2026-12-29', to: '2027-04-28' };
  const daily = expandOccurrences({ frequency: 'daily' }, { startDate: '2010-01-01', ...window });
  assert.equal(daily.length, 60, 'série diária antiga materializa o teto de 60');
  assert.equal(daily[0], '2026-12-29');
  const materialized = materializeSeries({ id: 'serie-antiga', title: 'Série antiga', date: '2010-01-01', recurrence: { rule: { frequency: 'daily' }, seriesId: 'serie-antiga', startDate: '2010-01-01' } }, window);
  assert.equal(materialized.length, 60);
  assert.equal(materialized[0].id, 'serie-antiga::2026-12-29');
  assert.equal(materialized.at(-1).id, 'serie-antiga::2027-02-26');

  const future = expandOccurrences({ frequency: 'daily' }, { startDate: '2010-01-01', from: '2040-01-01', to: '2040-03-31' });
  assert.equal(future.length, 60);
  assert.equal(future[0], '2040-01-01');

  const rules = [
    { frequency: 'daily', interval: 3 },
    { frequency: 'weekly', interval: 2 },
    { frequency: 'monthly', interval: 1 },
    { frequency: 'monthly', interval: 2, until: '2027-06-30' },
    { frequency: 'monthly', interval: 1, count: 60 },
    { frequency: 'yearly', interval: 1 },
    { frequency: 'yearly', interval: 1, until: '2031-12-31' }
  ];
  const starts = ['2010-01-01', '2000-01-31', '2000-02-29'];
  for (const rule of rules) {
    for (const startDate of starts) {
      const actual = expandOccurrences(rule, { startDate, from: '2026-01-01', to: '2032-12-31' });
      const expected = referenceOccurrences(rule, startDate, '2026-01-01', '2032-12-31');
      assert.deepEqual(actual, expected, `${JSON.stringify(rule)} start=${startDate}`);
    }
  }
  assert.deepEqual(expandOccurrences({ frequency: 'daily', count: 3 }, { startDate: '2010-01-01', ...window }), [], 'count já esgotado antes da janela');
  assert.deepEqual(expandOccurrences({ frequency: 'daily', until: '2012-12-31' }, { startDate: '2010-01-01', ...window }), [], 'until antes da janela');
  assert.deepEqual(
    expandOccurrences({ frequency: 'monthly' }, { startDate: '2000-01-31', from: '2026-01-01', to: '2026-04-30' }),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'],
    'âncora mensal dia 31 preservada em série antiga'
  );

  // occurrenceIndex por aritmética: exceção antiga acompanha a divisão da série.
  const oldMaster = { id: 's-antiga', title: 'Diária antiga', date: '2010-01-01', recurrence: { rule: { frequency: 'daily' }, seriesId: 's-antiga', startDate: '2010-01-01' } };
  const exception = { id: 's-antiga::2026-12-30', title: 'Exceção antiga', date: '2026-12-30', recurrence: { exceptionOf: 's-antiga', occurrenceDate: '2026-12-30' } };
  const split = applyRecurrenceEdit({
    items: [oldMaster, exception],
    masterId: 's-antiga',
    occurrenceDate: '2026-12-29',
    scope: 'following',
    patch: { date: '2026-12-30' },
    createId: () => 's-nova'
  });
  assert.equal(split.ok, true);
  const moved = split.items.find(item => item.id === 's-antiga::2026-12-30');
  assert.equal(moved.recurrence.exceptionOf, 's-nova');
  assert.equal(moved.recurrence.occurrenceDate, '2026-12-31', 'posição da exceção calculada sem varrer 6 mil dias');
  assert.equal(moved.date, '2026-12-31');
});

test('R66B-NEW-04: data ISO de tarefa/agenda valida data e hora reais e rejeita sufixo impossível ou lixo', () => {
  const validDates = ['', '2099-02-28', '2096-02-29', '2099-02-28T10:00:00-03:00', '2099-02-28T10:00:00Z', '2099-02-28T10:00:00.123+05:30', '2099-02-28T23:59:59', '2099-02-28T00:00:00'];
  for (const value of validDates) assert.equal(isValidCalendarIsoDate(value), true, `válido: ${value}`);
  const invalidDates = [
    '2099-02-28T25:99:99', '2099-02-28Tgarbage', '2099-02-28T', '2099-02-28T24:00:00',
    '2099-02-28T10:60:00', '2099-02-28T10:00:60', '2099-02-28T10:00:00+24:00',
    '2099-02-28T10:00:00+03:60', '2099-02-28T10:00:00.', '2099-02-28 10:00:00',
    '2099-02-28T10:00:00Zx', '2099-02-31', '2099-13-01', '2099-02-28T10', '2099-02-28T10:00:00.1234567890'
  ];
  for (const value of invalidDates) assert.equal(isValidCalendarIsoDate(value), false, `inválido: ${value}`);

  const task = (value, field = 'deadline') => ({ id: 't1', title: 'Tarefa t', [field]: value });
  assert.match(impossibleMomentProblem('tasks', task('2099-02-28T25:99:99')), /^Prazo da tarefa inválido em “Tarefa t”/);
  assert.match(impossibleMomentProblem('tasks', task('2099-02-28Tgarbage')), /^Prazo da tarefa inválido em “Tarefa t”/);
  assert.match(impossibleMomentProblem('tasks', task('2099-02-28T25:99:99', 'fatalDeadline')), /^Prazo fatal inválido/);
  assert.match(impossibleMomentProblem('agenda', { id: 'a1', title: 'Agenda a', date: '2099-02-28Tgarbage' }), /^Data inválida em “Agenda a”/);
  assert.equal(impossibleMomentProblem('tasks', task('2099-02-28T10:00:00-03:00')), null, 'ISO datetime válido permanece aceito');
  assert.equal(impossibleMomentProblem('tasks', task('2099-02-28')), null, 'data only válida permanece aceita');
  assert.equal(impossibleMomentProblem('tasks', task('2099-02-28T25:99:99'), { deadline: '2099-02-28T25:99:99' }), null, 'valor já gravado continua legível');
});

test('R66C-REV-02: recorrência na borda 9999-12-31 não gira nem gera data inválida', () => {
  const started = performance.now();
  assert.deepEqual(expandOccurrences({ frequency: 'daily' }, { startDate: '9999-12-31', from: '9999-12-31', to: '9999-12-31' }), ['9999-12-31']);
  assert.deepEqual(expandOccurrences({ frequency: 'daily' }, { startDate: '9999-12-30', from: '9999-12-30', to: '9999-12-31' }), ['9999-12-30', '9999-12-31']);
  for (const frequency of ['weekly', 'monthly', 'yearly']) {
    assert.deepEqual(expandOccurrences({ frequency }, { startDate: '9999-12-31', from: '9999-12-31', to: '9999-12-31' }), ['9999-12-31'], frequency);
  }
  const materialized = materializeSeries({
    id: 'serie-9999', title: 'Série 9999', date: '9999-12-31',
    recurrence: { rule: { frequency: 'daily' }, seriesId: 'serie-9999', startDate: '9999-12-31' }
  }, { from: '9999-12-31', to: '9999-12-31' });
  assert.deepEqual(materialized.map(item => item.id), ['serie-9999::9999-12-31']);
  const longWindow = expandOccurrences({ frequency: 'daily' }, { startDate: '2010-01-01', from: '9999-12-01', to: '9999-12-31' });
  assert.equal(longWindow.length, 31);
  assert.equal(longWindow.at(-1), '9999-12-31');
  const openEnded = expandOccurrences({ frequency: 'daily' }, { startDate: '9999-12-31' });
  assert.deepEqual(openEnded, ['9999-12-31']);
  for (const value of [...longWindow, ...openEnded]) assert.match(value, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(expandOccurrences({ frequency: 'monthly' }, { startDate: '9999-01-31', from: '9999-12-31', to: '9999-12-31' }), ['9999-12-31']);
  assert.deepEqual(expandOccurrences({ frequency: 'yearly' }, { startDate: '9999-01-31', from: '9999-12-31', to: '9999-12-31' }), []);
  assert.ok(performance.now() - started < 1000, 'borda 9999 responde sem laço');
});

test('R66C-REV-03: processo sigiloso vinculado restringe conclusão de tarefa e audiência por processId', async () => {
  const WS_REV = 'ws-r66c-rev';
  const users = [{ id: 'u-admin', username: 'admin', displayName: 'Admin Teste', email: 'admin@example.test', role: 'admin', status: 'active' }];
  const variants = [
    ['nivelSigilo', { nivelSigilo: 1 }],
    ['secrecyLevel', { secrecyLevel: 'Segredo de Justiça (Nível 1)' }],
    ['secrecy', { secrecy: true }],
    ['segredoJustica', { segredoJustica: true }],
    ['tag', { tags: 'segredo-de-justica' }]
  ];
  for (const [label, extra] of variants) {
    const db = new NotificationDatabase({ inMemory: true });
    try {
      db.setSetting('notifications_enabled_at', '2026-12-28T00:00:00.000Z');
      const provider = { getFromAddress: () => 'teste@example.test', checkBudget: () => ({ allowed: true }), sendEmail: async () => ({ providerMessageId: 'sintetica' }) };
      const service = new NotificationService({ db, provider, routingSecret: 'synthetic-routing-secret-test', securityManager: { listUsers: () => users }, logger: { warn() {} } });
      const proc = { id: 'proc-s', number: CNJ, scope: 'office', responsibleUserIds: ['u-admin'], ...extra };
      await service.onTasksCompleted(WS_REV, [{ id: 't1', title: 'TAREFA_SIGILOSA', process: CNJ, client: 'CLIENTE_SIGILOSO', status: 'concluida', completedAt: '2026-12-29T12:00:00Z', scope: 'office' }], { processes: [proc] });
      const taskEvent = JSON.parse(db.db.prepare("SELECT payload FROM notification_events WHERE event_type = 'TASK_COMPLETED'").get().payload);
      assert.equal(taskEvent.restricted, true, `conclusão restringe por ${label}`);
      assert.equal(taskEvent.process, '', `conclusão redige processo por ${label}`);
      const inbox = service.listTaskCompletionInbox(WS_REV, { id: 'u-admin', username: 'admin', role: 'admin' });
      assert.equal(inbox[0]?.title, 'Tarefa com acesso restrito', `inbox redige título por ${label}`);
      assert.equal(inbox[0]?.process, '', `inbox redige processo por ${label}`);
      // created_at fixo e coerente com o now injetado: o digest não depende do relógio real da execução.
      db.db.prepare("UPDATE notification_events SET created_at = ? WHERE workspace_id = ? AND event_type = 'TASK_COMPLETED'").run(new Date('2026-12-29T10:00:00Z').toISOString(), WS_REV);
      await service.dispatchTaskCompletionDigest(WS_REV, users, {}, { now: new Date('2026-12-29T22:00:00Z') });
      const outboxRow = db.db.prepare("SELECT payload FROM notification_outbox WHERE event_type = 'TASK_COMPLETED_DIGEST'").get();
      assert.ok(outboxRow?.payload, `outbox de conclusão enfileirado (${label})`);
      const outbox = outboxRow.payload;
      for (const sensitive of ['TAREFA_SIGILOSA', 'CLIENTE_SIGILOSO', CNJ]) assert.equal(outbox.includes(sensitive), false, `outbox de conclusão não contém ${sensitive} (${label})`);

      const state = { processes: [proc], agenda: [{ id: 'a1', title: 'AUD_SIGILO_VINC', processId: 'proc-s', date: '2026-12-29', time: '10:00', scope: 'office' }] };
      await service.onNewHearings(WS_REV, [state.agenda[0]]);
      const hearingEvent = JSON.parse(db.db.prepare("SELECT payload FROM notification_events WHERE event_type = 'HEARING_NEW'").get().payload);
      assert.equal(hearingEvent.processId, 'proc-s', `payload da audiência preserva processId (${label})`);
      db.db.prepare('UPDATE notification_events SET created_at = ?').run(new Date('2026-12-29T10:00:00Z').toISOString());
      await service.dispatchScheduledBulletins(WS_REV, users, state, { now: new Date('2026-12-29T15:00:00Z') });
      const row = db.db.prepare("SELECT id FROM notification_outbox WHERE event_type = 'OPERATIONAL_BULLETIN'").get();
      const bulletin = db.getOutboxItemById(row.id).payload;
      const blob = JSON.stringify(bulletin);
      assert.equal(blob.includes('AUD_SIGILO_VINC'), false, `boletim não vaza título da audiência (${label})`);
      assert.match(bulletin.html, /Compromisso com acesso restrito/, `boletim redige audiência (${label})`);
    } finally {
      db.close();
    }
  }

  // Exceção: processo particular restricted do próprio dono não redige a tarefa privada do dono.
  const recorded = [];
  const stub = Object.create(NotificationService.prototype);
  stub.db = { recordEvent: event => { recorded.push(event); return { isNew: true }; }, purgeTaskCompletionEvents() {} };
  stub.getWorkspaceUsers = async () => users;
  const ownerProc = { id: 'p-dona', number: CNJ, scope: 'private', privateOwnerUserId: 'dona', restricted: true };
  await stub.onTasksCompleted(WS_REV, [{ id: 't-priv', title: 'TAREFA_PRIVADA_DONA', process: CNJ, status: 'concluida', completedAt: '2026-12-29T12:00:00Z', scope: 'private', privateOwnerUserId: 'dona' }], { processes: [ownerProc] });
  assert.equal(recorded[0].payload.restricted, false, 'particular do dono não redige tarefa privada do dono');
  assert.equal(recorded[0].payload.title, 'TAREFA_PRIVADA_DONA');
  recorded.length = 0;
  await stub.onTasksCompleted(WS_REV, [{ id: 't-livre', title: 'TAREFA_LIVRE', process: CNJ, status: 'concluida', completedAt: '2026-12-29T12:00:00Z', scope: 'office' }], { processes: [{ id: 'proc-livre', number: CNJ, scope: 'office' }] });
  assert.equal(recorded[0].payload.restricted, false, 'processo do escritório sem sigilo não redige');
  assert.equal(recorded[0].payload.title, 'TAREFA_LIVRE');
});

const ADMIN_USERS = [{ id: 'u-admin', username: 'admin', displayName: 'Admin Teste', email: 'admin@example.test', role: 'admin', status: 'active' }];
const stubProvider = { getFromAddress: () => 'teste@example.test', checkBudget: () => ({ allowed: true }), sendEmail: async () => ({ providerMessageId: 'sintetica' }) };

async function dispatchHearingAndReadOutbox(processes, agenda) {
  const db = new NotificationDatabase({ inMemory: true });
  try {
    db.setSetting('notifications_enabled_at', '2026-12-28T00:00:00.000Z');
    const service = new NotificationService({ db, provider: stubProvider, routingSecret: 'synthetic-routing-secret-test', securityManager: { listUsers: () => ADMIN_USERS }, logger: { warn() {} } });
    await service.onNewHearings('ws-r66e-hearing', [agenda]);
    db.db.prepare('UPDATE notification_events SET created_at = ?').run(new Date('2026-12-29T10:00:00Z').toISOString());
    await service.dispatchScheduledBulletins('ws-r66e-hearing', ADMIN_USERS, { processes, agenda: [agenda] }, { now: new Date('2026-12-29T15:00:00Z') });
    const row = db.db.prepare("SELECT id FROM notification_outbox WHERE event_type = 'OPERATIONAL_BULLETIN'").get();
    return db.getOutboxItemById(row.id).payload;
  } finally {
    db.close();
  }
}

test('R66D-REV-01: outbox de audiência restrita redige process/processId/courtUnit e preserva a não restrita', async () => {
  const secretProc = { id: 'proc-s', number: CNJ, scope: 'office', responsibleUserIds: ['u-admin'], nivelSigilo: 1 };
  const secretAgenda = { id: 'a1', title: 'AUD_SIGILO_VINC', client: 'CLIENTE_AUD_SIGILOSO', process: CNJ, processId: 'proc-s', courtUnit: 'VARA_SIGILOSA', date: '2026-12-29', time: '10:00', scope: 'office' };
  const secretPayload = await dispatchHearingAndReadOutbox([secretProc], secretAgenda);
  const secretBlob = JSON.stringify(secretPayload);
  for (const sensitive of ['AUD_SIGILO_VINC', 'CLIENTE_AUD_SIGILOSO', CNJ, 'proc-s', 'VARA_SIGILOSA']) {
    assert.equal(secretBlob.includes(sensitive), false, `outbox restrito não contém ${sensitive}`);
  }
  assert.match(secretPayload.html, /Compromisso com acesso restrito/);

  const openProc = { id: 'proc-aberto', number: '5001111-00.2026.8.21.0002', scope: 'office', responsibleUserIds: ['u-admin'], nivelSigilo: 0 };
  const openAgenda = { id: 'a2', title: 'AUDIENCIA_ABERTA', process: openProc.number, processId: 'proc-aberto', courtUnit: 'VARA_ABERTA', date: '2026-12-29', time: '11:00', scope: 'office' };
  const openPayload = await dispatchHearingAndReadOutbox([openProc], openAgenda);
  const openBlob = JSON.stringify(openPayload);
  for (const expected of ['AUDIENCIA_ABERTA', openProc.number, 'proc-aberto', 'VARA_ABERTA']) {
    assert.equal(openBlob.includes(expected), true, `outbox não restrito preserva ${expected}`);
  }
});

test('R66D-REV-02: id de movimentação é opaco, mantém deduplicação e não expõe descrição no outbox', async () => {
  const db = new NotificationDatabase({ inMemory: true });
  try {
    db.setSetting('notifications_enabled_at', '2026-12-28T00:00:00.000Z');
    const service = new NotificationService({ db, provider: stubProvider, routingSecret: 'synthetic-routing-secret-test', securityManager: { listUsers: () => ADMIN_USERS }, logger: { warn() {} } });
    const proc = { id: 'proc-s', number: CNJ, scope: 'office', responsibleUserIds: ['u-admin'], nivelSigilo: 1 };
    const movement = { process: CNJ, processId: 'proc-s', date: '2026-12-29', description: 'ANDAMENTO_SIGILOSO', source: 'DataJud' };
    assert.equal((await service.onNewMovements('ws-r66e-mov', [movement], { processes: [proc] })).recorded, 1);
    assert.equal((await service.onNewMovements('ws-r66e-mov', [movement], { processes: [proc] })).recorded, 0, 'fingerprint continua deduplicando');
    const event = JSON.parse(db.db.prepare("SELECT payload FROM notification_events WHERE event_type = 'MOVEMENT_NEW'").get().payload);
    assert.match(event.id, /^mov-[0-9a-f]{16}$/);
    assert.equal(String(event.id).includes('ANDAMENTO_SIGILOSO'), false);
    assert.equal(String(event.id).includes('proc-s'), false);
    assert.equal(String(event.id).includes('2026-12-29'), false);
    db.db.prepare('UPDATE notification_events SET created_at = ?').run(new Date('2026-12-29T10:00:00Z').toISOString());
    await service.dispatchScheduledBulletins('ws-r66e-mov', ADMIN_USERS, { processes: [proc], agenda: [] }, { now: new Date('2026-12-29T15:00:00Z') });
    const row = db.db.prepare("SELECT id FROM notification_outbox WHERE event_type = 'OPERATIONAL_BULLETIN'").get();
    const payload = db.getOutboxItemById(row.id).payload;
    const blob = JSON.stringify(payload);
    for (const sensitive of ['ANDAMENTO_SIGILOSO', CNJ, 'proc-s']) assert.equal(blob.includes(sensitive), false, `outbox restrito não contém ${sensitive}`);
    assert.match(payload.html, /Movimentação em processo com acesso restrito/);
  } finally {
    db.close();
  }
});

test('R66D-REV-03: recorrência mensal e anual preserva anos 0001–0099 e a borda 9999', () => {
  assert.deepEqual(
    expandOccurrences({ frequency: 'monthly' }, { startDate: '0099-01-31', from: '0099-02-01', to: '0099-02-28' }),
    ['0099-02-28']
  );
  assert.deepEqual(
    expandOccurrences({ frequency: 'monthly' }, { startDate: '0099-01-31', limit: 4 }),
    ['0099-01-31', '0099-02-28', '0099-03-31', '0099-04-30']
  );
  for (const year of ['0001', '0050', '0099']) {
    const next = year === '0099' ? '0100' : String(Number(year) + 1).padStart(4, '0');
    assert.deepEqual(
      expandOccurrences({ frequency: 'monthly' }, { startDate: `${year}-01-31`, from: `${year}-01-31`, to: `${year}-03-31` }),
      [`${year}-01-31`, `${year}-02-28`, `${year}-03-31`],
      `mensal em ${year}`
    );
    assert.deepEqual(
      expandOccurrences({ frequency: 'yearly' }, { startDate: `${year}-02-28`, from: `${year}-01-01`, to: `${next}-12-31` }),
      [`${year}-02-28`, `${next}-02-28`],
      `anual em ${year}`
    );
  }
  assert.deepEqual(
    expandOccurrences({ frequency: 'monthly' }, { startDate: '0099-12-31', from: '0100-01-01', to: '0100-01-31' }),
    ['0100-01-31']
  );
  assert.deepEqual(
    expandOccurrences({ frequency: 'monthly' }, { startDate: '2026-01-31', limit: 3 }),
    ['2026-01-31', '2026-02-28', '2026-03-31']
  );
  assert.deepEqual(
    expandOccurrences({ frequency: 'monthly' }, { startDate: '9999-01-31', from: '9999-12-31', to: '9999-12-31' }),
    ['9999-12-31']
  );
  assert.deepEqual(
    expandOccurrences({ frequency: 'monthly' }, { startDate: '9999-12-01', from: '9999-12-01', to: '9999-12-31' }),
    ['9999-12-01']
  );
});

async function dispatchPublicationAndReadOutbox(ws, processes, intimations) {
  const db = new NotificationDatabase({ inMemory: true });
  try {
    db.setSetting('notifications_enabled_at', '2026-12-28T00:00:00.000Z');
    const service = new NotificationService({ db, provider: stubProvider, routingSecret: 'synthetic-routing-secret-test', securityManager: { listUsers: () => ADMIN_USERS }, logger: { warn() {} } });
    await service.onNewPublications(ws, intimations);
    db.db.prepare('UPDATE notification_events SET created_at = ?').run(new Date('2026-12-29T10:00:00Z').toISOString());
    await service.dispatchScheduledBulletins(ws, ADMIN_USERS, { processes, intimations, agenda: [] }, { now: new Date('2026-12-29T15:00:00Z') });
    const row = db.db.prepare("SELECT id FROM notification_outbox WHERE event_type = 'OPERATIONAL_BULLETIN'").get();
    return db.getOutboxItemById(row.id).payload;
  } finally {
    db.close();
  }
}

test('R66E-REV-01: outbox e aviso mínimo de publicação restrita não carregam CNJ/processId/proveniência', async () => {
  const secretProc = { id: 'proc-s', number: CNJ, scope: 'office', responsibleUserIds: ['u-admin'], nivelSigilo: 1 };
  const secretPub = {
    id: 'pub1', externalId: 'ext1', process: CNJ, processId: 'proc-s', scope: 'office',
    court: 'TJRS', county: 'COMARCA_SIGILOSA', courtUnit: 'VARA_SIGILOSA', actionClass: 'CLASSE_SIGILOSA', term: 'TERMO_SIGILOSO',
    text: 'TEOR_SIGILOSO_PUB', fullText: 'INTEGRA_SIGILOSA_PUB', client: 'CLIENTE_SIGILOSO_PUB'
  };
  const secretPayload = await dispatchPublicationAndReadOutbox('ws-r66e-pub', [secretProc], [secretPub]);
  const secretBlob = JSON.stringify(secretPayload);
  for (const sensitive of ['TEOR_SIGILOSO_PUB', 'INTEGRA_SIGILOSA_PUB', 'CLIENTE_SIGILOSO_PUB', 'CLASSE_SIGILOSA', 'TERMO_SIGILOSO', CNJ, 'proc-s', 'COMARCA_SIGILOSA', 'VARA_SIGILOSA', 'TJRS']) {
    assert.equal(secretBlob.includes(sensitive), false, `outbox restrito não contém ${sensitive}`);
  }
  const secretEvent = secretPayload.events.find(event => event.event_type === 'PUBLICATION_NEW');
  assert.equal(secretEvent.payload.id, 'pub1');
  assert.equal(secretEvent.payload.externalId, 'ext1');
  assert.equal(secretEvent.payload.restricted, true);
  assert.equal(secretEvent.payload.process, undefined);
  assert.equal(secretEvent.payload.processId, undefined);
  assert.match(secretPayload.html, /Publicação com acesso restrito/);
  assert.match(secretPayload.text, /Publicação com acesso restrito/);

  const openProc = { id: 'proc-aberto', number: '5001111-00.2026.8.21.0002', scope: 'office', responsibleUserIds: ['u-admin'], nivelSigilo: 0 };
  const openPub = {
    id: 'pub2', externalId: 'ext2', process: openProc.number, processId: 'proc-aberto', scope: 'office',
    court: 'TJRS', county: 'COMARCA_ABERTA', text: 'TEOR_ABERTO_PUB', fullText: 'INTEGRA_ABERTA_PUB'
  };
  const openPayload = await dispatchPublicationAndReadOutbox('ws-r66e-pub-open', [openProc], [openPub]);
  const openBlob = JSON.stringify(openPayload);
  for (const expected of [openProc.number, 'proc-aberto', 'COMARCA_ABERTA', 'TEOR_ABERTO_PUB', 'INTEGRA_ABERTA_PUB', 'ext2']) {
    assert.equal(openBlob.includes(expected), true, `outbox não restrito preserva ${expected}`);
  }
});

test('R66E-REV-02: outbox de movimento restrito redige link/url/route e preserva o não restrito', async () => {
  const restrictedLink = 'https://example.test/mov/LINK_SIGILOSO_PATH';
  const db = new NotificationDatabase({ inMemory: true });
  try {
    db.setSetting('notifications_enabled_at', '2026-12-28T00:00:00.000Z');
    const service = new NotificationService({ db, provider: stubProvider, routingSecret: 'synthetic-routing-secret-test', securityManager: { listUsers: () => ADMIN_USERS }, logger: { warn() {} } });
    const secretProc = { id: 'proc-s', number: CNJ, scope: 'office', responsibleUserIds: ['u-admin'], nivelSigilo: 1 };
    await service.onNewMovements('ws-r66e-mov-link', [{ process: CNJ, processId: 'proc-s', date: '2026-12-29', description: 'ANDAMENTO_SIGILOSO', source: 'PJe', link: restrictedLink }], { processes: [secretProc] });
    db.db.prepare("UPDATE notification_events SET payload = json_set(payload, '$.url', ?) WHERE event_type = 'MOVEMENT_NEW'").run(restrictedLink);
    db.db.prepare('UPDATE notification_events SET created_at = ?').run(new Date('2026-12-29T10:00:00Z').toISOString());
    await service.dispatchScheduledBulletins('ws-r66e-mov-link', ADMIN_USERS, { processes: [secretProc], agenda: [] }, { now: new Date('2026-12-29T15:00:00Z') });
    const row = db.db.prepare("SELECT id FROM notification_outbox WHERE event_type = 'OPERATIONAL_BULLETIN'").get();
    const payload = db.getOutboxItemById(row.id).payload;
    const blob = JSON.stringify(payload);
    for (const sensitive of ['LINK_SIGILOSO_PATH', CNJ, 'proc-s', 'ANDAMENTO_SIGILOSO']) assert.equal(blob.includes(sensitive), false, `outbox restrito de movimento não contém ${sensitive}`);
    const movementEvent = payload.events.find(event => event.event_type === 'MOVEMENT_NEW');
    assert.equal(movementEvent.payload.link, '');
    assert.equal(movementEvent.payload.url, '');
    assert.equal(movementEvent.payload.restricted, true);
    assert.match(payload.html, /Movimentação em processo com acesso restrito/);
  } finally {
    db.close();
  }

  const openDb = new NotificationDatabase({ inMemory: true });
  try {
    openDb.setSetting('notifications_enabled_at', '2026-12-28T00:00:00.000Z');
    const service = new NotificationService({ db: openDb, provider: stubProvider, routingSecret: 'synthetic-routing-secret-test', securityManager: { listUsers: () => ADMIN_USERS }, logger: { warn() {} } });
    const openProc = { id: 'proc-aberto', number: '5001111-00.2026.8.21.0002', scope: 'office', responsibleUserIds: ['u-admin'] };
    const openLink = 'https://example.test/mov/LINK_ABERTO_PATH';
    await service.onNewMovements('ws-r66e-mov-open', [{ process: openProc.number, processId: 'proc-aberto', date: '2026-12-29', description: 'ANDAMENTO_ABERTO', source: 'PJe', link: openLink }], { processes: [openProc] });
    openDb.db.prepare('UPDATE notification_events SET created_at = ?').run(new Date('2026-12-29T10:00:00Z').toISOString());
    await service.dispatchScheduledBulletins('ws-r66e-mov-open', ADMIN_USERS, { processes: [openProc], agenda: [] }, { now: new Date('2026-12-29T15:00:00Z') });
    const row = openDb.db.prepare("SELECT id FROM notification_outbox WHERE event_type = 'OPERATIONAL_BULLETIN'").get();
    const openBlob = JSON.stringify(openDb.getOutboxItemById(row.id).payload);
    for (const expected of [openLink, openProc.number, 'ANDAMENTO_ABERTO']) assert.equal(openBlob.includes(expected), true, `outbox não restrito de movimento preserva ${expected}`);
  } finally {
    openDb.close();
  }
});

test('P2-R70A-01: inbox HTTP redige tarefa restrita por nível/flag/tag/processo vinculado para admin e colaboradora', async () => {
  const CNJ_SELF = '5007000-11.2026.8.21.0001';
  const CNJ_NIVEL = '5007000-22.2026.8.21.0002';
  const CNJ_TAG = '5007000-33.2026.8.21.0003';
  const CNJ_OPEN = '5007000-44.2026.8.21.0004';
  const COLAB_PASSWORD = 'Senha-Colab-QA70B-2026!';
  const context = await office();
  try {
    let res = await fetch(context.url('/api/auth/users'), { headers: { Cookie: context.headers.Cookie } });
    const admin = (await res.json()).users.find(user => user.username === 'titular.r39');
    assert.ok(admin?.id, 'admin titular localizado');

    res = await postJson(context.url('/api/auth/register'), {
      username: 'colab.qa70b',
      displayName: 'Colaboradora QA70B',
      email: 'colab.qa70b@example.test',
      password: COLAB_PASSWORD,
      officeRoleId: 'associate',
      memberKind: 'lawyer'
    }, context.headers);
    assert.equal(res.status, 200, await res.clone().text());
    const registration = await res.json();
    res = await postJson(context.url('/api/auth/register/verify'), { setupToken: registration.setupToken, skipMfa: true });
    assert.equal(res.status, 200, await res.clone().text());

    res = await fetch(context.url('/api/auth/users'), { headers: { Cookie: context.headers.Cookie } });
    const colab = (await res.json()).users.find(user => user.username === 'colab.qa70b');
    assert.ok(colab?.id, 'colaboradora cadastrada');
    res = await postJson(context.url('/api/auth/users/manage'), { userId: colab.id, status: 'active', password: PASSWORD }, context.headers);
    assert.equal(res.status, 200, await res.clone().text());

    const loginRes = await postJson(context.url('/api/auth/login'), { username: 'colab.qa70b', password: COLAB_PASSWORD });
    const login = await loginRes.json();
    assert.equal(loginRes.status, 200, JSON.stringify(login));
    const colabHeaders = { Cookie: loginRes.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': login.csrfToken };

    res = await fetch(context.url('/api/office'), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...context.headers },
      body: JSON.stringify({ accessMode: 'enforced' })
    });
    assert.equal(res.status, 200, await res.text());

    const processes = [
      { id: 'proc-self', number: CNJ_SELF, scope: 'office', client: 'CLIENTE_PROC_SELF_QA70B', responsibleUserIds: [admin.id], assignedTeamIds: [] },
      { id: 'proc-nivel', number: CNJ_NIVEL, scope: 'office', client: 'CLIENTE_PROC_NIVEL_QA70B', responsibleUserIds: [admin.id], assignedTeamIds: [], nivelSigilo: 1 },
      { id: 'proc-tag', number: CNJ_TAG, scope: 'office', client: 'CLIENTE_PROC_TAG_QA70B', responsibleUserIds: [admin.id], assignedTeamIds: [], tags: 'segredo-de-justica' },
      { id: 'proc-aberto', number: CNJ_OPEN, scope: 'office', client: 'CLIENTE_PROC_ABERTO_QA70B', responsibleUserIds: [admin.id], assignedTeamIds: [] }
    ];
    const openTasks = [
      { id: 't-self-nivel', title: 'TAREFA_RESTRITA_NIVEL_QA70B', client: 'CLIENTE_RESTRITO_NIVEL_QA70B', status: 'andamento', priority: 'normal', process: CNJ_SELF, processId: 'proc-self', nivelSigilo: 1, assigneeUserId: colab.id, followerUserIds: [admin.id] },
      { id: 't-self-flag', title: 'TAREFA_RESTRITA_FLAG_QA70B', client: 'CLIENTE_RESTRITO_FLAG_QA70B', status: 'andamento', priority: 'normal', process: '', processId: '', restricted: true, assigneeUserId: colab.id, followerUserIds: [admin.id] },
      { id: 't-self-tag', title: 'TAREFA_RESTRITA_TAG_QA70B', client: 'CLIENTE_RESTRITO_TAG_QA70B', status: 'andamento', priority: 'normal', process: CNJ_SELF, processId: 'proc-self', tags: 'segredo-de-justica', assigneeUserId: colab.id, followerUserIds: [admin.id] },
      { id: 't-proc-nivel', title: 'TAREFA_RESTRITA_PROC_NIVEL_QA70B', client: 'CLIENTE_RESTRITO_PROC_NIVEL_QA70B', status: 'andamento', priority: 'normal', process: CNJ_NIVEL, processId: 'proc-nivel', assigneeUserId: colab.id, followerUserIds: [admin.id] },
      { id: 't-proc-tag', title: 'TAREFA_RESTRITA_PROC_TAG_QA70B', client: 'CLIENTE_RESTRITO_PROC_TAG_QA70B', status: 'andamento', priority: 'normal', process: CNJ_TAG, processId: 'proc-tag', assigneeUserId: colab.id, followerUserIds: [admin.id] },
      { id: 't-open-proc', title: 'TAREFA_ABERTA_PROCESSO_QA70B', client: 'CLIENTE_ABERTO_PROCESSO_QA70B', status: 'andamento', priority: 'normal', process: CNJ_OPEN, processId: 'proc-aberto', assigneeUserId: colab.id, followerUserIds: [admin.id] },
      { id: 't-open-client', title: 'TAREFA_ABERTA_CLIENTE_QA70B', client: 'CLIENTE_ABERTO_CLIENTE_QA70B', status: 'andamento', priority: 'normal', process: '', processId: '', assigneeUserId: colab.id, followerUserIds: [admin.id] }
    ];
    await context.save(state => ({ ...state, processes, tasks: openTasks }));

    for (const process of processes) {
      const current = await context.state();
      res = await postJson(context.url(`/api/processes/${process.id}/access-grants`), {
        userId: colab.id, reason: 'Concessão sintética QA70B', expectedRevision: current.revision
      }, context.headers);
      const grant = await res.json();
      assert.equal(res.status, 200, `${process.id}: ${JSON.stringify(grant)}`);
    }

    const completedAt = new Date().toISOString();
    await context.save(state => ({
      ...state,
      tasks: state.tasks.map(task => ({ ...task, status: 'concluida', completedAt }))
    }));

    const expectedIds = openTasks.map(task => task.id);
    const readInbox = async headers => {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const inboxRes = await fetch(context.url('/api/notifications/inbox'), { headers: { Accept: 'application/json', ...headers } });
        assert.equal(inboxRes.status, 200);
        const body = await inboxRes.json();
        const items = Array.isArray(body.notifications) ? body.notifications : [];
        if (expectedIds.every(id => items.some(item => item.taskId === id))) return items;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail('inbox não recebeu todas as notificações de conclusão');
    };
    const restrictedSensitive = [
      ['t-self-nivel', ['TAREFA_RESTRITA_NIVEL_QA70B', 'CLIENTE_RESTRITO_NIVEL_QA70B', CNJ_SELF]],
      ['t-self-flag', ['TAREFA_RESTRITA_FLAG_QA70B', 'CLIENTE_RESTRITO_FLAG_QA70B']],
      ['t-self-tag', ['TAREFA_RESTRITA_TAG_QA70B', 'CLIENTE_RESTRITO_TAG_QA70B', CNJ_SELF]],
      ['t-proc-nivel', ['TAREFA_RESTRITA_PROC_NIVEL_QA70B', 'CLIENTE_RESTRITO_PROC_NIVEL_QA70B', CNJ_NIVEL]],
      ['t-proc-tag', ['TAREFA_RESTRITA_PROC_TAG_QA70B', 'CLIENTE_RESTRITO_PROC_TAG_QA70B', CNJ_TAG]]
    ];
    const inspect = async (label, headers) => {
      const items = await readInbox(headers);
      const blob = JSON.stringify(items);
      for (const [taskId, sensitive] of restrictedSensitive) {
        const item = items.find(entry => entry.taskId === taskId);
        assert.ok(item, `${label} recebeu notificação de ${taskId}`);
        assert.equal(item.title, 'Tarefa com acesso restrito', `${label} redige título de ${taskId}`);
        assert.equal(item.process, '', `${label} redige processo de ${taskId}`);
        for (const value of sensitive) {
          assert.equal(blob.includes(value), false, `${label} inbox não contém ${value} (${taskId})`);
          assert.equal(JSON.stringify(item).includes(value), false, `${label} notificação não contém ${value} (${taskId})`);
        }
      }
      const openProc = items.find(entry => entry.taskId === 't-open-proc');
      assert.ok(openProc, `${label} recebeu notificação aberta com processo`);
      assert.equal(openProc.title, 'TAREFA_ABERTA_PROCESSO_QA70B', `${label} preserva título aberto`);
      assert.equal(openProc.process, CNJ_OPEN, `${label} preserva processo aberto`);
      assert.ok(openProc.detail.includes(CNJ_OPEN), `${label} preserva processo no detalhe aberto`);
      const openClient = items.find(entry => entry.taskId === 't-open-client');
      assert.ok(openClient, `${label} recebeu notificação aberta com cliente`);
      assert.equal(openClient.title, 'TAREFA_ABERTA_CLIENTE_QA70B', `${label} preserva título aberto sem processo`);
      assert.equal(openClient.process, '', `${label} mantém processo vazio no aberto`);
      assert.ok(openClient.detail.includes('CLIENTE_ABERTO_CLIENTE_QA70B'), `${label} preserva cliente no detalhe aberto`);
    };
    await inspect('admin', context.headers);
    await inspect('colaboradora', colabHeaders);
  } finally {
    await context.end();
  }
});

test('P4-R70C-01: título literal em tarefa aberta sem processo não sobre-redige a inbox HTTP e restrição real segue redigida', async () => {
  const CNJ_REMOVIDO = '5008000-11.2026.8.21.0001';
  const context = await office();
  try {
    let res = await fetch(context.url('/api/auth/users'), { headers: { Cookie: context.headers.Cookie } });
    const admin = (await res.json()).users.find(user => user.username === 'titular.r39');
    assert.ok(admin?.id, 'admin titular localizado');
    const proc = { id: 'proc-restringe-removido', number: CNJ_REMOVIDO, scope: 'office', client: 'CLIENTE_PROCESSO_RESTRITO_QA70D', responsibleUserIds: [admin.id], assignedTeamIds: [], nivelSigilo: 1 };
    const tasks = [
      { id: 't-open-titulo-literal', title: 'Tarefa com acesso restrito', client: 'CLIENTE_ABERTO_TITULO_LITERAL_QA70D', status: 'andamento', priority: 'normal', process: '', processId: '', assigneeUserId: admin.id, followerUserIds: [] },
      { id: 't-restrita-origem-removida', title: 'TAREFA_RESTRIDA_ORIGEM_REMOVIDA_QA70D', client: 'CLIENTE_RESTRITO_ORIGEM_REMOVIDA_QA70D', status: 'andamento', priority: 'normal', process: CNJ_REMOVIDO, processId: proc.id, assigneeUserId: admin.id, followerUserIds: [] }
    ];
    await context.save(state => ({ ...state, processes: [proc], tasks }));
    const completedAt = new Date().toISOString();
    await context.save(state => ({ ...state, tasks: state.tasks.map(task => ({ ...task, status: 'concluida', completedAt })) }));
    const expectedIds = tasks.map(task => task.id);
    const readInbox = async () => {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const inboxRes = await fetch(context.url('/api/notifications/inbox'), { headers: { Accept: 'application/json', ...context.headers } });
        assert.equal(inboxRes.status, 200);
        const body = await inboxRes.json();
        const items = Array.isArray(body.notifications) ? body.notifications : [];
        if (expectedIds.every(id => items.some(item => item.taskId === id))) return items;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail('inbox não recebeu as notificações de conclusão');
    };
    await readInbox();
    // Processo de origem removido depois da conclusão: a restrição não é mais rederivável pela tarefa atual.
    await context.save(state => ({ ...state, processes: state.processes.filter(item => item.id !== proc.id) }));
    const items = await readInbox();
    const blob = JSON.stringify(items);
    const openLiteral = items.find(item => item.taskId === 't-open-titulo-literal');
    assert.ok(openLiteral, 'tarefa aberta com título literal presente na inbox');
    assert.equal(openLiteral.title, 'Tarefa com acesso restrito', 'título literal preservado');
    assert.equal(openLiteral.process, '', 'processo permanece vazio');
    assert.ok(openLiteral.detail.includes('CLIENTE_ABERTO_TITULO_LITERAL_QA70D'), 'cliente preservado no detalhe da tarefa aberta');
    assert.ok(openLiteral.detail.includes('Concluída por'), 'ator preservado no detalhe da tarefa aberta');

    const stillRestricted = items.find(item => item.taskId === 't-restrita-origem-removida');
    assert.ok(stillRestricted, 'tarefa restrita presente na inbox');
    assert.equal(stillRestricted.title, 'Tarefa com acesso restrito', 'título redigido');
    assert.equal(stillRestricted.process, '', 'processo redigido');
    assert.equal(stillRestricted.detail.includes('Concluída por'), true, 'ator preservado na redigida');
    for (const sensitive of ['TAREFA_RESTRIDA_ORIGEM_REMOVIDA_QA70D', 'CLIENTE_RESTRITO_ORIGEM_REMOVIDA_QA70D', 'CLIENTE_PROCESSO_RESTRITO_QA70D', CNJ_REMOVIDO]) {
      assert.equal(blob.includes(sensitive), false, `inbox não contém ${sensitive}`);
    }
  } finally {
    await context.end();
  }
});
