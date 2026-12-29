/**
 * Rodadas 41B a 41H — importação de planilha: R39F-F-06, R39F-F-11, R41A-P2-02, R41A-P2-03, R41A-P2-04, R41A-P3-01 a 05,
 * REV41B-BLK-01, REV41B-OBS-01, 03, 04 e 09, REV41C-OBS-02, 03, 04, 06 e 07, REV41D-BLK-01, REV41D-OBS-03, REV41E-BLK-01,
 * REV41E-OBS-01, 02, 03 e 05, REV41F-BLK-01, REV41F-OBS-01 a 05 e
 * REV41G-OBS-01 a 04.
 * A leitura usa a função do servidor; a gravação usa o importador, o Store e o servidor reais.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import * as XLSX from 'xlsx';

import { createContactsFeature } from '../js/features/contacts.js';
import { createImporterFeature, decodeCsv, unusedColumnsNotice } from '../js/features/importer.js';
import { createTasksFeature } from '../js/features/tasks.js';
import { isFillerDocument, normalizeContactDocument } from '../js/core/contact-identity.js';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { scenario } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';
import { OTHERS, checkSheet, drawOnePerson, drawSheets } from './r41f-planilhas.mjs';

const CASE_1 = '5001111-12.2099.8.21.0001';
const CASE_2 = '5002222-12.2099.8.21.0001';
const read = (...lines) => parseUploadedSpreadsheet({ filename: 'teste.csv', content: lines.join('\n') });
const people = ({ contacts }) => contacts.map(({ name, document, mobile }) => [name, document, mobile]);

test('R39F-F-06 e R41A-P3-01: planilha só de contatos não cria processo nem tarefa', async () => {
  const official = await read('Nome;CPF/CNPJ;Telefone / WhatsApp;E-mail;Cidade;Estado;Profissão', 'Ana Teste;000.000.001-91;(51) 90000-0001;ana@example.test;Porto Alegre;RS;Dentista', 'Bia Teste;000.000.002-72;(51) 90000-0002;bia@example.test;Canoas;RS;Aposentada');
  assert.deepEqual([official.processes, official.tasks, official.notices, official.unusedColumns], [[], [], [], []]);
  assert.deepEqual(official.contacts.map(item => [item.name, item.document, item.mobile, item.email, item.city, item.state, item.profession]), [
    ['Ana Teste', '000.000.001-91', '(51) 90000-0001', 'ana@example.test', 'Porto Alegre', 'RS', 'Dentista'], ['Bia Teste', '000.000.002-72', '(51) 90000-0002', 'bia@example.test', 'Canoas', 'RS', 'Aposentada']
  ]);
  for (const column of ['Cidade', 'Etapa', 'Fase', 'Assunto', 'Número', 'Protocolo', 'Título de eleitor', 'Título', 'Atividade', 'Prazo', 'Vencimento', 'Classe']) {
    for (const value of ['123', 'Valor Teste', '10/01/2099']) {
      const { processes, tasks, contacts } = await read(`Nome;Telefone;${column}`, `Ana Teste;5190000001;${value}`);
      assert.deepEqual([processes.length, tasks.length, contacts.length], [0, 0, 1], `${column}: ${value}`);
    }
  }
  const both = await read('Nome;Telefone;Atividade;Prazo', 'Ana Teste;5190000001;Dentista;10/01/2099');
  assert.equal(both.tasks.length, 0);
});

test('R39F-F-06: processo nasce de número válido, em qualquer coluna de número, ou da coluna própria', async () => {
  for (const [header, value, number] of [
    ['Número do Processo', CASE_1, CASE_1], ['Nº do processo', CASE_1, CASE_1], ['Processo', '50001', '50001'], ['CNJ', CASE_1, CASE_1],
    ['Número', CASE_1, CASE_1], ['Protocolo', CASE_1, CASE_1], ['Número Processo', `${CASE_1}   (ABC1)`, CASE_1]
  ]) {
    const { processes } = await read(`${header};Cliente;Cidade`, `${value};Ana Teste;Canoas`);
    assert.deepEqual(processes.map(item => [item.number, item.client]), [[number, 'Ana Teste']], header);
  }
  assert.equal((await read(`Número Processo;Cliente`, `${CASE_1}   (ABC1);Ana Teste`)).processes[0].caseFolder, 'ABC1');
  // O modelo oficial aceita processo ainda sem número, e a tarefa ou o contato sem processo não cria um.
  const model = await read('Número do Processo;Nome do Cliente;Tribunal / Comarca;Tipo de Ação;Etapa', `${CASE_1};Ana Teste;TJRS;Cobrança;Inicial`, ';Bia Teste;TJRS;Cobrança;');
  assert.deepEqual(model.processes.map(item => item.number), [CASE_1, '']);
  assert.equal((await read('Título da Tarefa;Processo;Cliente;Data Limite', 'Ligar;;Ana Teste;2099-01-02')).processes.length, 0);
  assert.equal((await read('Nome;Processo;Cidade', 'Ana Teste;não possui;Canoas')).processes.length, 0);
});

test('R41A-P3-01: tarefas continuam sendo lidas do modelo oficial e de listas com título e data', async () => {
  for (const header of ['Título da Tarefa;Processo;Cliente;Data Limite', 'Tarefa;Processo;Cliente;Prazo', 'Título;Processo;Cliente;Vencimento', 'Compromisso;Processo;Cliente;Data']) {
    const { tasks } = await read(header, `Elaborar petição;${CASE_1};Ana Teste;2099-01-02`);
    assert.deepEqual(tasks.map(item => [item.title, item.process, item.client, item.deadline]), [['Elaborar petição', CASE_1, 'Ana Teste', '2099-01-02']], header);
  }
});

test('R41A-P2-02: o documento separa homônimos e reúne o mesmo contato; sem documento, ninguém some calado', async () => {
  const different = await read('Nome;CPF;Telefone', 'José Teste;1;11', 'José Teste;2;22', 'JOSE TESTE;3;33');
  assert.deepEqual([people(different), different.notices], [[['José Teste', '1', '11'], ['José Teste', '2', '22'], ['JOSE TESTE', '3', '33']], []]);
  const same = await read('Nome;CPF;Telefone;E-mail', 'José Teste;000.000.001-91;;', 'José T.;00000000191;11;jose@example.test');
  assert.deepEqual(same.contacts.map(item => [item.name, item.mobile, item.email]), [['José Teste', '11', 'jose@example.test']]);
  const withoutDocument = await read('Nome;Telefone;Cidade', 'José Teste;11;Canoas', 'José Teste;22;Canoas', 'José Teste;33;Esteio');
  assert.equal(withoutDocument.contacts.length, 3);
  assert.match(withoutDocument.notices.join(' '), /1 nome aparece em mais de um contato.*importados separados/);
  const mixed = await read('Nome;CPF;Telefone', 'José Teste;1;11', 'José Teste;;22');
  assert.equal(mixed.contacts.length, 2);
  assert.match(mixed.notices.join(' '), /importados separados/);
  // O mesmo cliente em vários processos continua sendo um contato, e a pessoa é avisada.
  const cases = await read('Processo;Cliente;Comarca', `${CASE_1};Ana Teste;Canoas`, `${CASE_2};Ana Teste;Esteio`);
  assert.deepEqual([cases.processes.length, cases.contacts.length], [2, 1]);
  assert.match(cases.notices.join(' '), /1 linha repete o nome/);
});

test('R41A-P2-02: muitos homônimos sem documento não deixam a leitura lenta', async () => {
  const started = performance.now();
  const { contacts } = await read('Nome;Telefone', ...Array.from({ length: 40_000 }, (_, index) => `José Teste;${index + 1}`));
  assert.equal(contacts.length, 40_000);
  assert.ok(performance.now() - started < 8_000, `${Math.round(performance.now() - started)} ms`);
});

test('R41A-P2-02: nome com milhares de acentos na planilha não para o servidor', async () => {
  const accents = '\u0301\u0316'.repeat(10_000);
  const started = performance.now();
  const { contacts } = await read('Nome;Telefone', ...Array.from({ length: 5 }, (_, index) => `Cliente ${accents};5199999000${index}`));
  assert.ok(contacts.length >= 1);
  assert.ok(performance.now() - started < 2_000, `${Math.round(performance.now() - started)} ms`);
});

test('R41A-P2-03: coluna de nome parecido nunca toma o lugar do nome, do telefone nem do e-mail, em qualquer posição', async () => {
  for (const [column, value] of [
    ['Contato de emergência', 'Mãe da Ana'], ['Tipo de cliente', 'Pessoa física'], ['E-mail do cliente', 'outro@example.test'], ['Número do cliente', '77'], ['Cliente desde', '2020'],
    ['Telefone da mãe', '5190000009'], ['E-mail do responsável', 'mae@example.test'], ['Nome da mãe', 'Mãe da Ana'], ['Nome completo da mãe', 'Mãe da Ana'], ['CPF do cônjuge', '9'], ['Título de eleitor', '123']
  ]) {
    for (const header of [[column, 'Nome', 'CPF', 'Celular', 'E-mail'], ['Nome', 'CPF', 'Celular', 'E-mail', column]]) {
      const cells = { [column]: value, Nome: 'Ana Teste', CPF: '1', Celular: '11', 'E-mail': 'ana@example.test' };
      const { contacts, processes, tasks } = await read(header.join(';'), header.map(title => cells[title]).join(';'));
      assert.deepEqual(contacts.map(item => [item.name, item.document, item.mobile, item.email]), [['Ana Teste', '1', '11', 'ana@example.test']], header.join(';'));
      assert.deepEqual([processes.length, tasks.length], [0, 0], column);
    }
  }
  // Sem a coluna certa, o dado de outra pessoa também não é usado; o complemento comum é.
  const alone = await read('Nome;Telefone da mãe;E-mail do responsável;Telefone', 'Ana Teste;5190000009;mae@example.test;');
  assert.deepEqual(alone.contacts.map(item => [item.mobile, item.email]), [['', '']]);
  assert.equal((await read('Nome;Telefone principal', 'Ana Teste;11')).contacts[0].mobile, '11');
});

test('R41A-P3-04: “Nome completo” e “Razão social” viram contato, e a falta de coluna é explicada', async () => {
  assert.deepEqual(people(await read('Nome completo;CPF', 'Ana Teste;1')), [['Ana Teste', '1', '']]);
  assert.deepEqual(people(await read('Razão social;CNPJ', 'Empresa Teste;2')), [['Empresa Teste', '2', '']]);
  const empty = await read('Foo;Bar', '1;2');
  assert.equal(empty.contacts.length + empty.processes.length + empty.tasks.length, 0);
  assert.match(empty.notices[0], /faltam as colunas.*“Razão social”.*“Número do processo”.*“Título da tarefa”/);
});

test('R41A-P3-02: aspas protegem quebra de linha e separador em todo o arquivo; aspa sem fim não engole o resto', async () => {
  assert.deepEqual(people(await read('Nome;Endereço;Telefone', '"Ana; Teste";"Rua A, 1', 'linha 2";11', 'Bia Teste;Rua B;22')), [['Ana; Teste', '', '11'], ['Bia Teste', '', '22']]);
  assert.deepEqual(people(await read('"Nome","Endereço; cidade","Telefone"', 'Ana Teste,Rua A,11')), [['Ana Teste', '', '11']]);
  assert.deepEqual(people(await read('Nome;Nota;Telefone', 'Ana "Nina" Teste;"disse ""oi""";11')), [['Ana "Nina" Teste', '', '11']]);
  assert.deepEqual(people(await read('Nome;Telefone;Nota', 'Ana Teste;11;"sem fim', 'Bia Teste;22;', 'Caio Teste;33;')).map(([name]) => name), ['Ana Teste', 'Bia Teste', 'Caio Teste']);
  assert.deepEqual(people(await parseUploadedSpreadsheet({ filename: 'a.csv', content: 'Nome;Telefone\r\nAna Teste;11\r\n\r\nBia Teste;22\r\n' })).length, 2);
});

test('R41A-P3-03: CSV em UTF-8, em Windows-1252 e em UTF-16 chega com os acentos certos', () => {
  const text = 'Nome;Cidade\nJosé Conceição;São João';
  const cp1252 = Uint8Array.from(text, character => character.charCodeAt(0));
  assert.equal(decodeCsv(new TextEncoder().encode(text)), text);
  assert.equal(decodeCsv(new TextEncoder().encode(`\uFEFF${text}`)), text);
  assert.equal(decodeCsv(cp1252), text);
  assert.equal(decodeCsv(new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))), text);
  // REV41B-OBS-09: a mesma codificação com os bytes na ordem inversa.
  assert.equal(decodeCsv(new Uint8Array(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]))), text);
});

function element() {
  const names = new Set(['hidden']);
  return { innerHTML: '', textContent: '', value: '', classList: { add: name => names.add(name), remove: name => names.delete(name), contains: name => names.has(name), toggle: (name, on) => { if (on) names.add(name); else names.delete(name); } } };
}

/** Importador de verdade sobre a aba, com a leitura feita pelo servidor. */
function importerOf(tab, person) {
  const elements = Object.fromEntries(['importerPreviewCard', 'importerFileList', 'importerNotices', 'importerFileInput'].map(id => [id, element()]));
  const toasts = [];
  const contacts = createContactsFeature({ store: tab.store });
  const tasks = createTasksFeature({ store: tab.store });
  const feature = createImporterFeature({
    store: tab.store, documentRef: { getElementById: id => elements[id] || null }, showToast: (message, type) => toasts.push([type || '', message]),
    secureFetch: (route, options) => person.post(route, JSON.parse(options.body)),
    upsertProcess: record => tab.feature.upsertExternalProcess(record), upsertContact: (record, options) => contacts.upsertExternalContact(record, options),
    contactDocumentNotice: list => contacts.importDocumentNotice(list), contactAmbiguousNames: list => contacts.importAmbiguousNames(list), upsertTask: record => tasks.upsertExternalTask(record)
  });
  const file = (content, name = 'planilha.csv') => ({ name, arrayBuffer: async () => new TextEncoder().encode(content).buffer });
  return { feature, elements, toasts, upload: (...contents) => feature.handleUpload(contents.map((content, index) => file(content, `planilha-${index}.csv`))) };
}

const PROCESSES = ['Número do Processo;Cliente;Tribunal;Tipo de Ação;Tarefa;Data Limite', `${CASE_1};Ana Teste;TJRS;Cobrança;Elaborar petição;2099-01-02`, `${CASE_2};Bia Teste;TJRS;Cobrança;;`].join('\n');
const CONTACTS = ['Nome;CPF;Telefone', 'José Teste;1;11', 'José Teste;2;22', 'José Teste;;33', 'José Teste;;44'].join('\n');

test('R41A-P2-04, R39F-F-11 e R41A-P3-05: a mensagem, a auditoria e o acervo dizem o mesmo, para cada papel e modo; repetir não duplica', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    await inBothModes(async mode => {
      for (const role of ['associada', 'secretaria', 'gestor']) {
        const where = `${mode}/${role}`;
        await write({ audit: [] });
        const tab = await openTab(members[role], context.url);
        for (const pass of ['primeira', 'repetida']) {
          const { feature, elements, toasts, upload } = importerOf(tab, members[role]);
          await upload(PROCESSES, CONTACTS);
          assert.match(elements.importerNotices.innerHTML, /planilha-1\.csv: 1 nome aparece/, where);
          assert.equal(await feature.commit(), true, `${where}: ${JSON.stringify(toasts)}`);
          const state = await stored();
          assert.deepEqual([state.processes.length, state.contacts.length, state.tasks.length], [2, 6, 1], `${where}, ${pass}`);
          assert.equal(state.contacts.filter(item => item.name === 'José Teste').length, 4, where);
          assert.deepEqual(toasts.at(-1), ['success', 'Importação concluída: 2 processos, 6 contatos e 1 tarefa importados!'], `${where}, ${pass}`);
          assert.equal(toasts.some(([, message]) => /descartada/.test(message)), false, `${where}: sucesso não fala em descarte`);
          assert.equal(elements.importerPreviewCard.classList.contains('hidden'), true, where);
          const entries = state.audit.filter(entry => entry.action === 'Importação de planilha concluída');
          // A auditoria enviada pela tela da secretaria não é aceita pelo servidor; ela não a lê nem a escreve.
          assert.equal(entries.length, role === 'secretaria' ? 0 : pass === 'primeira' ? 1 : 2, where);
          if (entries.length) assert.match(entries[0].detail, /^2 processos, 6 contatos e 1 tarefa importados de 2 arquivos/, where);
        }
        // Quem importou continua vendo tudo depois de recarregar.
        const { state } = await members[role].state();
        assert.deepEqual([state.processes.length, state.contacts.length, state.tasks.length], [2, 6, 1], where);
      }
    });
  }, ['associada', 'secretaria', 'gestor']);
});

test('R41A-P2-04: o que o servidor recusa aparece na mensagem, na revisão e na auditoria, e não conta como importado', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    await inBothModes(async mode => {
      const enforced = mode === 'enforced';
      const hidden = { id: 'p-alheio', number: CASE_2, client: '', scope: 'office', assignmentStatus: 'assigned', responsibleUserIds: [members.gestor.id] };
      await write({ audit: [], processes: [hidden] });
      let { feature, elements, toasts, upload } = importerOf(await openTab(members.associada, context.url), members.associada);
      await upload(['Título da Tarefa;Processo;Cliente;Data Limite', `Do outro;${CASE_2};;2099-01-02`, `Minha;${CASE_1};Ana Teste;2099-01-03`].join('\n'), `Nome;CPF\nBia Teste;5`);
      assert.equal(await feature.commit(), true);
      let state = await stored();
      const [entry] = state.audit.filter(item => item.action === 'Importação de planilha concluída');
      if (enforced) {
        assert.deepEqual(state.tasks.map(item => item.title), ['Minha']);
        assert.match(toasts.at(-1).join(' '), /^warning Importação concluída com pendências: 1 processo, 2 contatos e 1 tarefa; 2 registros não gravados por falta de acesso\.$/);
        assert.match(elements.importerNotices.innerHTML, /Não foram gravados: 1 processo e 1 tarefa, porque seu acesso não permite/);
        assert.equal(elements.importerPreviewCard.classList.contains('hidden'), false, 'a revisão continua aberta');
        assert.match(entry.detail, /^1 processo, 2 contatos e 1 tarefa importados.*; 2 registros não gravados por falta de acesso/);
      } else {
        assert.equal(state.tasks.length, 2);
        assert.equal(toasts.at(-1)[0], 'success');
        assert.doesNotMatch(entry.detail, /não gravado/);
      }
      // Nada gravado: nem mensagem de sucesso, nem auditoria.
      await write({ audit: [], processes: [hidden] });
      ({ feature, elements, toasts, upload } = importerOf(await openTab(members.associada, context.url), members.associada));
      await upload(`Processo;Tarefa\n${CASE_2};Do outro`);
      assert.equal(await feature.commit(), !enforced);
      state = await stored();
      if (enforced) {
        assert.equal(state.tasks.length, 0);
        assert.deepEqual(toasts.at(-1), ['error', 'Nada foi importado. Confira o motivo na revisão.']);
        assert.match(elements.importerNotices.innerHTML, /^<p>Nada foi importado: seu acesso não permite/);
        assert.equal(state.audit.some(item => /Importação/.test(item.action)), false);
      }
    });
  }, ['associada', 'gestor']);
});

test('REV40J-OBS-06: a importação de JSON conta o que ficou gravado, e cancelar a planilha diz que foi descartada', async () => {
  const portal = await readFile(new URL('../js/portal.js', import.meta.url), 'utf8');
  const block = portal.slice(portal.indexOf('async importJson(file) {'), portal.indexOf('exportJson(data, filename) {'));
  assert.ok(block.indexOf('await Store.flush()') < block.indexOf('savedAndRefused(Store, records)'), 'conta depois de gravar');
  assert.ok(block.indexOf('savedAndRefused(Store, records)') < block.indexOf("Store.audit('Arquivo importado'"), 'a auditoria usa a contagem conferida');
  assert.doesNotMatch(block, /imported\+\+/);
  const tab = { store: { state: { processes: [], contacts: [], tasks: [] } }, feature: {} };
  const { feature, toasts } = importerOf(tab, null);
  feature.data = { processes: [], contacts: [], tasks: [] };
  feature.cancel();
  assert.deepEqual(toasts, [['', 'Importação descartada.']]);
});

/** Uma linha lida com a coluna `title` no lugar da coluna `replaces` do modelo, e a coluna ambígua da R41A-P2-03 junto. */
async function readTitle(replaces, title, value, extra = null, extraFirst = false) {
  const cells = { Tarefa: 'Ligar', Processo: CASE_1, Cliente: 'Ana Teste', 'Data Limite': '2099-01-02' };
  delete cells[replaces];
  const columns = [...Object.entries(cells), [title, value]];
  if (extra) columns[extraFirst ? 'unshift' : 'push'](extra);
  const result = await read(columns.map(([name]) => name).join(';'), columns.map(([, cell]) => cell).join(';'));
  const { tasks: [job], processes: [lawsuit], contacts } = result;
  return { job, lawsuit, names: contacts.map(item => item.name), unused: result.unusedColumns, notices: result.notices };
}
const AMBIGUOUS = [null, ['Contato de emergência', 'Mãe da Ana'], ['Tipo de cliente', 'Pessoa física'], ['E-mail do cliente', 'outro@example.test']];

test('REV41B-BLK-01: os títulos que a versão anterior lia continuam valendo, com e sem coluna de nome parecido', async () => {
  const expected = { job: 'Ligar', number: CASE_1, client: 'Ana Teste', deadline: '2099-01-02', court: 'eproc' };
  for (const [replaces, field, value, titles] of [
    ['Data Limite', 'deadline', '2099-03-04', ['Prazo Fatal', 'Prazo Final', 'Prazo (data)', 'Vencimento em', 'Data/Prazo', 'Prazo para contestar', 'Vencimento do prazo', 'Data do vencimento', 'Prazos']],
    ['Processo', 'number', CASE_2, ['Processo nº', 'Processo n°', 'Num. Processo', 'Nr. Processo', 'Processo Número', 'Processo Principal', 'Processo de origem', 'CNJ do processo', 'Processo/Autos', 'Autos nº', 'Cód. Processo', 'Dados do processo judicial']],
    ['Tarefa', 'job', 'Elaborar petição', ['Tarefa/Compromisso', 'Tarefa a fazer', 'Assunto da tarefa', 'Compromisso/Tarefa', 'Tarefa (descrição)', 'Descrição do compromisso']],
    ['Cliente', 'client', 'Bia Teste', ['Nome Cliente', 'Cliente/Autor', 'Cliente Principal', 'Contato Principal', 'Nome Contato', 'Autor(es)', 'Cliente - Nome', 'Nome ou Razão Social do Cliente', 'Parte Autora/Cliente']],
    ['', 'court', 'Canoas', ['Vara/Comarca', 'UF/Comarca', 'Comarca/UF', 'Vara e Comarca', 'Órgão/Vara', 'Cidade/Comarca']]
  ]) {
    for (const title of titles) {
      for (const extra of AMBIGUOUS) {
        for (const extraFirst of [false, true]) {
          const { job, lawsuit, names, unused } = await readTitle(replaces, title, value, extra, extraFirst);
          const where = `${title}${extra ? ` com ${extra[0]}` : ''}`;
          const wanted = { ...expected, [field]: field === 'court' ? `TJRS · ${value}` : value };
          assert.deepEqual({ job: job?.title, number: lawsuit?.number, client: lawsuit?.client, deadline: job?.deadline, court: lawsuit?.court }, wanted, where);
          assert.deepEqual([job.process, job.client, names], [wanted.number, wanted.client, [wanted.client]], where);
          assert.deepEqual(unused, extra && !/E-mail/.test(extra[0]) ? [extra[0]] : [], where);
        }
      }
    }
  }
});

test('REV41B-BLK-01: a coluna mais precisa vale, e a data ou o número de outra coisa não entra no lugar', async () => {
  // "Data" sozinha pode ser a do cadastro: o prazo tem preferência. Prazo que não é data não esconde o que é.
  for (const [header, cells, deadline] of [
    ['Data;Prazo Fatal', '2020-01-01;2099-03-04', '2099-03-04'], ['Prazo em dias;Prazo fatal', '15;2099-03-04', '2099-03-04'], ['Prazo;Vencimento', '15 dias;2099-03-04', '2099-03-04'],
    ['Vencimento do contrato;Prazo final', '2098-01-01;2099-03-04', '2099-03-04'], ['Vencimento do contrato', '2098-01-01', ''], ['Prazo prescricional', '2098-01-01', ''], ['Prazo;Data', '15 dias;2020-01-01', '']
  ]) assert.equal((await read(`Tarefa;${header}`, `Ligar;${cells}`)).tasks[0].deadline, deadline, header);
  for (const [header, cells, number] of [
    ['Processo;Processo de origem', `;${CASE_2}`, ''], ['Processo Principal;Autos', `${CASE_2};${CASE_1}`, CASE_1], ['Observação do processo', `Ver ${CASE_2}`, undefined], ['Processo principal', 'não há', undefined],
    ['Processo Principal', `${CASE_2} (ABC1)`, CASE_2], ['Processo;CNJ do processo', `Cível;${CASE_2}`, CASE_2]
  ]) assert.equal((await read(`Cliente;Vara;Classe;${header}`, `Ana Teste;;;${cells}`)).processes[0]?.number, number || undefined, header);
  // Cliente com telefone na coluna "Contato": o título composto do cliente é o mais preciso.
  assert.equal((await read('Processo;Contato;Cliente/Autor', `${CASE_1};5190000001;Ana Teste`)).processes[0].client, 'Ana Teste');
});

test('REV41B-BLK-01: conferir as palavras dos títulos não deixa lenta uma planilha com colunas demais', async () => {
  const columns = 200_000;
  const started = performance.now();
  const wide = await parseUploadedSpreadsheet({ filename: 'larga.csv', content: `Cliente/Autor;${Array.from({ length: columns }, (_, index) => `Processo dos autos x${index}`).join(';')}\nPessoa Teste;${'a;'.repeat(columns)}` });
  assert.equal(wide.contacts[0].name, 'Pessoa Teste');
  assert.ok(performance.now() - started < 12_000, `${Math.round(performance.now() - started)} ms`);
});

test('REV41B-BLK-01: a revisão lista as colunas com dados que ficaram de fora, mesmo quando há linha importada', async () => {
  const result = await read('Tarefa;Prazo;Vencimento do contrato;Anotação;Vazia;Telefone;Telefone', 'Ligar;2099-01-02;2098-01-01;Texto;;11;22', 'Escrever;31/02/2099;;;;;');
  assert.deepEqual(result.unusedColumns, ['Vencimento do contrato', 'Anotação', 'Telefone', 'Telefone (2)']);
  assert.equal(result.tasks.length, 2);
  assert.match(result.notices.join(' '), /1 tarefa tem na coluna de prazo um texto que não é uma data válida\. Ela será importada sem prazo/);
  // Contato com duas colunas de mesmo título: a segunda não apaga a primeira.
  const twice = await read('Nome;Telefone;Telefone', 'Ana Teste;11;');
  assert.deepEqual([twice.contacts[0].mobile, twice.unusedColumns], ['11', []]);
  // Coluna reconhecida que não coube em nenhum registro também aparece.
  assert.deepEqual((await read('Nome;Telefone;Classe;Prazo', 'Ana Teste;11;Cível;2099-01-02')).unusedColumns, ['Classe', 'Prazo']);
  assert.deepEqual((await read('Foo;Bar', '1;2')).unusedColumns, ['Foo', 'Bar']);

  assert.equal(unusedColumnsNotice([]), '');
  assert.equal(unusedColumnsNotice(['Prazo X']), 'A coluna “Prazo X” tem dados que não serão importados. Se precisar deles, use no título um nome do modelo e envie de novo.');
  assert.match(unusedColumnsNotice(Array.from({ length: 14 }, (_, index) => `C${index}`)), /^14 colunas .*“C11” e mais 2\. Se/);

  await scenario(async ({ context, people: members, write }) => {
    await write({ audit: [] });
    const { feature, elements, upload } = importerOf(await openTab(members.gestor, context.url), members.gestor);
    await upload('Tarefa;Prazo;Vencimento do contrato\nLigar;2099-01-02;2098-01-01');
    assert.match(elements.importerNotices.innerHTML, /A coluna “Vencimento do contrato” tem dados que não serão importados/);
    assert.equal(elements.importerNotices.classList.contains('hidden'), false);
    feature.cancel();
    await upload('Nome;Nota <b>\nAna Teste;x', 'Nome;Telefone\nBia Teste;11');
    assert.match(elements.importerNotices.innerHTML, /planilha-0\.csv: A coluna “Nota &lt;b&gt;”/);
    assert.doesNotMatch(elements.importerNotices.innerHTML, /planilha-1/);
  }, ['gestor']);
});

test('REV41B-OBS-01: texto no lugar do documento não junta pessoas, e o mesmo documento com nomes diferentes é avisado', async () => {
  for (const filler of ['Não informado', '000.000.000-00', '00.000.000/0000-00', '111.111.111-11', 'N/A', '-', 'CPF 000.000.000-00', '0']) {
    const { contacts, notices } = await read('Nome;CPF', `Zélia Teste;${filler}`, `Bia Teste;${filler}`, `Caio Teste;${filler}`);
    assert.deepEqual([contacts.map(item => [item.name, item.document]), notices], [[['Zélia Teste', ''], ['Bia Teste', ''], ['Caio Teste', '']], []], filler);
  }
  const shared = await read('Nome;CPF;Telefone', 'Zélia Teste;000.000.001-91;', 'Bia Teste;00000000191;11', 'ZELIA TESTE;000.000.001-91;');
  assert.deepEqual(people(shared), [['Zélia Teste', '000.000.001-91', '11']]);
  assert.match(shared.notices.join(' '), /^O mesmo CPF ou CNPJ está com nomes diferentes: 000\.000\.001-91 \(“Zélia Teste”, “Bia Teste”\)\. .*Se forem pessoas diferentes, corrija o documento/);
  assert.deepEqual((await read('Nome;CPF', 'Zélia Teste;000.000.001-91', 'ZELIA  TESTE;00000000191')).notices, []);

  await scenario(async ({ context, people: members, read: stored, write }) => {
    const zelia = document => ({ id: 'zelia', name: 'Zélia Teste', document, contactRole: 'cliente', scope: 'office' });
    for (const [document, content, names, notice] of [
      ['Não informado', 'Nome;CPF\nBia Teste;Não informado', ['Bia Teste', 'Zélia Teste'], /CPF” tem dados que não serão importados/],
      ['000.000.000-00', 'Nome;CPF\nBia Teste;000.000.000-00', ['Bia Teste', 'Zélia Teste'], /CPF” tem dados/],
      ['000.000.001-91', 'Nome;CPF\nBia Teste;00000000191', ['Zélia Teste'], /nomes diferentes: 000\.000\.001-91 \(“Zélia Teste”, “Bia Teste”\)/],
      ['000.000.002-72', 'Nome;CPF\nBia Teste;00000000191', ['Bia Teste', 'Zélia Teste'], /^$/]
    ]) {
      await write({ audit: [], contacts: [zelia(document)] });
      const { feature, elements, upload } = importerOf(await openTab(members.gestor, context.url), members.gestor);
      await upload(content);
      assert.match(elements.importerNotices.innerHTML, notice, document);
      assert.equal(await feature.commit(), true);
      assert.deepEqual((await stored()).contacts.map(item => item.name).sort(), names, document);
    }
    // Em dois arquivos do mesmo envio, também.
    await write({ audit: [] });
    const { elements, upload } = importerOf(await openTab(members.gestor, context.url), members.gestor);
    await upload('Nome;CPF\nZélia Teste;00000000191', 'Nome;CPF\nBia Teste;00000000191');
    assert.match(elements.importerNotices.innerHTML, /nomes diferentes/);
  }, ['gestor']);
});

test('REV41B-OBS-03 e 04: homônimo já cadastrado sem documento não recebe o de outra pessoa, e a linha sem documento não se junta à que tem', async () => {
  await scenario(async ({ context, people: members, read: stored, write }) => {
    const jose = more => ({ id: 'jose', name: 'José Teste', contactRole: 'cliente', scope: 'office', ...more });
    for (const [label, registered, lines, expected] of [
      ['só o nome em comum', [jose()], ['José Teste;1;', 'José Teste;2;'], ['', '1', '2']],
      ['só o nome em comum, uma linha', [jose()], ['José Teste;1;11'], ['', '1']],
      ['mesmo telefone, dois documentos', [jose({ mobile: '11' })], ['José Teste;1;11', 'José Teste;2;11'], ['', '1', '2']],
      ['mesmo telefone, um documento', [jose({ mobile: '11' })], ['José Teste;1;11'], ['1']],
      ['documento de preenchimento e mesmo telefone', [jose({ mobile: '11', document: 'Não informado' })], ['José Teste;1;11'], ['1']],
      ['com documento e sem, nesta ordem', [], ['José Teste;1;', 'José Teste;;'], ['', '1']],
      ['sem documento e com, nesta ordem', [], ['José Teste;;', 'José Teste;1;'], ['', '1']],
      ['com documento e sem, mesmo telefone', [], ['José Teste;1;11', 'José Teste;;11'], ['', '1']]
    ]) {
      await write({ audit: [], contacts: registered });
      const tab = await openTab(members.gestor, context.url);
      for (const pass of ['primeira', 'repetida']) {
        const { feature, elements, upload } = importerOf(tab, members.gestor);
        await upload(['Nome;CPF;Telefone', ...lines].join('\n'));
        if (/e sem|e com/.test(label)) assert.match(elements.importerNotices.innerHTML, /1 nome aparece em mais de um contato.*importados separados/, label);
        assert.equal(await feature.commit(), true, label);
        assert.deepEqual((await stored()).contacts.map(item => item.document || '').sort(), expected, `${label}, ${pass}`);
      }
    }
  }, ['gestor']);
});

const PLAIN = ['Ana Teste', 'Bia Teste', 'Caio Teste', 'Davi Teste'];

test('REV41C-OBS-02: a coluna no plural é quantidade, e não número: só vale com número CNJ', async () => {
  for (const title of ['Nº de processos', 'Processos', 'Número de processos', 'N° processos', 'Num. Processos', 'Processos nº', 'Qtd. de processos', 'Total de processos', 'Processos judiciais']) {
    for (const extra of ['', ';Valor', ';Classe']) {
      const counts = ['3', '3', '1', '0'].map((count, index) => `${PLAIN[index]};5190000000${index};${count}${extra ? ';100' : ''}`);
      const result = await read(`Nome;Telefone;${title}${extra}`, ...counts);
      assert.deepEqual([result.processes, result.tasks, result.contacts.map(item => item.name)], [[], [], PLAIN], `${title}${extra}`);
      assert.ok(result.unusedColumns.includes(title), `${title}: a revisão diz que a coluna não foi usada`);
    }
    // Com número CNJ, a coluna é do processo; a quantidade em outra linha continua fora, e é avisada.
    const mixed = await read(`Cliente;${title}`, `Ana Teste;${CASE_1}`, 'Bia Teste;3', `Caio Teste;${CASE_2.replace(/\D/g, '')}`);
    assert.deepEqual(mixed.processes.map(item => [item.number, item.client]), [[CASE_1, 'Ana Teste'], [CASE_2.replace(/\D/g, ''), 'Caio Teste']], title);
    assert.match(mixed.notices.join(' '), new RegExp(`Em parte das linhas, há dados que não serão importados: “${title.replace('.', '\\.')}” \\(1 linha\\)`), title);
  }
  // No singular, vale o número próprio do escritório; zero não é número de processo.
  for (const title of ['Processo', 'Nº do processo', 'Processo(s)']) {
    const own = await read(`Nome;Telefone;${title}`, 'Ana Teste;11;50001', 'Bia Teste;22;123/2020', 'Caio Teste;33;0', 'Davi Teste;44;000');
    assert.deepEqual(own.processes.map(item => [item.number, item.client]), [['50001', 'Ana Teste'], ['123/2020', 'Bia Teste']], title);
  }
  // A quantidade não esconde a coluna que tem o número.
  assert.deepEqual((await read('Cliente;Nº de processos;Processo principal', `Ana Teste;3;${CASE_1}`)).processes.map(item => item.number), [CASE_1]);
  const several = await read('Cliente;Processos', `Ana Teste;${CASE_1} e ${CASE_2}`, `Bia Teste;${CASE_1} (${CASE_1})`);
  assert.match(several.notices.join(' '), /1 linha tem mais de um número de processo na mesma célula, e só o primeiro será importado/);
});

test('REV41C-OBS-03: prazo sem tarefa, datas diferentes e linha sem registro são avisados, linha a linha', async () => {
  const orphan = await read('Tarefa;Processo;Cliente;Prazo', `Ligar;${CASE_1};Ana Teste;2099-01-02`, `;${CASE_2};Bia Teste;2099-01-03`, `;${CASE_2};Bia Teste;`);
  assert.deepEqual([orphan.tasks.length, orphan.processes.length, orphan.unusedColumns], [1, 3, []]);
  assert.match(orphan.notices.join('\n'), /^1 linha tem prazo sem o título da tarefa, e esse prazo não será importado\. Informe a tarefa/m);
  assert.doesNotMatch(orphan.notices.join('\n'), /Em parte das linhas/, 'o mesmo prazo não é avisado duas vezes');
  assert.match((await read('Tarefa;Cliente;Prazo', 'Ligar;Ana Teste;', ';Ana Teste;2099-01-03', ';Ana Teste;15 dias')).notices.join('\n'), /^2 linhas têm prazo sem o título da tarefa, e esses prazos não/m);

  const dates = await read('Tarefa;Prazo;Vencimento', 'Ligar;;2099-01-05', 'Escrever;2099-01-02;2099-01-03', 'Conferir;2099-01-02;02/01/2099');
  assert.deepEqual([dates.tasks.map(item => item.deadline), dates.unusedColumns], [['2099-01-05', '2099-01-02', '2099-01-02'], []]);
  assert.deepEqual(dates.notices, ['1 tarefa tem datas diferentes em mais de uma coluna de prazo, e só uma será importada. Por exemplo, em “Escrever”, vale 02/01/2099, de “Prazo”, e não 03/01/2099, de “Vencimento”. Confira antes de importar.']);

  const nameless = await read('Nome;CPF;Telefone', 'Ana Teste;1;11', ';2;22', ';;33', ';-;');
  assert.equal(nameless.contacts.length, 1);
  assert.deepEqual(nameless.notices, ['2 linhas têm dados, mas não geraram nenhum registro, porque falta o nome, o número do processo ou o título da tarefa. Complete a planilha e envie de novo.']);
  assert.match((await read('Nome;CPF', ';2')).notices.join(' '), /^1 linha tem dados, mas não gerou nenhum registro/, 'com a coluna certa e a célula vazia, o aviso não diz que falta coluna');

  // Qualquer outra coluna aproveitada só em parte das linhas também é avisada; resposta vazia não conta.
  const phones = await read('Nome;Telefone;Celular;Processo', 'Ana Teste;11;;não possui', 'Bia Teste;22;33;-', `Caio Teste;;44;${CASE_1}`);
  assert.deepEqual(phones.notices, ['Em parte das linhas, há dados que não serão importados: “Telefone” (1 linha). Confira essas linhas na planilha.']);
  const same = await read('Nome;CPF;Telefone', 'Ana Teste;000.000.001-91;11', 'Ana Teste;000.000.001-91;22', 'Ana Teste;000.000.001-91;');
  assert.deepEqual(same.notices, ['1 linha repete o CPF ou CNPJ de outra, com telefone, e-mail ou cidade diferente. Vale o que aparece primeiro na planilha.']);
  // Planilha comum, sem perda, não ganha aviso.
  assert.deepEqual((await read('Título da Tarefa;Processo;Cliente;Data Limite', `Ligar;${CASE_1};Ana Teste;2099-01-02`, 'Escrever;;;')).notices, []);

  await scenario(async ({ context, people: members, write }) => {
    await write({ audit: [] });
    const { elements, upload } = importerOf(await openTab(members.gestor, context.url), members.gestor);
    await upload(`Tarefa;Processo;Prazo\nLigar <b>;${CASE_1};2099-01-02\n;${CASE_2};2099-01-03`);
    assert.match(elements.importerNotices.innerHTML, /1 linha tem prazo sem o título da tarefa/);
  }, ['gestor']);
});

test('REV41C-OBS-04: “Dt.” vale como data, e a coluna alternativa é lida quando a principal está vazia', async () => {
  for (const title of ['Dt. Prazo', 'Dt Vencimento', 'DT_PRAZO', 'Dt. do Vencimento', 'Dt. Limite', 'Dt. Prazo Fatal']) {
    const { tasks, unusedColumns } = await read(`Tarefa;${title}`, 'Ligar;2099-03-04');
    assert.deepEqual([tasks[0].deadline, unusedColumns], ['2099-03-04', []], title);
  }
  assert.equal((await read('Processo;Cliente;Dt. Distribuição', `${CASE_1};Ana Teste;2020-01-02`)).processes[0].registeredAt, '2020-01-02');
  assert.equal((await read('Tarefa;Dt. do contrato', 'Ligar;2099-03-04')).tasks[0].deadline, '');
  for (const header of ['Data Limite;Prazo Fatal', 'Prazo;Prazo', 'Prazo;Prazo Final', 'Prazo Fatal;Prazo', 'Data Limite;Dt. Prazo']) {
    const { tasks, notices, unusedColumns } = await read(`Tarefa;${header}`, 'Ligar;;2099-03-04', 'Escrever;2099-05-06;');
    assert.deepEqual([tasks.map(item => item.deadline), notices, unusedColumns], [['2099-03-04', '2099-05-06'], [], []], header);
  }
  const phones = await read('Nome;Telefone;Telefone;CPF;CPF do cliente', 'Ana Teste;;11;;1', 'Bia Teste;22;;2;');
  assert.deepEqual([people(phones), phones.unusedColumns], [[['Ana Teste', '1', '11'], ['Bia Teste', '2', '22']], []]);
  // Recusados de propósito, e listados na revisão.
  for (const [title, value] of [['Prazo do contrato', '2099-03-04'], ['Prazo de garantia', '2099-03-04'], ['Vencimento do contrato', '2099-03-04'], ['Tarefa pendente', 'Sim'], ['Processo administrativo', '123/2020']]) {
    const { tasks, processes, unusedColumns } = await read(`Tarefa;Cliente;${title}`, `Ligar;Ana Teste;${value}`);
    assert.deepEqual([tasks[0].title, tasks[0].deadline, processes.length, unusedColumns], ['Ligar', '', 0, [title]], title);
  }
});

test('REV41C-OBS-06: com o título inteiro preenchido, o título composto menos preciso não passa à frente', async () => {
  for (const header of [['Prazo', 'Prazo Fatal'], ['Data Limite', 'Prazo Fatal'], ['Cliente', 'Nome do contato principal'], ['Processo', 'Processo judicial nº']]) {
    for (const reverse of [false, true]) {
      const cells = /Prazo/.test(header[1]) ? ['2099-01-02', '2099-03-04'] : header[0] === 'Cliente' ? ['Ana Teste', 'Bia Teste'] : [CASE_1, CASE_2];
      const order = reverse ? [1, 0] : [0, 1];
      const { tasks: [job] } = await read(`Tarefa;${order.map(index => header[index]).join(';')}`, `Ligar;${order.map(index => cells[index]).join(';')}`);
      assert.equal([job.deadline, job.client, job.process].find(Boolean), cells[0], `${header} ${reverse}`);
    }
  }
});

test('REV41C-OBS-06: os limites da leitura dos títulos valem, conferidos pelo resultado e não pelo relógio', async () => {
  // Título composto depois da última coluna de um programa de planilhas não é lido; o título inteiro é.
  const wide = (position, title) => `Tarefa;${';'.repeat(position - 2)}${title}\nLigar;${';'.repeat(position - 2)}2099-01-02`;
  const deadlineAt = async (position, title) => (await parseUploadedSpreadsheet({ filename: 'larga.csv', content: wide(position, title) })).tasks[0].deadline;
  assert.deepEqual(await Promise.all([[16_384, 'Data fatal do prazo'], [16_385, 'Data fatal do prazo'], [16_385, 'Vencimento']].map(args => deadlineAt(...args))), ['2099-01-02', '', '2099-01-02']);
  // Frase no lugar do título: até 80 caracteres é título.
  const long = 'Data fatal do prazo'.padEnd(81, ' ').replace(/ {2}/g, ' .');
  for (const [title, deadline] of [[long.slice(0, 80), '2099-01-02'], [`${long.slice(0, 80)}.`, '']]) {
    assert.equal((await read(`Tarefa;${title}`, 'Ligar;2099-01-02')).tasks[0].deadline, deadline, String(title.length));
  }
  // Numerar títulos repetidos não recomeça a contagem a cada um: 4.000 iguais custariam 8 milhões de consultas.
  const columns = 4_000;
  const { has } = Set.prototype;
  let lookups = 0;
  let parsed;
  Set.prototype.has = function counted(value) { lookups += 1; return has.call(this, value); };
  try {
    parsed = parseUploadedSpreadsheet({ filename: 'repetida.csv', content: `Nome${';Nota'.repeat(columns)}\nAna Teste${';x'.repeat(columns)}` });
    parsed = await parsed;
  } finally {
    Set.prototype.has = has;
  }
  assert.deepEqual([parsed.unusedColumns.length, parsed.unusedColumns.at(-1)], [columns, `Nota (${columns})`]);
  assert.ok(lookups < columns * 100, `${lookups} consultas`);
});

test('REV41C-OBS-07: zero numérico no XLSX vale como documento ausente e não reúne pessoas', async () => {
  const sheet = XLSX.utils.aoa_to_sheet([['Nome', 'CPF', 'Telefone'], ['Ana Teste', 0, 11], ['Bia Teste', 0, 22], ['Caio Teste', 191, 33]]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Contatos');
  const { contacts, notices } = await parseUploadedSpreadsheet({ filename: 'zero.xlsx', base64: XLSX.write(book, { type: 'base64', bookType: 'xlsx' }) });
  assert.deepEqual(people({ contacts }), [['Ana Teste', '', '11'], ['Bia Teste', '', '22'], ['Caio Teste', '191', '33']]);
  assert.deepEqual(notices, []);
  for (const value of [0, '0', '000', 11111111111]) assert.deepEqual([isFillerDocument(value), normalizeContactDocument(value)], [true, ''], String(value));
  for (const value of ['', null, undefined]) assert.deepEqual([isFillerDocument(value), normalizeContactDocument(value)], [false, ''], String(value));
  assert.equal(normalizeContactDocument(191), '191');
});

test('REV41C-OBS-06 e 07: o aviso de documento repetido diz o que acontece com o cadastro e não cita contato particular', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    const { associada, gestor } = members;
    const [CPF, OTHER] = ['000.000.001-91', '000.000.002-72'];
    const contact = (id, name, document, more) => ({ id, name, document, contactRole: 'cliente', scope: 'office', registeredAt: '2020-01-01', ...more });
    const privateTo = owner => ({ scope: 'private', privateOwnerUserId: owner.id });
    const review = async (person, ...files) => {
      const importer = importerOf(await openTab(person, context.url), person);
      await importer.upload(...files);
      return { ...importer, html: importer.elements.importerNotices.innerHTML };
    };
    await inBothModes(async mode => {
      // O particular, da própria pessoa ou de outra, não é citado e não muda; o contato importado é outro.
      await write({ audit: [], contacts: [contact('meu', 'Particular Dela', CPF, privateTo(associada)), contact('alheio', 'Particular Alheio', OTHER, privateTo(gestor))] });
      const before = (await stored()).contacts;
      const own = await review(associada, `Nome;CPF\nZélia Teste;${CPF}\nBia Teste;${OTHER}`);
      assert.equal(own.html, '', `${mode}: nenhum aviso`);
      assert.equal(await own.feature.commit(), true);
      const after = (await stored()).contacts;
      assert.deepEqual([after.filter(item => item.scope === 'private').map(item => item.name).sort(), after.length], [before.map(item => item.name).sort(), 4], mode);

      // Um cadastro com o documento: continua um só. Dois: continuam os dois, e o mais antigo recebe os dados.
      await write({ audit: [], contacts: [contact('novo', 'Zélia Teste', CPF, { registeredAt: '2021-01-01' }), contact('antigo', 'Z. Teste', CPF), contact('unico', 'Caio Teste', OTHER)] });
      const twice = await review(gestor, `Nome;CPF;Telefone\nBia Teste;${CPF};11`);
      assert.match(twice.html, /Os contatos já cadastrados com o mesmo documento continuam separados, e os dados da planilha entram no mais antigo\./, mode);
      assert.doesNotMatch(twice.html, /Será mantido um contato/, mode);
      assert.equal(await twice.feature.commit(), true);
      assert.deepEqual((await stored()).contacts.map(item => [item.id, item.mobile || '']).sort(), [['antigo', '11'], ['novo', ''], ['unico', '']], mode);
      const single = await review(gestor, `Nome;CPF\nDavi Teste;${OTHER}`);
      assert.match(single.html, /Será mantido um contato para cada documento, com o primeiro nome\. Se forem/, mode);
      const both = await review(gestor, `Nome;CPF\nBia Teste;${CPF}\nDavi Teste;${OTHER}`);
      assert.match(both.html, /Será mantido um contato para cada documento, com o primeiro nome\. A exceção é 000\.000\.001-91, já em mais de um contato/, mode);
    });
  }, ['associada', 'gestor']);
  // O aviso do arquivo fala só das linhas dele.
  assert.match((await read('Nome;CPF', 'Zélia Teste;000.000.001-91', 'Bia Teste;00000000191')).notices.join(' '), /As linhas com o mesmo documento serão reunidas em um contato, com o primeiro nome\./);
});

const [ANA_CPF, BIA_CPF] = ['000.000.001-91', '000.000.002-72'];
/** As mesmas linhas de um CSV, em um arquivo XLSX. */
function xlsxOf(content) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(content.split('\n').map(line => line.split(';'))), 'Planilha');
  return XLSX.write(book, { type: 'base64', bookType: 'xlsx' });
}
/** Planilhas com duas pessoas por linha: [títulos, linha, o que Ana recebe, colunas que ficam de fora]. */
const TWO_PEOPLE = [
  ['Autor;CPF;Telefone;Réu;CPF;Telefone;Processo', `Ana Teste;;;Bia Teste;${BIA_CPF};5190002;${CASE_1}`, {}, ['CPF (2)', 'Telefone (2)']],
  ['Autor;CPF;Telefone;Réu;CPF;Telefone;Processo', `Ana Teste;${ANA_CPF};5190001;Bia Teste;${BIA_CPF};5190002;${CASE_1}`, { document: ANA_CPF, mobile: '5190001' }, ['CPF (2)', 'Telefone (2)']],
  ['Nome;CPF;Telefone;Cônjuge;CPF;Telefone', `Ana Teste;;;Bia Teste;${BIA_CPF};5190002`, {}, ['Cônjuge', 'CPF (2)', 'Telefone (2)']],
  ['Cliente;Telefone;Nome da mãe;Telefone', 'Ana Teste;;Bia Teste;5190002', {}, ['Nome da mãe', 'Telefone (2)']],
  ['Cliente;E-mail;Advogado;E-mail', 'Ana Teste;;Bia Teste;bia@example.test', {}, ['Advogado', 'E-mail (2)']],
  ['Cliente;CPF;Representante;CPF', `Ana Teste;Não informado;Bia Teste;${BIA_CPF}`, {}, ['CPF', 'Representante', 'CPF (2)']],
  ['Cliente;Telefone;Contato;Telefone do contato', 'Ana Teste;;Bia Teste;5190002', {}, ['Contato', 'Telefone do contato']],
  ['Cliente;CPF do cliente;Contato;CPF do contato', `Ana Teste;${ANA_CPF};Bia Teste;${BIA_CPF}`, { document: ANA_CPF }, ['Contato', 'CPF do contato']],
  ['Cliente;CPF do cliente;Contato;CPF do contato', `Ana Teste;;Bia Teste;${BIA_CPF}`, {}, ['Contato', 'CPF do contato']],
  ['Cliente;E-mail do cliente;Contato;E-mail do contato', 'Ana Teste;ana@example.test;Bia Teste;bia@example.test', { email: 'ana@example.test' }, ['Contato', 'E-mail do contato']],
  ['Cliente;E-mail do cliente;Contato;E-mail do contato', 'Ana Teste;;Bia Teste;bia@example.test', {}, ['Contato', 'E-mail do contato']],
  ['Cliente;Cidade;Réu;Cidade', 'Ana Teste;;Bia Teste;Canoas', {}, ['Cidade (2)']],
  ['Cliente;CPF;Nome do contato', `Ana Teste;${ANA_CPF};Bia Teste`, { document: ANA_CPF }, ['Nome do contato']],
  // O mesmo defeito em outras ordens e com outros títulos.
  ['Réu;CPF;Telefone;Autor;CPF;Telefone', `Bia Teste;${BIA_CPF};5190002;Ana Teste;;`, {}, ['CPF', 'Telefone']],
  ['CPF;Réu;CPF;Autor', `${BIA_CPF};Bia Teste;${ANA_CPF};Ana Teste`, { document: ANA_CPF }, ['CPF']],
  ['CPF;Autor;CPF;Réu', `;Ana Teste;${BIA_CPF};Bia Teste`, {}, ['CPF (2)']],
  ['Documento;Cliente;CPF;Réu', `;Ana Teste;${BIA_CPF};Bia Teste`, {}, ['CPF']],
  ['CPF;Cliente;CPF;Réu;Observação;Cidade', `;Ana Teste;${BIA_CPF};Bia Teste;;Canoas`, { city: 'Canoas' }, ['CPF (2)']],
  ['Nome;Telefone;Nome;Celular', 'Ana Teste;;Bia Teste;5190002', {}, ['Nome (2)', 'Celular']],
  ['Autor;Telefone;Cliente;Celular', 'Ana Teste;;Bia Teste;5190002', {}, ['Cliente', 'Celular']],
  ['Autor;E-mail do autor;Cônjuge;E-mail;CPF', `Ana Teste;ana@example.test;Bia Teste;bia@example.test;${BIA_CPF}`, { email: 'ana@example.test' }, ['Cônjuge', 'E-mail', 'CPF']],
  ['Autor;CPF;Cliente;CPF', `Ana Teste;;Bia Teste;${BIA_CPF}`, {}, ['Cliente', 'CPF (2)']],
  ['Nome;CPF;Nome;CPF', `Ana Teste;;Bia Teste;${BIA_CPF}`, {}, ['Nome (2)', 'CPF (2)']],
  ['Nome;Telefone 1;Nome 2;Telefone 2', 'Ana Teste;;Bia Teste;5190002', {}, ['Nome 2', 'Telefone 2']],
  ['Cliente;CPF do cliente;Réu;CPF', `Ana Teste;;Bia Teste;${BIA_CPF}`, {}, ['CPF']],
  ['Autor;E-mail do autor;Réu;E-mail', 'Ana Teste;;Bia Teste;bia@example.test', {}, ['E-mail']],
  ['Cliente;Celular;Réu;Telefone;E-mail', 'Ana Teste;;Bia Teste;5190002;bia@example.test', {}, ['Telefone', 'E-mail']],
  ['Autor;Telefone;Réu;CPF;Telefone', `Ana Teste;;Bia Teste;${BIA_CPF};5190002`, {}, ['CPF', 'Telefone (2)']],
  ['Cliente;CPF;Empresa;CNPJ', 'Ana Teste;;Bia Teste;00.000.002/0001-72', {}, ['Empresa', 'CNPJ']],
  // Título que o ATRIUM não conhece entre dois iguais também pode ser um nome.
  ['Nome;CPF;Motorista;CPF', `Ana Teste;;Bia Teste;${BIA_CPF}`, {}, ['Motorista', 'CPF (2)']],
  ['Cliente;CPF do cliente;Nome da mãe;CPF;Telefone', `Ana Teste;;Bia Teste;${BIA_CPF};5190002`, {}, ['Nome da mãe', 'CPF', 'Telefone']],
  ['Cliente;Telefone do sócio', 'Ana Teste;5190002', {}, ['Telefone do sócio']],
  ['Cliente;Telefone do contato', 'Ana Teste;5190002', {}, ['Telefone do contato']]
];
const personal = ({ document = '', mobile = '', email = '', city = '' }) => [document, mobile, email, city];

test('REV41D-BLK-01: dado de outra pessoa da linha não entra no cadastro do cliente e aparece como não aproveitado, em CSV e em XLSX', async () => {
  for (const [header, line, expected, unused] of TWO_PEOPLE) {
    const content = `${header}\n${line}`;
    for (const input of [{ filename: 'a.csv', content }, { filename: 'a.xlsx', base64: xlsxOf(content) }]) {
      const { contacts, unusedColumns } = await parseUploadedSpreadsheet(input);
      assert.deepEqual(contacts.map(item => [item.name, ...personal(item)]), [['Ana Teste', ...personal(expected)]], `${input.filename}: ${content}`);
      assert.deepEqual(unusedColumns, unused, content);
    }
  }
  // Cliente vazio: o contato que deu nome ao registro fica com os dados dele, e não com os do cliente.
  assert.deepEqual(people(await read('Cliente;CPF do cliente;Telefone;Contato;CPF do contato', `;${ANA_CPF};5190001;Bia Teste;${BIA_CPF}`)), [['Bia Teste', BIA_CPF, '']]);
  // REV41E-OBS-05: sem o CPF do contato, o do cliente não ocupa o lugar dele.
  const contactOnly = await read('Cliente;CPF do cliente;Contato;CPF do contato', `;${ANA_CPF};Bia Teste;`, `Ana Teste;${ANA_CPF};Bia Teste;`);
  assert.deepEqual([people(contactOnly), contactOnly.notices], [[['Bia Teste', '', ''], ['Ana Teste', ANA_CPF, '']], ['Em parte das linhas, há dados que não serão importados: “CPF do cliente” (1 linha), “Contato” (1 linha). Confira essas linhas na planilha.']]);
  // A linha com os dados do cliente e a sem eles, na mesma planilha.
  const mixed = await read('Autor;CPF;Réu;CPF', `Ana Teste;${ANA_CPF};Bia Teste;${BIA_CPF}`, `Caio Teste;;Bia Teste;${BIA_CPF}`);
  assert.deepEqual([people(mixed), mixed.unusedColumns], [[['Ana Teste', ANA_CPF, ''], ['Caio Teste', '', '']], ['CPF (2)']]);
});

test('REV41D-BLK-01: cada título de outra pessoa separa os dados, com o do cliente vazio ou preenchido, em qualquer ordem', async () => {
  const others = ['Réu', 'Ré', 'Requerido', 'Reclamada', 'Executado', 'Parte contrária', 'Parte adversa', 'Cônjuge', 'Esposa', 'Marido', 'Companheiro', 'Representante', 'Representante legal', 'Responsável', 'Procurador', 'Advogado', 'Adv.', 'Mãe', 'Nome da mãe', 'Pai', 'Nome do pai', 'Filho', 'Irmã', 'Contato', 'Nome do contato', 'Contato de emergência', 'Testemunha', 'Sócio', 'Fiador', 'Indicado por', 'Vizinho', 'Segurado', 'Nome 2'];
  for (const [title, index, theirs, mine] of [['CPF', 1, BIA_CPF, ANA_CPF], ['Telefone', 2, '5190002', '5190001'], ['E-mail', 3, 'bia@example.test', 'ana@example.test'], ['Cidade', 4, 'Canoas', 'Esteio']]) {
    for (const other of others) {
      for (const own of ['', mine]) {
        for (const blocks of [[['Cliente', 'Ana Teste'], [title, own], [other, 'Bia Teste'], [title, theirs]], [[other, 'Bia Teste'], [title, theirs], ['Cliente', 'Ana Teste'], [title, own]], [[title, own], ['Cliente', 'Ana Teste'], [title, theirs], [other, 'Bia Teste']]]) {
          const [header, line] = [0, 1].map(part => blocks.map(cell => cell[part]).join(';'));
          const { contacts } = await read(header, line);
          assert.deepEqual(contacts.map(item => [item.name, ...personal(item)][index]), [own], `${header} | ${line}`);
          assert.equal(contacts[0].name, 'Ana Teste', header);
        }
      }
    }
  }
});

test('REV41D-BLK-01: sem outra pessoa no meio, a coluna repetida e o título composto continuam valendo', async () => {
  for (const [header, line, expected] of [
    ['Nome;Telefone;Telefone;CPF;CPF do cliente', `Ana Teste;;5190001;;${ANA_CPF}`, { mobile: '5190001', document: ANA_CPF }],
    ['Nome;Celular;Endereço;Telefone', 'Ana Teste;;Rua A;5190001', { mobile: '5190001' }],
    ['Celular;Nome;Telefone', ';Ana Teste;5190001', { mobile: '5190001' }],
    ['Cliente;Telefone de contato', 'Ana Teste;5190001', { mobile: '5190001' }],
    ['Cliente;Telefone/Contato;E-mail para contato', 'Ana Teste;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }],
    ['Nome;Celular;Telefone de contato;WhatsApp', 'Ana Teste;;;5190001', { mobile: '5190001' }],
    ['Nome;Telefone do contato;E-mail do contato', 'Ana Teste;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }],
    ['Contato;CPF;Telefone', `Ana Teste;${ANA_CPF};5190001`, { document: ANA_CPF, mobile: '5190001' }],
    ['Razão social;CNPJ;Nome fantasia;Telefone', `Ana Teste;${ANA_CPF};Loja Teste;5190001`, { document: ANA_CPF, mobile: '5190001' }],
    // Uma coluna só continua sendo do cliente: "Nome da mãe" e "Responsável" são dados do cadastro dele.
    ['Nome;Nome da mãe;CPF;Telefone;E-mail', `Ana Teste;Bia Teste;${ANA_CPF};5190001;ana@example.test`, { document: ANA_CPF, mobile: '5190001', email: 'ana@example.test' }],
    ['Nome;Celular;Nome da mãe;Telefone;E-mail', 'Ana Teste;5190001;Bia Teste;5190002;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }],
    ['Cliente;Responsável;Telefone;Cidade', 'Ana Teste;Bia Teste;5190001;Esteio', { mobile: '5190001', city: 'Esteio' }],
    ['Autor;CPF;Réu;CPF;Cidade', `Ana Teste;${ANA_CPF};Bia Teste;${BIA_CPF};Esteio`, { document: ANA_CPF, city: 'Esteio' }]
  ]) {
    const { contacts, notices } = await read(header, line);
    assert.deepEqual([contacts.map(item => [item.name, ...personal(item)]), notices], [[['Ana Teste', ...personal(expected)]], []], header);
  }
  // Prazo e número de processo mantêm a alternativa, com qualquer coluna no meio.
  const job = await read('Tarefa;Prazo;Réu;Prazo;Processo;Advogado;Processo', `Ligar;;Bia Teste;2099-03-04;;Caio Teste;${CASE_1}`);
  assert.deepEqual(job.tasks.map(item => [item.deadline, item.process]), [['2099-03-04', CASE_1]]);
  // Uma coluna só, logo depois da parte contrária: é lida, e a pessoa é avisada para conferir.
  const after = await read('Autor;Réu;CPF;Telefone;Cidade', `Ana Teste;Bia Teste;${ANA_CPF};5190001;Esteio`);
  assert.deepEqual([people(after), after.notices], [[['Ana Teste', ANA_CPF, '5190001']], ['Há dados que vêm logo depois da coluna da parte contrária e serão importados como sendo do cliente: “CPF”, depois de “Réu”; “Telefone”, depois de “Réu”. Se forem da parte contrária, retire essas colunas da planilha e envie de novo.']]);
  for (const header of ['Autor;Réu;Vara;CPF', 'Autor;Réu;CPF do autor', 'Réu;Autor;CPF']) assert.deepEqual((await read(header, header.split(';').map(title => (/CPF/.test(title) ? ANA_CPF : `${title} Teste`)).join(';'))).notices, [], header);
});

test('REV41D-BLK-01: muitas colunas iguais ou muitos nomes não deixam a leitura lenta', async () => {
  for (const [label, header, line] of [
    ['um nome, 20 mil CPF', `Nome;${'CPF;'.repeat(20_000)}`, `Ana Teste;${ANA_CPF}`],
    ['depois do réu', `Autor;Réu;${'CPF;'.repeat(20_000)}`, `Ana Teste;Bia Teste;${ANA_CPF}`]
  ]) {
    const started = performance.now();
    assert.equal((await read(header, ...Array(20).fill(line))).contacts[0].document, ANA_CPF, label);
    assert.ok(performance.now() - started < 8_000, `${label}: ${Math.round(performance.now() - started)} ms`);
  }
});

test('REV41D-BLK-01: até o acervo, nos dois modos, o cliente nunca recebe dado de outra pessoa nem é trocado por ela', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    const contact = (id, name, more) => ({ id, name, contactRole: 'cliente', scope: 'office', registeredAt: '2020-01-01', ...more });
    const saved = async () => (await stored()).contacts.map(item => [item.name, item.document || '', item.mobile || '', item.email || '', item.city || '']).sort();
    const send = async (file, person = members.gestor) => {
      const importer = importerOf(await openTab(person, context.url), person);
      await importer.feature.handleUpload([file]);
      const notices = importer.elements.importerNotices.innerHTML;
      assert.equal(await importer.feature.commit(), true, JSON.stringify(importer.toasts));
      return notices;
    };
    const asCsv = content => ({ name: 'planilha.csv', arrayBuffer: async () => new TextEncoder().encode(content).buffer });
    const asXlsx = content => ({ name: 'planilha.xlsx', arrayBuffer: async () => new Uint8Array(Buffer.from(xlsxOf(content), 'base64')).buffer });
    await inBothModes(async mode => {
      const [header, line] = TWO_PEOPLE[0];
      const bia = ['Bia Teste', BIA_CPF, '5190002', '', ''];
      for (const [label, registered, expected] of [
        ['acervo vazio', [], [['Ana Teste', '', '', '', '']]],
        ['ré já cadastrada', [contact('bia', 'Bia Teste', { document: BIA_CPF, mobile: '5190002' })], [['Ana Teste', '', '', '', ''], bia]],
        ['cliente já cadastrada, sem CPF e com o mesmo telefone', [contact('ana', 'Ana Teste', { mobile: '5190002' })], [['Ana Teste', '', '5190002', '', '']]]
      ]) {
        for (const asFile of [asCsv, asXlsx]) {
          await write({ audit: [], contacts: registered });
          const notices = await send(asFile(`${header}\n${line}`));
          assert.deepEqual(await saved(), expected, `${mode}: ${label}`);
          assert.match(notices, /2 colunas têm dados que não serão importados: “CPF \(2\)”, “Telefone \(2\)”/, `${mode}: ${label}`);
          assert.doesNotMatch(notices, /nomes diferentes/, `${mode}: ${label}`);
          assert.deepEqual((await stored()).processes.map(item => [item.number, item.client, item.opposingParty]), [[CASE_1, 'Ana Teste', 'Bia Teste']], mode);
        }
      }
      // Em rodízio: o servidor aceita 20 planilhas por minuto de cada pessoa.
      const senders = [members.titular, members.associada, members.socio, members.secretaria];
      for (const [index, [titles, cells, expected, unused]] of TWO_PEOPLE.slice(1).entries()) {
        await write({ audit: [] });
        const notices = await send(asCsv(`${titles}\n${cells}`), senders[index % senders.length]);
        assert.deepEqual(await saved(), [['Ana Teste', ...personal(expected)]], `${mode}: ${titles}`);
        for (const column of unused) assert.ok(notices.includes(`“${column}”`), `${mode}: ${titles}: ${column}`);
      }
    });
  }, ['gestor', 'associada', 'socio', 'secretaria']);
});

test('REV41D-OBS-03: em lista de título e prazo, a linha sem título é avisada', async () => {
  for (const title of ['Título', 'Tarefa', 'Atividade']) {
    const { tasks, notices } = await read(`${title};Prazo`, ';2099-01-03', 'Escrever;2099-01-04');
    assert.deepEqual(tasks.map(item => [item.title, item.deadline]), [['Escrever', '2099-01-04']], title);
    assert.deepEqual(notices, ['1 linha tem dados, mas não gerou nenhum registro, porque falta o nome, o número do processo ou o título da tarefa. Complete a planilha e envie de novo.'], title);
    assert.match((await read(`${title};Prazo`, ';2099-01-03')).notices.join(), /^1 linha tem dados, mas não gerou/, title);
  }
  // Sem coluna de prazo, "Título" não é de tarefa: o aviso continua dizendo quais colunas faltam.
  assert.match((await read('Título;Valor', ';10')).notices.join(), /faltam as colunas/);
});

const FULL = { document: ANA_CPF, mobile: '5190001' };
/** Como `TWO_PEOPLE`, com um quinto item: as colunas citadas no aviso, `lido` ou `fora`. Sem ele, não pode haver aviso. */
const OWN_COLUMNS = [
  // REV41E-BLK-01, causa A: o título que nomeia a parte contrária é dela, e o que vem depois também.
  ['Autor;CPF;Réu;CPF do réu;Telefone;E-mail', `Ana Teste;${ANA_CPF};Bia Teste;${BIA_CPF};5190002;bia@example.test`, { document: ANA_CPF }, ['CPF do réu', 'Telefone', 'E-mail']],
  ['Cliente;CPF;Telefone;Parte contrária;CPF da parte contrária;Telefone;E-mail', `Ana Teste;${ANA_CPF};5190001;Bia Teste;${BIA_CPF};5190002;bia@example.test`, FULL, ['CPF da parte contrária', 'Telefone (2)', 'E-mail']],
  ['Autor;CPF;Réu;CPF do requerido;Celular', `Ana Teste;${ANA_CPF};Bia Teste;${BIA_CPF};5190002`, { document: ANA_CPF }, ['CPF do requerido', 'Celular']],
  ['CPF;Autor;CPF do réu;Telefone;Réu', `${ANA_CPF};Ana Teste;${BIA_CPF};5190002;Bia Teste`, { document: ANA_CPF }, ['CPF do réu', 'Telefone']],
  ['Réu;Autor;CPF do autor;CPF do réu;Telefone', `Bia Teste;Ana Teste;${ANA_CPF};${BIA_CPF};5190002`, { document: ANA_CPF }, ['CPF do réu', 'Telefone']],
  ['Nome;CPF;Telefone;Cônjuge;Telefone do cônjuge;E-mail', `Ana Teste;${ANA_CPF};5190001;Bia Teste;5190002;bia@example.test`, FULL, ['Cônjuge', 'Telefone do cônjuge', 'E-mail']],
  ['Cliente;CPF;Banco réu;CNPJ;Telefone', `Ana Teste;${ANA_CPF};Banco Teste;00.000.002/0001-72;5190002`, { document: ANA_CPF }, ['Banco réu', 'CNPJ', 'Telefone']],
  ['Cliente;Réu;CPF do réu;Telefone;E-mail', `Ana Teste;Bia Teste;${BIA_CPF};5190002;bia@example.test`, {}, ['CPF do réu', 'Telefone', 'E-mail']],
  ['Autor;CPF;Réu;Telefone do réu;Telefone', `Ana Teste;${ANA_CPF};Bia Teste;5190002;5190003`, { document: ANA_CPF }, ['Telefone do réu', 'Telefone']],
  // Causa B: dado pessoal entre o nome e o telefone é da mesma pessoa.
  ...['RG', 'Endereço', 'Estado civil', 'Profissão', 'Data de nascimento', 'Nome da mãe', 'RG;Endereço;Profissão'].map(middle => [`Autor;CPF;Réu;${middle};Telefone;E-mail`, `Ana Teste;${ANA_CPF};Bia Teste;${middle.replace(/[^;]+/g, 'x')};5190002;bia@example.test`, { document: ANA_CPF }, [...middle.split(';'), 'Telefone', 'E-mail']]),
  // Causa C: outros títulos da parte contrária.
  ['Cliente;CPF;Contraparte;CNPJ', 'Ana Teste;;Bia Teste;00.000.002/0001-72', {}, ['CNPJ']],
  ['Autor;CPF;Polo passivo;CPF;Telefone;E-mail', `Ana Teste;${ANA_CPF};Bia Teste;${BIA_CPF};5190002;bia@example.test`, { document: ANA_CPF }, ['CPF (2)', 'Telefone', 'E-mail']],
  ['Cliente;CPF;Telefone;Contraparte;CNPJ;Celular', 'Ana Teste;;;Bia Teste;00.000.002/0001-72;5190002', {}, ['CNPJ', 'Celular']],
  // REV41E-OBS-01: o telefone e o e-mail do juízo não são alternativa.
  ['Cliente;Telefone;Vara;Telefone', 'Ana Teste;;1ª Vara Teste;5190002', { city: '1ª Vara Teste' }, ['Telefone (2)']],
  ['Cliente;E-mail;Comarca;E-mail;Processo', `Ana Teste;;Esteio;vara@example.test;${CASE_1}`, { city: 'Esteio' }, ['E-mail (2)']],
  ['Cliente;Telefone;Tribunal;Telefone;E-mail', 'Ana Teste;5190001;Tribunal Teste;5190002;vara@example.test', { mobile: '5190001', city: 'Tribunal Teste' }, ['Telefone (2)', 'E-mail']],
  ['Cliente;Telefone;Comarca;Telefone;CPF', `Ana Teste;5190001;Esteio;5190002;${ANA_CPF}`, { ...FULL, city: 'Esteio' }, ['Telefone (2)']],
  ['Cliente;Telefone;Órgão julgador;Telefone', 'Ana Teste;;Órgão Teste;5190002', { city: 'Órgão Teste' }, ['Telefone (2)']],
  ['Cliente;Telefone;Juízo;Telefone;E-mail', 'Ana Teste;5190001;Juízo Teste;5190002;vara@example.test', { mobile: '5190001' }, ['Juízo', 'Telefone (2)', 'E-mail']],
  ...['vara', 'comarca', 'cartório', 'juízo'].map(title => [`Cliente;Telefone da ${title};E-mail da ${title}`, 'Ana Teste;5190002;vara@example.test', {}, [`Telefone da ${title}`, `E-mail da ${title}`]]),
  ['Cliente;Telefone;Cidade da comarca', 'Ana Teste;5190001;Esteio', { mobile: '5190001', city: 'Esteio' }, []],
  ['Cliente;Telefone;Destinatário;Telefone', 'Ana Teste;;Bia Teste;5190002', {}, ['Destinatário', 'Telefone (2)'], { fora: [['Telefone (2)', 'Destinatário']] }],
  // REV41E-OBS-02: quando um dado se repete ao lado de um título incerto, tudo ao lado dele é de outra pessoa.
  ...['Titular', 'Empresa', 'Empregador', 'Locatário', 'Coautor', 'Nome 2'].map(title => [`Cliente;CPF;Telefone;${title};CPF;Telefone;E-mail`, `Ana Teste;${ANA_CPF};5190001;Bia Teste;${BIA_CPF};5190002;bia@example.test`, FULL, [title, 'CPF (2)', 'Telefone (2)', 'E-mail'], { fora: [['E-mail', title]] }]),
  ['Cliente;CPF;Empresa;CNPJ;E-mail', `Ana Teste;${ANA_CPF};Bia Teste;00.000.002/0001-72;bia@example.test`, { document: ANA_CPF }, ['Empresa', 'CNPJ', 'E-mail'], { fora: [['E-mail', 'Empresa']] }],
  ['Cliente;Coautor;WhatsApp do coautor', 'Ana Teste;Bia Teste;5190002', {}, ['Coautor', 'WhatsApp do coautor']],
  // Título que o ATRIUM não conhece: a alternativa fica de fora, com aviso quando o cliente fica sem o dado.
  ...['Cuidador', 'Enteado', 'Neto', 'Curatelado', 'Menor', 'Zelador'].flatMap(title => [
    [`Autor;CPF;Telefone;${title};CNPJ;Celular`, 'Ana Teste;;;Bia Teste;00.000.002/0001-72;5190002', {}, [title, 'CNPJ', 'Celular'], { fora: [['CNPJ', title], ['Celular', title]] }],
    [`Autor;CPF;Telefone;${title};CNPJ;Celular`, `Ana Teste;${ANA_CPF};5190001;Bia Teste;00.000.002/0001-72;5190002`, FULL, [title, 'CNPJ', 'Celular']]
  ]),
  // O título desconhecido ao lado do cliente, sem outro igual dele, continua sendo só um dado a mais.
  ['Nome;Turma;CPF;Telefone;Cônjuge;CPF', `Ana Teste;x;${ANA_CPF};5190001;Bia Teste;${BIA_CPF}`, FULL, ['Turma', 'Cônjuge', 'CPF (2)']],
  ['Turma;CPF;Autor;CPF;Réu;Cidade', `x;${ANA_CPF};Ana Teste;${BIA_CPF};Bia Teste;Esteio`, { document: ANA_CPF, city: 'Esteio' }, ['Turma', 'CPF (2)']],
  ['Nome;Turma;Telefone;Zelador;Celular', 'Ana Teste;x;5190001;Bia Teste;5190002', { mobile: '5190001' }, ['Turma', 'Zelador', 'Celular']],
  ['Zelador;Telefone;Nome;Telefone', 'Bia Teste;5190002;Ana Teste;5190001', { mobile: '5190001' }, ['Zelador', 'Telefone']],
  ['Cliente;Cuidador;Telefone do cuidador', 'Ana Teste;Bia Teste;5190002', {}, ['Cuidador', 'Telefone do cuidador']],
  // Dado e anotação separam títulos iguais, sem virar outra pessoa.
  ...['Endereço', 'Data de nascimento', 'Observações'].map(title => [`Autor;Telefone;${title};Telefone;E-mail`, 'Ana Teste;5190001;x;5190002;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }, [title, 'Telefone (2)']]),
  ['Nome;Celular;Observações;Telefone', 'Ana Teste;;x;5190001', { mobile: '5190001' }, ['Observações']],
  // REV41E-OBS-03: a coluna que não se repete é lida, com aviso, depois de quem costuma ter cadastro próprio.
  ...['Testemunha', 'Procurador', 'Advogado', 'Representante', 'Cônjuge', 'Sócio', 'Contato', 'Titular'].map(title => [`Cliente;${title};CPF;Telefone`, `Ana Teste;Bia Teste;${ANA_CPF};5190001`, FULL, [title], { lido: [['CPF', title], ['Telefone', title]] }]),
  ['Autor;Réu;Advogado;Telefone;E-mail', 'Ana Teste;Bia Teste;Caio Teste;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }, ['Advogado'], { lido: [['Telefone', 'Advogado'], ['E-mail', 'Advogado']] }],
  ['Autor;Réu;RG;Telefone', 'Ana Teste;Bia Teste;x;5190001', { mobile: '5190001' }, ['RG'], { lido: [['Telefone', 'Réu']] }],
  ['CPF;Réu;Telefone;Autor', `${ANA_CPF};Bia Teste;5190001;Ana Teste`, FULL, [], { lido: [['CPF', 'Réu']] }],
  ['Autor;Réu;CPF do réu;CPF;Telefone', `Ana Teste;Bia Teste;${BIA_CPF};${ANA_CPF};5190001`, FULL, ['CPF do réu'], { lido: [['CPF', 'Réu'], ['Telefone', 'Réu']] }],
  ['Cliente;Empresa;CNPJ;Telefone', 'Ana Teste;Bia Teste;00.000.001/0001-91;5190001', { document: '00.000.001/0001-91', mobile: '5190001' }, ['Empresa'], { lido: [['CNPJ', 'Empresa'], ['Telefone', 'Empresa']] }],
  ...['Nome da mãe', 'Nome do pai', 'Responsável', 'Destinatário', 'Empresa', 'Apelido'].map(title => [`Nome;${title};CPF;Telefone`, `Ana Teste;Bia Teste;${ANA_CPF};5190001`, FULL, [title]]),
  ['Nome;Nome da mãe;CPF;Telefone;Cônjuge;CPF', `Ana Teste;Eva Teste;${ANA_CPF};5190001;Bia Teste;${BIA_CPF}`, FULL, ['Nome da mãe', 'Cônjuge', 'CPF (2)']],
  ...['Vara', 'Processo'].map(title => [`Autor;Réu;${title};CPF;Telefone`, `Ana Teste;Bia Teste;${title === 'Vara' ? '1ª Vara Teste' : CASE_1};${ANA_CPF};5190001`, { ...FULL, city: title === 'Vara' ? '1ª Vara Teste' : '' }, []])
];
const ALL = { ...FULL, email: 'ana@example.test' };
const BANK = '00.000.002/0001-72';
/** REV41F-BLK-01: planilhas de uma pessoa só, com tudo preenchido, lidas inteiras. */
const ONE_PERSON = [
  ...['Empresa', 'Segurado', 'Empregador', 'Beneficiário', 'Usuário', 'Requerente', 'Convênio', 'Turma', 'Loja', 'Filial', 'Seq'].flatMap(title => [
    ['Cliente', 'CPF', 'Telefone', 'E-mail'], ['Cliente', 'CPF do cliente', 'Telefone', 'E-mail'], ['Nome do cliente', 'CPF', 'Telefone', 'E-mail do cliente']
  ].map(([name, ...data]) => {
    // Lidos, com aviso para conferir, os que não dizem "do cliente" ao lado de quem costuma ter cadastro próprio.
    const told = /^(?:Segurado|Empregador|Beneficiário|Requerente)$/.test(title) ? { lido: data.filter(column => !column.endsWith(' do cliente')).map(column => [column, title]) } : {};
    return [[name, title, ...data].join(';'), `Ana Teste;x;${ANA_CPF};5190001;ana@example.test`, ALL, [title], told];
  })),
  ['Autor;Empresa;CPF do autor;Telefone;E-mail;Réu;CPF do réu', `Ana Teste;x;${ANA_CPF};5190001;ana@example.test;Bia Teste;${BIA_CPF}`, ALL, ['Empresa', 'CPF do réu']],
  // "CPF" e "CPF do cliente" são da mesma pessoa: não provam que a mãe tem dados próprios.
  ['Cliente;CPF;Nome da mãe;CPF do cliente;Telefone', `Ana Teste;;x;${ANA_CPF};5190001`, FULL, ['Nome da mãe']],
  ['Autor;CPF;Responsável;E-mail;Celular do autor;Celular', `Ana Teste;${ANA_CPF};x;ana@example.test;5190001;5190003`, ALL, ['Responsável', 'Celular']]
];
/** As observações da revisão da 41F, no formato de `OWN_COLUMNS`. */
const REVIEW_41F = [
  // OBS-01: banco, órgão e semelhantes com CNPJ, telefone ou e-mail próprios são outra pessoa.
  ...['Banco', 'Unidade', 'Fonte pagadora'].flatMap(title => [
    [`Cliente;CPF;Telefone;${title};CNPJ;Telefone;E-mail`, `Ana Teste;;;Banco Teste;${BANK};5190002;bia@example.test`, {}, [title, 'CNPJ', 'Telefone (2)', 'E-mail'], { fora: [['CNPJ', title], ['Telefone (2)', title], ['E-mail', title]] }],
    [`Cliente;CPF;Telefone;${title};CNPJ;Telefone;E-mail`, `Ana Teste;${ANA_CPF};5190001;Banco Teste;${BANK};5190002;bia@example.test`, FULL, [title, 'CNPJ', 'Telefone (2)', 'E-mail'], { fora: [['E-mail', title]] }],
    [`Cliente;Celular;${title};Telefone;E-mail`, 'Ana Teste;5190001;Banco Teste;5190002;bia@example.test', { mobile: '5190001' }, [title, 'Telefone', 'E-mail'], { fora: [['E-mail', title]] }],
    [`Cliente;CPF;${title};Endereço;CNPJ`, `Ana Teste;;Banco Teste;x;${BANK}`, {}, [title, 'Endereço', 'CNPJ'], { fora: [['CNPJ', title]] }],
    [`CPF;Cliente;CNPJ;${title}`, `;Ana Teste;${BANK};Banco Teste`, {}, ['CNPJ', title], { fora: [['CNPJ', title]] }]
  ]),
  ['Cliente;CPF;Órgão;CNPJ', `Ana Teste;;Órgão Teste;${BANK}`, { city: 'Órgão Teste' }, ['CNPJ'], { fora: [['CNPJ', 'Órgão']] }],
  ['Cliente;CPF;Órgão;CNPJ;Telefone', `Ana Teste;${ANA_CPF};Órgão Teste;${BANK};5190002`, { document: ANA_CPF, city: 'Órgão Teste' }, ['CNPJ', 'Telefone'], { fora: [['Telefone', 'Órgão']] }],
  ['Cliente;CPF;Banco;CPF/CNPJ;Telefone', `Ana Teste;${ANA_CPF};Banco Teste;${BANK};5190002`, { document: ANA_CPF }, ['Banco', 'CPF/CNPJ', 'Telefone'], { fora: [['Telefone', 'Banco']] }],
  ['Cliente;CPF;Banco;Documento;Telefone', `Ana Teste;${ANA_CPF};Banco Teste;${BANK};5190002`, { document: ANA_CPF }, ['Banco', 'Documento', 'Telefone'], { fora: [['Telefone', 'Banco']] }],
  ['CNPJ;Telefone;Banco;CPF;Celular;Cliente', `${BANK};5190002;Banco Teste;${ANA_CPF};5190001;Ana Teste`, FULL, ['CNPJ', 'Telefone', 'Banco']],
  ['CPF;Cliente;Telefone;Banco;Telefone;E-mail', `${ANA_CPF};Ana Teste;5190001;Banco Teste;5190002;bia@example.test`, FULL, ['Banco', 'Telefone (2)', 'E-mail'], { fora: [['E-mail', 'Banco']] }],
  ['Cliente;CPF;Setor;CNPJ;Telefone', `Ana Teste;${ANA_CPF};x;${BANK};5190002`, { document: ANA_CPF }, ['Setor', 'CNPJ', 'Telefone'], { fora: [['Telefone', 'Setor']] }],
  ['Cliente;CNPJ;Banco;CPF;Telefone', `Ana Teste;;x;${ANA_CPF};5190001`, FULL, ['Banco']],
  ['Cliente;CPF;Banco;CNPJ do banco;Telefone', `Ana Teste;${ANA_CPF};Banco Teste;${BANK};5190002`, { document: ANA_CPF }, ['Banco', 'CNPJ do banco', 'Telefone'], { fora: [['Telefone', 'Banco']] }],
  ...['Setor', 'Serviço'].map(title => [`Cliente;Telefone;${title};Telefone;E-mail`, 'Ana Teste;5190001;x;5190002;bia@example.test', { mobile: '5190001' }, [title, 'Telefone (2)', 'E-mail'], { fora: [['E-mail', title]] }]),
  // O CNPJ que não se repete é lido, com aviso ao lado de quem tem cadastro próprio.
  ['Cliente;Banco;CNPJ;Telefone', 'Ana Teste;x;00.000.001/0001-91;5190001', { document: '00.000.001/0001-91', mobile: '5190001' }, ['Banco'], { lido: [['CNPJ', 'Banco'], ['Telefone', 'Banco']] }],
  ['CPF;Cliente;Telefone;Banco;CNPJ;E-mail', `${ANA_CPF};Ana Teste;5190001;Banco Teste;${BANK};bia@example.test`, FULL, ['Banco', 'CNPJ', 'E-mail'], { fora: [['E-mail', 'Banco']] }],
  ['Cliente;CPF;Unidade;E-mail da unidade;Telefone', `Ana Teste;${ANA_CPF};x;bia@example.test;5190001`, FULL, ['Unidade', 'E-mail da unidade'], { lido: [['Telefone', 'Unidade']] }],
  // Continuam sendo dado ou anotação do cliente.
  ['CPF;Cliente;CNPJ;Banco;Agência;Conta', `;Ana Teste;${BANK};x;1;2`, { document: BANK }, ['Banco', 'Agência', 'Conta']],
  ['Cliente;Cidade;Banco;Cidade;Telefone', 'Ana Teste;Esteio;x;Canoas;5190001', { mobile: '5190001', city: 'Esteio' }, ['Banco', 'Cidade (2)']],
  ['Cliente;CPF;Telefone;Banco;Agência;Conta;E-mail', `Ana Teste;${ANA_CPF};5190001;x;1;2;ana@example.test`, ALL, ['Banco', 'Agência', 'Conta']],
  ['Telefone;Cliente;Celular;E-mail;Banco;Agência;Conta', '5190003;Ana Teste;5190001;ana@example.test;x;1;2', { mobile: '5190001', email: 'ana@example.test' }, ['Telefone', 'Banco', 'Agência', 'Conta']],
  ['Cliente;Telefone;Banco / Agência;Celular;E-mail', 'Ana Teste;5190003;x;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }, ['Telefone', 'Banco / Agência']],
  ...['Agência;Banco', 'Conta;Banco', 'PIX;Banco', 'Banco (código)', 'Banco do cliente', 'Banco do autor', 'Unidade da federação', 'Unidade consumidora', 'RG;Órgão emissor', 'Órgão emissor', 'Órgão expedidor', 'Órgão exp.'].map(middle => [`Cliente;Telefone;${middle};Celular;E-mail`, `Ana Teste;5190003;${middle.replace(/[^;]+/g, 'x')};5190001;ana@example.test`, { mobile: '5190001', email: 'ana@example.test' }, ['Telefone', ...middle.split(';')]]),
  ['Cliente;Telefone;RG;Banco;Celular;E-mail', 'Ana Teste;5190001;x;Banco Teste;5190002;bia@example.test', { mobile: '5190001' }, ['RG', 'Banco', 'Celular', 'E-mail'], { fora: [['E-mail', 'Banco']] }],
  // "Órgão" logo depois do RG é o emissor, mesmo sem dizer.
  ['Cliente;Telefone;RG;Órgão;Celular;E-mail', 'Ana Teste;5190003;x;SSP;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test', city: 'SSP' }, ['Telefone', 'RG']],
  ...['Banco', 'Unidade', 'Setor'].map(title => [`Cliente;CPF;${title};Telefone;E-mail`, `Ana Teste;${ANA_CPF};x;5190001;ana@example.test`, ALL, [title]]),
  ['Razão social;Unidade;CNPJ;Telefone', 'Ana Teste;x;00.000.001/0001-91;5190001', { document: '00.000.001/0001-91', mobile: '5190001' }, ['Unidade']],
  ['Cliente;CPF;Banco;CNPJ do cliente;Telefone', `Ana Teste;;x;${BANK};5190001`, { document: BANK, mobile: '5190001' }, ['Banco']],
  ['Cliente;Telefone;Serviço;Celular;E-mail', 'Ana Teste;5190003;x;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }, ['Telefone', 'Serviço']],
  ['Autor;Telefone;Órgão julgador;Celular;E-mail', 'Ana Teste;5190003;x;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test', city: 'x' }, ['Telefone']],
  ['Cliente;Telefone;Banco;Réu;Telefone', 'Ana Teste;5190001;x;Bia Teste;5190002', { mobile: '5190001' }, ['Banco', 'Telefone (2)']],
  ['Cliente;Banco;Telefone;Réu;Telefone', 'Ana Teste;x;5190001;Bia Teste;5190002', { mobile: '5190001' }, ['Banco', 'Telefone (2)']],
  // OBS-02: outros títulos da parte contrária.
  ...['Promovido', 'Suplicada', 'Acionado', 'Investigado', 'Interpelada'].map(title => [`Autor;CPF;${title};Telefone;E-mail`, `Ana Teste;${ANA_CPF};Bia Teste;5190002;bia@example.test`, { document: ANA_CPF, mobile: '5190002', email: 'bia@example.test' }, /^(?:Prom|Supl)/.test(title) ? [] : [title], { lido: [['Telefone', title], ['E-mail', title]] }]),
  // OBS-03: o título diz de quem é o dado.
  ...['da destinatária', 'do titular', 'do empregador', 'da segurada', 'do locatário', 'do inquilino', 'do proprietário', 'do beneficiário', 'do banco', 'da fonte pagadora', 'titular'].map(owner => [`Cliente;Telefone ${owner};E-mail ${owner}`, 'Ana Teste;5190002;bia@example.test', {}, [`Telefone ${owner}`, `E-mail ${owner}`]]),
  ...['do cuidador', 'da empresa', 'do requerente', 'da escola', 'do(a) cuidador(a)', 'do trabalho do cuidador'].map(owner => [`Cliente;Telefone ${owner};E-mail ${owner}`, 'Ana Teste;5190002;bia@example.test', { mobile: '5190002', email: 'bia@example.test' }, [], { titulo: [`Telefone ${owner}`, `E-mail ${owner}`] }]),
  ['Cliente;CPF/CNPJ do cuidador', `Ana Teste;${BIA_CPF}`, { document: BIA_CPF }, [], { titulo: ['CPF/CNPJ do cuidador'] }],
  ['Autor;Réu;Telefone do cuidador', 'Ana Teste;Bia Teste;5190002', { mobile: '5190002' }, [], { lido: [['Telefone do cuidador', 'Réu']] }],
  ...['do cliente', 'da residência', 'do trabalho', 'de casa', 'principal', '2', 'do cliente 2', 'residencial'].map(owner => [`Cliente;Telefone ${owner};CPF`, `Ana Teste;5190001;${ANA_CPF}`, FULL, []]),
  ['Cliente;Telefone do cuidador;Telefone', 'Ana Teste;5190002;5190001', { mobile: '5190001' }, ['Telefone do cuidador']],
  // OBS-04: abreviações e classificações são dado.
  ...['End.', 'Compl.', 'Especialidade', 'Aposentado', 'Rede social', 'Endereço'].map(title => [`Cliente;CPF;Telefone;${title};Celular;E-mail`, `Ana Teste;${ANA_CPF};5190003;x;5190001;ana@example.test`, ALL, ['Telefone', title]]),
  // OBS-05: aviso próprio para título incerto, "Pessoa de contato" como "Contato" e a cidade fora da conta de dados próprios.
  ...['Empresa', 'Segurado', 'Usuário'].flatMap(title => [
    [`Cliente;CPF;Telefone;${title};Celular;E-mail`, `Ana Teste;${ANA_CPF};5190001;Bia Teste;5190002;bia@example.test`, FULL, [title, 'Celular', 'E-mail'], { fora: [['E-mail', title]] }],
    [`Cliente;CPF;Telefone;${title};Telefone`, `Ana Teste;${ANA_CPF};5190001;Bia Teste;5190002`, FULL, [title, 'Telefone (2)']]
  ]),
  ...['Pessoa de contato', 'Pessoa para contato', 'Contato'].flatMap(title => [
    [`Cliente;${title};Telefone`, 'Ana Teste;Bia Teste;5190001', { mobile: '5190001' }, [title], { lido: [['Telefone', title]] }],
    ...['Cliente', 'Nome'].map(name => [`${name};${title};Telefone do contato`, 'Ana Teste;Bia Teste;5190002', {}, [title, 'Telefone do contato']]),
    [`Cliente;Telefone;${title};Telefone do contato;E-mail`, 'Ana Teste;5190001;Bia Teste;5190002;bia@example.test', { mobile: '5190001' }, [title, 'Telefone do contato', 'E-mail']],
    [`Cliente;${title};Telefone do contato;E-mail`, 'Ana Teste;Bia Teste;5190002;ana@example.test', { email: 'ana@example.test' }, [title, 'Telefone do contato'], { lido: [['E-mail', title]] }],
    [`Cliente;Telefone;${title};Telefone;E-mail`, 'Ana Teste;5190001;Bia Teste;5190002;bia@example.test', { mobile: '5190001' }, [title, 'Telefone (2)', 'E-mail']]
  ]),
  ['Autor;Cidade;Réu;RG;Telefone', 'Ana Teste;Esteio;Bia Teste;x;5190001', { mobile: '5190001', city: 'Esteio' }, ['RG'], { lido: [['Telefone', 'Réu']] }],
  ['Autor;Cidade do autor;Réu;RG;Telefone', 'Ana Teste;Esteio;Bia Teste;x;5190001', { mobile: '5190001', city: 'Esteio' }, ['RG'], { lido: [['Telefone', 'Réu']] }],
  // Dado pessoal depois de dado do processo não prova que o réu tem dados próprios.
  ['Autor;CPF;Réu;Processo;RG;Telefone', `Ana Teste;${ANA_CPF};Bia Teste;${CASE_1};x;5190001`, FULL, ['RG']]
];
/** As observações da revisão da 41G, no formato de `OWN_COLUMNS`. */
const REVIEW_41G = [
  // OBS-01: coluna de pessoa no fim, ou outro dado no meio, não muda de quem são os dados do banco.
  ...['Responsável', 'Advogado', 'Réu'].flatMap(last => {
    const [name, left] = last === 'Réu' ? ['Autor', []] : ['Cliente', [last]];
    return [
      [`${name};CPF;Telefone;Banco;CNPJ;E-mail;${last}`, `Ana Teste;${ANA_CPF};5190001;Banco Teste;${BANK};bia@example.test;Bia Teste`, FULL, ['Banco', 'CNPJ', 'E-mail', ...left], { fora: [['E-mail', 'Banco']] }],
      [`${name};CPF;Telefone;Banco;CNPJ;E-mail;${last}`, `Ana Teste;;;Banco Teste;${BANK};bia@example.test;Bia Teste`, {}, ['Banco', 'CNPJ', 'E-mail', ...left], { fora: [['CNPJ', 'Banco'], ['E-mail', 'Banco']] }]
    ];
  }),
  ...['Compl.', 'Número', 'Num.', 'Contrato', 'Nº do contrato', 'Obs.', 'Compl.;Número'].flatMap(middle => ['', ';Responsável'].map(last => [
    `Cliente;CPF;Telefone;Banco;${middle};CNPJ;E-mail${last}`, `Ana Teste;${ANA_CPF};5190001;Banco Teste;${middle.replace(/[^;]+/g, '100')};${BANK};bia@example.test${last && ';Bia Teste'}`, FULL,
    ['Banco', ...middle.split(';'), 'CNPJ', 'E-mail', ...(last ? ['Responsável'] : [])], { fora: [['E-mail', 'Banco']] }
  ])),
  ['Cliente;CPF;Órgão;CNPJ;Advogado', `Ana Teste;;Órgão Teste;${BANK};Bia Teste`, { city: 'Órgão Teste' }, ['CNPJ', 'Advogado'], { fora: [['CNPJ', 'Órgão']] }],
  // Número de processo encerra os dados do banco, e a planilha que começa pelos dados continua com eles antes de cada nome.
  ['Cliente;Telefone;Banco;Número do processo;Celular;E-mail', `Ana Teste;5190003;x;${CASE_1};5190001;ana@example.test`, { mobile: '5190001', email: 'ana@example.test' }, ['Telefone', 'Banco']],
  ['CPF;Telefone;Cliente;CNPJ;E-mail;Banco;Advogado', `${ANA_CPF};5190001;Ana Teste;${BANK};bia@example.test;Banco Teste;Caio Teste`, FULL, ['CNPJ', 'E-mail', 'Banco', 'Advogado'], { fora: [['E-mail', 'Banco']] }],
  ['Banco;CNPJ;Telefone;Autor;CPF;Réu', `Banco Teste;${BANK};5190002;Ana Teste;${ANA_CPF};Bia Teste`, { document: ANA_CPF }, ['Banco', 'CNPJ', 'Telefone'], { fora: [['Telefone', 'Banco']] }],
  ['CPF;Cliente;CNPJ;Telefone;Banco;E-mail;Advogado', `${ANA_CPF};Ana Teste;${BANK};5190002;Banco Teste;caio@example.test;Caio Teste`, { document: ANA_CPF }, ['CNPJ', 'Telefone', 'Banco', 'E-mail', 'Advogado'], { fora: [['Telefone', 'Banco']] }],
  // OBS-02: depois de "Nome da mãe", os dados continuam sendo do cliente e mostram que o banco e o cuidador têm os deles.
  ...['Nome da mãe', 'Nome do pai', 'Responsável', 'Filiação'].flatMap(record => [
    [`Nome;${record};CPF;Telefone;Banco;CPF/CNPJ;E-mail`, `Ana Teste;x;${ANA_CPF};5190001;Banco Teste;${BANK};bia@example.test`, FULL, [record, 'Banco', 'CPF/CNPJ', 'E-mail'], { fora: [['E-mail', 'Banco']] }],
    [`Nome;${record};CPF;Telefone;Banco;CPF/CNPJ;E-mail`, `Ana Teste;x;;;Banco Teste;${BANK};bia@example.test`, {}, [record, 'Banco', 'CPF/CNPJ', 'E-mail'], { fora: [['CPF/CNPJ', 'Banco'], ['E-mail', 'Banco']] }],
    [`Nome;${record};CPF;Telefone;Cuidador;CPF;Telefone;E-mail`, `Ana Teste;x;${ANA_CPF};5190001;Bia Teste;${BIA_CPF};5190002;bia@example.test`, FULL, [record, 'Cuidador', 'CPF (2)', 'Telefone (2)', 'E-mail'], { fora: [['E-mail', 'Cuidador']] }],
    [`Nome;${record};CPF;Telefone;Cuidador;CPF;Telefone;E-mail`, `Ana Teste;x;;;Bia Teste;${BIA_CPF};5190002;bia@example.test`, {}, [record, 'Cuidador', 'CPF (2)', 'Telefone (2)', 'E-mail'], { fora: [['CPF (2)', 'Cuidador'], ['Telefone (2)', 'Cuidador'], ['E-mail', 'Cuidador']] }],
    [`Nome;${record};CPF;Telefone;E-mail`, `Ana Teste;x;${ANA_CPF};5190001;ana@example.test`, ALL, [record]]
  ]),
  // OBS-03: o título que só repete o nome do dado, ou diz que é da parte autora ou do domicílio, não tem aviso.
  ...['Número do CPF', 'Nº do CPF', 'Número do CNPJ', 'Número do documento', 'Número do CPF/CNPJ'].map(title => [`Cliente;${title};Telefone`, `Ana Teste;${ANA_CPF};5190001`, FULL, []]),
  ...['da parte autora', 'da parte', 'do domicílio', 'do local'].map(place => [`Cliente;Telefone ${place};CPF`, `Ana Teste;5190001;${ANA_CPF}`, FULL, []]),
  ['Cliente;Endereço do e-mail', 'Ana Teste;ana@example.test', { email: 'ana@example.test' }, []],
  ...['do cuidador', 'do docente', 'da localidade', 'do cartola'].map(owner => [`Cliente;Telefone ${owner};CPF`, `Ana Teste;5190001;${ANA_CPF}`, FULL, [], { titulo: [`Telefone ${owner}`] }]),
  // OBS-04: o órgão que emitiu o RG pode vir antes dele ou com a UF e a data no meio.
  ...['RG;UF;Órgão', 'RG;Data de emissão;Órgão', 'RG;Data de expedição;Órgão', 'RG;Emissão;Órgão', 'Identidade;UF;Órgão', 'RG;Endereço;Órgão', 'Órgão;RG', 'Órgão;UF;RG'].map(middle => [
    `Cliente;Telefone;${middle};Celular;E-mail`, `Ana Teste;5190003;${middle.split(';').map(title => (title === 'Órgão' ? 'SSP' : 'x')).join(';')};5190001;ana@example.test`, { mobile: '5190001', email: 'ana@example.test', city: 'SSP' }, ['Telefone', ...middle.split(';').filter(title => title !== 'Órgão')]
  ]),
  ...['Órgão de classe', 'Unidade habitacional'].map(title => [`Cliente;Telefone;${title};Celular;E-mail`, 'Ana Teste;5190003;x;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test' }, ['Telefone', title]]),
  // Com outro dado entre os dois, o órgão não é o emissor: o CNPJ e o e-mail são dele.
  ...['RG;CPF;Órgão', 'RG;CPF;Endereço;Órgão'].map(middle => [
    `Cliente;Telefone;${middle};CNPJ;E-mail`, `Ana Teste;5190001;${middle.split(';').map(title => ({ CPF: ANA_CPF, Órgão: 'INSS' })[title] || 'x').join(';')};${BANK};bia@example.test`, { ...FULL, city: 'INSS' }, [...middle.split(';').filter(title => !/CPF|Órgão/.test(title)), 'CNPJ', 'E-mail'], { fora: [['E-mail', 'Órgão']] }
  ]),
  // Nem com o CNPJ dele, ou outro documento repetido, ao lado do RG. O CPF que não se repete é do cliente.
  ...['Órgão;RG;CNPJ', 'Órgão;RG;CPF/CNPJ', 'RG;UF;Órgão;CNPJ'].map(middle => [
    `Cliente;CPF;Telefone;${middle};E-mail`, `Ana Teste;${ANA_CPF};5190001;${middle.split(';').map(title => ({ Órgão: 'INSS', RG: 'x', UF: 'x' })[title] || BANK).join(';')};bia@example.test`, { ...FULL, city: 'INSS' }, [...middle.split(';').filter(title => title !== 'Órgão'), 'E-mail'], { fora: [['E-mail', 'Órgão']] }
  ]),
  ['Cliente;Telefone;Órgão;RG;CPF;Celular;E-mail', `Ana Teste;5190003;SSP;x;${ANA_CPF};5190001;ana@example.test`, { ...ALL, city: 'SSP' }, ['Telefone', 'RG']],
  ['Cliente;Telefone;Órgão;RG;Telefone;E-mail', 'Ana Teste;5190001;INSS;x;5190002;bia@example.test', { mobile: '5190001', city: 'INSS' }, ['RG', 'Telefone (2)', 'E-mail'], { fora: [['E-mail', 'Órgão']] }],
  ['Cliente;Telefone;RG;CPF;Órgão;Celular;E-mail', `Ana Teste;5190003;x;${ANA_CPF};SSP;5190001;ana@example.test`, { ...ALL, city: 'SSP' }, ['Telefone', 'RG']],
  // Com telefone ou nome entre os dois, ou com o RG depois de outra coluna, o órgão tem os próprios dados.
  ...['RG;WhatsApp;Órgão', 'RG;Esposa;Órgão', 'Órgão;Profissão;RG'].map(middle => [
    `Cliente;Telefone;${middle};Celular;E-mail`, `Ana Teste;5190001;${middle.split(';').map(title => ({ Órgão: 'INSS', WhatsApp: '5190003' })[title] || 'x').join(';')};5190002;bia@example.test`, { mobile: '5190001', city: 'INSS' }, [...middle.split(';').filter(title => title !== 'Órgão'), 'Celular', 'E-mail'], { fora: middle === 'Órgão;Profissão;RG' ? [['E-mail', 'Órgão'], ['Profissão', 'Órgão']] : [['E-mail', 'Órgão']] }
  ]),
  ['Órgão;RG;Telefone;E-mail;Cliente;Celular', 'INSS;x;5190002;bia@example.test;Ana Teste;5190001', { mobile: '5190001', city: 'INSS' }, ['RG', 'Telefone', 'E-mail'], { fora: [['E-mail', 'Órgão']] }],
  ['Órgão;RG;Telefone;Cliente;Celular;E-mail', 'INSS;x;5190002;Ana Teste;5190001;ana@example.test', { mobile: '5190001', email: 'ana@example.test', city: 'INSS' }, ['RG', 'Telefone']],
  // Sem dado depois do banco, os dele só podem ser os de antes, mesmo que a planilha não comece por um dado que o ATRIUM importa.
  ...['RG', 'Bairro'].map(first => [`${first};Cliente;Telefone do banco;E-mail;Banco`, 'x;Ana Teste;5190002;bia@example.test;Banco Teste', { email: 'bia@example.test' }, [first, 'Telefone do banco', 'Banco'], { lido: [['E-mail', 'Banco']] }]),
  ...['cliente', 'autor'].map(role => [`Cliente;Telefone do ${role} titular;CPF`, `Ana Teste;5190001;${ANA_CPF}`, FULL, []]),
  ...['do titular', 'do coautor titular', 'do beneficiário do cliente', 'do cônjuge do cliente titular', 'do banco do cliente titular'].map(owner => [`Cliente;Telefone ${owner};CPF`, `Ana Teste;5190002;${ANA_CPF}`, { document: ANA_CPF }, [`Telefone ${owner}`]])
];
/** O que os avisos dizem de cada coluna: `lido` como do cliente ou `fora`, e ao lado de quem. */
function toldAbout(notices) {
  const cited = pattern => notices.filter(notice => pattern.test(notice)).flatMap(notice => [...notice.matchAll(/“([^”]+)”, (?:antes|depois) de “([^”]+)”/g)].map(([, column, title]) => [column, title]));
  const byTitle = notices.filter(notice => /mas o título da coluna pode indicar outra pessoa/.test(notice)).flatMap(notice => [...notice.matchAll(/“([^”]+)”/g)].map(([, column]) => column));
  return { lido: cited(/serão importados como sendo do cliente/), fora: cited(/não serão importados, porque vêm ao lado/), ...(byTitle.length ? { titulo: byTitle } : {}) };
}

async function checkColumns(table) {
  for (const [header, line, expected, unused, told = {}] of table) {
    const content = `${header}\n${line}`;
    for (const input of [{ filename: 'a.csv', content }, { filename: 'a.xlsx', base64: xlsxOf(content) }]) {
      const { contacts, unusedColumns, notices } = await parseUploadedSpreadsheet(input);
      assert.deepEqual(contacts.map(item => [item.name, ...personal(item)]), [['Ana Teste', ...personal(expected)]], `${input.filename}: ${content}`);
      assert.deepEqual([unusedColumns, toldAbout(notices)], [unused, { lido: [], fora: [], ...told }], content);
      assert.equal(notices.length, Object.keys(told).length, `${content}: ${notices}`);
    }
  }
}

test('REV41E-BLK-01 e OBS-01 a 03: cada pessoa com as suas colunas, em CSV e em XLSX: nada de outra entra calado no cadastro do cliente', async () => {
  await checkColumns(OWN_COLUMNS);
  const text = async (...lines) => (await read(...lines)).notices;
  assert.deepEqual(await text('Cliente;Procurador;CPF', `Ana Teste;Bia Teste;${ANA_CPF}`), ['Há dados ao lado da coluna da parte contrária ou de outra pessoa que serão importados como sendo do cliente: “CPF”, depois de “Procurador”. Se forem da outra pessoa, retire essas colunas da planilha e envie de novo.']);
  assert.deepEqual(await text('Autor;Telefone;Cuidador;Celular', 'Ana Teste;;Bia Teste;5190002'), ['Há dados que não serão importados, porque vêm ao lado de uma coluna que pode ser o nome de outra pessoa: “Celular”, depois de “Cuidador”. Se forem do cliente, ponha essas colunas logo depois do nome dele e envie de novo.']);
  // REV41F-OBS-05: o aviso mostra 12 colunas e conta as outras. Cada linha usa uma coluna de telefone diferente.
  const phones = ['Celular', 'Telefone', 'Telefone WhatsApp', 'Telefone celular', 'Celular WhatsApp', 'WhatsApp', 'Fone', 'Telefones', 'Tel', 'Número do telefone', 'Telefone principal', 'Número do celular', 'Fone WhatsApp', 'Celular principal', 'WhatsApp principal'];
  const oneEach = own => phones.map((_, index) => `${own} ${index};Bia Teste;${phones.map((_title, at) => (at === index ? `51900${index}` : '')).join(';')}`);
  for (const [count, rest] of [[15, ' e mais 3'], [13, ' e mais 1'], [12, '']]) {
    const [notice] = await text(`Autor;Cônjuge;${phones.slice(0, count).join(';')}`, ...oneEach('Ana').slice(0, count));
    assert.equal(notice.match(/”, depois de “Cônjuge”/g).length, 12, String(count));
    assert.ok(notice.includes(`“Número do celular”, depois de “Cônjuge”${rest}. Se forem`), notice);
  }
});

test('REV41F-BLK-01: em planilha de uma pessoa, o título “do cliente” não tira os outros dados dela', async () => {
  await checkColumns(ONE_PERSON);
});

test('REV41F-OBS-01 a 05: instituição com dados próprios, título do dado, abreviações e avisos', async () => {
  await checkColumns(REVIEW_41F);
  const [title] = (await read('Cliente;Telefone do cuidador', 'Ana Teste;5190002')).notices;
  const names = Array.from({ length: 14 }, (_, index) => `Telefone do cuidador ${index + 1}`);
  const [many] = (await read(`Cliente;${names.join(';')}`, ...names.map((_, index) => `Ana ${index};${names.map((_name, at) => (at === index ? `51900${index}` : '')).join(';')}`))).notices;
  assert.ok(many.includes('“Telefone do cuidador 12” e mais 2. Se forem dela') && !many.includes('cuidador 13'), many);
  assert.equal(title, 'Há dados que serão importados como sendo do cliente, mas o título da coluna pode indicar outra pessoa: “Telefone do cuidador”. Se forem dela, retire essas colunas da planilha e envie de novo.');
});

test('REV41G-OBS-01 a 04: banco com outra coluna no fim ou no meio, dado do cadastro antes do CPF, avisos falsos e órgão emissor', async () => {
  await checkColumns(REVIEW_41G);
});

test('REV41F-BLK-01: planilhas sorteadas de uma pessoa: nada se perde; com o telefone repetido, a perda aparece na revisão', async () => {
  let named = 0;
  for (const sheet of drawOnePerson({ seed: 41, count: 4_000 })) {
    const { read: opened, lost } = await checkSheet(parseUploadedSpreadsheet, sheet);
    assert.deepEqual([opened, lost], [1, []], sheet.content);
    named += /(?:CPF|CNPJ|Telefone|E-?mail)[^;]* do (?:cliente|autor)/.test(sheet.content);
  }
  // Sem títulos "do cliente", o sorteio não alcançaria o defeito.
  assert.ok(named > 1_000, String(named));
  for (const sheet of drawOnePerson({ seed: 42, count: 1_500, twice: true })) {
    assert.deepEqual((await checkSheet(parseUploadedSpreadsheet, sheet)).lost.filter(({ told }) => !told), [], sheet.content);
  }
});

test('REV41E-BLK-01: todo título da parte contrária separa os dados dela, vira parte contrária do processo e nunca o cliente', async () => {
  const defendants = ['Réu', 'Contraparte', 'Contrapartes', 'Polo passivo', 'Nome do polo passivo', 'Réu / Polo passivo', 'Parte passiva', 'Apelado', 'Apelada', 'Recorrido', 'Recorrida(s)', 'Agravado', 'Agravada', 'Reconvindo', 'Reconvinda', 'Promovido', 'Promovida', 'Promovidos', 'Suplicado', 'Suplicadas'];
  for (const title of [...defendants, 'Executado', 'Demandado', 'Embargada', 'Impetrado', 'Devedor', 'Acionado', 'Investigada', 'Interpelado']) {
    const theirs = `Bia Teste;${BIA_CPF};5190002;bia@example.test`;
    for (const own of ['', ANA_CPF]) {
      for (const [header, line] of [
        [`Autor;CPF;${title};CPF;Telefone;E-mail`, `Ana Teste;${own};${theirs}`],
        [`${title};CPF;Telefone;E-mail;Autor;CPF`, `${theirs};Ana Teste;${own}`],
        [`CPF;Autor;CPF;Telefone;E-mail;${title}`, `${own};Ana Teste;${BIA_CPF};5190002;bia@example.test;Bia Teste`]
      ]) {
        const { contacts, processes } = await read(header, line);
        assert.deepEqual(contacts.map(item => [item.name, ...personal(item)]), [['Ana Teste', own, '', '', '']], header);
        assert.deepEqual(processes.map(item => [item.client, item.opposingParty]), defendants.includes(title) ? [['Ana Teste', 'Bia Teste']] : [], header);
      }
    }
    // O título do dado também a nomeia, e aí o telefone seguinte é dela.
    const named = `CPF da ${title.toLowerCase()}`;
    const block = await read(`Autor;CPF;${title};${named};Telefone`, `Ana Teste;${ANA_CPF};Bia Teste;${BIA_CPF};5190002`);
    assert.deepEqual([people(block), block.unusedColumns.slice(-2)], [[['Ana Teste', ANA_CPF, '']], [named, 'Telefone']], title);
    const alone = await read(`Autor;Telefone da ${title.toLowerCase()}`, 'Ana Teste;5190002');
    assert.deepEqual([people(alone), alone.unusedColumns], [[['Ana Teste', '', '']], [`Telefone da ${title.toLowerCase()}`]], title);
    assert.deepEqual(toldAbout((await read(`Autor;${title};CPF`, `Ana Teste;Bia Teste;${ANA_CPF}`)).notices).lido, [['CPF', title]], title);
  }
  // "Passivo" e "Polo", sozinhos, não são nome de ninguém: não criam processo.
  for (const title of ['Passivo', 'Polo']) assert.deepEqual((await read(`Cliente;CPF;${title}`, `Ana Teste;${ANA_CPF};1000`)).processes, [], title);
});

test('REV41E-OBS-05: planilhas sorteadas, em que cada pessoa tem as suas colunas: nenhum dado da outra entra calado, nenhum do cliente se perde', async () => {
  for (const kind of ['contraria', 'ligada']) {
    const total = { read: 0, told: 0 };
    for (const sheet of drawSheets({ seed: 41, count: 1_500, others: OTHERS[kind] })) {
      const { read: opened, leaked, lost } = await checkSheet(parseUploadedSpreadsheet, sheet);
      total.read += opened;
      total.told += leaked.filter(({ told }) => told).length;
      assert.deepEqual([leaked.filter(({ told, onlyCity }) => !told && !onlyCity), lost], [[], []], sheet.content);
    }
    // O sorteio alcança as planilhas em que só o aviso protege; sem isso, não provaria nada.
    assert.equal(total.read, 1_500, kind);
    assert.ok(total.told > 50, `${kind}: ${total.told}`);
  }
  // Com título incerto ou desconhecido, o que fica de fora sempre aparece na revisão.
  for (const kind of ['incerta', 'desconhecida']) {
    for (const sheet of drawSheets({ seed: 41, count: 800, others: OTHERS[kind] })) {
      assert.deepEqual((await checkSheet(parseUploadedSpreadsheet, sheet)).lost.filter(({ told }) => !told), [], sheet.content);
    }
  }
});

test('REV41E-BLK-01: milhares de colunas com o nome de outra pessoa no título não deixam a leitura lenta', async () => {
  const repeat = (count, title) => Array.from({ length: count }, (_, index) => title(index)).join(';');
  for (const [label, header, line, document] of [
    ['CPF do réu', `Autor;Réu;${repeat(10_000, () => 'CPF do réu')};${repeat(10_000, () => 'CPF')}`, `Ana Teste;Bia Teste;${';'.repeat(10_000)}${ANA_CPF}`, ANA_CPF],
    ['títulos desconhecidos', `Nome;CPF;${repeat(16_000, index => (index % 2 ? 'CPF' : `Zelador ${index}`))}`, `Ana Teste;${ANA_CPF}`, ANA_CPF],
    ...['Banco endereço', 'Banco contrato', 'Banco telefone', 'Unidade obs'].map(title => [title, `Nome;CPF;${repeat(16_000, index => `${title} ${index}`)}`, `Ana Teste;${ANA_CPF}`, ANA_CPF]),
    ['nome no título do dado', `Nome;${repeat(16_000, index => (index % 2 ? `Telefone do zelador${index - 1}` : `Zelador${index}`))}`, 'Ana Teste;Bia Teste;5190002', '']
  ]) {
    const started = performance.now();
    const { contacts: [contact] } = await read(header, ...Array(20).fill(line));
    assert.deepEqual([contact.name, contact.document, contact.mobile], ['Ana Teste', document, ''], label);
    assert.ok(performance.now() - started < 10_000, `${label}: ${Math.round(performance.now() - started)} ms`);
  }
});

/** Envia pela tela de importação, confirma e devolve os avisos e o que ficou gravado. */
function sender(context, stored) {
  const file = (content, asXlsx) => (asXlsx
    ? { name: 'planilha.xlsx', arrayBuffer: async () => new Uint8Array(Buffer.from(xlsxOf(content), 'base64')).buffer }
    : { name: 'planilha.csv', arrayBuffer: async () => new TextEncoder().encode(content).buffer });
  return async (content, person, asXlsx = false) => {
    const importer = importerOf(await openTab(person, context.url), person);
    await importer.feature.handleUpload([file(content, asXlsx)]);
    const notices = importer.elements.importerNotices.innerHTML;
    assert.equal(await importer.feature.commit(), true, JSON.stringify(importer.toasts));
    return { notices, contacts: (await stored()).contacts.map(item => [item.name, item.document || '', item.mobile || '', item.email || '', item.city || '']).sort() };
  };
}

test('REV41E-BLK-01: até o acervo, nos dois modos, em CSV e em XLSX, com a cliente ou a ré já cadastrada', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    const contact = (id, name, more) => ({ id, name, contactRole: 'cliente', scope: 'office', registeredAt: '2020-01-01', ...more });
    const send = sender(context, stored);
    // Só quem vê o cadastro existente: em "enforced", os outros criam um contato separado. São 20 planilhas por minuto de cada pessoa.
    const senders = [members.gestor, members.titular];
    const BIA_CNPJ = '00.000.002/0001-72';
    const [caseA, caseC] = [OWN_COLUMNS[0], ['Cliente;CPF;Telefone;Contraparte;CNPJ;Celular', `Ana Teste;;;Bia Teste;${BIA_CNPJ};5190002`]];
    const onlyName = ['Ana Teste', '', '', '', ''];
    let sent = 0;
    await inBothModes(async mode => {
      for (const [label, [header, line], registered, expected] of [
        ['causa A, acervo vazio', caseA, [], [['Ana Teste', ANA_CPF, '', '', '']]],
        ['causa A, Ana só com CPF', caseA, [contact('ana', 'Ana Teste', { document: ANA_CPF })], [['Ana Teste', ANA_CPF, '', '', '']]],
        ['causa C, acervo vazio', caseC, [], [onlyName]],
        ['causa C, Bia já cadastrada', caseC, [contact('bia', 'Bia Teste', { document: BIA_CNPJ })], [onlyName, ['Bia Teste', BIA_CNPJ, '', '', '']]],
        ['causa C, Ana com o mesmo telefone', caseC, [contact('ana', 'Ana Teste', { mobile: '5190002' })], [['Ana Teste', '', '5190002', '', '']]]
      ]) {
        for (const asXlsx of [false, true]) {
          await write({ audit: [], contacts: registered });
          const { notices, contacts } = await send(`${header}\n${line}`, senders[(sent += 1) % senders.length], asXlsx);
          assert.deepEqual(contacts, expected, `${mode}: ${label}`);
          assert.match(notices, /colunas têm dados que não serão importados/, `${mode}: ${label}`);
          assert.doesNotMatch(notices, /nomes diferentes/, `${mode}: ${label}`);
        }
      }
    });
  }, ['gestor']);
});

test('REV41E-OBS-01 a 03: até o acervo, nos dois modos, com o que foi lido e o que ficou de fora na revisão', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    const send = sender(context, stored);
    const senders = [members.gestor, members.titular, members.associada, members.socio, members.secretaria];
    const picked = OWN_COLUMNS.filter(([header]) => /;(?:RG|Vara|Comarca|Destinatário|Titular|Cuidador|Procurador|Polo passivo);|;Contraparte;CNPJ$/.test(header));
    assert.ok(picked.length >= 10, String(picked.length));
    await inBothModes(async mode => {
      for (const [index, [header, line, expected, unused, told = {}]] of picked.entries()) {
        await write({ audit: [] });
        const { notices, contacts } = await send(`${header}\n${line}`, senders[index % senders.length]);
        assert.deepEqual(contacts, [['Ana Teste', ...personal(expected)]], `${mode}: ${header}`);
        for (const column of [...unused, ...Object.values(told).flat(2)]) assert.ok(notices.includes(`“${column}”`), `${mode}: ${header}: ${column}`);
      }
    });
  }, ['gestor', 'associada', 'socio', 'secretaria']);
});

test('REV41F-BLK-01 e OBS-01 a 05: até o acervo, nos dois modos, com a cliente nova ou já cadastrada', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    const send = sender(context, stored);
    const senders = [members.gestor, members.titular, members.associada, members.socio, members.secretaria];
    const oneOf = (table, header, line = '') => table.find(item => item[0] === header && item[1].startsWith(line));
    const blocked = ['Cliente;Empresa;CPF;Telefone;E-mail', 'Cliente;Empresa;CPF do cliente;Telefone;E-mail', 'Nome do cliente;Convênio;CPF;Telefone;E-mail do cliente', 'Autor;Empresa;CPF do autor;Telefone;E-mail;Réu;CPF do réu'].map(header => oneOf(ONE_PERSON, header));
    const noted = [
      oneOf(REVIEW_41F, 'Cliente;CPF;Telefone;Banco;CNPJ;Telefone;E-mail', 'Ana Teste;;'), oneOf(REVIEW_41F, 'Cliente;CPF;Telefone;Banco;CNPJ;Telefone;E-mail', `Ana Teste;${ANA_CPF}`),
      oneOf(REVIEW_41F, 'Cliente;CPF;Órgão;CNPJ'), oneOf(REVIEW_41F, 'Autor;CPF;Promovido;Telefone;E-mail'), oneOf(REVIEW_41F, 'Cliente;Telefone da destinatária;E-mail da destinatária'),
      oneOf(REVIEW_41F, 'Cliente;Telefone do cuidador;E-mail do cuidador'), oneOf(REVIEW_41F, 'Cliente;CPF;Telefone;End.;Celular;E-mail'), oneOf(REVIEW_41F, 'Cliente;CPF;Telefone;Empresa;Celular;E-mail'), oneOf(REVIEW_41F, 'Cliente;Pessoa de contato;Telefone')
    ];
    let sent = 0;
    await inBothModes(async mode => {
      for (const [header, line, expected, unused, told = {}] of [...blocked, ...noted]) {
        await write({ audit: [] });
        const { notices, contacts } = await send(`${header}\n${line}`, senders[(sent += 1) % senders.length], sent % 2 === 0);
        assert.deepEqual(contacts, [['Ana Teste', ...personal(expected)]], `${mode}: ${header}`);
        for (const column of [...unused, ...Object.values(told).flat(2)]) assert.ok(notices.includes(`“${column}”`), `${mode}: ${header}: ${column}`);
        if (header.includes(';Promovido;')) assert.deepEqual((await stored()).processes.map(item => [item.client, item.opposingParty]), [['Ana Teste', 'Bia Teste']], mode);
      }
      // Ana já cadastrada só com o CPF: recebe o telefone e o e-mail dela.
      for (const [header, line, expected] of blocked) {
        await write({ audit: [], contacts: [{ id: 'ana', name: 'Ana Teste', contactRole: 'cliente', scope: 'office', registeredAt: '2020-01-01', document: ANA_CPF }] });
        assert.deepEqual((await send(`${header}\n${line}`, [members.gestor, members.titular][(sent += 1) % 2])).contacts, [['Ana Teste', ...personal(expected)]], `${mode}: ${header}`);
      }
    });
  }, ['gestor', 'associada', 'socio', 'secretaria']);
});

test('REV41G-OBS-01 a 04: até o acervo, nos dois modos, em CSV e em XLSX', async () => {
  await scenario(async ({ context, people: members, read: stored, write, inBothModes }) => {
    const send = sender(context, stored);
    const senders = [members.gestor, members.titular, members.associada, members.socio, members.secretaria];
    const picked = [
      'Cliente;CPF;Telefone;Banco;CNPJ;E-mail;Responsável', 'Cliente;CPF;Telefone;Banco;CNPJ;E-mail;Advogado', 'Autor;CPF;Telefone;Banco;CNPJ;E-mail;Réu', 'Cliente;CPF;Telefone;Banco;Compl.;CNPJ;E-mail', 'Cliente;CPF;Telefone;Banco;Número;CNPJ;E-mail',
      'Cliente;CPF;Órgão;CNPJ;Advogado', 'Nome;Nome da mãe;CPF;Telefone;Banco;CPF/CNPJ;E-mail', 'Nome;Nome da mãe;CPF;Telefone;Cuidador;CPF;Telefone;E-mail', 'Cliente;Número do CPF;Telefone', 'Cliente;Telefone;RG;UF;Órgão;Celular;E-mail', 'Cliente;Telefone do cliente titular;CPF'
    ].map(header => REVIEW_41G.filter(item => item[0] === header));
    assert.deepEqual(picked.map(({ length }) => length), [2, 2, 2, 1, 1, 1, 2, 2, 1, 1, 1]);
    let sent = 0;
    await inBothModes(async mode => {
      for (const [header, line, expected, unused, told = {}] of picked.flat()) {
        for (const asXlsx of [false, true]) {
          await write({ audit: [] });
          const { notices, contacts } = await send(`${header}\n${line}`, senders[(sent += 1) % senders.length], asXlsx);
          assert.deepEqual(contacts, [['Ana Teste', ...personal(expected)]], `${mode}: ${header}: ${line}`);
          for (const column of [...unused, ...Object.values(told).flat(2)]) assert.ok(notices.includes(`“${column}”`), `${mode}: ${header}: ${column}`);
          assert.doesNotMatch(notices, /pode indicar outra pessoa/, `${mode}: ${header}`);
        }
      }
    });
  }, ['gestor', 'associada', 'socio', 'secretaria']);
});
