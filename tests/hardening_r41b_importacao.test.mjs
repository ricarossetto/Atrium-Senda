/**
 * Rodada 41B — importação de planilha: R39F-F-06, R39F-F-11, R41A-P2-02, R41A-P2-03, R41A-P2-04 e R41A-P3-01 a 05.
 * A leitura usa a função do servidor; a gravação usa o importador, o Store e o servidor reais.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createContactsFeature } from '../js/features/contacts.js';
import { createImporterFeature, decodeCsv } from '../js/features/importer.js';
import { createTasksFeature } from '../js/features/tasks.js';
import { parseUploadedSpreadsheet } from '../lib/spreadsheet-import.mjs';
import { scenario } from './r40i-office.mjs';
import { openTab } from './r40h-tab.mjs';

const CASE_1 = '5001111-12.2099.8.21.0001';
const CASE_2 = '5002222-12.2099.8.21.0001';
const read = (...lines) => parseUploadedSpreadsheet({ filename: 'teste.csv', content: lines.join('\n') });
const people = ({ contacts }) => contacts.map(({ name, document, mobile }) => [name, document, mobile]);

test('R39F-F-06 e R41A-P3-01: planilha só de contatos não cria processo nem tarefa', async () => {
  const official = await read('Nome;CPF/CNPJ;Telefone / WhatsApp;E-mail;Cidade;Estado;Profissão', 'Ana Teste;000.000.001-91;(51) 90000-0001;ana@example.test;Porto Alegre;RS;Dentista', 'Bia Teste;000.000.002-72;(51) 90000-0002;bia@example.test;Canoas;RS;Aposentada');
  assert.deepEqual([official.processes, official.tasks, official.notices], [[], [], []]);
  assert.deepEqual(official.contacts.map(item => [item.name, item.document, item.mobile, item.email, item.city]), [
    ['Ana Teste', '000.000.001-91', '(51) 90000-0001', 'ana@example.test', 'Porto Alegre'], ['Bia Teste', '000.000.002-72', '(51) 90000-0002', 'bia@example.test', 'Canoas']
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
    upsertProcess: record => tab.feature.upsertExternalProcess(record), upsertContact: (record, options) => contacts.upsertExternalContact(record, options), upsertTask: record => tasks.upsertExternalTask(record)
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
        assert.match(elements.importerNotices.innerHTML, /Não foram gravados: 1 processo, 0 contatos e 1 tarefa, porque seu acesso não permite/);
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
  const block = portal.slice(portal.indexOf('const requested = [];'), portal.indexOf('exportJson(data, filename) {'));
  assert.ok(block.indexOf('await Store.flush()') < block.indexOf('savedAndRefused(Store, records)'), 'conta depois de gravar');
  assert.ok(block.indexOf('savedAndRefused(Store, records)') < block.indexOf("Store.audit('Arquivo importado'"), 'a auditoria usa a contagem conferida');
  assert.doesNotMatch(block, /imported\+\+/);
  const tab = { store: { state: { processes: [], contacts: [], tasks: [] } }, feature: {} };
  const { feature, toasts } = importerOf(tab, null);
  feature.data = { processes: [], contacts: [], tasks: [] };
  feature.cancel();
  assert.deepEqual(toasts, [['', 'Importação descartada.']]);
});
