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
