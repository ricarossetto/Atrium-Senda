import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderContactEprocSection, renderContactsV2Workspace } from '../js/views/ui-v2/contacts-presenter.js';
import { fillContactSearch, prepareUiV2ContactsFixture, prepareUiV2Page, startUiV2Session } from './ui_v2_helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [featureSource, presenterSource, portalSource] = await Promise.all([
  readFile(path.join(ROOT, 'js/features/contacts.js'), 'utf8'),
  readFile(path.join(ROOT, 'js/views/ui-v2/contacts-presenter.js'), 'utf8'),
  readFile(path.join(ROOT, 'js/portal.js'), 'utf8')
]);

console.log('\n===============================================================');
console.log('  ATRIUM — UI V2 CONTACTS RELATIONSHIP WORKSPACE');
console.log('===============================================================\n');

assert.match(featureSource, /export function createContactsFeature/);
assert.equal((portalSource.match(/createContactsFeature\s*\(/g) || []).length, 1, 'Deve existir uma única Contacts Feature no runtime.');
assert.doesNotMatch(`${featureSource}\n${portalSource}`, /createClientsFeature|clientStore|state\.clients/);
assert.doesNotMatch(presenterSource, /\bStore\b|\bfetch\s*\(|\bsave\s*\(|\bflush\s*\(|\baudit\s*\(|setInterval/);
assert.match(featureSource, /item\.name} \$\{item\.document} \$\{item\.mobile} \$\{item\.phone} \$\{item\.email} \$\{item\.origin} \$\{item\.contactRole/);
assert.match(featureSource, /store\.audit\(editing \? 'Contato atualizado' : 'Contato cadastrado', record\.name, \{ type: 'contact', id: record\.id \}\)/);

const expectedFields = ['name', 'contactRole', 'leadOrigin', 'document', 'rg', 'birthDate', 'profession', 'maritalStatus', 'gender', 'nationality', 'birthPlace', 'motherName', 'fatherName', 'mobile', 'phone', 'email', 'origin', 'city', 'state', 'address', 'district', 'zip', 'notes'].sort();
const session = await startUiV2Session();
try {
  const context = await session.createContext();
  const { page, pageErrors } = await prepareUiV2Page(context, session.server.baseUrl, { probe: true });
  const fixture = await prepareUiV2ContactsFixture(page);
  const initial = await page.evaluate(() => ({
    contacts: JSON.stringify(window.Atrium.Store.state.contacts),
    leads: JSON.stringify(window.Atrium.Store.state.leads),
    audit: window.Atrium.Store.state.audit.length,
    requests: window.__uiV2RuntimeProbe.mutationRequests.length,
    intervals: window.__uiV2RuntimeProbe.intervals
  }));

  assert.equal(await page.locator('#contactCount').textContent(), '9 contatos');
  assert.equal(await page.locator('#contactsV2Workspace [data-contact-id]').count(), 9);

  await fillContactSearch(page, '000.000.001-91', 1);
  assert.equal(await page.locator('#contactsV2Workspace [data-contact-id]').count(), 1, 'Busca oficial por documento deve continuar local.');
  assert.equal(await page.locator('#contactCount').textContent(), '1 de 9 contatos', 'Count deve refletir a busca e manter o total geral ao lado.');
  await fillContactSearch(page, '', 9);

  await page.locator('[data-contact-role-filter="cliente"]').click();
  assert.equal(await page.locator('[data-contact-role-filter="cliente"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#contactsV2Workspace [data-contact-id]').count(), 2);
  assert.equal(await page.locator('#contactCount').textContent(), '2 de 9 contatos', 'Count acompanha o filtro de papel.');
  assert.deepEqual(await page.locator('#contactsV2Workspace [data-contact-id]').evaluateAll(nodes => nodes.map(node => node.dataset.contactId).sort()),
    ['ui-v2-contact-client', 'ui-v2-contact-long']);
  await page.locator('[data-contact-role-filter="testemunha"]').click();
  assert.equal(await page.locator('#contactsV2Workspace [data-contact-id]').count(), 1);
  await page.locator('[data-contact-role-filter="all"]').click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-contact-role-filter="outro"]').click();
  const activeFilterVisible = await page.locator('.contact-role-filter.is-active').evaluate(element => {
    const strip = element.closest('.contact-role-filters').getBoundingClientRect();
    const active = element.getBoundingClientRect();
    return active.left >= strip.left && active.right <= strip.right;
  });
  assert.equal(activeFilterVisible, true, 'Filtro ativo precisa continuar visível após rerender mobile.');
  await fillContactSearch(page, 'nome sem resultado', 0);
  assert.equal(await page.locator('.contact-role-filters').evaluate(element => element.scrollLeft > 0), true, 'Busca não pode devolver a faixa de filtros ao início.');
  await fillContactSearch(page, '', 1);
  await page.locator('[data-contact-role-filter="all"]').click();
  await page.setViewportSize({ width: 1440, height: 900 });

  const firstBefore = await page.locator('#contactsV2Workspace [data-contact-id]').first().getAttribute('data-contact-id');
  await page.locator('[data-contact-sort-field="name"]').click();
  const firstAfter = await page.locator('#contactsV2Workspace [data-contact-id]').first().getAttribute('data-contact-id');
  assert.notEqual(firstAfter, firstBefore, 'Sort oficial deve alternar direção sem estado paralelo.');

  const presentationSafety = await page.evaluate(() => ({
    contacts: JSON.stringify(window.Atrium.Store.state.contacts),
    leads: JSON.stringify(window.Atrium.Store.state.leads),
    audit: window.Atrium.Store.state.audit.length,
    requests: window.__uiV2RuntimeProbe.mutationRequests.length,
    intervals: window.__uiV2RuntimeProbe.intervals
  }));
  assert.deepEqual(presentationSafety, initial, 'Busca, sort e filtros não podem mutar Store, auditar, requisitar ou criar timer.');

  await page.locator('[data-contact-id="ui-v2-contact-client"]').click();
  assert.equal(await page.locator('#contactInspector').getAttribute('role'), 'dialog');
  assert.equal(await page.locator('#contactInspector').getAttribute('aria-modal'), 'true');
  assert.equal(await page.locator('#modalBackdrop').isHidden(), true, 'Leitura deve abrir inspector, não formulário.');
  const inspectorText = await page.locator('#contactInspector').textContent();
  assert.match(inspectorText, /Marina Duarte Sintética/);
  assert.match(inspectorText, /Indicação/);
  assert.doesNotMatch(inspectorText, /Texto livre não prioritário/, 'leadOrigin deve preceder origin visualmente.');
  assert.match(inspectorText, /000\.000\.001-91/);

  await page.locator('[data-contact-documents]').click();
  await page.locator('#docGeneratorBackdrop:not(.hidden)').waitFor();
  assert.match(await page.locator('#docGenTypeSelect').textContent(), /Procuração/);
  assert.match(await page.locator('#docGenTypeSelect').textContent(), /Contrato de honorários/i);
  assert.match(await page.locator('#docGenTypeSelect').textContent(), /hipossuficiência/i);
  await page.locator('#docGenCancel').click();

  await page.locator('[data-contact-edit]').click();
  await page.locator('#modalBackdrop[data-modal-mode="contact"]:not(.hidden)').waitFor();
  assert.equal(await page.locator('.contact-form-section').count(), 5);
  assert.deepEqual((await page.locator('#modalForm [name]').evaluateAll(nodes => nodes.map(node => node.name))).sort(), expectedFields);
  assert.equal(await page.locator('[name="externalId"]').count(), 0);
  await page.locator('[name="profession"]').fill('Arquiteta e urbanista');
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  const edited = await page.evaluate(() => {
    const record = window.Atrium.Store.state.contacts.find(item => item.id === 'ui-v2-contact-client');
    const audit = window.Atrium.Store.state.audit[0];
    return { record, audit };
  });
  assert.equal(edited.record.externalId, 'contact:synthetic:client');
  assert.equal(edited.record.registeredAt, '2026-08-10');
  assert.equal(edited.record.source, 'Planilha sintética');
  assert.equal(edited.record.unknownField, 'preservar');
  assert.equal(edited.record.profession, 'Arquiteta e urbanista');
  assert.equal(edited.audit.action, 'Contato atualizado');
  assert.equal(edited.audit.detail, 'Marina Duarte Sintética');
  for (const secret of ['000.000.001-91', 'RG-SINT-001', '(51) 90000-0001', 'marina.duarte@example.test', 'Rua Mineral, 101']) {
    assert.doesNotMatch(JSON.stringify(edited.audit), new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  await page.locator('[data-contact-inspector-close]').click();
  await page.locator('#newContactButton').click();
  await page.locator('#modalBackdrop[data-modal-mode="contact"]:not(.hidden)').waitFor();
  assert.deepEqual((await page.locator('#modalForm [name]').evaluateAll(nodes => nodes.map(node => node.name))).sort(), expectedFields);
  assert.equal(await page.locator('#modalForm [name="contactRole"]').inputValue(), 'cliente');
  assert.equal(await page.locator('#modalForm [name="leadOrigin"]').inputValue(), 'indicacao');
  await page.locator('#modalForm [name="name"]').fill('Contato Privacidade Sintético');
  await page.locator('#modalForm [name="document"]').fill('000.000.002-72');
  await page.locator('#modalForm [name="rg"]').fill('RG-SINT-002');
  await page.locator('#modalForm [name="mobile"]').fill('(51) 90000-0010');
  await page.locator('#modalForm [name="email"]').fill('privacidade@example.test');
  await page.locator('#modalForm button[type="submit"]').click();
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  const created = await page.evaluate(() => ({
    record: window.Atrium.Store.state.contacts.find(item => item.name === 'Contato Privacidade Sintético'),
    audit: window.Atrium.Store.state.audit[0]
  }));
  assert.equal(created.record.contactRole, 'cliente');
  assert.equal(created.record.leadOrigin, 'indicacao');
  assert.equal(created.record.source, 'Interna');
  assert.equal(created.record.externalId, null);
  assert.equal(created.audit.detail, 'Contato Privacidade Sintético');
  for (const secret of ['000.000.002-72', 'RG-SINT-002', '(51) 90000-0010', 'privacidade@example.test']) {
    assert.doesNotMatch(JSON.stringify(created.audit), new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  await page.locator('#globalSearch').fill('Bruno Testemunha');
  await page.locator('#searchPaletteResults [data-search-target="contact"][data-search-id="ui-v2-contact-witness"]').click();
  assert.equal(await page.locator('#view-contacts').getAttribute('class').then(value => value.includes('active')), true);
  assert.equal(await page.locator('#contactSearch').inputValue(), '', 'Busca global abre detalhes sem restringir a lista de contatos.');
  assert.match(await page.locator('#contactInspector').textContent(), /Bruno Testemunha Sintético/);
  assert.equal(await page.locator('#contactInspector').getAttribute('role'), 'dialog');
  assert.equal(await page.locator('[data-contact-id="ui-v2-contact-witness"]').count(), 1);

  assert.equal(await page.evaluate(() => JSON.stringify(window.Atrium.Store.state.leads)), initial.leads, 'Contacts nunca deve mutar Leads.');
  assert.deepEqual(pageErrors, []);
  await context.close();
} finally {
  await session.stop();
}

console.log('  OK: Unitários de renderContactEprocSection e renderContactsV2Workspace.');
assert.equal(
  renderContactEprocSection({
    item: { id: 'plain-contact', name: 'Contato Simples' },
    escapeHtml: value => String(value ?? ''),
    formatDate: value => String(value || '—')
  }),
  '',
  'Sem eprocPerson não deve renderizar seção eproc.'
);
const eprocUnitHtml = renderContactsV2Workspace({
  records: [{
    id: 'contact-eproc-pf',
    name: 'Pessoa Eproc Sintética',
    contactRole: 'cliente',
    leadOrigin: 'indicacao',
    gender: 'Feminino',
    nationality: 'Brasileira',
    birthPlace: 'Canoas/RS',
    motherName: 'Maria Mãe Sintética',
    fatherName: 'José Pai Sintético',
    eprocPerson: {
      personType: 'PF',
      portalHost: 'eproc1g.tjrs.jus.br',
      syncedAt: '2026-09-18',
      addressHistory: [
        { type: 'Residencial', raw: 'Av. Exemplo <XSS>, 200', hasStreet: true, includedAt: '2026-09-10' },
        { type: 'Complementar', raw: '90000-000 - Porto Alegre/RS', hasStreet: false, includedAtRaw: '01/08/2025' }
      ],
      nameHistory: [
        { name: 'Nome Anterior Sintético', includedAtRaw: '15/02/2024' }
      ]
    }
  }],
  allRecords: [{ id: 'contact-eproc-pf', contactRole: 'cliente' }],
  selectedId: 'contact-eproc-pf',
  selectedContext: null,
  roleFilter: 'all',
  query: '',
  sort: { field: 'name', direction: 'asc' },
  pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
  escapeHtml: value => String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;'),
  formatDate: value => (value ? String(value) : '—')
});
for (const expectedText of [
  'Sexo', 'Feminino', 'Nacionalidade', 'Brasileira', 'Naturalidade', 'Canoas/RS',
  'Nome da mãe', 'Maria Mãe Sintética', 'Nome do pai', 'José Pai Sintético',
  'Dados judiciais (eproc)', 'Pessoa Física (PF)', 'eproc1g.tjrs.jus.br', '2026-09-18',
  'Histórico de endereços', 'Av. Exemplo &lt;XSS&gt;, 200', 'Endereço completo',
  'Sem logradouro', 'Incluído em 2026-09-10', 'Incluído em 01/08/2025',
  'Histórico de nomes', 'Nome Anterior Sintético', 'Incluído em 15/02/2024'
]) {
  assert.ok(eprocUnitHtml.includes(expectedText), `Inspector de contato deve exibir: ${expectedText}`);
}
const pjEprocHtml = renderContactEprocSection({
  item: { id: 'contact-eproc-pj', eprocPerson: { personType: 'PJ', portalHost: 'eproc.jfrs.jus.br' } },
  escapeHtml: value => String(value ?? ''),
  formatDate: value => String(value || '—')
});
assert.match(pjEprocHtml, /Pessoa Jurídica \(PJ\)/);
assert.match(pjEprocHtml, /eproc\.jfrs\.jus\.br/);

console.log('✓ Contatos V2 preserva feature única, busca, sort, filtros, CRUD, privacidade e integrações oficiais.');
