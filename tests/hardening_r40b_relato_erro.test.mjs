/**
 * Rodada 40B — relato de erro.
 * R40A-P2-05 (falso sucesso), R40A-P2-06 (redação), R40A-P3-02 (prévia igual ao registro) e R40A-P3-07 (limite por pessoa).
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { buildErrorReportCode as clientCode, buildErrorReportPayload } from '../js/core/error-report.js';
import { redactErrorReportText as redact } from '../js/core/error-report-text.js';
import { buildErrorReportCode as serverCode, normalizeErrorReport, redactErrorReportText as serverRedact } from '../lib/admin/error-report.mjs';
import { officeWithMembers } from './r40b-office.mjs';

const SECRET = 'S3gr3do-R40B';
const LEAKS = [
  [`{"password":"${SECRET} com espaço","ok":true}`, '{"password":"[removido]","ok":true}'],
  [`{\\"senha\\":\\"${SECRET} com espaço\\",\\"n\\":1}`, '{\\"senha\\":\\"[removido]\\",\\"n\\":1}'],
  [`{"tokens":["${SECRET}","outro ${SECRET}"],"n":1}`, '{"tokens":[removido],"n":1}'],
  [`Authorization: Basic ${SECRET}==`, 'Authorization: Basic [removido]'],
  [`Proxy-Authorization: Digest username="maria", response="${SECRET}"`, 'Proxy-Authorization: [removido]'],
  [`falhou com Basic ${SECRET}Zz==`, 'falhou com Basic [removido]'],
  [`Bearer ${SECRET}`, 'Bearer [removido]'],
  [`AUTH_ENCRYPTION_KEY=${SECRET} ao iniciar`, 'AUTH_ENCRYPTION_KEY: [removido] ao iniciar'],
  [`csrfToken=${SECRET}`, 'csrfToken: [removido]'],
  [`{ 'x-api-key': '${SECRET} x', Accept: 'json' }`, "{ 'x-api-key': '[removido]', Accept: 'json' }"],
  [`GET https://exemplo.test/x?access_token=${SECRET}`, 'GET https://exemplo.test/x?access_token: [removido]'],
  ['token abc.def', 'token [removido]'],
  [`a senha é ${SECRET}.`, 'a senha é [removido].'],
  [`Set-Cookie: a=1; Path=/, sid=${SECRET}; HttpOnly`, 'Set-Cookie: [removido]'],
  [`cookie=a=1; sid=${SECRET} | fim`, 'cookie: [removido] | fim'],
  [`curl -H 'Cookie: a=1; sid=${SECRET}' https://exemplo.test`, "curl -H 'Cookie: [removido]' https://exemplo.test"],
  [`https://maria:${SECRET}@exemplo.test/x`, 'https://[credencial removida]@exemplo.test/x'],
  ['cliente 52998224725 sem cadastro', 'cliente [CPF removido] sem cadastro'],
  ['cliente 12345678900 sem cadastro', 'cliente [número com 11 dígitos removido] sem cadastro'],
  ['C:\\Users\\Maria Silva\\Documentos\\Caso João.pdf: acesso negado', '[caminho removido]: acesso negado'],
  ['at f (C:\\Users\\Maria Silva\\app\\server.mjs:10:5)', 'at f ([caminho removido]:10:5)'],
  ["pasta 'C:\\Users\\Maria Silva' não existe", "pasta '[caminho removido]' não existe"],
  ['\\\\servidor\\Casos da Maria\\peça.docx sumiu', '[caminho removido] sumiu'],
  ['/Users/Maria Silva/Área/x.js:3', '[caminho removido]:3'],
  ['processo 5000000-00.2026.8.21.0001', 'processo [CNJ removido]']
];
const KEPT = [
  'Token expirado. Entre de novo.',
  'A senha deve ter 12 caracteres.',
  'Unexpected token < in JSON at position 0',
  'keyboard: ABNT2',
  'chave do processo inválida',
  'sessão expirada: entre de novo',
  '{"hasPassword":true,"token":null}',
  'GET /api/state 409 revision=12',
  'erro em js/portal.js?v=3.6.1:88:12',
  'gravado em 2026-12-25T10:00:00Z',
  'ATR-20261225-DEADBEEF'
];

test('R40A-P2-06: segredos, cookies, CPF e caminhos saem do relato, e o texto útil fica', () => {
  for (const [input, expected] of LEAKS) {
    assert.equal(redact(input), expected, input);
    assert.ok(!redact(input).includes(SECRET), input);
  }
  for (const input of KEPT) assert.equal(redact(input), input);
  assert.equal(serverRedact, redact, 'O servidor usa a mesma função da tela.');
});

test('R40A-P2-06: redigir de novo não muda o texto, inclusive cortado no limite', () => {
  const pieces = [...LEAKS.map(([input]) => input), ...KEPT, '"', "'", '[', '{', ':', '=', '\\', 'senha', 'cookie:', '\n'];
  let seed = 40;
  const next = max => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
  for (let round = 0; round < 4000; round += 1) {
    const input = Array.from({ length: 1 + next(5) }, () => pieces[next(pieces.length)]).join(['', ' ', '\n', ', '][next(4)]);
    const max = 20 + next(200);
    const once = redact(input, { max });
    assert.equal(redact(once, { max }), once, JSON.stringify({ input, max }));
  }
});

test('R40A-P2-06: texto longo e repetitivo é redigido sem travar', () => {
  const started = performance.now();
  for (const piece of ['a.', 'C:\\a b\\', '"token":"', '/home/a b/', 'token ', '-----BEGIN KEY-----', "Cookie: '", '://a:']) {
    redact(piece.repeat(Math.ceil(20_000 / piece.length)));
  }
  assert.ok(performance.now() - started < 5000);
});

test('R40A-P3-02: a prévia, o código e o dia são os mesmos na tela e no servidor', async () => {
  const at = '2026-12-26T01:30:00.000Z'; // 22h30 do dia 25 em Brasília
  const inputs = [...LEAKS.map(([message]) => ({ scope: 'Tela', message, details: message })), { message: 'só a mensagem' }, { scope: 'x '.repeat(200), message: 'y '.repeat(1500), details: 'senha: z '.repeat(900) }];
  for (const input of inputs) {
    const preview = await buildErrorReportPayload({ ...input, date: new Date(at) });
    // O servidor recebe a prévia, não o texto original.
    const report = normalizeErrorReport({ scope: preview.scope, message: preview.message, details: preview.details }, { now: () => at });
    assert.deepEqual([report.code, report.scope, report.message, report.details], [preview.code, preview.scope, preview.message, preview.details]);
    assert.match(preview.code, /^ATR-20261225-/);
    assert.equal(preview.provisional, false);
    assert.ok(!JSON.stringify(preview).includes('$1'), 'Nenhum marcador de substituição aparece no texto.');
  }
  const fields = { scope: 'a', message: 'b', details: 'c', date: new Date(at) };
  assert.equal((await clientCode(fields)).code, serverCode(fields));
});

test('R40A-P2-05 e R40A-P3-07: o relato só diz que foi guardado quando foi; o limite é por pessoa', async () => {
  const { context, people } = await officeWithMembers(['associada']);
  try {
    const { titular, associada } = people;
    const system = path.join(context.dataDirectory, 'system');
    const file = path.join(system, 'error-reports.json');
    const send = (person, message) => person.post('/api/system/error-report', { scope: 'Tela', message });
    const stored = async () => JSON.parse(await readFile(file, 'utf8')).reports.map(report => report.message);
    const preserved = async () => (await readdir(system)).filter(name => name.startsWith('error-reports.corrupt-'));

    let res = await send(titular, 'normal');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).stored, true);
    assert.deepEqual(await stored(), ['normal']);

    // Arquivo cortado no meio: o conteúdo é guardado à parte e o registro recomeça.
    const truncated = (await readFile(file, 'utf8')).slice(0, 60);
    await writeFile(file, truncated);
    res = await send(titular, 'depois do corte');
    assert.equal((await res.json()).stored, true);
    assert.deepEqual(await stored(), ['depois do corte']);
    let [copy, ...others] = await preserved();
    assert.equal(others.length, 0);
    assert.equal(await readFile(path.join(system, copy), 'utf8'), truncated);

    // Uma pasta no lugar do arquivo (EISDIR) também é guardada com o que tem dentro.
    await rm(file);
    await mkdir(file);
    await writeFile(path.join(file, 'dentro.txt'), 'conteúdo');
    res = await send(titular, 'depois da pasta');
    assert.equal((await res.json()).stored, true);
    assert.deepEqual(await stored(), ['depois da pasta']);
    copy = (await preserved()).find(name => name !== copy);
    assert.equal(await readFile(path.join(system, copy, 'dentro.txt'), 'utf8'), 'conteúdo');

    // Sem lugar para gravar e sem e-mail: a resposta é de erro, e a tentativa não gasta o limite.
    const saved = await readFile(file, 'utf8');
    await rm(system, { recursive: true });
    await writeFile(system, 'ocupado');
    res = await send(titular, 'sem gravação');
    const failure = await res.json();
    assert.equal(res.status, 503);
    assert.deepEqual([failure.ok, failure.stored], [false, false]);
    assert.match(failure.message, /não foi registrado nem enviado/);
    await rm(system);
    await mkdir(system);
    await writeFile(file, saved);

    // Já foram 3 aceitos; mais 17 completam os 20 da hora.
    for (let index = 0; index < 17; index += 1) assert.equal((await send(titular, `m${index}`)).status, 200);
    res = await send(titular, 'excedente');
    assert.equal(res.status, 429);
    const wait = Number(res.headers.get('retry-after'));
    assert.ok(wait > 0 && wait <= 3600, `Retry-After: ${wait}`);
    assert.equal((await send(associada, 'de outra pessoa')).status, 200, 'O limite de uma pessoa não bloqueia as outras.');
  } finally {
    await context.stop();
  }
});
